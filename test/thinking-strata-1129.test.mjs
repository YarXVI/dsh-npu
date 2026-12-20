/** 1.9.129：代理默认 enable_thinking 注入回归 —— Strata 尊重自身 run config，不能把思考强制关掉 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { NpuSupervisor } from '../lib/supervisor.mjs'

test('1.9.129 Strata 静默请求不被代理注入 enable_thinking:false；非 Strata 仍默认 false；显式/think:false 优先', async () => {
  const seen = []
  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seen.push(JSON.parse(raw || '{}'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const sup = new NpuSupervisor({
    log: () => {},
    lazyLoad: () => ({ enabled: false }),
    slots: [
      { id: 's', backend: 'strata-cuda', model: 'strata-model', alias: 'strata-model', name: 'strata-model', routerModel: 'strata-upstream-model', think: true, port: upPort, ready: true, external: true, externalOwned: true },
      { id: 'l', backend: 'llamacpp-cuda', model: 'llama-model', alias: 'llama-model', name: 'llama-model', think: true, port: upPort, ready: true, proc: { exitCode: 0 } },
    ],
  })
  const strata = sup.slots.get('s')
  const llama = sup.slots.get('l')
  // newSlot 会把 ready 归一化回 false，测试里手动标记就绪并指向假上游
  strata.ready = true; strata.port = upPort
  llama.ready = true; llama.port = upPort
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
  const send = async (body) => {
    const before = seen.length
    const r = await fetch(`http://127.0.0.1:${frontPort}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const out = await r.text()
    assert.equal(r.status, 200, out)
    assert.equal(seen.length, before + 1, '上游应收到一次请求')
    return seen.at(-1)
  }
  try {
    // 1. Strata 静默：不补 false，交给 strata launch 的 thinking/effort 配置
    const b1 = await send({ model: 'strata-model', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(b1.model, 'strata-upstream-model', 'Strata routerModel 仍要改写')
    assert.equal(b1.chat_template_kwargs?.enable_thinking, undefined, 'Strata 静默请求不能被代理注入 enable_thinking:false')

    // 2. 非 Strata 静默：保持默认关闭思考（避免 Ling 等 200+空字符串）
    const b2 = await send({ model: 'llama-model', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(b2.chat_template_kwargs?.enable_thinking, false, '非 Strata 默认仍注入 false')

    // 3. Strata 显式顶层 true：搬进 kwargs true
    const b3 = await send({ model: 'strata-model', messages: [{ role: 'user', content: 'hi' }], enable_thinking: true })
    assert.equal(b3.chat_template_kwargs?.enable_thinking, true)

    // 4. Strata 显式 kwargs false：尊重调用方
    const b4 = await send({ model: 'strata-model', messages: [{ role: 'user', content: 'hi' }], chat_template_kwargs: { enable_thinking: false } })
    assert.equal(b4.chat_template_kwargs?.enable_thinking, false)

    // 5. Strata slot.think=false：即使调用方显式 true 也强制关闭
    strata.think = false
    const b5 = await send({ model: 'strata-model', messages: [{ role: 'user', content: 'hi' }], enable_thinking: true })
    assert.equal(b5.chat_template_kwargs?.enable_thinking, false, 'slot.think=false 仍强制关闭')
    strata.think = true

    // 6. 非 Strata 显式 kwargs true：保留调用方思考
    const b6 = await send({ model: 'llama-model', messages: [{ role: 'user', content: 'hi' }], chat_template_kwargs: { enable_thinking: true } })
    assert.equal(b6.chat_template_kwargs?.enable_thinking, true)
  } finally {
    sup._kill = () => {}
    await sup.dispose()
    front.closeAllConnections?.(); upstream.closeAllConnections?.()
    await new Promise((r) => front.close(r))
    await new Promise((r) => upstream.close(r))
  }
})
