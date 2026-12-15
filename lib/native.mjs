// Built-in low-latency Native QuickWay device-tool bridge for Amazon Quick.
//
// Registers a virtual QuickWay DESKTOP outpost whose tools mirror the caller's
// OpenAI tools, connects a QuickSocket as that device, and lets Quick emit
// native `tool_call` events instead of parsing JSON conventions from reply text.
//
// Designed to run inside magpie-aws-quick-compat alongside the enhanced text
// path: fast/haiku requests, image/file requests, ephemeral turns, tool-less
// requests, full-slot concurrency, and setup failures fall back cleanly to
// handleChatCompletions without blocking or losing local spill/upload features.
import crypto from 'node:crypto'
import { usageFrom, addUsage } from './handler.mjs'
import { QuickSocket, QuickWsError } from './quickws.mjs'
import { normalizeTools, forcedToolChoice } from './tools.mjs'
import { prepareToolOutputs } from './spill.mjs'
import {
  textOf, canonRole, modeFor, effortFor, byteLen, capText, capMiddle,
  renderTranscript, renderDelta, setInstructions, imagesOf, filesOf,
  isEphemeralTurn, liftClientContext, workingDirOf, turnFooter, UPSTREAM_TEXT_LIMIT,
} from './translate.mjs'
import {
  sessionScope, chainHashes, findContinuation, extendHash,
  replyMessage, replyAnchor, tailAnchor,
} from './sessions.mjs'

const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'
const APP_VERSION = '1.2.4660'
const CONNECTOR = 'mcp__quickway'
const NAME_PREFIX = 'QuickWay Client '
const DEVICE_IDLE_MS = 15 * 60 * 1000
// Amazon Quick allows 5 active connections per account; keep at most 4 slots.
const MAX_DEVICES = 4
// Tuned for low perceived latency: 250ms quiet window after tool_call (vs 600ms).
const DEFAULT_QUIET_MS = 250
const IDLE_MS = 300_000
const PRIME_IDLE_MS = 60_000
// Fast-fail QBS registration so transient issues fall back quickly instead of stalling 30s.
const QBS_TIMEOUT_MS = 8_000
const QBS_RETRY_DELAY_MS = 200
const DESC_CAP = 8000
const RESULT_CAP = 48 * 1024

export const CLIENT_CONTEXT_HEAD = '# Client instruction files and environment (supplied by the client application)'
const CLIENT_CONTEXT_CAP = 32 * 1024
export const ROUTING_BUDGET = 28 * 1024

const SKILL_HINT = '\n# Required first step\nThese device tools are provided by the QuickWay skill, which is not loaded at the start of a turn. Before calling any device tool, call load_skill with skill_name "quickway". After it loads, call the device tool by its full name shown above. Do not report that a tool is missing before trying load_skill.\n'
const PLAIN_NOTE = '\nReply in plain text or Markdown; do not emit Quick UI tags such as <decision> or <option>.\n'

export const TURN_DIRECTIVE_HEAD = '[Required first step for this request]'
export const turnDirective = (lead = TURN_DIRECTIVE_HEAD) => `${lead}
The tools for this request are on the connected client device and come from the QuickWay skill, which is not loaded yet. Call load_skill with skill_name "quickway" first. Then carry out the request above with the tools that skill provides, using the exact names listed in the tool routing instructions. Do not use Quick's own file search or cloud filesystem for this request, and do not say that no device or tool is available before trying load_skill.`

export const primeText = () => '请先加载这台设备的工具技能：调用 load_skill，skill_name 填 quickway。加载完成后只回复"已加载"。'

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const slug = (name) => String(name).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 24)
const alias = (name) => `quickway__${sha(name).slice(0, 16)}_${slug(name)}`
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })
const redact = (line) => String(line).replace(/token=[^&\s]+/g, 'token=<redacted>')
const errResponse = (status, message, type = 'api_error') =>
  new Response(JSON.stringify({ error: { message, type } }), { status, headers: { 'content-type': 'application/json' } })
const httpStatus = (e) => e?.kind === 'auth' ? 401 : e?.kind === 'quota' ? 429 : e?.kind === 'timeout' ? 504 : e?.kind === 'abort' ? 499 : 502

