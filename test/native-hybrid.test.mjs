import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareHostContext, liftClientContext, workingDirOf, turnFooter } from '../lib/translate.mjs'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { _internal } from '../index.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'

const SAMPLE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Read a file from disk',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Run a shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
]

test('Phase 1: prepareHostContext lifts concatenated Codex AGENTS.md and environment_context and extracts cwd', () => {
  const rawUser = [
    '# AGENTS.md instructions for /Users/ethan/Desktop/proj',
    '<INSTRUCTIONS>',
    'Always run tests before replying.',
    '</INSTRUCTIONS><environment_context>',
    '  <cwd>/Users/ethan/Desktop/proj</cwd>',
    '  <shell>zsh</shell>',
    '</environment_context>',
    'Check the build status in this directory.',
  ].join('\n')

  const res = prepareHostContext([{ role: 'user', content: rawUser }], 'Base system prompt')
  assert.equal(res.hostContextAdded, true)
  assert.equal(res.codexContextAdded, true)
  assert.equal(res.workingDir, '/Users/ethan/Desktop/proj')
  assert.equal(res.convo[0].content, 'Check the build status in this directory.')
  assert.ok(res.systemText.startsWith('[Host workspace & user preferences]\n# AGENTS.md instructions for /Users/ethan/Desktop/proj'))
  assert.ok(res.systemText.includes('Always run tests before replying.'))
  assert.ok(res.systemText.includes('<cwd>/Users/ethan/Desktop/proj</cwd>'))

  // Quoted block inside user text must NOT be stripped.
  const quoted = liftClientContext([{ role: 'user', content: 'Here is an example:\n<environment_context><cwd>/tmp</cwd></environment_context>' }])
  assert.equal(quoted.lifted, '')
  assert.equal(workingDirOf('', 'Platform: darwin\nPrimary working directory: /Users/ethan/work'), '/Users/ethan/work')
  assert.ok(turnFooter('/Users/ethan/work').includes('/Users/ethan/work'))
})

test('Phase 1: text handler anchors Codex cwd at end of turn text', async () => {
  const f = await startFakeQuick()
  try {
    const outpostMgr = {
      ensure: async () => ({
        session: async () => ({ id_token: 'tok', ws_host: f.wsHost, actor_arn: 'arn:aws:iam::1:user/a' }),
        outpostId: async () => 'dev-1',
      }),
    }
    const res = await handleChatCompletions({
      body: {
        model: 'claude-opus-5-5',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [
          {
            role: 'user',
            content: '<environment_context><cwd>/Users/ethan/Desktop/quant</cwd></environment_context>\ncheck this directory',
          },
        ],
      },
      outpostMgr,
      options: { identity: 'codex-cwd-test', wsExtra: { pingMs: 0 }, log: () => {} },
    })
    assert.equal(res.status, 200)
    const sent = f.state.userMessages[0].payload
    assert.ok(!sent.text.includes('<environment_context>'))
    assert.ok(sent.text.includes('[Working directory] The client application runs in /Users/ethan/Desktop/quant'))
    assert.ok(sent.custom_prompt.includes('<cwd>/Users/ethan/Desktop/quant</cwd>'))
  } finally {
    await f.close()
  }
})

test('Phase 2: native bridge skips haiku/fast, images, ephemeral, and tool-less requests with zero QBS calls', async () => {
  let qbsCalls = 0
  const bridge = createNativeBridge({
    backend: {
      direct: true,
      session: async () => ({ id_token: 'tok', tenant_url: 'https://example.invalid', ws_host: 'ws://127.0.0.1:1' }),
    },
    fetchImpl: async () => { qbsCalls++; return new Response('{}', { status: 200 }) },
  })

  assert.equal(await bridge.handle({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }), null)
  assert.equal(await bridge.handle({ model: 'claude-haiku-5.5', tools: SAMPLE_TOOLS, messages: [{ role: 'user', content: 'hi' }] }), null)
  assert.equal(await bridge.handle({ model: 'fast', tools: SAMPLE_TOOLS, messages: [{ role: 'user', content: 'hi' }] }), null)
  assert.equal(await bridge.handle({
    model: 'claude-opus-5-5',
    tools: SAMPLE_TOOLS,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  }), null)
  assert.equal(await bridge.handle({
    model: 'claude-opus-5-5',
    tools: SAMPLE_TOOLS,
    messages: [{ role: 'user', content: '[SUGGESTION MODE: brief] hi' }],
  }), null)
  assert.equal(qbsCalls, 0)
})

