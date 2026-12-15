import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createToolCallParser } from '../lib/tools.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { frameBytes, pickImages, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'

const done = (text) => [{ type: 'message_complete', payload: { text } }]

function manager(fake) {
  const outpost = {
    outpostId: async () => 'local-fixture',
    session: async () => ({ ws_host: fake.wsHost, id_token: 'fixture' }),
  }
  return { ensure: async () => outpost }
}

test('createToolCallParser ignores <tool_call> inside inline backticks and fenced blocks', () => {
  const p = createToolCallParser()
  const r1 = p.push('This prose quotes `<tool_call>{"name":"Bash"}</tool_call>` and raw `<tool_call>` safely.\n')
  const r2 = p.push('```xml\n<tool_call>{"name":"Read","arguments":{"file_path":"/etc/hosts"}}</tool_call>\n```\n')
  const r3 = p.push('<tool_call>{"name":"Bash","arguments":{"command":"ls -la"}}</tool_call>')
  const end = p.end()
  const fullText = r1.text + r2.text + r3.text + end.text
  const calls = [...r1.calls, ...r2.calls, ...r3.calls, ...end.calls]
  assert.equal(end.dropped, undefined)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: 'Bash', arguments: { command: 'ls -la' } })
  assert.ok(fullText.includes('`<tool_call>`'))
  assert.ok(fullText.includes('```xml\n<tool_call>'))
})

test('createToolCallParser recovers after unclosed inline backtick across paragraph break', () => {
  const p = createToolCallParser()
  const chunks = [
    'Unmatched `backtick in prose',
    '\n\n<tool_call>{"name":"Read","arguments":{"path":"a.txt"}}</tool_call>',
  ]
  const calls = []
  for (const c of chunks) calls.push(...p.push(c).calls)
  const tail = p.end()
  calls.push(...tail.calls)
  assert.equal(tail.dropped, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'Read')
})

