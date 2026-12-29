/**
 * lib/inference.mjs —— 1.5.0 新增的「推理框架事务」覆盖。
 *
 * 覆盖点（对应 1.5.0 架构变更）：
 *   - 切后端是**事务**：先 prepare 校验、再改运行态、可选预热、最后落盘；任一步失败必须整回滚；
 *   - 停止（runtime/stop）只把 runtimeEnabled 置 false 并杀进程，不动槽位定义；
 *   - 幂等/并发：withExclusive 串行、重复 stop 安全、已 prepare 的配置不重复校验；
 *   - 平台守卫：未知框架、配置里不允许的字段、backendPref 只能走切换端点。
 *
 * 全部用假 store/service/supervisor，不 spawn 进程、不联网、不写真实数据根。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  INFERENCE_BACKENDS, selectedBackend, activeSlots, createInferenceManager,
} from '../lib/inference.mjs'

/* --------------------------------------------------------------- 夹具 */

function tmpDir(prefix = 'dsh-npu-inf-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function harness(initial, { prepareImpl, ensureImpl, ogaState } = {}) {
  const events = []
  let cfg = structuredClone(initial)
  let rev = 1
  const store = {
    get: () => cfg,
    revision: () => 'rev-' + rev,
    save: (patch) => {
      events.push(['save', patch && Object.keys(patch)])
      cfg = { ...cfg, ...structuredClone(patch) }
      // 真实 ConfigStore.save 会 applyPatch + normalizeConfig（例如路径会被规范化），
      // 这里模拟「落盘后值与传入 patch 不一定逐字相同」，推理层靠这个差异决定是否 killAll。
      if (cfg.runtimePaths) {
        cfg.runtimePaths = Object.fromEntries(Object.entries(cfg.runtimePaths)
          .map(([k, v]) => [k, typeof v === 'string' ? path.normalize(v) : v]))
      }
      rev += 1
      return { warnings: [], changed: true }
    },
  }

  const service = {
    root: '', flmExe: '', llamaExe: '', chosen: null, exe: '', devices: [],
    events,
    async prepare(id, opts = {}) {
      events.push(['prepare', id, opts.llamaExe ?? null])
      if (prepareImpl) return prepareImpl(id, opts, service)
      return { chosen: { id, label: id }, exe: 'D:\\fake\\' + id + '.exe', devices: ['fake-device'], skipped: [] }
    },
    activate(result) { events.push(['activate', result && result.exe]); service.activated = result },
    find(name) {
      const hit = String(name || '').endsWith('.gguf') ? (service.ggufs || {})[name] : null
      return hit ? { path: hit } : null
    },
    slotFor(backend, filePath, opts = {}) {
      return { backend, model: filePath, contextWindow: opts.contextWindow, idleSec: opts.idleSec, args: ['-m', filePath] }
    },
    flmSpawnEnv: () => ({ FLM_ENV: '1' }),
  }

  const slots = new Map()
  const ready = new Set()
  let chain = Promise.resolve()
  let activeExclusive = 0
  const maxExclusive = { value: 0 }
  const supervisor = {
    opts: { runtimeEnabled: initial.runtimeEnabled !== false },
    slots,
    events,
    maxExclusive,
    status: () => ({
      switching: false,
      slots: [...slots.keys()].map((id) => ({ id, ready: ready.has(id), running: ready.has(id) })),
    }),
    withExclusive(fn) {
      const run = chain.then(async () => {
        activeExclusive += 1
        maxExclusive.value = Math.max(maxExclusive.value, activeExclusive)
        events.push(['exclusive-enter'])
        try { return await fn() } finally {
          activeExclusive -= 1
          events.push(['exclusive-exit'])
        }
      })
      chain = run.catch(() => {})
      return run
    },
    killAll() { events.push(['killAll']); ready.clear() },
    updateSlots(list) {
      events.push(['updateSlots', list.map((s) => s.id)])
      slots.clear()
      for (const s of list) slots.set(s.id, s)
    },
    async ensure(id, opts) {
      events.push(['ensure', id, !!(opts && opts.internal)])
      if (ensureImpl) await ensureImpl(id, opts)
      ready.add(id)
    },
  }

  for (const s of initial.slots || []) if (s.enabled !== false) slots.set(s.id, { ...s })
  const manager = createInferenceManager({
    store,
    service,
    supervisor,
    apply: () => events.push(['apply']),
    models: async () => ({ flm: [{ id: 'hy-mt2-flash:1.8b', name: 'Hy-MT2 1.8B', ctx: 8192 }, { id: 'qwen3.5:0.8b', name: 'Qwen', ctx: 4096 }], gguf: [] }),
    log: () => {},
    ogaInspect: async () => ogaState || { ready: false, reason: '尚未检查 OGA 环境', installed: false, available: false },
  })
  const names = () => events.map((e) => (e[0] === 'updateSlots' ? 'updateSlots:' + e[1].join('+')
    : e[0] === 'prepare' ? 'prepare:' + e[1]
      : e[0] === 'ensure' ? 'ensure:' + e[1]
        : e[0] === 'save' ? 'save'
          : e[0]))
  return { manager, store, service, supervisor, events, names, ready, tmp: () => tmpDir() }
}

function baseConfig(over = {}) {
  return {
    provider: 'npu-local',
    displayName: '燧心 · 本地推理',
    schema: 2,
    dataRoot: 'D:\\no-such\\dsh-npu-data',
    backendPref: 'llamacpp-vulkan',
    mode: 'gpu',
    hybrid: { enabled: false, mode: 'oga' },
    runtimeEnabled: true,
    runtimePaths: { flm: 'D:\\no-such\\flm.exe', 'llamacpp-vulkan': 'D:\\no-such\\llama-server.exe' },
    flmExe: '', llamaExe: '', exePath: '', pinned: {},
    slots: [{ id: 'gpu', backend: 'llamacpp-vulkan', model: 'tiny.gguf', enabled: true, llm: true }],
    ...over,
  }
}

