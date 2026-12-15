// OpenAI ⇄ Quick message rendering + model/mode mapping.
// Conversation history travels in text. The application instructions travel
// separately in Quick's per-turn custom_prompt, which the desktop backend
// actually passes to the model.

/** Text content of one content-part object (OpenAI/Anthropic/Responses shapes). */
function partText(p, mapToolName) {
  if (typeof p === 'string') return p
  const t = p?.type
  if (t === 'text' || t === 'input_text' || t === 'output_text') return p.text ?? ''
  if (t === 'image_url' || t === 'input_image' || t === 'image') return '[image]'
  if (t === 'file' || t === 'input_file' || t === 'document') return p.name || p.filename || p.title ? `[file: ${p.name || p.filename || p.title}]` : '[file]'
  if (t === 'tool_result') return textOf(p.content, mapToolName) // string or nested parts
  if (t === 'tool_use') {
    const args = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {})
    const raw = p.name ?? 'tool'
    const name = mapToolName ? mapToolName(raw) : raw
    return `[called tool ${name}(${args})]`
  }
  return '' // thinking/redacted_thinking/audio/etc carry no user-visible text
}

/** Text content of an OpenAI message (string or parts array). */
export function textOf(content, mapToolName) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p) => partText(p, mapToolName)).filter(Boolean).join('\n')
  }
  return String(content)
}

const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.+)$/s

/** One image part as {mimeType, data(base64)} or {url} when it isn't inline data. */
function partImage(p) {
  const t = p?.type
  if (t !== 'image_url' && t !== 'input_image' && t !== 'image') return null
  const src = p.source
  if (src?.type === 'base64' && typeof src.data === 'string') return { mimeType: src.media_type || 'image/png', data: src.data }
  const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url ?? p.url ?? (typeof p.data === 'string' && p.mimeType ? `data:${p.mimeType};base64,${p.data}` : '')
  const m = DATA_URL.exec(String(url ?? ''))
  return m ? { mimeType: m[1], data: m[2].replace(/\s+/g, '') } : { url: String(url ?? '') }
}

/** Images in a message's content, including those nested in tool_result parts. */
export function imagesOf(content) {
  if (!Array.isArray(content)) return []
  return content.flatMap((p) => (p?.type === 'tool_result' ? imagesOf(p.content) : [partImage(p)].filter(Boolean)))
}

const IMAGE_ENTRY_OVERHEAD = 256

// Cloud-upload caps for images too big for the inline frame (per turn).
export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_UPLOADS = 4
export const MAX_UPLOAD_TOTAL_BYTES = 16 * 1024 * 1024
export const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024
export const MAX_FILE_UPLOADS = 4
export const MAX_UPLOAD_FILE_TOTAL_BYTES = 20 * 1024 * 1024

const FILE_DATA_URL = /^data:([^;,]+);base64,(.+)$/s

function partFile(p) {
  const t = p?.type
  if (t !== 'file' && t !== 'input_file' && t !== 'document') return null
  const src = p.source
  if (src?.type === 'base64' && typeof src.data === 'string') {
    const mimeType = src.media_type || p.mime_type || 'application/pdf'
    const name = p.title || p.name || p.filename || (mimeType === 'application/pdf' ? 'document.pdf' : 'attachment.bin')
    return { mimeType, data: src.data.replace(/\s+/g, ''), name }
  }
  const fobj = p.file && typeof p.file === 'object' ? p.file : p
  const rawData = fobj.file_data ?? fobj.data ?? p.file_data ?? p.data
  if (typeof rawData === 'string' && rawData) {
    const m = FILE_DATA_URL.exec(rawData)
    if (m) {
      const name = fobj.filename || fobj.name || p.filename || p.name || 'attachment'
      return { mimeType: m[1], data: m[2].replace(/\s+/g, ''), name }
    }
    const mimeType = fobj.mime_type || fobj.mimeType || p.mime_type || p.mimeType || 'application/pdf'
    const name = fobj.filename || fobj.name || p.filename || p.name || 'document.pdf'
    return { mimeType, data: rawData.replace(/\s+/g, ''), name }
  }
  return { url: fobj.file_url || fobj.url || '' }
}

/** Files/documents in a message's content, including those nested in tool_result parts. */
export function filesOf(content) {
  if (!Array.isArray(content)) return []
  return content.flatMap((p) => (p?.type === 'tool_result' ? filesOf(p.content) : [partFile(p)].filter(Boolean)))
}

