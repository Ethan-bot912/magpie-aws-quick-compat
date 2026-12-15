import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTools, aliasClientTools, aliasToolChoice, buildToolPreamble, createToolCallParser, slimSchema, createSourcesStripper, rewriteMessagesForHonestJson } from '../lib/tools.mjs'
import { byteLen, renderDelta } from '../lib/translate.mjs'

test('normalizeTools keeps only named function tools', () => {
  const tools = normalizeTools([
    { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'no_params' } },
    { type: 'bogus' },
    null,
  ])
  assert.equal(tools.length, 2)
  assert.equal(tools[0].name, 'get_weather')
  assert.equal(tools[1].parameters.type, 'object') // defaulted
})

test('buildToolPreamble embeds specs and forced choice', () => {
  const tools = normalizeTools([{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: { x: { type: 'string' } } } } }])
  const p = buildToolPreamble(tools, 'required')
  assert.ok(p.includes('<tool_call>{"name":"<tool_name>"'))
  assert.ok(p.includes('- f: d'))
  assert.ok(p.includes('reply with <tool_call> block(s) only'))
  assert.equal(buildToolPreamble([], 'auto'), '')
  const named = buildToolPreamble(tools, { type: 'function', function: { name: 'f' } })
  assert.ok(named.includes('requires the client tool "f"'))
})

test('slimSchema strips annotation keywords, keeps structure', () => {
  const slim = slimSchema({
    type: 'object',
    description: 'verbose docs',
    title: 'T',
    required: ['a'],
    properties: {
      a: { type: 'string', description: 'field doc', enum: ['x', 'y'] },
      b: { type: 'object', properties: { c: { type: 'number', examples: [1] } } },
    },
  })
  assert.equal(slim.description, undefined)
  assert.equal(slim.title, undefined)
  assert.deepEqual(slim.required, ['a'])
  assert.equal(slim.properties.a.description, undefined)
  assert.deepEqual(slim.properties.a.enum, ['x', 'y'])
  assert.equal(slim.properties.b.properties.c.examples, undefined)
})

test('preamble compacts schema annotations and caps giant schemas', () => {
  const bigProps = {}
  for (let i = 0; i < 200; i++) {
    bigProps[`field_${i}`] = { type: 'string', description: 'd'.repeat(80) }
  }
  const tools = normalizeTools([
    { type: 'function', function: { name: 'small', description: 's', parameters: { type: 'object', properties: { x: { type: 'string', description: 'doc' } } } } },
    { type: 'function', function: { name: 'huge', description: 'h', parameters: { type: 'object', properties: bigProps, required: ['field_0'] } } },
  ])
  const p = buildToolPreamble(tools, 'auto')
  // small tool keeps its (slimmed) schema incl. type info
  assert.ok(p.includes('"x":{"type":"string"}'))
  assert.ok(!p.includes('"doc"')) // property description stripped
  // huge tool degrades to bare object + required
  assert.ok(p.includes('"properties":{}'))
  assert.ok(p.includes('"required":["field_0"]'))
  assert.ok(!p.includes('field_1'))
})

test('preamble degrades from full JSON schema to compact typed signatures, then lite', () => {
  // 60 tools with 15 params exceed PREAMBLE_CAP (40KB) in full JSON schema,
  // so buildToolPreamble falls back to compact signatures (preserving param names/types).
  const medium = normalizeTools(Array.from({ length: 60 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `description ${i} `.repeat(30),
      parameters: {
        type: 'object',
        required: ['p0'],
        properties: Object.fromEntries(Array.from({ length: 15 }, (_, j) => [`p${j}`, { type: 'string', description: 'x'.repeat(60) }])),
      },
    },
  })))
  const statsCompact = {}
  const pCompact = buildToolPreamble(medium, 'auto', { stats: statsCompact })
  assert.ok(byteLen(pCompact) < 40 * 1024)
  assert.ok(pCompact.includes('compact signatures'))
  assert.ok(pCompact.includes('- tool_0(p0!: string, p1?: string'))
  assert.ok(!pCompact.includes('"properties"'))
  assert.equal(statsCompact.truncated, true)

  // Truly enormous toolset where even compact signatures exceed PREAMBLE_CAP
  // falls back all the way to lite (name + description).
  const huge = normalizeTools(Array.from({ length: 120 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `description ${i} `.repeat(20),
      parameters: {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: 20 }, (_, j) => [`param_${j}`, { type: 'string' }])),
      },
    },
  })))
  const statsLite = {}
  const pLite = buildToolPreamble(huge, 'auto', { stats: statsLite })
  assert.ok(byteLen(pLite) < 40 * 1024)
  assert.ok(pLite.includes('parameter schemas omitted'))
  assert.ok(pLite.includes('- tool_0:'))
  assert.equal(statsLite.truncated, true)
})

