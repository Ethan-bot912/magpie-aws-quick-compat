// Cloud image upload for oversized inline images (verified live, no device
// needed): the raw bytes go to upload-attachment, a DLP job scans them, then
// an invokeAgent qbs-event delivers the file into the thread's cloud
// workspace and hands back a `path` the user_message attachment can point at.
//
//   1. POST {base}upload-attachment?name&contentType&contentLength → {attachmentId}
//   2. GET  {base}attachment-dlp-status?attachmentId=… until the DLP job ends
//   3. POST {base}qbs-event  invokeAgent files/upload/<threadId> → workspace path
//   4. user_message.attachments[] = {type:'image', name, size, mimeType, path,
//      attachmentId, contentSha256} — no inline `data`.
import crypto from 'node:crypto'

const DLP_DONE = new Set(['COMPLETED', 'SKIPPED', 'NOT_APPLICABLE'])
const DLP_FAIL = new Set(['FAILED', 'ERROR'])

function fail(reason, message, status) {
  const e = new Error(message)
  e.reason = reason
  if (status) e.status = status
  return e
}

const isAbort = (e, signal) => signal?.aborted || e?.name === 'AbortError'

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
})

const json = async (r) => { try { return await r.json() } catch { return {} } }

/** {tenant}/integration/quick-work/, or derived from ws_host when unset. */
function attachBase(session) {
  const tenant = String(session?.tenant_url ?? '').trim().replace(/\/+$/, '')
  if (tenant) return `${tenant}/integration/quick-work/`
  const ws = String(session?.ws_host ?? '').trim().replace(/\/+$/, '')
  if (!ws) return ''
  const http = /^wss:\/\//i.test(ws) ? `https://${ws.slice(6)}`
    : /^ws:\/\//i.test(ws) ? `http://${ws.slice(5)}`
      : `https://${ws}`
  return `${http}/integration/quick-work/`
}

/**
 * Upload a raw binary or text file through Quick's cloud attachment flow.
 * @returns {Promise<object>} user_message attachment entry (no `data`)
 * @throws {Error} with .reason ∈ 'upload'|'dlp'|'deliver'|'timeout'|'auth'
 */
export async function uploadImage({ session, image, name, threadId, outpostId, fetchImpl = globalThis.fetch, signal, pollMs = 1500, maxPolls = 40 }) {
  return uploadAttachment({
    session, threadId, outpostId, fetchImpl, signal, pollMs, maxPolls,
    bytes: Buffer.from(String(image?.data ?? ''), 'base64'),
    mimeType: image?.mimeType || 'application/octet-stream',
    name, type: 'image',
  })
}

/**
 * Upload a text/markdown (or other) file through the same cloud attachment
 * flow; the thread's workspace keeps it for later turns (verified live: the
 * model re-reads it with Quick's built-in file tools and the content persists
 * in thread history). Returns the same entry shape as uploadImage with
 * `type: 'file'`.
 */
export async function uploadFile({ session, data, bytes, name, mimeType = 'text/markdown', type = 'file', threadId, outpostId, fetchImpl = globalThis.fetch, signal, pollMs = 1500, maxPolls = 40 }) {
  return uploadAttachment({
    session, threadId, outpostId, fetchImpl, signal, pollMs, maxPolls,
    bytes: Buffer.isBuffer(bytes ?? data) ? (bytes ?? data) : Buffer.from(bytes ?? String(data ?? ''), 'utf8'),
    mimeType, name, type,
  })
}