/* ------------------------------------------------- 纯函数：选后端 / 激活槽位 */

test('selectedBackend：显式 backendPref 优先；未知值退回首个启用槽位的 backend；都没有时 flm', () => {
  assert.equal(selectedBackend({ backendPref: 'flm', slots: [] }), 'flm')
  assert.equal(selectedBackend({ backendPref: 'amd-hybrid', slots: [] }), 'amd-hybrid')
  assert.equal(selectedBackend({ backendPref: 'auto', slots: [{ backend: 'llamacpp-cuda', enabled: true }] }), 'llamacpp-cuda')
  // 停用槽位不参与推断
  assert.equal(selectedBackend({ backendPref: 'garbage', slots: [{ backend: 'llamacpp-rocm', enabled: false }] }), 'flm')
})

test('activeSlots：只投影当前框架的启用槽位（设置里其他框架的槽位保留但不进代理目录）', () => {
  const cfg = {
    backendPref: 'flm',
    slots: [
      { id: 'npu', backend: 'flm', enabled: true },
      { id: 'npu2', backend: 'flm', enabled: false },
      { id: 'gpu', backend: 'llamacpp-vulkan', enabled: true },
    ],
  }
  assert.deepEqual(activeSlots(cfg).map((s) => s.id), ['npu'])
})

/**
 * 1.9.78：第六框架 strata 加入后，这里从「五种」变「六种」。
 * 顺序仍然是**契约**：面板顶部的框架列表、路由的优先级文案都按这个顺序读，
 * 所以仍然逐项断言，而不是只断言长度。
 */