test('parser extracts blocks split across deltas', () => {
  const p = createToolCallParser()
  let r = p.push('Hello <tool_call>{"name":"get_weather","arg')
  assert.equal(r.text, 'Hello ')
  assert.equal(r.calls.length, 0)
  r = p.push('uments":{"city":"Paris"}}</tool_call> done')
  assert.equal(r.text, ' done')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, 'get_weather')
  assert.deepEqual(r.calls[0].arguments, { city: 'Paris' })
  const end = p.end()
  assert.equal(end.text, '')
  assert.equal(end.dropped, undefined)
})

test('parser handles multiple blocks and surrounding text', () => {
  const p = createToolCallParser()
  const r = p.push('pre <tool_call>{"name":"a","arguments":{}}</tool_call> mid <tool_call>{"name":"b","arguments":{"x":1}}</tool_call> post')
  assert.equal(r.text, 'pre  mid  post')
  assert.deepEqual(r.calls.map((c) => c.name), ['a', 'b'])
})

test('parser holds back tag split mid-token across deltas', () => {
  // Live Quick streams "<" then "tool_call>{...}</tool_call>" as separate deltas.
  const p = createToolCallParser()
  let r = p.push('pre<')
  assert.equal(r.text, 'pre') // '<' held, not flushed
  assert.equal(r.calls.length, 0)
  r = p.push('tool_call>{"name":"f","arguments":{}}</tool_call>post')
  assert.equal(r.text, 'post')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, 'f')
})

test('parser holds back split close tag', () => {
  const p = createToolCallParser()
  p.push('<tool_call>{"name":"f","arguments":{}}</tool_')
  const r = p.push('call>tail')
  assert.equal(r.text, 'tail')
  assert.equal(r.calls.length, 1)
})

test('parser drops unterminated block without leaking it', () => {
  const p = createToolCallParser()
  p.push('text <tool_call>{"name":"x"')
  const end = p.end()
  assert.equal(end.text, '')
  assert.equal(end.dropped, 'unterminated')
})

test('parser tolerates arguments as JSON string and missing args', () => {
  const p = createToolCallParser()
  const r = p.push('<tool_call>{"name":"f","arguments":"{\\"a\\":1}"}</tool_call><tool_call>{"name":"g"}</tool_call>')
  assert.equal(r.calls.length, 2)
  assert.deepEqual(r.calls[0].arguments, { a: 1 })
  assert.deepEqual(r.calls[1].arguments, {})
})

test('parser ignores malformed JSON blocks', () => {
  const p = createToolCallParser()
  const r = p.push('<tool_call>not json</tool_call>ok')
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, 'ok')
  const end = p.end()
  assert.equal(end.dropped, 'invalid') // malformed block counts as dropped
})

test('parser recovers a call wrapped in stray markup (</invoke>, code fence)', () => {
  const p = createToolCallParser()
  const r1 = p.push('<tool_call>{"name":"Bash","arguments":{"command":"echo hi"}}</invoke>\n</tool_call>')
  const r2 = p.push('<tool_call>```json\n{"name":"Read","arguments":{"file_path":"a.txt"}}\n```</tool_call>')
  const end = p.end()
  assert.deepEqual([...r1.calls, ...r2.calls].map((c) => c.name), ['Bash', 'Read'])
  assert.equal(r1.calls[0].arguments.command, 'echo hi')
  assert.equal(end.dropped, undefined)
  // still rejects real garbage
  const q = createToolCallParser()
  q.push('<tool_call>{"name":"Bash","arguments":{"command":"echo</tool_call>')
  assert.equal(q.end().dropped, 'invalid')
})

test('parser repairs raw newlines and tabs inside string values', () => {
  const p = createToolCallParser()
  const r = p.push('<tool_call>{"name":"Write","arguments":{"file_path":"a.py","content":"def f():\n\treturn \\"x\\"\n"}}</tool_call>')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].arguments.content, 'def f():\n\treturn "x"\n')
  assert.equal(p.end().dropped, undefined)
})

