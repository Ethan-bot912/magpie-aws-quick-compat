// Amazon Quick chat bidi WebSocket client (social/AIDP transport).
//
// Wire protocol (as used by the desktop renderer, v1.2.4660):
//   URL: wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream
//        ?surfaceType=<surface>&token=<id_token>&outpostId=<id>
//        &workingSessionId=<uuid>&channel=<beta|prod>
//   out: binary frame = UTF8 JSON {"eventType":"rawInputEvent",
//        "payload":{"payload":base64(utf8({"type":…,"payload":{…}}))}}
//   in:  AWS event-stream frames; :event-type=rawOutputEvent,
//        body = JSON {"payload":base64(utf8({"type":…,"thread_id":…,"payload":{…}}))}
//
// Events observed: session_established, connected, status, message_start,
// text_delta, thinking_delta, turn_usage, text_complete, message_complete,
// task_list_update, runs_updated, title_generated, keepalive.
const te = new TextEncoder()
const td = new TextDecoder()

// ---- AWS event-stream framing (port of the app's esDrain) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()
function crc32(data) {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const HV = { BOOL_TRUE: 0, BOOL_FALSE: 1, BYTE: 2, SHORT: 3, INT: 4, LONG: 5, BYTES: 6, STRING: 7, TIMESTAMP: 8, UUID: 9 }

function esDrain(buffer) {
  const messages = []
  const n = buffer.length
  let pos = 0
  while (pos + 16 <= n) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + pos)
    const totalLen = view.getUint32(0, false)
    if (totalLen < 16 || totalLen > 16 * 1024 * 1024) { pos += 1; continue }
    if (pos + totalLen > n) break
    const headersLen = view.getUint32(4, false)
    const hstart = pos + 12
    const hend = hstart + headersLen
    const headers = {}
    let j = hstart
    try {
      while (j < hend) {
        const nl = buffer[j++]
        const name = td.decode(buffer.slice(j, j + nl)); j += nl
        const vt = buffer[j++]
        if (vt === HV.BOOL_TRUE) headers[name] = true
        else if (vt === HV.BOOL_FALSE) headers[name] = false
        else if (vt === HV.BYTE) { headers[name] = buffer[j]; j += 1 }
        else if (vt === HV.SHORT) { headers[name] = (buffer[j] << 8) | buffer[j + 1]; j += 2 }
        else if (vt === HV.INT) { headers[name] = new DataView(buffer.buffer, buffer.byteOffset + j).getUint32(0, false); j += 4 }
        else if (vt === HV.LONG || vt === HV.TIMESTAMP) {
          let v = 0; for (let k = 0; k < 8; k++) v = v * 256 + buffer[j + k]
          headers[name] = v; j += 8
        } else if (vt === HV.BYTES || vt === HV.STRING) {
          const l = (buffer[j] << 8) | buffer[j + 1]; j += 2
          const raw = buffer.slice(j, j + l); j += l
          headers[name] = vt === HV.STRING ? td.decode(raw) : raw
        } else if (vt === HV.UUID) { headers[name] = buffer.slice(j, j + 16); j += 16 }
        else break
      }
      const payload = buffer.slice(hend, pos + totalLen - 4)
      messages.push({ headers, payload })
    } catch { /* malformed — skip */ }
    pos += totalLen
  }
  return { messages, consumed: pos }
}

const b64e = (s) => Buffer.from(s, 'utf8').toString('base64')
const b64d = (s) => Buffer.from(s, 'base64').toString('utf8')

function wrapEvent(innerJson) {
  return te.encode(JSON.stringify({ eventType: 'rawInputEvent', payload: { payload: b64e(innerJson) } }))
}

export class QuickWsError extends Error {
  constructor(message, { code, kind, phase } = {}) {
    super(message)
    this.name = 'QuickWsError'
    this.code = code
    this.kind = kind || 'ws'
    this.phase = phase
  }
}

