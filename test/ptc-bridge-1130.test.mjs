/** 1.9.130：Strata/Qwen 直接输出原生 tool_call 时，adapter 主动桥接为 DSH PTC 的 run_code 调用 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAdapter, ptcToolNamesFromMessages, parseQwenToolCallContent, buildPtcRunCodeCall } from '../lib/adapter.mjs'

const SDK_TEXT = [
  '## Writing code for run_code',
  '',
  'Call tools as `await tools.name(args)` — quoted access for exotic names: `tools["my-tool"](args)`.',
  '',
  'Program-only SDK bindings:',
  '',
  '```ts',
  'interface ToolArgsMap {',
  '  /** Search the web */',
  '  web_search: {',
  '    queries: string[];',
  '  } & Record<string, JsonValue>;',
  '  web_fetch: {',
  '    url: string;',
  '  } & Record<string, JsonValue>;',
  '}',
  '```',
].join('\n')

const PTC_SYSTEM_MESSAGES = [
  { role: 'system', content: [{ type: 'text', text: SDK_TEXT }] },
  { role: 'user', content: [{ type: 'text', text: '查最新模型' }] },
]
const RUN_CODE_TOOL = [{
  name: 'run_code', description: 'Execute a TypeScript program',
  parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } }, required: ['code', 'description'] },
}]

