/**
 * 1.9.70：面板「常驻 ON/OFF」按钮（真实 client.js + vm 渲染工装）。
 *
 * 用户要求：「运行状态卡片这个位置加个按钮『常驻 ON』『常驻 OFF』，默认常驻 OFF，
 * 点击后切换为常驻 ON；开启常驻 ON 的模型不会自动卸载」。
 *
 * 断言的是面板真实行为：
 *   1. 默认显示「常驻 OFF」，aria-pressed=false
 *   2. 后端透出 keepLoaded=true 时显示「常驻 ON」，aria-pressed=true
 *   3. 运行态缺字段时回退到 config.slots[i].keepLoaded（老后端不至于永远停在 OFF）
 *   4. 点一次发 POST slot/keep，body 带 id 与相反的 on 值、带 CSRF 头、不带 confirm
 *   5. 中间态（switching）时禁用
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, text, byTestId, writes } from './client-harness.mjs'

function withSlots(over = {}) {
  const f = fixture()
  f.config.slots = [
    { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/chat.gguf', alias: 'chat', keepLoaded: false },
    { id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/mem.gguf', alias: 'memory', keepLoaded: true },
  ]
  f.runtime.slots = [
    { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/chat.gguf', ready: false, running: false, port: 0, keepLoaded: false },
    { id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/m/mem.gguf', ready: true, running: true, port: 52640, keepLoaded: true },
  ]
  return Object.assign({}, f, over)
}

async function boot(f) {
  const app = harness(() => response(f))
  await flush()
  app.render()
  return app
}

const bodyOf = (call) => JSON.parse(call.options.body || '{}')

test('1.9.70 默认常驻 OFF：显示「常驻 OFF」且 aria-pressed=false', async () => {
  const app = await boot(withSlots())
  const pin = byTestId(app, 'dnp-slot-pin-chat-llamacpp-cuda')
  assert.ok(pin, '每个槽位行都要有常驻按钮（testid dnp-slot-pin-<id>）')
  assert.equal(text(pin).trim(), '常驻 OFF')
  assert.equal(pin.props['aria-pressed'], false)
  app.dispose()
})

test('1.9.70 后端透出 keepLoaded=true 时显示「常驻 ON」，aria-pressed=true', async () => {
  const app = await boot(withSlots())
  const pin = byTestId(app, 'dnp-slot-pin-memory-llamacpp-cuda')
  assert.equal(text(pin).trim(), '常驻 ON')
  assert.equal(pin.props['aria-pressed'], true)
  app.dispose()
})

test('1.9.70 运行态没这个字段时回退到 config 的持久值（老后端不能永远停在 OFF）', async () => {
  const f = withSlots()
  for (const s of f.runtime.slots) delete s.keepLoaded
  const app = await boot(f)
  assert.equal(text(byTestId(app, 'dnp-slot-pin-chat-llamacpp-cuda')).trim(), '常驻 OFF')
  assert.equal(text(byTestId(app, 'dnp-slot-pin-memory-llamacpp-cuda')).trim(), '常驻 ON',
    'config.slots 里 keepLoaded:true 时按钮必须显示 ON')
  app.dispose()
})

test('1.9.70 点「常驻 OFF」→ POST slot/keep，body 带 id 与 on:true', async () => {
  const app = await boot(withSlots())
  byTestId(app, 'dnp-slot-pin-chat-llamacpp-cuda').props.onClick()
  await flush()
  const post = writes(app).find((c) => String(c.url).includes('/slot/keep'))
  assert.ok(post, '点击必须发出 POST slot/keep')
  assert.equal(post.options.headers['x-dsh-npu-csrf'], 'test-csrf', '写请求必须带 CSRF 头')
  const body = bodyOf(post)
  assert.equal(body.id, 'chat-llamacpp-cuda')
  assert.equal(body.on, true, '当前是 OFF，点一下应该请求 ON')
  assert.equal(body.confirm, undefined, '常驻不是破坏性操作，不该带 confirm')
  app.dispose()
})

test('1.9.70 点「常驻 ON」→ 请求 on:false（取消常驻）', async () => {
  const app = await boot(withSlots())
  byTestId(app, 'dnp-slot-pin-memory-llamacpp-cuda').props.onClick()
  await flush()
  const post = writes(app).find((c) => String(c.url).includes('/slot/keep'))
  assert.ok(post, '点击必须发出 POST slot/keep')
  assert.equal(bodyOf(post).on, false, '当前是 ON，点一下应该请求 OFF')
  app.dispose()
})

test('1.9.70 中间态（switching）时按钮禁用（perform 会静默 return，不禁用就是点了没反应）', async () => {
  const f = withSlots()
  f.runtime.switching = true
  const app = await boot(f)
  assert.equal(byTestId(app, 'dnp-slot-pin-chat-llamacpp-cuda').props.disabled, true)
  app.dispose()
})
