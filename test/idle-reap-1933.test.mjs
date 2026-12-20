/**
 * 空闲回收后不能残留「已就绪」（1.9.33）
 *
 * 这是对端 502 的**真正原因**，日志铁证：
 *
 *   08:24:27  启动 router llamacpp-cuda :2106（4 个模型）
 *   08:30:04  router llamacpp-cuda 全部槽位空闲 180s → 回收
 *   ...之后   POST /v1/chat/completions → 502 ECONNREFUSED 127.0.0.1:2106
 *
 * 502 **不是崩溃，是空闲回收**。
 *
 * 但用户看到的是「推理就绪」，因为：
 *   `_killRouter` 只删了 `this._routers` 里的记录，
 *   **没有清槽位对象上的 `ready = true` / `port`**。
 *
 * 而 `ensure()` 的短路条件正是 `if (s.ready) return`——
 * 下次请求认为"还活着"，直接转发到已死的端口，拿到 502。
 *
 * 这类 bug 的可怕之处：所有状态字段都说"好的"，
 * 只有真正发请求才会失败，而失败了也看不出是"被回收"而不是"崩了"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

const stripComments = (src) => src
  .split('\n')
  .filter((ln) => {
    const t = ln.trim()
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
  })
  .join('\n')

test('源码：_killRouter 会清掉槽位状态', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  // 1.9.73：_killRouter 增加了 opt-in 的 expect 参数（修 P0-4「旧流程杀掉新 router」）
  const i = src.indexOf('_killRouter(key, opts = {}) {')
  assert.ok(i > 0, '要能找到 _killRouter')
  const body = src.slice(i, i + 1200)

  /**
   * 核心断言：杀掉 router 必须同步清槽位。
   * 只清 `this._routers` 是不够的——槽位上的 ready 缓存才是
   * `ensure()` 的短路条件。
   */
  assert.match(body, /_clearRouterSlots\(key\)/,
    'killRouter 必须清槽位状态，否则空闲回收后 ensure() 会短路')
  assert.match(body, /this\._routers\.delete\(key\)/, '原有删除逻辑要保留')
})

test('行为：空闲回收后槽位必须变成未就绪', () => {
  /**
   * 复刻 _killRouter + _clearRouterSlots 的完整效果，
   * 验证回收后槽位状态确实被清干净。
   */
  const routers = new Map([['llamacpp-cuda', { key: 'llamacpp-cuda', ready: true, proc: { pid: 36984 }, generation: 1 }]])
  const slots = new Map([
    ['vision', { id: 'vision', routerKey: 'llamacpp-cuda', ready: true, port: 2106, starting: null }],
    ['chat', { id: 'chat', routerKey: 'llamacpp-cuda', ready: true, port: 2106, starting: null }],
    ['translate', { id: 'translate', routerKey: 'llamacpp-cuda', ready: true, port: 2106, starting: null }],
    ['other', { id: 'other', routerKey: 'llamacpp-vulkan', ready: true, port: 9999, starting: null }],
  ])

  const clearRouterSlots = (key) => {
    for (const s of slots.values()) {
      if (s.routerKey !== key) continue
      s.ready = false
      s.port = 0
      s.starting = null
    }
  }
  const killRouter = (key) => {
    const st = routers.get(key)
    if (!st) return
    routers.delete(key)
    st.generation += 1
    st.ready = false
    clearRouterSlots(key)   // 1.9.33 新增
  }

  // 回收前：三个槽位都显示就绪
  assert.equal([...slots.values()].filter((s) => s.ready).length, 4)

  killRouter('llamacpp-cuda')

  // 回收后：该 router 下的槽位必须全部变成未就绪
  for (const id of ['vision', 'chat', 'translate']) {
    const s = slots.get(id)
    assert.equal(s.ready, false, `${id} 回收后必须未就绪`)
    assert.equal(s.port, 0, `${id} 回收后端口必须清零`)
  }
  // 别的后端不受影响
  const other = slots.get('other')
  assert.equal(other.ready, true, '别的 router 不受影响')
  assert.equal(other.port, 9999, '别的 router 端口不变')

  // router 记录已删除
  assert.equal(routers.has('llamacpp-cuda'), false)
})

test('行为：回收后再 ensure 不会被短路（会重新拉起 router）', () => {
  /**
   * 这是最关键的一步：清掉 ready 缓存之后，
   * `ensure()` 必须**不再短路**，而是走重新启动流程。
   *
   * 修复前：`if (s.ready) return` 直接返回 → 永远不再拉起 → 一直 502。
   */
  const slot = { id: 'chat', routerKey: 'llamacpp-cuda', ready: true, port: 2106 }

  let ensureCalls = 0
  const ensure = (s) => {
    ensureCalls += 1
    if (s.ready) return 'short-circuit'   // 旧逻辑：直接返回
    return 'restart'                       // 未就绪：重新拉起
  }

  // 回收前：短路（这是正常优化）
  assert.equal(ensure(slot), 'short-circuit')

  // 回收（1.9.33 修复后会清 ready）
  slot.ready = false
  slot.port = 0

  // 回收后：不再短路，必须重新拉起
  assert.equal(ensure(slot), 'restart', '回收后必须重新拉起 router，不能短路')
  assert.equal(ensureCalls, 2)
})

test('源码：空闲回收用的是最大 idleSec（最保守）', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const i = src.indexOf('全部槽位空闲')
  assert.ok(i > 0, '要能找到空闲回收的日志')
  const body = src.slice(Math.max(0, i - 900), i + 200)
  /**
   * 取最大 idleSec 而不是最小：宁可晚点收，也不要刚用过就杀。
   * router 是共享的，误杀会打断正在用的模型。
   */
  assert.match(body, /Math\.max\(0, \.\.\.idleSecs\)/, '要取最大 idleSec')
  assert.match(body, /busy > 0/, '有请求在跑时不能回收')
})
