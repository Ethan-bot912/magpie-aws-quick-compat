// Lossless tool-output slimming + greedy round-level local spill/outline.
//
// Keeps warm and cold tool turns inside Quick's 60 KiB single-frame budget
// without touching custom_prompt (preserving ~99.8% prompt cache hits), without
// disabling direct_chat, and without waiting on cloud upload / DLP polling.
//
// Design rules:
// - Read tool outputs that exceed budget point back to their ORIGINAL file_path
//   instead of writing a duplicate copy to ~/.cache (avoids Edit path confusion).
// - Non-file-backed tool outputs (Bash, Grep, exec_command, MCP, etc.) spill to
//   ~/.cache/magpie-aws-quick/spill/<sha256-16>.txt (0700 dir / 0600 file),
//   content-addressed so retries and edit_message replays are idempotent.
// - Cleanup runs only at plugin startup and removes files older than 7 days.
// - Summaries/outlines are strictly byte-capped (<= 8 KiB, <= 200 chars/line)
//   so minified JS or single-line JSON can never blow the frame budget.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, renameSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { byteLen, escapedBytes, fitBytes, capText, canonRole, textOf } from './translate.mjs'

export const SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_SUMMARY_BYTES = 8 * 1024
const MIN_SPILLABLE_BYTES = 4 * 1024
const MAX_LINE_CHARS = 200
const HEAD_MAX_LINES = 60
const HEAD_MAX_BYTES = 3 * 1024
const TAIL_MAX_LINES = 40
const TAIL_MAX_BYTES = 2 * 1024
const OUTLINE_MAX_ITEMS = 40
const OUTLINE_MAX_BYTES = 2560

// Strip ANSI CSI (colors/cursor) and OSC (hyperlinks/titles) escape sequences.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
// Claude Code Read tool prefixes every line with right-aligned spaces + "123→".
// Strip only the padding spaces, keeping "→" intact so Edit matching never shifts.
const READ_PAD_RE = /^ +(\d+→)/gm
const READ_TOOL_RE = /^read$/i
const GREP_TOOL_RE = /^(?:grep|rg|search_files)$/i
const SHELL_TOOL_RE = /^(?:bash|exec_command|exec|shell|run_command)$/i
const BINARY_EXT_RE = /\.(?:pdf|png|jpe?g|gif|webp|bmp|ico|zip|tar|gz|woff2?|mp[34]|mov)$/i

// Structural anchor matchers for middle-section outline extraction.
const HEADING_RE = /^#{1,4}\s+\S/
const CODE_DEF_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|fn|func|struct|trait|impl|module)\s+[A-Za-z_]\w*/
const ERROR_LINE_RE = /\b(?:ERROR|FATAL|FAIL(?:ED)?|Exception|Traceback|panic:)\b/
const JSON_KEY_RE = /^  "([^"]{1,60})"\s*:/

export function defaultSpillDir() {
  return path.join(os.homedir(), '.cache', 'magpie-aws-quick', 'spill')
}

/** Delete spill files older than ttlMs (default 7 days). Run at plugin startup only. */
export function cleanupSpillDir(dir = defaultSpillDir(), { ttlMs = SPILL_TTL_MS, now = Date.now() } = {}) {
  let removed = 0
  try {
    if (!existsSync(dir)) return 0
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue
      const full = path.join(dir, name)
      try {
        const st = statSync(full)
        if (st.isFile() && now - st.mtimeMs > ttlMs) {
          unlinkSync(full)
          removed++
        }
      } catch { /* ignore per-file race */ }
    }
  } catch { /* best-effort startup maintenance */ }
  return removed
}

export function isReadTool(name) {
  return READ_TOOL_RE.test(String(name || '').trim())
}

/** Collapse runs of >= 4 identical consecutive non-empty lines (e.g. noisy logs). */
function foldRepeatedLines(text) {
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  if (lines.length < 4) return text
  const out = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]
    let j = i + 1
    if (cur.trim().length > 0) {
      while (j < lines.length && lines[j] === cur) j++
    }
    const run = j - i
    if (run >= 4) {
      out.push(cur, `... [repeated ${run - 1} more times]`)
    } else {
      for (let k = i; k < j; k++) out.push(lines[k])
    }
    i = j
  }
  return out.join('\n')
}

