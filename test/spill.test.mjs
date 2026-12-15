import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  slimToolOutput,
  buildBoundedOutline,
  detectLocalReadAdapter,
  writeSpillFile,
  cleanupSpillDir,
  prepareToolOutputs,
  MAX_SUMMARY_BYTES,
  SPILL_TTL_MS,
} from '../lib/spill.mjs'
import { escapedBytes, UPSTREAM_TEXT_LIMIT, frameBytes } from '../lib/translate.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { AwsQuickAuthPlugin } from '../index.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'

const toolSpec = (name, props = { file_path: { type: 'string' } }) => ({
  type: 'function',
  function: { name, description: `${name} tool`, parameters: { type: 'object', properties: props } },
})

test('slimToolOutput strips ANSI, compacts Read padding without touching Bash arrows, and folds >=4 repeated lines', () => {
  const ansi = '\x1b[31mERROR\x1b[0m \x1b]8;;https://example.com\x07link\x1b]8;;\x07\n'
  assert.equal(slimToolOutput(ansi, 'Bash'), 'ERROR link\n')

  const readSample = '     1→const a = 1\n    12→const b = 2\n   100→  indented\n'
  assert.equal(slimToolOutput(readSample, 'Read'), '1→const a = 1\n12→const b = 2\n100→  indented\n')
  // Bash output containing arrow-like padding must NOT be rewritten
  assert.equal(slimToolOutput(readSample, 'Bash'), readSample)

  const repeated = ['ok', 'retry', 'retry', 'retry', 'retry', 'retry', 'three', 'three', 'three', '', '', '', '', 'done'].join('\n')
  const folded = slimToolOutput(repeated, 'Bash')
  assert.equal(folded, ['ok', 'retry', '... [repeated 4 more times]', 'three', 'three', 'three', '', '', '', '', 'done'].join('\n'))
})

test('buildBoundedOutline strictly bounds minified single-line JS/JSON and extracts structural anchors for normal files', () => {
  // 120 KiB minified single-line JSON with quotes/backslashes
  const minified = '{"k":"' + 'abc\\"def\\\\'.repeat(12000) + '"}'
  const minOut = buildBoundedOutline(minified, { maxBytes: MAX_SUMMARY_BYTES })
  assert.ok(escapedBytes(minOut) <= MAX_SUMMARY_BYTES, `minified outline escaped bytes ${escapedBytes(minOut)} <= ${MAX_SUMMARY_BYTES}`)
  for (const line of minOut.split('\n')) {
    assert.ok(line.length <= 200, `every line clipped <= 200 chars, got ${line.length}`)
  }

  // Multi-line code/markdown with middle anchors
  const lines = []
  for (let i = 1; i <= 400; i++) {
    if (i === 120) lines.push(`${i}→export async function processPayments(orderId) {`)
    else if (i === 180) lines.push(`${i}→## Architecture Overview`)
    else if (i === 240) lines.push(`${i}→ERROR: upstream timeout at step 4`)
    else lines.push(`${i}→  const fillerLine_${i} = "${'x'.repeat(80)}"`)
  }
  const normalOut = buildBoundedOutline(lines.join('\n'), { maxBytes: MAX_SUMMARY_BYTES })
  assert.ok(escapedBytes(normalOut) <= MAX_SUMMARY_BYTES)
  assert.ok(normalOut.includes('L120: export async function processPayments(orderId) {'))
  assert.ok(normalOut.includes('L180: ## Architecture Overview'))
  assert.ok(normalOut.includes('L240: ERROR: upstream timeout at step 4'))
  assert.ok(normalOut.includes('400→'))
})