async function nativeRoundTrip(stream, includeUsage, reportUsage = true, timing = 'normal') {
  const delayed = timing === 'idle' || timing === 'resumed'
  const nextTurn = timing === 'same-id' ? 'first' : 'second'
  const firstUsage = { type: 'turn_usage', payload: { input_tokens: 100, cache_read_tokens: 30, output_tokens: 20 } }
  let sendLateUsage
  const qbsEvents = []
  let registeredWireName = ''
  let lastThreadId = ''

  const f = await startFakeQuick({
    script: (payload, { threadId }) => {
      lastThreadId = threadId
      return [
        ...(delayed ? [] : [firstUsage]),
        { type: 'message_start', turn_message_id: 'first', payload: { role: 'assistant' } },
        // Unrelated connector permission must be denied, ours must be approved
        { type: 'permission_request', payload: { connectorId: 'other_connector', actionId: 'danger' } },
        { type: 'permission_request', payload: { connectorId: 'mcp__quickway', actionId: registeredWireName } },
        {
          type: 'tool_call',
          payload: {
            tool_call_id: 'call_native_1',
            tool_name: registeredWireName,
            arguments: { params: { arguments: { file_path: 'README.md' } } },
          },
        },
      ]
    },
    onInner: (inner, { sendEs }) => {
      if (inner.type === 'tool_approval') sendLateUsage = () => sendEs(firstUsage, lastThreadId)
      if (inner.type === 'tool_result') {
        return [
          { type: 'message_start', turn_message_id: nextTurn, payload: { role: 'assistant' } },
          { type: 'text_delta', payload: { delta: 'Done reading README.' }, thread_id: lastThreadId },
          ...(timing === 'resumed' ? [{ ...firstUsage, turn_message_id: 'first' }] : []),
          ...(reportUsage ? [{ type: 'turn_usage', turn_message_id: nextTurn, payload: { input_tokens: 15, output_tokens: 6 }, thread_id: lastThreadId }] : []),
          { type: 'message_complete', payload: { text: 'Done reading README.' }, thread_id: lastThreadId },
        ]
      }
      return []
    },
  })

  try {
    let putAttempts = 0
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body)
      qbsEvents.push(body)
      if (body.eventType === 'putOutpost') {
        putAttempts++
        if (putAttempts === 1) {
          const err = new Error('socket reset')
          err.code = 'ECONNRESET'
          throw err
        }
        registeredWireName = body.eventBody.putOutpost.capabilities[0].tools[0].name
      }
      return new Response('{}', { status: 200 })
    }

    const sessions = createSessionStore({ ttlMs: 60_000, max: 20 })
    const bridge = createNativeBridge({
      backend: {
        direct: true,
        session: async () => ({ id_token: 'tok', tenant_url: 'https://tenant.example', ws_host: f.wsHost, actor_arn: 'arn:aws:iam::1:user/a' }),
      },
      sessions,
      identity: 'native-e2e',
      fetchImpl,
      deviceId: () => 'host-fixed-id',
      webSearchWithClientTools: true,
      nativeQuietMs: 40,
      qbsRetryDelayMs: 5,
      wsExtra: { pingMs: 0 },
    })

    // Turn 1: native tool_call emitted (with ECONNRESET retry on putOutpost and ZERO priming turn)
    const r1 = await bridge.handle({
      model: 'claude-opus-5-5',
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'system', content: 'Primary working directory: /Users/ethan/app' },
        { role: 'user', content: 'Read README.md in this directory' },
      ],
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    if (delayed) {
      assert.equal(j1.usage.total_tokens, 0)
      if (timing === 'idle') {
        sendLateUsage()
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    } else {
      assert.equal(j1.usage.total_tokens, 150)
      assert.equal(j1.usage.prompt_tokens_details.cached_tokens, 30)
    }
    assert.equal(putAttempts, 2, 'putOutpost retried once on ECONNRESET')
    assert.equal(f.state.userMessages.length, 1, 'no extra priming turn by default')
    assert.equal(f.state.userMessages[0].payload.web_search_enabled, true, 'respects webSearchWithClientTools')
    assert.ok(f.state.userMessages[0].payload.text.includes('/Users/ethan/app'))
    assert.equal(j1.choices[0].finish_reason, 'tool_calls')
    assert.equal(j1.choices[0].message.tool_calls[0].id, 'call_native_1')
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, 'Read')
    assert.deepEqual(JSON.parse(j1.choices[0].message.tool_calls[0].function.arguments), { file_path: 'README.md' })
    assert.equal(f.state.approvals.find((a) => a.connectorId === 'other_connector')?.type, 'permission_denied')
    assert.equal(f.state.approvals.find((a) => a.connectorId === 'mcp__quickway')?.type, 'tool_approval')
    assert.equal(bridge.deviceCount, 1)

    // Turn 2: send tool_result back on same thread -> completes and immediately unregisters device
    const r2 = await bridge.handle({
      model: 'claude-opus-5-5',
      stream,
      stream_options: { include_usage: includeUsage },
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'system', content: 'Primary working directory: /Users/ethan/app' },
        { role: 'user', content: 'Read README.md in this directory' },
        { role: 'assistant', content: '', tool_calls: j1.choices[0].message.tool_calls },
        { role: 'tool', tool_call_id: 'call_native_1', content: '# Project README' },
      ],
    })
    assert.equal(r2.status, 200)
    if (stream) {
      const frames = (await r2.text()).trim().split('\n\n')
      assert.equal(frames.pop(), 'data: [DONE]')
      const chunks = frames.map(frame => JSON.parse(frame.slice(6)))
      assert.equal(chunks.map(c => c.choices[0]?.delta.content).join(''), 'Done reading README.')
      assert.equal(chunks.filter(c => c.usage).length, includeUsage && reportUsage ? 1 : 0)
      if (includeUsage && reportUsage) assert.equal(chunks.at(-1).usage.total_tokens, 21)
    } else {
      const j2 = await r2.json()
      assert.equal(j2.usage.total_tokens, reportUsage ? 21 : 0)
      assert.equal(j2.choices[0].finish_reason, 'stop')
      assert.equal(j2.choices[0].message.content, 'Done reading README.')
    }
    assert.equal(f.state.toolResults.length, 1)
    assert.equal(f.state.toolResults[0].tool_call_id, 'call_native_1')
    assert.equal(bridge.deviceCount, 0, 'finished thread releases slot immediately')
    assert.ok(qbsEvents.some((e) => e.eventType === 'unregisterOutpost'))
  } finally {
    await f.close()
  }
}

