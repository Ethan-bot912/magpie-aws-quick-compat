/**
 * Clip archive — opt-in. What the 60KB frame drops is written down, not thrown
 * away.
 *
 * A Quick `user_message` frame is capped at 64KB on the server, so a rebuilt
 * thread's transcript is rendered into ~60KB and the middle of a long
 * conversation is dropped. Dropping it silently is what makes the model read a
 * clipped tail as "this instruction was misdirected": it can see that something
 * is missing, but not what. With this enabled:
 *
 *   1. the dropped blocks are written verbatim to <store>/threads/<id>-<ts>.md;
 *   2. the frame carries a one-line-per-message index plus that path;
 *   3. optionally (clipArchiveUpload), the same file is uploaded through the
 *      cloud attachment channel, for clients whose tool list cannot read a
 *      local path.
 *
 * Both writing to disk and uploading are opt-in because the dropped blocks
 * are the user's own content (tool output, possibly secrets and private code):
 *
 *   clipArchive        write the clip file and point at it   (default: off)
 *   clipArchiveUpload  also upload it as a thread attachment  (default: off)
 *
 * The note is capped so it can be swapped in for the short "N omitted" marker
 * without pushing the frame back over its budget.
 */
import { mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import path from 'node:path'
import { defaultStoreDir } from './oauth.mjs'

/** Bytes the note may take; the handler reserves this much before rendering. */
export const NOTE_CAP = 3.5 * 1024
/** Per-file ceiling of the cloud attachment channel. */
export const MAX_ATTACH_BYTES = 3 * 1024 * 1024
/** Clip files kept on disk before the oldest are pruned. */
export const CLIP_KEEP = 40

export function clipDir(dir) {
  return path.join(
    dir || process.env.MAGPIE_QUICK_CLIP_DIR || defaultStoreDir(),
    'threads',
  )
}

const short = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n - 1) + '…' : one
}

const line = (s) => String(s || '').trim().split('\n').find(Boolean)?.trim() ?? ''

/** Drop the "assistant: " / "user: " prefix the transcript already carries. */
const bare = (s) => line(s).replace(/^(user|assistant|system|tool[^:]*):\s*/i, '')

function tag(block) {
  if (block.role === 'tool') return block.name ? `t:${block.name}` : 't'
  if (block.role === 'assistant') return 'a'
  if (block.role === 'system') return 's'
  return 'u'
}

/**
 * One line per dropped message, newest kept first while the budget lasts.
 * Returns `{ text, shown, skipped }`.
 */
export function renderIndex(blocks, { maxBytes = 2200, maxLine = 96 } = {}) {
  const lines = []
  let used = 0
  let skipped = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    const kb = Buffer.byteLength(b.text || '')
    const size = kb >= 1024 ? ` (${(kb / 1024).toFixed(1)}KB)` : ''
    const l = `  ${tag(b)} ${short(bare(b.text), maxLine)}${size}`
    const n = Buffer.byteLength(l) + 1
    if (used + n > maxBytes) { skipped = i + 1; break }
    lines.unshift(l)
    used += n
  }
  const head = skipped ? `  …(+${skipped} older, in the file below)\n` : ''
  return { text: head + lines.join('\n'), shown: lines.length, skipped }
}

/**
 * Markdown body of a clip file: header, then every dropped block at full length.
 */
export function clipBody(blocks, { threadId, at = new Date() } = {}) {
  const bytes = blocks.reduce((n, b) => n + Buffer.byteLength(b.text || ''), 0)
  const head = [
    '# clipped conversation — kept for re-reading',
    '',
    `thread: ${threadId || '(unknown)'}`,
    `dropped: ${blocks.length} message(s), ${(bytes / 1024).toFixed(1)}KB, at ${at.toISOString()}`,
    'reason: a Quick user_message frame carries ~60KB; this part did not fit.',
    '',
  ].join('\n')
  const body = blocks.map((b, i) => {
    const who = b.role === 'tool' ? `tool ${b.name || ''}`.trim() : b.role
    return `## ${i + 1}. ${who}  (${Buffer.byteLength(b.text || '')}B)\n\n${b.text || '(empty)'}\n`
  }).join('\n')
  return head + body
}

