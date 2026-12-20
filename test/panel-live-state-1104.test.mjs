/**
 * 1.9.104：面板运行状态必须说真话（用户：「别点击运行实际没运行，或者已经掉了
 * 但还显示运行中，实际没有模型加载但前端还显示模型加载绿灯」）。
 *
 * 后端现在每 2 秒问一次 router 的 /v1/models，槽位带上 loadState：
 *   loaded / loading / unloaded / unknown
 * 这里验证前端按 loadState 分档渲染，而不是只看 ready 缓存。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, fixture, response, byTestId, text, flush } from './client-harness.mjs'

const SLOT = {
  id: 'chat', role: 'chat', backend: 'llamacpp-cuda', model: 'D:/m/chat.gguf',
  enabled: true, starting: false, busy: 0,
}
const ROUTER = { backend: 'llamacpp-cuda', ready: true, port: 8080, models: [] }

function withState(over) {
  const f = fixture()
  f.runtime = {
    slots: [{ ...SLOT, ready: false, running: false, loadState: 'unloaded', ...over }],
    routers: [ROUTER],
    switching: false,
  }
  return f
}

test('1.9.104：引擎在跑但模型没加载 → 说「引擎已启动」，不说「推理已就绪」', async () => {
  const app = await boot(() => response(withState({})))
  const all = text(app.tree)
  assert.match(all, /引擎已启动/, '要如实说引擎起来了')
  assert.doesNotMatch(text(byTestId(app, 'dnp-status-text')), /推理已就绪/, '模型没加载就不能挂「推理已就绪」')
  app.dispose()
})

test('1.9.104：模型正在加载 → 「模型加载中」（黄灯），也不是绿灯', async () => {
  const app = await boot(() => response(withState({ loadState: 'loading' })))
  const st = text(byTestId(app, 'dnp-status-text'))
  assert.match(st, /模型加载中/, '当前状态：' + st)
  assert.doesNotMatch(st, /推理已就绪/)
  app.dispose()
})

test('1.9.104：真的加载好了才显示「推理已就绪」', async () => {
  const app = await boot(() => response(withState({ ready: true, running: true, loadState: 'loaded' })))
  assert.match(text(byTestId(app, 'dnp-status-text')), /推理已就绪/)
  app.dispose()
})

test('1.9.104：槽位行按 loadState 写状态，未加载不再显示「加载中」', async () => {
  const app = await boot(() => response(withState({})))
  const row = text(byTestId(app, 'dnp-slot-chat'))
  assert.match(row, /未加载/, '未加载的槽位要写「未加载」：' + row)
  assert.doesNotMatch(row, /加载中/, '没在加载就不能写加载中：' + row)
  app.dispose()
})

test('1.9.104：模型正在加载时槽位行写「模型加载中」', async () => {
  const app = await boot(() => response(withState({ loadState: 'loading' })))
  const row = text(byTestId(app, 'dnp-slot-chat'))
  assert.match(row, /模型加载中/, '当前行：' + row)
  app.dispose()
})

test('1.9.104：router 活着但槽位全没加载时，停止按钮仍可用（引擎是可停的）', async () => {
  const app = await boot(() => response(withState({})))
  const stop = byTestId(app, 'dnp-stop-btn')
  assert.ok(stop, '引擎在跑时应显示「停止推理」')
  assert.equal(stop.props.disabled, false, '引擎起来了就该能停')
  app.dispose()
})
test('1.9.105 / 1.9.118：端口/pid 标成次要信息，常驻按钮留在行内右侧', async () => {
  const f = fixture()
  f.runtime = {
    slots: [{
      ...SLOT, ready: true, running: true, loadState: 'loaded',
      port: 4361, pid: 38224, via: 'router', busy: 1,
      device: { deviceId: 'CUDA0', onGpu: true },
    }],
    routers: [ROUTER],
    switching: false,
  }
  const app = await boot(() => response(f))
  const row = byTestId(app, 'dnp-slot-chat')
  assert.ok(row, '应有槽位行')
  const kids = (row.children || [])
  const secondary = kids.filter((k) => k && k.props && String(k.props.className || '').includes('dnp-slot-secondary'))
  assert.equal(secondary.length, 3, '端口、pid、实际落卡都应标成 dnp-slot-secondary（1.9.118 起排到第二行）')
  const pin = kids.find((k) => k && k.props && k.props.className === 'dnp-slot-pin')
  assert.ok(pin, '常驻按钮仍在行内（1.9.118 起退出绝对定位，跟随第二行贴右）')
  app.dispose()
})
test('1.9.107：状态灯移进英雄行，且不再重复右上角的状态文案', async () => {
  const app = await boot(() => response(withState({ ready: true, running: true, loadState: 'loaded' })))
  const all = text(app.tree)
  const hits = (all.match(/推理已就绪/g) || []).length
  assert.equal(hits, 1, '「推理已就绪」只能出现一次（右上角 Tag），实际 ' + hits + ' 次')
  const hero = app.nodes((n) => n.props && n.props.className === 'dnp-hero')[0]
  assert.ok(hero, '应有英雄行')
  // 1.9.115：英雄行改为「圆环 + 文案」两段式，灯带在文案块内，仍在英雄行子树里
  const walk = (n, fn) => { if (!n) return; fn(n); for (const k of (n.children || [])) walk(k, fn) }
  let lamp = null
  walk(hero, (n) => { if (n && n.props && n.props['data-testid'] === 'dnp-status-lamp') lamp = n })
  assert.ok(lamp, '灯带要在英雄行内（与「代理已就绪」同一行）')
  assert.equal(app.nodes((n) => n.props && n.props['data-testid'] === 'dnp-status-lamp-text').length, 0, '灯带不再自带文字')
  app.dispose()
})
