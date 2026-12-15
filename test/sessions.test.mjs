import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createSessionStore, chainHashes, sessionScope, findContinuation,
  extendHash, replyMessage, canonMessage,
} from '../lib/sessions.mjs'

const scope = sessionScope('acct1', 'smart', 'sys', [])

test('chainHashes is deterministic and prefix-stable', () => {
  const msgs = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  const h1 = chainHashes(scope, msgs)
  const h2 = chainHashes(scope, msgs)
  assert.deepEqual(h1, h2)
  assert.equal(h1.length, msgs.length + 1)
  // extending the same prefix keeps earlier hashes identical
  const h3 = chainHashes(scope, msgs.slice(0, 2))
  assert.deepEqual(h3, h1.slice(0, 3))
})

test('scope changes with mode/system/tools/identity', () => {
  const a = sessionScope('acct1', 'smart', 'sys', [])
  assert.notEqual(a, sessionScope('acct2', 'smart', 'sys', []))
  assert.notEqual(a, sessionScope('acct1', 'fast', 'sys', []))
  assert.notEqual(a, sessionScope('acct1', 'smart', 'other', []))
  assert.notEqual(a, sessionScope('acct1', 'smart', 'sys', [{ type: 'function' }]))
})

test('canonMessage tolerates assistant tool_calls and tool results', () => {
  const a = canonMessage({ role: 'assistant', content: 'x', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }] })
  const b = canonMessage({ role: 'assistant', content: 'x', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":2}' } }] })
  assert.equal(a, b) // arguments don't affect identity
  // own ids are the cross-subagent discriminator; only gateway text-call
  // ids (call_text_N) are transport state that must not split the chain (#41)
  assert.ok(canonMessage({ role: 'tool', tool_call_id: 'c', content: 'r' }).startsWith('tool|c|'))
  assert.equal(
    canonMessage({ role: 'tool', tool_call_id: 'call_text_1', content: 'r' }),
    canonMessage({ role: 'tool', tool_call_id: 'call_text_2', content: 'r' }),
  )
  assert.notEqual(
    canonMessage({ role: 'tool', tool_call_id: 'c', content: 'r' }),
    canonMessage({ role: 'tool', tool_call_id: 'call_text_1', content: 'r' }),
  )
})

test('findContinuation matches an extended conversation', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  const key = extendHash(h1[h1.length - 1], replyMessage('hello there'))
  store.set(key, { threadId: 'thread-1' })

  // next request: same prefix + our reply + new user message
  const convo2 = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello there' },
    { role: 'user', content: 'what now' },
  ]
  const h2 = chainHashes(scope, convo2)
  const cont = findContinuation(store, h2, convo2)
  assert.ok(cont)
  assert.equal(cont.entry.threadId, 'thread-1')
  assert.equal(cont.index, 2)
  assert.deepEqual(cont.delta, [{ role: 'user', content: 'what now' }])
})

test('findContinuation rejects edited history but accepts foreign assistant deltas (#16)', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })

  // edited first message → different hashes → no continuation
  const edited = [
    { role: 'user', content: 'hi!' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  assert.equal(findContinuation(store, chainHashes(scope, edited), edited), undefined)
})

test('findContinuation marks failover deltas foreign instead of rejecting (#16)', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })

  // failover shape: after our reply the conversation continued on ANOTHER
  // account — delta holds foreign assistant turns between user messages.
  // The hash hit proves the exact position, so the continuation must survive.
  const failover = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'new decision' },
    { role: 'assistant', content: 'foreign reply' },
    { role: 'user', content: 'continue' },
  ]
  const cont = findContinuation(store, chainHashes(scope, failover), failover)
  assert.ok(cont, 'strict hit must not be rejected for foreign assistant content')
  assert.equal(cont.foreign, true)
  assert.equal(cont.delta.length, 3)
  assert.equal(cont.delta[cont.delta.length - 1].content, 'continue')
})

test('findContinuation: clean deltas are not marked foreign', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })
  const normal = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  const cont = findContinuation(store, chainHashes(scope, normal), normal)
  assert.ok(cont)
  assert.equal(cont.foreign, false)
})

test('store TTL and LRU eviction', () => {
  let now = 1000
  const store = createSessionStore({ ttlMs: 100, max: 2, now: () => now })
  store.set('a', { v: 1 })
  store.set('b', { v: 2 })
  store.set('c', { v: 3 }) // evicts 'a' (oldest)
  assert.equal(store.has('a'), false)
  assert.equal(store.has('b'), true)
  now += 200
  assert.equal(store.has('b'), false) // expired (lazy purge on access)
  assert.equal(store.has('c'), false)
  assert.equal(store.size, 0)
})

