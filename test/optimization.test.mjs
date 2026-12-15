import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { buildHonestJsonPrompt, formatHonestToolLines } from '../lib/tools.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { byteLen, frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { QuickSocket } from '../lib/quickws.mjs'
import { createDirectBackend, createSessionStore as createOAuthStore } from '../lib/oauth.mjs'
import { AwsQuickAuthPlugin } from '../index.mjs'
import { startFakeQuick, defaultScript } from './helpers/fake-quick.mjs'

const done = (text) => [{ type: 'text_delta', payload: { delta: text } }, { type: 'message_complete', payload: { text } }]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeMgr(fake, { direct = true } = {}) {
  const outpost = {
    direct,
    outpostId: async () => 'dev-opt-test',
    session: async () => ({ ws_host: fake.wsHost, id_token: 'tok-opt', actor_arn: 'arn:test' }),
  }
  return { ensure: async () => outpost }
}

test('buildHonestJsonPrompt compacts 35-tool roster tightly and deduplicates repeated paragraphs', () => {
  const tools = Array.from({ length: 35 }, (_, i) => ({
    name: i < 15 ? `mcp__ccd_panel__action_${i}` : `Tool_${i}`,
    description: `Detailed explanation of tool ${i} with lots of redundant examples and prose `.repeat(4),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'absolute path to file' },
        mode: { type: 'string', enum: ['fast', 'full', 'safe'] },
        limit: { type: 'number', description: 'max lines' },
      },
      required: ['file_path'],
    },
  }))
  const sharedRule = 'Always verify tool output before claiming success in the final summary.'
  const sys = [
    'Contents of /home/.claude/CLAUDE.md:\n\n' + sharedRule + '\n\nUnique rule A.',
    'Contents of /home/.codex/AGENTS.md:\n\n' + sharedRule + '\n\nUnique rule B.',
  ].join('\n\n')
  const prompt = buildHonestJsonPrompt(tools, sys, [], { noDevice: true })
  assert.ok(byteLen(prompt) < 6500, `35-tool prompt must stay compact (<6.5KB), got ${byteLen(prompt)}B`)
  assert.ok(prompt.includes('file_path!:string'), 'preserves required marker and type')
  assert.ok(prompt.includes('"fast"|"full"|"safe"'), 'preserves enum values')
  assert.equal(prompt.split(sharedRule).length - 1, 1, 'deduplicates identical paragraphs across CLAUDE.md and AGENTS.md')
  assert.ok(prompt.includes('Unique rule A.') && prompt.includes('Unique rule B.'))
  assert.equal(formatHonestToolLines(tools).length, 35)
})

test('warm thread locks custom_prompt byte-for-byte while routing new tools, forced choice, and dynamic reminders to delta', async () => {
  const f = await startFakeQuick({ script: () => done('ok') })
  try {
    const sessions = createSessionStore()
    const mgr = fakeMgr(f)
    const opts = { identity: 'cache-lock-acct', sessionKey: 'sess-lock', log: () => {} }
    const baseTools = [
      { type: 'function', function: { name: 'Read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
    ]
    const sys = "You are Claude Code.\n# Environment\nYou have been invoked in the following environment:\nPlatform: darwin\nPrimary working directory: /Users/ethan"

    // Turn 1 (cold)
    const m1User = { role: 'user', content: '<system-reminder>\nContents of /Users/ethan/.claude/CLAUDE.md:\nAlways reply concisely.\n</system-reminder>\nTurn 1' }
    const r1 = await handleChatCompletions({
      body: { model: 'smart', tools: baseTools, messages: [{ role: 'system', content: sys }, m1User] },
      outpostMgr: mgr, sessions, options: opts,
    })
    assert.equal(r1.status, 200)
    await r1.json()
    const p1 = f.state.userMessages[0].payload

    // Turn 2 (warm): ToolSearch added Grep, new dynamic <system-reminder>, and forced tool_choice!
    const expandedTools = [
      ...baseTools,
      { type: 'function', function: { name: 'Grep', description: 'Search text', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } } },
    ]
    const m2User = { role: 'user', content: '<system-reminder>\nFile src/app.ts changed externally.\n</system-reminder>\nTurn 2' }
    const r2 = await handleChatCompletions({
      body: {
        model: 'smart',
        tools: expandedTools,
        tool_choice: { type: 'tool', name: 'Grep' },
        messages: [{ role: 'system', content: sys }, m1User, { role: 'assistant', content: 'ok' }, m2User],
      },
      outpostMgr: mgr, sessions, options: opts,
    })
    assert.equal(r2.status, 200)
    await r2.json()
    const p2 = f.state.userMessages[1].payload

    assert.equal(p2.thread_id, p1.thread_id, 'reuses thread')
    assert.equal(p2.custom_prompt, p1.custom_prompt, 'custom_prompt stays BYTE-FOR-BYTE identical (0 cache bust)')
    assert.equal(p2.system_prompt, p1.system_prompt, 'system_prompt stays BYTE-FOR-BYTE identical')
    assert.ok(p2.text.includes('Newly available helper commands') && p2.text.includes('- Grep(pattern!:string)'), 'new ToolSearch tool rides delta')
    assert.ok(p2.text.includes('request the "Grep" helper command'), 'forced tool_choice rides delta without busting custom_prompt cache')
    assert.ok(p2.text.includes('File src/app.ts changed externally.'), 'new dynamic reminder rides delta')
    assert.ok(!p2.text.includes('<system-reminder>'), 'raw system-reminder tags stay stripped')

    // Turn 3 (warm): same expanded tools and no new reminder → delta must NOT repeat Grep or old reminder
    const r3 = await handleChatCompletions({
      body: {
        model: 'smart',
        tools: expandedTools,
        messages: [{ role: 'system', content: sys }, m1User, { role: 'assistant', content: 'ok' }, m2User, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'Turn 3' }],
      },
      outpostMgr: mgr, sessions, options: opts,
    })
    assert.equal(r3.status, 200)
    await r3.json()
    const p3 = f.state.userMessages[2].payload
    assert.equal(p3.thread_id, p1.thread_id)
    assert.equal(p3.custom_prompt, p1.custom_prompt)
    assert.ok(!p3.text.includes('Newly available helper commands'), 'already-delivered tool is not repeated')
    assert.ok(!p3.text.includes('File src/app.ts changed externally.'), 'already-delivered reminder is not repeated')
  } finally {
    await f.close()
  }
})