test('Claude Desktop <system-reminder> blocks move to custom_prompt and strip persona/override triggers', async () => {
  const f = await startFakeQuick({ script: () => done('查到了，13996299 字节') })
  try {
    const outpostMgr = manager(f)
    const sessions = createSessionStore()
    const systemBlocks = [
      { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK." },
      { type: 'text', text: '# Doing tasks\n' + 'G'.repeat(30 * 1024) },
      {
        type: 'text',
        text: '# Environment\nYou have been invoked in the following environment:\n - Primary working directory: /Users/ethan\n - Platform: darwin\n\nYou are powered by the model named Opus 5.5. The exact model ID is magpie-123.',
      },
    ]
    const userParts = [
      {
        type: 'text',
        text: '<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\nContents of /Users/ethan/.claude/CLAUDE.md:\n# Ethan 的全局协作规则\n- 用简体中文，先给结论和证据。\n</system-reminder>',
      },
      {
        type: 'text',
        text: '<system-reminder>\nAttribution for git commits and pull requests you create from here on:\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n</system-reminder>',
      },
      { type: 'text', text: '~/Downloads/晓橙序构件版快照-20261128.zip，能看到么' },
    ]
    const body = {
      model: 'smart',
      messages: [
        { role: 'system', content: systemBlocks },
        { role: 'user', content: userParts },
      ],
      tools: [{ type: 'function', function: { name: 'Bash', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }],
    }
    const r1 = await handleChatCompletions({ body, outpostMgr, sessions, options: { sessionKey: 'sess-desktop-1' } })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.ok(!j1.choices[0].message.content.includes('已截断'), 'trimming only generic harness prose must not emit noisy truncation banner')

    const m1 = f.state.userMessages[0]
    assert.ok(!m1.payload.text.includes('<system-reminder>'), 'user_message.text must contain zero <system-reminder> tags')
    assert.ok(!m1.payload.text.includes('OVERRIDE any default behavior'))
    assert.ok(!m1.payload.text.includes('Co-Authored-By: Claude Opus'))
    assert.ok(m1.payload.text.endsWith('~/Downloads/晓橙序构件版快照-20261128.zip，能看到么'))

    assert.ok(m1.payload.custom_prompt.includes('# Ethan 的全局协作规则'), 'CLAUDE.md preserved in custom_prompt')
    assert.ok(m1.payload.custom_prompt.includes('Platform: darwin'), '# Environment prioritized ahead of 30KB generic prose')
    assert.ok(!m1.payload.custom_prompt.includes("You are Claude Code, Anthropic's official CLI"))
    assert.ok(!m1.payload.custom_prompt.includes('You are powered by the model named'))
    assert.ok(!m1.payload.custom_prompt.includes('OVERRIDE any default behavior'))
    assert.ok(!m1.payload.custom_prompt.includes('Co-Authored-By: Claude Opus'))
    assert.ok(m1.payload.custom_prompt.includes('need_tool'), 'honest JSON tool protocol is authorized in custom_prompt')
    assert.ok(!m1.payload.custom_prompt.includes('<tool_call>'), 'legacy tag framing stays out of the default prompt')
    assert.ok(m1.payload.custom_prompt.includes('fixed Windows surface tag'))

    // Simulate Claude Desktop's automatic post-turn [SUGGESTION MODE] request with same sessionKey:
    const suggestionBody = {
      ...body,
      messages: [
        ...body.messages,
        { role: 'assistant', content: '查到了，13996299 字节' },
        { role: 'user', content: '[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]\nPredict next input.' },
      ],
    }
    const rSug = await handleChatCompletions({ body: suggestionBody, outpostMgr, sessions, options: { sessionKey: 'sess-desktop-1' }, effortHeader: 'high' })
    assert.equal(rSug.status, 200)
    await rSug.json()

    const mSug = f.state.userMessages[1]
    assert.notEqual(mSug.threadId, m1.threadId, '[SUGGESTION MODE] must NOT reuse or pollute the main Quick threadId')
    assert.equal(mSug.payload.agent_mode, 'fast', '[SUGGESTION MODE] downgrades to fast mode')
    assert.equal(mSug.payload.thinking_effort, 'off', '[SUGGESTION MODE] turns off extended thinking')
    assert.ok(!mSug.payload.text.includes('[Client tool calling]'), '[SUGGESTION MODE] strips client tools')

    // Now user sends real Turn 2 on the same session: must still reuse m1.threadId cleanly!
    const turn2Body = {
      ...body,
      messages: [
        ...body.messages,
        { role: 'assistant', content: '查到了，13996299 字节' },
        { role: 'user', content: '列出里面的文件清单' },
      ],
    }
    const r2 = await handleChatCompletions({ body: turn2Body, outpostMgr, sessions, options: { sessionKey: 'sess-desktop-1' } })
    assert.equal(r2.status, 200)
    await r2.json()

    const m2 = f.state.userMessages[2]
    assert.equal(m2.threadId, m1.threadId, 'real Turn 2 reuses original clean threadId')
    assert.ok(!m2.payload.text.includes('SUGGESTION MODE'))
    assert.ok(m2.payload.custom_prompt.includes('# Ethan 的全局协作规则'), 'CLAUDE.md still present on reused Turn 2')
  } finally {
    await f.close()
  }
})

function mockUploadFetch(uploaded = []) {
  return async (url, init = {}) => {
    const u = String(url)
    if (u.includes('upload-attachment')) {
      uploaded.push({ url: u, body: Buffer.from(init.body).toString('utf8') })
      return new Response(JSON.stringify({ attachmentId: 'att-txt-1' }), { status: 200 })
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
}

test('3-tier overflow routing: 40KB fits inline, 70KB warm tool_result offloads to .txt, 100KB cold tool turn primes on fast', async () => {
  const f = await startFakeQuick()
  const spillDir = mkdtempSync(path.join(os.tmpdir(), 'aws-quick-compat-spill-'))
  try {
    const outpost = {
      session: async () => ({ id_token: 'tok', actor_arn: 'arn:test', ws_host: `ws://127.0.0.1:${f.port}`, tenant_url: 'https://quick.example' }),
      outpostId: async () => 'dev-test',
    }
    const outpostMgr = { ensure: async () => outpost }
    const sessions = createSessionStore()
    const uploaded = []
    const fetchImpl = mockUploadFetch(uploaded)
    const tools = [{ type: 'function', function: { name: 'Read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } }]
    const systemPrompt = [
      "You are Claude Code, Anthropic's official CLI for Claude.",
      'generic harness prose '.repeat(1200), // ~26KB generic prose
      '# Environment\nYou have been invoked in the following environment:\nPlatform: darwin\nCWD: /Users/ethan',
    ].join('\n')

    // Turn 1: establish warm thread
    const r1 = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: 'start' }] },
      outpostMgr, sessions, options: { sessionKey: 'sess-overflow', fetchImpl, spillDir },
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    const a1 = j1.choices[0].message.content

    // Turn 2 (warm): 40KB Read tool_result must fit in 1 single frame without OOB upload or truncation!
    const read40k = 'LINE_40K_DATA '.repeat(2800) + 'TAIL_40K_MARKER'
    const r2 = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: 'start' },
          { role: 'assistant', content: a1 },
          { role: 'tool', name: 'Read', tool_call_id: 'call_1', content: read40k },
        ],
      },
      outpostMgr, sessions, options: { sessionKey: 'sess-overflow', fetchImpl, spillDir },
    })
    assert.equal(r2.status, 200)
    const j2 = await r2.json()
    const a2 = j2.choices[0].message.content
    assert.equal(uploaded.length, 0, '40KB warm Read fits inline thanks to essentialBytes reservation')
    const m2 = f.state.userMessages[1]
    assert.equal(m2.threadId, f.state.userMessages[0].threadId, 'Turn 2 reuses Turn 1 threadId')
    assert.ok(m2.payload.text.includes('TAIL_40K_MARKER'), '40KB Read delivered intact inline')

    // Turn 3a (warm, default local spill): 70KB tool_result stays inline via local spill/outline (no cloud upload, direct_chat intact)
    const read70k = 'LINE_65K_DATA '.repeat(5000) + 'TAIL_65K_MARKER'
    const r3a = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: 'start' },
          { role: 'assistant', content: a1 },
          { role: 'tool', name: 'Read', tool_call_id: 'call_1', content: read40k },
          { role: 'assistant', content: a2 },
          { role: 'tool', name: 'Read', tool_call_id: 'call_2', content: read70k },
        ],
      },
      outpostMgr, sessions, options: { sessionKey: 'sess-overflow', fetchImpl, spillDir },
    })
    assert.equal(r3a.status, 200)
    const j3a = await r3a.json()
    const a3a = j3a.choices[0].message.content
    assert.equal(uploaded.length, 0, '70KB warm Read with local tool spills/summarizes locally without cloud upload')
    const m3a = f.state.userMessages[2]
    assert.equal(m3a.threadId, f.state.userMessages[0].threadId, 'Turn 3a reuses warm threadId')
    assert.equal(m3a.payload.attachments, undefined)
    assert.equal(m3a.payload.direct_chat, true, 'direct_chat stays true with local spill')
    assert.equal(m3a.payload.custom_prompt, f.state.userMessages[0].payload.custom_prompt, 'custom_prompt stays byte-identical')

    // Turn 3b (warm, local spill disabled): 70KB tool_result offloads to .txt cloud attachment in 1 turn
    const r3 = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: 'start' },
          { role: 'assistant', content: a1 },
          { role: 'tool', name: 'Read', tool_call_id: 'call_1', content: read40k },
          { role: 'assistant', content: a2 },
          { role: 'tool', name: 'Read', tool_call_id: 'call_2', content: read70k },
          { role: 'assistant', content: a3a },
          { role: 'tool', name: 'Read', tool_call_id: 'call_3', content: read70k },
        ],
      },
      outpostMgr, sessions, options: { sessionKey: 'sess-overflow', fetchImpl, spillDir, enableLocalSpill: false },
    })
    assert.equal(r3.status, 200)
    await r3.json()
    assert.equal(uploaded.length, 1, '70KB warm Read with local spill disabled uploads once as context.txt')
    assert.ok(uploaded[0].body.includes(read70k), 'uploaded file contains the entire tool result')
    const m3 = f.state.userMessages[3]
    assert.equal(m3.threadId, f.state.userMessages[0].threadId, 'Turn 3b reuses warm threadId')
    assert.equal(m3.payload.attachments?.length, 1)
    assert.equal(m3.payload.attachments[0].type, 'file')
    assert.equal(m3.payload.attachments[0].mimeType, 'text/plain')
    assert.equal(m3.payload.attachments[0].name, 'context.txt')

    // Turn 4 (cold start, 100KB with client tools): primes on fast/off with NO attachments, final on smart
    const bigCold = 'COLD_HISTORY_LINE\n'.repeat(5500) + 'COLD_FINAL_MARKER'
    const r4 = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: bigCold },
        ],
      },
      outpostMgr, sessions: createSessionStore(), options: { sessionKey: 'sess-cold-prime', fetchImpl, spillDir },
    })
    assert.equal(r4.status, 200)
    await r4.json()
    assert.equal(uploaded.length, 1, 'cold 100KB with client tools must NOT upload .txt attachment')
    const coldMsgs = f.state.userMessages.slice(4)
    assert.equal(coldMsgs.length, 2, '1 fast 54KB priming chunk + 1 final smart turn (down from 3 frames)')
    assert.equal(coldMsgs[0].payload.agent_mode, 'fast')
    assert.equal(coldMsgs[0].payload.thinking_effort, 'off')
    assert.equal(coldMsgs[0].payload.attachments, undefined)
    assert.equal(coldMsgs[1].payload.agent_mode, 'smart')
    assert.notEqual(coldMsgs[1].payload.thinking_effort, 'medium')
    assert.equal(coldMsgs[1].threadId, coldMsgs[0].threadId, 'all chunks share the same threadId')
    for (const { threadId, payload } of coldMsgs) assert.ok(frameBytes(threadId, payload) <= UPSTREAM_TEXT_LIMIT)
    assert.ok(coldMsgs[1].payload.text.includes('COLD_FINAL_MARKER'))
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
    await f.close()
  }
})

