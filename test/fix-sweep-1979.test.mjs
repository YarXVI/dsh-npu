/**
 * 1.9.79「逐寸排查」回归：切框架链路 + 配置归一化 + 设备解析。
 *
 * 覆盖的是本轮真机/静态审计确认过的缺陷：
 *   1. candidate() 的 strata 分支引用了未声明变量 `found`（切 Strata 100% 失败）；
 *   2. 重建槽位只继承一半语义字段（alias / tasks / extraArgs / preset / think 被清）；
 *   3. embed 槽位显式填的 mmproj 在归一化时被无条件清空；
 *   4. mapInventory 丢掉 vramShared / vramNote / integrated（核显「共享」标注永不显示）；
 *   5. parseUsingName 把 `using CUDA0 for GPU acceleration` 的尾巴当设备名。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInferenceManager } from '../lib/inference.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { mapInventory, parseDeviceEvidence } from '../lib/devices.mjs'

function tmpFile(ext = '.gguf') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-sweep-'))
  const file = path.join(dir, 'model' + ext)
  fs.writeFileSync(file, '')
  return { dir, file }
}

function makeManager(cfg, { captured = { defs: [] } } = {}) {
  let current = structuredClone(cfg)
  const store = {
    get: () => current,
    save: (patch) => {
      current = { ...current, ...structuredClone(patch) }
      return { config: current, warnings: [], changed: Object.keys(patch || {}), revision: 'r1' }
    },
    revision: () => 'r1',
    models: {},
  }
  const service = {
    root: '', flmExe: '', llamaExe: '', chosen: null, exe: '', devices: [],
    // 测试里 service.find 就是「把传入的名字映射到盘上文件」，绝对路径原样返回
    find: (m) => (path.isAbsolute(String(m || '')) ? { path: String(m) } : null),
    slotFor: (backend, file) => ({
      id: 'built', backend, model: file, name: 'model', alias: 'model',
      role: 'chat', args: [], contextWindow: 4096, idleSec: 180,
    }),
    prepare: async (id) => ({ chosen: { id, label: id }, exe: 'C:/fake.exe', devices: [] }),
    activate: () => {},
    backendStates: () => [],
    download: null,
  }
  const supervisor = {
    withExclusive: (fn) => fn(),
    killAll: () => {},
    updateSlots: (defs) => { captured.defs = defs },
    ensure: async () => {},
    status: () => ({ slots: [], switching: false }),
    slots: new Map(),
    opts: {},
  }
  const mgr = createInferenceManager({
    store, service, supervisor,
    apply: () => {},
    models: async () => ({ flm: [], gguf: [] }),
    log: () => {},
  })
  return { mgr, store, supervisor, captured, service }
}

test('1.9.79 切到 Strata 变体不再抛 ReferenceError（found 未定义）', async () => {
  const { file } = tmpFile()
  const cfg = {
    schema: 2, backendPref: 'llamacpp-cuda', slots: [], pinned: {}, runtimeEnabled: true,
    dataRoot: path.dirname(file),
  }
  const { mgr } = makeManager(cfg)
  let err = null
  try {
    await mgr.switchBackend({ id: 'strata-cuda', model: file })
  } catch (e) { err = e }
  // 本机装了 Strata 时应当得到「不支持这个模型」的 422；没装时直接成功。
  // 两种都可以，唯一不允许的是 ReferenceError。
  assert.ok(!(err instanceof ReferenceError), '不能是 ReferenceError：' + (err && err.stack))
  assert.ok(!/found is not defined/.test(String(err && err.message)), '不能是 found 未定义：' + (err && err.message))
})

test('1.9.79 重建槽位必须继承 alias / tasks / extraArgs / preset / think', async () => {
  const { file } = tmpFile()
  const oldSlot = {
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: file,
    alias: 'translator', role: 'translate', name: 'translator',
    tasks: ['translate', 'chat'], extraArgs: ['-ngl', '99'], preset: { ngl: 99 },
    think: false, enabled: true, contextWindow: 2048, idleSec: 30, llm: true, embed: false,
  }
  const cfg = {
    schema: 2, backendPref: 'llamacpp-cuda', slots: [oldSlot], pinned: { 'llamacpp-cuda': file },
    runtimeEnabled: true, dataRoot: path.dirname(file),
  }
  const { mgr, captured } = makeManager(cfg)
  await mgr.switchBackend({ id: 'llamacpp-cuda', model: file })
  const slot = captured.defs.find((s) => s.id === 'chat-llamacpp-cuda') || captured.defs[0]
  assert.ok(slot, '应当有槽位投影')
  assert.equal(slot.alias, 'translator', '自定义调用名不能被重置')
  assert.deepEqual(slot.tasks, ['translate', 'chat'], '任务勾选不能被清空')
  assert.deepEqual(slot.extraArgs, ['-ngl', '99'], '模型级启动参数不能被清空')
  assert.deepEqual(slot.preset, { ngl: 99 })
  assert.equal(slot.think, false)
})

test('1.9.79 embed 槽位显式填的 mmproj 不能被归一化清空', () => {
  const n = normalizeConfig({
    schema: 2, dataRoot: os.tmpdir(),
    slots: [{
      id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: 'D:/m/WeMM-Embedding-2B.gguf', llm: false, embed: true,
      mmproj: 'D:/m/mmproj-WeMM-F16.gguf',
    }],
  })
  const slot = n.config.slots[0]
  assert.equal(slot.mmproj, 'D:/m/mmproj-WeMM-F16.gguf', '显式投影文件必须保留')
  // 2026-12-23 新默认：embed 槽位同目录附带 mmproj 也自动挂载
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-embed-mmproj-'))
  try {
    const main = path.join(dir, 'WeMM-Embedding-2B.gguf')
    const proj = path.join(dir, 'mmproj-WeMM-Embedding.gguf')
    fs.writeFileSync(main, '')
    fs.writeFileSync(proj, '')
    const n2 = normalizeConfig({
      schema: 2, dataRoot: os.tmpdir(),
      slots: [{ id: 'memory2', backend: 'llamacpp-cuda', model: main, llm: false, embed: true }],
    })
    assert.equal(n2.config.slots[0].mmproj, proj, '同目录附带 mmproj 默认挂载（embed 槽位也一样）')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('1.9.79 mapInventory 必须透传集成显卡的共享显存标注', () => {
  const { gpus } = mapInventory({
    gpus: [{
      name: 'AMD Radeon(TM) 8060S Graphics', vendor: 'amd', virtual: false,
      vramMB: 16282, integrated: true, vramShared: true, vramNote: '其中共享系统内存 15.6 GB',
    }],
    inventory: [],
  })
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].integrated, true)
  assert.equal(gpus[0].vramShared, true)
  assert.match(String(gpus[0].vramNote), /共享系统内存/)
})

test('1.9.79 设备证据：using CUDA0 for GPU acceleration 不能把尾巴当设备名', () => {
  const ev = parseDeviceEvidence([
    'llama_prepare_model_devices: using CUDA0 for GPU acceleration',
    'load_tensors: offloaded 33/33 layers to GPU',
  ].join('\n'))
  assert.equal(ev.deviceId, 'CUDA0')
  assert.ok(!/for GPU acceleration/i.test(ev.deviceName), '设备名不能是说明性尾巴：' + JSON.stringify(ev.deviceName))
  assert.equal(ev.onGpu, true)
})

/* ────────────────────────────────────────────────────────────────────────────
 * 前端/接线层的源码契约（这几处没有纯函数可测，但都是「必崩/必不生效」级别）
 * ────────────────────────────────────────────────────────────────────────── */

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const CLIENT_SRC = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
const PROBE_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'probe.mjs'), 'utf8')
const SUP_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'supervisor.mjs'), 'utf8')

