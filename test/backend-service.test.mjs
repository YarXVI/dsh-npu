import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { BackendService } from '../lib/backend-service.mjs'
import { ConfigStore } from '../lib/config.mjs'
import { pickBackend, probeDevices } from '../lib/select.mjs'
import { planBackends } from '../lib/policy.mjs'
import { runtimeDir } from '../lib/runtimes.mjs'

const gpuIds = ['llamacpp-cuda', 'llamacpp-rocm', 'llamacpp-vulkan']
const deviceOf = {
  'llamacpp-cuda': 'CUDA0 NVIDIA 测试设备',
  'llamacpp-rocm': 'HIP0 AMD 测试设备',
  'llamacpp-vulkan': 'Vulkan0 测试设备',
}
const candidate = (id) => ({ id, label: id, reason: '测试候选' })
const hardware = { gpus: [{ vendor: 'nvidia', name: '测试 GPU' }], npus: [], available: true }

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-backend-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function injection(overrides = {}) {
  return {
    detectHardware: async () => hardware,
    installed: (_root, id) => `D:/fake/${id}/llama-server.exe`,
    isFile: () => true,
    probeDevices: async (exe) => ({ devices: [deviceOf[gpuIds.find((id) => exe.includes(id))] || deviceOf['llamacpp-cuda']] }),
    install: async () => assert.fail('不应下载运行时'),
    ...overrides,
  }
}

function state(svc) {
  return {
    pref: svc.pref, chosen: svc.chosen, exe: svc.exe, llamaExe: svc.llamaExe,
    devices: svc.devices, skipped: svc.skipped, resolvedAt: svc.resolvedAt,
    download: svc.download, hw: svc.hw, plan: svc.plan, key: svc._resolvedKey,
  }
}

test('modsDir 只确保目录，listModels 合并新旧目录并按真实路径去重，不移动文件', (t) => {
  const root = temp(t)
  const mods = path.join(root, 'Mods')
  const llama = path.join(mods, 'llamacpp')
  fs.mkdirSync(llama, { recursive: true })
  fs.mkdirSync(path.join(mods, 'flm'))
  const files = [
    [path.join(mods, 'old.gguf'), '旧模型'],
    [path.join(mods, 'same.gguf'), '根目录同名模型'],
    [path.join(llama, 'new.gguf'), '新模型'],
    [path.join(llama, 'same.gguf'), '子目录同名模型'],
    [path.join(mods, 'flm', 'flm.gguf'), 'FLM 模型'],
  ]
  for (const [file, data] of files) fs.writeFileSync(file, data)
  const before = files.map(([file]) => fs.statSync(file).mtimeMs)
  const svc = new BackendService({ root, inject: injection() })
  for (let n = 0; n < 2; n++) {
    assert.equal(svc.modsDir(), mods)
    const list = svc.listModels()
    assert.equal(list.length, 4)
    assert.equal(new Set(list.map((m) => m.path)).size, 4)
    assert.ok(list.some((m) => m.path === path.join(mods, 'old.gguf')))
    assert.ok(list.some((m) => m.path === path.join(llama, 'new.gguf')))
  }
  for (const [file, data] of files) assert.equal(fs.readFileSync(file, 'utf8'), data)
  assert.deepEqual(files.map(([file]) => fs.statSync(file).mtimeMs), before)
  assert.equal(fs.existsSync(path.join(llama, 'old.gguf')), false)
  const empty = new BackendService({ root: path.join(root, 'empty'), inject: injection() })
  empty.modsDir()
  // 1.9.79：ensureModsDir 会顺手建 `GGUF` 子目录（按格式分类），所以不会是空的
  assert.deepEqual(fs.readdirSync(path.join(root, 'empty', 'mods')), ['GGUF'])
})

test('旧根目录模型仍可显式移到回收站，不依赖 GET 隐式迁移', async (t) => {
  const root = temp(t)
  const svc = new BackendService({ root, inject: injection() })
  const file = path.join(svc.modsDir(), 'old.gguf')
  fs.writeFileSync(file, '测试模型')
  const removed = await svc.deleteModel('llamacpp-vulkan', 'old.gguf')
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(removed.movedTo, 'utf8'), '测试模型')
  assert.ok(removed.movedTo.startsWith(path.join(root, 'trash')))
})

