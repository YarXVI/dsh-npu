import { test } from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import { createAdapter, splitThinkContent } from '../lib/adapter.mjs'

/** 起一个假的后端，按给定脚本回 SSE */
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

const MODELS = [{ id: 'qwen3.5:0.8b', name: 'Qwen', contextWindow: 8192 }]

test('纯文本流：block-start → text-delta → block-end → usage → finish', async () => {
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: '你' }, finish_reason: null }] },
    { choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })

    assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
    assert.deepEqual(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text), ['你', '好'])
    assert.deepEqual(chunks.find((c) => c.type === 'block-end'), { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } })
    assert.deepEqual(chunks.find((c) => c.type === 'usage').usage, { inputTokens: 5, outputTokens: 2, totalTokens: 7 })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally { await new Promise((r) => srv.close(r)) }
})

test('思维链走 reasoning 块，正文走 text 块：连续 0-based 索引且先 block-end 再开下一块', async () => {
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { reasoning_content: '想一想' }, finish_reason: null }] },
    { choices: [{ delta: { content: '答' }, finish_reason: 'stop' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    const starts = chunks.filter((c) => c.type === 'block-start')
    assert.deepEqual(starts.map((s) => [s.index, s.blockType]), [[0, 'reasoning'], [1, 'text']])
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.index === 0 && c.text === '想一想'))
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.index === 1 && c.text === '答'))
    const rEndIdx = chunks.findIndex((c) => c.type === 'block-end' && c.index === 0)
    const tStartIdx = chunks.findIndex((c) => c.type === 'block-start' && c.index === 1)
    assert.ok(rEndIdx >= 0 && tStartIdx > rEndIdx, 'reasoning 的 block-end 必须早于 text 的 block-start')
    assert.deepEqual(chunks[rEndIdx], { type: 'block-end', index: 0, block: { type: 'reasoning', text: '想一想' } })
  } finally { await new Promise((r) => srv.close(r)) }
})

test('思维链兼容 delta.reasoning 与 message.reasoning，并保证块顺序与连续索引', async () => {
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { reasoning: 'A' }, finish_reason: null }] },
    { choices: [{ delta: { reasoning: 'B' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'OK' }, finish_reason: null }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'fn', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    const starts = chunks.filter((c) => c.type === 'block-start')
    assert.deepEqual(starts.map((s) => [s.index, s.blockType]), [[0, 'reasoning'], [1, 'text'], [2, 'tool-call']])
    const rEnd = chunks.findIndex((c) => c.type === 'block-end' && c.index === 0)
    const tStart = chunks.findIndex((c) => c.type === 'block-start' && c.index === 1)
    const tEnd = chunks.findIndex((c) => c.type === 'block-end' && c.index === 1)
    const tcStart = chunks.findIndex((c) => c.type === 'block-start' && c.index === 2)
    assert.ok(rEnd < tStart && tEnd < tcStart, '每块必须在下一块开始前关闭')
  } finally { await new Promise((r) => srv.close(r)) }

  const { srv: srvJson, base: baseJson } = await backend((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{
        message: {
          reasoning: '思考',
          content: '正文',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{"a":1}' } }]
        },
        finish_reason: 'tool_calls'
      }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
    }))
  })
  try {
    const a = createAdapter({ baseURL: baseJson, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    assert.deepEqual(
      chunks.filter((c) => c.type === 'block-start').map((s) => [s.index, s.blockType]),
      [[0, 'reasoning'], [1, 'text'], [2, 'tool-call']]
    )
    const rEnd = chunks.findIndex((c) => c.type === 'block-end' && c.index === 0)
    const tStart = chunks.findIndex((c) => c.type === 'block-start' && c.index === 1)
    assert.ok(rEnd < tStart)
  } finally { await new Promise((r) => srvJson.close(r)) }
})