test('1.9.79 前端「启动参数」保存不能把 String(array) 当数组再 .join()', () => {
  assert.ok(
    !/const prevText = String\(target\.saved \|\| \[\]\)\.join/.test(CLIENT_SRC),
    'String(array) 已经是字符串，再 .join 必抛 TypeError（保存按钮 100% 失效）',
  )
  assert.match(CLIENT_SRC, /String\(\(target\.saved \|\| \[\]\)\.join\(' '\)\)\.trim\(\)/)
})

test('1.9.79 长任务轮询：放行条件与响应丢弃条件必须同源', () => {
  assert.match(CLIENT_SRC, /if \(g\.pending && !g\.pollDuringPending\) return/)
  assert.match(CLIENT_SRC, /\(g\.pending && !g\.pollDuringPending\) \|\| gen !== g\.gen/)
  assert.match(CLIENT_SRC, /absorb\(data, !!\(g\.pending && g\.pollDuringPending\)\)/)
})

test('1.9.79 切换框架 / 启动推理成功后必须刷新 /slots 快照', () => {
  const switchBlock = CLIENT_SRC.slice(CLIENT_SRC.indexOf("post('backend', body, '切换框架'"))
  const switchEnd = switchBlock.indexOf('}, {')
  assert.ok(switchBlock.slice(0, switchEnd).includes('refreshMultiSlots()'), '切换框架后要 refreshMultiSlots()')
  const startBlock = CLIENT_SRC.slice(CLIENT_SRC.indexOf("post('backend', body, '启动推理'"))
  const startEnd = startBlock.indexOf('})')
  assert.ok(startBlock.slice(0, startEnd).includes('refreshMultiSlots()'), '启动推理后要 refreshMultiSlots()')
})