test('cold multi-turn conversation fitting in frame does NOT needlessly truncate 8KB past tool output or emit 64KB banner', async () => {
  const f = await startFakeQuick({ script: () => done('verified') })
  try {
    const pastToolOut = 'PAST_HEAD_' + 'x'.repeat(8 * 1024) + '_PAST_TAIL'
    const tools = [{ type: 'function', function: { name: 'Read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } }]
    const r = await handleChatCompletions({
      body: {
        model: 'smart',
        tools,
        messages: [
          { role: 'user', content: 'Read file' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/a.txt"}' } }] },
          { role: 'tool', tool_call_id: 'c1', name: 'Read', content: pastToolOut },
          { role: 'assistant', content: 'Read it.' },
          { role: 'user', content: 'Summarize what was in the middle' },
        ],
      },
      outpostMgr: fakeMgr(f),
      sessions: createSessionStore(),
      options: { identity: 'no-false-trunc', log: () => {} },
    })
    assert.equal(r.status, 200)
    const body = await r.json()
    const p = f.state.userMessages[0].payload
    assert.ok(p.text.includes(pastToolOut), '8KB historical tool output stays 100% verbatim when it fits the frame')
    assert.ok(!p.text.includes('middle omitted'), 'no unnecessary STALE_TOOL_CAP truncation')
    assert.ok(!body.choices[0].message.content.includes('超过 Quick 单帧 64KB 上限'), 'no false 64KB truncation banner')
    assert.ok(frameBytes(f.state.userMessages[0].threadId, p) <= UPSTREAM_TEXT_LIMIT)
  } finally {
    await f.close()
  }
})

test('54KB priming packs 150KB cold context into 3 turns instead of 6, all frames <= UPSTREAM_TEXT_LIMIT', async () => {
  const f = await startFakeQuick({ script: () => done('primed ok') })
  try {
    const tools = [{ type: 'function', function: { name: 'Read', description: 'Read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } }]
    const big = 'LINE_DATA_0123456789\n'.repeat(7200) + 'FINAL_SENTINEL'
    const r = await handleChatCompletions({
      body: { model: 'smart', tools, messages: [{ role: 'user', content: big }] },
      outpostMgr: fakeMgr(f),
      sessions: createSessionStore(),
      options: { identity: 'prime-54k', log: () => {} },
    })
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.ok(!body.choices[0].message.content.includes('超过 Quick 单帧 64KB 上限'), 'lossless priming emits no truncation banner')
    assert.equal(f.state.userMessages.length, 3, '2 fast 54KB priming turns + 1 final smart turn')
    assert.equal(f.state.userMessages[0].payload.agent_mode, 'fast')
    assert.equal(f.state.userMessages[1].payload.agent_mode, 'fast')
    assert.equal(f.state.userMessages[2].payload.agent_mode, 'smart')
    assert.ok(f.state.userMessages[2].payload.text.includes('FINAL_SENTINEL'))
    for (const m of f.state.userMessages) {
      assert.ok(frameBytes(m.threadId, m.payload) <= UPSTREAM_TEXT_LIMIT, 'every frame strictly within 60KB cap')
    }
  } finally {
    await f.close()
  }
})

test('QuickSocket: stale idle socket reconnects before send; silent zombie turn fails fast via first-event ping probe', async () => {
  // 1. Stale idle socket check
  const f1 = await startFakeQuick()
  const sock1 = new QuickSocket({
    getSession: async () => ({ ws_host: f1.wsHost, id_token: 't', actor_arn: 'arn:test' }),
    outpostId: '',
    extra: { pingMs: 0, staleMs: 60 },
  })
  try {
    await sock1.connect()
    assert.equal(f1.state.connections, 1)
    await sleep(90) // exceed staleMs without rx frames
    for await (const _e of sock1.turn(crypto.randomUUID(), { text: 'after-idle', agent_mode: 'fast' })) {}
    assert.equal(f1.state.connections, 2, 'stale idle socket closed and reconnected before sending turn')
  } finally {
    await sock1.close()
    await f1.close()
  }

  // 2. Zombie server that accepts WS + session_connect, then ignores user_message AND ignores ping (no pong!)
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const { esEncode } = await import('./helpers/fake-quick.mjs')
  const zombieSockets = new Set()
  const zombieServer = createServer()
  zombieServer.on('upgrade', (req, sock) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    zombieSockets.add(sock)
    let sentAck = false
    sock.on('data', () => {
      if (sentAck) return // ignore user_message and all pings!
      sentAck = true
      const es = esEncode(JSON.stringify({ type: 'session_established', payload: {} }))
      const hdr = Buffer.alloc(es.length < 126 ? 2 : 4)
      hdr[0] = 0x82
      if (es.length < 126) hdr[1] = es.length
      else { hdr[1] = 126; hdr.writeUInt16BE(es.length, 2) }
      sock.write(Buffer.concat([hdr, Buffer.from(es)]))
    })
  })
  await new Promise((r) => zombieServer.listen(0, '127.0.0.1', r))
  const port = zombieServer.address().port
  const sock2 = new QuickSocket({
    getSession: async () => ({ ws_host: `ws://127.0.0.1:${port}`, id_token: 't', actor_arn: 'arn:test' }),
    outpostId: '',
    extra: { pingMs: 0, firstEventProbeMs: 80, pongTimeoutMs: 120, connectRetries: 0 },
  })
  try {
    const t0 = Date.now()
    await assert.rejects(async () => {
      for await (const _e of sock2.turn(crypto.randomUUID(), { text: 'hello', agent_mode: 'smart' })) {}
    }, /心跳探测超时/)
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1500, `zombie turn should abort fast via ping probe, took ${elapsed}ms`)
  } finally {
    await sock2.close()
    for (const s of zombieSockets) s.destroy()
    await new Promise((r) => zombieServer.close(r))
  }
})

test('QuickSocket: handshake auth failure forces fresh session refresh and succeeds on retry', async () => {
  const f = await startFakeQuick()
  let calls = 0
  let sawFresh = false
  // Server 1 rejects upgrade with 401; after fresh refresh getSession points to healthy fakeQuick
  const rejectServer = createServer()
  rejectServer.on('upgrade', (_req, sock) => {
    sock.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    sock.destroy()
  })
  await new Promise((r) => rejectServer.listen(0, '127.0.0.1', r))
  const badPort = rejectServer.address().port
  const sock = new QuickSocket({
    getSession: async (opts) => {
      calls++
      if (opts?.fresh) sawFresh = true
      return {
        ws_host: calls === 1 ? `ws://127.0.0.1:${badPort}` : f.wsHost,
        id_token: opts?.fresh ? 'fresh-tok' : 'SUPER_SECRET_JWT_DO_NOT_LEAK',
        actor_arn: 'arn:test',
      }
    },
    outpostId: '',
    extra: { pingMs: 0, connectRetries: 1, connectRetryDelayMs: 10 },
    log: (m) => { assert.ok(!m.includes('SUPER_SECRET_JWT_DO_NOT_LEAK'), 'WS error log must never leak JWT token') },
  })
  try {
    let out = ''
    for await (const e of sock.turn(crypto.randomUUID(), { text: 'hi', agent_mode: 'fast' })) {
      if (e.type === 'text_delta') out += e.payload?.delta || ''
    }
    assert.ok(out.includes('echo:hi'), `expected echo:hi, got ${JSON.stringify(out)}`)
    assert.equal(calls, 2, 'retried connect once')
    assert.equal(sawFresh, true, '401 handshake rejection triggered getSession({ fresh: true }) token refresh')
  } finally {
    await sock.close()
    await f.close()
    await new Promise((r) => rejectServer.close(r))
  }
})

test('cold turn recovers automatically from a mid-turn 1006 drop before any output', async () => {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const { esEncode } = await import('./helpers/fake-quick.mjs')
  const f = await startFakeQuick({ script: () => done('recovered cold reply') })
  let dropOnce = true
  const dropServer = createServer()
  dropServer.on('upgrade', (req, sock) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let acked = false
    sock.on('data', () => {
      if (!acked) {
        acked = true
        const es = esEncode(JSON.stringify({ type: 'session_established', payload: {} }))
        const hdr = Buffer.alloc(es.length < 126 ? 2 : 4)
        hdr[0] = 0x82
        if (es.length < 126) hdr[1] = es.length
        else { hdr[1] = 126; hdr.writeUInt16BE(es.length, 2) }
        sock.write(Buffer.concat([hdr, Buffer.from(es)]))
        return
      }
      // On first user_message, abruptly kill TCP socket (1006) before producing output!
      sock.destroy()
    })
  })
  await new Promise((r) => dropServer.listen(0, '127.0.0.1', r))
  const dropPort = dropServer.address().port
  let sessCalls = 0
  const outpost = {
    direct: true,
    outpostId: async () => 'dev-drop-test',
    session: async () => {
      sessCalls++
      const useDrop = dropOnce
      dropOnce = false
      return { ws_host: useDrop ? `ws://127.0.0.1:${dropPort}` : f.wsHost, id_token: 'tok', actor_arn: 'arn:test' }
    },
  }
  try {
    const r = await handleChatCompletions({
      body: { model: 'smart', stream: false, messages: [{ role: 'user', content: 'hello cold' }] },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      options: { identity: 'cold-drop-acct', wsExtra: { pingMs: 0, connectRetries: 0 }, log: () => {} },
    })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.choices[0].message.content, 'recovered cold reply')
    assert.ok(sessCalls >= 2, 'reconnected on fresh socket after mid-turn 1006 drop')
  } finally {
    await f.close()
    await new Promise((r) => dropServer.close(r))
  }
})

test('OAuth direct backend triggers non-blocking proactive background refresh when <5min remain', async () => {
  const now = Math.floor(Date.now() / 1000)
  let persisted = null
  let refreshCalls = 0
  const backend = createDirectBackend({
    load: () => ({
      ws_host: 'ws.example.com',
      tenant_url: 'https://tenant.example.com',
      jwt: 'tok-expiring-soon',
      usable_until: now + 200, // inside 120..300s proactive window
      tokens: { access_token: 'at-1', refresh_token: 'rt-1', id_token: 'tok-expiring-soon', expires_in: 200 },
      client: { client_id: 'cid', client_secret: 'csec', idc_region: 'us-east-1' },
    }),
    persist: (s) => { persisted = s },
    fetchImpl: async (url) => {
      if (String(url).includes('/token')) {
        refreshCalls++
        await sleep(50)
        return new Response(JSON.stringify({ accessToken: 'at-2', refreshToken: 'rt-2', idToken: 'tok-fresh', expiresIn: 3600 }), { status: 200 })
      }
      return new Response(JSON.stringify({ email: 'u@example.com' }), { status: 200 })
    },
    log: () => {},
  })
  const t0 = Date.now()
  const s1 = await backend.session()
  const elapsed = Date.now() - t0
  assert.equal(s1.id_token, 'tok-expiring-soon', 'returns valid token immediately without blocking')
  assert.ok(elapsed < 40, `must not wait for background refresh (${elapsed}ms)`)
  await sleep(100)
  assert.equal(refreshCalls, 1, 'background refresh ran once')
  assert.equal(persisted?.jwt, 'tok-fresh', 'refreshed token persisted')
  const s2 = await backend.session()
  assert.equal(s2.id_token, 'tok-fresh', 'subsequent call immediately gets refreshed token')
})

test('AwsQuickAuthPlugin pools OAuth backend across loader() calls so the same QuickSocket stays warm', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quick-pool-'))
  const f = await startFakeQuick()
  try {
    const store = createOAuthStore({ dir })
    store.set('oauth-acct-1', {
      ws_host: f.wsHost,
      tenant_url: 'https://quick.example',
      jwt: 'tok-1',
      actor_arn: 'arn:test',
      usable_until: Math.floor(Date.now() / 1000) + 3600,
      device_id: '11111111-2222-4333-8444-555555555555',
    })
    const plugin = await AwsQuickAuthPlugin(null, { sessionDir: dir, log: () => {} })
    const getAuth = async () => ({ type: 'api', key: 'oauth-acct-1', metadata: { mode: 'oauth' } })
    const l1 = await plugin.auth.loader(getAuth)
    const l2 = await plugin.auth.loader(getAuth)
    const req = () => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fast', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
    })
    const r1 = await l1.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', req())
    assert.equal(r1.status, 200)
    await r1.json()
    const r2 = await l2.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', req())
    assert.equal(r2.status, 200)
    await r2.json()
    assert.equal(f.state.connections, 1, 'second loader() reused the exact same warm WebSocket connection')
  } finally {
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
