import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, text, byTestId } from './client-harness.mjs'

/**
 * 1.9.71：框架更新的「就地反馈」（真实 client.js + vm 渲染工装）。
 *
 * 用户症状（2026-11-07）：点「安装更新」后要退出面板再进来才看得到进度，
 * 装完也要退出重进才知道结果。两端各有责任：
 *   - 后端把安装做成了同步阻塞 POST（已改成后台任务，见 update-background-1971）
 *   - 前端 pending 期间不轮询 + 进度只有一条不确定动画 + 完成后没有任何就地提示
 *
 * 这里断言前端这半边：
 *   1. 轮询拿到 progress=running 时，卡片里出现进度条与百分比文案
 *   2. done → 出现「框架更新完成」并可就地关闭，同时列表已变「已是最新」
 *   3. error → 出现失败原因（不静默）
 *   4. 点击「安装更新」不再把界面锁成「安装框架更新中…」等几分钟（后端秒回）
 */

const ITEMS_UPD = [{ id: 'llamacpp', label: 'llama.cpp', current: 'b12110', latest: 'b12182', available: true, assets: { 'llamacpp-vulkan': 1 } }]
const ITEMS_NEW = [{ id: 'llamacpp', label: 'llama.cpp', current: 'b12182', latest: 'b12182', available: false, assets: { 'llamacpp-vulkan': 1 } }]

async function bootWith(updates) {
  const f = fixture()
  f.updates = updates
  const app = harness(() => response(f))
  await flush()
  app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  return app
}

test('1.9.71 安装中：轮询拿到 running 后卡片里出现进度条与百分比（不用退出重进）', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_UPD, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'running', got: 40 * 1048576, total: 100 * 1048576 } })
  const bar = byTestId(app, 'dnp-update-progress')
  assert.ok(bar, '安装中必须显示进度块')
  assert.match(text(byTestId(app, 'dnp-update-progress-text')), /40%/)
  app.dispose()
})

test('1.9.71 安装中但没有 total：走不确定进度条，不编百分比', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_UPD, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'running', got: 0, total: 0 } })
  const bar = byTestId(app, 'dnp-update-progress')
  assert.ok(bar, '没有 total 也要有进度块')
  assert.match(String((bar.children || [])[0].props.className), /is-indet/)
  app.dispose()
})

test('1.9.71 装完：就地显示「框架更新完成」，列表同时变「已是最新」', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_NEW, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'done', got: 0, total: 0, finishedAt: Date.now() } })
  const done = byTestId(app, 'dnp-update-done')
  assert.ok(done, '装完必须就地给回执，不能要求退出重进')
  assert.match(text(done), /运行时更新完成/)
  assert.match(text(byTestId(app, 'dnp-update-llamacpp')), /已是最新/)
  app.dispose()
})

test('1.9.71 完成后点「知道了」就地收起完成提示', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_NEW, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'done', got: 0, total: 0, finishedAt: Date.now() } })
  byTestId(app, 'dnp-update-done-close').props.onClick()
  app.render()
  assert.equal(byTestId(app, 'dnp-update-done'), undefined)
  app.dispose()
})

test('1.9.71 安装失败：就地显示失败原因（不静默也不假装成功）', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_UPD, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'error', error: 'llama.cpp 更新包 sha256 不匹配：期望 ab…，拿到 cd…' } })
  const err = byTestId(app, 'dnp-update-progress')
  assert.ok(err, '失败必须显示')
  assert.match(text(err), /sha256/)
  app.dispose()
})

test('1.9.71 点「安装更新」后不再长时间锁界面：POST 秒回 started:true，立即恢复可刷新', async () => {
  const f = fixture()
  f.updates = { checkedAt: 1, items: ITEMS_UPD, errors: [], mirror: '', checking: false, progress: null }
  const app = harness((url, options) => (options.method === 'POST' && /\/update$/.test(url)
    ? response({ ok: true, started: true, id: 'llamacpp' })
    : response(f)))
  await flush()
  app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  byTestId(app, 'dnp-update-install-llamacpp').props.onClick()
  app.render()
  byTestId(app, 'dnp-update-confirm-llamacpp').props.onClick()
  await flush(6)
  const post = app.calls.filter((c) => c.options.method === 'POST')
  assert.equal(post.length, 1)
  assert.deepEqual(JSON.parse(post[0].options.body).id, 'llamacpp')
  // 秒回之后 pending 必须已经清掉（界面不再被锁）
  assert.equal(byTestId(app, 'dnp-notice'), undefined, '秒回后台任务后不应再挂「处理中」提示')
  app.dispose()
})
/* ─────────────────── 1.9.109：完成回执不能写死「已是最新」 ─────────────────── */

const ITEMS_NEXT = [{ id: 'llamacpp', label: 'llama.cpp', current: 'b13097', latest: 'b13098', available: true, assets: { 'llamacpp-cuda': 1 } }]

test('1.9.109 装完但官方又发新版：回执要说明，不能和列表自相矛盾', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_NEXT, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'done', got: 0, total: 0, finishedAt: Date.now() } })
  const done = byTestId(app, 'dnp-update-done')
  assert.ok(done, '装完要给回执')
  const t = text(done)
  assert.match(t, /又发布了新版本/, '要如实说明：' + t)
  assert.match(t, /b13097\s*→\s*b13098/, '要点名当前 → 最新：' + t)
  assert.doesNotMatch(t, /已是最新/, '列表还显示可更新时，不能说「已是最新」')
  app.dispose()
})

test('1.9.109 装完且确实是最新：仍然说「已是最新」', async () => {
  const app = await bootWith({ checkedAt: 1, items: ITEMS_NEW, errors: [], mirror: '', checking: false, progress: { id: 'llamacpp', state: 'done', got: 0, total: 0, finishedAt: Date.now() } })
  assert.match(text(byTestId(app, 'dnp-update-done')), /已是最新/)
  app.dispose()
})