/** Lossless slimming for tool output: strip ANSI, fold spam runs, compact Read padding. */
export function slimToolOutput(body, toolName = '') {
  if (typeof body !== 'string' || !body) return body
  let s = body
  if (s.includes('\x1b')) s = s.replace(ANSI_RE, '')
  if (isReadTool(toolName) && s.includes('→')) s = s.replace(READ_PAD_RE, '$1')
  s = foldRepeatedLines(s)
  return s
}

/** Parse Working directory (Claude) or <cwd> (Codex) from systemText / convo. */
export function parseWorkingDir(systemText, fullConvo = []) {
  const fromSys = /(?:Primary working directory|Working directory):\s*([^\n]+)/i.exec(String(systemText || ''))
  if (fromSys) return fromSys[1].trim()
  for (const m of (fullConvo || []).slice(0, 6)) {
    const txt = textOf(m?.content)
    if (!txt) continue
    const cwdTag = /<cwd>\s*([^<\n]+?)\s*<\/cwd>/i.exec(txt)
    if (cwdTag) return cwdTag[1].trim()
    const wd = /(?:Primary working directory|Working directory):\s*([^\n]+)/i.exec(txt)
    if (wd) return wd[1].trim()
  }
  return ''
}

/**
 * Detect whether the caller exposes a local file-read or shell tool AND (when a
 * working directory is advertised) that directory exists on this machine.
 * Returns null for pure-chat clients or remote/isolated sandboxes.
 */
export function detectLocalReadAdapter(tools, systemText = '', { checkCwd = true, fullConvo = [] } = {}) {
  if (!Array.isArray(tools) || !tools.length) return null
  let readTool = ''
  let grepTool = ''
  let shellTool = ''
  for (const t of tools) {
    const n = String(t?.name || '')
    if (!n) continue
    if (!readTool && READ_TOOL_RE.test(n)) readTool = n
    else if (!grepTool && GREP_TOOL_RE.test(n)) grepTool = n
    else if (!shellTool && SHELL_TOOL_RE.test(n)) shellTool = n
  }
  if (!readTool && !shellTool) return null
  if (checkCwd) {
    const cwd = parseWorkingDir(systemText, fullConvo)
    if (cwd && !existsSync(cwd)) return null
  }
  return {
    readTool,
    grepTool,
    shellTool,
    formatReadHint(filePath, offsetHint) {
      const safePath = String(filePath).replace(/\\/g, '/')
      if (readTool) {
        const range = offsetHint ? ` with offset=${offsetHint} and limit` : ' with offset and limit'
        return `Use ${readTool}(file_path="${safePath}"${range})${grepTool ? ` or ${grepTool}` : ''}`
      }
      return `Use ${shellTool} (e.g. sed -n '${offsetHint || 1},${(offsetHint || 1) + 199}p' "${safePath}" or rg -n PATTERN "${safePath}")`
    },
  }
}

function clipLine(line) {
  if (line.length <= MAX_LINE_CHARS) return line
  return line.slice(0, MAX_LINE_CHARS - 1) + '…'
}

/**
 * Build a deterministic, strictly byte-bounded summary (head + middle structural
 * outline + tail) capped at `maxBytes` (default 8 KiB). Safe on minified JS and
 * single-line JSON because every line is clipped to MAX_LINE_CHARS and every
 * section enforces an explicit UTF-8 byte cap.
 */
