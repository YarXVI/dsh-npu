/**
 * 「同时加载多个模型 → 操作未完成 runtime switching」回归测试（1.9.28）
 *
 * 真实根因（读代码 + 复现确认）：
 *
 *   `_ensureRouter()` 里调的是 `this._assertAvailable()` —— **不带 internal**。
 *   而 `ensure(slotId, {internal:true})` 传了 internal，`_assertAvailable`
 *   的第一道判断是：
 *
 *   ```js
 *   if (internal && this._exclusiveContext.getStore()?.active) return
 *   if (this.switching) throw statusError(503, 'runtime switching')
 *   ```
 *
 *   于是形成一条**必然失败**的路径：
 *
 *     前端「启动推理」→ inference.switchBackend() 包在 withExclusive 里
 *     → this.switching = true
 *     → switchBackend 循环 `await ensure(slot.id, {internal:true})`
 *     → ensure 的 _assertAvailable 放行 ✅
 *     → 进 _ensureRouter()，它调不带 internal 的 _assertAvailable
 *     → switching 为 true → 503 'runtime switching' ❌
 *
 *   单模型（flm / OGA）不走 router，所以这个 bug 从没在单模型下暴露；
 *   llama.cpp 一旦有槽位就走 router，**只要在 exclusive 事务里启动就必炸**。
 *
 * 这个测试直接钉住 `_ensureRouter` 在 exclusive 事务内的可调用性。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const supPath = url.pathToFileURL(path.join(root, 'lib', 'supervisor.mjs')).href

/** 造一个最小 Supervisor：只测 switching 门禁，不真的 spawn 任何进程 */
async function makeSup() {
  const { NpuSupervisor } = await import(supPath)
  return new NpuSupervisor({
    frontPort: 0,
    readyTimeoutSec: 1,
    log: () => {},
    // _ensureRouter 需要 presetForRouter；给一个假清单即可
    presetForRouter: (backend, slots) => ({
      presetFile: path.join(root, 'test', '.tmp-preset.ini'),
      sections: slots.map((s) => ({ slotId: s.id, section: s.alias || s.id })),
      signature: backend + '|' + slots.map((s) => s.id).join('|'),
    }),
    // 不 spawn 真实 exe：让 _ensureRouter 在起进程前就因"没有槽位"失败，
    // 但要能区分「被 switching 拦」和「因没槽位失败」
    exeForSlot: () => '',
  })
}

test('_ensureRouter 在 withExclusive 事务内部不再被自身 switching 标志拦截', async () => {
  const sup = await makeSup()
  try {
    let caught = null
    try {
      await sup.withExclusive(async () => {
        // 事务进行中：switching === true
        assert.equal(sup.switching, true, 'withExclusive 期间 switching 应为 true')
        // 模拟 switchBackend 里的加载循环：ensure 带 internal:true
        // 这里直接调 _ensureRouter（router 槽位真正的入口）
        await sup._ensureRouter('llamacpp-vulkan', { generation: 1, internal: true })
      })
    } catch (e) {
      caught = e
    }
    // 关键断言：**不能**是 runtime switching。
    // 允许因「没有可用槽位」失败——那说明门禁放行了，只是测试没给槽位。
    if (caught) {
      assert.doesNotMatch(String(caught.message), /runtime switching/,
        'exclusive 事务内部启动 router 不该报 runtime switching')
    }
  } finally {
    try { await sup.dispose?.() } catch { /* ignore */ }
  }
})

test('修复没有放松外部约束：事务外仍然拒绝切换期间的请求', async () => {
  const sup = await makeSup()
  try {
    // 手动把 switching 置起来（模拟另一个事务在跑）
    sup.switching = true
    // 事务外的 _ensureRouter：internal 查 getStore() 为 undefined → 不豁免 → 应该拦
    let caught = null
    try {
      await sup._ensureRouter('llamacpp-vulkan', { generation: 1, internal: true })
    } catch (e) { caught = e }
    assert.ok(caught, '不在 exclusive 事务里时，switching 期间必须拒绝')
    assert.match(String(caught.message), /runtime switching/,
      '外部调用仍然要被 runtime switching 拦住——修复不能变成"永远放行"')
  } finally {
    try { await sup.dispose?.() } catch { /* ignore */ }
  }
})

test('源码层面：_ensureRouter 不再调裸 _assertAvailable()', () => {
  const src = fs.readFileSync(path.join(root, 'lib', 'supervisor.mjs'), 'utf8')
  const i = src.indexOf('async _ensureRouter(')
  assert.ok(i > 0, '要能找到 _ensureRouter')
  const body = src.slice(i, i + 900)
  assert.doesNotMatch(body, /this\._assertAvailable\(\)\s*$/m,
    '_ensureRouter 里不能再出现不带 internal 的 _assertAvailable()——那正是 bug 本身')
  assert.match(body, /_assertAvailable\(\{\s*internal:\s*true\s*\}\)/,
    '必须显式传 internal:true 走 AsyncLocalStorage 豁免')
})