test('slotFor 返回 backend，拒绝 find 对象或其他非字符串路径', () => {
  const svc = new BackendService({ inject: injection() })
  for (const id of gpuIds) {
    const slot = svc.slotFor(id, 'D:/models/model.gguf')
    assert.equal(slot.backend, id)
    assert.equal(slot.model, 'D:/models/model.gguf')
    assert.equal(slot.name, 'model')
    assert.equal(slot.enabled, true)
    assert.deepEqual(slot.args.slice(0, 2), ['-m', '{model}'])
  }
  for (const modelPath of [{ path: 'model.gguf' }, null, undefined, 12, ['model.gguf']]) {
    assert.throws(() => svc.slotFor('llamacpp-vulkan', modelPath), /modelPath.*字符串/)
  }
  assert.equal(svc.slotFor('llamacpp-vulkan', '   '), null)
  assert.equal(svc.slotFor('flm', 'flm-model'), null)
})

test('pickBackend 默认禁止下载，缺失运行时只返回跳过原因', async (t) => {
  let downloads = 0
  const result = await pickBackend(gpuIds.map(candidate), {
    root: path.join(temp(t), 'missing'),
    install: async () => { downloads++; throw new Error('不应调用') },
    probe: async () => assert.fail('缺失文件不应探测'),
  })
  assert.equal(downloads, 0)
  assert.equal(result.chosen, null)
  assert.equal(result.skipped.length, 3)
  assert.ok(result.skipped.every((s) => /未安装/.test(s.reason)))
})

test('已安装运行时优先，无需调用安装器', async (t) => {
  const root = temp(t)
  const dir = runtimeDir(root, 'llamacpp-vulkan')
  fs.mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, 'llama-server.exe')
  fs.writeFileSync(exe, '测试占位，绝不执行')
  let downloads = 0
  const result = await pickBackend([candidate('llamacpp-vulkan')], {
    root,
    install: async () => { downloads++; throw new Error('不应调用') },
    probe: async (file) => { assert.equal(file, exe); return { devices: [deviceOf['llamacpp-vulkan']] } },
  })
  assert.equal(result.exe, exe)
  assert.equal(result.chosen.id, 'llamacpp-vulkan')
  assert.equal(downloads, 0)
})

test('显式允许下载也先试较低排名的已安装后端', async () => {
  let downloads = 0
  const result = await pickBackend([candidate('llamacpp-rocm'), candidate('llamacpp-vulkan')], {
    root: 'D:/fake/runtimes',
    allowDownload: true,
    installed: (_root, id) => id === 'llamacpp-vulkan' ? 'D:/fake/vulkan.exe' : null,
    install: async () => { downloads++; return { exe: 'downloaded.exe' } },
    probe: async () => ({ devices: [deviceOf['llamacpp-vulkan']] }),
  })
  assert.equal(result.chosen.id, 'llamacpp-vulkan')
  assert.equal(downloads, 0)
})

test('仅 allowDownload=true 时允许调用注入安装器', async () => {
  let downloads = 0
  const opts = {
    root: 'D:/fake/runtimes', installed: () => null,
    install: async () => { downloads++; return { exe: 'fake.exe' } },
    probe: async () => ({ devices: [deviceOf['llamacpp-vulkan']] }),
  }
  await pickBackend([candidate('llamacpp-vulkan')], { ...opts, allowDownload: 'true' })
  assert.equal(downloads, 0)
  const result = await pickBackend([candidate('llamacpp-vulkan')], { ...opts, allowDownload: true })
  assert.equal(result.chosen.id, 'llamacpp-vulkan')
  assert.equal(downloads, 1)
})

for (const id of gpuIds) {
  test(`显式 llamaExe 只接受 ${id} 对应设备，不使用其他 GPU 或 CPU 充数`, async () => {
    const opts = { pref: id, llamaExe: 'D:/custom/server.exe', inject: injection() }
    const correct = deviceOf[id]
    const result = await pickBackend([], {
      ...opts,
      probe: async (exe) => { assert.equal(exe, opts.llamaExe); return { devices: ['CPU0 CPU', correct, 'RPC0 远端设备'] } },
    })
    assert.equal(result.chosen.id, id)
    assert.deepEqual(result.devices, [correct])
    for (const devices of [[], ['CPU0 CPU'], ['GPU0 通用设备'], ['RPC0 远端设备'],
      Object.values(deviceOf).filter((d) => d !== correct), [`CPU0 ${correct}`]]) {
      const rejected = await pickBackend([], { ...opts, probe: async () => ({ devices }) })
      assert.equal(rejected.chosen, null)
      assert.match(rejected.skipped[0].reason, /对应的 GPU 设备/)
    }
  })
}

