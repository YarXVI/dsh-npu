/**
 * 1.8.0 多显卡自检回归：GPU 分卡数据 + 「GPU 落点」核验项。
 *
 * 用户截图里的问题：两台显卡被拼成 `AMD ... / NVIDIA Tesla T4` 一行、只有一个「可用」。
 * 面板现在读 health.gpu 的结构化字段（gpus/backends/multiVendor），并且多了一条
 * `device` 自检项：绑定的卡和 llama.cpp 日志里实际落卡的设备不一致时标红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProbe } from '../lib/probe.mjs'

const GPUS = [
  { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', pnp: 'PCI\\VEN_1002', driver: '32.0.1', virtual: false, vramMB: 16384 },
  { name: 'NVIDIA Tesla T4', vendor: 'nvidia', pnp: 'PCI\\VEN_10DE', driver: '31.0.1', virtual: false, vramMB: 15360 },
  { name: 'MuMu Virtual Display Adapter', vendor: '', pnp: 'ROOT\\DISPLAY\\0000', driver: '', virtual: true, vramMB: 0 },
]
const INVENTORY = {
  at: 1, cached: false,
  inventory: [
    { backend: 'llamacpp-vulkan', label: 'llama.cpp · Vulkan', exe: 'v.exe', devices: ['Vulkan0 AMD Radeon RX 9070 XT', 'Vulkan1 NVIDIA Tesla T4'], error: '' },
    { backend: 'llamacpp-rocm', label: 'llama.cpp · ROCm', exe: '', devices: [], error: '该后端运行时未安装' },
    { backend: 'llamacpp-cuda', label: 'llama.cpp · CUDA', exe: 'c.exe', devices: ['CUDA0 NVIDIA Tesla T4'], error: '' },
  ],
}

function setup({ binding = {}, slots = [], detect = async () => ({ gpus: GPUS, npus: [{ name: 'AMD NPU', vendor: 'amd', pnp: '' }], available: true }) } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-gpu-health-'))
  const dataRoot = path.join(tmp, 'data')
  fs.mkdirSync(dataRoot, { recursive: true })
  const cfg = {
    dataRoot, displayName: 'dsh-npu', provider: 'npu-local', frontPort: 52630, bindHost: '127.0.0.1',
    apiToken: '', lanAccess: false, lanNoAuth: false, runtimePaths: {}, oga: {},
    deviceBinding: { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': '', ...binding },
  }
  const backend = {
    runtimeRoot: path.join(dataRoot, 'runtimes'),
    deviceInventory: async () => INVENTORY,
    flmSpawnEnv: () => ({}),
  }
  const supervisor = { status: () => ({ slots, jobObject: true }) }
  const probe = createProbe({
    configFile: () => path.join(tmp, 'dsh-npu.json'),
    getConfig: () => cfg,
    getBackend: () => backend,
    getSupervisor: () => supervisor,
    getLogFile: () => path.join(tmp, 'npu.log'),
    getHybrid: () => ({ status: () => ({ enabled: false }) }),
    getPanelMounted: () => true,
    detect,
    checkPort: async () => true,
  })
  return { probe, tmp, cfg, backend, supervisor }
}

test('GPU 自检项带结构化分卡数据（gpus/backends/multiVendor），且不再拼成一行', async () => {
  const { probe } = setup()
  const h = await probe.health({ force: true })
  const gpu = h.items.find((x) => x.id === 'gpu')
  assert.ok(gpu, '缺少 gpu 自检项')
  assert.equal(gpu.state, 'ok')
  assert.equal(gpu.gpus.length, 3, '虚拟卡也要保留（面板折叠），不能被静默丢掉')
  assert.equal(gpu.gpus.filter((g) => !g.virtual && g.vendor).length, 2)
  assert.equal(gpu.multiVendor, true)
  assert.ok(Array.isArray(gpu.backends) && gpu.backends.length === 3, '三个 llama.cpp 后端都要有设备清单')
  assert.ok(gpu.deviceWarnings.some((w) => /跨厂商/.test(w)), '缺少跨厂商提示')
  assert.match(gpu.detail, /AMD Radeon RX 9070 XT/)
  assert.match(gpu.detail, /NVIDIA Tesla T4/)
  assert.match(gpu.detail, /跨厂商/)
  // 每张卡上都能看到它在后端的设备号
  const amd = gpu.gpus.find((g) => g.vendor === 'amd')
  const nvidia = gpu.gpus.find((g) => g.vendor === 'nvidia')
  assert.ok(amd.devices.some((d) => d.id === 'Vulkan0'))
  assert.ok(nvidia.devices.some((d) => d.id === 'CUDA0'))
})

test('GPU 落点：显式绑定与实际一致 → ok', async () => {
  const { probe } = setup({
    binding: { 'llamacpp-cuda': 'CUDA0' },
    slots: [{ id: 'main', backend: 'llamacpp-cuda', ready: true, running: true, device: { deviceId: 'CUDA0', deviceName: 'NVIDIA Tesla T4', onGpu: true } }],
  })
  const h = await probe.health({ force: true })
  const item = h.items.find((x) => x.id === 'device')
  assert.ok(item, '缺少 GPU 落点自检项')
  assert.equal(item.state, 'ok')
  assert.match(item.detail, /CUDA0/)
  assert.match(item.detail, /NVIDIA Tesla T4/)
})

test('GPU 落点：绑 CUDA0 实际落 CUDA1 → fail，且说清实际设备', async () => {
  const { probe } = setup({
    binding: { 'llamacpp-cuda': 'CUDA0' },
    slots: [{ id: 'main', backend: 'llamacpp-cuda', ready: true, running: true, device: { deviceId: 'CUDA1', deviceName: 'NVIDIA RTX 4090', onGpu: true } }],
  })
  const h = await probe.health({ force: true })
  const item = h.items.find((x) => x.id === 'device')
  assert.equal(item.state, 'fail')
  assert.match(item.detail, /实际/)
  assert.match(item.detail, /CUDA1/)
})

test('GPU 落点：模型静默跑在 CPU 上 → fail', async () => {
  const { probe } = setup({
    binding: { 'llamacpp-vulkan': 'Vulkan0' },
    slots: [{ id: 'main', backend: 'llamacpp-vulkan', ready: true, running: true, device: { deviceId: '', deviceName: '', onGpu: false, offloaded: 0, total: 33 } }],
  })
  const h = await probe.health({ force: true })
  const item = h.items.find((x) => x.id === 'device')
  assert.equal(item.state, 'fail')
})

test('GPU 落点：已绑定但还没有加载的槽位 → ok，不误报（用户反馈"设置好了却还显示落点问题"）', async () => {
  const { probe } = setup({ binding: { 'llamacpp-vulkan': 'Vulkan1' } })
  const h = await probe.health({ force: true })
  const item = h.items.find((x) => x.id === 'device')
  // 1.9.16：绑定只是"启动时按这个设备拉起"，此刻没槽位说明用户还没启动，
  // 他什么都没做错。旧实现报 warn 会让自检天天挂着一条黄色「注意」。
  assert.equal(item.state, 'ok')
  assert.match(item.detail, /启动推理后会核验/)
  assert.match(item.detail, /Vulkan1/, '要显示绑定的是哪张卡')
})

test('没绑定也没运行槽位时，GPU 落点项说明「自动」而不是消失（保持自检清单固定）', async () => {
  const { probe } = setup()
  const h = await probe.health({ force: true })
  const item = h.items.find((x) => x.id === 'device')
  assert.ok(item, 'GPU 落点项应始终存在')
  assert.equal(item.state, 'ok')
  assert.match(item.detail, /自动/)
})

test('硬件探测失败时 GPU 项仍是 warn（不抛错），结构化字段为空', async () => {
  const { probe } = setup({ detect: async () => null })
  const h = await probe.health({ force: true })
  const gpu = h.items.find((x) => x.id === 'gpu')
  assert.equal(gpu.state, 'warn')
  assert.ok(!gpu.gpus || gpu.gpus.length === 0)
})
