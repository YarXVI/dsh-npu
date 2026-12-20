import { test } from 'node:test'
import assert from 'node:assert'
import { vendorFromName, vendorFromPnp, detectVendor, isVirtualDisplay, primaryGpu } from '../lib/detect.mjs'
import { planBackends, describePlan } from '../lib/policy.mjs'

/* ------------------------------------------------ 厂商识别 */

test('厂商：PNP 号的优先级高于名字', () => {
  assert.equal(vendorFromPnp('PCI\\VEN_10DE&DEV_2684'), 'nvidia')
  assert.equal(vendorFromPnp('PCI\\VEN_1002&DEV_1586'), 'amd')
  assert.equal(vendorFromPnp('PCI\\VEN_8086&DEV_7D55'), 'intel')
  // AMD 的 NPU 也走 VEN_1022
  assert.equal(vendorFromPnp('PCI\\VEN_1022&DEV_17F0'), 'amd')
  // 名字被改成 "AMD Radeon" 的 NVIDIA 卡，PNP 说了算
  assert.equal(detectVendor('AMD Radeon RX 7900', 'PCI\\VEN_10DE&DEV_2684'), 'nvidia')
})

test('厂商：没有 PNP 时靠名字兜底', () => {
  assert.equal(detectVendor('NVIDIA GeForce RTX 4070'), 'nvidia')
  assert.equal(detectVendor('AMD Radeon(TM) 8060S Graphics'), 'amd')
  assert.equal(detectVendor('Intel(R) Arc(TM) B580'), 'intel')
  assert.equal(detectVendor('Intel(R) Iris(R) Xe Graphics'), 'intel')
  assert.equal(detectVendor('Microsoft Basic Display Adapter'), '')
  assert.equal(vendorFromName('Snapdragon X Elite Adreno'), 'qualcomm')
})

test('虚拟显示器不算显卡', () => {
  assert.equal(isVirtualDisplay('MuMu Virtual Display Adapter', 'ROOT\\DISPLAY\\0000'), true)
  assert.equal(isVirtualDisplay('Microsoft Basic Display Adapter', 'PCI\\VEN_1414&DEV_008C'), true)
  assert.equal(isVirtualDisplay('AMD Radeon(TM) 8060S Graphics', 'PCI\\VEN_1002&DEV_1586'), false)
})