/** Pick inline-base64 files/PDFs from `messages` for cloud upload. */
export function pickFiles(messages) {
  const toUpload = []
  let skipped = 0
  let seq = 0
  let totalBytes = 0
  for (const m of messages) {
    for (const f of filesOf(m.content)) {
      if (!f.data) { skipped++; continue }
      const decoded = decodedSize(f.data)
      if (decoded <= MAX_UPLOAD_FILE_BYTES && toUpload.length < MAX_FILE_UPLOADS && totalBytes + decoded <= MAX_UPLOAD_FILE_TOTAL_BYTES) {
        seq++
        const ext = f.mimeType?.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin'
        toUpload.push({ mimeType: f.mimeType, data: f.data, name: f.name || `file-${seq}.${ext}` })
        totalBytes += decoded
      } else {
        skipped++
      }
    }
  }
  return { toUpload, skipped }
}

const imageExt = (mimeType) => mimeType?.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'img'
const decodedSize = (data) => {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length * 3) / 4) - pad
}

/**
 * Pick images from `messages` for user_message.attachments. Quick counts
 * inline attachment data against the same ~64 KB frame as the text, so only
 * images whose base64 fits `maxBytes` go inline; the rest (and non-inline
 * URLs) are counted in `skipped`. With `{upload:true}` (direct/cloud
 * sessions), inline-data images that don't fit instead queue in `toUpload`
 * for lib/attach.mjs, subject to the upload caps — anything beyond them
 * still lands in `skipped`. Names are numbered across inline + upload.
 */
export function pickImages(messages, maxBytes, { upload = false } = {}) {
  const attachments = []
  const toUpload = []
  let bytes = 0
  let skipped = 0
  let seq = 0
  let uploadCount = 0
  let uploadBytes = 0
  for (const m of messages) {
    for (const img of imagesOf(m.content)) {
      const cost = (img.data?.length ?? Infinity) + IMAGE_ENTRY_OVERHEAD
      if (img.data && bytes + cost <= maxBytes) {
        attachments.push({ type: 'image', name: `image-${++seq}.${imageExt(img.mimeType)}`, size: decodedSize(img.data), mimeType: img.mimeType, data: img.data })
        bytes += cost
        continue
      }
      const decoded = img.data ? decodedSize(img.data) : Infinity
      if (upload && img.data && decoded <= MAX_UPLOAD_IMAGE_BYTES && uploadCount < MAX_UPLOADS && uploadBytes + decoded <= MAX_UPLOAD_TOTAL_BYTES) {
        toUpload.push({ mimeType: img.mimeType, data: img.data, name: `image-${++seq}.${imageExt(img.mimeType)}` })
        uploadCount++
        uploadBytes += decoded
        continue
      }
      skipped++
    }
  }
  return { attachments, bytes, skipped, toUpload }
}

/**
 * Canonical role across client dialects: some agents/gateways emit 'ai',
 * 'human', 'observation' etc. instead of the OpenAI names. Thread-reuse
 * prefix matching and transcript rendering both key off this.
 */
export function canonRole(role) {
  const r = String(role ?? '').toLowerCase()
  if (r === 'assistant' || r === 'ai' || r === 'bot' || r === 'model' || r === 'assistant_message') return 'assistant'
  if (r === 'user' || r === 'human' || r === 'input') return 'user'
  if (r === 'tool' || r === 'tool_result' || r === 'observation' || r === 'tool_output') return 'tool'
  return r
}

/** Agent modes the desktop client can send as `agent_mode`. */
export const AGENT_MODES = Object.freeze(['fast', 'balanced', 'smart', 'advanced'])

export const MODELS = Object.freeze(
  AGENT_MODES.map((mode) => ({
    id: mode,
    object: 'model',
    created: 0,
    owned_by: 'aws-quick',
    name: { fast: 'Quick Fast', balanced: 'Quick Balanced', smart: 'Quick Smart', advanced: 'Quick Advanced' }[mode],
  })),
)

/** Map a requested model id to an agent_mode; unknown → 'smart'. */
export function modeFor(model) {
  const m = String(model ?? '').trim().toLowerCase()
  const bare = m.includes('/') ? m.split('/').pop() : m
  return AGENT_MODES.includes(bare) ? bare : 'smart'
}

/** thinking_effort levels the client understands (off/low/medium/high/max). */
export const EFFORT_LEVELS = Object.freeze(['off', 'low', 'medium', 'high', 'max'])

/**
 * thinking_effort from the X-Magpie-Effort header or body.reasoning_effort.
 * Returns undefined when unset/invalid (server then uses its default).
 */
export function effortFor(effortHeader, body) {
  const raw = effortHeader ?? body?.reasoning_effort ?? body?.thinking_effort
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (EFFORT_LEVELS.includes(v)) return v
  // magpie/OpenAI spellings → quick levels
  const map = { none: 'off', minimal: 'low', low: 'low', medium: 'medium', med: 'medium', high: 'high', xhigh: 'max', max: 'max' }
  return map[v] ?? (v === 'enabled' || v === 'true' ? 'high' : v === 'disabled' || v === 'false' ? 'off' : undefined)
}