test('Native tool roundtrip, permissions, usage and cleanup', () => nativeRoundTrip(false, false))
test('Native streaming reports usage before DONE when requested', () => nativeRoundTrip(true, true))
test('Native streaming omits unrequested usage', () => nativeRoundTrip(true, false))

test('Native streaming finishes without upstream usage', () => nativeRoundTrip(true, true, false))
test('Native replies without usage never inherit previous tool counts', () => nativeRoundTrip(false, false, false))

test('Late usage between requests cannot leak into an empty reply', () => nativeRoundTrip(false, false, false, 'idle'))
test('Late usage cannot inflate the next stream', () => nativeRoundTrip(true, true, true, 'resumed'))

test('Resumed tool calls can keep the same turn id', () => nativeRoundTrip(true, true, true, 'same-id'))

test('Phase 2: hybrid makeFetch seamlessly falls back to text handler when putOutpost fails', async () => {
  const f = await startFakeQuick()
  try {
    const outpostMgr = {
      ensure: async () => ({
        direct: true,
        session: async () => ({ id_token: 'tok', tenant_url: 'https://tenant.example', ws_host: f.wsHost, actor_arn: 'arn:aws:iam::1:user/a' }),
        outpostId: async () => 'dev-fallback',
      }),
    }
    const fetchFn = _internal.makeFetch(
      outpostMgr,
      {
        identityKey: 'fallback-test',
        fetchImpl: async () => new Response('boom', { status: 500 }),
        wsExtra: { pingMs: 0 },
        log: () => {},
      },
      undefined,
    )
    const res = await fetchFn('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-opus-5-5',
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'hello fallback' }],
      }),
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.ok(data.choices[0].message.content.includes('echo:'))
  } finally {
    await f.close()
  }
})
