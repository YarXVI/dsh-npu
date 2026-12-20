/**
 * 2026-12-20：切 Strata 后端时，启动参数/显卡绑定必须跟随目标厂商。
 * 复现：strata-cuda + deviceBinding.strata=1（NVIDIA）切到 strata-hip（AMD）后，
 * 不能仍是 --backend amd --gpu 1（1 是 NVIDIA 物理卡）；诊断摘要也必须同步显示 --gpu 0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { alignStrataDeviceBinding } from '../lib/devices.mjs'
import { createInferenceManager } from '../lib/inference.mjs'
import { summarizeStrataStartupArgs } from '../lib/strata-service.mjs'

const GPUS = [
  { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
  { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
]

function makeManager(cfg, extra = {}) {
  let c = structuredClone(cfg)
  const store = {
    get: () => c,
    revision: () => 'rev-switch',
    save: (patch) => { c = { ...c, ...structuredClone(patch) }; return { warnings: [], changed: Object.keys(patch || {}), revision: 'rev-switch' } },
  }
  const service = {
    root: '', flmExe: '', llamaExe: '', chosen: null, exe: '', devices: [],
    async prepare(id) { return { chosen: { id, label: id }, exe: 'C:/fake/' + id + '.exe', devices: [], skipped: [] } },
    activate() {},
    find(name) { return String(name || '').endsWith('.gguf') ? { path: name } : null },
    slotFor(backend, filePath, opts = {}) { return { backend, model: filePath, contextWindow: opts.contextWindow, idleSec: opts.idleSec, args: [], name: 'm' } },
    flmSpawnEnv: () => ({}),
  }
  const supervisor = {
    opts: { runtimeEnabled: cfg.runtimeEnabled !== false }, slots: new Map(),
    status: () => ({ switching: false, slots: [] }),
    withExclusive: (fn) => fn(),
    killAll() {},
    updateSlots() {},
    async ensure() {},
  }
  const manager = createInferenceManager({
    store, service, supervisor, apply() {}, models: async () => ({ flm: [], gguf: [] }), log: () => {},
    ogaInspect: async () => ({ ready: false, reason: 'n/a', installed: false, available: false }), ...extra,
  })
  return { manager, store }
}

test('alignStrataDeviceBinding：按目标后端厂商迁移物理卡序号，无匹配卡则清空为自动', () => {
  assert.deepEqual(alignStrataDeviceBinding({ strata: '1' }, 'strata-hip', GPUS), {
    binding: { strata: '0' }, changed: true, from: '1', to: '0', reason: 'vendor-mismatch',
  }, 'NVIDIA 1 号卡 → 切 HIP 应改绑 AMD 0 号卡')
  assert.deepEqual(alignStrataDeviceBinding({ strata: '0' }, 'strata-hip', GPUS), {
    binding: { strata: '0' }, changed: false, from: '0', to: '0',
  }, '已是 AMD 卡不改')
  assert.deepEqual(alignStrataDeviceBinding({ strata: '0' }, 'strata-cuda', GPUS), {
    binding: { strata: '1' }, changed: true, from: '0', to: '1', reason: 'vendor-mismatch',
  }, 'AMD 卡 → 切 CUDA 应改绑 NVIDIA 1 号卡')
  assert.equal(alignStrataDeviceBinding({ strata: '' }, 'strata-hip', GPUS).changed, false, '自动绑定不强行指定卡')
  assert.deepEqual(alignStrataDeviceBinding({ strata: '1' }, 'strata-sycl', GPUS), {
    binding: { strata: '' }, changed: true, from: '1', to: '', reason: 'no-compatible-gpu',
  }, '没有 Intel 卡时清空为自动，不能把 NVIDIA 卡号传给 SYCL')
  assert.equal(alignStrataDeviceBinding({ strata: '1' }, 'strata-hip', []).changed, false, '拿不到硬件清单时保留原绑定')
  assert.equal(alignStrataDeviceBinding({ strata: '1' }, 'llamacpp-cuda', GPUS).changed, false, '非 Strata 后端不处理')
  // 物理下标按原始数组算（虚拟卡占位仍保留下标，界面 value 也是 g.index）
  const withVirtual = [{ vendor: 'amd' }, { vendor: 'nvidia', virtual: true }, { vendor: 'nvidia' }]
  assert.equal(alignStrataDeviceBinding({ strata: '0' }, 'strata-cuda', withVirtual).to, '2')
})

test('切 Strata 后端：strata-cuda(gpu1) → strata-hip 自动改为 AMD(gpu0)，诊断摘要同步；切回恢复 gpu1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-switch-gpu-'))
  try {
    const model = path.join(dir, 'qwen4.gguf')
    fs.writeFileSync(model, 'fake')
    const launcher = { root: dir, python: path.join(dir, 'python.exe'), script: path.join(dir, 'strata.py') }
    const cfg = {
      schema: 2, provider: 'npu-local', displayName: 'switch', dataRoot: dir, backendPref: 'strata-cuda', mode: 'gpu',
      runtimeEnabled: true, runtimePaths: {}, pinned: { 'strata-cuda': model },
      slots: [{ id: 'chat-strata-cuda', backend: 'strata-cuda', model, enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 128000, preset: { thinking: 'on' }, extraArgs: [], name: 'qwen4' }],
      hybrid: { enabled: false, mode: 'oga' }, oga: {}, deviceBinding: { strata: '1' }, lazyLoad: {},
    }
    let hwCalls = 0
    const { manager, store } = makeManager(cfg, {
      getHardware: async () => { hwCalls += 1; return { gpus: GPUS } },
      strataLauncher: () => launcher,
      strataProbe: async () => ({ available: true, version: '0.2.35', ...launcher, reason: '' }),
      strataScan: async () => ({ ok: true, family: 'test', arch: 'test', files: {}, problems: [], reason: '' }),
    })
    const argsText = (config) => summarizeStrataStartupArgs(config)[0].args.join(' ')
    assert.match(argsText(cfg), /--backend nvidia --gpu 1$/)

    await manager.switchBackend({ id: 'strata-hip' })
    const hip = store.get()
    assert.equal(hip.backendPref, 'strata-hip')
    assert.equal(hip.slots[0].backend, 'strata-hip')
    assert.equal(hip.deviceBinding.strata, '0', '切到 AMD 后端应把绑定从 NVIDIA 的 1 改为 AMD 的 0')
    assert.match(argsText(hip), /--backend amd --gpu 0$/)
    assert.doesNotMatch(argsText(hip), /--backend nvidia|--gpu 1/, '诊断摘要不得再显示旧的 NVIDIA 参数')
    assert.ok(hwCalls >= 1)

    await manager.switchBackend({ id: 'strata-cuda' })
    const cuda = store.get()
    assert.equal(cuda.backendPref, 'strata-cuda')
    assert.equal(cuda.slots[0].backend, 'strata-cuda')
    assert.equal(cuda.deviceBinding.strata, '1', '切回 CUDA 应改绑回 NVIDIA 物理卡')
    assert.match(argsText(cuda), /--backend nvidia --gpu 1$/)
    assert.match(argsText(cuda), /--context 128000 --thinking on --backend nvidia --gpu 1$/, '用户 preset（thinking/context）保持不丢')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('切 Strata 后端：原有绑定为自动时不擅自指定卡；摘要只显示新 --backend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-switch-auto-'))
  try {
    const model = path.join(dir, 'qwen4.gguf')
    fs.writeFileSync(model, 'fake')
    const launcher = { root: dir, python: path.join(dir, 'python.exe'), script: path.join(dir, 'strata.py') }
    const cfg = {
      schema: 2, provider: 'npu-local', displayName: 'switch', dataRoot: dir, backendPref: 'strata-cuda', mode: 'gpu',
      runtimeEnabled: true, runtimePaths: {}, pinned: { 'strata-cuda': model },
      slots: [{ id: 'chat-strata-cuda', backend: 'strata-cuda', model, enabled: true, llm: true, alias: 'chat', role: 'chat', contextWindow: 8192, name: 'qwen4' }],
      hybrid: { enabled: false, mode: 'oga' }, oga: {}, deviceBinding: { strata: '' }, lazyLoad: {},
    }
    const { manager, store } = makeManager(cfg, {
      getHardware: async () => ({ gpus: GPUS }),
      strataLauncher: () => launcher,
      strataProbe: async () => ({ available: true, version: '0.2.35', ...launcher, reason: '' }),
      strataScan: async () => ({ ok: true, family: 'test', arch: 'test', files: {}, problems: [], reason: '' }),
    })
    await manager.switchBackend({ id: 'strata-hip' })
    const hip = store.get()
    assert.equal(hip.slots[0].backend, 'strata-hip')
    assert.equal(hip.deviceBinding.strata, '', '自动绑定保持自动')
    const args = summarizeStrataStartupArgs(hip)[0].args
    assert.ok(args.includes('--backend') && args.includes('amd'))
    assert.ok(!args.includes('--gpu'), '没有显式绑定时不显示 --gpu')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