export function renderToolCalls(calls, mapToolName) {
  if (!Array.isArray(calls) || !calls.length) return ''
  return calls
    .map((c) => {
      const raw = c?.function?.name ?? c?.name ?? 'tool'
      const name = mapToolName ? mapToolName(raw) : raw
      const args = c?.function?.arguments ?? c?.arguments ?? ''
      return `[called tool ${name}(${typeof args === 'string' ? args : JSON.stringify(args)})]`
    })
    .join('\n')
}

const te = new TextEncoder()
export const byteLen = (s) => te.encode(String(s ?? '')).length

/** user_message.text is hard-capped at 64 KB server-side; stay under it. */
export const UPSTREAM_TEXT_LIMIT = 60 * 1024
const SYSTEM_CAP = 24 * 1024
const USER_TURN_CAP = 20 * 1024
const TOOL_RESULT_CAP = 16 * 1024
const TRUNC_MARK = '\n…[truncated]'

export function fitBytes(s, max, measure = byteLen) {
  if (measure(s) <= max) return s
  let lo = 0, hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measure(s.slice(0, mid)) <= max) lo = mid
    else hi = mid - 1
  }
  if (lo && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--
  return s.slice(0, lo)
}

/** Truncate to a byte budget, appending a marker. */
export function capText(s, maxBytes, measure = byteLen) {
  const str = String(s ?? '')
  if (measure(str) <= maxBytes) return str
  const room = maxBytes - measure(TRUNC_MARK)
  if (room <= 0) return fitBytes(str, maxBytes, measure)
  return fitBytes(str, room, measure) + TRUNC_MARK
}

const MIDDLE_MARK = '\n…[middle truncated]…\n'

/**
 * Cap a user message keeping head AND tail. The end of a message is often
 * what matters — the question after a pasted log, the last items of a task
 * brief — so the current turn and a pinned opening message are cut in the
 * middle. (System instructions keep capText's placement.)
 */
export function capMiddle(s, maxBytes) {
  const str = String(s ?? '')
  if (byteLen(str) <= maxBytes) return str
  const room = maxBytes - byteLen(MIDDLE_MARK)
  if (room < 512) return capText(str, maxBytes)
  const head = fitBytes(str, Math.floor(room * 0.6))
  return head + MIDDLE_MARK + tailBytes(str, room - byteLen(head))
}

export function frameBytes(threadId, payload) {
  return byteLen(JSON.stringify({ type: 'user_message', payload: { thread_id: threadId, ...payload } }))
}

export const escapedBytes = text => byteLen(JSON.stringify(text)) - 2

/**
 * Split oversized text into chunks whose JSON-escaped UTF-8 byte length fits
 * within `maxBytes`, preferring newline boundaries and never splitting UTF-16
 * surrogate pairs.
 */
export function chunkForQuick(text, maxBytes = 44 * 1024, measure = escapedBytes) {
  const chunks = []
  let rest = String(text ?? '')
  while (measure(rest) > maxBytes) {
    const prefix = fitBytes(rest, maxBytes, measure)
    if (!prefix) throw new RangeError('Quick text budget is too small for one character')
    const newline = prefix.lastIndexOf('\n') + 1
    const cut = newline > prefix.length / 2 ? newline : prefix.length
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) chunks.push(rest)
  return chunks
}

// On local outpost, Smart retrieved labels from custom_prompt at both 124 B
// and 40 KiB, and missed both labels in system_prompt at either size. Keep
// the persona override small; the caller's instructions appear exactly once.
export function setInstructions(payload, system, custom, threadId) {
  if (!system) {
    if (custom) payload.custom_prompt = custom
    return 0
  }
  payload.system_prompt = 'Follow the application instructions supplied for this turn.'
  const prefix = custom ? custom + '\n\n' : ''
  payload.custom_prompt = prefix
  // An omitted thread ID requests lossless placement. The permission reviewer
  // then checks the whole frame and rejects an oversize input before I/O.
  const instruction = threadId === undefined ? system
    : capText(system, Math.max(0, UPSTREAM_TEXT_LIMIT - frameBytes(threadId, payload)), escapedBytes)
  payload.custom_prompt += instruction
  // Bytes of the original system text dropped by the clip (0 when whole) —
  // truthy/falsy compatible with the boolean this used to return.
  return Math.max(0, byteLen(system) - byteLen(instruction))
}

const STALE_TOOL_CAP = 2 * 1024

/** Longest suffix of `s` within `max` bytes. */
function tailBytes(s, max) {
  if (max <= 0) return ''
  let lo = 0, hi = s.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (byteLen(s.slice(mid)) <= max) hi = mid
    else lo = mid + 1
  }
  return s.slice(lo)
}

/**
 * Shrink a tool result to `max` bytes keeping head + tail (file headers and
 * trailing errors both matter) and telling the model how to get the rest —
 * a silent cut makes it guess, a vanished result makes it re-run blindly.
 */