test('主显卡：独显优先，虚拟设备排除', () => {
  const hw = [
    { name: 'MuMu Virtual Display Adapter', vendor: '', virtual: true },
    { name: 'Intel UHD Graphics', vendor: 'intel', virtual: false },
    { name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', virtual: false },
  ]
  assert.equal(primaryGpu(hw).vendor, 'nvidia')
})

/* ------------------------------------------------ 后端链 */

const plan = (gpus, npus) => planBackends({ gpus, npus })
const ids = (p) => p.map((x) => x.id)

// 1.5.0 契约：FLM 只推荐给「确实检测到 AMD NPU」的机器（lib/policy.mjs:64）。
// 1.4.0 是无条件排第一，与本文件头注释「有 NPU 且是 AMD → FLM」自相矛盾；1.5.0 已对齐文档。
test('FLM 只在检测到 AMD NPU 时排第一；没有 NPU 不硬推 FLM', () => {
  const withNpu = plan(
    [{ name: 'NVIDIA RTX 4070', vendor: 'nvidia', virtual: false }],
    [{ name: 'NPU Compute Accelerator Device', vendor: 'amd', status: 'OK' }]
  )
  assert.equal(ids(withNpu)[0], 'flm', '有 AMD NPU 时 FLM 必须排第一（默认框架）')
  const noNpu = plan([{ name: 'NVIDIA RTX 4070', vendor: 'nvidia', virtual: false }], [])
  assert.equal(ids(noNpu).includes('flm'), false, '没有 NPU 时不应把 FLM 塞进候选链')
  // 非 AMD 的 NPU（如 Intel/Qualcomm）同样不触发 FLM：FLM 只服务 AMD NPU
  const otherNpu = plan([], [{ name: 'Intel NPU', vendor: 'intel' }])
  assert.equal(ids(otherNpu).includes('flm'), false)
})

test('AMD NPU + AMD 显卡：FLM → ROCm → Vulkan', () => {
  const p = plan(
    [{ name: 'AMD Radeon 8060S', vendor: 'amd', virtual: false }],
    [{ name: 'NPU Compute Accelerator Device', vendor: 'amd', status: 'OK' }]
  )
  assert.deepEqual(ids(p), ['flm', 'llamacpp-rocm', 'llamacpp-vulkan'])
})

test('NVIDIA 显卡（无 NPU）：CUDA → Vulkan', () => {
  const p = plan([{ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-cuda', 'llamacpp-vulkan'])
})

test('AMD 显卡无 NPU：ROCm → Vulkan', () => {
  const p = plan([{ name: 'AMD Radeon RX 7800 XT', vendor: 'amd', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-rocm', 'llamacpp-vulkan'])
})

test('Intel 显卡：只排 Vulkan（不排 CUDA/ROCm）', () => {
  const p = plan([{ name: 'Intel Arc B580', vendor: 'intel', virtual: false }], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

test('没有认出显卡：只排 Vulkan 兜底（无 NPU 时不含 FLM）', () => {
  assert.deepEqual(ids(plan([], [])), ['llamacpp-vulkan'])
})

test('虚拟显卡被忽略', () => {
  const p = plan([{ name: 'MuMu Virtual Display Adapter', vendor: '', virtual: true }], [])
  assert.deepEqual(ids(p), ['llamacpp-vulkan'])
})

test('后端链可读摘要', () => {
  const p = plan(
    [{ name: 'NVIDIA RTX 4070', vendor: 'nvidia', virtual: false }],
    [{ name: 'NPU Compute Accelerator Device', vendor: 'amd', status: 'OK' }],
  )
  const text = describePlan(p)
  assert.match(text, /^1\. FastFlowLM/)
  assert.match(text, /CUDA.*→.*Vulkan/s)
})

/* ------------------------------------------------ 真机冒烟 */

test('真机：能探测出显卡，且排出的链非空', async () => {
  const { detectHardware } = await import('../lib/detect.mjs')
  const { backendSupportedByHardware } = await import('../lib/policy.mjs')
  const hw = await detectHardware()
  assert.equal(hw.available, true, 'PowerShell 探测应该成功')
  assert.ok(Array.isArray(hw.gpus))
  const p = planBackends(hw)
  assert.ok(p.length >= 1)
  assert.equal(p[p.length - 1].id, 'llamacpp-vulkan', '最后一项必须是 Vulkan 兜底')

  /**
   * 1.9.34 修：**第一项不能硬编码成 flm**。
   *
   * 原来写 `assert.equal(p[0].id, 'flm')` —— 这只在本机（AMD 8060S + AMD NPU）
   * 成立。在对端真机（Tesla T10 + RX 9070 XT，**没有 NPU**）上，
   * FLM 不可用，第一项是 `llamacpp-cuda`，这条断言就挂了。
   *
   * 讽刺的是同一个文件 L125 的注释已经写明了「对端场景：双 GPU 但没有 NPU
   * → FLM 不可用」，但这条真机测试没跟上。
   *
   * 正确写法：按**实际探测到的硬件**推导期望值，而不是假设自己是哪台机器。
   */
  const first = p[0].id
  if (hw.npus.length > 0) {
    assert.equal(first, 'flm', '有 NPU 时第一项应是 FLM')
  } else {
    assert.equal(backendSupportedByHardware('flm', hw), false, '没 NPU 时 FLM 不该可用')
    assert.notEqual(first, 'flm', '没 NPU 时第一项不该是 FLM')
  }
})

/* ===== 1.9.8：后端可用性统一由 policy.mjs 注册表决定 ===== */

test('backendSupportedByHardware：各后端按 hardware 字段统一判定', async () => {
  const { backendSupportedByHardware } = await import('../lib/policy.mjs')
  const noNpu = { gpus: [{ vendor: 'amd', name: 'RX 9070 XT' }, { vendor: 'nvidia', name: 'Tesla T10' }], npus: [] }
  const withNpu = { gpus: [{ vendor: 'amd', name: '8060S' }], npus: [{ vendor: 'amd', name: 'NPU' }] }

  // 对端场景：双 GPU 但没有 NPU → FLM 不可用，CUDA 可用
  assert.equal(backendSupportedByHardware('flm', noNpu), false, '没有 NPU 就不能说 FLM 可用')
  assert.equal(backendSupportedByHardware('llamacpp-cuda', noNpu), true, '有 N 卡就该有 CUDA')
  // 本机场景：只有 A 卡 + AMD NPU → FLM 可用，CUDA 不可用
  assert.equal(backendSupportedByHardware('flm', withNpu), true)
  assert.equal(backendSupportedByHardware('llamacpp-cuda', withNpu), false, '没有 N 卡就不该有 CUDA')
  // Vulkan 恒可用：没显卡也能退 CPU
  assert.equal(backendSupportedByHardware('llamacpp-vulkan', null), true, 'Vulkan 是兜底，不能因缺硬件被藏')
  // 未知后端不猜
  assert.equal(backendSupportedByHardware('nope', noNpu), false)
})

test('backendSupportedByHardware：Intel/Qualcomm NPU 不算 FLM 可用（FLM 只支持 AMD XDNA2）', async () => {
  const { backendSupportedByHardware } = await import('../lib/policy.mjs')
  for (const vendor of ['intel', 'qualcomm', 'apple']) {
    const hw = { gpus: [], npus: [{ vendor, name: 'NPU' }] }
    assert.equal(backendSupportedByHardware('flm', hw), false, vendor + ' NPU 不能让 FLM 变成「可用」')
  }
})

test('虚拟显示适配器不算真卡（不能凭虚拟卡点亮 CUDA/ROCm）', async () => {
  const { backendSupportedByHardware } = await import('../lib/policy.mjs')
  const hw = { gpus: [{ vendor: 'nvidia', name: 'Microsoft Basic Display', virtual: true }], npus: [] }
  assert.equal(backendSupportedByHardware('llamacpp-cuda', hw), false, '虚拟卡不能当 N 卡用')
})

test('planBackends 与 backendSupportedByHardware 必须同源（这是 1.9.7 bug 的根因）', async () => {
  const { planBackends, backendSupportedByHardware } = await import('../lib/policy.mjs')
  const cases = [
    { gpus: [{ vendor: 'amd', name: 'A' }, { vendor: 'nvidia', name: 'N' }], npus: [] },
    { gpus: [{ vendor: 'amd', name: 'A' }], npus: [{ vendor: 'amd', name: 'NPU' }] },
    { gpus: [{ vendor: 'intel', name: 'I' }], npus: [] },
    { gpus: [], npus: [] },
  ]
  for (const hw of cases) {
    const planned = planBackends(hw).map((p) => p.id)
    // planBackends 排出来的每一项都必须被注册表认可
    for (const id of planned) {
      assert.equal(backendSupportedByHardware(id, hw), true,
        id + ' 出现在选型链里，但注册表说它在本机不可用 —— 两套规则又走偏了')
    }
    // flm 尤其不能分叉：选型链有 flm ⟺ 注册表说 flm 可用
    assert.equal(planned.includes('flm'), backendSupportedByHardware('flm', hw),
      'planBackends 与注册表对 flm 的判断必须一致')
  }
})

test('checkFrameworkUpdates：硬件门控只让可用框架进入检查（联网用例，独立容忍失败）', async () => {
  const { checkFrameworkUpdates } = await import('../lib/framework-update.mjs')
  const noNpu = { gpus: [{ vendor: 'amd', name: 'RX 9070 XT' }, { vendor: 'nvidia', name: 'Tesla T10' }], npus: [] }

  const r = await checkFrameworkUpdates({ hw: noNpu, mirror: 'off' })
  // 门控是纯本机判断，**不受网络影响**：这一条必须稳定成立
  assert.deepEqual(r.items.map((x) => x.id), ['llamacpp'], '没有 NPU 只该剩 llama.cpp')
  // 关键契约：被门控掉的 flm 不产生错误（「与本机无关」≠「检查失败」）。
  // 不断言 errors 整体为空：llama.cpp 要真联网，配额用尽/抖动都会让它进 errors。
  assert.equal(r.errors.some((e) => e.id === 'flm'), false, '被门控的 flm 不该出现在 errors 里')
})

test('checkFrameworkUpdates：old hasNpu 参数与 hw 等价（纯本机判断，不依赖网络）', async () => {
  const { checkFrameworkUpdates } = await import('../lib/framework-update.mjs')
  const a = await checkFrameworkUpdates({ hasNpu: false, mirror: 'off' })
  const b = await checkFrameworkUpdates({ hw: { gpus: [], npus: [] }, mirror: 'off' })
  assert.deepEqual(a.items.map((x) => x.id), b.items.map((x) => x.id), 'hasNpu=false 应等价于 hw 无 NPU')
  assert.equal(a.items.some((x) => x.id === 'flm'), false)
})

/* ===== 1.9.12：自检按设备实际情况过滤（无 NPU 时不报「注意」）===== */

test('自检：无 NPU 时 NPU 与 FLM 项标 skipped，不计入「需注意」', async () => {
  const { createProbe } = await import('../lib/probe.mjs')
  const os = await import('node:os')
  const path = await import('node:path')
  const fs = await import('node:fs')
  const root = path.join(os.tmpdir(), 'dnp-health-' + Date.now())
  fs.mkdirSync(root, { recursive: true })
  try {
    const probe = createProbe({
      getConfig: () => ({ frontPort: 0, bindHost: '127.0.0.1', slots: [], deviceBinding: {}, flmExe: '' }),
      getBackend: () => null,
      getSupervisor: () => ({ status: () => ({ slots: [] }) }),
      // 复刻对端：两张 GPU、零 NPU
      detect: async () => ({
        available: true,
        npus: [],
        gpus: [
          { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, virtual: false },
          { name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 15360, virtual: false },
        ],
      }),
      checkPort: async () => true,
      getModels: async () => ({ flm: [], gguf: [] }),
    })
    const r = await probe.health({ force: true })
    const byId = Object.fromEntries(r.items.map((x) => [x.id, x]))
    assert.equal(byId.npu.state, 'skipped', '无 NPU 是「不适用」，不该报 warn，实际: ' + byId.npu.state)
    assert.equal(byId.flm.state, 'skipped', '无 NPU 时缺 flm.exe 也不该报 warn，实际: ' + byId.flm.state)
    const bad = r.items.filter((x) => x.state !== 'ok' && x.state !== 'skipped')
    assert.equal(bad.some((x) => x.id === 'npu'), false, 'NPU 不能进「需注意」')
    assert.equal(bad.some((x) => x.id === 'flm'), false, 'FLM 不能进「需注意」')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('自检：有 NPU 但没装 flm.exe 时仍然是 warn（真问题不能放过）', async () => {
  const { createProbe } = await import('../lib/probe.mjs')
  const os = await import('node:os')
  const path = await import('node:path')
  const fs = await import('node:fs')
  const root = path.join(os.tmpdir(), 'dnp-health2-' + Date.now())
  fs.mkdirSync(root, { recursive: true })
  try {
    const probe = createProbe({
      getConfig: () => ({ frontPort: 0, bindHost: '127.0.0.1', slots: [], deviceBinding: {}, flmExe: '' }),
      getBackend: () => null,
      getSupervisor: () => ({ status: () => ({ slots: [] }) }),
      detect: async () => ({ available: true, npus: [{ name: 'NPU Compute Accelerator Device', vendor: 'amd' }], gpus: [] }),
      checkPort: async () => true,
      getModels: async () => ({ flm: [], gguf: [] }),
    })
    const r = await probe.health({ force: true })
    const byId = Object.fromEntries(r.items.map((x) => [x.id, x]))
    assert.equal(byId.npu.state, 'ok', '有 NPU 时该 ok')
    assert.equal(byId.flm.state, 'warn', '有 NPU 却没 flm.exe 是真问题，必须 warn')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