test('INFERENCE_BACKENDS：八种框架/变体 id 固定（无旧 Strata 自动模式）', () => {
  assert.deepEqual(INFERENCE_BACKENDS.map((b) => b.id),
    ['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'strata-cuda', 'strata-hip', 'strata-sycl', 'amd-hybrid'])
})

/* ------------------------------------------------------------- project */

test('project：给 llama.cpp 槽位补 alias（用途名，非文件名）、给 flm 槽位带上 runtimePaths.flm 作为 exePath', () => {
  const h = harness(baseConfig())
  const out = h.manager.project(h.store.get())
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'gpu')
  assert.equal(out[0].alias, 'gpu', 'alias 应是用途/标识，不是模型文件名')  // 1.9.40
  assert.ok(!/\.gguf$/i.test(out[0].alias), 'alias 是对外 model id，不该带 .gguf')
  assert.equal(out[0].exePath, 'D:\\no-such\\llama-server.exe')

  const flmCfg = baseConfig({
    backendPref: 'flm',
    runtimePaths: { flm: 'D:\\no-such\\flm.exe' },
    slots: [{ id: 'main', backend: 'flm', model: 'hy-mt2-flash:1.8b', enabled: true, llm: true }],
  })
  const h2 = harness(flmCfg)
  const p2 = h2.manager.project(h2.store.get())[0]
  assert.equal(p2.exePath, 'D:\\no-such\\flm.exe')
  assert.equal(p2.alias, undefined, 'FLM 用服务端回报的 model id，不加 alias')
})

/* ------------------------------------------------------- switchBackend */

test('switchBackend 必须同步 supervisor.opts.runtimeEnabled（否则点了启动仍 503）', async () => {
  /**
   * 1.9.37 修的实际 bug：
   *
   * project(next) 会把 c.runtimeEnabled 置 true 并落盘，
   * 但 supervisor.opts.runtimeEnabled 是**另一份状态**。
   * 不跟着改的话：用户点「启动推理」→ 配置 true → 进程起来了
   * → 外部调用照样 503 runtime stopped。
   *
   * 这是最难排的那类「配置看着对、实际不通」。
   */
  const h = harness({ ...baseConfig(), runtimeEnabled: false })
  assert.equal(h.supervisor.opts.runtimeEnabled, false, '前置：开始是关闭态')

  await h.manager.switchBackend({ id: 'flm', model: 'hy-mt2-flash:1.8b' })

  assert.equal(h.store.get().runtimeEnabled, true, '配置里应已打开')
  assert.equal(h.supervisor.opts.runtimeEnabled, true,
    'supervisor 运行期状态也必须同步打开，否则外部请求永远 503')
})


test('switchBackend 成功（load=false）：prepare → killAll → updateSlots → 落盘 → activate → apply', async () => {
  const h = harness(baseConfig())
  const res = await h.manager.switchBackend({ id: 'flm', model: 'hy-mt2-flash:1.8b' })
  assert.equal(res.ok, true)
  assert.deepEqual(h.names(), ['exclusive-enter', 'prepare:flm', 'killAll', 'updateSlots:main-flm', 'save', 'activate', 'apply', 'exclusive-exit'])
  const cfg = h.store.get()
  assert.equal(cfg.backendPref, 'flm')
  assert.equal(cfg.mode, 'npu')
  assert.equal(cfg.runtimeEnabled, true)
  assert.equal(cfg.hybrid.enabled, false, '非 OGA 框架不得把 hybrid 标成 enabled')
  assert.equal(cfg.hybrid.mode, 'oga')
  assert.equal(cfg.pinned.flm, 'hy-mt2-flash:1.8b')
  assert.equal(cfg.runtimePaths.flm, 'D:\\fake\\flm.exe', 'prepare 结果必须回写到 runtimePaths')
  assert.equal(cfg.flmExe, 'D:\\fake\\flm.exe')
  // 旧框架的槽位仍然保留（设置里各框架 profile 都留着，不静默删用户配置），
  // 但它不再进代理目录：只有当前框架的启用槽位会被 project() 投影。
  const old = cfg.slots.find((s) => s.id === 'gpu')
  assert.ok(old, '旧框架槽位必须保留在设置里')
  assert.equal(old.model, 'tiny.gguf')
  assert.equal(h.manager.project(cfg).some((s) => s.id === 'gpu'), false, '旧框架槽位不得进代理目录')
  // 新槽位进代理目录
  assert.equal(h.supervisor.slots.has('main-flm'), true)
  assert.equal(h.ready.size, 0, 'load=false 不应拉起模型')
})

test('switchBackend 成功（load=true）：预热发生在落盘之前，落盘后 activate/apply', async () => {
  const h = harness(baseConfig())
  await h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b', load: true })
  const seq = h.names()
  assert.deepEqual(seq, ['exclusive-enter', 'prepare:flm', 'killAll', 'updateSlots:main-flm', 'ensure:main-flm', 'save', 'activate', 'apply', 'exclusive-exit'])
  assert.ok(seq.indexOf('ensure:main-flm') < seq.indexOf('save'), '预热成功才允许落盘')
  assert.equal(h.ready.has('main-flm'), true)
})

test('switchBackend 失败（prepare 拒绝）：不落盘、不动运行态、staged 清空', async () => {
  const h = harness(baseConfig(), {
    prepareImpl: () => { throw Object.assign(new Error('未检测到对应的 GPU 设备'), { status: 422 }) },
  })
  await assert.rejects(h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b' }), { status: 422 })
  assert.deepEqual(h.names(), ['exclusive-enter', 'prepare:flm', 'exclusive-exit'])
  assert.equal(h.store.get().backendPref, 'llamacpp-vulkan', '落盘不得发生')
  assert.equal(h.manager.current().backendPref, 'llamacpp-vulkan', 'staged 必须清空')
})

test('switchBackend 失败（预热失败）：回滚到旧槽位并重载原运行中的模型，不落盘', async () => {
  const h = harness(baseConfig(), {
    ensureImpl: async (id) => { if (id !== 'gpu') throw new Error('warm-up boom') },
  })
  h.ready.add('gpu')                 // 切换前 gpu 槽位在跑
  await assert.rejects(h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b', load: true }))
  const names = h.names()
  assert.equal(names.filter((n) => n === 'killAll').length, 2, '回滚必须再 killAll 一次')
  assert.ok(names.includes('updateSlots:gpu'), '必须把旧槽位投影装回去: ' + names.join(','))
  assert.ok(names.includes('ensure:gpu'), '旧的在跑模型要重新拉起: ' + names.join(','))
  assert.equal(names.includes('save'), false, '预热失败不得落盘')
  assert.equal(names.includes('apply'), false)
  assert.equal(h.store.get().backendPref, 'llamacpp-vulkan')
  assert.equal(h.supervisor.opts.runtimeEnabled, true, 'runtimeEnabled 必须恢复')
  assert.equal(h.ready.has('gpu'), true)
})

test('switchBackend 回滚时旧槽位重载也失败 → 503 且明确说明原配置已保留', async () => {
  const h = harness(baseConfig(), { ensureImpl: async () => { throw new Error('all boom') } })
  h.ready.add('gpu')
  await assert.rejects(h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b', load: true }),
    (e) => e.status === 503 && /旧模型重载失败/.test(e.message))
  assert.equal(h.store.get().backendPref, 'llamacpp-vulkan')
})

test('switchBackend 并发：withExclusive 串行，两个切换不会交叉改运行态', async () => {
  const h = harness(baseConfig())
  await Promise.all([
    h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b' }),
    h.manager.switchBackend({ id: 'flm', model: 'hy-mt2-flash:1.8b' }),
  ])
  assert.equal(h.supervisor.maxExclusive.value, 1, 'exclusive 必须是互斥的')
  assert.equal(h.store.get().backendPref, 'flm')
  assert.equal(h.store.get().pinned.flm, 'hy-mt2-flash:1.8b', '后完成的切换胜出')
})

test('switchBackend revision 冲突：409 且完全不进入事务（不 prepare、不 killAll）', async () => {
  const h = harness(baseConfig())
  await assert.rejects(h.manager.switchBackend({ id: 'flm', model: 'qwen3.5:0.8b', baseRev: 'stale-rev' }), { status: 409 })
  assert.deepEqual(h.names(), ['exclusive-enter', 'exclusive-exit'])
})

test('switchBackend 平台守卫：未知框架 400 / FLM 模型未安装 422 / GGUF 不存在 422', async () => {
  const h = harness(baseConfig())
  await assert.rejects(h.manager.switchBackend({ id: 'vllm' }), { status: 400 })
  await assert.rejects(h.manager.switchBackend({ id: 'flm', model: 'no-such:1b' }), { status: 422 })
  await assert.rejects(h.manager.switchBackend({ id: 'llamacpp-vulkan', model: 'no-such.gguf' }), { status: 422 })
  // 任何守卫都不得改动运行态或配置
  assert.equal(h.events.some((e) => ['prepare', 'killAll', 'save', 'updateSlots', 'apply'].includes(e[0])), false)
  assert.equal(h.store.get().backendPref, 'llamacpp-vulkan')
})

test('switchBackend：GGUF 路径真实存在时能创建 llama.cpp 槽位（alias 用于精确健康探测）', async () => {
  const dir = tmpDir()
  const gguf = path.join(dir, 'tiny.gguf')
  fs.writeFileSync(gguf, 'gguf')
  const h = harness(baseConfig({ slots: [], pinned: {} }))
  h.service.ggufs = { 'tiny.gguf': gguf }
  await h.manager.switchBackend({ id: 'llamacpp-vulkan', model: 'tiny.gguf' })
  const slot = h.store.get().slots.find((s) => s.backend === 'llamacpp-vulkan')
  assert.equal(slot.model, gguf)
  assert.equal(h.store.get().mode, 'gpu')
  assert.equal(h.store.get().pinned['llamacpp-vulkan'], gguf)
  /**
   * 1.9.20：alias 不再是完整路径，而是文件名（含扩展名）。
   *
   * router 模式下 alias = INI 段名 = 对外暴露的 model id，必须是
   * 可读、可回传、不含路径分隔符的名字。用完整路径会：
   *   - 把本机目录结构泄露给 API 客户端；
   *   - 段名里的反斜杠让 INI 解析和客户端调用都变难。
   * 保留 `.gguf` 后缀是因为 `_probe` 按 `/v1/models` 的 id 精确匹配，
   * 而 llama.cpp 正是用文件名当 id。
   */
  const alias = h.supervisor.slots.get(slot.id).alias
  // 1.9.40：alias 是用途/标识名，不是文件名。旧断言要求 'tiny.gguf'，
  // 正是用户报的「调用名变成文件名」被写进测试的样子。
  assert.ok(alias, 'llama.cpp 槽位必须有 alias')
  assert.ok(!/\.gguf$/i.test(alias), 'alias 是对外 model id，不该带 .gguf 扩展名')
  assert.ok(!/[\\/]/.test(alias), 'alias 不能含路径分隔符')
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ---------------------------------------------------------------- stop */

test('stop：只 killAll + apply，**不改 runtimeEnabled**，且不删槽位定义', async () => {
  /**
   * 1.9.37 语义变更（原来断言的是相反行为）。
   *
   * 旧语义：stop 会把 runtimeEnabled 落盘成 false。
   * 问题：这让「先停一下腾显存」变成「永久关闭推理能力」——
   * 重启后配置里还是 false，插件永远 503 runtime stopped，
   * 而 configure() 又拒绝修改这个字段，等于单向门、无法恢复。
   *
   * 对端 DESKTOP-BBFI2D3 就是这么卡死的，故改为：
   * **停止是一次操作，按需启动是一个策略**，两者分离。
   */
  const h = harness(baseConfig())
  const before = structuredClone(h.store.get())
  const res = await h.manager.stop()
  assert.equal(res.ok, true)
  assert.deepEqual(h.names(), ['exclusive-enter', 'killAll', 'apply', 'exclusive-exit'],
    '不再有 save —— 停止不该写配置')
  assert.equal(h.store.get().runtimeEnabled, before.runtimeEnabled,
    '停止推理不得改「按需启动」策略')
  assert.notEqual(h.supervisor.opts.runtimeEnabled, false,
    '运行期也不该把自动拉起关掉')
  assert.deepEqual(h.store.get().slots, before.slots, '停止推理不得删槽位/改模型')
  assert.equal(h.store.get().backendPref, before.backendPref)
})

test('stop 幂等：连续两次 stop 都成功且状态一致；baseRev 过期 409', async () => {
  const h = harness(baseConfig())
  const enabledBefore = h.store.get().runtimeEnabled
  await h.manager.stop()
  await h.manager.stop()
  assert.equal(h.store.get().runtimeEnabled, enabledBefore, '两次 stop 都不该动策略')
  await assert.rejects(h.manager.stop({ baseRev: 'nope' }), { status: 409 })
})

test('start：把「按需启动」重新打开，是 stop 的反向操作', async () => {
  /**
   * 为什么需要 start：stop 不再关策略之后，仍需要一个显式入口
   * 把曾经被关掉的 runtimeEnabled 打开——否则老用户（配置里已经是
   * false 的，比如对端）依然没有恢复途径。
   */
  const h = harness({ ...baseConfig(), runtimeEnabled: false })
  const res = await h.manager.start()
  assert.equal(res.ok, true)
  assert.equal(h.store.get().runtimeEnabled, true, 'start 必须把策略落盘为 true')
  assert.equal(h.supervisor.opts.runtimeEnabled, true)
})

/* ----------------------------------------------------------- configure */

test('configure：拒绝走设置页切框架/改运行态，允许普通字段并落盘', async () => {
  const h = harness(baseConfig())
  await assert.rejects(h.manager.configure({ backendPref: 'flm' }), { status: 400 })
  await assert.rejects(h.manager.configure({ runtimeEnabled: false }), { status: 400 })
  await assert.rejects(h.manager.configure({ mode: 'npu' }), { status: 400 })
  await assert.rejects(h.manager.configure({ hybrid: { enabled: true } }), { status: 400 })
  await assert.rejects(h.manager.configure({ 神秘字段: 1 }), { status: 400 })
  await assert.rejects(h.manager.configure(null), { status: 400 })

  const before = h.store.revision()
  const out = await h.manager.configure({ displayName: '燧心（改）' })
  assert.equal(h.store.get().displayName, '燧心（改）')
  assert.notEqual(h.store.revision(), before)
  assert.equal(out.ok, true)
  assert.equal(h.events.filter((e) => e[0] === 'killAll').length, 0, '纯展示字段不应杀进程')
})

test('configure：运行时路径/槽位变更必须 killAll 并让已校验结果失效（下次 ensure 重新校验）', async () => {
  const h = harness(baseConfig())
  const slot = { id: 'gpu', backend: 'llamacpp-vulkan', model: 'tiny.gguf', enabled: true, llm: true }
  await h.manager.beforeEnsure(slot)
  assert.equal(h.events.filter((e) => e[0] === 'prepare').length, 1)

  // 未改运行时相关字段：不杀进程，且不重复校验
  await h.manager.configure({ displayName: 'x' })
  await h.manager.beforeEnsure(slot)
  assert.equal(h.events.filter((e) => e[0] === 'prepare').length, 1)

  // 改了 runtimePaths：必须 killAll，并且校验缓存失效 → 再 ensure 会重新 prepare
  await h.manager.configure({ runtimePaths: { ...h.store.get().runtimePaths, 'llamacpp-vulkan': 'D:\\no-such\\llama2.exe' } })
  assert.ok(h.events.filter((e) => e[0] === 'killAll').length >= 1)
  await h.manager.beforeEnsure(slot)
  assert.equal(h.events.filter((e) => e[0] === 'prepare').length, 2)
})

/* --------------------------------------------------------- beforeEnsure */

test('beforeEnsure：槽位不属于当前框架 → 409；不属于任何已知框架也不会被静默放进代理目录', async () => {
  const h = harness(baseConfig())
  await assert.rejects(h.manager.beforeEnsure({ id: 'x', backend: 'flm', model: 'm' }), { status: 409 })
})

/* ------------------------------------------------------------- snapshot */

test('snapshot：各框架/变体的 option 形状（installed/available/verified/reason）+ OGA 状态', async () => {
  const dir = tmpDir()
  const flmExe = path.join(dir, 'flm.exe')
  fs.writeFileSync(flmExe, 'x')
  const h = harness(baseConfig({ backendPref: 'flm', runtimePaths: { flm: flmExe }, slots: [] }), {
    ogaState: { ready: false, reason: '缺 SDK', installed: false, available: false },
  })
  const snap = await h.manager.snapshot()
  assert.equal(snap.selected, 'flm')
  assert.equal(snap.options.length, 8)
  const byId = Object.fromEntries(snap.options.map((o) => [o.id, o]))
  /**
   * 1.9.78：strata 的 installed 取决于**这台机器**装没装 Strata Terminal，
   * 不能在测试里断言具体值（CI 没有、开发机有）。这里只断言形状完整：
   * 面板的框架切换列表要靠 installed 决定显不显示，字段缺了会直接崩。
   */
  for (const id of ['strata-cuda', 'strata-hip', 'strata-sycl']) {
    assert.ok(byId[id], '必须有 ' + id + ' 这一项')
    assert.equal(typeof byId[id].installed, 'boolean')
    assert.equal(byId[id].available, byId[id].installed)
    assert.match(byId[id].reason, /Strata/)
  }
  assert.equal(byId.flm.installed, true, '真实存在 flm.exe → installed true')
  assert.equal(byId.flm.available, true)
  assert.equal(byId.flm.verified, false, '还没 prepare 过')
  assert.match(byId.flm.reason, /运行库已找到/)
  assert.equal(byId['llamacpp-cuda'].installed, false)
  assert.match(byId['llamacpp-cuda'].reason, /尚未安装/)
  assert.equal(byId['amd-hybrid'].ready, false)
  assert.match(byId['amd-hybrid'].reason, /缺 SDK/)
  assert.equal(snap.oga.ready, false)
  assert.equal(snap.lastError, '')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('snapshot：prepare 校验通过后 verified=true，并在同一配置下沿用依赖探测结果', async () => {
  const h = harness(baseConfig())
  await h.manager.beforeEnsure({ id: 'gpu', backend: 'llamacpp-vulkan', model: 'tiny.gguf' })
  const snap = await h.manager.snapshot()
  // runtimePaths 里的 llama-server.exe 是假路径 → installed false，但 verified 已记录
  const opt = snap.options.find((o) => o.id === 'llamacpp-vulkan')
  assert.equal(opt.verified, true)
  assert.equal(opt.installed, false)
})

/* ------------------------------------------------ envForSlot/cwdForSlot */

test('envForSlot/cwdForSlot：flm 用 service.flmSpawnEnv，llama.cpp 用 exe 所在目录', () => {
  const h = harness(baseConfig())
  const flmSlot = { id: 'a', backend: 'flm', model: 'm' }
  const gpuSlot = { id: 'b', backend: 'llamacpp-vulkan', model: 'tiny.gguf' }
  assert.deepEqual(h.manager.envForSlot(flmSlot), { FLM_ENV: '1' })
  assert.deepEqual(h.manager.envForSlot(gpuSlot), {})
  assert.equal(h.manager.cwdForSlot(gpuSlot), path.dirname('D:\\no-such\\llama-server.exe'))
})

/* -------------------------------------------------------- amd-hybrid 分支 */

test('amd-hybrid：OGA 未就绪 → prepare 422 并保留原因，不写任何运行态', async () => {
  const h = harness(baseConfig({ backendPref: 'amd-hybrid' }), { ogaState: { ready: false, reason: '尚未配置 oga.pythonExe 和 oga.modelDir', installed: false } })
  await assert.rejects(h.manager.beforeEnsure({ id: 'oga', backend: 'amd-hybrid', model: 'm' }),
    (e) => e.status === 422 && /pythonExe/.test(e.message))
  assert.equal(h.events.filter((e) => e[0] === 'killAll').length, 0)
  const snap = await h.manager.snapshot()
  assert.match(snap.oga.reason, /pythonExe/)
})

test('amd-hybrid：OGA 就绪时 prepare 通过，snapshot 报告 ready/installed', async () => {
  const h = harness(baseConfig({ backendPref: 'amd-hybrid', oga: { pythonExe: 'D:\\py\\python.exe', modelDir: 'D:\\m\\oga-model', sdkRoot: '' } }), {
    ogaState: { ready: true, reason: 'ok', installed: true, available: true, pythonExe: 'D:\\py\\python.exe' },
  })
  await h.manager.beforeEnsure({ id: 'oga', backend: 'amd-hybrid', model: 'oga-model' })
  const snap = await h.manager.snapshot()
  const opt = snap.options.find((o) => o.id === 'amd-hybrid')
  assert.equal(opt.ready, true)
  assert.equal(opt.installed, true)
})

/* ============================================================================
 * D-9【严重】切回已有框架时，其他槽位的身份会被顶替
 *
 * ## 真实故障（本机 2026-11-05 实测复现）
 *
 * Vulkan 上有 translate / vision / chat 三个 LLM 槽位。执行：
 *   1) 切到 ROCm（正常，新增 main-llamacpp-rocm）
 *   2) 切回 Vulkan（**不带 model 参数**，走 pinned）
 *
 * 结果 translate 槽位被静默改坏：
 *   translate-llamacpp-vulkan
 *     role:  translate → chat
 *     model: Hy-MT2-1.8B → Ling-3.0-tiny     ← 变成 chat 的模型
 *     enabled: true → false                   ← 被去重规则停用
 *
 * ## 根因
 *
 * `candidate()` 里：
 *   const old = (wantedModel ? find(同模型) : null) || sameBackendSlots[0]
 *
 * 1.9.44 的 D-6 修复只覆盖了「显式带 model」那条分支；不带 model 时
 * `wantedModel` 为空 → 退化成 `sameBackendSlots[0]`，**盲取数组第一个**。
 * 随后 `slot.id = old.id` 让新槽位顶替了它的身份：
 *   - id 还是 translate 的
 *   - 但 role 被 slotFor 重置成 chat
 *   - model 换成 pinned 里的 Ling-3.0
 * 最后 `normalizeConfig` 的去重规则发现「与 chat 槽位同 backend+同模型」，
 * 把 translate 置为 enabled=false。
 *
 * 也就是说：**切一次框架，translate 槽位就废了**，而用户毫无察觉。
 *
 * ## 修复契约
 *
 * 复用既有槽位身份的条件必须是「模型真正对得上」：
 *   old = sameBackendSlots.find(s => s.model === (model || pinned[id]))
 * 不允许退化成 `sameBackendSlots[0]`。
 * ========================================================================== */

/** harness 的 service.find 以「传入的名字」为 key；这里把真实路径登记进去 */
function d9Bind(h, m) {
  h.service.ggufs = {
    [m.translate]: m.translate,
    [m.vision]: m.vision,
    [m.chat]: m.chat,
    [m.fresh]: m.fresh,
  }
  return h
}
/** 造一组真实存在的模型文件，避免 isFile() 校验把测试挡在门外 */
function d9Models() {
  const dir = tmpDir('dsh-npu-d9-')
  const mk = (name) => {
    const p = path.join(dir, name + '.gguf')
    fs.writeFileSync(p, 'gguf')
    return p
  }
  return {
    dir,
    translate: mk('Hy-MT2-1.8B-Q4_K_M'),
    vision: mk('LFM3-Omni-2B-Q4_K_M'),
    chat: mk('Ling-3.0-tiny'),
    fresh: mk('Brand-New-Model'),
  }
}

/**
 * 「Vulkan 三槽位 + 已切到 ROCm」的现场。
 * 关键：translate 排数组第一位 —— 这正是触发 D-9 的条件。
 */
function d9Config(m) {
  return baseConfig({
    backendPref: 'llamacpp-rocm',
    pinned: { 'llamacpp-vulkan': m.chat, 'llamacpp-rocm': m.translate },
    slots: [
      { id: 'translate-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.translate, role: 'translate', enabled: true, llm: true },
      { id: 'vision-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.vision, role: 'vision', enabled: true, llm: true },
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
      { id: 'main-llamacpp-rocm', backend: 'llamacpp-rocm', model: m.translate, role: 'chat', enabled: true, llm: true },
    ],
  })
}

test('D-9：切回框架（不带 model）不得顶替第一个同后端槽位的身份', async () => {
  const m = d9Models()
  const h = d9Bind(harness(d9Config(m)), m)
  // 切回 Vulkan，不带 model（wanted 走 pinned = chat 模型）
  await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })

  const slots = h.store.get().slots
  const translate = slots.find((s) => s.id === 'translate-llamacpp-vulkan')
  const vision = slots.find((s) => s.id === 'vision-llamacpp-vulkan')
  const chat = slots.find((s) => s.id === 'chat-llamacpp-vulkan')

  assert.ok(translate && vision && chat, '三个既有槽位都不能消失')
  // 核心断言：既有槽位的模型与角色必须原样保留
  assert.equal(translate.model, m.translate, 'D-9：translate 的模型被改成 ' + translate.model)
  assert.equal(translate.role, 'translate', 'D-9：translate 的角色被改成 ' + translate.role)
  assert.equal(translate.enabled, true, 'D-9：translate 被停用了')

  assert.equal(vision.model, m.vision, 'vision 的模型不能被改')
  assert.equal(vision.role, 'vision', 'vision 的角色不能被改')
  assert.equal(chat.model, m.chat, 'chat 的模型不能被改')
  assert.equal(chat.role, 'chat', 'chat 的角色不能被改')
})

test('D-9：pinned 模型能对上既有槽位就复用，对不上才新建 main-*', async () => {
  // 场景 A：pinned = chat 的模型 → 能对上 chat，不该新建 main-llamacpp-vulkan
  {
    const m = d9Models()
    const h = d9Bind(harness(d9Config(m)), m)
    await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })
    const ids = h.store.get().slots.filter((s) => s.backend === 'llamacpp-vulkan').map((s) => s.id)
    assert.equal(ids.includes('main-llamacpp-vulkan'), false,
      'pinned 模型能对上既有槽位时不该新建 main-*（会多出一行重复）')
    assert.equal(ids.filter((x) => x.includes('chat')).length, 1, 'chat 槽位只应有一个')
    // chat 槽位被复用后，模型仍是同一个
    assert.equal(h.store.get().slots.find((s) => s.id === 'chat-llamacpp-vulkan').model, m.chat)
  }

  // 场景 B：pinned 指向既有槽位里没有的新模型 → 新建 main-*，一个既有槽位都不能动
  {
    const m = d9Models()
    const cfg = d9Config(m)
    cfg.pinned['llamacpp-vulkan'] = m.fresh
    cfg.slots = cfg.slots.filter((s) => s.id !== 'main-llamacpp-rocm')
    const h = d9Bind(harness(cfg), m)
    await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })
    const slots = h.store.get().slots
    // 1.9.99：槽位列表按族共享 —— 切框架只换运行时，不新建、不改动槽位
    assert.equal(slots.some((s) => s.id === 'main-llamacpp-vulkan'), false, '共享列表：切框架不新建槽位')
    assert.equal(slots.find((s) => s.id === 'translate-llamacpp-vulkan').model, m.translate)
    assert.equal(slots.find((s) => s.id === 'vision-llamacpp-vulkan').model, m.vision)
    assert.equal(slots.find((s) => s.id === 'chat-llamacpp-vulkan').model, m.chat)
  }
})

test('2026-12-22 stale pinned 已删模型不阻断启动：忽略它并回退现有槽位（不再 422 Ling-3.0）', async () => {
  const m = d9Models()
  const stale = path.join(m.dir, 'Ling-3.0-tiny-deleted.gguf') // 不在 service.ggufs，也不在任何槽位
  const cfg = baseConfig({
    backendPref: 'llamacpp-cuda',
    pinned: { 'llamacpp-cuda': stale },
    slots: [
      { id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.vision, role: 'vision', enabled: true, llm: true },
      { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.translate, role: 'translate', enabled: true, llm: true },
      { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  const after = h.store.get()
  assert.equal(after.backendPref, 'llamacpp-cuda')
  assert.equal(after.slots.filter((x) => x.backend === 'llamacpp-cuda').length, 3, '不能因旧 pinned 多新建一个 main 槽位')
  assert.ok(after.slots.some((x) => x.model === m.vision), '现有槽位必须保住')
  assert.equal(after.pinned['llamacpp-cuda'], m.vision, 'stale pinned 应被 fallback 到的真实槽位模型替换')
})

test('2026-12-22 旧前端把已删 pinned 当显式 model 回传时也走槽位 fallback，不再 422', async () => {
  const m = d9Models()
  const stale = path.join(m.dir, 'Ling-3.0-tiny-deleted.gguf')
  const cfg = baseConfig({
    backendPref: 'llamacpp-cuda',
    pinned: { 'llamacpp-cuda': stale },
    slots: [
      { id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.vision, role: 'vision', enabled: true, llm: true },
      { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false, model: stale })
  const after = h.store.get()
  assert.equal(after.slots.length, 2, '不应新建 Ling 的 main 槽位')
  assert.equal(after.pinned['llamacpp-cuda'], m.vision, '旧 pinned 应被 fallback 槽位模型替换')
})

test('D-9：来回切换框架，既有槽位必须始终不变（幂等）', async () => {
  const m = d9Models()
  const h = d9Bind(harness(d9Config(m)), m)
  const snap = () => {
    const out = {}
    for (const s of h.store.get().slots) {
      if (s.backend === 'llamacpp-vulkan') {
        out[s.id] = { model: s.model, role: s.role, enabled: s.enabled !== false }
      }
    }
    return out
  }
  const before = snap()
  for (let i = 0; i < 3; i += 1) {
    await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })
    await h.manager.switchBackend({ id: 'llamacpp-rocm', load: false })
  }
  await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })
  assert.deepEqual(snap(), before, 'D-9：来回切换后既有槽位必须完全不变')
})

test('D-9 源码契约：old 不许退化成 sameBackendSlots[0]', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'inference.mjs'), 'utf8')
  assert.match(src, /sameBackendSlots\.find\(\(s\) => String\(s\.model \|\| ''\) === matchModel\)/,
    'old 必须按 model 匹配既有槽位')
  assert.doesNotMatch(src, /\|\|\s*sameBackendSlots\[0\]/,
    'D-9：不许退化成 sameBackendSlots[0]（那会顶替别人的身份）')
})

/* ============================================================================
 * 1.9.57：切到「从未用过的框架」不该要求用户先选模型
 *
 * 用户实测反馈：「点击切换框架从 Vulkan 到 CUDA，没有正常生效，弹窗关闭后还是 Vulkan」。
 *
 * 真机复现（本机 DSH 7100 端口）：
 *   POST /backend {"id":"llamacpp-cuda","load":false}
 *   → 400 {"ok":false,"error":{"message":"请先选择该框架的模型"}}
 *   前端拿到 400 → onFail 回滚草稿 → 单选又落回 Vulkan。
 *
 * 为什么是 bug：GGUF 模型由四档 llama.cpp 后端**共用**，而 `pinned[cuda]`
 * 在首次切过去时天然是空 —— 等于「第一次切到任何新框架都必定失败」。
 * ========================================================================== */

test('1.9.57：pinned 为空的框架也能切过去（自动沿用当前模型）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat, 'llamacpp-cuda': '' },
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)

  // 关键：不带 model（正是界面点击切换的路径）
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })

  const after = h.store.get()
  assert.equal(after.backendPref, 'llamacpp-cuda', '必须真的切到 CUDA（而不是报 400 回滚）')
  // 1.9.99：槽位列表按族共享 —— 不复制槽位，CUDA 下直接用同一份列表
  assert.equal(after.slots.length, 1, '切框架不应新建槽位')
  const active = activeSlots(after)
  assert.equal(active.length, 1, 'CUDA 下应有 1 个可用槽位（共享 GGUF 列表）')
  assert.equal(active[0].model, m.chat, '应沿用 Vulkan 当前用的模型（GGUF 各后端共用）')
})