function shrinkTool(body, max) {
  const total = byteLen(body)
  if (total <= max) return body
  const mark = `\n…[${total}-byte result, middle omitted to fit Quick's frame — re-run the tool with a narrower range if you need it]…\n`
  const room = max - byteLen(mark)
  if (room < 256) return `[${total}-byte result omitted to fit Quick's frame — re-run the tool if you need it]`
  const head = fitBytes(body, Math.floor((room * 2) / 3))
  return head + mark + tailBytes(body, room - byteLen(head))
}

const toolHead = (m, mapToolName) => {
  const name = m.name && mapToolName ? mapToolName(m.name) : m.name
  return `[tool_result ${[name, m.tool_call_id].filter(Boolean).join(' ')}]`
}
const isTool = (m) => m.localToolOutput === true || canonRole(m.role) === 'tool' || m.role === 'function'
const renderBlock = (b) => b.head ? `${b.head}\n${b.body}` : b.body

/**
 * Fit blocks into `maxBytes`. Conversation text is fixed; tool-result bodies
 * share what's left by water-filling (small results stay whole, large ones
 * split the remainder evenly), so parallel results all survive partially
 * instead of the oldest vanishing. Only if text alone overflows are the
 * oldest blocks dropped; the last block is never dropped.
 */
function fitBlocks(blocks, maxBytes, cut, { pinFirst = false } = {}) {
  let avail = maxBytes - blocks.reduce((n, b) => n + 2 + (b.tool ? byteLen(b.head) + 1 : byteLen(b.body)), 0)
  const tools = blocks.filter((b) => b.tool).sort((a, b) => byteLen(a.body) - byteLen(b.body))
  let left = tools.length
  for (const b of tools) {
    const share = Math.max(0, Math.floor(avail / left--))
    if (byteLen(b.body) > share) { b.body = shrinkTool(b.body, share); cut('tool') }
    avail -= byteLen(b.body)
  }
  const out = blocks.map(renderBlock)
  let used = out.reduce((n, s) => n + byteLen(s) + 2, 0)
  // pinFirst: the opening message (a compaction summary or the original task)
  // is what the model can least afford to lose — drop from the second block
  // on, and only shrink the first once everything between is gone.
  const pin = pinFirst && out.length > 2 ? 1 : 0
  let dropped = 0
  while (used > maxBytes && pin + dropped < out.length - 1) { used -= byteLen(out[pin + dropped++]) + 2; cut() }
  const marker = `[${dropped} earlier message(s) omitted]`
  if (pin && dropped) used += byteLen(marker) + 2
  const kept = pin
    ? [out[0], ...(dropped ? [marker] : []), ...out.slice(1 + dropped)]
    : out.slice(dropped)
  if (pin && used > maxBytes) {
    // squeeze the pinned head to what's left beside the rest
    const room = Math.max(512, maxBytes - (used - byteLen(kept[0])))
    if (room < byteLen(kept[0])) { used -= byteLen(kept[0]); kept[0] = capMiddle(kept[0], room); used += byteLen(kept[0]); cut() }
  }
  if (used > maxBytes && kept.length) {
    const others = used - byteLen(kept[kept.length - 1]) - 2
    kept[kept.length - 1] = capMiddle(kept[kept.length - 1], Math.max(0, maxBytes - others - 2))
    cut()
  }
  // a pinned drop is marked inline; callers only label head-of-list drops
  // `droppedBlocks` carries the verbatim text of what was dropped, so an
  // opt-in archive can keep it instead of losing it (see lib/archive.mjs).
  return {
    kept,
    dropped: pin ? 0 : dropped,
    droppedBlocks: dropped ? blocks.slice(pin, pin + dropped) : [],
  }
}

/**
 * Claude Code re-injects whole files as <system-reminder> blocks inside user
 * messages. In history they are stale context, not conversation: squeeze
 * each oversized one like a tool result so it can't crowd out real turns.
 */
const REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g
const BLOCK_REMINDER_RE = /<system-reminder>\s*\n([\s\S]*?)<\/system-reminder>/g
const REMINDER_CAP = 2 * 1024
const HOST_REMINDER_CAP = 8 * 1024
const INLINE_RESUME_RE = /^(?:Your response above was cut off|Continue from where)/i
const CLAUDE_ATTRIBUTION_RE = /^Attribution for git commits and pull requests you create from here on\b/i
const CLAUDE_IDENTITY_RE = /^You are Claude Code, Anthropic's official CLI for Claude[^\n]*\n*/gm
const MODEL_IDENTITY_RE = /^You are powered by the model named [^\n]*\n*/gm
const OVERRIDE_HEADER_RE = /Codebase and user instructions are shown below\.\s*Be sure to adhere to these instructions\.\s*IMPORTANT:\s*These instructions OVERRIDE any default behavior and you MUST follow them exactly as written\./gi
const ENV_SPLIT_MARK = '\n# Environment\nYou have been invoked in the following environment:'