export function composeSystemText(systemText, lifted) {
  const base = String(systemText ?? '')
  if (!lifted) return base
  const block = `${CLIENT_CONTEXT_HEAD}\n${capMiddle(lifted, CLIENT_CONTEXT_CAP)}`
  return base ? `${block}\n\n${base}` : block
}

export function turnText(convo, { maxBytes = Infinity, lead, cwd = '' } = {}) {
  const text = renderTranscript(convo, '', { maxBytes }) || '(empty)'
  return lead === false ? `${text}${turnFooter(cwd)}` : `${text}\n\n${turnDirective(lead)}${turnFooter(cwd)}`
}

export function routingText(device, tools) {
  const head = `\n\n# QuickWay tool routing\nThis request's client executes its own tools on device ${device.outpostId} (${device.deviceName}). Use these registered tools for client actions and return their results to the user. Use only this device and the exact registered names below; other QuickWay devices belong to other client conversations. Client file paths are arguments to these tools; they are not Quick cloud filesystem paths. Do not substitute Quick's built-in file search, VFS, or another device for a client tool. Each line is one client tool followed by the name it is registered under on the device:\n`
  const lines = tools.map((t) => `- ${t.name}: ${alias(t.name)}\n`).join('')
  const mapping = byteLen(head + lines + SKILL_HINT + PLAIN_NOTE) <= ROUTING_BUDGET ? lines
    : 'The full tool list with schemas is shown when the skill loads; each device tool name ends with the wire name of the client tool.\n'
  return head + mapping + SKILL_HINT + PLAIN_NOTE
}

function isFastOrSkippedModel(model, skipFast) {
  if (!skipFast) return false
  const m = String(model || '').trim()
  if (!m) return false
  return modeFor(m) === 'fast' || /\b(haiku|fast)\b/i.test(m)
}

function shouldPrime(opts) {
  if (opts.nativePrime === true || opts.nativePrime === 'on' || opts.nativePrime === 'true') return true
  if (opts.nativePrime === false || opts.nativePrime === 'off' || opts.nativePrime === 'false') return false
  return process.env.AWS_QUICK_NATIVE_PRIME === '1' || process.env.NATIVE_PRIME === '1'
}

function streamError(t, p, evt) {
  const detail = p.message || p.reason || p.error || evt.message || evt.reason || evt.error || evt.code
  const quota = ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']
    .some((k) => String(p[k] ?? '') === 'usage_limit')
  if (quota) return new QuickWsError('Amazon Quick usage limit reached for this account', { kind: 'quota' })
  return new QuickWsError(`${detail || `quick ${t}`}${detail ? '' : ` ${JSON.stringify(evt).slice(0, 300)}`}`, { kind: 'stream' })
}

function mapCall(device, p) {
  const raw = String(p.tool_name || '')
  let name = device.wireToClient.get(raw)
  if (!name) {
    for (const [wire, client] of device.wireToClient) {
      if (raw.endsWith(wire) || raw.includes(wire)) { name = client; break }
    }
  }
  if (!name) return null
  let a = p.arguments
  if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = {} } }
  if (!a || typeof a !== 'object') a = {}
  const params = a.params && typeof a.params === 'object' ? a.params : null
  const inner = params ? (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) : a
  return { id: String(p.tool_call_id || crypto.randomUUID()), name, arguments: JSON.stringify(inner) }
}

const isOurs = (d, name) => {
  const n = String(name || '')
  return d.wireToClient.has(n) || [...d.wireToClient.keys()].some((w) => n.endsWith(w) || n.includes(w))
}

const wake = (d) => { const n = d.notify; d.notify = null; n?.() }

async function nextEvent(d, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    if (d.queue.length) return d.queue.shift()
    if (d.failed) { const e = d.failed; d.failed = null; throw e }
    const left = deadline - Date.now()
    if (left <= 0) return null
    await new Promise((resolve) => {
      const t = setTimeout(() => { if (d.notify === fn) d.notify = null; resolve() }, left)
      const fn = () => { clearTimeout(t); d.notify = null; resolve() }
      d.notify = fn
    })
  }
}

function permissionFrame(d, p) {
  const connector = p.connectorId || p.connector_id || ''
  const action = String(p.actionId || p.action_id || '')
  const ours = connector === CONNECTOR && isOurs(d, action)
  const resp = { type: ours ? 'tool_approval' : 'permission_denied', connectorId: connector, actionId: action, scope: 'ALLOW_ONCE', sessionId: d.threadId }
  for (const f of ['params', 'paramsHash', 'agentId', 'conversationId']) if (p[f] !== undefined) resp[f] = p[f]
  try { d.socket.send(resp) } catch {}
}