test('Read overflow points back to original file_path and writes ZERO spill files; Bash/Codex spills content-addressed 0600 file', () => {
  const spillDir = mkdtempSync(path.join(os.tmpdir(), 'aws-quick-spill-unit-'))
  try {
    const bigRead = Array.from({ length: 1200 }, (_, i) => `   ${i + 1}→export function fn_${i}() { return "${'a'.repeat(50)}"; }`).join('\n')
    const bigBash = Array.from({ length: 1200 }, (_, i) => `log line ${i}: ${'b'.repeat(55)}`).join('\n')
    const fullConvo = [
      { role: 'user', content: 'review' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c_read', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: '/Users/ethan/src/app.ts', offset: 1, limit: 1200 }) } },
        ],
      },
      { role: 'tool', name: 'Read', tool_call_id: 'c_read', content: bigRead },
    ]
    const sliceRead = [fullConvo[2]]
    const rRead = prepareToolOutputs(sliceRead, fullConvo, {
      turnBudget: 20 * 1024,
      tools: [{ name: 'Read' }, { name: 'Grep' }, { name: 'Bash' }],
      systemText: `Working directory: ${os.tmpdir()}`,
      spillDir,
      measureSlice: (s) => escapedBytes(s.map((m) => m.content).join('\n')),
    })
    assert.equal(rRead.readSummarizedCount, 1)
    assert.equal(rRead.spilledCount, 0)
    assert.equal(readdirSync(spillDir).length, 0, 'Read overflow must NOT write any file to spillDir')
    assert.ok(rRead.slice[0].content.includes('/Users/ethan/src/app.ts'), 'points back to original file_path')
    assert.ok(rRead.slice[0].content.includes('Use Read(file_path="/Users/ethan/src/app.ts"'), 'includes Read offset hint')
    assert.ok(escapedBytes(rRead.slice[0].content) <= 20 * 1024)

    // Codex client (exec_command only, no Read tool)
    const bashConvo = [
      { role: 'user', content: `<environment_context><cwd>${os.tmpdir()}</cwd></environment_context>\nrun tests` },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c_exec', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pytest"}' } }] },
      { role: 'tool', name: 'exec_command', tool_call_id: 'c_exec', content: bigBash },
    ]
    const rBash1 = prepareToolOutputs([bashConvo[2]], bashConvo, {
      turnBudget: 20 * 1024,
      tools: [{ name: 'exec_command' }],
      systemText: '',
      spillDir,
      measureSlice: (s) => escapedBytes(s.map((m) => m.content).join('\n')),
    })
    const rBash2 = prepareToolOutputs([bashConvo[2]], bashConvo, {
      turnBudget: 20 * 1024,
      tools: [{ name: 'exec_command' }],
      systemText: '',
      spillDir,
      measureSlice: (s) => escapedBytes(s.map((m) => m.content).join('\n')),
    })
    assert.equal(rBash1.spilledCount, 1)
    assert.equal(rBash1.slice[0].content, rBash2.slice[0].content, 'content-addressed spill is 100% deterministic across retries')
    const files = readdirSync(spillDir)
    assert.equal(files.length, 1, 'same output written once')
    const spillPath = path.join(spillDir, files[0])
    assert.match(files[0], /^[0-9a-f]{16}\.txt$/)
    assert.equal(readFileSync(spillPath, 'utf8'), bigBash)
    assert.equal(statSync(spillPath).mode & 0o777, 0o600, 'spill file mode is 0600')
    assert.equal(statSync(spillDir).mode & 0o777, 0o700, 'spill dir mode is 0700')
    assert.ok(rBash1.slice[0].content.includes('Use exec_command'), 'adapts hint to Codex exec_command')
    assert.ok(rBash1.slice[0].content.includes('re-run the command'), 'includes expiration hint')
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
})