test('sources stripper drops only citation-only blocks outside code; XML <sources> survives', () => {
  const run = (text, step = 1) => {
    const st = createSourcesStripper()
    let out = ''
    for (let i = 0; i < text.length; i += step) out += st.push(text.slice(i, i + step))
    return out + st.end()
  }
  // citation-only blocks go, split across deltas or not
  assert.equal(run('Done.\n<sources> [numeric tool args](mem://d5e9) </sources>\n\nNext <option>'), 'Done.\n\n\nNext <option>')
  assert.equal(run('a<sources>[x](mem://1), [y](https://e.com/p)</sources>b', 3), 'ab')
  // a real XML <sources> element survives
  const maven = '<sources>\n  <source>src/gen/java</source>\n</sources>'
  assert.equal(run(`Add:\n${maven}\n`), `Add:\n${maven}\n`)
  // even a citation-shaped block is kept inside a code fence
  const fenced = '```md\n<sources>[x](mem://1)</sources>\n```\nafter<sources>[y](mem://2)</sources>'
  assert.equal(run(fenced), '```md\n<sources>[x](mem://1)</sources>\n```\nafter')
  // unclosed / oversized blocks pass through verbatim
  assert.equal(run('a <sources>never closed'), 'a <sources>never closed')
  const big = '<sources>' + 'x'.repeat(5000)
  assert.equal(run(big, 97), big)
})

test('end() salvages a complete JSON block truncated before its close tag', () => {
  // The model finished the JSON but token truncation ate </tool_call>.
  // Leading text was already flushed by push(); end() must not drop the call.
  const p = createToolCallParser()
  const r = p.push('answering<tool_call>{"name":"Bash","arguments":{"command":"echo hi"}}')
  assert.equal(r.text, 'answering')
  const end = p.end()
  assert.equal(end.dropped, undefined) // not dropped
  assert.equal(end.calls.length, 1)
  assert.equal(end.calls[0].name, 'Bash')
  assert.equal(end.calls[0].arguments.command, 'echo hi')
})

test('end() still drops a block truncated mid-string', () => {
  // No complete JSON object can be recovered → fall back to dropped.
  const p = createToolCallParser()
  p.push('<tool_call>{"name":"Bash","arguments":{"command":"echo h')
  const end = p.end()
  assert.equal(end.dropped, 'unterminated')
  assert.equal(end.calls.length, 0)
})

test('end() salvages a complete JSON block split across deltas at EOS', () => {
  const p = createToolCallParser()
  let r = p.push('text <tool_call>{"name":"Read"')
  assert.equal(r.calls.length, 0)
  r = p.push(',"arguments":{"file_path":"a.txt"}}')
  assert.equal(r.calls.length, 0) // still no close tag in stream
  const end = p.end()
  assert.equal(end.dropped, undefined)
  assert.equal(end.calls.length, 1)
  assert.equal(end.calls[0].name, 'Read')
  assert.equal(end.calls[0].arguments.file_path, 'a.txt')
})

test('parser ignores literal </tool_call> inside JSON string arguments across arbitrary splits', () => {
  const stream = 'ok <tool_call>{"name":"Write","arguments":{"file_path":"tools.mjs","content":"const CLOSE = \\"</tool_call>\\";\\n// </tool_call>"}}</tool_call> done'
  for (const step of [stream.length, 7, 1]) {
    const p = createToolCallParser()
    let text = ''
    const calls = []
    for (let i = 0; i < stream.length; i += step) {
      const r = p.push(stream.slice(i, i + step))
      text += r.text
      calls.push(...r.calls)
    }
    const end = p.end()
    text += end.text
    calls.push(...end.calls)
    assert.equal(end.dropped, undefined, `step=${step} must not drop`)
    assert.equal(text, 'ok  done', `step=${step} visible text`)
    assert.equal(calls.length, 1, `step=${step} single call`)
    assert.equal(calls[0].name, 'Write')
    assert.equal(calls[0].arguments.content, 'const CLOSE = "</tool_call>";\n// </tool_call>')
  }
})

test('aliasClientTools renames colliding web_search variants and avoids name collisions', () => {
  const tools = normalizeTools([
    { type: 'function', function: { name: 'web_search', description: 'ws' } },
    { type: 'function', function: { name: 'WebSearch', description: 'cc' } },
    { type: 'function', function: { name: 'brave_web_search', description: 'bws' } },
    { type: 'function', function: { name: 'fetch_content', description: 'fc' } },
  ])
  const { tools: mapped, toUpstream, toClient } = aliasClientTools(tools)
  assert.deepEqual(mapped.map((t) => t.name), ['client_web_search', 'client_WebSearch', 'brave_web_search', 'fetch_content'])
  assert.equal(toUpstream.get('web_search'), 'client_web_search')
  assert.equal(toUpstream.get('WebSearch'), 'client_WebSearch')
  assert.equal(toUpstream.has('brave_web_search'), false)
  assert.equal(toClient.get('client_web_search'), 'web_search')
  assert.equal(toClient.get('client_WebSearch'), 'WebSearch')

  // Collision avoidance if client_web_search is already declared
  const colliding = normalizeTools([
    { type: 'function', function: { name: 'web_search' } },
    { type: 'function', function: { name: 'client_web_search' } },
  ])
  const res2 = aliasClientTools(colliding)
  assert.deepEqual(res2.tools.map((t) => t.name), ['client_web_search_2', 'client_web_search'])
  assert.equal(res2.toClient.get('client_web_search_2'), 'web_search')
})

