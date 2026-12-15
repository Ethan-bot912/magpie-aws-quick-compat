// Quick thread reuse.
//
// Same problem as magpie-comate: OpenAI clients resend the whole history every
// request, while the Quick bidi socket keeps server-side history per thread_id.
// We recognise a request as the continuation of a thread we answered by hashing
// its message chain:
//
//   scope = H(account, agent_mode, system prompt, tool schemas)
//   key   = H(scope, m1, …, mk, our reply)
//
// A later request whose messages start with exactly that prefix continues the
// same Quick thread with only the messages after it. Anything else (edited or
// branched history, changed system prompt/tools/mode, expired or evicted
// entry) starts a fresh thread. Entries are claimed when used so a retry never
// replays a turn. Memory only.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { textOf, canonRole } from './translate.mjs'

// 24h idle TTL: real agent sessions pause far longer than 30min between turns.
// A stale threadId is safe — the handler retries once on a fresh thread.
export const SESSION_DEFAULTS = Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, max: 200 })

// Truncation-note categories a thread has already been told about (#27).
const CLIP_CATEGORIES = new Set(['tools', 'system', 'history'])

const sha = (s) => createHash('sha256').update(s).digest('hex')
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

// Adapter notes stream to the client inside the assistant content
// (`\n\n> [quick] …`); clients echo them back on the next request, which must
// not change how the reply hashes — the cached reply holds only model text (#41).
const QUICK_NOTE = /(?:^|\n)[ \t]*>[ \t]*\[quick\][^\n]*/g

// A tool call the adapter surfaced is transport state, not conversation text.
// The block we parsed it out of never reaches `state.text`, and a gateway that
// re-parsed the same block out of our text drops it from the assistant content
// while handing back its own ids (`call_text_N`) — so an assistant message that
// carried a call is hashed by its remaining prose plus the call identities (#41).
const CALL_MARKUP = [
  /```[ \t]*(?:json)?[ \t]*\r?\n[ \t]*\{\s*"status"\s*:\s*"need_tool"[\s\S]*?(?:```|$)/gi,
  /<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi,
]

/** Assistant text with any serialised tool-call block removed. */
function stripCallMarkup(s) {
  let out = String(s ?? '')
  for (const re of CALL_MARKUP) out = out.replace(re, '')
  return out
}

/**
 * Tool names of the call blocks serialised in assistant text, in order.
 * A message that carried calls only as text (the pre-fix leak, or an echo the
 * gateway turned back into calls) still has to hash like the calls it meant.
 */
function callNamesInText(s) {
  const names = []
  const text = String(s ?? '')
  for (const re of [CALL_MARKUP[0], CALL_MARKUP[1]]) {
    const scan = new RegExp(re.source, re.flags)
    let m
    while ((m = scan.exec(text)) !== null) {
      for (const n of m[0].matchAll(/"name"\s*:\s*"([^"\\]{1,128})"/g)) names.push(n[1].toLowerCase())
    }
  }
  return names
}

// The gateway's text-call fallback ids (`call_text_N`) are transport state:
// they appear only when a call leaked as text and the gateway re-parsed it,
// so they hash by position. Our own ids (call_<uuid>) round-trip verbatim and
// are the cross-subagent discriminator — a Claude Code subagent whose history
// prefix-matches the parent's must not hash-match the parent's thread (#41).
const isGw = (id) => /^call_text_\d+$/i.test(String(id ?? ''))

