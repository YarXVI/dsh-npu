/**
 * 方案 A（2026-12-23）：DSH 思考强度契约。
 *
 * 现场：Qwen4 在 DSH 会话窗口不显示思维链。
 * 根因：adapter 在槽位 think:true 时不发任何 thinking 字段，插件代理 `_forward` 又把
 * 「调用方没表态」的非 Strata 槽位默认注入 chat_template_kwargs.enable_thinking=false。
 *
 * 修复：provider 按槽位声明 reasoning 元数据（off / on，默认 on），adapter 把
 * options.reasoningEffort 映射成 chat_template_kwargs.enable_thinking；请求因此带上显式
 * 开关，代理走「尊重调用方」分支。标题生成等宿主调用取 efforts[0]='off' 不思考。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { providerModels } from '../lib/provider.mjs'
import { createAdapter, enableThinkingFor } from '../lib/adapter.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const GGUF = 'qwen4-test.gguf'

/* ------------------------------------------------------------------ provider */

test('推理元数据：llamacpp 对话槽位声明 off/on，默认 on，且 efforts 从低到高', () => {
  const models = providerModels({
    slots: [
      { id: 'chat-llamacpp', role: 'chat', backend: 'llamacpp', model: GGUF, enabled: true, llm: true, name: 'chat', think: true },
    ],
  })
  assert.equal(models.length, 1)
  const r = models[0].reasoning
  assert.ok(r, '应声明 reasoning 元数据')
  assert.deepEqual(r.efforts.map((e) => e.id), ['off', 'on'], 'efforts 必须从最省到最强，标题生成取 efforts[0]')
  assert.equal(r.defaultEffort, 'on', 'think:true 的显式语义：默认开启思考')
  assert.ok(r.efforts.every((e) => typeof e.name === 'string' && e.name.length > 0))
})

test('推理元数据：llama.cpp 各变体都声明；缺省 think 视为 true', () => {
  for (const backend of ['llamacpp', 'llamacpp-cuda', 'llamacpp-vulkan', 'llamacpp-rocm']) {
    const [m] = providerModels({ slots: [{ id: 'c', role: 'chat', backend, model: GGUF, enabled: true, llm: true }] })
    assert.equal(m.reasoning?.defaultEffort, 'on', `${backend} 应默认开启思考`)
  }
})

test('推理元数据：think:false / Strata / FLM 都不声明（不给无效开关）', () => {
  const [off] = providerModels({ slots: [{ id: 'c', role: 'chat', backend: 'llamacpp-cuda', model: GGUF, enabled: true, llm: true, think: false }] })
  assert.equal(off.reasoning, undefined, 'think:false 的槽位代理强制关闭，声明 on 会误导')

  const [strata] = providerModels({ slots: [{ id: 's', role: 'chat', backend: 'strata-cuda', model: 'D:\\strata\\qwen4', enabled: true, llm: true, think: true }] })
  assert.equal(strata.reasoning, undefined, 'Strata 思考由 --thinking 预设决定，保持 1.9.129 的放行语义')

  const [flm] = providerModels({ slots: [{ id: 'f', role: 'chat', backend: 'flm', model: 'qwen3.5:0.8b', enabled: true, llm: true }] })
  assert.equal(flm.reasoning, undefined, 'FLM 不保证认 enable_thinking，不能声明')
})

/* ------------------------------------------------------------------- adapter */

test('enableThinkingFor：off→false、on→true、未传用默认档、未知档回落默认', () => {
  const meta = { reasoning: { efforts: [{ id: 'off' }, { id: 'on' }], defaultEffort: 'on' } }
  assert.equal(enableThinkingFor(meta, 'off'), false)
  assert.equal(enableThinkingFor(meta, 'on'), true)
  assert.equal(enableThinkingFor(meta, undefined), true, 'DSH 未物化默认值时也按槽位默认开思考')
  assert.equal(enableThinkingFor(meta, 'high'), true, '未知档位不臆造，回落到声明默认')
  assert.equal(enableThinkingFor({}, 'on'), undefined, '无元数据的模型不发开关')
})

test('resolveModel 带回 reasoning 元数据，且 listModels 不受污染', async () => {
  const models = providerModels({
    slots: [{ id: 'chat', role: 'chat', backend: 'llamacpp-cuda', model: GGUF, enabled: true, llm: true, think: true }],
  })
  const a = createAdapter({ baseURL: 'http://127.0.0.1:1/v1', models })
  const resolved = await a.resolveModel('npu-local', GGUF)
  assert.deepEqual(resolved.reasoning.efforts.map((e) => e.id), ['off', 'on'])
  assert.equal(resolved.reasoning.defaultEffort, 'on')
  // 返回的是拷贝：改返回值不能影响 adapter 内部模型
  resolved.reasoning.efforts[0].name = 'x'
  const again = await a.resolveModel('npu-local', GGUF)
  assert.notEqual(again.reasoning.efforts[0].name, 'x')
  const listed = await a.listModels('npu-local')
  assert.equal(listed.length, 1)
})

/* ----------------------------------------------------------- adapter 请求体 */

function captureBackend() {
  const seen = []
  const srv = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seen.push(JSON.parse(raw || '{}'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    })
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    srv, seen, base: `http://127.0.0.1:${srv.address().port}/v1`,
  })))
}