test('ROCm 可识别 HIP 与 ROCm 标签，但不接受 CUDA 标签冒充', async () => {
  for (const device of ['HIP0 AMD 测试设备', 'ROCm0 AMD 测试设备']) {
    const result = await pickBackend([], {
      pref: 'llamacpp-rocm', llamaExe: 'D:/fake/rocm.exe', inject: injection(),
      probe: async () => ({ devices: [device] }),
    })
    assert.equal(result.chosen.id, 'llamacpp-rocm')
  }
})

test('错误显式路径不偷偷使用已安装副本，也不自动下载', async () => {
  let downloads = 0
  let probes = 0
  for (const llamaExe of ['D:/missing.exe', 'cmd.exe', '//host/share/server.exe', { path: 'server.exe' }]) {
    const result = await pickBackend([], {
      pref: 'llamacpp-vulkan', llamaExe, allowDownload: true,
      inject: injection({ isFile: () => false }),
      install: async () => { downloads++; return { exe: 'fake.exe' } },
      probe: async () => { probes++; return { devices: [deviceOf['llamacpp-vulkan']] } },
    })
    assert.equal(result.chosen, null)
  }
  assert.equal(downloads, 0)
  assert.equal(probes, 0)
})

test('probe 抛错或报告失败状态，即使包含正确设备也必须拒绝', async () => {
  const failures = [
    { ok: false }, { error: new Error('失败') }, { timedOut: true }, { code: 1 },
    { code: null }, { exitCode: 2 }, { status: 1 }, { signal: 'SIGTERM' },
  ]
  for (const failure of failures) {
    const result = await pickBackend([], {
      pref: 'llamacpp-cuda', inject: injection(),
      probe: async () => ({ devices: [deviceOf['llamacpp-cuda']], ...failure }),
    })
    assert.equal(result.chosen, null)
    assert.match(result.skipped[0].reason, /探测失败/)
  }
  const thrown = await pickBackend([], {
    pref: 'llamacpp-cuda', inject: injection(), probe: async () => { throw new Error('探测超时') },
  })
  assert.equal(thrown.chosen, null)
  assert.match(thrown.skipped[0].reason, /探测超时/)
})

function fakeChild(run) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => { child.killed = true }
  return {
    child,
    spawn: (_exe, args, opts) => {
      assert.deepEqual(args, ['--list-devices'])
      assert.equal(opts.windowsHide, true)
      queueMicrotask(() => run(child))
      return child
    },
  }
}

test('probeDevices 等待 close，完整解析 stdout/stderr，不启动真实进程', async () => {
  const fake = fakeChild((child) => {
    child.stdout.emit('data', 'Available devices:\n  CUDA0: NVIDIA 测试设备\n')
    child.emit('exit', 0)
    child.stderr.emit('data', 'HIP0: AMD 测试设备\nROCm1: AMD 测试设备\nVulkan0: 测试设备\n')
    child.emit('close', 0, null)
  })
  const result = await probeDevices('D:/fake/server.exe', { spawn: fake.spawn })
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.devices.length, 4)
})

for (const scenario of ['非零退出', '进程错误', '信号退出', '超时']) {
  test(`probeDevices ${scenario} 后拒绝已输出的设备信息`, async () => {
    const fake = fakeChild((child) => {
      child.stdout.emit('data', 'CUDA0: NVIDIA 测试设备\n')
      if (scenario === '非零退出') child.emit('close', 1, null)
      if (scenario === '进程错误') child.emit('error', new Error('模拟 spawn 错误'))
      if (scenario === '信号退出') child.emit('close', null, 'SIGTERM')
    })
    await assert.rejects(probeDevices('D:/fake/server.exe', { spawn: fake.spawn, timeoutMs: 10 }), /探测失败|探测超时/)
    assert.equal(fake.child.killed, scenario === '超时')
  })
}

test('probeDevices 同步 spawn 失败也拒绝', async () => {
  await assert.rejects(probeDevices('fake.exe', { spawn: () => { throw new Error('模拟同步错误') } }), /启动失败/)
})