test('store persists to disk and a fresh instance resumes entries', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc' })
    s1.set('k2', { threadId: 'thread-def' })
    // persist is debounced — wait for the write
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    assert.equal(s2.take('k1')?.threadId, 'thread-abc')
    assert.equal(s2.take('k2')?.threadId, 'thread-def')
    assert.equal(s2.size, 0) // take() claims are persisted too
    await new Promise((r) => setTimeout(r, 400))
    const s3 = createSessionStore({ file, ttlMs: 60_000 })
    assert.equal(s3.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notedClips survives a persist/reload round trip and unknown categories are dropped', async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc', notedClips: ['system', 'history'] })
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    assert.deepEqual(s2.take('k1')?.notedClips, ['system', 'history'])

    // unknown category names are not resumed
    const db = JSON.parse(readFileSync(file, 'utf8'))
    const firstKey = Object.keys(db.entries)[0]
    if (firstKey) {
      db.entries[firstKey].notedClips = ['tools', 'bogus']
      writeFileSync(file, JSON.stringify(db))
      const s3 = createSessionStore({ file, ttlMs: 60_000 })
      assert.deepEqual(s3.take(firstKey)?.notedClips, ['tools'])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('instrHash/instrName survive a persist/reload round trip', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc', instrHash: '0123456789abcdef', instrName: 'instructions.md' })
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    const e = s2.take('k1')
    assert.equal(e?.instrHash, '0123456789abcdef')
    assert.equal(e?.instrName, 'instructions.md')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('canonMessage strips adapter [quick] notes from assistant text only (#41)', () => {
  const noted = 'answer.\n\n> [quick] 超过 Quick 单帧 64KB 上限：较早的对话或工具结果已截断'
  assert.equal(canonMessage({ role: 'assistant', content: noted }), canonMessage({ role: 'assistant', content: 'answer.' }))
  const calls = [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }]
  assert.equal(
    canonMessage({ role: 'assistant', content: noted, tool_calls: calls }),
    canonMessage({ role: 'assistant', content: 'answer.', tool_calls: calls }),
    'same with tool_calls present',
  )
  assert.notEqual(canonMessage({ role: 'user', content: '> [quick] x' }), canonMessage({ role: 'user', content: '' }), 'user messages are NOT stripped')
})

test('a call that leaked as text still reuses the thread when echoed as call_text_N (#41)', () => {
  // The realistic magpie case: the adapter round-trips plugin ids verbatim, so
  // call_text_N appears only when the call never became structured — it leaked
  // as text (the pre-fix leak, or a client that re-parses on its own) — and the
  // client/gateway echo strips the block and hands back gateway ids.
  const store = createSessionStore()
  const scope41 = sessionScope('acct', 'balanced', 'system', null)
  const first = [{ role: 'user', content: 'hi' }]
  const reply = replyMessage('Reading now.\n```json\n{"status":"need_tool","calls":[{"name":"Read","input":{"file_path":"/a"}}]}\n```', [])
  const h = chainHashes(scope41, first)
  store.set(extendHash(h[h.length - 1], reply), { threadId: 'thread-1', callIds: [] })
  const echo = [
    ...first,
    { role: 'assistant', content: 'Reading now.', tool_calls: [{ id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/a"}' } }] },
    { role: 'tool', tool_call_id: 'call_text_1', content: 'ok' },
    { role: 'user', content: 'and then?' },
  ]
  const hit = findContinuation(store, chainHashes(scope41, echo), echo)
  assert.ok(hit, 'the echo of the leaked call continues the same thread')
  assert.equal(hit.entry.threadId, 'thread-1')
})

test('our own call ids discriminate subagents: same text, different id hashes differently (#41)', () => {
  const mk = (id) => canonMessage({
    role: 'assistant',
    content: 'Reading now.',
    tool_calls: [{ id, type: 'function', function: { name: 'Read', arguments: '{}' } }],
  })
  assert.notEqual(mk('call_A'), mk('call_B'), 'a subagent must not hash-match the parent thread')
  assert.equal(mk('call_A'), mk('call_A'), 'the same echo still matches')
  assert.notEqual(
    canonMessage({ role: 'tool', tool_call_id: 'call_A', content: 'ok' }),
    canonMessage({ role: 'tool', tool_call_id: 'call_B', content: 'ok' }),
    'tool results keep their own id for the same reason',
  )
})

test('a call block echoed as text hashes like the call it became (#41)', () => {
  const asText = canonMessage({
    role: 'assistant',
    content: 'Checking.\n\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>',
  })
  const asCall = canonMessage({
    role: 'assistant',
    content: 'Checking.',
    tool_calls: [{ id: 'call_text_9', function: { name: 'Read', arguments: '{"file_path":"/a"}' } }],
  })
  assert.equal(asText, asCall)
  const fenced = canonMessage({
    role: 'assistant',
    content: 'Sure.\n```json\n{"status":"need_tool","calls":[{"name":"Read","input":{"file_path":"/a"}}]}\n```',
    tool_calls: [{ id: 'call_x', function: { name: 'Read', arguments: '{}' } }],
  })
  // the markup is stripped even when structured calls are present: only the
  // prose plus the call identities remain
  assert.equal(fenced, canonMessage({ role: 'assistant', content: 'Sure.', tool_calls: [{ id: 'call_x', function: { name: 'Read', arguments: '{"other":1}' } }] }))
})