function backend(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => handler(req, res, body ? JSON.parse(body) : {}))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}/v1` }))
  })
}
function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n')
  res.write('data: [DONE]\n\n')
  res.end()
}
async function collect(adapter, options) {
  const out = []
  for await (const chunk of adapter.stream(options)) out.push(chunk)
  return out
}
const MODELS = [{ id: 'qwen4-local', name: 'Qwen4 Local', contextWindow: 128000 }]
const RAW_XML = '<tool_call>\n<function=web_search>\n<parameter=queries>\n["2026年最新大语言模型 国内", "latest AI models 2026 international", "中国大模型最新进展 2026"]\n</parameter>\n</function>\n</tool_call>'

test('1.9.130 从 PTC SDK 文本提取真实工具白名单，排除未声明名字', () => {
  const names = ptcToolNamesFromMessages(PTC_SYSTEM_MESSAGES)
  assert.ok(names instanceof Set)
  assert.deepEqual([...names].sort(), ['web_fetch', 'web_search'])
  assert.equal(ptcToolNamesFromMessages([{ role: 'user', content: [{ type: 'text', text: SDK_TEXT }] }]) instanceof Set, true, '任意消息里的 SDK 段可提取')
  assert.equal(ptcToolNamesFromMessages([{ role: 'user', content: 'plain' }]), null)
  assert.equal(parseQwenToolCallContent(RAW_XML, new Set(['run_code'])), null, '未声明工具不得桥接')
  const parsed = parseQwenToolCallContent(RAW_XML, names)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].name, 'web_search')
  assert.deepEqual(parsed.calls[0].args, { queries: ['2026年最新大语言模型 国内', 'latest AI models 2026 international', '中国大模型最新进展 2026'] })
  const synth = buildPtcRunCodeCall(parsed.calls)
  assert.equal(synth.name, 'run_code')
  const args = JSON.parse(synth.arguments)
  assert.equal(args.code, 'return await tools["web_search"]({"queries":["2026年最新大语言模型 国内","latest AI models 2026 international","中国大模型最新进展 2026"]});')
  assert.match(args.description, /web_search/)
})

test('1.9.130 PTC SSE 流：Qwen 原生 web_search 被拦截并变成 run_code 工具调用（标签跨 chunk）', async () => {
  let reqBody = null
  const { srv, base } = await backend((req, res, body) => {
    reqBody = body
    sse(res, [
      { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
      { choices: [{ delta: { reasoning_content: '先想一想' }, finish_reason: null }] },
      { choices: [{ delta: { content: '<tool_' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'call>\n<function=web_search>\n<parameter=queries>\n["a", "b"]\n</parameter>\n</function>\n</tool_call>' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } },
    ])
  })
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, {
      provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL,
    })
    assert.ok(reqBody.tools.some((t) => t.function.name === 'run_code'), '请求仍只声明 PTC 的 run_code')
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === '先想一想'), '思考内容仍走 reasoning 块')
    const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(textDeltas, '', '被桥接的 Qwen 原生工具调用不能作为正文漏出')
    const toolStarts = chunks.filter((c) => c.type === 'block-start' && c.blockType === 'tool-call')
    assert.equal(toolStarts.length, 1, '应合成一个 run_code tool-call 块')
    const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block && c.block.type === 'tool-call')
    assert.ok(toolEnd)
    assert.equal(toolEnd.block.name, 'run_code')
    assert.match(toolEnd.block.id, /^call_ptc_/)
    const args = JSON.parse(toolEnd.block.arguments)
    assert.equal(args.code, 'return await tools["web_search"]({"queries":["a","b"]});')
    assert.match(args.description, /web_search/)
    assert.deepEqual(chunks.find((c) => c.type === 'usage').usage, { inputTokens: 100, outputTokens: 30, totalTokens: 130 })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } }, '桥接后的 finish 必须是 tool-calls')
  } finally { await new Promise((r) => srv.close(r)) }
})

test('1.9.130 正文前缀正常流式；白名单外或格式损坏的 tool_call 原文兜底，不吞答案', async () => {
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: '先查一下。' }, finish_reason: null }] },
    { choices: [{ delta: { content: '<tool_call>\n<function=web_search>\n<parameter=queries>\n["x"]\n</parameter>\n</function>\n</tool_call>' }, finish_reason: 'stop' }] },
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL })
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '先查一下。')
    assert.equal(chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').length, 1)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally { await new Promise((r) => srv.close(r)) }

  const bad = '<tool_call>\n<function=evil_tool>\n<parameter=x>\n1\n</parameter>\n</function>\n</tool_call>'
  const { srv: srv2, base: base2 } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: bad }, finish_reason: 'stop' }] },
  ]))
  try {
    const a = createAdapter({ baseURL: base2, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL })
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), bad, '未声明工具必须原文保留')
    assert.equal(chunks.some((c) => c.block?.type === 'tool-call'), false)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally { await new Promise((r) => srv2.close(r)) }
})

test('PTC 补丁：修复 Qwen4 结构化 tool_calls（直调 SDK 工具 / run_code 错参数键 / 代码围栏 / 缺 tools. 与 await/return）', async () => {
  const { repairPtcCode, normalizePtcToolCall } = await import('../lib/adapter.mjs')
  const allowed = new Set(['web_search', 'web_fetch', 'read-file'])

  // 1. repairPtcCode 各项修复
  assert.equal(
    repairPtcCode('```ts\nweb_search({ queries: ["qwen4"] })\n```', allowed),
    'return await tools.web_search({ queries: ["qwen4"] });'
  )
  assert.equal(
    repairPtcCode('const r = tools.call("web_search", { queries: ["a"] });\nreturn r;', allowed),
    'const r = await tools.web_search({ queries: ["a"] });\nreturn r;'
  )
  assert.equal(
    repairPtcCode('const r = call_tool("read-file", { path: "a.txt" });\nreturn r;', allowed),
    'const r = await tools["read-file"]({ path: "a.txt" });\nreturn r;'
  )

  // 2. normalizePtcToolCall：直调 SDK 工具名 → 包装成 run_code
  const direct = normalizePtcToolCall({ id: 'c1', name: 'tools.web_search', arguments: '{"queries":["hi"]}' }, allowed)
  assert.equal(direct.name, 'run_code')
  assert.equal(JSON.parse(direct.arguments).code, 'return await tools["web_search"]({"queries":["hi"]});')

  // 3. normalizePtcToolCall：run_code 错参数键（script）+ 缺 description + 围栏代码
  const wrongKey = normalizePtcToolCall({
    id: 'c2',
    name: 'run_code',
    arguments: JSON.stringify({ script: '```js\nweb_fetch({ url: "https://example.com" })\n```' }),
  }, allowed)
  assert.equal(wrongKey.name, 'run_code')
  const wrongKeyArgs = JSON.parse(wrongKey.arguments)
  assert.equal(wrongKeyArgs.code, 'return await tools.web_fetch({ url: "https://example.com" });')
  assert.ok(wrongKeyArgs.description.length > 0)

  // 4. SSE 流式结构化 tool_call 修复 + 请求侧 PTC 系统提示注入
  let capturedReq = null
  const { srv, base } = await backend((req, res, body) => {
    capturedReq = body
    sse(res, [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_q4', type: 'function', function: { name: 'web_search', arguments: '{"queries":' } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '["strata"]}' } }] }, finish_reason: 'tool_calls' }] },
    ])
  })
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL })
    assert.ok(capturedReq.messages.some((m) => m.role === 'system' && String(m.content).includes('[PTC 调用规范]')), '应注入请求侧 PTC 调用规范提示')
    const tcEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    assert.ok(tcEnd)
    assert.equal(tcEnd.block.name, 'run_code')
    assert.equal(JSON.parse(tcEnd.block.arguments).code, 'return await tools["web_search"]({"queries":["strata"]});')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally { await new Promise((r) => srv.close(r)) }
})

test('PTC 补丁：宽容解析 Qwen4 畸形文本调用（裸 function、JSON 体、缺闭合标签、围栏 tools.xxx）且不误伤普通代码块', async () => {
  const allowed = new Set(['web_search', 'web_fetch'])

  // 1. <function=tools.web_search> 内直接放 JSON + 缺 </tool_call>
  const p1 = parseQwenToolCallContent('<tool_call>\n<function=tools.web_search>{"queries":["a"]}</function>', allowed)
  assert.ok(p1)
  assert.equal(p1.calls[0].name, 'web_search')
  assert.deepEqual(p1.calls[0].args, { queries: ['a'] })

  // 2. 裸 <function=web_search> 无 <tool_call> 外壳
  const p2 = parseQwenToolCallContent('<function=web_search><parameter=queries>["b"]</parameter></function>', allowed)
  assert.ok(p2)
  assert.equal(p2.calls[0].name, 'web_search')
  assert.deepEqual(p2.calls[0].args, { queries: ['b'] })

  // 3. 围栏内显式调用白名单 tools.web_search → 桥接为 run_code
  const p3 = parseQwenToolCallContent('```ts\nawait tools.web_search({ queries: ["c"] })\n```', allowed)
  assert.ok(p3)
  assert.equal(p3.calls[0].name, 'run_code')
  assert.equal(p3.calls[0].args.code, 'return await tools.web_search({ queries: ["c"] });')

  // 4. 普通说明代码块不得误桥接
  const normal = parseQwenToolCallContent('这是一个示例：\n```js\nconsole.log("hello")\n```', allowed)
  assert.equal(normal, null)

  // 5. 白名单抽取支持 4 空格缩进与类型别名
  const altSdk = 'interface ToolArgsMap {\n    web_search: SearchArgs;\n    "my-tool": {\n      nestedField: string;\n    };\n}\n'
  const names = ptcToolNamesFromMessages([{ role: 'system', content: altSdk }])
  assert.deepEqual([...names].sort(), ['my-tool', 'web_search'])
})

test('PTC 回归：ToolArgsMap 内含 https:// URL 不破坏深度计数；普通/非JS代码块实时流式不卡顿', async () => {
  const urlSdk = [
    'interface ToolArgsMap {',
    '  web_fetch: {',
    '    url: string; // e.g. "https://example.com/{id}"',
    '  };',
    '  read_file: {',
    '    path: string;',
    '  };',
    '}',
  ].join('\n')
  const names = ptcToolNamesFromMessages([{ role: 'system', content: urlSdk }])
  assert.ok(names instanceof Set)
  assert.deepEqual([...names].sort(), ['read_file', 'web_fetch'])

  // 非 JS 代码块（python）在收到换行后立刻放出，不拖到 EOF
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: '示例：\n```python\n' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'print("hello")\n```\n结束' }, finish_reason: 'stop' }] },
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL })
    const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
    assert.ok(textDeltas.length >= 2, '非 JS 代码块应分片流式发出而非 EOF 一次性吐出')
    assert.equal(textDeltas.join(''), '示例：\n```python\nprint("hello")\n```\n结束')
    assert.equal(chunks.some((c) => c.block?.type === 'tool-call'), false)
  } finally { await new Promise((r) => srv.close(r)) }

  // 超过 120 字正文后的普通代码块直接流式透传
  const longProse = '这是一段超过一百二十个字符的技术说明文本。'.repeat(7)
  const { srv: srv2, base: base2 } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: longProse }, finish_reason: null }] },
    { choices: [{ delta: { content: '\n```js\nconsole.log(1)\n```' }, finish_reason: 'stop' }] },
  ]))
  try {
    const a = createAdapter({ baseURL: base2, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen4-local', messages: PTC_SYSTEM_MESSAGES, tools: RUN_CODE_TOOL })
    const full = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(full, longProse + '\n```js\nconsole.log(1)\n```')
    assert.equal(chunks.some((c) => c.block?.type === 'tool-call'), false)
  } finally { await new Promise((r) => srv2.close(r)) }
})