test('prepare 无状态副作用、无下载、无目录创建；activate 同步提交偏好及结果', async (t) => {
  const root = path.join(temp(t), 'not-created')
  let downloads = 0
  let detections = 0
  const svc = new BackendService({
    root, pref: 'flm', flmExe: 'D:/fake/flm.exe',
    inject: injection({
      detectHardware: async () => { detections++; return hardware },
      install: async () => { downloads++; throw new Error('不应下载') },
    }),
  })
  svc.chosen = candidate('flm')
  svc.exe = svc.flmExe
  const before = state(svc)
  const prepared = await svc.prepare('llamacpp-cuda', { llamaExe: 'D:/custom/llamacpp-cuda.exe' })
  assert.deepEqual(Object.keys(prepared).sort(), ['chosen', 'devices', 'exe', 'skipped'])
  assert.equal(prepared.chosen.id, 'llamacpp-cuda')
  assert.deepEqual(state(svc), before)
  assert.equal(fs.existsSync(root), false)
  assert.equal(downloads, 0)
  assert.equal(detections, 1)
  const activated = svc.activate(prepared)
  assert.equal(activated, prepared)
  assert.equal(typeof activated.then, 'undefined')
  assert.equal(svc.pref, 'llamacpp-cuda')
  assert.equal(svc.llamaExe, 'D:/custom/llamacpp-cuda.exe')
  assert.equal(svc.exe, prepared.exe)
  assert.equal(svc.chosen, prepared.chosen)
  assert.equal(svc.devices, prepared.devices)
  assert.equal(svc.skipped, prepared.skipped)
  assert.ok(svc.resolvedAt > 0)
  assert.equal(svc._resolvedKey, svc._selectionKey())
  assert.deepEqual(await svc.resolve(), prepared)
  assert.equal(detections, 1)
})

test('prepare 失败或硬件探测抛错，不改变已激活状态', async () => {
  const svc = new BackendService({ pref: 'flm', inject: injection({ installed: () => null }) })
  svc.chosen = candidate('flm')
  svc.exe = 'old.exe'
  const before = state(svc)
  const result = await svc.prepare('llamacpp-cuda')
  assert.equal(result.chosen, null)
  assert.deepEqual(state(svc), before)
  svc.inject.detectHardware = async () => { throw new Error('模拟硬件检查失败') }
  await assert.rejects(svc.prepare('llamacpp-vulkan'), /模拟硬件检查失败/)
  assert.deepEqual(state(svc), before)
})

test('配置保存失败时不调用 activate，原运行态和磁盘保持一致', async (t) => {
  const root = temp(t)
  const store = new ConfigStore({ file: path.join(root, 'config.json'), defaults: { backendPref: 'flm' } })
  store.load()
  const svc = new BackendService({ root, pref: 'flm', inject: injection() })
  svc.chosen = candidate('flm')
  const before = state(svc)
  const prepared = await svc.prepare('llamacpp-cuda')
  t.mock.method(store, 'persist', () => { throw new Error('模拟磁盘写失败') })
  assert.throws(() => {
    store.save({ backendPref: 'llamacpp-cuda' })
    svc.activate(prepared)
  }, /模拟磁盘写失败/)
  assert.deepEqual(state(svc), before)
  assert.equal(store.config.backendPref, 'flm')
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).backendPref, 'flm')
})

test('resolve 缓存绑定 pref、root、runtimeRoot、flmExe、llamaExe，并支持 force 与超时', async () => {
  let probes = 0
  const svc = new BackendService({
    root: 'D:/fake/data', pref: 'llamacpp-cuda',
    inject: injection({ probeDevices: async () => { probes++; return { devices: Object.values(deviceOf) } } }),
  })
  assert.equal((await svc.resolve()).chosen.id, 'llamacpp-cuda')
  await svc.resolve()
  assert.equal(probes, 1)
  for (const [field, value] of [
    ['pref', 'llamacpp-vulkan'], ['root', 'D:/fake/another-data'], ['runtimeRoot', 'D:/fake/other-runtimes'],
    ['flmExe', 'D:/fake/new-flm.exe'], ['llamaExe', 'D:/fake/custom-server.exe'],
  ]) {
    const previous = probes
    svc[field] = value
    const result = await svc.resolve()
    assert.equal(probes, previous + 1, `${field} 改变必须重新探测`)
    assert.equal(result.chosen.id, svc.pref)
    await svc.resolve()
    assert.equal(probes, previous + 1)
  }
  const previous = probes
  await svc.resolve(true)
  assert.equal(probes, previous + 1)
  svc.resolvedAt -= 60001
  await svc.resolve()
  assert.equal(probes, previous + 2)
})