test('aliasToolChoice rewrites named OpenAI and Anthropic tool choices', () => {
  const toUpstream = new Map([['web_search', 'client_web_search']])
  assert.equal(aliasToolChoice('auto', toUpstream), 'auto')
  assert.equal(aliasToolChoice('required', toUpstream), 'required')
  assert.deepEqual(
    aliasToolChoice({ type: 'function', function: { name: 'web_search' } }, toUpstream),
    { type: 'function', function: { name: 'client_web_search' } },
  )
  assert.deepEqual(
    aliasToolChoice({ type: 'tool', name: 'web_search' }, toUpstream),
    { type: 'tool', name: 'client_web_search' },
  )
  assert.deepEqual(
    aliasToolChoice({ type: 'function', function: { name: 'fetch_content' } }, toUpstream),
    { type: 'function', function: { name: 'fetch_content' } },
  )
})


// --- createHonestJsonParser (smart-mode streaming JSON) ---------------------

import { createHonestJsonParser } from '../lib/tools.mjs'

function feedChunks(stream, step) {
  const p = createHonestJsonParser()
  let text = ''
  let pushText = ''
  const calls = []
  for (let i = 0; i < stream.length; i += step) {
    const r = p.push(stream.slice(i, i + step))
    text += r.text
    pushText += r.text
    calls.push(...r.calls)
  }
  const end = p.end()
  text += end.text
  calls.push(...end.calls)
  return { text, pushText, calls, end }
}

function forEachStep(stream, fn) {
  for (const step of [stream.length, 7, 1]) fn(feedChunks(stream, step), step)
}

test('honest parser streams plain Markdown out of push() before end()', () => {
  const stream = 'Here is a long plain Markdown answer.\n\nIt has several paragraphs, some **bold** text, and a list:\n\n- one\n- two\n- three\n\nAnd a final line of prose.'
  forEachStep(stream, ({ text, pushText, calls, end }, step) => {
    assert.equal(text, stream, `step=${step} verbatim`)
    assert.equal(calls.length, 0)
    assert.equal(end.dropped, undefined)
    assert.ok(pushText.length > stream.length / 2, `step=${step} most text must arrive from push(), got ${pushText.length}/${stream.length}`)
  })
})

test('honest parser keeps a Write call whose content contains fences intact', () => {
  const content = '# Demo\n```bash\nnpm i\n```\n'
  const json = JSON.stringify({ status: 'need_tool', calls: [{ name: 'Write', input: { file_path: 'README.md', content } }] })
  const stream = '```json\n' + json + '\n```\n'
  forEachStep(stream, ({ text, calls, end }, step) => {
    assert.equal(calls.length, 1, `step=${step} one call`)
    assert.equal(calls[0].name, 'Write')
    assert.equal(calls[0].arguments.content, content, `step=${step} content preserved exactly`)
    assert.equal(calls[0].arguments.file_path, 'README.md')
    assert.ok(!text.includes('need_tool'), `step=${step} no visible JSON`)
    assert.ok(!text.includes('"file_path"'), `step=${step} no raw JSON text`)
    assert.equal(end.dropped, undefined)
  })
})

test('honest parser emits prose before the tool block as text', () => {
  const json = JSON.stringify({ status: 'need_tool', calls: [{ name: 'Read', input: { file_path: '/tmp/a.txt' } }] })
  const stream = '我来写入文件。\n\n```json\n' + json + '\n```\n'
  forEachStep(stream, ({ text, calls }, step) => {
    assert.equal(text.trim(), '我来写入文件。', `step=${step} prose visible`)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'Read')
  })
})

test('honest parser passes a non-need_tool ```json config example through verbatim', () => {
  const stream = 'Use this config:\n\n```json\n{"editor":{"tabSize":2},"features":["a","b"]}\n```\n\nThat is all.'
  forEachStep(stream, ({ text, pushText, calls, end }, step) => {
    assert.equal(text, stream, `step=${step} verbatim`)
    assert.equal(calls.length, 0)
    assert.equal(end.dropped, undefined)
  })
})