test('1.9.57：没有 pinned 但有槽位时，用槽位模型回退', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: {}, // 完全没有 pinned
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  const after = h.store.get()
  assert.equal(after.backendPref, 'llamacpp-cuda')
  assert.equal(after.slots.length, 1, '共享列表：切框架不复制槽位')
  assert.equal(activeSlots(after)[0].model, m.chat)
})

test('1.9.57：回退时跳过模型文件已丢失的槽位（不能挑一个 422 出来）', async () => {
  const m = d9Models()
  const gone = path.join(m.dir, 'Deleted-Model.gguf') // 只在配置里，磁盘上没有
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: {},
    slots: [
      { id: 'stale-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: gone, role: 'chat', enabled: true, llm: true },
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  const after = h.store.get()
  assert.equal(after.backendPref, 'llamacpp-cuda', '应成功切换')
  assert.equal(after.slots.length, 2, '共享列表：不复制槽位')
  assert.equal(activeSlots(after).length, 2, '两个既有槽位都还在（stale 那个由面板提示）')
})

test('1.9.57：一个模型都没有时，报错文案要说清该怎么做', async () => {
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: {},
    slots: [],
  })
  const h = harness(cfg)
  h.service.ggufs = {} // 明确：一个已安装模型都没有
  await assert.rejects(
    () => h.manager.switchBackend({ id: 'llamacpp-cuda', load: false }),
    (e) => {
      assert.match(e.message, /GGUF/, '错误文案应指明缺的是 GGUF 模型')
      assert.match(e.message, /mods/, '应告诉用户把模型放进 mods 目录')
      return true
    },
  )
})

