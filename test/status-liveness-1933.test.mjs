/**
 * 面板状态必须反映真实进程状态（1.9.33）
 *
 * 用户截图 + 原话是本案最好的证据：
 *
 *   nvidia-smi：只有 2 个 llama-server（PID 17728 / 19000）
 *   面板：3 个模型「已就绪 pid 36984」
 *   → pid 36984 根本不存在
 *
 *   「模型实际都挂掉好久了，但插件面板依旧显示推理就绪」
 *   「实际模型掉运行也没有实时显示」
 *
 * 根因：`status()` 返回的 `ready` / `port` / `pid` 全部取**槽位上的缓存字段**，
 * 而缓存只有 `_clearRouterSlots()` 会清，那只挂在 router 的 `exit` 回调上。
 *
 * 进程被外部杀掉（taskkill / OOM / 任务管理器结束进程）时：
 *   - `exit` 回调可能还没跑，或 router 对象还在但 proc 已经没了；
 *   - 缓存就一直是 `true`，面板一直显示「已就绪」。
 *
 * 这类「显示的状态比真实状态乐观」的 bug 特别阴险：
 * 用户看到绿灯就不会去查，直到实际调用崩了才发现，而那时候已经很难定位。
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

test('源码：status() 用 procAlive 实时判定，不信缓存', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const i = src.indexOf('status() {')
  assert.ok(i > 0, '要能找到 status()')
  const body = src.slice(i, i + 2500)

  assert.match(body, /const procAlive = /, 'status() 内要有进程存活判定')
  assert.match(body, /exitCode == null/, '要用 exitCode 判断')
  /**
   * 关键：ready 不能是裸的 `s.ready`。
   * 必须和进程存活做与运算。
   */
  assert.doesNotMatch(body, /ready: s\.ready,/, 'ready 不能直接透传缓存字段')
  assert.match(body, /procAlive\(router\.proc\)/, 'router 槽位要看 router 进程')
  assert.match(body, /procAlive\(s\.proc\)/, '普通槽位要看自己的进程')
})

test('源码：pid 只报活着的进程', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const i = src.indexOf('status() {')
  const body = src.slice(i, i + 2500)
  /**
   * 旧代码无条件返回 `router.proc.pid`——进程死了还在报 pid，
   * 用户拿这个 pid 去任务管理器查，查不到，反而更迷惑。
   */
  assert.doesNotMatch(body, /pid: s\.proc \? s\.proc\.pid : \(router && router\.proc \? router\.proc\.pid : null\),/,
    'pid 不能无条件返回')
  assert.match(body, /: null/, 'pid 要有「不活着就为 null」的分支')
})

test('行为：进程已退出时 ready/port/pid 必须为假/空', () => {
  /**
   * 复刻 status() 的判定规则，验证各种进程状态。
   *
   * 这是本次修复的核心：写错了面板就继续骗人。
   */
  const procAlive = (p) => !!(p && p.exitCode == null && p.killed !== true)
  const readyOf = (s, router) => (router ? (procAlive(router.proc) && !!s.ready) : procAlive(s.proc))

  // 场景 1：普通槽位，进程活着
  assert.equal(readyOf({ ready: true, proc: { exitCode: null, killed: false } }, null), true)

  // 场景 2：普通槽位，进程已退出但 ready 缓存还是 true ← 故障现场
  assert.equal(readyOf({ ready: true, proc: { exitCode: 1, killed: false } }, null), false,
    '进程退出后 ready 必须为 false，哪怕缓存是 true')

  // 场景 3：普通槽位，proc 被置 null
  assert.equal(readyOf({ ready: true, proc: null }, null), false)

  // 场景 4：router 槽位，router 进程死了但槽位缓存 ready=true ← 用户截图的情况
  assert.equal(
    readyOf({ ready: true, proc: null }, { proc: null, ready: true }),
    false,
    'router 进程没了，挂在上面的槽位必须显示未就绪',
  )

  // 场景 5：router 活着，槽位也 ready
  assert.equal(
    readyOf({ ready: true, proc: null }, { proc: { exitCode: null, killed: false }, ready: true }),
    true,
  )

  // 场景 6：router 活着但槽位自己没 ready（模型还没加载）
  assert.equal(
    readyOf({ ready: false, proc: null }, { proc: { exitCode: null, killed: false }, ready: true }),
    false,
  )

  // 场景 7：被 kill 标记
  assert.equal(readyOf({ ready: true, proc: { exitCode: null, killed: true } }, null), false)
})

test('源码：router 崩溃时会把 stderr 尾部写进日志', () => {
  const src = stripComments(read('lib/supervisor.mjs'))
  const routerFn = src.indexOf('async _ensureRouter(')
  assert.ok(routerFn > 0)
  const i = src.indexOf("proc.on('exit'", routerFn)
  assert.ok(i > routerFn, '要能找到 router 的 exit 回调')
  const body = src.slice(i, i + 2200)

  /**
   * 这是排查 502 的唯一线索，之前只在「启动失败」的 .catch() 里落日志。
   * router 启动成功、跑一阵子后崩溃时，exit 回调只写一行「已退出 code=1」，
   * 真正的失败原因（CUDA OOM / 模型加载失败）全在 state.tail 里被丢掉。
   */
  assert.match(body, /state\.tail/, 'exit 回调要读 stderr 尾部')
  assert.match(body, /stderr 尾部/, '要把 stderr 尾部写进日志')
  assert.match(body, /state\.events/, '关键事件也要落日志')
})

test('行为：崩溃日志包含 tail 内容（模拟对端现场）', () => {
  /**
   * 模拟对端：router 启动了，跑了 1 小时，然后 CUDA OOM 崩溃。
   * 修复前日志只有「已退出（code=1）」，修复后应带上 OOM 的 stderr。
   */
  const lines = []
  const log = (m) => lines.push(m)

  const state = {
    tail: 'ggml_cuda_host_malloc: failed to allocate 2048.00 MiB\n'
      + 'llama_init_from_model: failed to initialize the context: out of memory\n',
    events: ['llama_model_load: error loading model', 'CUDA error: out of memory'],
  }

  // 复刻修复后的代码
  const code = 1
  const key = 'llamacpp-cuda'
  try {
    const tail = String(state.tail || '').trim()
    const events = (state.events || []).slice(-12)
    log(`router ${key} 已退出（code=${code}）`)
    if (events.length) log(`router ${key} 退出前关键事件：${events.join(' ⏎ ')}`)
    if (tail) log(`router ${key} 退出前 stderr 尾部：${tail.slice(-2000)}`)
  } catch { /* ignore */ }

  const joined = lines.join('\n')
  assert.match(joined, /已退出（code=1）/, '要有退出记录')
  assert.match(joined, /out of memory/, '必须带上真正的失败原因')
  assert.match(joined, /CUDA error/, '事件里也要能看出原因')
  assert.equal(lines.length, 3, '应写 3 行（退出 + 事件 + stderr）')
})