export function buildBoundedOutline(text, { maxBytes = MAX_SUMMARY_BYTES } = {}) {
  const str = String(text ?? '')
  if (byteLen(str) <= maxBytes) return str
  const lines = str.split('\n')
  const totalLines = lines.length

  // Head: up to HEAD_MAX_LINES and HEAD_MAX_BYTES
  const headLines = []
  let headBytes = 0
  for (let i = 0; i < totalLines && headLines.length < HEAD_MAX_LINES; i++) {
    const clipped = clipLine(lines[i])
    const cost = byteLen(clipped) + 1
    if (headLines.length > 0 && headBytes + cost > HEAD_MAX_BYTES) break
    headLines.push(headBytes + cost > HEAD_MAX_BYTES ? fitBytes(clipped, HEAD_MAX_BYTES) : clipped)
    headBytes += byteLen(headLines.at(-1)) + 1
  }
  const headEndIdx = headLines.length // exclusive

  // Tail: up to TAIL_MAX_LINES and TAIL_MAX_BYTES (disjoint from head)
  const tailLines = []
  let tailBytes = 0
  let tailStartIdx = totalLines
  for (let i = totalLines - 1; i >= headEndIdx && tailLines.length < TAIL_MAX_LINES; i--) {
    const clipped = clipLine(lines[i])
    const cost = byteLen(clipped) + 1
    if (tailLines.length > 0 && tailBytes + cost > TAIL_MAX_BYTES) break
    const piece = tailBytes + cost > TAIL_MAX_BYTES ? fitBytes(clipped, TAIL_MAX_BYTES) : clipped
    tailLines.push(piece)
    tailBytes += byteLen(piece) + 1
    tailStartIdx = i
  }
  tailLines.reverse()

  // Middle structural outline: headings, code definitions, errors, top-level JSON keys
  const isJsonLike = str.trimStart().startsWith('{')
  const outlineItems = []
  let outlineBytes = 0
  for (let i = headEndIdx; i < tailStartIdx && outlineItems.length < OUTLINE_MAX_ITEMS; i++) {
    const raw = lines[i]
    if (!raw || !raw.trim()) continue
    const numMatch = /^\s*(\d+)→(.*)$/.exec(raw)
    const lineNo = numMatch ? numMatch[1] : String(i + 1)
    const content = numMatch ? numMatch[2] : raw
    const trimmed = content.trim()
    const match = HEADING_RE.test(trimmed)
      || CODE_DEF_RE.test(trimmed)
      || ERROR_LINE_RE.test(content)
      || (isJsonLike && JSON_KEY_RE.test(content))
    if (!match) continue
    const entry = `L${lineNo}: ${clipLine(trimmed)}`
    const cost = byteLen(entry) + 1
    if (outlineBytes + cost > OUTLINE_MAX_BYTES) break
    outlineItems.push(entry)
    outlineBytes += cost
  }

  const omittedCount = Math.max(0, tailStartIdx - headEndIdx)
  const sections = []
  sections.push(headLines.join('\n'))
  if (omittedCount > 0) {
    if (outlineItems.length) {
      sections.push(`…[${omittedCount} middle lines omitted — key anchors:]\n${outlineItems.join('\n')}`)
    } else {
      sections.push(`…[${omittedCount} middle lines omitted]…`)
    }
  }
  if (tailLines.length) sections.push(tailLines.join('\n'))
  return capText(sections.join('\n'), maxBytes, escapedBytes)
}

/** Content-addressed private spill file write (<sha256-16>.txt, 0700 dir, 0600 file). */
export function writeSpillFile(text, { dir = defaultSpillDir() } = {}) {
  const str = String(text ?? '')
  const hash = createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 16)
  const filePath = path.join(dir, `${hash}.txt`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  if (!existsSync(filePath)) {
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(tmp, str, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch {}
    renameSync(tmp, filePath)
    try { chmodSync(filePath, 0o600) } catch {}
  }
  const lines = str ? str.split('\n').length : 0
  return { path: filePath, hash, bytes: byteLen(str), lines }
}

/** Build tool_call_id -> { name, input } lookup across conversation history. */
export function indexToolCalls(messages) {
  const map = new Map()
  for (const m of messages || []) {
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id
        const name = tc?.function?.name ?? tc?.name ?? ''
        let input = tc?.function?.arguments ?? tc?.arguments ?? {}
        if (typeof input === 'string') {
          try { input = JSON.parse(input) } catch { input = {} }
        }
        if (id) map.set(id, { name, input: input && typeof input === 'object' ? input : {} })
      }
    }
    if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (p?.type === 'tool_use' && p.id) {
          map.set(p.id, { name: p.name ?? '', input: p.input && typeof p.input === 'object' ? p.input : {} })
        }
      }
    }
  }
  return map
}