test('honest parser streams a ```python block verbatim, never held', () => {
  const stream = 'Try this:\n\n```python\nprint("hi")\nfor i in range(3):\n    print(i)\n```\n\nDone.'
  forEachStep(stream, ({ text, pushText, calls, end }, step) => {
    assert.equal(text, stream, `step=${step} verbatim`)
    assert.equal(calls.length, 0)
    assert.equal(end.dropped, undefined)
    assert.ok(pushText.includes('print("hi")'), `step=${step} python body streams from push()`)
  })
})

test('honest parser drops a stream cut mid-block with incomplete JSON', () => {
  const stream = '```json\n{"status":"need_tool","calls":[{"name":"Write","input":{"file_path":"x","content":"abc'
  forEachStep(stream, ({ text, calls, end }, step) => {
    assert.equal(end.dropped, 'unterminated', `step=${step}`)
    assert.equal(end.droppedName, 'Write')
    assert.equal(calls.length, 0)
    assert.ok(!text.includes('need_tool'), `step=${step} no raw JSON in text`)
    assert.ok(!text.includes('"file_path"'), `step=${step} no partial JSON in text`)
  })
})

test('honest parser salvages a stream cut after complete JSON but before the closing fence', () => {
  const json = JSON.stringify({ status: 'need_tool', calls: [{ name: 'Write', input: { file_path: 'a.txt', content: 'hi' } }] })
  const stream = '```json\n' + json + '\n'
  forEachStep(stream, ({ calls, end }, step) => {
    assert.equal(end.dropped, undefined, `step=${step} no drop`)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'Write')
    assert.equal(calls[0].arguments.content, 'hi')
  })
})

test('honest parser handles a bare unfenced need_tool JSON reply', () => {
  const stream = JSON.stringify({ status: 'need_tool', calls: [{ name: 'Bash', input: { command: 'ls' } }] })
  forEachStep(stream, ({ text, calls }, step) => {
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].name, 'Bash')
    assert.equal(calls[0].arguments.command, 'ls')
    assert.ok(!text.includes('need_tool'), `step=${step} no raw JSON text`)
  })
})

test('honest parser emits two calls from one block', () => {
  const json = JSON.stringify({
    status: 'need_tool',
    calls: [
      { name: 'Read', input: { file_path: 'a.txt' } },
      { name: 'Read', input: { file_path: 'b.txt' } },
    ],
  })
  const stream = '```json\n' + json + '\n```\n'
  forEachStep(stream, ({ calls }, step) => {
    assert.equal(calls.length, 2, `step=${step}`)
    assert.equal(calls[0].arguments.file_path, 'a.txt')
    assert.equal(calls[1].arguments.file_path, 'b.txt')
  })
})

test('honest parser flushes a non-tool block that never meets its close instead of dropping it', () => {
  const stream = '示例：\n```\n{ echo "unbalanced\n```\n后面还有很重要的结论。'
  forEachStep(stream, ({ text, calls, end }, step) => {
    assert.equal(text, stream, `step=${step} full text verbatim`)
    assert.equal(end.dropped, undefined, `step=${step} no drop`)
    assert.equal(calls.length, 0)
  })
})


// --- repairInvalidEscapes + Windows paths ------------------------------------

import { repairInvalidEscapes, buildHonestJsonPrompt } from '../lib/tools.mjs'

test('JSON tool results retain the tail and report trimming at the frame budget', () => {
  const tail = 'end-of-tool-output'
  const rewrites = rewriteMessagesForHonestJson([
    { role: 'tool', name: 'Read', content: 'detail '.repeat(5000) + tail },
  ])
  assert.ok(rewrites[0].content.includes(tail))
  const stats = {}
  const text = renderDelta(rewrites, { maxBytes: 16000, stats })
  assert.ok(text.includes('Local CLI output for Read:'))
  assert.ok(text.includes(tail))
  assert.ok(text.includes('middle omitted to fit'))
  assert.ok(byteLen(text) <= 16000)
  assert.equal(stats.toolTruncated, true)
})

test('JSON prompt preserves a named tool choice without reintroducing XML tool instructions', () => {
  const prompt = buildHonestJsonPrompt([{ name: 'Read' }, { name: 'Bash' }], '', [], {
    toolChoice: { type: 'tool', name: 'Bash' },
  })
  assert.match(prompt, /request the "Bash" helper command in the need_tool block/)
  assert.doesNotMatch(prompt, /<tool_call>/)
})