test('1.9.57 源码契约：candidate 有模型回退，且不再硬性要求先选', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'inference.mjs'), 'utf8')
  assert.match(src, /async function fallbackModelFor/, '应有 fallbackModelFor')
  assert.match(src, /wanted = await fallbackModelFor\(c, id\)/, 'candidate 应调用回退')
  // 旧的硬性报错不该再出现在「wanted 为空」的分支里
  assert.doesNotMatch(src, /if \(!wanted\) throw error\(400, '请先选择该框架的模型'\)/,
    '旧的「请先选择该框架的模型」硬报错应已被回退替代')
})

/* ============================================================================
 * 1.9.58：换框架时把整套槽位迁移过去
 *
 * 用户实测故障：「切换框架后，模型调用表消失了」。
 *
 * 日志还原（本机 2026-11-05 19:01–19:02）：
 *   19:01:36  切换框架 llamacpp-cuda 未指定模型 → 自动沿用 Ling-3.0
 *   19:01:37  推理框架已保存：llamacpp-cuda          ← 切换本身成功
 *   19:02:35  移除槽位 main-llamacpp-cuda（主槽位）   ← 用户点了「移除」
 *
 * 根因：切换只跟过去一个 chat 槽位，memory/translate/vision 留在 Vulkan，
 * 调用表里出现两行都叫 chat，用户以为重复就删了一个 —— 恰好是 CUDA 唯一的槽位。
 * ========================================================================== */