async function* listen(d, state, signal, idleMs = IDLE_MS, quietMs = DEFAULT_QUIET_MS) {
  // The device stays connected between tool calls. Usage already queued
  // before this listener starts belongs to the previous HTTP response.
  if (d.queue.length) d.queue = d.queue.filter(evt => evt.type !== 'turn_usage')
  const previousTurn = d.lastTurnId
  let currentTurn
  let quiet = false
  let quietAt = 0
  const onAbort = () => wake(d)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
      const ms = quiet ? Math.max(0, quietMs - (Date.now() - quietAt)) : idleMs
      const evt = await nextEvent(d, ms)
      if (!evt) {
        if (quiet) return 'calls'
        throw new QuickWsError(`Quick idle for ${idleMs / 1000}s`, { kind: 'timeout' })
      }
      const t = evt.type
      const p = evt.payload || {}
      if (t === 'message_start' && evt.turn_message_id) {
        currentTurn = evt.turn_message_id
        d.lastTurnId = currentTurn
      } else if (t === 'text_delta' && typeof p.delta === 'string') {
        state.text += p.delta
        if (quiet) quietAt = Date.now()
        yield { type: 'text', text: p.delta }
      } else if (t === 'thinking_delta' && typeof p.delta === 'string') {
        yield { type: 'reasoning', text: p.delta }
      } else if (t === 'tool_start' && typeof p.tool_name === 'string' && p.tool_name && !isOurs(d, p.tool_name)) {
        yield { type: 'reasoning', text: `\n[Quick: ${p.tool_name}]\n` }
      } else if (t === 'permission_request') {
        permissionFrame(d, p)
      } else if (t === 'tool_call') {
        const c = mapCall(d, p)
        if (!c) continue
        d.pending.set(c.id, c.name)
        state.calls.push(c)
        quiet = true
        quietAt = Date.now()
        yield { type: 'tool_call', id: c.id, name: c.name, arguments: c.arguments }
      } else if (t === 'turn_usage') {
        // A resumed tool chain may keep the same turn id. Only reject a
        // previous id when the server has explicitly started a different turn.
        if (previousTurn && currentTurn && previousTurn !== currentTurn && evt.turn_message_id === previousTurn) continue
        state.usage = addUsage(state.usage, usageFrom(p))
      } else if (t === 'message_complete') {
        if (p.continuation_expected !== true) return quiet ? 'calls-end' : 'end'
      } else if (t === 'stream_ended' || t === 'turn_aborted') {
        return quiet ? 'calls-end' : 'end'
      } else if (t === 'error' || t === 'guardrail_blocked' || t === 'stream_truncated') {
        throw streamError(t, p, evt)
      }
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
  }
}

function respond(body, model, it, id, state) {
  const created = Math.floor(Date.now() / 1000)
  if (!body.stream) {
    return (async () => {
      let text = ''
      let reasoning = ''
      const calls = []
      try {
        for await (const o of it) {
          if (o.type === 'text') text += o.text
          else if (o.type === 'reasoning') reasoning += o.text
          else if (o.type === 'tool_call') calls.push({ id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } })
        }
      } catch (e) {
        return errResponse(httpStatus(e), e?.message ?? String(e), e?.kind === 'auth' ? 'authentication_error' : e?.kind === 'quota' ? 'rate_limit_error' : 'api_error')
      }
      const message = { role: 'assistant', content: text }
      if (reasoning) message.reasoning_content = reasoning
      if (calls.length) message.tool_calls = calls
      return new Response(JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: state.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })()
  }
  const enc = new TextEncoder()
  return new Response(new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
      const chunk = (delta, finish = null) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })
      let sentRole = false
      let toolIndex = 0
      const role = () => { if (!sentRole) { sentRole = true; chunk({ role: 'assistant', content: '' }) } }
      try {
        for await (const o of it) {
          if (o.type === 'text') { role(); chunk({ content: o.text }) }
          else if (o.type === 'reasoning') { role(); chunk({ reasoning_content: o.text }) }
          else if (o.type === 'tool_call') {
            role()
            chunk({ tool_calls: [{ index: toolIndex++, id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } }] })
          }
        }
        role()
        chunk({}, toolIndex > 0 ? 'tool_calls' : 'stop')
        if (state.usage && body.stream_options?.include_usage) {
          send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: state.usage })
        }
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } catch (e) {
        send({ error: { message: e?.message ?? String(e), type: 'api_error', code: httpStatus(e) } })
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } finally {
        controller.close()
      }
    },
    cancel() { it.return?.() },
  }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' } })
}

