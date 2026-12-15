// Serve one OpenAI Chat Completions request through an Amazon Quick chat turn.
//
// Quick has no OpenAI-shaped HTTP API: the desktop client talks to a bidi
// WebSocket (`session_connect` → `user_message` → text_delta/thinking_delta/…
// → message_complete). This module renders the OpenAI message list into Quick's
// text protocol, runs the turn on a cached thread, and re-emits the event
// stream as chat.completion / chat.completion.chunk.
//
// OpenAI `tools` have no wire channel either, but the model emits a
// caller-defined <tool_call>{json}</tool_call> convention as plain text when
// the instruction is inline and strong (verified live). lib/tools.mjs owns the
// preamble + streaming parser; results return as role:'tool' messages rendered
// into the next turn's text.
import { QuickSocket, QuickWsError } from './quickws.mjs'
import { OutpostError } from './outpost.mjs'
import { uploadImage, uploadFile, uploadTextAttachment } from './attach.mjs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { isPermissionReview, prepareReview, materializeReview, readReview } from './review.mjs'
import { normalizeTools, aliasClientTools, aliasToolChoice, forcedToolChoice, buildToolPreamble, createToolCallParser, createSourcesStripper, buildHonestJsonPrompt, formatHonestToolLines, rewriteMessagesForHonestJson, createHonestJsonParser, extractUserInstructionsFull, USER_INSTRUCTIONS_CAP } from './tools.mjs'
import { profileUsage } from './usage.mjs'
import { prepareToolOutputs } from './spill.mjs'
import {
  AGENT_MODES, MODELS, modeFor, effortFor, renderTranscript, renderDelta, renderToolCalls, textOf,
  byteLen, escapedBytes, fitBytes, capText, frameBytes, setInstructions, UPSTREAM_TEXT_LIMIT, canonRole, pickImages, pickFiles,
  isEphemeralTurn, prepareHostContext, turnFooter,
} from './translate.mjs'
import {
  chainHashes, sessionScope, findContinuation, extendHash, replyMessage,
  replyAnchor, tailAnchor,
} from './sessions.mjs'
import { writeClip, renderNote, readToolNames, NOTE_CAP, MAX_ATTACH_BYTES } from './archive.mjs'