test('1.9.99：Vulkan→CUDA 切换后槽位列表共享（不复制、不迁移）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat },
    slots: [
      { id: 'memory-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.vision, role: 'memory', enabled: true, llm: false, embed: true },
      { id: 'translate-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.translate, role: 'translate', enabled: true, llm: true },
      { id: 'vision-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.vision, role: 'vision', enabled: true, llm: true },
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  const after = h.store.get()
  assert.equal(after.backendPref, 'llamacpp-cuda')
  assert.equal(after.slots.length, 4, '切换不应复制槽位，实际 ' + after.slots.length)
  const active = activeSlots(after)
  assert.equal(active.length, 4, 'CUDA 下应有 4 个可用槽位（同一个 GGUF 列表）')
  assert.equal(new Set(after.slots.map((s) => s.id)).size, 4, 'id 不应重复')
})

test('1.9.99：切换不复制槽位，切回去原样可用', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat },
    slots: [
      { id: 'translate-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.translate, role: 'translate', enabled: true, llm: true },
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  assert.equal(h.store.get().slots.length, 2, '切换后不应出现副本')
  await h.manager.switchBackend({ id: 'llamacpp-vulkan', load: false })
  assert.equal(h.store.get().slots.length, 2, '切回后仍是原来两个')
  assert.equal(activeSlots(h.store.get()).length, 2)
})

test('1.9.99：目标框架已有同模型槽位时也不会多建（共享列表）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat },
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
      { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  assert.equal(h.store.get().slots.length, 2, '共享列表：切换不新增任何槽位')
})

test('1.9.99：共享列表下槽位 id 保持唯一', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat },
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
      { id: 'vision-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.vision, role: 'vision', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.switchBackend({ id: 'llamacpp-cuda', load: false })
  const ids = h.store.get().slots.map((x) => x.id)
  assert.equal(new Set(ids).size, ids.length, 'id 不能重复：' + JSON.stringify(ids))
})

test('1.9.99 源码契约：槽位列表按族共享，切换不再复制', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'inference.mjs'), 'utf8')
  assert.match(src, /modelFamilyOfBackend\(id\)/, 'activeSlots 应按模型族匹配')
  assert.doesNotMatch(src, /migrateSlotsBetween\(c, prevBackend, id\)/, 'candidate 不应再调用迁移（否则会复制槽位）')
})