/** Canonical form of one message, tolerant to client/gateway rewrites. */
export function canonMessage(m) {
  if (!m) return ''
  const role = canonRole(m.role)
  if (role === 'assistant') {
    // Arguments get re-serialised and reasoning is often dropped, so a call is
    // its id plus name — except gateway text-call ids, which hash by position
    // (lower-cased on both sides, like the names recovered from text).
    const text = textOf(m.content)
    let calls
    if (m.tool_calls?.length) {
      calls = m.tool_calls
        .map((c, i) => isGw(c.id)
          ? `#${i}:${String(c.function?.name ?? '').toLowerCase()}`
          : `${c.id ?? ''}:${c.function?.name ?? ''}`)
        .join(',')
    } else {
      // No structured calls but call blocks in the text: those WERE the calls.
      calls = callNamesInText(text).map((n, i) => `#${i}:${n}`).join(',')
    }
    return `assistant|${norm(stripCallMarkup(text).replace(QUICK_NOTE, ''))}|${calls}`
  }
  // A tool result is identified by what it says plus the call it answers —
  // own ids discriminate between subagents; gateway text-call ids are the same
  // transport state as above and hash empty.
  if (role === 'tool') {
    const id = m.tool_call_id ?? m.id ?? ''
    return `tool|${isGw(id) ? '' : id}|${norm(textOf(m.content))}`
  }
  if (m.role === 'function') return `function|${m.name ?? ''}|${norm(textOf(m.content))}`
  return `${role}|${norm(textOf(m.content))}`
}

/** Assistant message as we answered it (text + any tool calls we emitted). */
export function replyMessage(text, toolCalls) {
  const m = { role: 'assistant', content: text ?? '' }
  if (toolCalls?.length) {
    m.tool_calls = toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name ?? c.function?.name, arguments: c.arguments ?? c.function?.arguments ?? '{}' },
    }))
  }
  return m
}

export function sessionScope(identity, agentMode, systemText, tools) {
  return sha(`${sha(`quick:${identity}`)}|${agentMode}|${sha(norm(systemText))}|${sha(JSON.stringify(tools ?? []))}`)
}

/** h[k] = hash of the first k messages under scope (h[0] = scope). */
export function chainHashes(scope, messages) {
  const h = [scope]
  for (const m of messages) h.push(sha(`${h[h.length - 1]}\n${canonMessage(m)}`))
  return h
}

export const extendHash = (prev, m) => sha(`${prev}\n${canonMessage(m)}`)

/**
 * Fuzzy-resume anchors. Agents like pi run context extensions that prune or
 * rewrite old history, which breaks the strict prefix chain. Our own reply
 * echo plus the messages that preceded it survive such edits, so they make a
 * position-independent fingerprint: replyKey matches the echoed assistant
 * message, tailKey matches the 3 messages right before it.
 */
export const replyAnchor = (scope, reply) => sha(`${scope}|reply|${canonMessage(reply)}`)
export const tailAnchor = (scope, msgs) => sha(`${scope}|tail|${(msgs ?? []).map(canonMessage).join('\n')}`)

/**
 * @param {object} [opts]
 * @param {number} [opts.ttlMs]    idle expiry (default 24h)
 * @param {number} [opts.max]      LRU cap (default 200)
 * @param {Function} [opts.now]    clock override for tests
 * @param {string} [opts.file]     optional JSON file for persistence — plugin
 *   hosts may re-instantiate per request/session, which would otherwise drop
 *   every cached thread. Only hashes, threadIds, tool names and call ids are stored, never content.
 */