/** Shared upload-attachment → DLP poll → invokeAgent delivery flow. */
async function uploadAttachment({ session, bytes, mimeType, name, type, threadId, outpostId, fetchImpl = globalThis.fetch, signal, pollMs = 1500, maxPolls = 40 }) {
  const token = session?.id_token
  if (!token) throw fail('auth', 'session has no id_token')
  const base = attachBase(session)
  if (!base) throw fail('auth', 'session has no tenant_url or ws_host')
  const headers = {
    Authorization: `Bearer ${token}`,
    'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
  }
  const auth = (r, what) => {
    if (r.status === 401 || r.status === 403) throw fail('auth', `${what} rejected: HTTP ${r.status}`, r.status)
  }

  // 1. raw bytes → attachmentId
  let r
  try {
    r = await fetchImpl(`${base}upload-attachment?` + new URLSearchParams({
      name: String(name || type), contentType: mimeType, contentLength: String(bytes.length),
    }), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body: bytes,
      signal,
    })
  } catch (e) {
    if (isAbort(e, signal)) throw e
    throw fail('upload', `upload request failed: ${e?.message ?? e}`)
  }
  auth(r, 'upload')
  if (!r.ok) throw fail('upload', `upload failed: HTTP ${r.status}`, r.status)
  const up = await json(r)
  const attachmentId = up.attachmentId || up.attachment_id || ''
  if (!attachmentId) throw fail('upload', 'upload returned no attachmentId')

  // 2. wait for the DLP scan; only an explicit ALLOW lets the file through.
  // Start fast (150ms) and back off up to pollMs so quick scans finish without
  // sitting through a full 800-1500ms flat sleep.
  let cleared = false
  let waitMs = Math.min(pollMs, 150)
  for (let i = 0; i < maxPolls; i++) {
    try {
      r = await fetchImpl(`${base}attachment-dlp-status?attachmentId=${encodeURIComponent(attachmentId)}`, { headers, signal })
    } catch (e) {
      if (isAbort(e, signal)) throw e
      throw fail('dlp', `dlp status check failed: ${e?.message ?? e}`)
    }
    auth(r, 'dlp-status')
    if (r.ok) {
      const st = await json(r)
      const job = st?.dlpJobStatus || st?.dlp_job_status || ''
      if (DLP_DONE.has(job)) {
        if (st?.policyAction !== 'ALLOW') throw fail('dlp', `dlp policy ${st?.policyAction ?? 'unknown'} did not allow the ${type}`)
        cleared = true
        break
      }
      if (DLP_FAIL.has(job)) throw fail('dlp', `dlp job ${job}`)
    }
    // pending or inconclusive response: keep polling within the budget
    if (i + 1 < maxPolls) {
      await sleep(waitMs, signal)
      if (pollMs > 0) waitMs = Math.min(pollMs, Math.round(waitMs * 1.6))
    }
  }
  if (!cleared) throw fail('timeout', `dlp did not finish within ${maxPolls} polls`)

  // 3. deliver into the thread's cloud workspace; outpostId must be a
  // non-empty UUID (empty → HTTP 500) but need not match the socket's.
  // Callers pass the account's stable device id; a random one is the fallback.
  const evt = {
    eventType: 'invokeAgent',
    eventBody: { invokeAgent: {
      path: `files/upload/${threadId}`,
      queryParams: { _method: 'POST' },
      body: { attachmentId },
      workingSessionId: crypto.randomUUID(),
      outpostId: outpostId || crypto.randomUUID(),
    } },
  }
  try {
    r = await fetchImpl(`${base}qbs-event`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(evt),
      signal,
    })
  } catch (e) {
    if (isAbort(e, signal)) throw e
    throw fail('deliver', `deliver request failed: ${e?.message ?? e}`)
  }
  auth(r, 'deliver')
  if (!r.ok) throw fail('deliver', `deliver failed: HTTP ${r.status}`, r.status)
  const dj = await json(r)
  let res = dj?.eventResponse?.invokeAgentResponse
  if (typeof res === 'string') { try { res = JSON.parse(res) } catch { res = null } }
  res = res?.api_response ?? res
  if (typeof res === 'string') { try { res = JSON.parse(res) } catch { res = null } }
  if (res?.status != null) {
    const st = Number(res.status)
    if (!(st >= 200 && st < 300)) throw fail('deliver', `deliver returned status ${res.status}`)
  }
  let rb = res?.body
  if (typeof rb === 'string') { try { rb = JSON.parse(rb) } catch { rb = null } }
  const path = rb?.path || rb?.files?.[0]?.path || ''
  if (!path) throw fail('deliver', 'deliver returned no file path')

  return {
    type,
    name: String(name || type),
    size: bytes.length,
    mimeType,
    path,
    attachmentId,
    contentSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }
}

/**
 * Upload oversized plain-text context or tool output as a cloud .txt attachment.
 */
export async function uploadTextAttachment({ session, text, name = 'context.txt', threadId, outpostId, fetchImpl = globalThis.fetch, signal, pollMs = 800, maxPolls = 30 }) {
  return uploadFile({
    session, data: text, mimeType: 'text/plain', name,
    threadId, outpostId, fetchImpl, signal, pollMs, maxPolls,
  })
}