test('1.9.79 Strata 状态提示读 state.backends，不读 securityOf 上不存在的字段', () => {
  assert.ok(!/\(sec\.backends \|\| \{\}\)\.strata/.test(CLIENT_SRC), 'securityOf 没有 backends 字段')
  // 1.9.79：写法收敛成 `(s.backends || {}).strata`（之前是 `(s && s.backends) || {}`，语义相同）
  assert.match(CLIENT_SRC, /\(s\.backends \|\| \{\}\)\.strata/)
})

test('1.9.79 面板要消费 /slots 的 lastError（失败不能显示成绿色已加载）', () => {
  assert.match(CLIENT_SRC, /x\.lastError && Number\(x\.lastError\.status\) >= 500/)
  assert.match(CLIENT_SRC, /s\.lastError && Number\(s\.lastError\.status\) >= 500/)
  assert.ok(!/s\.error \|\| s\.failed === true\)\)/.test(CLIENT_SRC), 'status() 不产出 error/failed')
})

test('1.9.79 负载采样传真实后端，不传 backendPref（默认是 auto）', () => {
  assert.ok(!/backend: String\(c\.backendPref \|\| ''\),/.test(INDEX_SRC), '不能把 auto 传给 loadMonitor')
  assert.match(INDEX_SRC, /const activeBackend = selectedBackend\(c\)/)
})

test('1.9.79 FLM 自检只认 AMD NPU（Intel/Qualcomm 的 NPU 跑不了 FLM）', () => {
  assert.match(PROBE_SRC, /hw\.npus\.some\(\(n\) => n && n\.vendor === 'amd'\)/)
  assert.match(PROBE_SRC, /本机无 AMD NPU/)
})

test('1.9.79 Job 自检要看 jobAssigns（建了 Job 不等于进过进程）', () => {
  assert.match(PROBE_SRC, /jobAssigns/)
  assert.match(PROBE_SRC, /jobAssigns === 0/)
})

test('1.9.79 preset / mmproj 必须进启动签名（改了参数才不会继续用旧的）', () => {
  assert.match(SUP_SRC, /'reusePort', 'alias', 'preset', 'mmproj', 'mtp'\]/)
})