function sanitizeWsUrl(s) {
  return String(s || '').replace(/(wss?:\/\/[^?\s'"]+)\?[^\s'"]*/gi, '$1')
}

function wsErrorDetail(e) {
  const code = e?.code || e?.error?.code || ''
  const msg = sanitizeWsUrl(e?.message || e?.error?.message || e?.reason || '')
  const parts = [code, msg].filter(Boolean).map((s) => String(s).trim())
  return parts.length ? parts.join(': ').slice(0, 200) : ''
}

function isAuthWsFailure(detail, code) {
  if (code === 1008 || code === 4401 || code === 4403) return true
  return /\b(401|403)\b|unauthorized|forbidden|invalid.?token|expired.?token/i.test(String(detail || ''))
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (ms <= 0) return resolve()
  if (signal?.aborted) return reject(new QuickWsError('aborted', { kind: 'abort', phase: 'connect' }))
  const onAbort = () => { clearTimeout(t); reject(new QuickWsError('aborted', { kind: 'abort', phase: 'connect' })) }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  t.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })
})

const PING_MS = 25_000
const PONG_TIMEOUT_MS = 10_000
const STALE_SOCKET_MS = 65_000
const CONNECT_TIMEOUT_MS = 10_000
const HANDSHAKE_TIMEOUT_MS = 8_000
const FIRST_EVENT_PROBE_MS = 25_000
const CONNECT_RETRIES = 2
const CONNECT_RETRY_DELAY_MS = 250
// After stop_generation Quick keeps flushing the stopped turn's terminal
// events for a few hundred ms (verified live); a user_message sent inside
// that window is lost server-side. turn() waits for the first terminal
// event for the thread — or this cap — before sending the next message.
const STOP_SETTLE_MS = 3_000
// The settle ends on the FIRST stale terminal; the rest of the tail can
// trail it by a few hundred ms. A turn starting this soon after a settle
// still filters terminal events until it shows real generation.
const STALE_TAIL_MS = 1_500
const TERMINAL_EVENTS = new Set(['text_complete', 'message_complete', 'turn_aborted', 'stream_ended', 'error'])
// Events that can only come from NEW generation on the thread — used to
// re-arm terminal filtering after a stop-settle (a stopped turn's tail can
// only be terminal events, never these).
const TURN_ACTIVITY = new Set(['message_start', 'text_delta', 'thinking_delta', 'tool_start', 'tool_arguments'])

/**
 * One bidi socket, multiplexed across threads by thread_id.
 * Events are dispatched to per-thread waiters registered via turn().
 */
export class QuickSocket {
  /**
   * @param {object} opts
   * @param {Function} opts.getSession async () => sncs-session object (fresh token)
   * @param {string} opts.outpostId device/outpost id
   * @param {object} [opts.extra] surfaceType/appVersion/channel overrides
   * @param {Function} [opts.log]
   */
  constructor({ getSession, outpostId, extra = {}, log = () => {} }) {
    this.getSession = getSession
    this.outpostId = outpostId
    this.extra = extra
    this.log = log
    this.ws = null
    this.buf = new Uint8Array(0)
    this.waiters = new Map() // threadId -> {resolve events queue}
    this.settling = new Map() // threadId -> {promise, resolve, timer} after stop()
    this.settledAt = new Map() // threadId -> when its last settle ended
    this.connecting = null
    this.closed = false
    this.lastActivity = 0
    this._pingTimer = null
    this._pongTimer = null
    this.pingMs = extra.pingMs ?? PING_MS
    this.pongTimeoutMs = extra.pongTimeoutMs ?? PONG_TIMEOUT_MS
    this.staleMs = extra.staleMs ?? STALE_SOCKET_MS
    this.connectTimeoutMs = extra.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.handshakeTimeoutMs = extra.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    this.firstEventProbeMs = extra.firstEventProbeMs ?? FIRST_EVENT_PROBE_MS
    this.connectRetries = extra.connectRetries ?? CONNECT_RETRIES
    this.connectRetryDelayMs = extra.connectRetryDelayMs ?? CONNECT_RETRY_DELAY_MS
  }

  _dropSocket(ws, reason = 'stale') {
    this._stopPing()
    this._clearPongTimeout()
    if (this.ws === ws) this.ws = null
    this.lastActivity = 0
    try { ws?.close(4002, reason) } catch {}
  }