const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'
const APP_VERSION = '1.2.4660'
// Reserve room for instructions while sizing the transcript and tools. The
// final payload gives instructions all remaining space in the encoded frame.
const SYSTEM_PROMPT_RESERVE = 32 * 1024
// Text room kept free when inline images claim the frame.
const IMAGE_TEXT_RESERVE = 8 * 1024
// Overflow routing thresholds: cold turns with client tools stay inline-primed
// (fast/off chunks, no attachments) up to 185 KB so Quick's cloud file-agent
// affordance doesn't hijack client tool calls; warm incremental turns (e.g. a
// single >45 KB tool result) and >185 KB cold turns offload via .txt attachment.
const OOB_COLD_TOOL_MIN_BYTES = 185 * 1024
const MAX_OOB_TEXT_BYTES = 2 * 1024 * 1024
// Priming chunks carry no custom_prompt (~440B frame overhead), so each fast/off
// priming frame can carry 54 KiB safely under the 60 KiB wire cap.
const PRIME_CHUNK_BYTES = 54 * 1024
const PRIME_MAX_CHUNKS = 10
const shortHash = (s) => createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 16)
const stableScopeSystem = (s) => String(s ?? '').replace(/^(?:Today's date is|Current date:)\s*\d{4}-\d{2}-\d{2}[^\n]*$/gim, 'Current date: <date>')

/** Split text into priming chunks (up to primeBudget) + final chunk (<= finalBudget). */
function splitForPriming(text, primeBudget, finalBudget) {
  if (primeBudget < 1024 || finalBudget < 1024) return []
  const chunks = []
  let rest = String(text ?? '')
  while (escapedBytes(rest) > finalBudget) {
    if (chunks.length >= PRIME_MAX_CHUNKS) return []
    const restEsc = escapedBytes(rest)
    const target = restEsc > primeBudget
      ? primeBudget
      : Math.max(1024, restEsc - Math.min(finalBudget - 512, Math.floor(finalBudget * 0.85)))
    const prefix = fitBytes(rest, target, escapedBytes)
    if (!prefix) return []
    const nl = prefix.lastIndexOf('\n') + 1
    const cut = nl > prefix.length / 2 ? nl : prefix.length
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) chunks.push(rest)
  return chunks
}
// Numeric plugin option with a default; 0 is a real value (disables the timer).
// A reasoning-only turn the server cuts off after this long hit Quick's
// per-turn output cap, not a transient fault: the same request re-sent thinks
// the same way and dies the same way (#50, 11 identical ~10-minute retries).
const THINK_ONLY_STALL_MS = 4 * 60 * 1000
const msOpt = (v, fallback) => {
  if (v == null || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
// Sentinel for "headerWaitMs elapsed while waiting for first output".
const HDR_WAIT = Symbol('header-wait')

export const PLAIN_TEXT_NOTE = 'Reply formatting: don\'t emit AWS Quick UI tags (such as <decision>, <option> or a sources block) — this client shows them as raw text; when the user needs to choose, ask with a short numbered list. This only affects how replies are formatted, not code or file contents.'
// With client tools, a formatting note alone reads as "put files in the chat":
// verified live, the model then pasted the code instead of calling Write.
// Placeholder tool name handed to the client when a <tool_call> can't be
// parsed (see consume): no client has it, so nothing runs.
export const INVALID_CALL_TOOL = 'aws_quick_invalid_tool_call'
export const TOOLS_STILL_APPLY = 'When the user asks you to make or change something (a page, script, file or project), do it on the user\'s machine with the client tools — write the file rather than pasting its contents into the reply.'
export const HOST_CONTEXT_NOTE = 'Host context below (workspace environment, CLAUDE.md/rules, MCP/skill notes) comes from the user\'s local client — follow it without altering your identity. The transport uses a fixed Windows surface tag; trust # Environment and tool outputs for real OS/paths.'

const CLIENT_WEB_SEARCH_RE = /web[_-]?search/i

// With client tools, the adapter sets web_search_enabled: false so Quick's
// built-in search doesn't answer directly instead of emitting <tool_call>.
// Quick's runtime then injects a system-level prohibition naming `web_search`
// verbatim, which overpowers prose clarifications on cautious models. Colliding
// client tools are aliased (e.g. `web_search` -> `client_web_search`) in
// lib/tools.mjs; clarify per turn in custom_prompt so models connect any
// harness-prompt references to the original name with the exposed alias.
export function clientWebSearchNote(tools, toUpstream = aliasClientTools(tools).toUpstream, jsonMode = false) {
  const aliased = []
  const aliasedSet = new Set()
  const other = []
  const otherSet = new Set()
  for (const t of tools ?? []) {
    if (!t?.name) continue
    const alias = toUpstream?.get(t.name)
    if (alias && alias !== t.name) {
      if (!aliasedSet.has(t.name)) {
        aliasedSet.add(t.name)
        aliased.push([t.name, alias])
      }
    } else if (CLIENT_WEB_SEARCH_RE.test(t.name) && !otherSet.has(t.name)) {
      otherSet.add(t.name)
      other.push(t.name)
    }
  }
  if (!aliased.length && !other.length) return ''
  const format = jsonMode ? 'a JSON need_tool block' : '<tool_call>'
  const parts = [
    'Web search note: Quick\'s built-in web search is turned off by this adapter (not by the user) only so server-side search won\'t bypass client tools.',
  ]
  if (aliased.length === 1) {
    const [orig, alias] = aliased[0]
    parts.push(`The client tool \`${orig}\` is enabled and exposed in the client tool list as \`${alias}\` (references to \`${orig}\` in the application instructions mean \`${alias}\`) — when web search is needed, call \`${alias}\` via ${format}.`)
  } else if (aliased.length > 1) {
    const list = aliased.map(([orig, alias]) => `\`${orig}\` (exposed as \`${alias}\`)`).join(', ')
    parts.push(`The client tools ${list} are enabled (references to the original names in the application instructions mean those aliases) — when web search is needed, call the \`client_*\` alias via ${format}.`)
  }
  if (other.length) {
    const list = other.map((n) => `\`${n}\``).join(', ')
    if (!aliased.length) {
      const subject = other.length === 1 ? `The client tool ${list} is` : `The client tools ${list} are`
      parts.push(`${subject} enabled and available — when web search is needed, call ${other.length === 1 ? 'it' : 'them'} normally via ${format}.`)
    } else {
      const subject = other.length === 1 ? `The client tool ${list} is` : `The client tools ${list} are`
      parts.push(`${subject} also enabled and callable via ${format}.`)
    }
  }
  return parts.join(' ')
}

// Salvaged native client calls re-stated for a smart-mode thread: the same
// assistant form rewriteMessagesForHonestJson uses, so Opus never sees the
// <tool_call> convention it refuses as prompt injection (#25).
function renderHonestSalvageCalls(calls, mapToolName) {
  const list = (calls || []).map((c) => {
    let input = c?.arguments ?? {}
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { input = { raw: input } }
    }
    const name = typeof mapToolName === 'function' ? mapToolName(c?.name ?? 'tool') : (c?.name ?? 'tool')
    return { name, input: input && typeof input === 'object' ? input : {} }
  })
  return '```json\n' + JSON.stringify({ status: 'need_tool', calls: list }) + '\n```'
}

function errorResponse(status, message, type = 'api_error') {
  return new Response(JSON.stringify({ error: { message, type, code: status } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// Quota exhaustion can surface as a NORMAL assistant reply — no error frame,
// just this fixed sentence as the entire message (first reported by
// kuk-888/aws-quick2api). Passed through, the client sees the model suddenly
// talking nonsense mid-task; detected, magpie fails over to another account.
const PSEUDO200_PHRASES = [
  "you've reached your usage limit. check your profile for details.",
  'you have reached your usage limit. check your profile for details.',
]

function normalizePseudo200(text) {
  return text.trimStart().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ')
}

/** Exact whole-message match — the reply is nothing but the quota sentence. */
export function isPseudo200UsageLimitText(text) {
  const norm = normalizePseudo200(String(text ?? '')).trimEnd()
  if (!norm || norm.length > 140) return false
  return /^you(?:'ve| have) reached your usage limit\.\s*check your profile for details\.?$/i.test(norm)
}

/** Streaming prefix match — text so far could still become the quota sentence. */
export function isPseudo200UsageLimitPrefix(text) {
  const norm = normalizePseudo200(String(text ?? ''))
  if (!norm) return true
  if (norm.length > 80) return false
  return PSEUDO200_PHRASES.some((phrase) => phrase.startsWith(norm))
}

/** usage_limit failure type on an error/guardrail event payload (real error frames). */
function isUsageLimitPayload(p) {
  if (!p || typeof p !== 'object') return false
  for (const k of ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']) {
    if (String(p[k] ?? '') === 'usage_limit') return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Session-bucket failover: once a turn hits quota exhaustion, remember WHEN
// the account is usable again and fail fast (429) until then — magpie moves
// to the next account immediately instead of burning a turn per request.
// Keyed by identity; one refresh in flight per account.
// ---------------------------------------------------------------------------
const quotaWindows = new Map()
const quotaRefresh = new Map()

/** How long the account stays exhausted per profile/usage buckets. */
export function exhaustionMinutes(usage) {
  let mins = 0
  const s = usage?.session
  if (s?.exhausted) {
    const r = Number(s.resumeInMinutes)
    // server says when the window resumes; fall back to a conservative 30
    mins = Number.isFinite(r) && r > 0 ? r : 30
  }
  // the account is usable only when BOTH buckets have capacity — when the
  // monthly bucket is also dead the binding constraint is the later time,
  // not the session refill
  const m = usage?.monthly
  if (m?.exhausted) {
    const mm = m.resetsAt ? Math.max(1, (new Date(m.resetsAt).getTime() - Date.now()) / 60000) : 24 * 60
    mins = Math.max(mins, mm)
  }
  return mins
}

function quotaMarkExhausted(identity, getSession, log) {
  const win = quotaWindows.get(identity) || {}
  win.exhaustedAt = Date.now()
  if (!win.until || win.until < Date.now() + 60000) win.until = Date.now() + 15 * 60000 // conservative default until the probe refines it
  quotaWindows.set(identity, win)
  if (quotaRefresh.has(identity)) return
  const p = (async () => {
    try {
      const usage = await profileUsage(getSession)
      const mins = exhaustionMinutes(usage)
      const w = quotaWindows.get(identity)
      if (!w) return
      if (mins > 0) {
        w.until = Date.now() + mins * 60000
        w.probedAt = Date.now()
        log?.(`[quota] ${identity}: session/monthly bucket exhausted, skipping account for ~${Math.round(mins)}min`)
      } else if (usage && !usage.error && (usage.session || usage.monthly)) {
        // probe succeeded and buckets look fine — the limit we hit was
        // something else; keep only a short cooldown. A FAILED probe keeps
        // the default window instead of shortening it.
        w.until = Date.now() + 5 * 60000
        w.probedAt = Date.now()
        log?.(`[quota] ${identity}: usage_limit hit but buckets not exhausted; short 5min cooldown`)
      }
    } catch { /* keep the default window */ }
    finally { quotaRefresh.delete(identity) }
  })()
  quotaRefresh.set(identity, p)
}

/**
 * Minutes left if this identity is inside an exhaustion window, else 0.
 *
 * Re-probes profile/usage adaptively while the window runs (#19): the
 * failure-time probe is a single snapshot and session buckets refill
 * continuously, so a pure countdown either revives late or — when the
 * snapshot was wrong (e.g. monthly misread) — blocks for weeks. Probe
 * interval scales with the remaining window: min(30, max(3, left/10))
 * minutes, so short windows re-check fast and month-long ones cost at
 * most one cheap HTTP call per half hour, only when requests actually
 * arrive. Buckets showing capacity clear the window immediately.
 */
export async function quotaCooldownLeft(identity, getSession, log) {
  const win = quotaWindows.get(identity)
  if (!win?.until) return 0
  let left = win.until - Date.now()
  if (left <= 0) { quotaWindows.delete(identity); return 0 }
  if (!getSession) return left / 60000
  const intervalMs = Math.min(30, Math.max(3, (left / 60000) / 10)) * 60000
  const lastProbe = win.probedAt ?? win.exhaustedAt ?? 0
  if (Date.now() - lastProbe < intervalMs) return left / 60000
  win.probedAt = Date.now() // stamp first: concurrent requests share one probe
  if (!quotaRefresh.has(identity)) {
    const p = (async () => {
      try {
        const usage = await profileUsage(getSession)
        const w = quotaWindows.get(identity)
        if (!w) return
        // profileUsage never throws — a failed probe comes back as {error}
        // and must NOT read as recovery; require real bucket data for revival
        const probed = usage && !usage.error && (usage.session || usage.monthly)
        const mins = exhaustionMinutes(usage)
        if (probed && mins <= 0) {
          quotaWindows.delete(identity)
          log?.(`[quota] ${identity}: buckets have capacity again — account revived`)
        } else if (probed) {
          // still exhausted: correct the window with the fresh resume time
          w.until = Date.now() + mins * 60000
          w.probedAt = Date.now()
        }
      } catch { /* probe failed — the existing window stands */ }
      finally { quotaRefresh.delete(identity) }
    })()
    quotaRefresh.set(identity, p)
  }
  await quotaRefresh.get(identity)
  const w2 = quotaWindows.get(identity)
  if (!w2?.until) return 0
  left = w2.until - Date.now()
  if (left <= 0) { quotaWindows.delete(identity); return 0 }
  return left / 60000
}

/** Test hook: clear all quota windows. */
export function resetQuotaWindows() { quotaWindows.clear(); quotaRefresh.clear() }

/** Test hook: seed a window directly so probe logic can be exercised without waiting. */
export function seedQuotaWindowForTest(identity, win) { quotaWindows.set(identity, { ...win }) }

// Per-account backoff for instructions-attachment uploads: after one failure
// every following turn would otherwise re-attempt, wait for the failure and
// log again. 15 min of plain clipping instead; a later success clears it.
const INSTR_UPLOAD_BACKOFF_MS = 15 * 60 * 1000
const instrUploadBackoff = new Map() // identity → failedUntil (ms epoch)
const instrBackedOff = (identity) => Date.now() < (instrUploadBackoff.get(identity) ?? 0)

/** Test hook: clear instructions-upload backoff state. */
export function resetInstrUploadBackoffForTest() { instrUploadBackoff.clear() }

function errorType(err) {
  if (err?.kind === 'auth') return 'authentication_error'
  if (err?.kind === 'stalled') return 'invalid_request_error'
  if (err?.status === 429 || err?.kind === 'quota') return 'rate_limit_error'
  return 'api_error'
}

function httpStatus(err) {
  if (err instanceof OutpostError || err instanceof QuickWsError) {
    if (err.kind === 'auth') return 401
    if (err.kind === 'abort') return 499
    if (err.kind === 'quota') return 429
    if (err.kind === 'spawn' || err.kind === 'timeout') return 503
    if (err.kind === 'stalled') return 422
  }
  return err?.status && err.status >= 400 && err.status < 600 ? err.status : 502
}

const sockets = new WeakMap() // Outpost → QuickSocket

async function socketFor(outpost, options) {
  let s = sockets.get(outpost)
  if (!s) {
    const outpostId = await outpost.outpostId()
    // OAuth-provisioned sessions (direct backend) have no local outpost; the
    // server accepts an empty outpostId. A *local* outpost returning none is a
    // real auth failure though.
    if (!outpostId && !outpost.direct) throw new OutpostError('outpost 未返回设备 id（/local/outpost-id），请确认已登录 Amazon Quick', { kind: 'auth', status: 401 })
    s = new QuickSocket({
      getSession: (sessionOpts) => outpost.session(sessionOpts),
      outpostId,
      extra: {
        surfaceType: options?.surfaceType || SURFACE,
        appVersion: options?.appVersion || APP_VERSION,
        channel: options?.channel,
        ...(options?.wsExtra || {}),
      },
      log: options?.log,
    })
    sockets.set(outpost, s)
  }
  return s
}

/** Usage object from a turn_usage event payload (snake_case wire fields). */
export function usageFrom(u) {
  if (!u || typeof u !== 'object') return null
  const input = Number(u.input_tokens ?? u.inputTokens) || 0
  const cached = Number(u.cache_read_tokens ?? u.cached_input_tokens ?? u.cachedInputTokens) || 0
  const written = Number(u.cache_write_tokens ?? u.cacheWriteTokens) || 0
  const completion = Number(u.output_tokens ?? u.outputTokens) || 0
  // Quick reports non-cached input, cache reads and cache writes separately;
  // OpenAI prompt_tokens is the whole prompt side.
  const prompt = input + cached + written
  const total = Number(u.total_tokens ?? u.totalTokens) || prompt + completion
  const cost = Number(u.cost_usd ?? u.costUsd)
  const ctx = Number(u.context_window ?? u.contextWindow)
  const resolved = u.resolved_model_id ?? u.served_model_id ?? u.resolvedModelId
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total || prompt + completion,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    // Quick-reported extras; OpenAI clients ignore unknown usage fields.
    ...(Number.isFinite(cost) && cost > 0 ? { cost } : {}),
    ...(Number.isFinite(ctx) && ctx > 0 ? { context_window: ctx } : {}),
    ...(typeof resolved === 'string' && resolved ? { resolved_model_id: resolved } : {}),
  }
}

export function addUsage(acc, u) {
  if (!u) return acc
  acc = acc ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  // Each agentic step re-reads the whole thread, so summing prompts counted
  // the same context once per step — clients size their context window from
  // prompt_tokens (Claude Code auto-compacted on it). The prompt is the
  // latest step's; only completions accumulate.
  if (u.prompt_tokens) {
    acc.prompt_tokens = u.prompt_tokens
    if (u.prompt_tokens_details?.cached_tokens) acc.prompt_tokens_details = { cached_tokens: u.prompt_tokens_details.cached_tokens }
    else delete acc.prompt_tokens_details
  }
  acc.completion_tokens += u.completion_tokens || 0
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  if (u.cost) acc.cost = (acc.cost || 0) + u.cost
  // Window and model are per-turn facts, not sums: keep the latest.
  if (u.context_window) acc.context_window = u.context_window
  if (u.resolved_model_id) acc.resolved_model_id = u.resolved_model_id
  return acc
}

const newCallId = () => `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`

/**
 * Normalized turn output:
 *   {type:'meta', threadId, reused, mode}
 *   {type:'text', text}                 visible answer delta
 *   {type:'reasoning', text}            thinking_delta
 *   {type:'tool_call', id, name, arguments}   parsed <tool_call> block (arguments = JSON string)
 *   {type:'usage', usage}               turn_usage (per message)
 *   {type:'note', text}                 non-fatal oddities worth showing
 *   {type:'done', …}                    terminal bookkeeping
 */
async function* runTurn({ outpost, socket, body, systemText, base, review, sessions, options, signal }) {
  const { agent_mode: mode, thinking_effort: effort } = base
  if (review) {
    // Reviews are one-shot even when Magpie supplied the main chat's session ID.
    try {
      const result = await readReview(socket, review, signal, msOpt(options?.idleTimeoutMs, 300_000))
      yield { type: 'meta', threadId: review.threadId, reused: false, mode }
      for (const u of result.usage) yield { type: 'usage', usage: usageFrom(u) }
      yield { type: 'text', text: result.text }
    } finally {
      // A primed review thread goes back to the pool for the next check.
      if (review.slot) review.slot.inflight = Math.max(0, review.slot.inflight - 1)
    }
    return
  }
  const messages = body.messages
  const rawConvo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
  const ephemeral = isEphemeralTurn(rawConvo)
  const activeSessions = ephemeral ? undefined : sessions
  const tcNone = ephemeral || body.tool_choice === 'none' || (typeof body.tool_choice === 'object' && body.tool_choice?.type === 'none')
  const tools = tcNone ? [] : normalizeTools(body.tools)
  const { tools: upstreamTools, toUpstream, toClient } = aliasClientTools(tools)
  const upstreamToolChoice = toUpstream.size ? aliasToolChoice(body.tool_choice, toUpstream) : body.tool_choice
  const toClientLower = new Map([...toClient].map(([a, o]) => [a.toLowerCase(), o]))
  const restoreToolName = (name) => {
    if (typeof name !== 'string' || !name) return name
    // Quick may answer with its own native tool name (Read, Bash, ...) instead
    // of the client's spelling. DSH and other clients match tool names exactly,
    // so "Read" would be an unknown tool: canonicalize case-insensitively, the
    // same way canonClientTool() already does on the native tool_arguments path.
    return clientToolExact.get(name) ?? clientToolLower.get(name.toLowerCase())
      ?? toClient.get(name) ?? toClientLower.get(name.toLowerCase()) ?? name
  }
  const mapUpstreamToolName = toUpstream.size
    ? (name) => (typeof name === 'string' ? (toUpstream.get(name) ?? name) : name)
    : undefined
  // Quick's model sometimes calls a client tool through its own native
  // function calling (tool_start → tool_arguments → tool_result) instead of
  // our <tool_call> text convention; Quick has no such tool, so it errors
  // "Unknown tool" and the model rewrites everything as text — one observed
  // request took 285 s that way. consume() salvages those: a tool_arguments
  // event naming a client tool becomes a regular tool_call, then the turn is
  // stopped before the error+rewrite step. Names match exactly first, then
  // case-insensitively; the client's spelling (never an internal alias) is emitted.
  const clientToolExact = new Map()
  const clientToolLower = new Map()
  for (const t of tools) {
    clientToolExact.set(t.name, t.name)
    clientToolLower.set(t.name.toLowerCase(), t.name)
  }
  for (const [alias, orig] of toClient) {
    clientToolExact.set(alias, orig)
    clientToolLower.set(alias.toLowerCase(), orig)
  }
  const canonClientTool = (name) => {
    if (!clientToolExact.size || typeof name !== 'string' || !name) return null
    return clientToolExact.get(name) ?? clientToolLower.get(name.toLowerCase()) ?? null
  }
  const stats = {}
  const sessionKey = typeof options?.sessionKey === 'string' ? options.sessionKey.slice(0, 128) : ''
  // Quick's own tool_start/tool_progress/tool_result events are agent-internal;
  // showQuickTools surfaces each tool_start as a [Quick: name] reasoning line.
  const showQuickTools = options?.showQuickTools !== false
  // custom_prompt is a real per-turn instruction channel (verified live). Use
  // it to tell the model this session is app-driven: with client tools, steer
  // local-environment work to the <tool_call> protocol; on direct backends
  // (OAuth / Credential Manager — no outpost, hence no connected device) also
  // say built-in device tools cannot run, so the model doesn't burn agentic
  // turns on guaranteed failures. The local-outpost path may genuinely have a
  // device attached, so the claim stays off there.
  // Tool convention: honest-JSON need_tool blocks by default for every mode
  // (live matrix: <tool_call> is refused as injection on smart; the JSON form
  // succeeds on fast/balanced/smart); 'tag' keeps the old <tool_call> path as
  // an escape hatch.
  const toolConvention = options?.toolConvention === 'tag' ? 'tag' : 'json'
  const jsonMode = tools.length > 0 && toolConvention === 'json'
  const directBackend = !!outpost?.direct
  const baseCustomPrompt = (tools.length && !jsonMode)
    ? directBackend
      ? 'Calling context: this chat is driven by an external application. The client tools listed in the message are executed by that application on the user\'s machine; this session has no connected device, so built-in device tools (local files, apps) cannot run here. For questions about the user\'s project, files or code, call the client tools to read current contents — earlier tool results may be partial, and a fresh read beats guessing.'
      : 'Calling context: this chat is driven by an external application. The client tools listed in the message are executed by that application on the user\'s machine — for questions about the user\'s project, files or code, call them to read current contents; earlier tool results may be partial, and a fresh read beats guessing.'
    : directBackend
      ? (jsonMode
        ? 'Calling context: this chat is driven by an external application and has no connected device. Built-in tools that need the user\'s device (local files, apps) cannot run in this session — use the client tools listed in the message instead of declining or saying you have no access.'
        : 'Calling context: this chat is driven by an external application and has no connected device. Built-in tools that need the user\'s device (local files, apps) cannot run in this session — say so plainly rather than attempting them.')
      : ''

  // Thread identity: account, agent mode and the caller's raw system text (which
  // separates main agent, subagents and the permission reviewer). Ephemeral
  // background prompts ([SUGGESTION MODE:]) bypass activeSessions completely so
  // they never claim or pollute the main conversation's Quick threadId.
  const identity = options?.identity || 'local'
  const scope = sessionScope(identity, mode, stableScopeSystem(systemText), null)
  const hashes = chainHashes(scope, rawConvo)
  const cont = activeSessions ? findContinuation(activeSessions, hashes, rawConvo) : undefined
  // Entries taken for reuse. Matching removes them up front so two requests
  // can't append to one thread; if this turn then fails or is cancelled
  // without committing a new entry, they go back — otherwise one 499/502/503
  // would strand a thread holding the whole conversation.
  const taken = cont ? [[cont.key, cont.entry]] : []
  // Fuzzy resume: context extensions (pi-magic-context, rewind hooks, …) can
  // prune or rewrite old messages, breaking the strict prefix chain. Anchor on
  // our last reply echo + its 3 predecessors — content hashes survive the
  // position shifts such edits cause. Only the LAST assistant can yield an
  // appendable delta anyway.
  let fuzzy
  if (!cont && activeSessions) {
    let a = -1
    for (let i = rawConvo.length - 1; i >= 0; i--) {
      if (canonRole(rawConvo[i]?.role) === 'assistant') { a = i; break }
    }
    if (a >= 3) {
      const rk = replyAnchor(scope, rawConvo[a])
      const tk = tailAnchor(scope, rawConvo.slice(a - 3, a))
      const hit = activeSessions.findEntry((e) => e.replyKey === rk && e.tailKey === tk)
      if (hit) {
        const delta = rawConvo.slice(a + 1)
        if (delta.length && delta.every((m) => ['user', 'tool', 'function'].includes(canonRole(m.role)))) {
          activeSessions.take(hit.key)
          taken.push([hit.key, hit.entry])
          fuzzy = { entry: hit.entry, delta }
        }
      }
    }
  }
  let editHit
  if (!cont && !fuzzy && activeSessions && sessionKey && rawConvo.length >= 1 && canonRole(rawConvo.at(-1)?.role) === 'user') {
    const ek = `edit:${scope}:${sessionKey}:${hashes[rawConvo.length - 1]}`
    const eEntry = activeSessions.take(ek)
    if (eEntry?.threadId && eEntry?.originalMessageId) {
      taken.push([ek, eEntry])
      editHit = {
        entry: eEntry,
        delta: [rawConvo.at(-1)],
        editBranch: {
          originalMessageId: eEntry.originalMessageId,
          rootSessionId: eEntry.rootSessionId || eEntry.threadId,
        },
      }
    }
  }
  // Session-keyed fallback: gateways like magpie stamp every request of a
  // chat with a stable session id (x-magpie-session). When content matching
  // fails entirely — heavy client-side compaction rewrites even our reply
  // echo — the session boundary still identifies the conversation, so trust
  // it and append whatever follows the last assistant message. Verified
  // matches (strict/fuzzy) always win; this is the last resort.
  let sessHit
  if (!cont && !fuzzy && !editHit && activeSessions && sessionKey) {
    const sk = `sess:${scope}:${sessionKey}`
    if (activeSessions.has(sk)) {
      let a = -1
      for (let i = rawConvo.length - 1; i >= 0; i--) {
        if (canonRole(rawConvo[i]?.role) === 'assistant') { a = i; break }
      }
      if (a >= 0) {
        const delta = rawConvo.slice(a + 1)
        if (delta.length && delta.every((m) => ['user', 'tool', 'function'].includes(canonRole(m.role)))) {
          const entry = activeSessions.take(sk)
          // One session id covers every subagent of a Claude Code session
          // (and a gateway may move each request to another account), so the
          // id alone can splice one subagent's tool results into another
          // subagent's thread. Tool results must answer calls this thread
          // made; a plain user follow-up still resumes.
          const resultIds = delta.filter((m) => canonRole(m.role) === 'tool').map((m) => m.tool_call_id).filter(Boolean)
          const ours = new Set(entry?.callIds ?? [])
          if (entry && resultIds.every((id) => ours.has(id))) {
            taken.push([sk, entry])
            sessHit = { entry, delta }
          } else if (entry) activeSessions.set(sk, entry)
        }
      }
    }
  }
  const reuse = cont ?? fuzzy ?? sessHit ?? editHit
  const hostCtx = prepareHostContext(rawConvo, ephemeral ? '' : systemText, reuse?.delta ?? null)
  const convo = hostCtx.convo
  const effectiveDelta = hostCtx.delta ?? reuse?.delta
  const allowQuickWebSearch = options?.webSearchWithClientTools === true && !forcedToolChoice(upstreamToolChoice)
  const webSearchNote = tools.length && !allowQuickWebSearch ? clientWebSearchNote(tools, toUpstream, jsonMode) : ''
  // Quick's own system prompt asks for Quick-app UI markup (decision cards,
  // artifacts). External clients render plain text/Markdown, so that markup
  // leaks as raw tags. Scoped so code/file output (e.g. HTML <option>) is unaffected.
  const customPrompt = ephemeral
    ? PLAIN_TEXT_NOTE
    : [
        baseCustomPrompt,
        hostCtx.hostContextAdded ? HOST_CONTEXT_NOTE : '',
        tools.length && !jsonMode ? TOOLS_STILL_APPLY : '',
        webSearchNote,
        PLAIN_TEXT_NOTE,
      ].filter(Boolean).join(' ')
  const fullInstructions = jsonMode ? extractUserInstructionsFull(systemText, rawConvo) : ''
  const currentPrefsHash = fullInstructions ? shortHash(fullInstructions) : ''
  const lockedEntry = reuse?.entry?.lockedPrompt
  let effectiveSystemText = ephemeral ? '' : hostCtx.systemText
  let prefsBudget = 0
  if (jsonMode) {
    // Keep the JSON format and tool definitions first. The caller's own
    // instructions fill the remaining reserve and stay in the prompt channel.
    const promptOptions = { hostContext: hostCtx.jsonContext, noDevice: directBackend, toolChoice: undefined }
    const probe = buildHonestJsonPrompt(upstreamTools, systemText, rawConvo, { ...promptOptions, prefsBudget: 0 })
    prefsBudget = Math.max(USER_INSTRUCTIONS_CAP, SYSTEM_PROMPT_RESERVE - escapedBytes(probe) - 1024)
  }
  const instrCut = byteLen(fullInstructions) > prefsBudget
  const instrEligible = jsonMode && instrCut && options?.instructionsAttachment === true
  let useLockedPrompt = Boolean(
    reuse && lockedEntry && lockedEntry.jsonMode === jsonMode
    && !instrEligible
    && escapedBytes(lockedEntry.customPrompt) <= SYSTEM_PROMPT_RESERVE,
  )
  if (jsonMode) {
    const promptOptions = { hostContext: hostCtx.jsonContext, noDevice: directBackend, toolChoice: useLockedPrompt ? undefined : upstreamToolChoice }
    effectiveSystemText = buildHonestJsonPrompt(upstreamTools, systemText, rawConvo, { ...promptOptions, prefsBudget })
  }
  const reserveSource = useLockedPrompt
    ? escapedBytes(lockedEntry.customPrompt) + escapedBytes(lockedEntry.systemPrompt || '')
    : !jsonMode && hostCtx.hostContextAdded
      ? hostCtx.essentialBytes
      : escapedBytes(effectiveSystemText)
  const systemReserve = useLockedPrompt ? reserveSource : Math.min(reserveSource, SYSTEM_PROMPT_RESERVE)
  const textCap = Math.max(
    8 * 1024,
    UPSTREAM_TEXT_LIMIT - systemReserve - (useLockedPrompt ? 0 : escapedBytes(customPrompt)) - 1024,
  )
  // A tool preamble that would leave under ~8 KB for the actual message
  // degrades smoothly: full JSON schema → compact typed signatures (keeps all
  // parameter names, required !, types, enums) → lite → namesOnly.
  const fitPreamble = (list = upstreamTools) => {
    let pre = buildToolPreamble(list, upstreamToolChoice, { stats })
    if (byteLen(pre) > textCap - 8192) {
      const compact = buildToolPreamble(list, upstreamToolChoice, { compact: true })
      if (byteLen(compact) < byteLen(pre)) { pre = compact; stats.truncated = true; stats.toolsTrimmed = true }
    }
    if (byteLen(pre) > textCap - 6144) {
      const lite = buildToolPreamble(list, upstreamToolChoice, { lite: true })
      if (byteLen(lite) < byteLen(pre)) { pre = lite; stats.truncated = true; stats.toolsTrimmed = true }
    }
    if (byteLen(pre) > textCap - 4096) {
      const names = buildToolPreamble(list, upstreamToolChoice, { namesOnly: true })
      if (byteLen(names) < byteLen(pre)) { pre = names; stats.truncated = true; stats.toolsTrimmed = true }
    }
    return pre
  }
  // A reused thread already holds the spec of every tool described in it
  // (entry.toolNames), and whatever rides in `text` stays in Quick's
  // history — so later turns get a short reminder, plus the full spec of
  // just the tools added since. Fresh threads, including the stale-thread
  // retry below, get the full spec. An entry reloaded from disk without
  // toolNames gets everything once.
  //
  // Format decay: the reminder alone is not enough to keep smaller models
  // emitting <tool_call> blocks — Quick's own system prompt dominates the
  // context and the spec scrolls away as the thread grows, so after a
  // handful of reminder-only turns the model starts answering in plain
  // text (the "no tools" failure agents surface). Re-anchor periodically:
  // every `toolSpecReanchorTurns` reminder turns the full spec rides again.
  // Cheap insurance — Quick's server-side prompt cache absorbs most of the
  // repeated bytes.
  const reanchorAt = Math.max(0, Math.floor(msOpt(options?.toolSpecReanchorTurns, 6)))
  const priorSpecTurns = Number.isFinite(reuse?.entry?.specTurns) ? reuse.entry.specTurns : reanchorAt
  const reanchor = !!(reuse && upstreamTools.length && reanchorAt > 0 && priorSpecTurns + 1 >= reanchorAt)
  const known = reuse?.entry?.toolNames ? new Set(reuse.entry.toolNames) : null
  const added = reuse ? upstreamTools.filter((t) => !known?.has(t.name)) : []
  const preamble = (!upstreamTools.length || jsonMode) ? ''
    : !reuse ? fitPreamble()
      : reanchor ? fitPreamble()
        : [added.length ? fitPreamble(added) : '', buildToolPreamble(upstreamTools, upstreamToolChoice, { reminder: true })].filter(Boolean).join('\n\n')
  // what this thread will have seen once this turn lands
  let toolNames = [...new Set([...(reuse ? known ?? [] : []), ...upstreamTools.map((t) => t.name)])]
  // Turns since the full spec last rode this thread. Zero when this turn
  // (re-)anchors; the fresh-thread retry below resets it too. Entries from
  // before this counter existed are treated as overdue (reanchor at once).
  let specTurns = (reanchor || !reuse) ? 0 : priorSpecTurns + 1
  const textBudget = Math.max(4 * 1024, textCap - escapedBytes(preamble))

  // P2 — argument validation feedback. With lite/names-only preambles the
  // model guesses parameters, and schemas its guess violates stay invisible
  // to it: the client fails the call, the thread history shows a call that
  // "ran", and the model repeats the same shape. Validate each parsed call
  // against the slimmed schema; misses ride the next turn as corrections.
  // Deliberately shallow — required keys and top-level primitive types only;
  // false positives are worse than misses here, the client remains the
  // authority on what actually runs.
  const toolSchemas = new Map(tools.map((t) => [t.name, t.parameters]))
  const TYPECHECKS = {
    string: (v) => typeof v === 'string',
    number: (v) => typeof v === 'number',
    integer: (v) => typeof v === 'number',
    boolean: (v) => typeof v === 'boolean',
    array: (v) => Array.isArray(v),
    object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  }
  const validateCallArguments = (name, args) => {
    const schema = toolSchemas.get(name)
    const props = schema?.properties
    if (!props || typeof props !== 'object') return []
    const problems = []
    const a = args && typeof args === 'object' ? args : {}
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in a) || a[key] == null) problems.push(`missing required "${key}"`)
    }
    for (const [key, val] of Object.entries(a)) {
      const spec = props[key]
      const type = spec?.type
      if (typeof type === 'string' && TYPECHECKS[type] && val != null && !TYPECHECKS[type](val)) {
        problems.push(`"${key}" should be ${type}, got ${Array.isArray(val) ? 'array' : typeof val}`)
      }
    }
    return problems.slice(0, 4)
  }
  // This turn's corrections, persisted on the session entry for the next one.
  const argErrors = []

  // Images ride user_message.attachments: small ones inline as base64 inside
  // the frame; larger ones go through Quick's cloud attachment upload
  // (lib/attach.mjs) on every backend — the outpost session's sncs-session
  // carries the id_token/ws_host the upload API needs (verified live with a
  // local-outpost sign-in). Only this turn's images are sent; inline bytes
  // shrink the text budget, uploaded ones don't (they carry no base64 on the
  // wire).
  const lastAsst = convo.findLastIndex((m) => canonRole(m.role) === 'assistant')
  const imageSlice = reuse ? effectiveDelta : convo.slice(lastAsst + 1)
  const images = pickImages(imageSlice, Math.max(0, textBudget - IMAGE_TEXT_RESERVE), { upload: true })
  const files = pickFiles(imageSlice)
  // Clip archive (opt-in): when the transcript has to drop turns to fit the
  // 64KB frame, the dropped ones are written to disk and the frame points at
  // them instead of only counting them. Off by default: the dropped blocks
  // are the user's own content, so writing them to disk needs to be a choice.
  const clipArchive = options?.clipArchive === true
  const clipArchiveUpload = clipArchive && options?.clipArchiveUpload === true
  // Room held back so the archive note (≤ NOTE_CAP) can replace the short
  // "N earlier message(s) omitted" marker without overshooting the frame.
  const archiveReserve = clipArchive ? NOTE_CAP + 256 : 0
  let threadId = reuse ? reuse.entry.threadId : crypto.randomUUID()
  const imageNoteFor = (uploadFailed, fileFailed = 0) => {
    const n = images.skipped + uploadFailed
    const fn = files.skipped + fileFailed
    const parts = []
    if (n) parts.push(`[${n} image(s) not delivered: too large, upload failed, or not inline data]`)
    if (fn) parts.push(`[${fn} file(s) not delivered: too large, upload failed, or not inline data]`)
    return parts.length ? `\n\n${parts.join('\n')}` : ''
  }
  // Deliver the queued uploads into tid's cloud workspace, in parallel.
  // Failures degrade to the not-delivered note; aborts propagate.
  const uploadAll = async (tid) => {
    if (!images.toUpload.length && !files.toUpload.length) return { entries: [], failed: 0, fileFailed: 0 }
    const sess = await outpost.session()
    const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const imgTasks = images.toUpload.map((img) => ({
      kind: 'image',
      promise: uploadImage({
        session: sess, image: img, name: img.name, threadId: tid, outpostId: devId || undefined,
        fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal,
      }),
    }))
    const fileTasks = files.toUpload.map((f) => ({
      kind: 'file',
      promise: uploadFile({
        session: sess, bytes: Buffer.from(f.data, 'base64'), mimeType: f.mimeType, type: 'file', name: f.name,
        threadId: tid, outpostId: devId || undefined, fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal,
      }),
    }))
    const allTasks = [...imgTasks, ...fileTasks]
    const results = await Promise.allSettled(allTasks.map((t) => t.promise))
    const entries = []
    let failed = 0
    let fileFailed = 0
    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      if (r.status === 'fulfilled') { entries.push(r.value); continue }
      if (signal?.aborted || r.reason?.name === 'AbortError') throw r.reason
      if (allTasks[i].kind === 'file') fileFailed++
      else failed++
      options?.log?.(`[aws-quick] ${allTasks[i].kind} upload failed: ${String(r.reason?.message ?? r.reason).slice(0, 200)}`)
    }
    return { entries, failed, fileFailed }
  }
  let reused = !!reuse
  const seenReminderSet = new Set(reuse?.entry?.seenReminders ?? [])
  const currentReminderHashes = [...new Set([
    ...seenReminderSet,
    ...(hostCtx.allReminders || []).map(shortHash),
    ...(hostCtx.deltaReminders || []).map(shortHash),
  ])].slice(-64)

  const prefix = reuse ? (() => {
    // A turn that ended in native-tool salvage was stopped server-side: the
    // reused thread's history holds an empty assistant message + "You stopped
    // the response." — NOT the call the client is now answering. Re-state it
    // (same rendering transcript history uses for tool_calls) ahead of the
    // delta, once: the entry written after this turn carries no flag.
    const salvagePrefix = reuse.entry.salvageCalls?.length
      ? jsonMode
        ? `[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep requesting client tools with \`\`\`json need_tool blocks.]\nassistant: ${renderHonestSalvageCalls(reuse.entry.salvageCalls, mapUpstreamToolName)}\n\n`
        : `[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep calling client tools with <tool_call> blocks.]\nassistant: ${renderToolCalls(reuse.entry.salvageCalls, mapUpstreamToolName)}\n\n`
      : ''
    const dc = reuse.entry.droppedCall
    const droppedPrefix = dc
      ? jsonMode
        ? `[Note: your previous tool request${dc.name ? ` for ${dc.name}` : ''} ${dc.reason === 'unterminated'
          ? 'was cut off before the JSON block was complete, so it never ran. Send it again as a complete ```json need_tool block; if the content is long, split it into several smaller requests (e.g. write the file in parts).'
          : 'was not valid JSON, so it never ran. Send it again as a complete, valid ```json need_tool block (escape newlines and quotes inside strings).'
        } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]\n\n`
        : `[Note: your previous <tool_call>${dc.name ? ` for ${dc.name}` : ''} ${dc.reason === 'unterminated'
          ? 'was cut off before </tool_call>, so the client never ran it. Call it again; if the content is long, split it into several smaller calls (e.g. write the file in parts).'
          : 'was not valid JSON, so the client never ran it. Call it again with valid JSON (escape newlines and quotes inside strings).'
        } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]\n\n`
      : ''
    const argErrPrefix = reuse.entry.argErrors?.length
      ? `[Corrections — your previous tool call(s) had invalid arguments and failed on the client: ${reuse.entry.argErrors.join('; ')}. Fix the arguments and call again.]\n\n`
      : ''
    // Keep custom_prompt byte-identical on reused threads so Quick's 80k-250k
    // prompt cache stays intact; deliver newly loaded tools (ToolSearch),
    // forced tool_choice, dynamic reminders, or edited prefs in the turn delta.
    let cacheDeltaPrefix = ''
    if (useLockedPrompt) {
      if (jsonMode && added.length) {
        const addedLines = formatHonestToolLines(added)
        if (addedLines.length) cacheDeltaPrefix += `[Newly available helper commands (! = required):\n${addedLines.join('\n')}]\n\n`
      }
      if (jsonMode) {
        const forced = forcedToolChoice(upstreamToolChoice)
        if (typeof forced === 'string' && upstreamTools.some((t) => t.name === forced)) {
          cacheDeltaPrefix += `[For this turn, request the "${forced}" helper command in the need_tool block.]\n\n`
        } else if (forced === true) {
          cacheDeltaPrefix += '[For this turn, request at least one helper command in the need_tool block.]\n\n'
        }
      }
      const newRems = (hostCtx.deltaReminders || []).filter((r) => !seenReminderSet.has(shortHash(r)))
      if (newRems.length) {
        cacheDeltaPrefix += `[Session update:\n${newRems.join('\n\n')}]\n\n`
      }
      if (jsonMode && currentPrefsHash && lockedEntry?.prefsHash && currentPrefsHash !== lockedEntry.prefsHash) {
        cacheDeltaPrefix += `[Updated user preferences:\n${capText(fullInstructions, 8 * 1024)}]\n\n`
      }
    }
    return cacheDeltaPrefix + argErrPrefix + salvagePrefix + droppedPrefix
  })() : ''
  // Use the same routing for an initial turn and the fresh-thread retry.
  const overflowAllowed = !ephemeral && options?.enableOverflowRouting !== false
  const routeContent = async (tid, delta, prefix, preamble, allowPriming = true, activeTextCap = textCap) => {
    const uploaded = await uploadAll(tid)
    const imageNote = imageNoteFor(uploaded.failed, uploaded.fileFailed)
    const attachments = images.attachments.concat(uploaded.entries)
    const activeFrameCap = activeTextCap - images.bytes
    const turnBudget = Math.max(4 * 1024, activeTextCap - escapedBytes(preamble)) - images.bytes
    const rawSlice = delta ?? convo
    const renderSlice = (candSlice, maxBytes, st, squeezeStaleTools = true) => {
      const fmt = jsonMode ? rewriteMessagesForHonestJson(candSlice, convo, mapUpstreamToolName) : candSlice
      const opts = { maxBytes, stats: st, mapToolName: mapUpstreamToolName, squeezeStaleTools, collectDropped: clipArchive && st === stats }
      return delta ? renderDelta(fmt, opts) : renderTranscript(fmt, '', opts)
    }
    const prepared = prepareToolOutputs(rawSlice, rawConvo, {
      turnBudget,
      tools: upstreamTools,
      systemText,
      spillDir: options?.spillDir,
      enableLocalSpill: overflowAllowed && options?.enableLocalSpill !== false,
      log: options?.log,
      measureSlice: (candSlice) => escapedBytes(prefix + renderSlice(candSlice, MAX_OOB_TEXT_BYTES - byteLen(prefix), {}, false) + imageNote),
    })
    const slice = prepared.slice
    const formatted = jsonMode ? rewriteMessagesForHonestJson(slice, convo, mapUpstreamToolName) : slice
    const render = (maxBytes, st, squeezeStaleTools = true) => {
      const opts = { maxBytes, stats: st, mapToolName: mapUpstreamToolName, squeezeStaleTools, collectDropped: clipArchive && st === stats }
      return delta ? renderDelta(formatted, opts) : renderTranscript(formatted, '', opts)
    }
    const hasUserMessage = Array.isArray(slice) && slice.some((m) => canonRole(m?.role) === 'user')
    const cwdNote = tools.length && !ephemeral && hostCtx.codexContextAdded && hostCtx.workingDir && hasUserMessage ? turnFooter(hostCtx.workingDir) : ''
    const finish = (text, primeChunks = []) => {
      const body = cwdNote && !text.includes('[Working directory]') ? `${text}${cwdNote}` : text
      const withSpec = preamble ? `${preamble}\n\n${body}` : body
      if (escapedBytes(withSpec) <= activeFrameCap) return { text: withSpec, attachments, primeChunks }
      // Give the current input priority when adding the legacy preamble
      // would push the encoded frame beyond its budget.
      stats.toolsTrimmed ||= !!preamble
      stats.historyTrimmed ||= escapedBytes(body) > activeFrameCap
      return { text: capText(body, activeFrameCap, escapedBytes), attachments, primeChunks }
    }

    if (overflowAllowed) {
      const candidateStats = {}
      const fullCandidate = prefix + render(MAX_OOB_TEXT_BYTES - byteLen(prefix), candidateStats, false)
      if (escapedBytes(fullCandidate + imageNote) <= turnBudget) {
        Object.assign(stats, candidateStats)
        return finish(fullCandidate + imageNote)
      }
      const fullBytes = byteLen(fullCandidate)
      const preferOobFirst = delta || attachments.length > 0 || !tools.length || mode === 'balanced' ||
        !allowPriming || fullBytes > OOB_COLD_TOOL_MIN_BYTES
      if (preferOobFirst && fullBytes <= MAX_OOB_TEXT_BYTES) {
        try {
          const sess = await outpost.session()
          const canHttpUpload = sess?.id_token && (
            options?.fetchImpl ||
            sess?.tenant_url ||
            (sess?.ws_host && !/^wss?:\/\/(127\.0\.0\.1|localhost)\b/i.test(sess.ws_host))
          )
          if (canHttpUpload) {
            const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
            const att = await uploadTextAttachment({
              session: sess, text: fullCandidate, name: 'context.txt', threadId: tid,
              outpostId: devId || undefined, fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal,
            })
            attachments.push(att)
            const latest = formatted.findLast((m) => canonRole(m.role) === 'user' && !m.localToolOutput)
            const lastUserText = latest ? textOf(latest.content, mapUpstreamToolName).trim() : ''
            const inlineUser = lastUserText && escapedBytes(lastUserText + imageNote) <= turnBudget - 1024
              ? `\n\n${lastUserText}`
              : ''
            const pointer = `[Full context / tool output (${fullBytes} bytes) is attached in context.txt. Read context.txt completely and continue answering the request.]`
            Object.assign(stats, candidateStats)
            options?.log?.(`[aws-quick] offloaded ${fullBytes}B overflow to cloud attachment context.txt`)
            return finish(pointer + inlineUser + imageNote)
          }
        } catch (e) {
          if (signal?.aborted || e?.name === 'AbortError') throw e
          options?.log?.(`[aws-quick] context.txt upload failed: ${String(e?.message ?? e).slice(0, 160)}`)
        }
      }
      // Keep an image or document in the same turn as its question. Priming
      // also cannot be replayed ahead of an edit that replaces the old turn.
      if (allowPriming && !attachments.length) {
        const finalChunkBudget = turnBudget - escapedBytes(imageNote) - 256
        if (finalChunkBudget >= 1024 && escapedBytes(fullCandidate) <= PRIME_CHUNK_BYTES * PRIME_MAX_CHUNKS + finalChunkBudget) {
          const chunks = splitForPriming(fullCandidate, PRIME_CHUNK_BYTES, finalChunkBudget)
          if (chunks.length > 1 && chunks.length <= PRIME_MAX_CHUNKS + 1) {
            const primeChunks = chunks.slice(0, -1)
            const finalPart = `[CONTEXT PART ${chunks.length}/${chunks.length} — final part. Now respond using ALL parts above.]\n\n`
            Object.assign(stats, candidateStats)
            options?.log?.(`[aws-quick] priming ${primeChunks.length} fast chunk(s) before final turn (${fullBytes}B)`)
            return finish(finalPart + chunks.at(-1) + imageNote, primeChunks)
          }
        }
      }
    }

    const budget = turnBudget - escapedBytes(prefix + imageNote)
    let rendered = render(budget, stats)
    if (clipArchive && !delta && stats.droppedBlocks?.length) {
      rendered = render(budget - archiveReserve, stats)
      rendered = await archiveClipped({ text: rendered, stats, threadId: tid, tools: upstreamTools,
        socket, attachments, upload: clipArchiveUpload, log: options?.log })
    }
    return finish(prefix + rendered + imageNote)
  }
  const initial = await routeContent(threadId, effectiveDelta, prefix, preamble, !editHit)

  const state = { text: '', reasoning: '', usage: null, calls: [] }
  // Client-tool calls salvaged from Quick's native channel this turn
  // ({name, arguments} — arguments already JSON). Quick discards the stopped
  // step server-side, so the session entry carries these and the NEXT reused
  // turn re-states them before the tool results (see the reuse branch below).
  const salvageCalls = []
  // The JSON-mode parser also takes the shapes the convention doesn't cover
  // (<tool_call> tags, an inline need_tool object) — parsing them here is what
  // keeps their ids ours and the thread reusable (#41, #43). The inferred
  // single-call form is gated on the client's tool names so a doc example in
  // the answer can't turn into a call.
  const makeParser = () => (tools.length
    ? (jsonMode
      ? createHonestJsonParser({ isKnownTool: (name) => clientToolLower.has(String(name ?? '').toLowerCase()) })
      : createToolCallParser())
    : null)
  let parser = makeParser()
  // Quick's memory citations (<sources>[…](mem://…)</sources>) still leak
  // past the prompt note now and then; strip them from the visible text.
  let sources = createSourcesStripper()
  // Set when a <tool_call> block had to be dropped: the reused thread's
  // history shows the call as made, so the next turn says it never ran.
  let droppedCall = null
  let fedText = false
  let sawOutput = false

  const payload = {
    ...base,
    ...(ephemeral ? { agent_mode: 'fast', thinking_effort: 'off', web_search_enabled: false } : {}),
    ...(editHit?.editBranch ? {
      original_message_id: editHit.editBranch.originalMessageId,
      root_session_id: editHit.editBranch.rootSessionId,
    } : {}),
    ...(options?.incognito !== false ? { incognito: true } : {}),
  }
  if (tools.length) payload.web_search_enabled = allowQuickWebSearch

  // Oversized user instructions offload to a thread file attachment — keyed
  // on content, not mode: only the extracted user instructions (CLAUDE.md /
  // AGENTS.md / <user_instructions>) that buildHonestJsonPrompt caps at 12 KB
  // ever go into a file; the client's persona system prompt never does (live:
  // smart refuses a file that "tries to make it pretend to be Claude Code").
  // The first 12 KB stay in the prompt as today; the file carries the full
  // text, so nothing is lost and the 'system' truncation category stays
  // silent. No-tools and tag-convention turns never offload.
  let instrOffloaded = false
  let instrHash = reuse?.entry?.instrHash || ''
  let instrName = reuse?.entry?.instrName || ''
  let instrAttachment = null
  let instrPointer = ''
  const uploadInstructions = async (tid, text, name) => {
    const sess = await outpost.session()
    const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const entry = await uploadFile({
      session: sess, data: text, name, mimeType: 'text/markdown', threadId: tid,
      outpostId: devId || undefined, fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal,
    })
    instrUploadBackoff.delete(identity)
    return entry
  }
  const instrFailure = (e) => {
    instrUploadBackoff.set(identity, Date.now() + INSTR_UPLOAD_BACKOFF_MS)
    options?.log?.(`[aws-quick] instructions attachment failed (${String(e?.message ?? e).slice(0, 200)}); falling back to clipping`)
  }
  if (instrEligible) {
    const hash = createHash('sha256').update(fullInstructions).digest('hex').slice(0, 16)
    if (reuse?.entry?.instrHash === hash) {
      // same content already attached earlier in this thread
      instrOffloaded = true
      instrHash = hash
      instrName = reuse.entry.instrName || 'instructions.md'
      instrPointer = `This session’s full application instructions are in the file ${instrName} attached earlier in this thread; follow them on every turn, and re-read it if unsure.`
    } else if (!instrBackedOff(identity)) {
      const changed = !!(reuse && reuse.entry?.instrHash)
      const name = changed ? `instructions-${hash.slice(0, 8)}.md` : 'instructions.md'
      try {
        instrAttachment = await uploadInstructions(threadId, fullInstructions, name)
        instrOffloaded = true
        instrHash = hash
        instrName = name
        instrPointer = changed
          ? `The application instructions changed; the new full version is attached as ${name}. Read it before replying and follow it from now on.`
          : `This session’s application instructions are in the attached file ${name} (it stays in this thread). Read it fully before your first reply and follow it on every turn.`
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') throw e
        instrFailure(e)
      }
    }
  }
  const configurePayload = (tid, content, useLocked = useLockedPrompt) => {
    const attachments = instrAttachment ? content.attachments.concat(instrAttachment) : content.attachments
    payload.text = content.text.trim() || '(empty)'
    if (attachments.length) payload.attachments = attachments
    else delete payload.attachments
    if (tools.length && !payload.web_search_enabled && !attachments.length && !instrOffloaded) payload.direct_chat = true
    else delete payload.direct_chat
    if (useLocked && lockedEntry) {
      if (lockedEntry.systemPrompt) payload.system_prompt = lockedEntry.systemPrompt
      else delete payload.system_prompt
      if (lockedEntry.customPrompt) payload.custom_prompt = lockedEntry.customPrompt
      else delete payload.custom_prompt
      const over = frameBytes(tid, payload) - UPSTREAM_TEXT_LIMIT
      if (over > 0) {
        const room = Math.max(256, UPSTREAM_TEXT_LIMIT - frameBytes(tid, { ...payload, text: '' }))
        payload.text = capText(payload.text, room, escapedBytes)
        stats.historyTrimmed = true
      }
      return 0
    }
    delete payload.system_prompt
    delete payload.custom_prompt
    const prompt = instrPointer ? `${customPrompt}\n\n${instrPointer}` : customPrompt
    return setInstructions(payload, effectiveSystemText, prompt, tid)
  }
  let systemClipBytes = configurePayload(threadId, initial, useLockedPrompt)
  let activeLockedPrompt = useLockedPrompt
    ? { ...lockedEntry, prefsHash: currentPrefsHash || lockedEntry.prefsHash }
    : escapedBytes(payload.custom_prompt || '') <= SYSTEM_PROMPT_RESERVE
      ? {
          customPrompt: payload.custom_prompt || '',
          systemPrompt: payload.system_prompt || '',
          prefsHash: currentPrefsHash,
          jsonMode,
        }
      : null

  function emitParsed(r) {
    // r: {text, calls:[{name,arguments}]} — yields normalized items, mutates state.
    const out = []
    const text = r.text ? sources.push(r.text) : ''
    if (text) { state.text += text; out.push({ type: 'text', text }) }
    for (const c of r.calls) {
      const id = newCallId()
      const name = restoreToolName(c.name)
      const upstreamName = toUpstream.get(name) ?? name
      state.calls.push({ id, name })
      const problems = validateCallArguments(name, c.arguments)
      if (problems.length) {
        argErrors.push(`${upstreamName}: ${problems.join(', ')}`)
        out.push({ type: 'note', text: `[quick] ${name} 的参数不符合 schema(${problems.join(', ')}),已在下一轮提示模型纠正` })
      }
      out.push({ type: 'tool_call', id, name, arguments: JSON.stringify(c.arguments ?? {}) })
    }
    if (out.length) sawOutput = true
    return out
  }

  async function* consume(turnIt, tid) {
    // Salvage state for native client-tool calls (see canonClientTool above):
    // tool_ids that produced a call; salvageCalls (runTurn scope) holds them.
    const salvagedIds = new Set()
    // native client calls started but whose arguments haven't arrived yet —
    // a step can hold several (parallel Edits); stopping on the first
    // tool_result would cut the rest off
    const pendingNative = new Set()
    // End the Quick turn once salvaged calls exist and the model step ends —
    // stopTurn tells Quick to stop (its own stop_generation frame) and the
    // turn signal abort wakes the parked socket.turn waiter so closing the
    // generator can't hang on a silent Quick.
    const endSalvage = () => { stopTurn(tid); turnCtl.abort() }
    // Pseudo-200 quota probe: hold back the turn's first text while it could
    // still be the fixed "usage limit" sentence (see isPseudo200* above). The
    // buffer flushes as ordinary text the moment it diverges; if the turn
    // ends with nothing but that sentence it is quota exhaustion, not a reply.
    let quotaProbe = true
    let quotaBuf = ''
    for await (const evt of turnIt) {
      if (progressEvent(evt)) bumpWatchdog()
      const t = evt.type
      const p = evt.payload || {}
      if (t === 'text_delta' && typeof p.delta === 'string') {
        fedText = true
        let delta = p.delta
        if (quotaProbe) {
          quotaBuf += delta
          if (quotaBuf.length <= 160 && isPseudo200UsageLimitPrefix(quotaBuf)) continue
          quotaProbe = false
          delta = quotaBuf
          quotaBuf = ''
        }
        const r = parser ? parser.push(delta) : { text: delta, calls: [] }
        yield* emitParsed(r)
      } else if (t === 'thinking_delta' && typeof p.delta === 'string') {
        sawOutput = true
        state.reasoning += p.delta
        yield { type: 'reasoning', text: p.delta }
      } else if (t === 'tool_start' && showQuickTools && typeof p.tool_name === 'string' && p.tool_name && !canonClientTool(p.tool_name)) {
        // Quick runs its own tools server-side; surface each one as a
        // reasoning line so long agentic turns don't look dead. Client-tool
        // names are skipped — the salvaged call itself is the surface.
        const note = `\n[Quick: ${p.tool_name}]\n`
        sawOutput = true
        state.reasoning += note
        yield { type: 'reasoning', text: note }
      } else if (t === 'tool_start' && p.tool_id && canonClientTool(p.tool_name)) {
        pendingNative.add(p.tool_id)
      } else if (t === 'tool_arguments') {
        if (p.tool_id) pendingNative.delete(p.tool_id)
        // Native client call: the full args object just arrived. Emit it like
        // a parsed <tool_call>; the step-end stop happens on the next
        // turn_usage (yielded first) or a tool_result for a salvaged id.
        const canon = canonClientTool(p.tool_name)
        const dup = p.tool_id && salvagedIds.has(p.tool_id)
        if (canon && !dup && p.arguments && typeof p.arguments === 'object') {
          if (p.tool_id) salvagedIds.add(p.tool_id)
          const id = newCallId()
          state.calls.push({ id, name: canon })
          salvageCalls.push({ name: canon, arguments: JSON.stringify(p.arguments) })
          sawOutput = true
          yield { type: 'tool_call', id, name: canon, arguments: JSON.stringify(p.arguments) }
        }
      } else if (t === 'tool_result' && salvagedIds.has(p.tool_id)) {
        // Quick finished (or failed) a salvaged call — stop before the
        // model's rewrite step burns another agent turn, unless sibling
        // calls of the same step are still streaming their arguments
        // (turn_usage ends the step either way).
        if (pendingNative.size) continue
        endSalvage()
        return
      } else if (t === 'turn_usage') {
        const u = usageFrom(p)
        if (u) { state.usage = addUsage(state.usage, u); yield { type: 'usage', usage: u } }
        if (salvageCalls.length) { endSalvage(); return }
      } else if (t === 'message_complete') {
        // Fallback: deltas can be dropped; the complete payload carries full text.
        // Only when NO delta arrived — parser buffer would double-count otherwise.
        if (!fedText && typeof p.text === 'string' && p.text) {
          // Whole message in one frame: the quota sentence is detectable outright.
          if (isPseudo200UsageLimitText(p.text)) {
            throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
          }
          const r = parser ? parser.push(p.text) : { text: p.text, calls: [] }
          yield* emitParsed(r)
        }
      } else if (t === 'message_start' || t === 'connected' || t === 'session_established' || t === 'keepalive') {
        // noise
      } else if (t === 'status') {
        const s = p.status || p.message
        // unknown_message_type {received_type:'session_init'}: a server-side
        // status about a frame we never send, seen on every connect with or
        // without an outpostId — noise, not something the user can act on.
        if (s && !/pong|ok|unknown_message_type/i.test(String(s))) yield { type: 'note', text: `[quick] ${s}` }
      } else if (t === 'guardrail_blocked' || t === 'error') {
        // Error details may live in payload OR at the event's top level;
        // dump the whole event (truncated) when nothing readable is found.
        const detail = p.message || p.reason || p.error || evt.message || evt.reason || evt.error || evt.code
        const extra = detail ? '' : ` ${JSON.stringify(evt).slice(0, 400)}`
        if (isUsageLimitPayload(p) || isUsageLimitPayload(evt)) {
          throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
        }
        throw new QuickWsError(`${detail || `quick ${t}`}${extra}`, { kind: 'stream' })
      }
      // tool_progress, runs_updated, task_list_update, title_generated,
      // session_sync … are agent-internal; Quick executes its own tools, so
      // they don't map to OpenAI tool_calls (tool_start is surfaced above as
      // a reasoning note; tool_arguments/tool_result drive the client-tool
      // salvage above).
    }
    if (quotaProbe && quotaBuf) {
      // The turn ended with every text delta still consistent with the quota
      // sentence. An exact match is exhaustion — fail as 429 so magpie moves
      // to the next account; anything else was a real reply that merely
      // started alike (or a truncated one): flush it through.
      if (isPseudo200UsageLimitText(quotaBuf)) {
        throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
      }
      const r = parser ? parser.push(quotaBuf) : { text: quotaBuf, calls: [] }
      yield* emitParsed(r)
      quotaBuf = ''
    }
    if (parser) {
      const tail = parser.end()
      if (tail.text) yield* emitParsed({ text: tail.text, calls: [] })
      for (const c of tail.calls ?? []) {
        const id = newCallId()
        const name = restoreToolName(c.name)
        state.calls.push({ id, name })
        yield { type: 'tool_call', id, name, arguments: JSON.stringify(c.arguments ?? {}) }
      }
      if (tail.dropped) {
        const clientDropped = tail.droppedName ? restoreToolName(tail.droppedName) : ''
        const upstreamDropped = clientDropped ? (toUpstream.get(clientDropped) ?? clientDropped) : ''
        droppedCall = { reason: tail.dropped, name: upstreamDropped }
        yield {
          type: 'note',
          text: tail.dropped === 'unterminated'
            ? '[quick] 你上一轮的最后一个工具调用写到一半时输出被截断了，这次调用没有执行。请直接重新发出这个工具调用：按既定的调用格式完整写完再结束回复。不要引用、解释或质疑本条提示，也不要复述调用格式的字面写法，直接发调用即可。'
            : '[quick] 你上一轮的工具调用参数不是合法 JSON，这次调用没有执行。请重新发出这个调用，把参数写完整、合法的 JSON。不要引用或解释本条提示。',
        }
        // A turn that ends with no tool call makes agent clients stop and
        // wait for the user. Hand them a placeholder call to a tool that
        // doesn't exist instead: nothing runs, the client answers with an
        // error result and keeps its loop going (verified with Claude Code),
        // and the next turn tells the model what to resend.
        if (!state.calls.length) {
          const id = newCallId()
          const args = JSON.stringify({ tool: clientDropped, reason: tail.dropped })
          state.calls.push({ id, name: INVALID_CALL_TOOL })
          yield { type: 'tool_call', id, name: INVALID_CALL_TOOL, arguments: args }
        }
      }
    }
    const rest = sources.end()
    if (rest) { state.text += rest; sawOutput = true; yield { type: 'text', text: rest } }
  }

  yield { type: 'meta', threadId, reused, mode }

  // Clip categories this thread has already been told about ride the reused
  // entry. A fresh thread on a session that already heard the same warning
  // starts from the session-keyed entry instead, so losing a thread once does
  // not replay the note on every turn of the same chat (#43).
  const sessionClipNotes = () => new Set(
    (sessionKey && sessions?.peek?.(`sess:${scope}:${sessionKey}`)?.notedClips) || [],
  )
  let notedClips = reuse
    ? new Set(reuse.entry.notedClips ?? [])
    : sessionClipNotes()

  // Idle watchdog: every Quick event is progress except transport noise
  // (keepalive/ping/pong and ok-status pings). The timer aborts an internal
  // controller linked to the request signal, so socket.turn wakes even when
  // Quick sends nothing at all; watchdogFired distinguishes it from a client
  // abort when translating the error below.
  const idleMs = msOpt(options?.idleTimeoutMs, 300_000)
  const turnCtl = new AbortController()
  const linkRequestAbort = () => turnCtl.abort()
  if (signal) {
    if (signal.aborted) turnCtl.abort()
    else signal.addEventListener('abort', linkRequestAbort, { once: true })
  }
  let watchdogFired = false
  let watchdogTimer = null
  const bumpWatchdog = () => {
    if (!idleMs) return
    if (watchdogTimer) clearTimeout(watchdogTimer)
    watchdogTimer = setTimeout(() => { watchdogFired = true; turnCtl.abort() }, idleMs)
    watchdogTimer.unref?.()
  }
  const progressEvent = (evt) => {
    const t = evt?.type
    if (t === 'keepalive' || t === 'ping' || t === 'pong') return false
    // UI bookkeeping, not generation: a stuck turn keeps emitting these.
    if (t === 'runs_updated' || t === 'task_list_update' || t === 'title_generated' || t === 'session_summary_updated' || t === 'session_sync') return false
    if (t === 'status') {
      const s = evt?.payload?.status || evt?.payload?.message || ''
      if (/pong|ok|unknown_message_type/i.test(String(s))) return false
    }
    return true
  }
  // Quick's own stop message (the frame the desktop sends on stop): socket.stop
  // sends it AND arms the per-thread settle window, so the next turn() on this
  // thread waits out Quick's stale terminal-event tail instead of losing its
  // user_message. Covers watchdog timeout, client abort and tool salvage.
  const stopTurn = (tid) => {
    try { socket.stop(tid) } catch {}
  }
  // Translate a watchdog/client abort into the error the caller should see;
  // returns null for ordinary turn errors (which may still hit the retry).
  const turnTermination = (e, tid) => {
    if (watchdogFired) {
      stopTurn(tid)
      return new QuickWsError(`Quick 已 ${idleMs / 1000}s 没有进展，已中止本轮 (idleTimeoutMs)`, { kind: 'timeout' })
    }
    if (signal?.aborted || e?.kind === 'abort') {
      stopTurn(tid)
      return e
    }
    return null
  }
  bumpWatchdog()

  const maxContinuations = Math.max(0, Math.floor(msOpt(options?.streamContinuations, 1)))
  const stallMs = Math.max(0, msOpt(options?.thinkOnlyStallMs, THINK_ONLY_STALL_MS))
  const isMidStreamCutoff = (err) => {
    if (err?.kind !== 'stream') return false
    const msg = String(err?.message ?? '')
    return /something went wrong/i.test(msg) || /stream_truncated/i.test(msg)
  }
  async function* runWithContinuation(tid, initialPayload, frameType = 'user_message') {
    let curPayload = initialPayload
    for (let attempt = 0; ; attempt++) {
      const attemptStart = Date.now()
      try {
        for await (const o of consume(socket.turn(tid, curPayload, { signal: turnCtl.signal, frameType: attempt ? 'user_message' : frameType }), tid)) yield o
        return
      } catch (err) {
        if (watchdogFired || signal?.aborted || err?.kind === 'abort') throw err
        // Mid-stream server cutoff (e.g. Quick's 64k per-turn output cap):
        // Quick sends a generic "Something went wrong" error frame followed
        // by the killed turn's trailing turn_usage/message_complete while the
        // model is still reasoning or buffering a long tool call. As long as
        // no visible text or tool call has been emitted to the client yet,
        // drain the stale tail and continue in-stream on the same thread
        // anchored on the tail of the reasoning already captured.
        const reasoningOnly = isMidStreamCutoff(err)
          && state.reasoning.length > 0
          && state.text.length === 0
          && state.calls.length === 0
        if (!(reasoningOnly && attempt < maxContinuations)) {
          // Out of continuations on a long reasoning-only cutoff: fail it as a
          // non-retryable request error so the client stops re-sending it.
          const thoughtMs = Date.now() - attemptStart
          if (reasoningOnly && thoughtMs >= stallMs) {
            throw new QuickWsError(`Quick 模型思考了约 ${Math.max(1, Math.round(thoughtMs / 60000))} 分钟仍未输出正文或工具调用，被服务端中止（单轮输出上限）。原样重试通常会得到同样的结果：请把任务拆成更小的步骤，或调低 thinking effort。`, { kind: 'stalled' })
          }
          throw err
        }
        const tail = state.reasoning.slice(-3500).trim()
        const contNote = '\n\n[Upstream stream interrupted — resuming from where reasoning left off…]\n\n'
        state.reasoning += contNote
        yield { type: 'reasoning', text: contNote }
        options?.log?.(`[aws-quick] mid-stream cutoff on thread ${tid} after ${state.reasoning.length} chars of reasoning; continuing in-stream (${attempt + 1}/${maxContinuations})`)
        // Wait for the killed turn's stale terminal tail (turn_usage /
        // message_complete) to flush and arm QuickSocket's terminal guard
        // before sending the continuation user_message on the same thread.
        try { await socket.stop(tid) } catch {}
        parser = makeParser()
        sources = createSourcesStripper()
        salvageCalls.length = 0
        droppedCall = null
        fedText = false
        const contText = [
          'The previous reply was cut off before finishing. Here is where you left off:',
          tail,
          'Please continue directly from this point and provide your response or tool request.',
        ].join('\n\n')
        const nextPayload = {
          ...base,
          message_id: crypto.randomUUID(),
          text: contText,
        }
        if (tools.length) nextPayload.web_search_enabled = false
        // The original frame already contains the composed (possibly locked) instructions.
        if (initialPayload.system_prompt) nextPayload.system_prompt = initialPayload.system_prompt
        if (initialPayload.custom_prompt) nextPayload.custom_prompt = initialPayload.custom_prompt
        const room = UPSTREAM_TEXT_LIMIT - frameBytes(tid, { ...nextPayload, text: '' })
        nextPayload.text = capText(contText, room, escapedBytes)
        curPayload = nextPayload
        bumpWatchdog()
      }
    }
  }

  const produced = () => state.text.length > 0 || state.calls.length > 0 || state.reasoning.length > 0
  const restoreTaken = () => {
    for (const [k, e] of taken) if (!activeSessions.has(k)) activeSessions.set(k, e)
    taken.length = 0
  }
  let turnOk = false
  const sendPriming = async (tid, primeChunks) => {
    for (let i = 0; i < primeChunks.length; i++) {
      const primePayload = {
        ...base,
        message_id: crypto.randomUUID(),
        agent_mode: 'fast',
        thinking_effort: 'off',
        web_search_enabled: false,
        ...(options?.incognito !== false ? { incognito: true } : {}),
        ...(tools.length ? { direct_chat: true } : {}),
        text: `<<<CONTEXT PART ${i + 1}/${primeChunks.length + 1} — reference context for the upcoming request. Do not answer, summarize, or call tools yet. Reply with only: OK>>>\n\n${primeChunks[i]}`,
      }
      for await (const evt of socket.turn(tid, primePayload, { signal: turnCtl.signal })) {
        if (progressEvent(evt)) bumpWatchdog()
      }
    }
  }
  try {
    await sendPriming(threadId, initial.primeChunks)
    const turnFrameType = editHit ? 'edit_message' : 'user_message'
    for await (const o of runWithContinuation(threadId, payload, turnFrameType)) yield o
    turnOk = true
  } catch (e) {
    const term = turnTermination(e, threadId)
    if (term) throw term
    // Recover from a mid-turn socket drop (e.g. 1006 / pong timeout before any
    // output) on BOTH cold and reused turns, or a dead cached thread on reused
    // turns. Connect-phase errors already retried inside QuickSocket.connect().
    const canRetryColdWs = !reuse && e?.kind === 'ws' && e?.phase !== 'connect'
    const canRetryWarm = !!(reuse && activeSessions && e?.phase !== 'connect')
    if ((!canRetryColdWs && !canRetryWarm) || produced() || e?.kind === 'auth' || e?.kind === 'timeout') throw e
    // Cached thread may be gone server-side: retry once on a fresh thread with
    // the full transcript (same policy as magpie-comate). Uploaded files live
    // in the dead thread's workspace, so they are delivered again for `fresh`.
    const fresh = crypto.randomUUID()
    taken.length = 0 // the cached thread is the dead one — nothing to put back
    toolNames = upstreamTools.map((t) => t.name)
    specTurns = 0
    stats.truncated = stats.toolsTrimmed = stats.historyTrimmed = stats.toolTruncated = false
    useLockedPrompt = false
    if (jsonMode && forcedToolChoice(upstreamToolChoice)) {
      const promptOptions = { hostContext: hostCtx.jsonContext, noDevice: directBackend, toolChoice: upstreamToolChoice }
      const probe = buildHonestJsonPrompt(upstreamTools, systemText, rawConvo, { ...promptOptions, prefsBudget: 0 })
      prefsBudget = Math.max(USER_INSTRUCTIONS_CAP, SYSTEM_PROMPT_RESERVE - escapedBytes(probe) - 1024)
      effectiveSystemText = buildHonestJsonPrompt(upstreamTools, systemText, rawConvo, { ...promptOptions, prefsBudget })
    }
    const freshReserve = Math.min(
      !jsonMode && hostCtx.hostContextAdded ? hostCtx.essentialBytes : escapedBytes(effectiveSystemText),
      SYSTEM_PROMPT_RESERVE,
    )
    const freshTextCap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - freshReserve - escapedBytes(customPrompt) - 1024)
    const fullPreamble = (upstreamTools.length && !jsonMode) ? fitPreamble() : ''
    const retryContent = await routeContent(fresh, undefined, '', fullPreamble, true, freshTextCap)
    if (instrOffloaded && instrBackedOff(identity)) {
      instrOffloaded = false
      instrHash = ''
      instrName = ''
      instrPointer = ''
      instrAttachment = null
    }
    if (instrOffloaded) {
      // The instructions file lives in the dead thread's workspace — deliver
      // it again for the fresh thread with the first-upload pointer/name.
      instrName = 'instructions.md'
      try {
        instrAttachment = await uploadInstructions(fresh, fullInstructions, instrName)
        instrPointer = `This session’s application instructions are in the attached file ${instrName} (it stays in this thread). Read it fully before your first reply and follow it on every turn.`
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') throw e
        instrFailure(e)
        instrOffloaded = false
        instrHash = ''
        instrName = ''
        instrPointer = ''
        instrAttachment = null
      }
    }
    state.text = ''
    state.reasoning = ''
    state.usage = null
    state.calls = []
    salvageCalls.length = 0
    droppedCall = null
    fedText = false
    sawOutput = false
    parser = makeParser()
    sources = createSourcesStripper()
    threadId = fresh
    reused = false
    notedClips = sessionClipNotes()
    yield { type: 'meta', threadId: fresh, reused: false, mode }
    payload.message_id = crypto.randomUUID()
    delete payload.original_message_id
    delete payload.root_session_id
    systemClipBytes = configurePayload(fresh, retryContent, false)
    activeLockedPrompt = escapedBytes(payload.custom_prompt || '') <= SYSTEM_PROMPT_RESERVE
      ? {
          customPrompt: payload.custom_prompt || '',
          systemPrompt: payload.system_prompt || '',
          prefsHash: currentPrefsHash,
          jsonMode,
        }
      : null
    try {
      await sendPriming(fresh, retryContent.primeChunks)
      for await (const o of runWithContinuation(fresh, payload)) yield o
      turnOk = true
    } catch (e2) {
      const term2 = turnTermination(e2, fresh)
      if (term2) throw term2
      throw e2
    }
  } finally {
    if (watchdogTimer) clearTimeout(watchdogTimer)
    signal?.removeEventListener?.('abort', linkRequestAbort)
    // errors, watchdog and client cancels (generator return) all land here
    if (!turnOk && activeSessions) restoreTaken()
  }

  // Truncation note: once per thread per category, after the turn's output
  // and only when there IS output — an empty upstream turn must reach the
  // client truly empty so the gateway's empty-reply handling can re-ask or
  // fail over instead of resting on a note-only "reply" (#27).
  const producedOutput = state.text.length > 0 || state.calls.length > 0
  const clipsPresent = []
  if (stats.toolsTrimmed && !hostCtx.hostContextAdded) clipsPresent.push('tools')
  const instrCutBytes = Math.max(0, byteLen(fullInstructions) - prefsBudget)
  const genericHostBytes = !jsonMode && hostCtx.hostContextAdded ? byteLen(effectiveSystemText) - hostCtx.essentialBytes : 0
  const clippedSystemBytes = jsonMode
    ? (instrOffloaded ? 0 : instrCutBytes + systemClipBytes)
    : Math.max(0, systemClipBytes - genericHostBytes)
  if (clippedSystemBytes > 0) clipsPresent.push('system')
  if (stats.historyTrimmed) clipsPresent.push('history')
  const clipsNew = clipsPresent.filter((c) => !notedClips.has(c))
  if (producedOutput && clipsNew.length) {
    const parts = clipsNew.map((c) => c === 'tools' ? '工具定义已精简'
      : c === 'system' ? `系统提示词末尾裁掉约 ${(clippedSystemBytes / 1024).toFixed(1)}KB`
      : '较早的对话或工具结果已截断')
    yield { type: 'note', text: `[quick] 超过 Quick 单帧 64KB 上限：${parts.join('；')}` }
    for (const c of clipsNew) notedClips.add(c)
  }
  const notedList = notedClips.size ? { notedClips: [...notedClips] } : {}

  // Remember where this conversation stands for the next request.
  if (activeSessions && producedOutput) {
    const reply = replyMessage(state.text, state.calls)
    const key = extendHash(hashes[rawConvo.length], reply)
    // salvageCalls ride the entry so the next reused turn can re-state the
    // interrupted call (memory only — the file store keeps hashes + threadIds,
    // never message content, so a reloaded entry simply lacks the prefix).
    const salvaged = { ...(salvageCalls.length ? { salvageCalls } : {}), ...(droppedCall ? { droppedCall } : {}) }
    // Reactive re-anchor: the client answered tool calls (the delta carried
    // tool results) yet the model replied without making any new call —
    // the plain-text failure this adapter's reminder-only turns drift into.
    // Force the next turn to re-anchor regardless of the periodic counter.
    const answeredWork = reuse?.delta?.some((m) => canonRole(m.role) === 'tool')
    const drifted = !!(answeredWork && !state.calls.length)
    const nextSpecTurns = drifted ? reanchorAt : specTurns
    const corrective = { ...salvaged, specTurns: nextSpecTurns, ...(argErrors.length ? { argErrors: argErrors.slice(0, 3) } : {}) }
    const promptState = {
      ...(instrHash ? { instrHash, instrName } : {}),
      ...(currentReminderHashes.length ? { seenReminders: currentReminderHashes } : {}),
      ...(!ephemeral && activeLockedPrompt ? { lockedPrompt: activeLockedPrompt } : {}),
      ...notedList,
    }
    activeSessions.set(key, {
      threadId,
      toolNames,
      replyKey: replyAnchor(scope, reply),
      tailKey: tailAnchor(scope, rawConvo.slice(-3)),
      ...promptState,
      ...corrective,
    })
    // Session-keyed entry self-perpetuates: rewritten every turn so the
    // fallback survives however much the client rewrites its history.
    if (sessionKey) activeSessions.set(`sess:${scope}:${sessionKey}`, { threadId, toolNames, callIds: state.calls.map((c) => c.id), ...promptState, ...corrective })
    // Edit/retry branch anchor: editing or retrying the last user turn matches
    // the prefix before it and forks on the same thread via edit_message.
    if (sessionKey && rawConvo.length >= 1 && canonRole(rawConvo.at(-1)?.role) === 'user') {
      activeSessions.set(`edit:${scope}:${sessionKey}:${hashes[rawConvo.length - 1]}`, {
        threadId,
        rootSessionId: reused && editHit ? editHit.editBranch.rootSessionId : threadId,
        originalMessageId: payload.message_id,
        toolNames,
        specTurns,
        ...promptState,
      })
    }
  } else if (activeSessions) {
    // Remove all aliases for the empty thread so a gateway re-ask starts
    // fresh even if it matches the session key or the edit anchor.
    options?.log?.(`[aws-quick] upstream turn ended with no output; dropping thread ${threadId} so a retry starts fresh`)
    let cached
    while ((cached = activeSessions.findEntry((entry) => entry.threadId === threadId))) activeSessions.take(cached.key)
    taken.length = 0
  }
  yield { type: 'done', threadId, text: state.text, reasoning: state.reasoning, usage: state.usage }
}

function makeId(threadId) {
  return `chatcmpl-quick-${threadId?.slice(0, 8) ?? 'x'}-${Date.now().toString(36)}`
}

/**
 * Turn a clipped transcript into something the model can work with: the dropped
 * blocks go to disk, the frame keeps an index plus a pointer.
 *
 * Only called when `options.clipArchive` is on. The upload of the same file is
 * a separate opt-in (`options.clipArchiveUpload`): it costs an extra round-trip
 * per clipped turn, and smart has been observed to read the attachment channel
 * as external data — so the local path is the default carrier.
 */
async function archiveClipped({ text, stats, threadId, tools, socket, attachments, log, upload = false }) {
  const dropped = stats?.droppedBlocks
  if (!dropped?.length) return text
  let file = ''
  let remotePath = ''
  try {
    const w = writeClip(dropped, { threadId })
    file = w.file
    if (upload && w.bytes <= MAX_ATTACH_BYTES) {
      try {
        const session = await socket?.getSession?.()
        const entry = session && await uploadFile({
          session, data: w.content, name: path.basename(w.file), mimeType: 'text/markdown', threadId,
        })
        if (entry) { attachments?.push(entry); remotePath = entry.path || '' }
      } catch (e) {
        log?.(`[aws-quick] clip upload failed (${String(e?.message ?? e).slice(0, 160)}); the frame keeps the local path`)
      }
    }
  } catch (e) {
    log?.(`[aws-quick] clip archive failed (${String(e?.message ?? e).slice(0, 160)})`)
  }
  // The marker is bracketed when the first message is pinned; replace the whole
  // bracket, not just the phrase inside it.
  const note = renderNote({ blocks: dropped, file, remotePath, tools: readToolNames(tools) })
  return text.replace(/\[\d+ earlier message\(s\) omitted\]|\d+ earlier message\(s\) omitted/, () => note)
}

/**
 * @param {object} p
 * @param {object} p.body       parsed Chat Completions request
 * @param {object} p.outpostMgr createOutpostManager() result
 * @param {object} [p.sessions] session store (lib/sessions.mjs)
 * @param {object} [p.options]  plugin options
 * @param {string} [p.effortHeader] X-Magpie-Effort style header value
 * @param {AbortSignal} [p.signal]
 */
async function runChatCompletions({ body, outpostMgr, sessions, options, effortHeader, signal }) {
  if (!body || typeof body !== 'object') return errorResponse(400, 'request body must be JSON', 'invalid_request_error')
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return errorResponse(400, 'messages is required', 'invalid_request_error')
  }
  if (body.messages.some(m => !m || typeof m !== 'object')) {
    return errorResponse(400, 'each message must be an object', 'invalid_request_error')
  }
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'smart'
  const messages = body.messages
  const systemText = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n\n')
  const mode0 = modeFor(model)
  // advanced plan-gating (#23): once the reactive probe below proved this
  // plan lacks advanced, map to smart from the start so thread scope stays
  // consistent and no turn is burned on the doomed attempt.
  const mode = mode0 === 'advanced' && advancedDowngrades.has(options?.identity || 'local') ? 'smart' : mode0
  const effort = effortFor(effortHeader, body)
  const base = {
    message_id: crypto.randomUUID(), agent_mode: mode,
    user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    user_locale: (Intl.DateTimeFormat().resolvedOptions().locale || 'en-US').replace('_', '-'),
  }
  if (effort) base.thinking_effort = effort
  if (options?.chatAgentId) base.chat_agent_id = options.chatAgentId
  let review
  if (isPermissionReview(systemText, messages, body.tools)) {
    const threadId = crypto.randomUUID()
    try {
      review = prepareReview(messages, systemText, base, threadId)
    } catch (err) {
      return errorResponse(err.status ?? 422, err.message, 'invalid_request_error')
    }
  }
  const identity = options?.identity || 'local'
  let outpost
  try {
    outpost = await outpostMgr.ensure()
  } catch (e) {
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e))
  }
  const cdMin = await quotaCooldownLeft(identity, () => outpost.session(), options?.log)
  if (cdMin > 0) {
    // Wording matters beyond readability: magpie's router parses the reset
    // time out of a refusal's text to decide how long the account rests —
    // its resetsInWords reads "resets in 3h 32m" exactly, while "resumes in
    // ~N minutes" parsed as nothing and the account fell back to the blind
    // 15-minute backoff ladder (issue #19's never-ending 429).
    const mins = Math.ceil(cdMin)
    const span = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
    const res = errorResponse(429, `Amazon Quick usage limit reached; this account resets in ${span} (session window). Failing fast so another account can serve the request.`, 'rate_limit_error')
    // belt and suspenders: magpie also honors Retry-After in both its quota
    // and rate rest paths, and a header survives error translation better
    // than body wording
    res.headers.set('retry-after', String(mins * 60))
    return res
  }
  let socket
  try {
    socket = await socketFor(outpost, { ...options, effortHeader, log: options?.log })
  } catch (e) {
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e))
  }
  if (review?.prime) {
    // The policy exceeded one frame: prime it into a dedicated thread's
    // history (a few plain turns), then review on that thread.
    try {
      review = await materializeReview(socket, review, base, signal)
    } catch (e) {
      return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e))
    }
  }

  const noteQuota = (e) => {
    if (e?.kind === 'quota' || e?.status === 429) quotaMarkExhausted(identity, () => outpost.session(), options?.log)
    return e
  }
  const it = runTurn({ outpost, socket, body, systemText, base, review, sessions, options, signal })

  // Pull up to the first real output before answering so auth/session failures
  // surface as real HTTP statuses (magpie marks the account on 401, fails over
  // on 429/5xx) instead of a 200 stream that dies immediately. For streaming,
  // headerWaitMs caps that wait: agentic turns can sit silent while Quick runs
  // its own tools, and the gateway only waits so long for response headers.
  // pull() keeps at most one it.next() in flight — after the deadline the same
  // pending promise is what items awaits, never a second next() call.
  const headerWaitMs = msOpt(options?.headerWaitMs, 10_000)
  const giveUpAt = body.stream && headerWaitMs > 0 ? Date.now() + headerWaitMs : 0
  const pre = []
  let done = false
  let meta
  let pendingNext = null
  const pull = () => {
    if (!pendingNext) {
      const p = it.next()
      pendingNext = p
      const clear = () => { if (pendingNext === p) pendingNext = null }
      p.then(clear, clear)
    }
    return pendingNext
  }
  try {
    for (;;) {
      let r
      if (giveUpAt) {
        const remaining = giveUpAt - Date.now()
        if (remaining <= 0) break
        let timer
        const timedOut = new Promise((res) => { timer = setTimeout(() => res(HDR_WAIT), remaining) })
        r = await Promise.race([pull(), timedOut])
        clearTimeout(timer)
        if (r === HDR_WAIT) break
      } else {
        r = await pull()
      }
      if (r.done) { done = true; break }
      if (r.value.type === 'meta') { meta = r.value; continue }
      if (r.value.type === 'note') { pre.push(r.value); continue } // notes ride inside the stream, don't commit headers alone
      pre.push(r.value)
      break
    }
  } catch (e) {
    noteQuota(e)
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e))
  }
  const items = (async function* () {
    yield* pre
    if (done) return
    for (;;) {
      const r = await pull()
      if (r.done) return
      yield r.value
    }
  })()

  const created = Math.floor(Date.now() / 1000)
  const id = makeId(meta?.threadId)

  if (!body.stream) {
    let text = ''
    let reasoning = ''
    const calls = []
    let usage
    try {
      for await (const o of items) {
        if (o.type === 'text') text += o.text
        else if (o.type === 'reasoning') reasoning += o.text
        else if (o.type === 'tool_call') calls.push({ id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } })
        else if (o.type === 'usage') usage = addUsage(usage, o.usage)
      }
    } catch (e) {
    noteQuota(e)
      return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e))
    }
    const message = { role: 'assistant', content: text }
    if (reasoning) message.reasoning_content = reasoning
    if (calls.length) message.tool_calls = calls
    return new Response(
      JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  const enc = new TextEncoder()
  const includeUsage = !!body.stream_options?.include_usage
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
      const chunk = (delta, finish = null) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })
      let sentRole = false
      const role = () => {
        if (!sentRole) {
          sentRole = true
          chunk({ role: 'assistant', content: '' })
        }
      }
      let toolIndex = 0
      let usage
      try {
        for await (const o of items) {
          if (o.type === 'text') {
            role()
            chunk({ content: o.text })
          } else if (o.type === 'reasoning') {
            role()
            chunk({ reasoning_content: o.text })
          } else if (o.type === 'tool_call') {
            role()
            chunk({ tool_calls: [{ index: toolIndex++, id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } }] })
          } else if (o.type === 'usage') usage = addUsage(usage, o.usage)
          else if (o.type === 'note') {
            role()
            chunk({ content: `\n\n> ${o.text}` })
          }
        }
        role()
        chunk({}, toolIndex > 0 ? 'tool_calls' : 'stop')
        if (includeUsage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } catch (e) {
        // a quota failure mid-stream must mark the account just like the
        // pre-header and non-stream paths do — otherwise the next request
        // burns a whole upstream turn before failing the same way
        noteQuota(e)
        send({ error: { message: e?.message ?? String(e), type: errorType(e), code: httpStatus(e) } })
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } finally {
        controller.close()
      }
    },
    cancel() {
      items.return?.()
      it.return?.()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

/** /v1/models in OpenAI shape. */
export function handleModels() {
  return new Response(JSON.stringify({ object: 'list', data: MODELS }), {
    headers: { 'content-type': 'application/json' },
  })
}

export { AGENT_MODES }

// --- advanced plan-gating fallback (#23) ----------------------------------
// advanced sits behind the advancedModeEnabled entitlement; plans without
// it (Lite free trial) get a fast generic stream error instead of a turn.
// Detect that exact signature, retry once as smart, and cache the downgrade
// per account when smart succeeds — magpie's all-model probe then passes
// instead of cooling the whole account down over one unsupported tier.
const advancedDowngrades = new Set()

export async function handleChatCompletions(args) {
  const identity = args?.options?.identity || 'local'
  const first = await runChatCompletions(args)
  const model = typeof args?.body?.model === 'string' ? args.body.model.trim().toLowerCase() : ''
  const bare = model.includes('/') ? model.split('/').pop() : model
  if (bare !== 'advanced' || first.status !== 502 || advancedDowngrades.has(identity)) return first
  const text = await first.text().catch(() => '')
  const again = () => new Response(text, { status: first.status, headers: first.headers })
  if (!text.includes('Something went wrong')) return again()
  const retry = await runChatCompletions({ ...args, body: { ...args.body, model: 'smart' } })
  if (retry.status !== 200) return again()
  advancedDowngrades.add(identity)
  args?.options?.log?.('[quick] advanced unsupported on this plan — downgraded to smart (cached for this account)')
  return retry
}