test('<think> 兜底拆分：跨 chunk 标签边界、无双拆、不误拆孤立标签、不破坏 PTC 桥', async () => {
  // 纯函数校验
  assert.deepEqual(splitThinkContent('<think>想</think>\n\n答'), [
    { type: 'reasoning', text: '想' },
    { type: 'text', text: '答' }
  ])
  assert.deepEqual(splitThinkContent('解释一下 <think> 标签的用途'), [
    { type: 'text', text: '解释一下 <think> 标签的用途' }
  ])
  assert.deepEqual(splitThinkContent('  <think>截断在思考中'), [
    { type: 'reasoning', text: '截断在思考中' }
  ])

  // SSE 跨 chunk 拆分
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: '<th' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'ink>一步' }, finish_reason: null }] },
    { choices: [{ delta: { content: '步想</thi' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'nk>\n\n答案' }, finish_reason: 'stop' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    assert.deepEqual(
      chunks.filter((c) => c.type === 'block-start').map((s) => [s.index, s.blockType]),
      [[0, 'reasoning'], [1, 'text']]
    )
    assert.equal(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''), '一步步想')
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '答案')
    assert.ok(chunks.findIndex((c) => c.type === 'block-end' && c.index === 0) < chunks.findIndex((c) => c.type === 'block-start' && c.index === 1))
  } finally { await new Promise((r) => srv.close(r)) }

  // 已有结构化 reasoning_content 时，content 里的 <think> 字面量不被二次拆分
  const { srv: srv2, base: base2 } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { reasoning_content: '真思考' }, finish_reason: null }] },
    { choices: [{ delta: { content: '示例：<think>hi</think>' }, finish_reason: 'stop' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base2, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    assert.equal(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''), '真思考')
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '示例：<think>hi</think>')
  } finally { await new Promise((r) => srv2.close(r)) }

  // <think> 内的 <tool_call> 留在思维链里，</think> 后的 <tool_call> 正常桥接为 run_code
  const sdk = '## Writing code for run_code\n\n```ts\ninterface ToolArgsMap {\n  web_search: { queries: string[] };\n}\n```'
  const { srv: srv3, base: base3 } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: '<think>草稿 <tool_call><function=web_search><parameter=queries>["fake"]</parameter></function></tool_call></think>\n<tool_' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'call>\n<function=web_search>\n<parameter=queries>\n["real"]\n</parameter>\n</function>\n</tool_call>' }, finish_reason: 'stop' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base3, models: MODELS })
    const chunks = await collect(a, {
      provider: 'npu-local',
      model: 'qwen3.5:0.8b',
      messages: [{ role: 'system', content: [{ type: 'text', text: sdk }] }],
      tools: [{ name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } }]
    })
    assert.deepEqual(
      chunks.filter((c) => c.type === 'block-start').map((s) => [s.index, s.blockType]),
      [[0, 'reasoning'], [1, 'tool-call']]
    )
    assert.match(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''), /fake/)
    const tcEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    assert.ok(tcEnd)
    assert.match(tcEnd.block.arguments, /real/)
    assert.doesNotMatch(tcEnd.block.arguments, /fake/)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  } finally { await new Promise((r) => srv3.close(r)) }
})

test('finish_reason=length 映射成 max-tokens', async () => {
  const { srv, base } = await backend((req, res) => sse(res, [
    { choices: [{ delta: { content: 'a' }, finish_reason: 'length' }] }
  ]))
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
  } finally { await new Promise((r) => srv.close(r)) }
})

test('后端回 JSON（不流式）也能出块', async () => {
  const { srv, base } = await backend((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '整段' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }))
  })
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    const chunks = await collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] })
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === '整段'))
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally { await new Promise((r) => srv.close(r)) }
})

test('HTTP 错误会抛出带状态码的错误', async () => {
  const { srv, base } = await backend((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end('{"error":{"message":"模型没起来"}}')
  })
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    await assert.rejects(() => collect(a, { provider: 'npu-local', model: 'qwen3.5:0.8b', messages: [] }), /503/)
  } finally { await new Promise((r) => srv.close(r)) }
})

test('listModels / resolveModel 用配置里的元数据', async () => {
  const a = createAdapter({ baseURL: 'http://127.0.0.1:1/v1', models: [{ id: 'hy-mt2-flash:1.8b', name: 'Hy-MT2', contextWindow: 1024 }] })
  assert.deepEqual(await a.listModels('npu-local'), [
    { provider: 'npu-local', id: 'hy-mt2-flash:1.8b', name: 'Hy-MT2', inputModalities: ['text'] }
  ])
  const info = await a.resolveModel('npu-local', 'hy-mt2-flash:1.8b')
  assert.equal(info.context.contextWindow, 1024)
})

test('toOpenAIMessages：仅保留当前轮（最后一条 user 之后）assistant 的 reasoning_content', async () => {
  let seenBody = null
  const { srv, base } = await backend((req, res, body) => {
    seenBody = body
    sse(res, [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  })
  try {
    const a = createAdapter({ baseURL: base, models: MODELS })
    await collect(a, {
      provider: 'npu-local',
      model: 'qwen3.5:0.8b',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q1' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'old-thought' }, { type: 'text', text: 'a1' }] },
        { role: 'user', content: [{ type: 'text', text: 'q2' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'step1-thought' }, { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'file-content' }] },
      ],
    })
    assert.ok(seenBody && Array.isArray(seenBody.messages))
    const oldAssistant = seenBody.messages[1]
    const curAssistant = seenBody.messages[3]
    assert.equal(oldAssistant.role, 'assistant')
    assert.equal(oldAssistant.reasoning_content, undefined, '历史轮次的 reasoning_content 应省略')
    assert.equal(curAssistant.role, 'assistant')
    assert.equal(curAssistant.reasoning_content, 'step1-thought', '当前轮工具调用步骤应保留 reasoning_content')
  } finally { await new Promise((r) => srv.close(r)) }
})