  async connect() {
    if (this.ws && this.ws.readyState === 1) {
      if (this.staleMs > 0 && this.lastActivity > 0 && Date.now() - this.lastActivity > this.staleMs) {
        if (this.waiters.size === 0) {
          this.log(`[ws] closing stale idle socket (${Date.now() - this.lastActivity}ms since last rx)`)
          this._dropSocket(this.ws, 'stale')
        } else {
          this._sendPing()
          return
        }
      } else {
        return
      }
    }
    if (this.connecting) return this.connecting
    this.connecting = this._connectWithRetry().finally(() => { this.connecting = null })
    return this.connecting
  }

  async _connectWithRetry() {
    let lastErr
    let fresh = false
    for (let attempt = 0; attempt <= this.connectRetries; attempt++) {
      try {
        await this._connectOnce({ fresh })
        return
      } catch (err) {
        lastErr = err
        if (this.closed || attempt >= this.connectRetries) throw err
        // Only retry transient connection/timeout failures or an auth failure
        // (once with a forced token refresh). Stream errors like LimitExceededException
        // fail immediately.
        if (err?.kind === 'auth' && !fresh) {
          fresh = true
          this.log(`[ws] handshake auth failure, refreshing session and retrying: ${err.message}`)
          continue
        }
        if (err?.kind !== 'ws' && err?.kind !== 'timeout') throw err
        const delayMs = this.connectRetryDelayMs * (attempt + 1)
        this.log(`[ws] connect attempt ${attempt + 1} failed (${err.message}); retrying in ${delayMs}ms`)
        await sleep(delayMs)
      }
    }
    throw lastErr
  }