test('1.9.79 外部服务回收后要保留对外 model id（否则 /v1/models 给的 id 自己 404）', () => {
  const ownedIdx = SUP_SRC.indexOf('if (owned) {')
  assert.ok(ownedIdx > 0)
  const head = SUP_SRC.slice(ownedIdx, ownedIdx + 1200)
  assert.ok(!/s\.routerModel = null/.test(head), 'owned 分支不能再清 routerModel')
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：切到 Strata 时的默认模型
 *
 * 只把 llama.cpp 的候选（mods 里的 GGUF）搬过来是不够的：本机 mods 里是 Ling / LFM /
 * 翻译模型，Strata 一个都不支持。而 Strata 自己已经下好的模型在它的数据目录里，
 * 插件从来没扫过 —— 于是面板上「切到 Strata」永远 422，用户也不知道该往输入框填什么。
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 切到 strata 不带模型：优先采用 Strata 数据目录里的模型', async (t) => {
  const strataModels = path.join(process.env.LOCALAPPDATA || '', 'Strata', 'Strata-data', 'models')
  if (!process.env.LOCALAPPDATA || !fs.existsSync(strataModels)) {
    return t.skip('本机没有 Strata 数据目录（%LOCALAPPDATA%\\Strata\\Strata-data\\models）')
  }
  const cfg = {
    schema: 2, backendPref: 'llamacpp-cuda', slots: [], pinned: {}, runtimeEnabled: true,
    dataRoot: os.tmpdir(), strataExe: '', strataDataDir: '',
  }
  const { mgr, captured } = makeManager(cfg)
  let err = null
  try { await mgr.switchBackend({ id: 'strata-cuda' }) } catch (e) { err = e }
  assert.equal(err, null, '不应抛错：' + (err && err.message))
  const slot = captured.defs.find((s) => s.backend === 'strata-cuda')
  assert.ok(slot, '应当建出 strata 槽位')
  assert.match(String(slot.model), /Strata-data[\\/]models[\\/]/i,
    '默认模型应来自 Strata 数据目录，实际：' + slot.model)
  // normalizeSlot 会把空 args 数组整个删掉（等价于「没有参数」），两种形态都算对
  assert.ok(!slot.args || slot.args.length === 0, 'strata 槽位不应带 llama-server 参数')
})