test('native parity: direct_chat/incognito, 8MB image upload queue, PDF document upload, and edit_message retry branch', async () => {
  // 1. 8MB image fits within new 10MB upload cap
  const bigImgB64 = 'A'.repeat(10_700_000) // ~8MB decoded
  const picked = pickImages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${bigImgB64}` } }] }], 40 * 1024, { upload: true })
  assert.equal(picked.toUpload.length, 1, '8MB image is queued for upload instead of skipped')
  assert.equal(picked.skipped, 0)

  const f = await startFakeQuick()
  try {
    const outpost = {
      session: async () => ({ id_token: 'tok', actor_arn: 'arn:test', ws_host: `ws://127.0.0.1:${f.port}`, tenant_url: 'https://quick.example' }),
      outpostId: async () => 'dev-test',
    }
    const outpostMgr = { ensure: async () => outpost }
    const sessions = createSessionStore()
    const uploaded = []
    const fetchImpl = mockUploadFetch(uploaded)
    const tools = [{ type: 'function', function: { name: 'Bash', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }]

    // 2. Turn with tools and no attachments -> direct_chat: true & incognito: true
    const r1 = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [{ role: 'user', content: 'first prompt' }] },
      outpostMgr, sessions, options: { sessionKey: 'sess-parity', fetchImpl },
    })
    assert.equal(r1.status, 200)
    const firstReply = (await r1.json()).choices[0].message
    const m1 = f.state.userMessages[0]
    assert.equal(m1.type, 'user_message')
    assert.equal(m1.payload.direct_chat, true)
    assert.equal(m1.payload.incognito, true)

    // 3. After a normal follow-up, editing that prompt must still use edit_message.
    const history = [{ role: 'user', content: 'first prompt' }, firstReply]
    const rFollow = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [...history, { role: 'user', content: 'follow-up prompt' }] },
      outpostMgr, sessions, options: { sessionKey: 'sess-parity', fetchImpl },
    })
    assert.equal(rFollow.status, 200)
    await rFollow.json()
    const mFollow = f.state.userMessages[1]
    assert.equal(mFollow.type, 'user_message')
    assert.equal(mFollow.threadId, m1.threadId)
    const rEdit = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [...history, { role: 'user', content: 'edited prompt' }] },
      outpostMgr, sessions, options: { sessionKey: 'sess-parity', fetchImpl },
    })
    assert.equal(rEdit.status, 200)
    await rEdit.json()
    const mEdit = f.state.userMessages[2]
    assert.equal(mEdit.type, 'edit_message')
    assert.equal(mEdit.threadId, m1.threadId, 'edit_message forks on the same threadId')
    assert.equal(mEdit.payload.original_message_id, mFollow.payload.message_id)
    assert.equal(mEdit.payload.root_session_id, m1.threadId)

    // 4. PDF document block uploads via uploadFile and disables direct_chat
    const pdfB64 = Buffer.from('%PDF-1.4 test').toString('base64')
    const rPdf = await handleChatCompletions({
      body: {
        model: 'smart', tools,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'summarize this pdf' },
            { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } },
          ],
        }],
      },
      outpostMgr, sessions: createSessionStore(), options: { sessionKey: 'sess-pdf', fetchImpl },
    })
    assert.equal(rPdf.status, 200)
    await rPdf.json()
    assert.equal(uploaded.length, 1, 'PDF document uploaded via cloud attachment')
    const mPdf = f.state.userMessages[3]
    assert.equal(mPdf.payload.attachments?.length, 1)
    assert.equal(mPdf.payload.attachments[0].type, 'file')
    assert.equal(mPdf.payload.attachments[0].mimeType, 'application/pdf')
    assert.equal(mPdf.payload.attachments[0].name, 'spec.pdf')
    assert.equal(mPdf.payload.direct_chat, undefined, 'direct_chat is omitted when attachments are present')
  } finally {
    await f.close()
  }
})