export function createSessionStore({ ttlMs = SESSION_DEFAULTS.ttlMs, max = SESSION_DEFAULTS.max, now = () => Date.now(), file = null } = {}) {
  const map = new Map() // key → {entry, at}; insertion order = LRU order
  if (file) {
    try {
      const db = JSON.parse(readFileSync(file, 'utf8'))
      for (const [k, v] of Object.entries(db?.entries ?? {})) {
        if (v && typeof v.threadId === 'string' && Number.isFinite(v.at) && now() - v.at <= ttlMs) {
          const toolNames = Array.isArray(v.toolNames) ? v.toolNames.filter((n) => typeof n === 'string') : undefined
          const specTurns = Number.isFinite(v.specTurns) ? v.specTurns : undefined
          const argErrors = Array.isArray(v.argErrors) ? v.argErrors.filter((e) => typeof e === 'string').slice(0, 3) : undefined
          const notedClips = Array.isArray(v.notedClips) ? v.notedClips.filter((c) => CLIP_CATEGORIES.has(c)) : undefined
          const instrHash = typeof v.instrHash === 'string' ? v.instrHash : undefined
          const instrName = typeof v.instrName === 'string' ? v.instrName : undefined
          const seenReminders = Array.isArray(v.seenReminders) ? v.seenReminders.filter((h) => typeof h === 'string').slice(-64) : undefined
          map.set(k, { entry: { threadId: v.threadId, replyKey: v.replyKey, tailKey: v.tailKey, toolNames, callIds: Array.isArray(v.callIds) ? v.callIds : undefined, specTurns, argErrors, notedClips, instrHash, instrName, seenReminders }, at: v.at })
        }
      }
    } catch { /* missing/corrupt → start empty */ }
  }
  let saveTimer = null
  const persist = () => {
    if (!file) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        mkdirSync(dirname(file), { recursive: true })
        const entries = {}
        for (const [k, v] of map) entries[k] = { threadId: v.entry.threadId, at: v.at, replyKey: v.entry.replyKey, tailKey: v.entry.tailKey, toolNames: v.entry.toolNames, callIds: v.entry.callIds, specTurns: v.entry.specTurns, argErrors: v.entry.argErrors, notedClips: v.entry.notedClips, instrHash: v.entry.instrHash, instrName: v.entry.instrName, seenReminders: v.entry.seenReminders }
        const tmp = `${file}.tmp`
        writeFileSync(tmp, JSON.stringify({ entries }))
        renameSync(tmp, file)
      } catch { /* best effort — cache is an optimization */ }
    }, 200)
    saveTimer.unref?.()
  }
  const live = (key) => {
    const v = map.get(key)
    if (!v) return undefined
    if (now() - v.at > ttlMs) { map.delete(key); return undefined }
    return v
  }
  return {
    has: (key) => !!live(key),
    /** Live entry without claiming it (bookkeeping that must not consume). */
    peek: (key) => live(key)?.entry,
    /** First live entry matching pred → {key, entry}; does not remove it. */
    findEntry(pred) {
      for (const [key, v] of map) {
        if (now() - v.at > ttlMs) { map.delete(key); continue }
        if (pred(v.entry)) return { key, entry: v.entry }
      }
      return undefined
    },
    take(key) {
      const v = live(key)
      if (!v) return undefined
      map.delete(key)
      persist()
      return v.entry
    },
    set(key, entry) {
      map.delete(key)
      map.set(key, { entry, at: now() })
      while (map.size > max) map.delete(map.keys().next().value)
      persist()
    },
    get size() { return map.size },
    clear() { map.clear(); persist() },
  }
}

/**
 * Find the newest cached thread state that this conversation extends.
 * @returns {{index:number, entry:object, delta:Array}|undefined}
 */
export function findContinuation(store, hashes, convo) {
  for (let i = convo.length - 1; i >= 1; i--) {
    if (canonRole(convo[i - 1]?.role) !== 'assistant') continue
    if (!store.has(hashes[i])) continue
    const delta = convo.slice(i)
    // A hash hit proves the exact position — the first i messages are identical
    // to what this thread saw, and edited/branched history cannot collide into
    // it. Assistant messages inside the delta are therefore not a mismatch but
    // foreign turns: a gateway may have failed over to another account (or the
    // same account in a new thread) and back (#16). They carry decisions this
    // thread never saw, so instead of rejecting the continuation — which used
    // to drop every mid-conversation fact — mark it foreign; renderDelta then
    // injects the whole delta as transcript text.
    if (!delta.length || delta.some((m) => !['user', 'tool', 'function', 'assistant'].includes(canonRole(m.role)))) return undefined
    const foreign = delta.some((m) => canonRole(m.role) === 'assistant')
    const entry = store.take(hashes[i])
    return entry ? { index: i, key: hashes[i], entry, delta, foreign } : undefined
  }
  return undefined
}