const BS = String.fromCharCode(92)

test('repairInvalidEscapes doubles backslashes that start no valid escape', () => {
  const bad = `{"file_path": "D:${BS}Mimir${BS}package.json"}`
  assert.equal(JSON.parse(repairInvalidEscapes(bad)).file_path, `D:${BS}Mimir${BS}package.json`)
})

test('repairInvalidEscapes leaves valid escapes and valid JSON byte-identical', () => {
  const valid = `{"file_path": "D:${BS}${BS}Mimir", "other": "a${BS}n${BS}t${BS}"b${BS}u0041"}`
  assert.equal(repairInvalidEscapes(valid), valid, 'valid JSON never changes')
  assert.equal(JSON.parse(repairInvalidEscapes(valid)).file_path, `D:${BS}Mimir`)
})

test('repairInvalidEscapes repairs a bad unicode escape to a literal backslash', () => {
  const bad = `{"x": "a${BS}u12zz"}`
  assert.equal(JSON.parse(repairInvalidEscapes(bad)).x, `a${BS}u12zz`)
})

test('repairInvalidEscapes never touches text outside string literals', () => {
  const outside = `${BS}Mimir${BS}not-a-string {"x": 1}`
  assert.equal(repairInvalidEscapes(outside), outside)
})

test('honest parser recovers a need_tool call with a single-backslash Windows path', () => {
  const json = `{"status":"need_tool","calls":[{"name":"Read","input":{"file_path":"D:${BS}Mimir${BS}package.json"}}]}`
  const stream = '```json\n' + json + '\n```\n'
  forEachStep(stream, ({ text, calls }, step) => {
    assert.equal(calls.length, 1, `step=${step}`)
    assert.equal(calls[0].arguments.file_path, `D:${BS}Mimir${BS}package.json`, `step=${step} exact path`)
    assert.ok(!text.includes('need_tool'), `step=${step} nothing shown as text`)
  })
})

test('tag parser recovers a call with a single-backslash Windows path', () => {
  const json = `{"name":"Write","arguments":{"file_path":"D:${BS}proj${BS}a.txt","content":"x"}}`
  const stream = `<tool_call>${json}</tool_call>`
  const p = createToolCallParser()
  p.push(stream)
  const end = p.end()
  const calls = [...p.calls]
  calls.push(...end.calls)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.file_path, `D:${BS}proj${BS}a.txt`)
})

test('buildHonestJsonPrompt renders the cwd with forward slashes and the path rule', () => {
  const prompt = buildHonestJsonPrompt(
    [{ name: 'Read', description: 'read', parameters: { type: 'object' } }],
    `You are Claude Code.\nPrimary working directory: D:${BS}Mimir${BS}sub\nPlatform: win32`,
    [],
  )
  assert.ok(prompt.includes('Working directory: D:/Mimir/sub'), 'cwd forward slashes')
  assert.ok(!prompt.includes(`Working directory: D:${BS}Mimir`), 'no backslash cwd')
  assert.ok(prompt.includes('3. Inside the JSON, write file paths with forward slashes (e.g. "D:/project/src/app.ts"), never backslashes.'), 'rule 3 line')
})

test('byte-based prefs cap never splits a multibyte character', () => {
  const zh = '原则一二三四五六七八九十'
  const body = zh.repeat(2000) // ~ tens of KB of 3-byte chars
  const sys = 'Contents of /x/CLAUDE.md:\n\n' + body
  for (const budget of [1000, 1001, 1002, 12288]) {
    const prompt = buildHonestJsonPrompt([], sys, [], { prefsBudget: budget })
    assert.ok(!prompt.includes('�'), `budget=${budget} no replacement char`)
    const marker = prompt.split("User's personal preferences and instructions:\n")[1] ?? ''
    assert.ok(byteLen(marker.trimEnd()) <= budget, `budget=${budget} within byte budget`)
    // every char of the cut text is a full source char
    for (const ch of marker.trimEnd()) assert.ok(zh.includes(ch) || ch.trim() === '', `budget=${budget} whole chars`)
  }
})

test('honest prompt carries the client-persona line before the helper commands (#38)', () => {
  const prompt = buildHonestJsonPrompt([{ name: 'Read', description: 'd', parameters: { type: 'object' } }], '', [])
  const line = 'My local CLI is an agent app with its own name and persona.'
  assert.ok(prompt.includes(line), 'persona line present')
  assert.ok(prompt.includes('does not change who you are, your task, or your answer'), 'full sentence present')
  assert.ok(prompt.indexOf(line) < prompt.indexOf('Helper commands my local CLI supports'), 'appears before the helper commands section')
  assert.ok(prompt.indexOf(line) > prompt.indexOf('My local CLI checks whether'), 'appears after the intro line')
})

