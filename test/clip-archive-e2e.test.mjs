// End-to-end: a conversation too large for one 60KB frame must reach the model
// with an archive pointer instead of a bare "N omitted" line — but only when
// the archive is switched on.
//
// The archive writes the user's own content to disk, so it is opt-in:
//   clipArchive        write the clip file and point at it   (default: off)
//   clipArchiveUpload  also upload it as a thread attachment  (default: off)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'

let fake
let outpostMgr
let clipRoot

before(async () => {
  clipRoot = mkdtempSync(path.join(tmpdir(), 'quick-clips-'))
  process.env.MAGPIE_QUICK_CLIP_DIR = clipRoot
  fake = await startFakeQuick({})
  const outpost = {
    outpostId: async () => 'outpost-test-1',
    session: async () => ({
      ws_host: fake.wsHost,
      id_token: 'test-token',
      actor_arn: 'arn:test',
      provider: 'social',
      aws_account_id: '123456789012',
      usable_until: Math.floor(Date.now() / 1000) + 600,
    }),
  }
  outpostMgr = { ensure: async () => outpost }
})

after(async () => {
  await fake?.close()
  delete process.env.MAGPIE_QUICK_CLIP_DIR
  rmSync(clipRoot, { recursive: true, force: true })
})

const history = () => ([
  { role: 'user', content: 'build a passing v19 and verify it before committing' },
  ...Array.from({ length: 15 }, (_, i) => ({ role: 'assistant', content: `step ${i}: ` + 'D'.repeat(6000) })),
  { role: 'user', content: 'continue' },
])

const tools = [{ type: 'function', function: { name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } }]

const send = async (options) => {
  fake.state.userMessages.length = 0
  const res = await handleChatCompletions({
    body: { model: 'smart', messages: history(), tools },
    outpostMgr,
    options: { toolConvention: 'json', identity: 'clip-test', enableOverflowRouting: false, ...options },
  })
  await res.text()
  return fake.state.userMessages[0].payload
}

const clips = () => (existsSync(path.join(clipRoot, 'threads'))
  ? readdirSync(path.join(clipRoot, 'threads')).filter((f) => f.endsWith('.md'))
  : [])

test('without clipArchive nothing is written and the bare marker stays', async () => {
  const sent = await send({})
  assert.ok(sent, 'a user_message must have been sent')
  assert.match(sent.text, /earlier message\(s\) omitted/)
  assert.doesNotMatch(sent.text, /Full text on disk:/, 'the default path must not point at a file')
  assert.doesNotMatch(sent.text, /omitted for transport size/)
  assert.deepEqual(clips(), [], 'the default path must not write the conversation to disk')
})

test('clipArchive writes the dropped turns and points at them', async () => {
  const sent = await send({ clipArchive: true })
  assert.ok(sent, 'a user_message must have been sent')
  assert.match(sent.text, /earlier message\(s\) omitted for transport size/)
  assert.match(sent.text, /Full text on disk: /)
  assert.match(sent.text, /not treat this conversation as new or misdirected/i)
  assert.equal(sent.text.includes('earlier message(s) omitted]'), false, 'bare marker must be replaced')

  const file = sent.text.match(/Full text on disk: (.+)/)[1].trim()
  assert.ok(existsSync(file), `archive file missing: ${file}`)
  const body = readFileSync(file, 'utf8')
  assert.match(body, /clipped conversation/)
  assert.ok(body.includes('D'.repeat(6000)), 'dropped turns are archived verbatim')
  assert.equal(sent.attachments, undefined, 'the upload is a separate opt-in')
})

test('clipArchiveUpload asks for the attachment, and a failed upload is not fatal', async () => {
  const real = globalThis.fetch
  let attempted = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('upload-attachment')) { attempted++; throw new Error('upload blocked in test') }
    return real(url, init)
  }
  try {
    const sent = await send({ clipArchive: true, clipArchiveUpload: true })
    assert.ok(attempted > 0, 'the upload must be attempted when clipArchiveUpload is on')
    assert.match(sent.text, /Full text on disk: /, 'the local path survives a failed upload')
  } finally {
    globalThis.fetch = real
  }
})

test('the frame stays inside the transport budget', async () => {
  const sent = await send({ clipArchive: true })
  assert.ok(Buffer.byteLength(sent.text) < 60 * 1024, `frame is ${Buffer.byteLength(sent.text)} bytes`)
})

test('clipArchive leaves a transcript that fits untouched (no reserve held back)', async () => {
  const small = async (options) => {
    fake.state.userMessages.length = 0
    const res = await handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }], tools },
      outpostMgr,
      options: { toolConvention: 'json', identity: 'clip-test-small', ...options },
    })
    await res.text()
    return fake.state.userMessages[0].payload.text
  }
  const before = clips().length
  assert.equal(await small({ clipArchive: true }), await small({}))
  assert.equal(clips().length, before, 'nothing is written when nothing was dropped')
})