test('1.9.99：族内 0 槽位时启动推理自愈补建（存族名）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-cuda',
    pinned: { 'llamacpp-cuda': m.chat },
    slots: [],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.start({})
  const after = h.store.get()
  assert.equal(after.slots.length, 1, '应补建一个槽位')
  assert.equal(after.slots[0].backend, 'llamacpp', '共享槽位存族名，不绑具体框架')
  assert.match(after.slots[0].id, /^main-llamacpp/, 'id 应为 main-llamacpp')
  assert.equal(after.slots[0].model, m.chat)
  assert.equal(after.pinned['llamacpp-cuda'], m.chat)
})

test('1.9.99：其他框架同族槽位存在时不再补建（共享列表不重复）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-cuda',
    pinned: { 'llamacpp-cuda': m.chat },
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.start({})
  assert.equal(h.store.get().slots.length, 1, '共享列表：不再重复补建')
})
test('1.9.58：有槽位时不乱补建（自愈必须幂等）', async () => {
  const m = d9Models()
  const cfg = baseConfig({
    backendPref: 'llamacpp-vulkan',
    pinned: { 'llamacpp-vulkan': m.chat },
    slots: [
      { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: m.chat, role: 'chat', enabled: true, llm: true },
    ],
  })
  const h = d9Bind(harness(cfg), m)
  await h.manager.start({})
  await h.manager.start({})
  const vulkan = h.store.get().slots.filter((s) => s.backend === 'llamacpp-vulkan')
  assert.equal(vulkan.length, 1, '已有槽位时不该再补建，实际 ' + vulkan.length)
})

test('1.9.58：没有可用模型时不自愈（宁可不补，也不塞一个必失败的槽位）', async () => {
  const cfg = baseConfig({
    backendPref: 'llamacpp-cuda',
    pinned: {},
    slots: [],
  })
  const h = harness(cfg)
  h.service.ggufs = {}
  await h.manager.start({})
  const cuda = h.store.get().slots.filter((s) => s.backend === 'llamacpp-cuda')
  assert.equal(cuda.length, 0, '没有可用模型时不该凭空造槽位')
})