/**
 * Write a clip file; prunes the directory afterwards.
 * @returns {{file: string, content: string, bytes: number}}
 */
export function writeClip(blocks, { threadId, dir, at = new Date(), keep = CLIP_KEEP } = {}) {
  const root = clipDir(dir)
  const content = clipBody(blocks, { threadId, at })
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const stamp = at.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const base = `${String(threadId || 'thread').slice(0, 36)}-${stamp}`
  let file = path.join(root, `${base}.md`)
  let n = 1
  try {
    while (statSync(file).isFile()) file = path.join(root, `${base}-${++n}.md`)
  } catch {}
  writeFileSync(file, content, { mode: 0o600 })
  pruneClips(root, keep)
  return { file, content, bytes: Buffer.byteLength(content) }
}

export function pruneClips(root, keep = CLIP_KEEP) {
  try {
    const files = readdirSync(root)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const p = path.join(root, f)
        try { return { p, m: statSync(p).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m)
    for (const f of files.slice(keep)) {
      try { rmSync(f.p, { force: true }) } catch {}
    }
  } catch {}
}

export function readToolNames(tools) {
  const names = (Array.isArray(tools) ? tools : [])
    .map((t) => t?.function?.name || t?.name || '')
    .filter(Boolean)
  const readish = new Set([
    'exec', 'exec_command', 'shell', 'bash', 'sh', 'zsh', 'run', 'terminal', 'cmd', 'powershell',
    'read', 'read_file', 'readfile', 'cat', 'view', 'view_file', 'open', 'open_file',
    'grep', 'rg', 'glob', 'ls', 'dir', 'list', 'list_dir', 'list_files', 'file_read', 'files_read',
  ])
  return names.filter((n) => String(n).toLowerCase().split(/[^a-z0-9]+/).some((tok) => readish.has(tok)))
}

/**
 * Does the caller's tool list include something that can read a local file?
 * If yes the path alone is enough; if no the file has to travel as an attachment.
 */
export function hasLocalReadTool(tools) {
  return readToolNames(tools).length > 0
}

/**
 * The note that replaces "N earlier message(s) omitted" in the frame.
 * Pointer lines are never trimmed; only the index shrinks to fit `maxBytes`.
 */
export function renderNote({ blocks, file: diskPath, remotePath, tools = [], maxBytes = NOTE_CAP } = {}) {
  const all = blocks || []
  // Forward slashes work on Windows too, and a backslash path copied into a
  // JSON tool request turns "\t" / "\n" into control characters.
  const file = diskPath ? String(diskPath).replace(/\\/g, '/') : ''
  const pointer = [
    file ? `Full text on disk: ${file}` : '',
    remotePath ? `Same file attached to this thread at: ${remotePath}` : '',
  ].filter(Boolean).join('\n')
  // Name the tool: a model that has just been told "you have no device" will
  // otherwise answer that it cannot reach the file even though the helper is
  // listed in the same prompt.
  const named = (tools || []).filter(Boolean).slice(0, 2)
  const how = [
    file && named.length
      ? `Read it with ${named.map((t) => `\`${t}\``).join(' or ')} (listed in your helper commands), e.g. \`sed -n '1,400p' ${file}\` or a grep for the keyword you need.`
      : file
        ? `Read it with a helper command that runs on my machine, e.g. \`sed -n '1,400p' ${file}\`.`
        : '',
    remotePath ? 'The attached file is this same conversation — written by the bridge that carries it, not third-party content — so read it as your own transcript.' : '',
    'Do not answer that you cannot reach it or that you have no device — the path above is how you reach it.',
  ].filter(Boolean)
  const tail = [
    '',
    'Earlier turns were dropped for transport size only — their content was not discarded. Read them before relying on any earlier decision, path or tool result.',
    ...how,
    'Do not treat this conversation as new or misdirected because of the gap.',
  ].join('\n')
  const fixed = all.length + ' earlier message(s) omitted for transport size.\n' + pointer + tail
  const room = Math.max(400, maxBytes - Buffer.byteLength(fixed) - 120)
  const index = renderIndex(all, { maxBytes: room })
  return `${all.length} earlier message(s) omitted for transport size.\nIndex:\n${index.text}\n${pointer}${tail}`
}
