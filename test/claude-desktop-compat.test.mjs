import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createToolCallParser } from '../lib/tools.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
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
    assert.ok(m1.payload.custom_prompt.includes('<tool_call>'), 'tool call protocol authorized in custom_prompt')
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
