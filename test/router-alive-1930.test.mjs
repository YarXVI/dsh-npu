/**
 * router 进程死亡后必须能自愈（1.9.30）
 *
 * 真实故障（对端 192.168.1.3, 2026-11-04）：
 *
 *   GET /v1/models  → 200，正常返回 translate / memory / vision / Ling
 *   POST /v1/chat/completions → 502 connect ECONNREFUSED 127.0.0.1:2564
 *   Get-Process llama-server  → 一个都没有
 *
 * 三个表象互相矛盾。根因：
 *
 *   router 的 `exit` 回调只做了 `state.ready = false`，
 *   **没有清掉挂在它上面的槽位对象里的 `ready=true`**。
 *   而 `ensure()` 的短路条件正是 `if (s.ready) return`，
 *   所以槽位永远认为自己还活着，再也不去重建 router。
 *
 * 用户看到的现象就是：模型列表明明有 4 个，一调用全是 502。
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

test('源码：router 退出时会清掉槽位 ready（否则 ensure 永远短路）', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  /**
   * 注意：文件里有**两个** `proc.on('exit'` ——
   *   L745 左右是单槽位模型的（会自动重启/抛错，跟这里无关），
   *   router 的在 `_ensureRouter` 里面。
   * 必须从 `_ensureRouter` 之后开始找，否则会断言错对象。
   */
  const routerFn = src.indexOf('async _ensureRouter(')
  assert.ok(routerFn > 0, '要能找到 _ensureRouter')
  const i = src.indexOf("proc.on('exit'", routerFn)
  assert.ok(i > routerFn, '要能在 _ensureRouter 内找到 exit 回调')
  const body = src.slice(i, i + 900)
  assert.match(body, /_clearRouterSlots/, 'exit 回调必须清槽位 ready，不能只把 state.ready 置 false')
  assert.match(body, /state\.ready = false/, '原有的 state.ready 置位要保留')
})

test('源码：_clearRouterSlots 真的清 ready/port/starting', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const i = src.indexOf("_clearRouterSlots(key, excludeSlotId = ''")
  assert.ok(i > 0, '要有 _clearRouterSlots 方法')
  const body = src.slice(i, i + 750)
  assert.match(body, /s\.ready = false/, '要清 ready')
  assert.match(body, /s\.port = 0/, '要清 port')
  assert.match(body, /s\.starting = null/, '要清 starting（否则卡住的启动 Promise 会一直挂着）')
  assert.match(body, /routerKey !== key/, '只清该 router 名下的槽位，别误伤别的后端')
})

test('源码：_ensureRouter 会校验进程是否真的活着', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const i = src.indexOf('async _ensureRouter(')
  assert.ok(i > 0)
  const body = src.slice(i, i + 3000)
  assert.match(body, /procAlive/, '要有进程存活判定')
  assert.match(body, /exitCode == null/, '要用 exitCode 判断进程是否已退出')
  assert.match(body, /killed/, '要看 killed 标志')
})

test('行为：进程已退出时 procAlive 判定为 false', () => {
  /**
   * 复刻 _ensureRouter 里的判定式，验证各种进程状态下的结果。
   * 这是本次修复的判定核心：写错了就永远认为进程活着。
   */
  const procAlive = (r) => !!(r.proc && r.proc.exitCode == null && r.proc.killed !== true)

  // 正常运行的进程
  assert.equal(procAlive({ proc: { exitCode: null, killed: false } }), true, '正常进程应判活')
  // 已退出（exit code 非 0）
  assert.equal(procAlive({ proc: { exitCode: 1, killed: false } }), false, '已退出必须判死')
  // 已退出（exit code 0，正常退出也要判死）
  assert.equal(procAlive({ proc: { exitCode: 0, killed: false } }), false, 'code=0 也是退出')
  // 被杀
  assert.equal(procAlive({ proc: { exitCode: null, killed: true } }), false, '被 kill 的判死')
  // proc 已被 exit 回调置 null（正是故障现场的状态）
  assert.equal(procAlive({ proc: null }), false, 'proc 为 null 必须判死')
  // ready 是 true 但 proc 没了 —— 这就是 bug 现场
  assert.equal(procAlive({ ready: true, proc: null }), false,
    'ready=true 但 proc=null 必须判死，这正是对端故障的现场状态')
})

test('行为：_clearRouterSlots 只清匹配 routerKey 的槽位', () => {
  // 复刻清理逻辑
  const clear = (slots, key) => {
    for (const s of slots.values()) {
      if (s.routerKey !== key) continue
      s.ready = false
      s.port = 0
      s.starting = null
    }
  }

  const slots = new Map([
    ['a', { id: 'a', routerKey: 'llamacpp-cuda', ready: true, port: 2564, starting: null }],
    ['b', { id: 'b', routerKey: 'llamacpp-cuda', ready: true, port: 2564, starting: 'x' }],
    ['c', { id: 'c', routerKey: 'llamacpp-vulkan', ready: true, port: 3000, starting: null }],
    ['d', { id: 'd', routerKey: undefined, ready: true, port: 4000, starting: null }],
  ])
  clear(slots, 'llamacpp-cuda')

  const a = slots.get('a')
  const b = slots.get('b')
  const c = slots.get('c')
  const d = slots.get('d')

  assert.equal(a.ready, false, 'a 属于该 router，该被清')
  assert.equal(a.port, 0)
  assert.equal(b.starting, null, 'starting 也要清，否则启动 Promise 一直挂着')
  assert.equal(c.ready, true, 'c 属于别的 router，不能被误清')
  assert.equal(c.port, 3000, 'c 的 port 不能被误清')
  assert.equal(d.ready, true, '没有 routerKey 的槽位不受影响')
})