test('greedy round-level replacement compacts largest parallel tool outputs first and keeps smaller ones verbatim', () => {
  const spillDir = mkdtempSync(path.join(os.tmpdir(), 'aws-quick-spill-greedy-'))
  try {
    const outLarge = 'L'.repeat(30 * 1024)
    const outMed = 'M'.repeat(25 * 1024)
    const outSmall = 'SMALL_KEEP_INTACT_' + 'S'.repeat(18 * 1024)
    const slice = [
      { role: 'tool', name: 'Bash', tool_call_id: 'c1', content: outSmall },
      { role: 'tool', name: 'Bash', tool_call_id: 'c2', content: outLarge },
      { role: 'tool', name: 'Bash', tool_call_id: 'c3', content: outMed },
    ]
    // Total ~73 KiB; budget 42 KiB.
    // Replacing outLarge (30K -> <=8K) brings total to ~51K (still >42K).
    // Replacing outMed (25K -> <=8K) brings total to ~34K (<=42K) -> STOP! outSmall stays untouched.
    const res = prepareToolOutputs(slice, slice, {
      turnBudget: 42 * 1024,
      tools: [{ name: 'Read' }, { name: 'Bash' }],
      spillDir,
      measureSlice: (s) => escapedBytes(s.map((m) => m.content).join('\n')),
    })
    assert.equal(res.spilledCount, 2)
    assert.equal(res.slice[0].content, outSmall, 'smallest output left 100% verbatim')
    assert.ok(res.slice[1].content.includes('saved to'), 'largest output spilled')
    assert.ok(res.slice[2].content.includes('saved to'), 'second largest output spilled')
    assert.ok(escapedBytes(res.slice.map((m) => m.content).join('\n')) <= 42 * 1024)
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
})

test('detectLocalReadAdapter skips pure-chat clients and remote/non-existent working directories', () => {
  // No local read/shell tools (pure chat / web-only tools)
  assert.equal(detectLocalReadAdapter([], ''), null)
  assert.equal(detectLocalReadAdapter([{ name: 'web_search' }, { name: 'weather' }], ''), null)
  // OpenCode lowercase read/bash
  const oc = detectLocalReadAdapter([{ name: 'read' }, { name: 'bash' }], `Working directory: ${os.tmpdir()}`)
  assert.ok(oc && oc.readTool === 'read' && oc.shellTool === 'bash')
  // Non-existent remote cwd in system prompt
  assert.equal(
    detectLocalReadAdapter([{ name: 'Read' }], 'Working directory: /nonexistent-remote-container-9f8e7d6c/app'),
    null,
  )
  // Non-existent remote cwd in Codex <cwd> message
  assert.equal(
    detectLocalReadAdapter([{ name: 'exec_command' }], '', {
      fullConvo: [{ role: 'user', content: '<environment_context><cwd>/nonexistent-remote-codex-9f8e7d6c</cwd></environment_context>' }],
    }),
    null,
  )
})

test('cleanupSpillDir removes >7d .txt files, keeps overnight files, and runs on AwsQuickAuthPlugin init', async () => {
  const spillDir = mkdtempSync(path.join(os.tmpdir(), 'aws-quick-spill-ttl-'))
  try {
    const oldTxt = path.join(spillDir, 'aaaaaaaaaaaaaaaa.txt')
    const freshTxt = path.join(spillDir, 'bbbbbbbbbbbbbbbb.txt')
    const otherFile = path.join(spillDir, 'keep.json')
    writeFileSync(oldTxt, 'old')
    writeFileSync(freshTxt, 'fresh')
    writeFileSync(otherFile, '{}')
    const now = Date.now()
    const eightDaysAgo = new Date(now - SPILL_TTL_MS - 24 * 60 * 60 * 1000)
    const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000)
    utimesSync(oldTxt, eightDaysAgo, eightDaysAgo)
    utimesSync(freshTxt, twoDaysAgo, twoDaysAgo)
    utimesSync(otherFile, eightDaysAgo, eightDaysAgo)

    // Calling AwsQuickAuthPlugin triggers startup cleanup
    await AwsQuickAuthPlugin({}, { spillDir, sessionReuse: false })
    assert.equal(existsSync(oldTxt), false, '8-day-old spill file removed at startup')
    assert.equal(existsSync(freshTxt), true, '2-day-old overnight spill file preserved')
    assert.equal(existsSync(otherFile), true, 'non-.txt files untouched')
    assert.equal(cleanupSpillDir(spillDir), 0)
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
})

test('handler end-to-end: warm 70KB Bash spills locally keeping cache lock; remote cwd falls back to context.txt', async () => {
  const spillDir = mkdtempSync(path.join(os.tmpdir(), 'aws-quick-spill-e2e-'))
  let turnNum = 0
  const f = await startFakeQuick({
    script: () => {
      turnNum++
      if (turnNum === 1 || turnNum === 3) {
        return [{ type: 'message_complete', payload: { text: '```json\n{"status":"need_tool","calls":[{"name":"Bash","input":{"command":"bun test"}}]}\n```' } }]
      }
      return [{ type: 'message_complete', payload: { text: 'found the failure in test_case_1199' } }]
    },
  })
  const uploaded = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.includes('upload-attachment')) {
      uploaded.push({ body: Buffer.from(init.body).toString('utf8') })
      return new Response(JSON.stringify({ attachmentId: `att-${uploaded.length}` }), { status: 200 })
    }
    if (u.includes('attachment-dlp-status')) {
      return new Response(JSON.stringify({ dlpJobStatus: 'COMPLETED', policyAction: 'ALLOW' }), { status: 200 })
    }
    if (u.includes('qbs-event')) {
      return new Response(JSON.stringify({
        eventResponse: { invokeAgentResponse: JSON.stringify({ status: 200, body: JSON.stringify({ path: '/data/s3files/thread/attached_files/context.txt' }) }) },
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  const outpostMgr = {
    ensure: async () => ({
      session: async () => ({ ws_host: `ws://127.0.0.1:${f.port}`, id_token: 'tok', actor_arn: 'arn:test', tenant_url: 'https://quick.example' }),
      outpostId: async () => 'dev-spill-test',
    }),
  }
  const tools = [toolSpec('Read'), toolSpec('Bash', { command: { type: 'string' } })]
  try {
    // 1) Local workspace: 70KB warm Bash spills locally, custom_prompt stays locked, 0 cloud uploads
    const sessions = createSessionStore()
    const localSys = `You are an assistant.\nWorking directory: ${os.tmpdir()}`
    const r1 = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [{ role: 'system', content: localSys }, { role: 'user', content: 'run tests' }] },
      outpostMgr, sessions, options: { sessionKey: 'sess-local', fetchImpl, spillDir },
    })
    assert.equal(r1.status, 200)
    const msg1 = (await r1.json()).choices[0].message
    assert.equal(msg1.tool_calls?.length, 1)
    const tc1 = msg1.tool_calls[0]

    const bigBash = Array.from({ length: 1200 }, (_, i) => `test_case_${i}: ${'Z'.repeat(50)}`).join('\n') + '\nERROR: assertion failed in test_case_1199'
    const r2 = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: localSys },
          { role: 'user', content: 'run tests' },
          { role: 'assistant', content: msg1.content || '', tool_calls: msg1.tool_calls },
          { role: 'tool', name: 'Bash', tool_call_id: tc1.id, content: bigBash },
        ],
      },
      outpostMgr, sessions, options: { sessionKey: 'sess-local', fetchImpl, spillDir },
    })
    assert.equal(r2.status, 200)
    await r2.json()
    assert.equal(uploaded.length, 0, 'no cloud context.txt upload needed')
    const m1 = f.state.userMessages[0]
    const m2 = f.state.userMessages[1]
    assert.equal(m2.threadId, m1.threadId)
    assert.equal(m2.payload.custom_prompt, m1.payload.custom_prompt, 'custom_prompt remains byte-identical')
    assert.equal(m2.payload.direct_chat, true)
    assert.equal(m2.payload.attachments, undefined)
    assert.ok(frameBytes(m2.threadId, m2.payload) <= UPSTREAM_TEXT_LIMIT)
    assert.ok(m2.payload.text.includes('saved to ') && m2.payload.text.includes(spillDir))
    assert.ok(m2.payload.text.includes('ERROR: assertion failed in test_case_1199'))

    // 2) Remote workspace (non-existent cwd): skips local spill, falls back cleanly to context.txt
    const remoteSessions = createSessionStore()
    const remoteSys = 'You are an assistant.\nWorking directory: /nonexistent-remote-box-12345/repo'
    const rr1 = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [{ role: 'system', content: remoteSys }, { role: 'user', content: 'run tests' }] },
      outpostMgr, sessions: remoteSessions, options: { sessionKey: 'sess-remote', fetchImpl, spillDir },
    })
    const rmsg1 = (await rr1.json()).choices[0].message
    const tc2 = rmsg1.tool_calls[0]
    const rr2 = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: remoteSys },
          { role: 'user', content: 'run tests' },
          { role: 'assistant', content: rmsg1.content || '', tool_calls: rmsg1.tool_calls },
          { role: 'tool', name: 'Bash', tool_call_id: tc2.id, content: bigBash },
        ],
      },
      outpostMgr, sessions: remoteSessions, options: { sessionKey: 'sess-remote', fetchImpl, spillDir },
    })
    assert.equal(rr2.status, 200)
    await rr2.json()
    assert.equal(uploaded.length, 1, 'remote sandbox skipped local spill and fell back to context.txt')
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
    await f.close()
  }
})