test('honest prompt tells the model to inspect the project instead of asking which codebase', () => {
  const prompt = buildHonestJsonPrompt(
    [{ name: 'Read', description: 'read', parameters: { type: 'object' } }],
    'You are Claude Code.\nPrimary working directory: /work/proj',
    [],
  )
  assert.ok(prompt.includes('use the helper commands to inspect the current contents'), 'proactive inspection line')
  assert.ok(prompt.includes('Do not ask me which codebase or files I mean'), 'no needless clarification')
  assert.ok(prompt.includes('instead of pasting the contents into the reply'), 'write with tools, not paste')
  assert.ok(prompt.includes('Working directory: /work/proj'), 'cwd still present')
  assert.ok(
    prompt.indexOf('How to use the helper commands') < prompt.indexOf('Helper commands my local CLI supports'),
    'guidance precedes the command list',
  )
  // No tools → no helper guidance (the prompt is a preferences carrier then).
  assert.ok(!buildHonestJsonPrompt([], '', []).includes('How to use the helper commands'))
})

test('json-mode parser takes a <tool_call> tag the model wrote anyway (#41)', () => {
  const feed = (p, s) => {
    let text = ''
    const calls = []
    for (const chunk of s.match(/[\s\S]{1,7}/g) ?? []) { const r = p.push(chunk); text += r.text; calls.push(...r.calls) }
    const t = p.end(); text += t.text; calls.push(...t.calls)
    return { text, calls, dropped: t.dropped }
  }
  const r = feed(createHonestJsonParser(), 'Checking now.\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, 'Read')
  assert.deepEqual(r.calls[0].arguments, { file_path: '/a' })
  assert.equal(r.text, 'Checking now.\n', 'the tag never reaches the client as text')
})

test('json-mode parser takes an inline need_tool object after prose (#43)', () => {
  const p = createHonestJsonParser()
  const body = 'Let me look.\n\n{"status": "need_tool", "calls": [{"name": "Bash", "input": {"command": "ls"}}]}\n'
  let text = ''
  const calls = []
  for (const chunk of body.match(/[\s\S]{1,5}/g)) { const r = p.push(chunk); text += r.text; calls.push(...r.calls) }
  const t = p.end(); text += t.text; calls.push(...t.calls)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: 'Bash', arguments: { command: 'ls' } })
  assert.equal(text.trim(), 'Let me look.')
})

test('json-mode parser leaves prose and doc examples alone', () => {
  const plain = 'I cannot use <tool_call> blocks directly.'
  const p = createHonestJsonParser()
  let text = ''
  for (const chunk of plain.match(/[\s\S]{1,4}/g)) text += p.push(chunk).text
  const t = p.end()
  assert.equal(text + t.text, plain)
  assert.equal(t.dropped, undefined)

  const doc = 'Write it like this:\n```json\n{"name":"NotATool","arguments":{}}\n```\n'
  const q = createHonestJsonParser({ isKnownTool: (n) => n === 'Read' })
  let docText = ''
  for (const chunk of doc.match(/[\s\S]{1,6}/g)) docText += q.push(chunk).text
  const qt = q.end()
  const all = docText + qt.text
  assert.equal(qt.calls.length, 0, 'unknown tool name is not a call')
  assert.ok(all.includes('NotATool'), 'the example survives as text')

  const known = '```json\n{"name":"Read","arguments":{"file_path":"/a"}}\n```'
  const s = createHonestJsonParser({ isKnownTool: (n) => n === 'Read' })
  let knownText = ''
  const knownCalls = []
  for (const chunk of known.match(/[\s\S]{1,6}/g)) { const r = s.push(chunk); knownText += r.text; knownCalls.push(...r.calls) }
  const st = s.end()
  knownCalls.push(...st.calls)
  assert.equal(knownCalls.length, 1, 'a known tool in a bare JSON block is a call')
  assert.equal(knownText + st.text, '')
})