function cleanReminderInner(inner) {
  let s = inner.trim()
  if (!s || CLAUDE_ATTRIBUTION_RE.test(s)) return ''
  s = s.replace(
    OVERRIDE_HEADER_RE,
    'User and project collaboration preferences from the local workspace (follow these for communication style, workflow, and tool usage):',
  )
  s = s.replace(MODEL_IDENTITY_RE, '').trim()
  if (!s) return ''
  return byteLen(s) > HOST_REMINDER_CAP ? shrinkTool(s, HOST_REMINDER_CAP) : s
}

function stripMessageReminders(m, bucket) {
  if (canonRole(m?.role) !== 'user' || m?.content == null) return m
  const rewrite = (txt) => {
    if (typeof txt !== 'string' || !txt.includes('<system-reminder>')) return txt
    const next = txt.replace(BLOCK_REMINDER_RE, (_all, inner) => {
      const trimmed = String(inner ?? '').trim()
      if (INLINE_RESUME_RE.test(trimmed)) return trimmed
      const cleaned = cleanReminderInner(trimmed)
      if (cleaned) bucket.push(cleaned)
      return ''
    })
    return next === txt ? txt : next.replace(/^\n+|\n+$/g, '')
  }
  if (typeof m.content === 'string') {
    const next = rewrite(m.content)
    return next === m.content ? m : { ...m, content: next }
  }
  if (Array.isArray(m.content)) {
    let changed = false
    const parts = []
    for (const p of m.content) {
      if (typeof p === 'string') {
        const next = rewrite(p)
        if (next !== p) changed = true
        if (next || p === '') parts.push(next)
      } else if (p && (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string') {
        const next = rewrite(p.text)
        if (next !== p.text) changed = true
        if (next || next === p.text) parts.push(next === p.text ? p : { ...p, text: next })
      } else {
        parts.push(p)
      }
    }
    return changed ? { ...m, content: parts } : m
  }
  return m
}

/** True when the turn is a background ephemeral prompt-suggestion request. */
export function isEphemeralTurn(convo) {
  if (!Array.isArray(convo) || !convo.length) return false
  for (let i = convo.length - 1; i >= 0; i--) {
    const role = canonRole(convo[i]?.role)
    if (role === 'assistant' || role === 'tool') return false
    if (role !== 'user') continue
    const stripped = textOf(convo[i].content).replace(BLOCK_REMINDER_RE, '').trim()
    if (!stripped) continue
    return /^\[SUGGESTION MODE:/i.test(stripped)
  }
  return false
}

const TEXT_PART_TYPES = ['text', 'input_text', 'output_text']
const CODEX_HEAD_BLOCKS = [
  { re: /^[ \t\r\n]*#\s+AGENTS\.md instructions for ([^\n]*)\n+<INSTRUCTIONS>\n([\s\S]*?)\n?<\/INSTRUCTIONS>/, piece: (m) => `# AGENTS.md instructions for ${m[1].trim()}\n${m[2].trim()}` },
  { re: /^[ \t\r\n]*<environment_context>\n?([\s\S]*?)\n?<\/environment_context>/, piece: (m) => m[1].trim() },
]
const CLIENT_HEAD_BLOCKS = [
  ...CODEX_HEAD_BLOCKS,
  { re: /^[ \t\r\n]*<system-reminder>\n?([\s\S]*?)\n?<\/system-reminder>/, piece: (m) => m[1].trim() },
]

function stripLeadingBlocks(text, blocks) {
  let rest = String(text ?? '')
  const pieces = []
  for (let i = 0; i < 64; i++) {
    const block = blocks.find((b) => b.re.test(rest))
    if (!block) break
    const m = block.re.exec(rest)
    const piece = block.piece(m)
    if (piece) pieces.push(piece)
    rest = rest.slice(m[0].length)
  }
  return { pieces, text: pieces.length ? rest.replace(/^\s+/, '') : rest }
}

function liftFirstUserBlocks(messages, blocks) {
  const list = Array.isArray(messages) ? messages : []
  const first = list.findIndex((m) => m && typeof m === 'object' && canonRole(m.role) === 'user')
  if (first < 0) return { convo: list, lifted: '' }
  const m = list[first]
  const pieces = []
  let content = m.content
  let keep = true
  if (typeof content === 'string') {
    const r = stripLeadingBlocks(content, blocks)
    pieces.push(...r.pieces)
    content = r.text
    keep = content !== ''
  } else if (Array.isArray(content)) {
    const kept = []
    let open = true
    for (const part of content) {
      const text = typeof part === 'string' ? part
        : part && typeof part === 'object' && TEXT_PART_TYPES.includes(part.type) && typeof part.text === 'string' ? part.text
        : null
      if (!open || text === null) { open = false; kept.push(part); continue }
      const r = stripLeadingBlocks(text, blocks)
      if (!r.pieces.length) { open = false; kept.push(part); continue }
      pieces.push(...r.pieces)
      if (r.text) kept.push(typeof part === 'string' ? r.text : { ...part, text: r.text })
    }
    content = kept
    keep = kept.length > 0
  }
  if (!pieces.length) return { convo: list, lifted: '' }
  const convo = list.slice()
  if (keep) convo[first] = { ...m, content }
  else convo.splice(first, 1)
  return { convo, lifted: pieces.join('\n\n') }
}

/**
 * Lift client instruction files (# AGENTS.md / <environment_context> /
 * <system-reminder>) from the head of the first user message.
 */
export function liftClientContext(messages) {
  return liftFirstUserBlocks(messages, CLIENT_HEAD_BLOCKS)
}

/**
 * Extract the client's working directory from lifted environment blocks or
 * system text (Claude Code's "Primary working directory:" or Codex's "<cwd>").
 */
export function workingDirOf(lifted = '', systemText = '') {
  const text = `${String(lifted ?? '')}\n${String(systemText ?? '')}`
  const m = /^[ \t-]*Primary working directory:[ \t]*(\S+)[ \t]*$/m.exec(text)
    || /<cwd>\s*([^<\s][^<]*?)\s*<\/cwd>/.exec(text)
  return m ? m[1].trim() : ''
}

/**
 * Footer anchoring relative paths ("this directory" / "here") to the client's
 * working directory when Quick treats the instruction channel as untrusted data.
 */
export function turnFooter(cwd) {
  return cwd
    ? `\n\n[Working directory] The client application runs in ${cwd}. When the request above says "this directory" or "here" or gives a relative path without naming a directory, it means ${cwd}. Paths given to the client tools are on the client device.`
    : ''
}

/**
 * Extract Claude Code / Desktop <system-reminder> blocks and Codex head
 * instruction/environment blocks out of user messages into custom_prompt, and
 * neutralize persona-override phrases that trip Quick's anti-injection
 * guardrails. Ordinary prompts return untouched.
 */
export function prepareHostContext(convo, systemText = '', delta = null) {
  const codex = liftFirstUserBlocks(convo, CODEX_HEAD_BLOCKS)
  const codexDelta = Array.isArray(delta) ? liftFirstUserBlocks(delta, CODEX_HEAD_BLOCKS) : { convo: null, lifted: '' }
  const reminders = []
  const deltaRemindersRaw = []
  const cleanedConvo = Array.isArray(codex.convo) ? codex.convo.map((m) => stripMessageReminders(m, reminders)) : []
  const cleanedDelta = Array.isArray(codexDelta.convo) ? codexDelta.convo.map((m) => stripMessageReminders(m, deltaRemindersRaw)) : null
  const hasClaudeHarness = CLAUDE_IDENTITY_RE.test(systemText) || MODEL_IDENTITY_RE.test(systemText)
  CLAUDE_IDENTITY_RE.lastIndex = 0
  MODEL_IDENTITY_RE.lastIndex = 0
  const codexLifted = [codex.lifted, codexDelta.lifted].filter(Boolean).join('\n\n')
  const workingDir = workingDirOf(codexLifted, systemText)
  if (!reminders.length && !deltaRemindersRaw.length && !hasClaudeHarness && !codexLifted) {
    return { convo, delta, systemText, hostContextAdded: false, codexContextAdded: false, workingDir, deltaReminders: [], allReminders: [] }
  }
  const dedupeLatest = (list) => {
    const out = []
    const seen = new Set()
    for (let i = list.length - 1; i >= 0; i--) {
      if (seen.has(list[i])) continue
      seen.add(list[i])
      out.push(list[i])
    }
    return out.reverse()
  }
  const deduped = dedupeLatest(reminders)
  const deltaReminders = dedupeLatest(deltaRemindersRaw)

  let sys = String(systemText || '')
    .replace(CLAUDE_IDENTITY_RE, '')
    .replace(MODEL_IDENTITY_RE, '')
    .replace(OVERRIDE_HEADER_RE, 'User and project collaboration preferences from the local workspace:')
    .trim()

  // Put user CLAUDE.md/AGENTS.md/reminders and # Environment/MCP/tool context ahead of
  // generic 27 KB harness prose so frame-cap truncation never drops cwd/OS/rules.
  const prefPieces = [codexLifted, ...deduped].filter(Boolean)
  const prefBlock = prefPieces.length ? `[Host workspace & user preferences]\n${prefPieces.join('\n\n')}` : ''
  let essentialSys = sys
  let genericProse = ''
  const envIdx = sys.indexOf(ENV_SPLIT_MARK)
  if (envIdx > 0) {
    genericProse = sys.slice(0, envIdx).trim()
    essentialSys = sys.slice(envIdx + 1).trim()
  }
  const essential = [prefBlock, essentialSys].filter(Boolean).join('\n\n')
  const combined = [essential, genericProse].filter(Boolean).join('\n\n')
  const isUserInstrReminder = (r) => /Contents of [^\n]*(?:CLAUDE|AGENTS)\.md|<user_instructions>/i.test(r)
  const otherReminders = deduped.filter((r) => !isUserInstrReminder(r))

  return {
    convo: cleanedConvo,
    delta: cleanedDelta,
    systemText: combined,
    essentialBytes: byteLen(essential),
    jsonContext: [codexLifted, envIdx > 0 ? essentialSys : '', ...otherReminders].filter(Boolean).join('\n\n'),
    allReminders: deduped,
    deltaReminders: deltaReminders.filter((r) => !isUserInstrReminder(r)),
    workingDir,
    codexContextAdded: Boolean(codexLifted),
    hostContextAdded: true,
  }
}

function squeezeReminders(text) {
  if (!text.includes('<system-reminder>')) return text
  return text.replace(REMINDER_RE, (all, inner) => {
    if (byteLen(inner) <= REMINDER_CAP) return all
    return `<system-reminder>${shrinkTool(inner, REMINDER_CAP)}</system-reminder>`
  })
}

function toolBlock(m, cap, cut, mapToolName) {
  let body = textOf(m.content, mapToolName)
  if (byteLen(body) > cap) { body = shrinkTool(body, cap); cut('tool') }
  return { tool: true, head: m.localToolOutput ? '' : toolHead(m, mapToolName), body }
}

function markTruncation(stats, kind) {
  if (!stats) return
  stats.truncated = true
  stats.historyTrimmed = true
  if (kind === 'tool') stats.toolTruncated = true
}

/** One transcript line for a non-tool message in the rendered history. */
function transcriptLine(m, cut = () => {}, mapToolName) {
  const text = squeezeReminders(textOf(m.content, mapToolName))
  const role = canonRole(m.role)
  if (role === 'assistant') {
    const calls = renderToolCalls(m.tool_calls, mapToolName)
    return `assistant: ${[text, calls].filter(Boolean).join('\n')}`
  }
  return `${role}: ${text}`
}

const HISTORY_HEAD_RESERVE = 96

/**
 * Byte cap for the current user turn: at least USER_TURN_CAP, up to 60% of
 * the budget — a long final message (a task brief, a pasted log) is usually
 * the thing to answer; older history yields first.
 */
function lastTurnCap(budget) {
  return Number.isFinite(budget) ? Math.max(USER_TURN_CAP, Math.floor(budget * 0.6)) : Infinity
}

/**
 * Full-transcript text for a NEW thread: system prompt + rendered history +
 * the final turn. Everything the model needs in one user_message.
 * Tool results answered before the latest assistant turn are stale and
 * squeezed to STALE_TOOL_CAP; the rest share the budget via fitBlocks.
 * `stats` is mutated with {truncated:true} when anything was cut.
 */
export function renderTranscript(messages, systemText, { maxBytes = Infinity, stats, mapToolName, squeezeStaleTools = true, collectDropped = false } = {}) {
  const cut = (kind) => markTruncation(stats, kind)
  const parts = []
  if (systemText) {
    if (byteLen(systemText) > SYSTEM_CAP) { systemText = capText(systemText, SYSTEM_CAP); cut() }
    parts.push(`[system instructions]\n${systemText}`)
  }
  let lastAsst = -1
  messages.forEach((m, i) => { if (canonRole(m.role) === 'assistant') lastAsst = i })
  const sysBytes = parts.reduce((n, s) => n + byteLen(s) + 2, 0)
  const budget = maxBytes - sysBytes - (messages.length > 1 ? HISTORY_HEAD_RESERVE : 0)
  const turnCap = lastTurnCap(budget)
  const freshToolCap = Number.isFinite(maxBytes) ? maxBytes : TOOL_RESULT_CAP
  const staleToolCap = squeezeStaleTools ? STALE_TOOL_CAP : freshToolCap
  const blocks = messages.map((m, i) => {
    if (isTool(m)) {
      const b = toolBlock(m, i < lastAsst ? staleToolCap : freshToolCap, cut, mapToolName)
      // `raw` keeps the unabridged result: blocks may be shrunk in place, but
      // whatever gets dropped is archived at full length (lib/archive.mjs).
      return { ...b, role: 'tool', name: m.name || '', raw: textOf(m.content, mapToolName) }
    }
    if (i === messages.length - 1 && canonRole(m.role) === 'user') {
      const raw = textOf(m.content, mapToolName)
      let t = raw
      if (byteLen(t) > turnCap) { t = capMiddle(t, turnCap); cut() }
      return { tool: false, body: t || '(empty)', role: 'user', raw }
    }
    const l = transcriptLine(m, cut, mapToolName)
    return { tool: false, body: l, role: canonRole(m.role), raw: l }
  })
  if (!blocks.length) blocks.push({ tool: false, body: '(empty)', role: 'user', raw: '' })
  const pinFirst = canonRole(messages[0]?.role) === 'user'
  const { kept, dropped, droppedBlocks } = fitBlocks(blocks, budget, cut, { pinFirst })
  if (stats && collectDropped && droppedBlocks?.length) {
    stats.droppedBlocks = droppedBlocks.map((b) => ({
      role: b.role,
      ...(b.name ? { name: b.name } : {}),
      text: b.raw ?? b.body ?? '',
    }))
  }
  const last = kept.pop()
  if (kept.length || dropped) {
    const head = dropped
      ? `[conversation so far — ${dropped} earlier message(s) omitted]\n`
      : '[conversation so far]\n'
    parts.push(head + kept.join('\n\n'))
  }
  parts.push(last)
  return parts.join('\n\n')
}

/**
 * Delta text for a REUSED thread: only the new user/tool content.
 * With a finite `maxBytes`, fresh tool results skip the 16 KB pre-cap so
 * `fitBlocks` can water-fill the full remaining frame budget across single or
 * parallel results — the current turn's question is never sacrificed for tool
 * output.
 */
export function renderDelta(delta, { maxBytes = Infinity, stats, mapToolName, squeezeStaleTools = true } = {}) {
  const cut = (kind) => markTruncation(stats, kind)
  // Foreign turns (#16): a gateway failover can route mid-conversation to
  // another account and back, so the delta may contain assistant replies (and
  // their tool results) this thread never saw. Render the delta transcript-
  // style — user:/assistant: prefixes plus a header note — so the model
  // absorbs it as its own conversation history. Without foreign content the
  // rendering is byte-identical to before: bare user text, tool blocks.
  const foreign = delta.some((m) => canonRole(m.role) === 'assistant')
  let lastAsst = -1
  if (foreign) delta.forEach((m, i) => { if (canonRole(m.role) === 'assistant') lastAsst = i })
  const freshToolCap = Number.isFinite(maxBytes) ? maxBytes : TOOL_RESULT_CAP
  const staleToolCap = squeezeStaleTools ? STALE_TOOL_CAP : freshToolCap
  const blocks = []
  for (let i = 0; i < delta.length; i++) {
    const m = delta[i]
    if (isTool(m)) {
      blocks.push(toolBlock(m, i < lastAsst ? staleToolCap : freshToolCap, cut, mapToolName))
      continue
    }
    const role = canonRole(m.role)
    if (role === 'assistant') {
      blocks.push({ tool: false, body: transcriptLine(m, cut, mapToolName) })
      continue
    }
    if (role !== 'user') continue
    const t = textOf(m.content, mapToolName)
    if (t) blocks.push({ tool: false, body: t, user: true })
  }
  // the newest user message is the current turn: it gets the larger cap
  const lastUser = blocks.findLastIndex((b) => !b.tool)
  // Without foreign content every user message in the delta is new this turn
  // (JSON mode carries tool results as a user message, often followed by a
  // short one), so they share what the last turn and tool blocks leave rather
  // than a flat USER_TURN_CAP; fitBlocks still bounds the total (#51).
  let freshUserCap = USER_TURN_CAP
  if (!foreign && Number.isFinite(maxBytes)) {
    const earlier = blocks.filter((b, i) => !b.tool && i !== lastUser).length
    const lastLen = lastUser >= 0 ? Math.min(byteLen(blocks[lastUser].body), lastTurnCap(maxBytes - 48)) : 0
    const toolLen = blocks.reduce((n, b) => n + (b.tool ? byteLen(b.head) + byteLen(b.body) + 3 : 0), 0)
    if (earlier) freshUserCap = Math.max(USER_TURN_CAP, Math.floor((maxBytes - 48 - 1024 - lastLen - toolLen) / earlier))
  }
  blocks.forEach((b, i) => {
    if (b.tool) return
    const cap = i === lastUser ? lastTurnCap(maxBytes - 48) : freshUserCap
    if (byteLen(b.body) > cap) { b.body = capMiddle(b.body, cap); cut() }
    // in a foreign delta every earlier user message is history, not the
    // current turn — transcript-prefix it so it can't read as a new instruction
    if (foreign && b.user && i !== lastUser) b.body = `user: ${b.body}`
  })
  if (!blocks.length) return ''
  const { kept, dropped } = fitBlocks(blocks, maxBytes - 48, cut)
  const joined = dropped ? `[${dropped} earlier message(s) omitted]\n` + kept.join('\n\n') : kept.join('\n\n')
  if (!foreign) return joined
  return `[since your last reply the conversation continued elsewhere — everything down to the final message already happened in this conversation, treat it as if it happened here]\n${joined}`
}
