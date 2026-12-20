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