test('1.9.79 切到 strata：pinned 里的 Strata 模型优先于目录扫描', async (t) => {
  // 环境依赖：没有可用的 Strata 终端时，candidate 会跳过 scan（建槽位留给 prepare 报错），
  // 这条断言就没有意义了。本机 Strata 被移除后正是这种情况 —— 跳过而不是假装失败。
  const { resolveStrataLauncher } = await import('../lib/strata.mjs')
  if (!resolveStrataLauncher('')) return t.skip('本机没有可用的 Strata 终端')
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-pin-'))
  const model = path.join(fakeDir, 'pinned-model')
  fs.mkdirSync(model)
  const cfg = {
    schema: 2, backendPref: 'llamacpp-cuda', slots: [], pinned: { strata: model },
    runtimeEnabled: true, dataRoot: os.tmpdir(),
  }
  const { mgr } = makeManager(cfg)
  // 这个目录没有模型文件，strataScanModel 会拒绝 —— 正好证明 pinned 被选中（错误里带这个路径）
  let err = null
  try { await mgr.switchBackend({ id: 'strata-cuda' }) } catch (e) { err = e }
  assert.ok(err, '空目录应当被 Strata scan 拒绝')
  assert.match(String(err.message), /pinned-model|不支持|not supported/i,
    '应当拿 pinned 的路径去校验，实际：' + err.message)
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：slot.mmproj 与模板 args 里的 --mmproj 是同一件事的两份数据
 *
 * 真实配置（memory 槽位）里 args 带着 slotFor 生成的 `--mmproj <path>`，
 * 结构字段 mmproj 是另一份。router 的 INI 生成器会把模板翻译成键值，
 * 于是「结构字段清空后 INI 里仍有 mmproj 行」「改结构字段不生效」。
 * ────────────────────────────────────────────────────────────────────────── */

test('2026-12-23 embedding 槽位自动修正时保留已挂的 mmproj/args（默认挂载新语义）', () => {
  const n = normalizeConfig({
    schema: 2, dataRoot: os.tmpdir(),
    slots: [{
      id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: 'D:/m/WeMM-Embedding-2B-Q4_K_M.gguf', llm: true, embed: false,
      mmproj: 'D:/m/mmproj-WeMM.gguf',
      args: ['-m', '{model}', '--mmproj', 'D:/m/mmproj-WeMM.gguf', '-c', '4096'],
    }],
  })
  const s = n.config.slots[0]
  assert.equal(s.llm, false, '应改为向量槽位')
  assert.equal(s.embed, true)
  assert.equal(s.mmproj, 'D:/m/mmproj-WeMM.gguf', '附带 mmproj 按新默认挂载保留')
  assert.ok((s.args || []).some((a) => String(a).includes('mmproj')),
    'args 里的 --mmproj 必须保留：' + JSON.stringify(s.args))
  assert.deepEqual(s.args, ['-m', '{model}', '--mmproj', 'D:/m/mmproj-WeMM.gguf', '-c', '4096'])
})

test('1.9.79 结构字段 mmproj 与 args 不一致时，以结构字段为准', () => {
  const n = normalizeConfig({
    schema: 2, dataRoot: os.tmpdir(),
    slots: [{
      id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: 'D:/m/LFM3-Omni-2B-Q4_K_M.gguf',
      mmproj: 'D:/m/mmproj-NEW.gguf',
      args: ['--mmproj', 'D:/m/mmproj-OLD.gguf', '--mmproj=D:/m/mmproj-OLD2.gguf'],
    }],
  })
  const s = n.config.slots[0]
  assert.deepEqual(s.args, ['--mmproj', 'D:/m/mmproj-NEW.gguf', '--mmproj=D:/m/mmproj-NEW.gguf'])
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：未加载的 llama.cpp 槽位，对外 id 必须已经是 router 段名
 *
 * 原来只有「加载过」（routerModel 有值）时才给段名；首次请求前掉进 modelIdsOf
 * 分支，广告出文件名主干。同一个模型在「刚启动」和「已加载」两种状态下 id 不同。
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 未加载的 llama.cpp 槽位对外 id 就是 router 段名（alias）', async () => {
  const { NpuSupervisor } = await import('../lib/supervisor.mjs')
  const sup = Object.create(NpuSupervisor.prototype)
  sup.slots = new Map([
    ['vision-llamacpp-cuda', {
      id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', enabled: true,
      model: 'D:/mods/LFM3-Omni-2B-GGUF/LFM3-Omni-2B-Q4_K_M.gguf',
      alias: 'vision', name: 'vision', routerModel: null,
    }],
    ['memory-llamacpp-cuda', {
      id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda', enabled: true,
      model: 'D:/mods/WeMM-Embedding-2B-GGUF/WeMM-Embedding-2B-Q4_K_M.gguf',
      alias: 'memory', name: 'memory', routerModel: 'memory',
    }],
    ['chat-flm', {
      id: 'chat-flm', backend: 'flm', enabled: true, model: 'qwen3.5:0.8b',
      alias: 'chat', name: 'chat', routerModel: null,
    }],
  ])
  const ids = sup._advertisedModels()
  assert.ok(ids.includes('vision'), '未加载的 llama 槽位要给段名，实际：' + JSON.stringify(ids))
  assert.ok(!ids.some((x) => /LFM3-Omni/.test(x)), '不能广告文件名主干：' + JSON.stringify(ids))
  assert.ok(ids.includes('memory'))
  // flm 槽位保持原行为：优先广告「短模型名」（不是 alias）
  assert.ok(ids.some((x) => /qwen3\.5/.test(x)), 'flm 槽位仍按短模型名广告，实际：' + JSON.stringify(ids))
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：npu_vision 指定 role 时必须校验多模态
 *
 * 原来只判 mode==='chat'，于是 npu_vision(role='chat') 会把纯文本槽位当能看图：
 * 先花 30–180 秒加载模型，再把带 image_url 的请求发过去，最后拿到 500。
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 npu_vision 指定没有 mmproj 的 role 时当场拒绝', async () => {
  const { resolveRoleSlot } = await import('../lib/agent-tools.mjs')
  const cfg = {
    backendPref: 'llamacpp-cuda',
    slots: [
      { id: 'chat', backend: 'llamacpp-cuda', model: 'D:/m/chat.gguf', role: 'chat', alias: 'chat', name: 'chat', llm: true, embed: false, enabled: true },
      { id: 'vision', backend: 'llamacpp-cuda', model: 'D:/m/vision.gguf', role: 'vision', alias: 'vision', name: 'vision', llm: true, embed: false, mmproj: 'D:/m/mmproj.gguf', enabled: true },
    ],
  }
  const status = { slots: [] }
  const bad = resolveRoleSlot(cfg, status, 'chat', { mode: 'vision' })
  assert.equal(bad.ok, false, '没有 mmproj 的 role 不能看图')
  assert.match(bad.message, /mmproj/)
  assert.match(bad.message, /vision/, '应提示真正能看图的 role')
  const good = resolveRoleSlot(cfg, status, 'vision', { mode: 'vision' })
  assert.equal(good.ok, true)
  assert.equal(good.role, 'vision')
  // 不带 role 时仍然自动挑多模态槽位
  const auto = resolveRoleSlot(cfg, status, '', { mode: 'vision' })
  assert.equal(auto.ok, true)
  assert.equal(auto.role, 'vision')
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：指定了 role 就不能静默换成别的模型
 *
 * 实测 npu_run({role:'memory', task:'summarize'}) 返回的是 role=chat 的结果：
 * memory 是向量槽位，accepts 不成立 → `|| byTask` 回落。调用方以为拿到的是
 * memory 的输出，实际来源完全不同。
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 指定 role 但该 role 做不了这个任务 → 报错，不静默换模型', async () => {
  const { resolveRoleSlot } = await import('../lib/agent-tools.mjs')
  const cfg = {
    backendPref: 'llamacpp-cuda',
    slots: [
      { id: 'chat', backend: 'llamacpp-cuda', model: 'D:/m/chat.gguf', role: 'chat', alias: 'chat', name: 'chat', llm: true, embed: false, enabled: true },
      { id: 'memory', backend: 'llamacpp-cuda', model: 'D:/m/embed.gguf', role: 'memory', alias: 'memory', name: 'memory', llm: false, embed: true, enabled: true },
    ],
  }
  const status = { slots: [] }
  const bad = resolveRoleSlot(cfg, status, 'memory', { task: 'summarize' })
  assert.equal(bad.ok, false, '不能把 memory 的请求转给 chat')
  assert.match(bad.message, /memory/)
  assert.match(bad.message, /role=chat/, '要告诉调用方该用哪个 role')
  // 正确的 role 仍然能命中
  const good = resolveRoleSlot(cfg, status, 'chat', { task: 'summarize' })
  assert.equal(good.ok, true)
  assert.equal(good.role, 'chat')
  // role 名写错也要报错，而不是随便挑一个
  const typo = resolveRoleSlot(cfg, status, 'summerize', { task: 'summarize' })
  assert.equal(typo.ok, false)
  assert.match(typo.message, /没有 role\/别名\/id/)
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：更新装完后清掉旧版本 + 面板刷新
 *
 * 用户要求：「下载安装完成后刷新一次面板并删除旧版本」。
 * 本机 runtimes 里曾同时躺着 llamacpp-cuda-b11871 / -b12100 / -b12182.staging-*，
 * 每个 CUDA 包 260 MB + cudart 391 MB —— 不清理就是几个 GB 的死重量。
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 cleanupOldRuntimes：删同变体旧构建与失败残留，保留新装与其它变体', async () => {
  const { cleanupOldRuntimes } = await import('../lib/framework-update.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-cleanup-'))
  const rt = path.join(root, 'runtimes')
  fs.mkdirSync(rt, { recursive: true })
  for (const name of [
    'llamacpp-cuda-b11871',
    'llamacpp-cuda-b12100',
    'llamacpp-cuda-b13024',                       // 新装的，要保留
    'llamacpp-cuda-b12182.staging-1794067413998', // 失败安装残留，要删
    'llamacpp-cuda-b12000.old-1700000000000',     // 改名残留，要删
    'llamacpp-vulkan-b12110',                     // 别的变体，不能碰
    'Strata',                                     // 框架目录，不能碰
  ]) fs.mkdirSync(path.join(rt, name), { recursive: true })
  const res = cleanupOldRuntimes(root, {
    variant: 'llamacpp-cuda',
    keep: [path.join(rt, 'llamacpp-cuda-b13024')],
  })
  assert.deepEqual(res.failed, [], '不应有删除失败')
  assert.ok(res.removed.includes('llamacpp-cuda-b11871'))
  assert.ok(res.removed.includes('llamacpp-cuda-b12100'))
  assert.ok(res.removed.includes('llamacpp-cuda-b12182.staging-1794067413998'))
  assert.ok(res.removed.includes('llamacpp-cuda-b12000.old-1700000000000'))
  assert.ok(fs.existsSync(path.join(rt, 'llamacpp-cuda-b13024')), '新装目录必须保留')
  assert.ok(fs.existsSync(path.join(rt, 'llamacpp-vulkan-b12110')), '别的变体不能动')
  assert.ok(fs.existsSync(path.join(rt, 'Strata')), '框架目录不能动')
  fs.rmSync(root, { recursive: true, force: true })
})