export function createNativeBridge({
  backend,
  sessions,
  getUser = async () => ({}),
  identity = 'local',
  fetchImpl = fetch,
  deviceId,
  surfaceType,
  appVersion,
  webSearchWithClientTools = false,
  spillDir,
  enableLocalSpill = true,
  nativePrime,
  nativeSkipFast = true,
  nativeQuietMs = DEFAULT_QUIET_MS,
  qbsTimeoutMs = QBS_TIMEOUT_MS,
  qbsRetryDelayMs = QBS_RETRY_DELAY_MS,
  maxDevices = MAX_DEVICES,
  wsExtra = {},
  log: rawLog = () => {},
}) {
  const devices = new Map()
  const surface = surfaceType || SURFACE
  const appVer = appVersion || APP_VERSION
  const bridgeRandom = crypto.randomUUID()
  const log = (line) => { try { rawLog(line) } catch {} }
  const primeEnabled = shouldPrime({ nativePrime })
  const quietMs = Number(nativeQuietMs) > 0 ? Number(nativeQuietMs) : DEFAULT_QUIET_MS

  const isTransportError = (e) => {
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return false
    const code = e?.cause?.code ?? e?.code ?? ''
    if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET'].includes(code)) return true
    return e instanceof TypeError
  }

  async function qbs(sess, eventType, body) {
    const tenant = String(sess.tenant_url || '').replace(/\/+$/, '')
    if (!tenant) throw new QuickWsError('sncs-session missing tenant_url for native bridge', { kind: 'ws' })
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetchImpl(`${tenant}/integration/quick-work/qbs-event`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sess.id_token}`,
            'Content-Type': 'application/json',
            'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
          },
          body: JSON.stringify({ eventType, eventBody: { [eventType]: body } }),
          signal: AbortSignal.timeout(qbsTimeoutMs),
        })
        return r.status
      } catch (e) {
        if (attempt >= 2 || !isTransportError(e)) throw e
        log(`[native] ${eventType} transport failure (${String(e?.cause?.code ?? e?.message ?? e).slice(0, 80)}), retry ${attempt + 1}`)
        await sleep(qbsRetryDelayMs * (attempt + 1))
      }
    }
  }

  let setupChain = Promise.resolve()
  function serialized(fn) {
    const run = setupChain.then(fn, fn)
    setupChain = run.then(() => {}, () => {})
    return run
  }

  const wireFor = (tools) => tools.map((t) => ({
    name: alias(t.name),
    description: capText(`Client tool: ${t.name}\n${t.description || ''}`, DESC_CAP),
    inputSchema: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
    isReadTool: false,
  }))

  function touch(d) {
    clearTimeout(d.timer)
    d.timer = setTimeout(() => { closeDevice(d).catch(() => {}) }, DEVICE_IDLE_MS)
    d.timer.unref?.()
    d.lastUsed = Date.now()
  }

  async function closeDevice(d) {
    if (d.closing) return d.closing
    d.closing = (async () => {
      clearTimeout(d.timer)
      try { d.socket.close() } catch {}
      try {
        const sess = await backend.session()
        await qbs(sess, 'unregisterOutpost', { outpostId: d.outpostId })
      } catch (e) {
        log(`[native] unregister failed: ${String(e?.message ?? e).slice(0, 160)}`)
      } finally {
        devices.delete(d.outpostId)
      }
    })()
    return d.closing
  }

  async function openDevice(threadId, tools) {
    if (devices.size >= maxDevices) {
      const free = [...devices.values()].filter((d) => !d.busy && !d.closing).sort((a, b) => a.lastUsed - b.lastUsed)
      const victim = free.find((d) => d.pending.size === 0) ?? free[0]
      if (!victim) throw new QuickWsError('all native device slots busy; falling back to text path', { kind: 'busy' })
      if (victim.pending.size) {
        log(`[native] making room: evicting thread ${victim.threadId.slice(0, 8)} waiting for ${victim.pending.size} tool result(s)`)
        try { victim.socket.stop(victim.threadId) } catch {}
      }
      await closeDevice(victim)
    }
    const sess = await backend.session()
    const hostId = String((typeof deviceId === 'function' ? await Promise.resolve().then(deviceId).catch(() => '') : deviceId) || sess.device_id || bridgeRandom)
    const used = new Set([...devices.values()].map((d) => d.slot))
    let slot = 0
    while (used.has(slot)) slot++
    const h = sha(`quickway-device|${identity}|${hostId}|${slot}`)
    const outpostId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
    const deviceName = `${NAME_PREFIX}${slot + 1}`
    const wire = wireFor(tools)
    const status = await qbs(sess, 'putOutpost', {
      outpostId, name: deviceName, outpostType: 'DESKTOP',
      capabilities: [{ name: CONNECTOR, description: 'Tools provided by the connected QuickWay client', tools: wire }],
      status: 'ONLINE',
    })
    if (status !== 200) throw new QuickWsError(`virtual device registration failed (HTTP ${status})`, { kind: 'ws' })
    const d = {
      outpostId, deviceName, threadId, slot,
      socket: new QuickSocket({
        getSession: (o) => backend.session(o),
        outpostId,
        extra: { ...wsExtra, surfaceType: surface, appVersion: appVer },
        log: (l) => log(redact(l)),
      }),
      wireToClient: new Map(wire.map((w, i) => [w.name, tools[i].name])),
      queue: [], notify: null, failed: null,
      pending: new Map(), busy: false, ended: false, lastUsed: Date.now(), timer: null, closing: null,
    }
    d.socket.waiters.set(threadId, {
      push: (evt) => { d.queue.push(evt); wake(d) },
      fail: (err) => { d.failed = err; wake(d) },
    })
    devices.set(outpostId, d)
    touch(d)
    return d
  }

  async function handshake(d) {
    if (d.connected) return
    await d.socket.connect()
    const user = await getUser().catch(() => ({}))
    const sess = await backend.session()
    d.socket.send({ type: 'federate_status', payload: { user: { name: user.name || '', email: user.email || '', role: user.role || '', user_arn: sess.actor_arn || '' } } })
    d.socket.send({ type: 'session_connect', payload: { session_id: d.threadId, focus_only: true, incognito: true, surfaceType: surface, outpostId: d.outpostId, appVersion: appVer, acp_first_text: 1, user_notification: 1 } })
    d.connected = true
  }

  const basePayload = (mode, effort, threadId, webSearch) => {
    const p = {
      message_id: crypto.randomUUID(),
      thread_id: threadId,
      agent_mode: mode,
      surfaceType: surface,
      appVersion: appVer,
      auto_routing: false,
      web_search_enabled: Boolean(webSearch),
      user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      user_locale: (Intl.DateTimeFormat().resolvedOptions().locale || 'en-US').replace('_', '-'),
    }
    if (effort) p.thinking_effort = effort
    return p
  }

  function sendUser(d, text, mode, effort, systemText, routing, threadId, webSearch) {
    const payload = basePayload(mode, effort, threadId, webSearch)
    payload.outpostId = d.outpostId
    payload.text = text
    const clipped = setInstructions(payload, systemText, routing, threadId)
    if (clipped > 0) log(`[native] system prompt clipped by ${clipped} bytes`)
    d.socket.send({ type: 'user_message', payload })
  }

  function spillToolResults(toolMessages, rawConvo, tools, clientSystemText) {
    if (!enableLocalSpill || !toolMessages.length) return toolMessages
    const oversized = toolMessages.some((m) => byteLen(textOf(m.content)) > RESULT_CAP)
    if (!oversized) return toolMessages
    const prepared = prepareToolOutputs(toolMessages, rawConvo, {
      turnBudget: RESULT_CAP,
      tools,
      systemText: clientSystemText,
      spillDir,
      enableLocalSpill: true,
      log,
      measureSlice: (cand) => cand.reduce((acc, m) => acc + byteLen(textOf(m.content)), 0),
    })
    return prepared.slice
  }

  function sendResults(d, results, extra) {
    results.forEach((r, i) => {
      const body = i === results.length - 1 && extra ? `${r.text}\n\n[additional context from the client]\n${extra}` : r.text
      d.socket.send({
        type: 'tool_result',
        payload: {
          tool_call_id: r.id,
          result: { content: [{ type: 'text', text: capText(body, RESULT_CAP) }], isError: !!r.isError },
          error: null,
        },
      })
      d.pending.delete(r.id)
    })
  }

  async function prime(d, mode, effort, systemText, routing, threadId, signal) {
    const text = primeText()
    const state = { text: '', calls: [] }
    let loaded = false
    d.busy = true
    sendUser(d, text, mode, effort, systemText, routing, threadId, false)
    try {
      for await (const o of listen(d, state, signal, PRIME_IDLE_MS, quietMs)) {
        if (o.type === 'reasoning' && o.text.includes('load_skill')) loaded = true
        else if (o.type === 'tool_call') {
          sendResults(d, [{ id: o.id, text: 'The request has not been sent yet; wait for it.' }])
        }
      }
    } catch (e) {
      log(`[native] priming failed (${String(e?.message ?? e).slice(0, 120)}); sending request with directive`)
      try { d.socket.stop(threadId) } catch {}
      return false
    } finally {
      d.busy = false
    }
    log(`[native] priming turn: skill ${loaded ? 'loaded' : 'not loaded'}`)
    return loaded
  }

  async function* run(body, { effortHeader, signal }, state) {
    const tools = normalizeTools(body.tools)
    const messages = body.messages
    const rawConvo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
    const clientSystemText = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).join('\n\n')
    const { convo, lifted } = liftClientContext(rawConvo)
    const systemText = composeSystemText(clientSystemText, lifted)
    const mode = modeFor(body.model)
    const effort = effortFor(effortHeader, body)
    const allowWebSearch = webSearchWithClientTools === true && !forcedToolChoice(body.tool_choice)
    const nameSig = tools.map((t) => t.name).sort().join('\n')
    const sig = sha(JSON.stringify(tools.map((t) => [t.name, t.description, t.parameters])))

    const scope = sessionScope(identity, mode, systemText, null)
    const hashes = chainHashes(scope, convo)
    let hit
    if (sessions) hit = findContinuation(sessions, hashes, convo)
    let fuzzy
    if (!hit && sessions) {
      let a = -1
      for (let i = convo.length - 1; i >= 0; i--) if (canonRole(convo[i]?.role) === 'assistant') { a = i; break }
      if (a >= 3) {
        const rk = replyAnchor(scope, convo[a])
        const tk = tailAnchor(scope, convo.slice(a - 3, a))
        const f = sessions.findEntry((e) => e.replyKey === rk && e.tailKey === tk)
        if (f) {
          const delta = convo.slice(a + 1)
          if (delta.length && delta.every((m) => ['user', 'tool', 'function'].includes(canonRole(m.role)))) {
            sessions.take(f.key)
            fuzzy = { entry: f.entry, delta }
          }
        }
      }
    }
    let reuse = hit ?? fuzzy
    const toolMsgs = (delta) => delta.filter((m) => canonRole(m.role) === 'tool')
    if (reuse) {
      const d0 = devices.get(reuse.entry.deviceId)
      const ids = toolMsgs(reuse.delta).map((m) => m.tool_call_id).filter(Boolean)
      const why = !d0 ? 'device gone'
        : d0.busy ? 'device busy'
        : d0.ended ? 'turn already ended'
        : reuse.entry.nameSig !== nameSig ? 'tool names changed'
        : reuse.entry.sig !== sig ? 'tool schemas changed'
        : !ids.every((id) => d0.pending.has(id)) ? 'results for unknown calls'
        : ''
      if (why) {
        log(`[native] not resuming: ${why}`)
        reuse = undefined
        if (d0 && !d0.closing) {
          try { d0.socket.stop(d0.threadId) } catch {}
          await closeDevice(d0).catch(() => {})
        }
      }
    }

    let d
    let threadId
    let primed = false
    if (reuse) {
      d = devices.get(reuse.entry.deviceId)
      threadId = d.threadId
      const rawToolDelta = toolMsgs(reuse.delta)
      const compactedTools = spillToolResults(rawToolDelta, rawConvo, tools, clientSystemText)
      const results = compactedTools.map((m) => ({ id: m.tool_call_id, text: textOf(m.content) }))
      const rest = reuse.delta.filter((m) => canonRole(m.role) !== 'tool')
      const extra = rest.length ? renderDelta(rest, {}) : ''
      await handshake(d)
      if (results.length) {
        sendResults(d, results, extra)
        log(`[native] resumed thread ${threadId.slice(0, 8)} with ${results.length} tool result(s)`)
      } else {
        const routing = routingText(d, tools)
        const cap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - byteLen(routing) - 4096)
        const followUp = `${capText(extra, cap) || '(empty)'}${turnFooter(workingDirOf(lifted, clientSystemText))}`
        sendUser(d, followUp, mode, effort, systemText, routing, threadId, allowWebSearch)
        log(`[native] continued thread ${threadId.slice(0, 8)} with follow-up`)
      }
    } else {
      let routing
      await serialized(async () => {
        threadId = crypto.randomUUID()
        d = await openDevice(threadId, tools)
        try {
          await handshake(d)
          routing = routingText(d, tools)
          if (primeEnabled) {
            primed = await prime(d, mode, effort, systemText, routing, threadId, signal)
          }
        } catch (e) {
          await closeDevice(d).catch(() => {})
          throw e
        }
      })
      const lead = turnDirective()
      const cap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - byteLen(routing) - byteLen(lead) - 4096)
      const cwd = workingDirOf(lifted, clientSystemText)
      const text = primed
        ? `${renderTranscript(convo, '', { maxBytes: cap }) || '(empty)'}${turnFooter(cwd)}`
        : turnText(convo, { maxBytes: cap, cwd })
      sendUser(d, text, mode, effort, systemText, routing, threadId, allowWebSearch)
    }

    d.busy = true
    touch(d)
    let outcome
    try {
      outcome = yield* listen(d, state, signal, IDLE_MS, quietMs)
      if (outcome !== 'calls') d.ended = true
    } catch (e) {
      try { d.socket.stop(threadId) } catch {}
      await closeDevice(d).catch(() => {})
      throw e
    } finally {
      d.busy = false
      if (!d.closing) touch(d)
      if (!['end', 'calls', 'calls-end'].includes(outcome) && !d.closing) {
        try { d.socket.stop(threadId) } catch {}
      }
    }

    try {
      if (sessions && (state.text || state.calls.length)) {
        const reply = replyMessage(state.text, state.calls)
        const key = extendHash(hashes[convo.length], reply)
        const entry = {
          threadId, deviceId: d.outpostId, nameSig, sig,
          replyKey: replyAnchor(scope, reply),
          tailKey: tailAnchor(scope, convo.slice(-3)),
          callIds: state.calls.map((c) => c.id),
        }
        sessions.set(key, entry)
      }
      log(`[native] turn on ${threadId.slice(0, 8)}: ${state.calls.length} tool call(s), ${state.text.length} chars, ended=${d.ended}`)
    } catch (e) {
      log(`[native] post-turn bookkeeping failed: ${String(e?.message ?? e).slice(0, 160)}`)
    } finally {
      if (d.ended && !d.closing) {
        await closeDevice(d).catch(() => {})
      }
    }
  }

  async function handle(body, { effortHeader, signal } = {}) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || !body.messages.length) return null
    if (body.messages.some((m) => !m || typeof m !== 'object')) return null
    const tcNone = body.tool_choice === 'none' || (typeof body.tool_choice === 'object' && body.tool_choice?.type === 'none')
    if (tcNone || !normalizeTools(body.tools).length) return null
    if (isFastOrSkippedModel(body.model, nativeSkipFast)) return null
    const rawConvo = body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
    if (isEphemeralTurn(rawConvo)) return null
    // Images and document attachments belong on the enhanced text/outpost path.
    if (body.messages.some((m) => imagesOf(m.content).length || filesOf(m.content).length)) return null

    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'smart'
    const id = `chatcmpl-native-${crypto.randomUUID().slice(0, 8)}`
    const state = { text: '', calls: [], usage: null }
    const it = run(body, { effortHeader, signal }, state)
    let first
    try {
      first = await it.next()
    } catch (e) {
      log(`[native] setup failed, falling back to text path: ${String(e?.message ?? e).slice(0, 200)}`)
      return null
    }
    const items = (async function* () {
      if (!first.done) yield first.value
      if (first.done) return
      yield* it
    })()
    return respond(body, model, items, id, state)
  }

  async function close() {
    await Promise.allSettled([...devices.values()].map((d) => closeDevice(d)))
  }

  return { handle, close, get deviceCount() { return devices.size } }
}