function firstReadLineNo(body, callInput) {
  const m = /^\s*(\d+)→/.exec(body)
  if (m) return Number(m[1])
  const off = Number(callInput?.offset)
  return Number.isFinite(off) && off >= 1 ? Math.floor(off) : 1
}

function summarizeToolMessage({ body, toolName, callInput, adapter, spillDir, maxSummaryBytes }) {
  const totalBytes = byteLen(body)
  const totalLines = body ? body.split('\n').length : 0
  const cap = Math.max(2048, Math.min(MAX_SUMMARY_BYTES, maxSummaryBytes))
  const filePath = typeof callInput?.file_path === 'string' ? callInput.file_path.trim() : ''

  // Read results point back to the original file on disk — never copy to ~/.cache.
  if (isReadTool(toolName) && filePath && !BINARY_EXT_RE.test(filePath)) {
    const startLine = firstReadLineNo(body, callInput)
    const endLine = startLine + Math.max(0, totalLines - 1)
    const nextOffset = startLine + Math.min(HEAD_MAX_LINES, Math.max(1, totalLines - 1))
    const header = `[Large ${toolName} output (${totalBytes}B, lines ${startLine}-${endLine}) summarized to fit Quick's frame. Original file: ${filePath}. ${adapter.formatReadHint(filePath, nextOffset)} to inspect omitted sections.]`
    const outlineBudget = Math.max(1024, cap - byteLen(header) - 4)
    const outline = buildBoundedOutline(body, { maxBytes: outlineBudget })
    return { kind: 'read', content: `${header}\n${outline}` }
  }

  // Non-file-backed outputs (Bash, Grep, exec_command, MCP, etc.) spill to private cache.
  const spilled = writeSpillFile(body, { dir: spillDir })
  const header = `[Large ${toolName || 'tool'} output (${spilled.bytes}B, ${spilled.lines} lines) saved to ${spilled.path}. ${adapter.formatReadHint(spilled.path, 1)} for omitted sections (if the spill file is no longer present, re-run the command).]`
  const outlineBudget = Math.max(1024, cap - byteLen(header) - 4)
  const outline = buildBoundedOutline(body, { maxBytes: outlineBudget })
  return { kind: 'spill', path: spilled.path, content: `${header}\n${outline}` }
}

const isToolMessage = (m) => canonRole(m?.role) === 'tool' || m?.role === 'function'

/**
 * 1. Apply lossless slimming to every tool message in `slice`.
 * 2. If rendered turn size still exceeds `turnBudget` and the client has a
 *    local read/shell adapter, greedily replace tool outputs from LARGEST to
 *    SMALLEST with bounded summaries (Read → original file_path; others →
 *    content-hashed spill file) until the whole round fits `turnBudget`.
 */