async function drain(iter) { const out = []; for await (const c of iter) out.push(c); return out }

test('adapter 请求体：默认发 enable_thinking:true；off 发 false；on 发 true', async () => {
  const { srv, seen, base } = await captureBackend()
  try {
    const models = providerModels({
      slots: [{ id: 'chat', role: 'chat', backend: 'llamacpp-cuda', model: GGUF, enabled: true, llm: true, think: true }],
    })
    const a = createAdapter({ baseURL: base, models })
    const send = (reasoningEffort) => drain(a.stream({
      provider: 'npu-local', model: GGUF, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }))
    await send(undefined)
    assert.equal(seen.at(-1).chat_template_kwargs.enable_thinking, true, 'DSH 未指定档位时按槽位默认开思考')
    await send('off')
    assert.equal(seen.at(-1).chat_template_kwargs.enable_thinking, false)
    await send('on')
    assert.equal(seen.at(-1).chat_template_kwargs.enable_thinking, true)
  } finally { await new Promise((r) => srv.close(r)) }
})

test('adapter 请求体：extraBody 的其它 chat_template_kwargs 保留，思考开关按档位覆盖', async () => {
  const { srv, seen, base } = await captureBackend()
  try {
    const models = providerModels({
      slots: [{
        id: 'chat', role: 'chat', backend: 'llamacpp-cuda', model: GGUF, enabled: true, llm: true, think: true,
        extraBody: { chat_template_kwargs: { enable_thinking: true, foo: 'bar' }, top_k: 20 },
      }],
    })
    const a = createAdapter({ baseURL: base, models })
    await drain(a.stream({ provider: 'npu-local', model: GGUF, reasoningEffort: 'off', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
    const body = seen.at(-1)
    assert.equal(body.chat_template_kwargs.foo, 'bar', 'extraBody 的其它模板参数不能被吃掉')
    assert.equal(body.chat_template_kwargs.enable_thinking, false, '显式档位覆盖 extraBody 里的静态值')
    assert.equal(body.top_k, 20)
  } finally { await new Promise((r) => srv.close(r)) }
})

test('adapter 请求体：无 reasoning 元数据的模型（Strata/FLM）不发 enable_thinking', async () => {
  const { srv, seen, base } = await captureBackend()
  try {
    const a = createAdapter({ baseURL: base, models: [{ id: 'strata-model', name: 'strata-model', contextWindow: 8192 }] })
    await drain(a.stream({ provider: 'npu-local', model: 'strata-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
    assert.equal(seen.at(-1).chat_template_kwargs, undefined, 'Strata 未表态请求必须原样放行，交给 --thinking 预设')
  } finally { await new Promise((r) => srv.close(r)) }
})

/* ------------------------------------------------- 端到端：adapter → 代理 → 上游 */

test('端到端：DSH 静默请求经 adapter + 代理后，上游实际收到 enable_thinking:true（Qwen4 思维链恢复）', async () => {
  const seen = []
  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seen.push(JSON.parse(raw || '{}'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { reasoning_content: '先想', content: '再答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 },
      }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const slotDef = { id: 'chat', role: 'chat', backend: 'llamacpp-cuda', model: GGUF, alias: GGUF, name: GGUF, think: true }
  const sup = new NpuSupervisor({
    log: () => {},
    lazyLoad: () => ({ enabled: false }),
    slots: [{ ...slotDef, enabled: true, llm: true, port: upPort, ready: true, proc: { exitCode: 0 } }],
  })
  const slot = sup.slots.get('chat')
  slot.ready = true; slot.port = upPort
  const front = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {}
      sup._forward(req, res, body, chunks).catch((e) => { if (!res.headersSent) { res.writeHead(500); res.end(String(e && e.stack || e)) } else { try { res.destroy() } catch {} } })
    })
  })
  await new Promise((r) => front.listen(0, '127.0.0.1', r))
  const frontPort = front.address().port
  try {
    const models = providerModels({ slots: [{ ...slotDef, enabled: true, llm: true }] })
    const a = createAdapter({ baseURL: `http://127.0.0.1:${frontPort}/v1`, models })

    // 1. DSH 对话（未手动选档位；DSH 会物化 defaultEffort='on'，这里同时测未传的兜底）
    const chunks = await drain(a.stream({ provider: 'npu-local', model: GGUF, messages: [{ role: 'user', content: [{ type: 'text', text: '9.11 vs 9.9' }] }] }))
    assert.equal(seen.at(-1).chat_template_kwargs?.enable_thinking, true, '代理不能再把它压成 false')
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === '先想'), 'reasoning 块应到达宿主')
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === '再答'))

    // 2. 标题生成等宿主调用显式取 efforts[0]='off' → 上游关思考，代理尊重调用方
    await drain(a.stream({ provider: 'npu-local', model: GGUF, reasoningEffort: 'off', messages: [{ role: 'user', content: [{ type: 'text', text: '标题' }] }] }))
    assert.equal(seen.at(-1).chat_template_kwargs?.enable_thinking, false, '显式 off 不能被代理覆盖成 true')
  } finally {
    sup._kill = () => {}
    await sup.dispose()
    front.closeAllConnections?.(); upstream.closeAllConnections?.()
    await new Promise((r) => front.close(r))
    await new Promise((r) => upstream.close(r))
  }
})