test('json-mode parser leaves tool-call shapes inside a code fence as text (#43)', () => {
  const feed = (p, s) => {
    let text = ''
    const calls = []
    for (const chunk of s.match(/[\s\S]{1,5}/g) ?? []) { const r = p.push(chunk); text += r.text; calls.push(...r.calls) }
    const t = p.end(); text += t.text; calls.push(...t.calls)
    return { text, calls, dropped: t.dropped }
  }
  // a <tool_call> example inside an ```xml fence must not parse
  const xml = 'Here is how it looks:\n```xml\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>\n```\nDone.'
  const r1 = feed(createHonestJsonParser(), xml)
  assert.equal(r1.calls.length, 0, 'no call inside a code fence')
  assert.equal(r1.text, xml, 'the example streams out verbatim')
  assert.equal(r1.dropped, undefined)

  // an inline need_tool object inside a ```js fence must not parse either
  const js = 'Example:\n```js\nconst x = {"status":"need_tool","calls":[{"name":"Bash","input":{"command":"ls"}}]}\n```\nEnd.'
  const r2 = feed(createHonestJsonParser(), js)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, js)
  assert.equal(r2.dropped, undefined)

  // outside a fence the same shapes still parse (regression guard)
  const out = 'Reading.\n<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>'
  const r3 = feed(createHonestJsonParser(), out)
  assert.equal(r3.calls.length, 1)
  assert.equal(r3.calls[0].name, 'Read')
})

test('system-reminder with a task-notification renders as a background-task report (#47)', () => {
  const n = {
    role: 'user',
    content: '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><status>completed</status><result>REPORT</result></task-notification>\n</system-reminder>',
  }
  const out = rewriteMessagesForHonestJson([n], [n], (x) => x)
  const content = out[0].content
  assert.equal(typeof content, 'string')
  assert.ok(content.includes('Local CLI output for background task (completed):'), 'trusted tool-result wording')
  assert.ok(content.includes('REPORT'), 'the report body survives')
  assert.ok(!content.includes('system-reminder'), 'no reminder tag remains')
  assert.ok(!content.includes('task-notification'), 'no notification tag remains')
  assert.ok(!content.includes('SYSTEM NOTIFICATION'), 'the banner is dropped')
})

test('task-notification with id, summary and result renders all fields in order (#47)', () => {
  const n = {
    role: 'user',
    content: '<system-reminder><task-notification><task-id>agent_abc123</task-id><status>completed</status><summary>SHORT</summary><result>LONG</result></task-notification></system-reminder>',
  }
  const content = rewriteMessagesForHonestJson([n], [n], (x) => x)[0].content
  assert.ok(content.includes('background task agent_abc123 (completed):'), 'id and status in the heading')
  assert.ok(content.includes('SHORT'), 'summary present')
  assert.ok(content.includes('LONG'), 'result present')
  assert.ok(content.indexOf('SHORT') < content.indexOf('LONG'), 'summary before result')
})

test('two task-notifications in one reminder both render, in order (#47)', () => {
  const n = {
    role: 'user',
    content: '<system-reminder><task-notification><result>FIRST</result></task-notification><task-notification><result>SECOND</result></task-notification></system-reminder>',
  }
  const content = rewriteMessagesForHonestJson([n], [n], (x) => x)[0].content
  assert.ok(content.includes('FIRST') && content.includes('SECOND'), 'both render')
  assert.ok(content.indexOf('FIRST') < content.indexOf('SECOND'), 'in order')
})

test('reminder without a notification still strips; normal text survives (#47 regression)', () => {
  const n = { role: 'user', content: '<system-reminder>noise</system-reminder>hi' }
  const content = rewriteMessagesForHonestJson([n], [n], (x) => x)[0].content
  assert.equal(content, 'hi')
})

test('array content text parts render task-notifications the same way (#47)', () => {
  const n = {
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder><task-notification><status>completed</status><result>REPORT</result></task-notification></system-reminder>' }],
  }
  const out = rewriteMessagesForHonestJson([n], [n], (x) => x)
  const part = Array.isArray(out[0].content) ? out[0].content[0].text : out[0].content
  assert.ok(part.includes('Local CLI output for background task (completed):'))
  assert.ok(part.includes('REPORT'))
})

test('an overlong task-notification result is capped at 12000 chars (#47)', () => {
  const big = 'R'.repeat(13000)
  const n = {
    role: 'user',
    content: `<system-reminder><task-notification><result>${big}</result></task-notification></system-reminder>`,
  }
  const content = rewriteMessagesForHonestJson([n], [n], (x) => x)[0].content
  const body = content.split('\n```\n')[1] ?? ''
  assert.ok(!content.includes('R'.repeat(12001)), 'capped at 12000 chars')
  assert.ok(content.includes('R'.repeat(12000)), 'the first 12000 survive')
})