test('auto 激活后仍保留 auto 偏好；手动选择不可偷偷回退', async () => {
  const svc = new BackendService({ pref: 'auto', inject: injection() })
  const result = await svc.resolve()
  assert.equal(result.chosen.id, 'llamacpp-cuda')
  assert.equal(svc.pref, 'auto')
  svc.pref = 'llamacpp-rocm'
  svc.inject.probeDevices = async () => ({ devices: [deviceOf['llamacpp-vulkan']] })
  const failed = await svc.resolve()
  assert.equal(failed.chosen, null)
  assert.equal(svc.chosen, null)
  assert.equal(svc.pref, 'llamacpp-rocm')
  assert.deepEqual(failed.skipped.map((s) => s.id), ['llamacpp-rocm'])
})

test('resolve 在异步探测期间偏好变化时拒绝提交旧结果', async () => {
  let release
  let started
  const probing = new Promise((resolve) => { started = resolve })
  const svc = new BackendService({
    pref: 'llamacpp-cuda',
    inject: injection({ probeDevices: () => { started(); return new Promise((resolve) => { release = resolve }) } }),
  })
  const pending = svc.resolve()
  await probing
  svc.pref = 'llamacpp-vulkan'
  release({ devices: [deviceOf['llamacpp-cuda']] })
  await assert.rejects(pending, /探测期间已改变/)
  assert.equal(svc.pref, 'llamacpp-vulkan')
  assert.equal(svc.chosen, null)
  assert.equal(svc.resolvedAt, 0)
})

test('resolve 缺失运行时时不得下载；inspect 使用注入硬件检查', async (t) => {
  let downloads = 0
  const svc = new BackendService({
    root: temp(t), inject: injection({ installed: () => null, install: async () => { downloads++; throw new Error('不应下载') } }),
  })
  assert.equal((await svc.resolve(true)).chosen, null)
  assert.equal(downloads, 0)
  const report = await svc.inspect()
  assert.equal(report.hardware, hardware)
  assert.equal(report.plan[0].id, 'llamacpp-cuda')
})

test('plan 仅在 AMD NPU 存在时推荐 FLM，保留 CUDA/ROCm/Vulkan 顺序', () => {
  for (const [vendor, expected] of [
    ['nvidia', ['llamacpp-cuda', 'llamacpp-vulkan']],
    ['amd', ['llamacpp-rocm', 'llamacpp-vulkan']],
    ['intel', ['llamacpp-vulkan']],
  ]) {
    assert.deepEqual(planBackends({ gpus: [{ vendor, name: 'GPU' }], npus: [] }).map((p) => p.id), expected)
    assert.deepEqual(planBackends({ gpus: [{ vendor, name: 'GPU' }], npus: [{ vendor: 'intel' }] }).map((p) => p.id), expected)
    assert.deepEqual(planBackends({ gpus: [{ vendor, name: 'GPU' }], npus: [{ vendor: 'intel' }, { vendor: 'amd', name: 'NPU' }] }).map((p) => p.id), ['flm', ...expected])
  }
  assert.deepEqual(planBackends(null).map((p) => p.id), ['llamacpp-vulkan'])
  assert.deepEqual(planBackends({ npus: [{ vendor: 'qualcomm' }], gpus: [{ vendor: 'nvidia', virtual: true }] }).map((p) => p.id), ['llamacpp-vulkan'])
})

test('1.9.79 backendStates 带上当前构建号（读固定目录的 .version）', (t) => {
  const root = temp(t)
  const dir = path.join(root, 'runtimes', 'llama-cuda')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'MZ')
  fs.writeFileSync(path.join(dir, '.version'), 'b13024\n')
  const svc = new BackendService({ root, inject: injection() })
  const be = svc.backendStates().find((b) => b.id === 'llamacpp-cuda')
  assert.ok(be, '应有 llamacpp-cuda 这一项')
  assert.equal(be.installed, true)
  assert.equal(be.version, 'b13024', '面板「推理运行时」要能显示当前构建号')
})