export function prepareToolOutputs(slice, fullConvo, {
  turnBudget,
  tools,
  systemText = '',
  spillDir = defaultSpillDir(),
  enableLocalSpill = true,
  measureSlice,
  log,
} = {}) {
  if (!Array.isArray(slice) || !slice.length) {
    return { slice, slimmedBytes: 0, spilledCount: 0, readSummarizedCount: 0 }
  }
  const idToCall = indexToolCalls(fullConvo)
  let slimmedBytes = 0
  const working = slice.map((m) => {
    if (!isToolMessage(m)) return m
    const callInfo = m.tool_call_id ? idToCall.get(m.tool_call_id) : undefined
    const toolName = m.name || callInfo?.name || ''
    if (typeof m.content === 'string') {
      const next = slimToolOutput(m.content, toolName)
      if (next !== m.content) {
        slimmedBytes += Math.max(0, byteLen(m.content) - byteLen(next))
        return { ...m, content: next }
      }
      return m
    }
    if (Array.isArray(m.content)) {
      let changed = false
      const parts = m.content.map((p) => {
        if (typeof p === 'string') {
          const next = slimToolOutput(p, toolName)
          if (next !== p) { changed = true; slimmedBytes += Math.max(0, byteLen(p) - byteLen(next)) }
          return next
        }
        if (p && (p.type === 'text' || p.type === 'output_text') && typeof p.text === 'string') {
          const next = slimToolOutput(p.text, toolName)
          if (next !== p.text) { changed = true; slimmedBytes += Math.max(0, byteLen(p.text) - byteLen(next)); return { ...p, text: next } }
        }
        return p
      })
      return changed ? { ...m, content: parts } : m
    }
    return m
  })

  if (!enableLocalSpill || !Number.isFinite(turnBudget) || typeof measureSlice !== 'function') {
    return { slice: working, slimmedBytes, spilledCount: 0, readSummarizedCount: 0 }
  }
  if (measureSlice(working) <= turnBudget) {
    return { slice: working, slimmedBytes, spilledCount: 0, readSummarizedCount: 0 }
  }

  const adapter = detectLocalReadAdapter(tools, systemText, { fullConvo })
  if (!adapter) {
    return { slice: working, slimmedBytes, spilledCount: 0, readSummarizedCount: 0 }
  }

  // Rank tool messages from largest to smallest; replace only until the round fits.
  const candidates = []
  for (let i = 0; i < working.length; i++) {
    const m = working[i]
    if (!isToolMessage(m)) continue
    // Preserve non-text parts (e.g. inline images/documents in tool_result) by skipping array messages that carry media.
    if (Array.isArray(m.content) && m.content.some((p) => p && typeof p === 'object' && p.type !== 'text' && p.type !== 'output_text')) continue
    const body = textOf(m.content)
    const size = escapedBytes(body)
    if (size < MIN_SPILLABLE_BYTES) continue
    const callInfo = m.tool_call_id ? idToCall.get(m.tool_call_id) : undefined
    candidates.push({ index: i, body, size, toolName: m.name || callInfo?.name || 'tool', callInput: callInfo?.input })
  }
  candidates.sort((a, b) => b.size - a.size)

  let spilledCount = 0
  let readSummarizedCount = 0
  const perCandidateCap = Math.min(MAX_SUMMARY_BYTES, Math.max(2048, Math.floor((turnBudget - 4096) / Math.max(2, candidates.length))))
  for (const c of candidates) {
    const curSize = measureSlice(working)
    if (curSize <= turnBudget) break
    const excess = curSize - turnBudget
    // If replacing this single output with a <=8 KiB summary fits the turn, keep
    // it generous; if tightening it (down to 2 KiB) avoids compacting the next
    // sibling output, tighten just enough; otherwise share budget cleanly.
    let maxSummaryBytes
    if (c.size - MAX_SUMMARY_BYTES >= excess + 256) maxSummaryBytes = MAX_SUMMARY_BYTES
    else if (c.size - 2048 >= excess + 256) maxSummaryBytes = Math.min(MAX_SUMMARY_BYTES, Math.max(2048, c.size - excess - 256))
    else maxSummaryBytes = perCandidateCap
    if (maxSummaryBytes >= c.size - 512) continue
    try {
      const res = summarizeToolMessage({
        body: c.body,
        toolName: c.toolName,
        callInput: c.callInput,
        adapter,
        spillDir,
        maxSummaryBytes,
      })
      working[c.index] = { ...working[c.index], content: res.content }
      if (res.kind === 'read') readSummarizedCount++
      else spilledCount++
    } catch (e) {
      log?.(`[aws-quick] local spill skipped for ${c.toolName}: ${String(e?.message ?? e).slice(0, 160)}`)
    }
  }

  if (spilledCount || readSummarizedCount) {
    log?.(`[aws-quick] compacted oversized tool round: readSummarized=${readSummarizedCount}, spilled=${spilledCount}`)
  }
  return { slice: working, slimmedBytes, spilledCount, readSummarizedCount }
}