  async _connectOnce({ fresh = false } = {}) {
    const sess = await this.getSession(fresh ? { fresh: true } : undefined)
    if (!sess?.ws_host || !sess?.id_token) throw new QuickWsError('sncs-session 缺少 ws_host/id_token', { kind: 'auth', phase: 'connect' })
    // ws_host is normally a bare hostname (→ wss); tests/local gateways may hand
    // us a full ws:// or wss:// base already.
    const base = /^wss?:\/\//.test(sess.ws_host) ? sess.ws_host.replace(/\/+$/, '') : `wss://${sess.ws_host}`
    const surface = this.extra.surfaceType || 'QUICK_WORK_DESKTOP_WINDOWS'
    // The desktop client always stamps its channel; prod is the safe default.
    const channel = this.extra.channel ?? 'prod'
    const url =
      `${base}/streaming/quickwork-chat-bidirectional-stream` +
      `?surfaceType=${encodeURIComponent(surface)}` +
      `&token=${encodeURIComponent(sess.id_token)}` +
      // outpostId is omitted for OAuth-provisioned sessions (no local outpost)
      (this.outpostId ? `&outpostId=${encodeURIComponent(this.outpostId)}` : '') +
      `&workingSessionId=${encodeURIComponent(crypto.randomUUID())}` +
      (channel ? `&channel=${encodeURIComponent(channel)}` : '') +
      (this.extra.agentRuntimeArnOverride ? `&agentRuntimeArnOverride=${encodeURIComponent(this.extra.agentRuntimeArnOverride)}` : '')
    this.log(`[ws] connecting wss://${sess.ws_host}/…`)
    this._stopPing()
    this._clearPongTimeout()
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.buf = new Uint8Array(0)

    await new Promise((resolve, reject) => {
      let settled = false
      const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v) }
      const timer = setTimeout(() => {
        done(reject, new QuickWsError('WebSocket 连接超时', { kind: 'timeout', phase: 'connect' }))
        this._dropSocket(ws, 'connect timeout')
      }, this.connectTimeoutMs)
      timer.unref?.()
      ws.onopen = () => { this.lastActivity = Date.now(); done(resolve) }
      ws.onerror = (e) => {
        const detail = wsErrorDetail(e)
        const auth = isAuthWsFailure(detail, e?.code)
        done(reject, new QuickWsError(`WebSocket 连接失败${detail ? ` (${detail})` : ''}`, { kind: auth ? 'auth' : 'ws', code: e?.code, phase: 'connect' }))
        this._dropSocket(ws, 'error')
      }
      ws.onclose = (e) => {
        const detail = wsErrorDetail(e)
        const auth = isAuthWsFailure(detail, e?.code)
        if (this.ws === ws) {
          this._stopPing()
          this._clearPongTimeout()
          this.ws = null
          this.lastActivity = 0
          if (this._connectFail) {
            this._connectFail(new QuickWsError(`socket closed during handshake (${e.code}${detail ? `: ${detail}` : ''})`, { kind: auth ? 'auth' : 'ws', code: e.code, phase: 'connect' }))
          }
          this._failAll(new QuickWsError(`socket closed ${e.code}${detail ? ` (${detail})` : ''}`, { code: e.code, phase: 'turn' }))
        }
        done(reject, new QuickWsError(`socket closed before open (${e.code}${detail ? `: ${detail}` : ''})`, { kind: auth ? 'auth' : 'ws', code: e.code, phase: 'connect' }))
      }
      ws.onmessage = (ev) => this._onFrame(ev)
    })
    this._sendRaw({ type: 'session_connect', payload: { actor_id: sess.actor_arn || '', surfaceType: surface, outpostId: this.outpostId, appVersion: this.extra.appVersion || '1.2.4660' } })
    // The server answers session_connect with session_established/connected;
    // user_message sent before that can be dropped. Wait for the ack — a timeout
    // or handshake error closes and rejects so we never send into a dead session.
    try {
      await new Promise((resolve, reject) => {
        const done = (fn, v) => { clearTimeout(t); this._sessionAck = null; this._connectFail = null; fn(v) }
        const t = setTimeout(() => done(reject, new QuickWsError('WebSocket 握手超时（未收到 session_established）', { kind: 'timeout', phase: 'connect' })), this.handshakeTimeoutMs)
        t.unref?.()
        this._sessionAck = () => done(resolve)
        this._connectFail = (err) => done(reject, err)
      })
    } catch (e) {
      this._dropSocket(ws, 'connect failed')
      throw e
    }
    this._startPing()
    this.log('[ws] open')
  }

  _armPongTimeout(ws) {
    if (this._pongTimer || this.pongTimeoutMs <= 0) return
    this._pongTimer = setTimeout(() => {
      this._pongTimer = null
      if (this.ws !== ws) return
      this.log(`[ws] pong timeout after ${this.pongTimeoutMs}ms; closing dead socket`)
      this._stopPing()
      this.ws = null
      this.lastActivity = 0
      this._failAll(new QuickWsError('WebSocket 连接已无响应（心跳探测超时）', { kind: 'ws', phase: 'turn' }))
      try { ws.close(4002, 'pong timeout') } catch {}
    }, this.pongTimeoutMs)
    this._pongTimer.unref?.()
  }

  _clearPongTimeout() {
    if (this._pongTimer) { clearTimeout(this._pongTimer); this._pongTimer = null }
  }

  _sendPing() {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    try {
      this._sendRaw({ type: 'ping', payload: { timestamp: Date.now() } })
      this._armPongTimeout(ws)
    } catch {}
  }

  _startPing() {
    this._stopPing()
    if (this.pingMs <= 0) return
    this._pingTimer = setInterval(() => this._sendPing(), this.pingMs)
    this._pingTimer.unref?.()
  }

  _stopPing() {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null }
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== 1) throw new QuickWsError('socket not open', { kind: 'ws' })
    this.ws.send(wrapEvent(JSON.stringify(obj)))
  }

  send(obj) { this._sendRaw(obj) }

  _onFrame(ev) {
    this.lastActivity = Date.now()
    this._clearPongTimeout()
    try {
      const data = typeof ev.data === 'string'
        ? te.encode(ev.data)
        : ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : new Uint8Array(ev.data?.buffer ?? ev.data)
      const merged = new Uint8Array(this.buf.length + data.length)
      merged.set(this.buf); merged.set(data, this.buf.length)
      const { messages, consumed } = esDrain(merged)
      this.buf = merged.slice(consumed)
      for (const m of messages) this._onEsMessage(m)
    } catch (e) {
      this.log(`[ws] frame decode error: ${e.message}`)
    }
  }

  _onEsMessage(m) {
    const mt = m.headers[':message-type']
    if (mt === 'error' || mt === 'exception') {
      const code = m.headers[':error-code'] || m.headers[':exception-type'] || 'error'
      const msg = m.headers[':error-message'] || td.decode(m.payload).slice(0, 300)
      this.log(`[ws] error frame ${code}: ${msg}`)
      this._dispatch({ type: 'error', code: String(code), message: String(msg).slice(0, 500) })
      return
    }
    if (m.headers[':event-type'] !== 'rawOutputEvent' || m.payload.length === 0) return
    let outer
    try { outer = JSON.parse(td.decode(m.payload)) } catch { return }
    const inner = outer?.payload ? b64d(outer.payload) : null
    if (!inner) return
    let evt
    try { evt = JSON.parse(inner) } catch { return }
    this._dispatch(evt)
  }

  _dispatch(evt) {
    if ((evt.type === 'session_established' || evt.type === 'connected') && this._sessionAck) {
      this._sessionAck()
    }
    // Handshake-phase errors have no thread waiters yet — fail connect() instead
    // of broadcasting into the void.
    if (evt.type === 'error' && this._connectFail) {
      const auth = isAuthWsFailure(`${evt.code || ''} ${evt.message || ''}`, evt.code)
      this._connectFail(new QuickWsError(evt.message || `connect ${evt.code || 'error'}`, { kind: auth ? 'auth' : 'stream', code: evt.code, phase: 'connect' }))
      return
    }
    // Route by thread_id — top-level, or inside the payload for status events
    // like runs_updated / task_list_update (PROTOCOL §4.3). Only events with
    // neither go to all waiters (session-level).
    const tid = evt.thread_id || evt.payload?.thread_id || ''
    if (tid) {
      // A terminal event for a settling thread ends the wait — it is also
      // dropped below when no waiter is registered (the stopped turn's tail).
      if (TERMINAL_EVENTS.has(evt.type) && this.settling.has(tid)) this._settleDone(tid)
      const w = this.waiters.get(tid)
      if (w) w.push(evt)
      return
    }
    for (const w of this.waiters.values()) w.push(evt)
  }

  _failAll(err) {
    for (const w of this.waiters.values()) w.fail(err)
    this.waiters.clear()
    // The socket is gone — no terminal event can arrive, so don't make the
    // next turn() sit out the whole settle window.
    for (const tid of [...this.settling.keys()]) this._settleDone(tid)
  }

  /**
   * Send Quick's own stop_generation frame for threadId (best effort) and
   * arm the settle window described at STOP_SETTLE_MS: resolves on the
   * first terminal event for that thread, or after the timeout.
   * @returns {Promise<void>} the settle promise
   */
  stop(threadId) {
    try { this.send({ type: 'stop_generation', payload: { thread_id: threadId } }) } catch {}
    if (!threadId || this.settling.has(threadId)) return this.settling.get(threadId)?.promise
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const timer = setTimeout(() => this._settleDone(threadId), STOP_SETTLE_MS)
    timer.unref?.()
    this.settling.set(threadId, { promise, resolve, timer })
    return promise
  }

  _settleDone(threadId) {
    const s = this.settling.get(threadId)
    if (!s) return
    clearTimeout(s.timer)
    this.settling.delete(threadId)
    this.settledAt.set(threadId, Date.now())
    s.resolve()
  }

  /**
   * Run one chat turn on threadId; sends {type:'user_message'} then yields every
   * decoded event routed to that thread until a terminal event
   * (message_complete / text_complete / error) or failure.
   * @param {string} threadId
   * @param {object} payload user_message payload fields (text, agent_mode, …)
   * @param {object} [opts] {signal, onEvent}
   */
  async *turn(threadId, payload, { signal, onEvent, frameType = 'user_message' } = {}) {
    await this.connect()
    // A stop() on this thread may still be flushing the stopped turn's tail;
    // wait for its terminal event (or the timeout) before queueing a new
    // user_message — sending inside that window loses the message.
    const settle = this.settling.get(threadId)
    if (settle) await settle.promise
    // cancelled while connecting or settling: don't send a message nobody
    // will read — its reply tail would land on the thread's next turn
    if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
    if (this.waiters.has(threadId)) throw new QuickWsError(`thread ${threadId} already has an active turn`, { kind: 'busy' })
    const q = []
    let failed = null
    let notify = null
    // Stray terminals from the stopped turn can still land after the settle
    // resolved (Quick flushes them over a few hundred ms). Until this turn
    // shows real generation activity, drop terminal events so they can't end
    // the new turn early; non-terminal noise passes through untouched.
    const since = Date.now() - (this.settledAt.get(threadId) ?? -Infinity)
    this.settledAt.delete(threadId)
    let guardTerminals = !!settle || since < STALE_TAIL_MS
    const waiter = {
      push: (evt) => { q.push(evt); const n = notify; notify = null; n?.() },
      fail: (err) => { failed = err; const n = notify; notify = null; n?.() },
    }
    this.waiters.set(threadId, waiter)
    // Wake the parked waiter on abort: signal.aborted is otherwise only
    // re-checked after the next event arrives, so an abort during silence
    // would never take effect.
    const onAbort = () => { const n = notify; notify = null; n?.() }
    signal?.addEventListener('abort', onAbort, { once: true })
    let firstEventTimer = null
    const clearFirstProbe = () => {
      if (firstEventTimer) { clearTimeout(firstEventTimer); firstEventTimer = null }
    }
    try {
      this.send({ type: frameType, payload: { thread_id: threadId, ...payload } })
      // If a turn sits completely silent after send, probe the socket with a
      // transport ping: a live server busy thinking answers pong immediately;
      // a half-open zombie socket fails in ~33s instead of hanging for 300s.
      if (this.firstEventProbeMs > 0) {
        firstEventTimer = setTimeout(() => {
          firstEventTimer = null
          this._sendPing()
        }, this.firstEventProbeMs)
        firstEventTimer.unref?.()
      }
      for (;;) {
        while (q.length) {
          clearFirstProbe()
          const evt = q.shift()
          if (guardTerminals) {
            // real errors still surface; only a completion tail is stale
            if (TERMINAL_EVENTS.has(evt.type) && evt.type !== 'error') continue
            if (TURN_ACTIVITY.has(evt.type)) guardTerminals = false
          }
          onEvent?.(evt)
          yield evt
          const t = evt.type
          const p = evt.payload || {}
          // Turn terminators on this transport (verified against live traffic):
          //  - message_complete WITHOUT payload.continuation_expected===true is
          //    the last assistant message of the turn (the desktop renderer
          //    finalizes on exactly this condition); agentic turns emit one
          //    message_start…message_complete cycle per step and set the flag
          //    on all but the last.
          //  - stream_ended / turn_aborted end the stream/turn outright.
          //  - error / guardrail_blocked / stream_truncated are failures.
          if (t === 'message_complete' && p.continuation_expected !== true) return
          if (t === 'stream_ended' || t === 'turn_aborted') return
          if (t === 'error' || t === 'guardrail_blocked' || t === 'stream_truncated') {
            const quota = ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']
              .some((k) => String(p[k] ?? '') === 'usage_limit')
            if (quota) {
              throw new QuickWsError(p.message || 'usage limit reached', { kind: 'quota' })
            }
            throw new QuickWsError(p.message || p.error || p.reason || `stream ${t}`, { kind: 'stream' })
          }
        }
        if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
        if (failed) throw failed
        await new Promise((r) => { notify = r })
      }
    } finally {
      clearFirstProbe()
      signal?.removeEventListener('abort', onAbort)
      if (this.waiters.get(threadId) === waiter) this.waiters.delete(threadId)
    }
  }

  /** Force a reconnect (e.g. after token refresh). */
  async reconnect() {
    this._stopPing()
    this._clearPongTimeout()
    try { this.ws?.close(4001, 'reconnect') } catch {}
    this.ws = null
    this.lastActivity = 0
    await this.connect()
  }

  async close() {
    this.closed = true
    this._stopPing()
    this._clearPongTimeout()
    this._failAll(new QuickWsError('closed', { kind: 'ws' }))
    try { this.ws?.close(1000, 'bye') } catch {}
    this.ws = null
    this.lastActivity = 0
  }
}
