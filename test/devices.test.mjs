/**
 * lib/devices.mjs 单测：多卡设备映射 / 指定卡绑定 env / 启动日志落卡证据。
 * 全部纯内存：不联网、不落盘、不启动任何进程。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  DEVICE_BACKENDS,
  BACKEND_ENV,
  parseBackendDevice,
  normalizeName,
  vendorFromNameOnly,
  matchGpu,
  mapInventory,
  bindingEnv,
  bindingLabel,
  parseDeviceEvidence,
  compareBinding,
} from '../lib/devices.mjs'

/* ------------------------------------------------------ 1. 设备串解析 */

test('parseBackendDevice：Vulkan / CUDA / ROCm / HIP 四种前缀与序号', () => {
  assert.deepEqual(parseBackendDevice('Vulkan0 AMD Radeon(TM) 8060S Graphics'), {
    backend: 'llamacpp-vulkan',
    id: 'Vulkan0',
    ordinal: 0,
    name: 'AMD Radeon(TM) 8060S Graphics',
  })
  assert.deepEqual(parseBackendDevice('CUDA1 NVIDIA Tesla T4'), {
    backend: 'llamacpp-cuda',
    id: 'CUDA1',
    ordinal: 1,
    name: 'NVIDIA Tesla T4',
  })
  assert.deepEqual(parseBackendDevice('ROCm0 AMD Radeon RX 9070 XT'), {
    backend: 'llamacpp-rocm',
    id: 'ROCm0',
    ordinal: 0,
    name: 'AMD Radeon RX 9070 XT',
  })
  // HIP 是 ROCm 构建实际打印的前缀，归到同一个后端
  assert.equal(parseBackendDevice('HIP2 AMD Radeon RX 9070 XT').backend, 'llamacpp-rocm')
  assert.equal(parseBackendDevice('HIP2 AMD Radeon RX 9070 XT').ordinal, 2)
  // 冒号分隔也认
  assert.equal(parseBackendDevice('Vulkan0: AMD Radeon RX 9070 XT').name, 'AMD Radeon RX 9070 XT')
})

test('parseBackendDevice：多位数序号不能被前缀吞掉（Vulkan1 ≠ Vulkan10）', () => {
  const ten = parseBackendDevice('Vulkan10 AMD Radeon RX 9070 XT')
  const one = parseBackendDevice('Vulkan1 AMD Radeon RX 9070 XT')
  assert.equal(ten.ordinal, 10)
  assert.equal(ten.id, 'Vulkan10')
  assert.equal(ten.name, 'AMD Radeon RX 9070 XT')
  assert.equal(one.ordinal, 1)
  assert.equal(one.id, 'Vulkan1')
  assert.equal(one.name, 'AMD Radeon RX 9070 XT', 'Vulkan1 不应把名字解析成 "0 AMD ..."')
})

test('parseBackendDevice：脏输入一律 null，不抛异常', () => {
  for (const raw of [null, undefined, 42, {}, [], '', '   ', 'garbage', 'Vulkan', 'CUDAabc', 'vulkan0x']) {
    assert.equal(parseBackendDevice(raw), null, `应拒绝：${String(raw)}`)
  }
})

/* ---------------------------------------------------------- 2. 名称归一 */

test('normalizeName：去 (TM)/(R)/®/™、压空白、转小写、保留中文', () => {
  assert.equal(normalizeName('AMD Radeon(TM) 8060S Graphics'), 'amd radeon 8060s graphics')
  assert.equal(normalizeName('  AMD   Radeon 8060S Graphics  '), 'amd radeon 8060s graphics')
  assert.equal(
    normalizeName('AMD Radeon(TM) 8060S Graphics'),
    normalizeName('AMD Radeon 8060S Graphics'),
    '(TM) 不应影响匹配'
  )
  assert.equal(normalizeName('NVIDIA® Tesla™ T4'), 'nvidia tesla t4')
  assert.equal(normalizeName('AMD 锐龙 8060S 显卡'), 'amd 锐龙 8060s 显卡', '中文和型号必须保留')
  assert.equal(normalizeName(null), '')
})

/* ------------------------------------------------------------ 3. 匹配卡 */

test('matchGpu：归一化后全等 / 包含匹配命中', () => {
  const gpus = [
    { name: 'AMD Radeon(TM) 8060S Graphics', vendor: 'amd', virtual: false },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
  ]
  assert.equal(matchGpu('Vulkan0 AMD Radeon 8060S Graphics', gpus), 0)
  assert.equal(matchGpu('CUDA1 NVIDIA Tesla T4', gpus), 1)
  // 设备串带显存尾巴也要能匹配
  assert.equal(matchGpu('Vulkan0 AMD Radeon(TM) 8060S Graphics (16459 MiB, 15636 MiB free)', gpus), 0)
  // 反包含：设备名比物理卡名短（型号简写）
  assert.equal(matchGpu('Tesla T4', [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia' }]), 0)
  // 反包含：设备名比物理卡名长
  assert.equal(matchGpu('NVIDIA Tesla T4 16GB', [{ name: 'Tesla T4', vendor: 'nvidia' }]), 0)
})

test('matchGpu：未命中返回 null，不猜', () => {
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
  ]
  assert.equal(matchGpu('Vulkan0 Intel Arc B580', gpus), null)
  assert.equal(matchGpu('AMD', gpus), null, '太短的碎片不参与匹配')
  assert.equal(matchGpu('', gpus), null)
  assert.equal(matchGpu(null, gpus), null)
  assert.equal(matchGpu('Vulkan0', gpus), null, '只有设备 id 没有名字时不猜')
})

test('matchGpu：虚拟卡不参与匹配', () => {
  const gpus = [
    { name: 'Microsoft Basic Display Adapter', vendor: '', virtual: true },
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
  ]
  assert.equal(matchGpu('Vulkan0 Microsoft Basic Display Adapter', gpus), null)
  assert.equal(matchGpu('Vulkan1 AMD Radeon RX 9070 XT', gpus), 1)
})

/* ------------------------------------------------------- 4. 设备清点 */

const TWO_GPUS = [
  { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', pnp: 'PCI\\VEN_1002', driver: '32.0.1', virtual: false, vramMB: 16384 },
  { name: 'NVIDIA Tesla T4', vendor: 'nvidia', pnp: 'PCI\\VEN_10DE', driver: '31.0.2', virtual: false, vramMB: 15360 },
]

test('mapInventory：AMD + NVIDIA 双卡 × 三后端，设备归属、multiVendor、跨厂商告警', () => {
  const inventory = [
    {
      backend: 'llamacpp-vulkan',
      exe: 'vk.exe',
      devices: [
        'Vulkan0 AMD Radeon RX 9070 XT (16384 MiB, 15800 MiB free)',
        'Vulkan1 NVIDIA Tesla T4 (15109 MiB, 14900 MiB free)',
      ],
    },
    { backend: 'llamacpp-cuda', exe: 'cu.exe', devices: ['CUDA0 NVIDIA Tesla T4'] },
    { backend: 'llamacpp-rocm', exe: 'rocm.exe', devices: ['ROCm0 AMD Radeon RX 9070 XT'] },
  ]
  const result = mapInventory({ gpus: TWO_GPUS, inventory })

  assert.equal(result.realCount, 2)
  assert.equal(result.virtualCount, 0)
  assert.equal(result.multiVendor, true)
  assert.deepEqual(result.vendors, ['amd', 'nvidia'])

  // 每张卡拿到自己的后端设备
  assert.deepEqual(result.gpus[0].devices, [
    { backend: 'llamacpp-vulkan', id: 'Vulkan0', ordinal: 0, matched: true },
    { backend: 'llamacpp-rocm', id: 'ROCm0', ordinal: 0, matched: true },
  ])
  assert.deepEqual(result.gpus[1].devices, [
    { backend: 'llamacpp-vulkan', id: 'Vulkan1', ordinal: 1, matched: true },
    { backend: 'llamacpp-cuda', id: 'CUDA0', ordinal: 0, matched: true },
  ])

  // 后端视角：设备带 gpuIndex / matched
  assert.equal(result.backends.length, 3)
  const cuda = result.backends.find((b) => b.backend === 'llamacpp-cuda')
  assert.deepEqual(cuda.devices, [
    { id: 'CUDA0', ordinal: 0, name: 'NVIDIA Tesla T4', gpuIndex: 1, matched: true },
  ])
  assert.equal(cuda.error, '')
  assert.equal(cuda.label, 'CUDA')

  // 跨厂商提示必须点明「一次只用一张、不能切分」
  assert.ok(result.warnings.some((w) => w.includes('跨厂商') && w.includes('AMD') && w.includes('NVIDIA')), result.warnings.join(' | '))
  assert.ok(result.warnings.some((w) => w.includes('一次推理只会占用其中一张卡')))
})

test('mapInventory：单卡不告警', () => {
  const gpus = [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }]
  const result = mapInventory({
    gpus,
    inventory: [{ backend: 'llamacpp-vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT'] }],
  })
  assert.equal(result.realCount, 1)
  assert.equal(result.multiVendor, false)
  assert.deepEqual(result.warnings, [], '单卡不应有告警')
  assert.equal(result.gpus[0].devices.length, 1)
})

test('mapInventory：空 inventory / 空输入不崩，gpus 原样保留', () => {
  const result = mapInventory({ gpus: TWO_GPUS, inventory: [] })
  assert.equal(result.backends.length, 0)
  assert.equal(result.realCount, 2)
  assert.deepEqual(result.gpus[0].devices, [])
  // 就算一个后端都没探测到，两张不同厂商的卡仍然要提示不能切分
  assert.ok(result.warnings.some((w) => w.includes('跨厂商')))
  // 单卡 + 空 inventory 才是完全无告警
  assert.deepEqual(mapInventory({ gpus: [TWO_GPUS[0]], inventory: [] }).warnings, [])

  assert.doesNotThrow(() => mapInventory(null))
  assert.doesNotThrow(() => mapInventory({}))
  assert.doesNotThrow(() => mapInventory({ gpus: 'bad', inventory: 'bad' }))
  const empty = mapInventory(null)
  assert.equal(empty.realCount, 0)
  assert.equal(empty.multiVendor, false)
  assert.deepEqual(empty.gpus, [])
})

test('mapInventory：后端 error 保留，虚拟卡折叠且不参与匹配', () => {
  const gpus = [
    { name: 'Microsoft Basic Display Adapter', vendor: '', virtual: true },
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
  ]
  const result = mapInventory({
    gpus,
    inventory: [
      { backend: 'llamacpp-cuda', exe: null, devices: [], error: 'CUDA 构建未安装' },
      { backend: 'llamacpp-vulkan', devices: ['Vulkan0 Microsoft Basic Display Adapter', 'Vulkan1 AMD Radeon RX 9070 XT'] },
    ],
  })

  assert.equal(result.backends[0].error, 'CUDA 构建未安装')
  assert.equal(result.backends[0].label, 'CUDA')
  assert.equal(result.realCount, 1, 'virtual 卡不计入 realCount')
  assert.equal(result.virtualCount, 1)
  assert.equal(result.multiVendor, false)
  assert.deepEqual(result.gpus[0].devices, [], '虚拟卡不接收设备归属')

  const vulkan = result.backends[1]
  assert.equal(vulkan.devices[0].id, 'Vulkan0')
  assert.equal(vulkan.devices[0].matched, false)
  assert.equal(vulkan.devices[0].gpuIndex, null)
  assert.equal(vulkan.devices[1].gpuIndex, 1)
  assert.ok(result.warnings.some((w) => w.includes('未在物理显卡列表里找到')))
  assert.ok(result.warnings.some((w) => w.includes('折叠')))
})

/* ------------------------------------------------------ 5. 绑定 env */

test('bindingEnv：空 / auto / 未知 / 跨后端 → {}', () => {
  assert.deepEqual(bindingEnv('llamacpp-cuda', ''), {})
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'auto'), {})
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'AUTO'), {})
  assert.deepEqual(bindingEnv('llamacpp-cuda', null), {})
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'garbage'), {})
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'Vulkan0'), {}, '设备前缀与后端对不上时不绑')
  assert.deepEqual(bindingEnv('not-a-backend', 'CUDA0'), {})
})

test('bindingEnv：CUDA / Vulkan / ROCm 生成正确的可见设备变量', () => {
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'CUDA1'), { CUDA_VISIBLE_DEVICES: '1' })
  assert.deepEqual(bindingEnv('llamacpp-cuda', '1'), { CUDA_VISIBLE_DEVICES: '1' }, '直接存序号也认')
  assert.deepEqual(bindingEnv('llamacpp-vulkan', 'Vulkan10'), { GGML_VK_VISIBLE_DEVICES: '10' })
  // ROCm 同时写同义变量，兼容不同构建
  assert.deepEqual(bindingEnv('llamacpp-rocm', 'ROCm0'), {
    HIP_VISIBLE_DEVICES: '0',
    ROCR_VISIBLE_DEVICES: '0',
  })
  assert.deepEqual(bindingEnv('llamacpp-rocm', 'HIP2'), {
    HIP_VISIBLE_DEVICES: '2',
    ROCR_VISIBLE_DEVICES: '2',
  })
})

/* ---------------------------------------------------- 6. 绑定展示文案 */

test('bindingLabel：带名字 / 只有 id / auto', () => {
  assert.equal(bindingLabel('llamacpp-cuda', 'CUDA0 Tesla T4'), 'CUDA0 · Tesla T4')
  assert.equal(bindingLabel('llamacpp-cuda', 'CUDA0: Tesla T4'), 'CUDA0 · Tesla T4')
  assert.equal(bindingLabel('llamacpp-vulkan', 'Vulkan1 NVIDIA Tesla T4'), 'Vulkan1 · NVIDIA Tesla T4')
  assert.equal(bindingLabel('llamacpp-cuda', 'CUDA0'), 'CUDA0')
  assert.equal(bindingLabel('llamacpp-cuda', '1'), 'CUDA1', '裸序号按后端补前缀')
  assert.equal(bindingLabel('llamacpp-cuda', ''), '自动（由驱动决定）')
  assert.equal(bindingLabel('llamacpp-cuda', 'auto'), '自动（由驱动决定）')
  assert.equal(bindingLabel('llamacpp-cuda', 'garbage'), '自动（由驱动决定）', '认不出的绑定不能假装绑上')
})

/* ------------------------------------------------ 7. 日志落卡证据解析 */

test('parseDeviceEvidence：using device CUDA0: Tesla T4 + 33/33 层卸载', () => {
  const text = [
    'ggml_cuda_init: found 1 CUDA devices:',
    '  Device 0: Tesla T4, compute capability 7.5, VRAM 15109 MiB',
    'llama_model_load: using CUDA0 (Tesla T4) as primary device',
    'load_tensors: offloaded 33/33 layers to GPU',
  ].join('\n')
  const ev = parseDeviceEvidence(text)
  assert.equal(ev.backend, 'llamacpp-cuda')
  assert.equal(ev.deviceId, 'CUDA0')
  assert.equal(ev.deviceName, 'Tesla T4')
  assert.equal(ev.onGpu, true)
  assert.equal(ev.offloaded, 33)
  assert.equal(ev.total, 33)
  assert.ok(ev.evidence.length >= 1 && ev.evidence.length <= 6, '证据最多 6 行')
  assert.ok(ev.evidence.every((l) => l.length <= 200), '证据每行不超过 200 字符')
  assert.ok(ev.evidence.some((l) => l.includes('using CUDA0')))
})

test('parseDeviceEvidence：using device CUDA0: Tesla T4（冒号写法）', () => {
  const ev = parseDeviceEvidence('using device CUDA0: Tesla T4\nload_tensors: offloaded 33/33 layers to GPU')
  assert.equal(ev.backend, 'llamacpp-cuda')
  assert.equal(ev.deviceId, 'CUDA0')
  assert.equal(ev.deviceName, 'Tesla T4')
  assert.equal(ev.onGpu, true)
})

test('parseDeviceEvidence：只有 ggml_cuda_init + Device 行（单卡时可确定序号 0）', () => {
  const ev = parseDeviceEvidence([
    'ggml_cuda_init: found 1 CUDA devices:',
    '  Device 0: Tesla T4, compute capability 7.5',
    'load_tensors: offloading 33 repeating layers to GPU',
    'load_tensors: offloaded 33/33 layers to GPU',
  ].join('\n'))
  assert.equal(ev.backend, 'llamacpp-cuda')
  assert.equal(ev.deviceId, 'CUDA0')
  assert.equal(ev.deviceName, 'Tesla T4')
  assert.equal(ev.onGpu, true)
})

test('parseDeviceEvidence：Vulkan 双卡 + 实际用 Vulkan1', () => {
  const text = [
    'ggml_vulkan: Found 2 Vulkan devices:',
    'ggml_vulkan: 0 = AMD Radeon(TM) 8060S Graphics (AMD proprietary driver) | uma: 1',
    'ggml_vulkan: 1 = NVIDIA Tesla T4 (NVIDIA proprietary driver) | uma: 0',
    'using device Vulkan1',
    'load_tensors: offloaded 33/33 layers to GPU',
  ].join('\n')
  const ev = parseDeviceEvidence(text)
  assert.equal(ev.backend, 'llamacpp-vulkan')
  assert.equal(ev.deviceId, 'Vulkan1')
  assert.equal(ev.deviceName, 'NVIDIA Tesla T4')
  assert.equal(ev.onGpu, true)
  // 多卡又没写 using 时不猜设备序号
  const ambiguous = parseDeviceEvidence(text.split('\n').slice(0, 3).join('\n'))
  assert.equal(ambiguous.backend, 'llamacpp-vulkan')
  assert.equal(ambiguous.deviceId, '')
  assert.equal(ambiguous.deviceName, '')
})

test('parseDeviceEvidence：offloading 0 repeating layers → onGpu=false', () => {
  const ev = parseDeviceEvidence('using device CUDA0: Tesla T4\nload_tensors: offloading 0 repeating layers to GPU')
  assert.equal(ev.deviceId, 'CUDA0')
  assert.equal(ev.onGpu, false)
  assert.equal(ev.offloaded, null)
})

test('parseDeviceEvidence：ROCm 走 HIP 前缀 + Device 行补名字', () => {
  const text = [
    'ggml_cuda_init: found 1 ROCm devices:',
    '  Device 0: AMD Radeon RX 9070 XT, gfx1201',
    'using HIP0',
    'load_tensors: offloading 33 repeating layers to GPU',
    'load_tensors: offloaded 33/33 layers to GPU',
  ].join('\n')
  const ev = parseDeviceEvidence(text)
  assert.equal(ev.backend, 'llamacpp-rocm')
  assert.equal(ev.deviceId, 'HIP0')
  assert.equal(ev.deviceName, 'AMD Radeon RX 9070 XT')
  assert.equal(ev.onGpu, true)
})

test('parseDeviceEvidence：垃圾输入 / 多后端混排都不抛异常', () => {
  for (const bad of ['', 'hello world', '\n\n', null, undefined, 42, {}, []]) {
    assert.doesNotThrow(() => parseDeviceEvidence(bad))
  }
  assert.deepEqual(parseDeviceEvidence('hello world').evidence, [])
  assert.equal(parseDeviceEvidence(null).backend, '')
  assert.equal(parseDeviceEvidence(null).onGpu, null)

  // 混排：CUDA 初始化行 + Vulkan 清单 + 明确 using Vulkan0 → 以 using 为准，不崩
  const mixed = [
    'ggml_cuda_init: found 1 CUDA devices:',
    '  Device 0: Tesla T4, compute capability 7.5',
    'ggml_vulkan: Found 2 Vulkan devices:',
    'ggml_vulkan: 0 = AMD Radeon RX 9070 XT (AMD proprietary driver) | uma: 0',
    'ggml_vulkan: 1 = NVIDIA Tesla T4 (NVIDIA proprietary driver) | uma: 0',
    'using device Vulkan0',
    'load_tensors: offloading 0 repeating layers to GPU',
  ].join('\r\n')
  let ev
  assert.doesNotThrow(() => { ev = parseDeviceEvidence(mixed) })
  assert.equal(ev.backend, 'llamacpp-vulkan')
  assert.equal(ev.deviceId, 'Vulkan0')
  assert.equal(ev.deviceName, 'AMD Radeon RX 9070 XT')
  assert.equal(ev.onGpu, false)
})

/* --------------------------------------------------- 8. 绑定 vs 实际 */

test('compareBinding：一致 → ok=true，并报告实际设备', () => {
  const ev = parseDeviceEvidence('using device CUDA1: Tesla T4\nload_tensors: offloaded 33/33 layers to GPU')
  const result = compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA1' }, ev)
  assert.equal(result.ok, true)
  assert.ok(result.reason.includes('CUDA1'), result.reason)
  assert.ok(result.reason.includes('Tesla T4'), result.reason)
})

test('compareBinding：绑 CUDA1 实际 CUDA0 → ok=false 且 reason 提到实际设备', () => {
  const ev = parseDeviceEvidence('using device CUDA0: Tesla T4\nload_tensors: offloaded 33/33 layers to GPU')
  const result = compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA1' }, ev)
  assert.equal(result.ok, false)
  assert.ok(result.reason.includes('CUDA0'), result.reason)
  assert.ok(result.reason.includes('Tesla T4'), result.reason)
  assert.ok(result.reason.includes('实际使用'), result.reason)
})

test('compareBinding：证据不足 → ok=null，不冤枉', () => {
  assert.equal(compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA1' }, parseDeviceEvidence('hello')).ok, null)
  assert.equal(compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA1' }, {}).ok, null)
  assert.equal(compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA1' }, null).ok, null)
  assert.equal(compareBinding(null, parseDeviceEvidence('using device CUDA0')).ok, null)
  // 只有后端线索、没有具体设备：显式绑定判 null
  const vague = compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA0' }, parseDeviceEvidence('load_tensors: offloaded 33/33 layers to GPU'))
  assert.equal(vague.ok, null)
  // 绑定值本身认不出来：也是「无法确认」，不能冤枉成不一致
  assert.equal(compareBinding({ backend: 'llamacpp-cuda', deviceId: '随便写的' }, parseDeviceEvidence('using device CUDA0: Tesla T4')).ok, null)
})

test('compareBinding：自动绑定报告实际落卡；CPU 回退判 false', () => {
  const ev = parseDeviceEvidence('using device CUDA0: Tesla T4\nload_tensors: offloaded 33/33 layers to GPU')
  const auto = compareBinding({ backend: 'llamacpp-cuda' }, ev)
  assert.equal(auto.ok, true)
  assert.ok(auto.reason.includes('CUDA0'), auto.reason)

  const cpu = parseDeviceEvidence('using device CUDA0: Tesla T4\nload_tensors: offloading 0 repeating layers to GPU')
  assert.equal(compareBinding({ backend: 'llamacpp-cuda' }, cpu).ok, false)
  assert.equal(compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA0' }, cpu).ok, false)
  assert.ok(compareBinding({ backend: 'llamacpp-cuda', deviceId: 'CUDA0' }, cpu).reason.includes('没有卸载到 GPU'))
})

/* --------------------------------------------------------- 9. 模块契约 */

test('模块契约：导出齐全、BACKEND_ENV 形状正确、源码不依赖 fs/子进程', () => {
  const src = fs.readFileSync(new URL('../lib/devices.mjs', import.meta.url), 'utf8')
  assert.equal(src.includes('node:fs'), false, '设备映射必须是纯函数，不允许读文件')
  assert.equal(src.includes('node:child_process'), false, '设备映射必须是纯函数，不允许起子进程')

  assert.deepEqual(DEVICE_BACKENDS, ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda'])
  assert.deepEqual(Object.keys(BACKEND_ENV).sort(), [...DEVICE_BACKENDS].sort())
  assert.deepEqual(BACKEND_ENV['llamacpp-cuda'], { var: 'CUDA_VISIBLE_DEVICES', prefix: 'CUDA', aliases: [] })
  assert.deepEqual(BACKEND_ENV['llamacpp-vulkan'], { var: 'GGML_VK_VISIBLE_DEVICES', prefix: 'Vulkan', aliases: [] })
  assert.equal(BACKEND_ENV['llamacpp-rocm'].var, 'HIP_VISIBLE_DEVICES')
  assert.ok(BACKEND_ENV['llamacpp-rocm'].aliases.includes('ROCR_VISIBLE_DEVICES'))

  for (const fn of [parseBackendDevice, normalizeName, matchGpu, mapInventory, bindingEnv, bindingLabel, parseDeviceEvidence, compareBinding]) {
    assert.equal(typeof fn, 'function')
  }
})

/* ============ 1.9.1：名字差异导致的「卡明明在、却显示没出现在任何后端列表」 ============
 * 用户截图：AMD Radeon RX 9070 XT 在「引擎与硬件」里说「这张卡没有出现在任何已安装
 * llama.cpp 后端的设备列表里」，可同一页的绑定下拉框里明明列着 Vulkan0 · 同一张卡。
 * 根因两条：(1) WMI 名与 --list-devices 名有型号后缀差异时纯名字匹配会失败；
 *          (2) 失败文案是笼统的否定句，把「后端没装」也归咎成「卡不存在」。
 */

test('matchGpu：名字有 (TM)/型号后缀差异时仍能认出（OEM 精简名场景）', () => {
  const gpus = [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }]
  assert.equal(matchGpu('Vulkan0 AMD Radeon(TM) RX 9070 XT (16304 MiB)', gpus), 0)
  // 反向：设备串是精简名、WMI 名带后缀
  const gpus2 = [{ name: 'AMD Radeon RX 9070 XT 16GB', vendor: 'amd', virtual: false }]
  assert.equal(matchGpu('Vulkan0 AMD Radeon RX 9070 XT', gpus2), 0)
})

test('matchGpu：唯一真卡回退不能错配（虚拟卡 / 别家厂商）', () => {
  // 虚拟卡即便是唯一非空 vendor 的邻居，也不能被认领
  const withVirtual = [
    { name: 'Microsoft Basic Display Adapter', vendor: '', virtual: true },
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
  ]
  assert.equal(matchGpu('Vulkan0 Microsoft Basic Display Adapter', withVirtual), null, '虚拟卡不参与')
  // vendor 为空的卡不能被回退认领（gname.includes('') 恒真的陷阱）
  assert.equal(matchGpu('Vulkan0 Some Unknown Device', [
    { name: 'Unknown Card', vendor: '', virtual: false },
  ].map((g) => ({ ...g, name: 'AMD Radeon RX 9070 XT', vendor: 'amd' }))), null, '设备名里没提 AMD 就不认')
  // 别家厂商的卡不能被塞给唯一的 AMD 卡
  assert.equal(matchGpu('CUDA0 NVIDIA Tesla T4', [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }]), null)
})

test('mapInventory：没设备的卡给出可读原因，不再一律说「没有出现在任何后端列表」', () => {
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
  ]
  const inv = [
    { backend: 'llamacpp-vulkan', label: 'Vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], error: '' },
    { backend: 'llamacpp-cuda', label: 'CUDA', devices: [], error: '该后端运行时未安装' },
  ]
  const r = mapInventory({ gpus, inventory: inv })
  const amd = r.gpus.find((g) => g.vendor === 'amd')
  const nv = r.gpus.find((g) => g.vendor === 'nvidia')
  assert.deepEqual(amd.devices.map((d) => d.id), ['Vulkan0'])
  assert.equal(amd.noDeviceReason, '', '有设备的卡不该有原因文案')
  // 1.9.9（用户明确要求）：不再列举「已识别的设备是 Vulkan0（Vulkan） / CUDA0（CUDA）」，
  // 那句话对本卡没帮助，只让卡片变啰嗦。一句话说清「这张卡没被报成设备」即可。
  assert.equal(nv.noDeviceReason, '当前已装后端没有把这张卡报成设备')
  assert.doesNotMatch(nv.noDeviceReason, /已识别的设备是/, '用户要求删掉这段')
  assert.doesNotMatch(nv.noDeviceReason, /没有出现在任何已安装/, '旧误导文案必须消失')
})

test('mapInventory：一个后端都没装时说清「先装后端」，而不是说卡不存在', () => {
  const r = mapInventory({
    gpus: [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false }],
    inventory: [
      { backend: 'llamacpp-vulkan', label: 'Vulkan', devices: [], error: '该后端运行时未安装' },
      { backend: 'llamacpp-cuda', label: 'CUDA', devices: [], error: '该后端运行时未安装' },
    ],
  })
  assert.match(r.gpus[0].noDeviceReason, /尚未安装任何 llama\.cpp 后端运行时/)
})

test('vendorFromNameOnly：WMI 厂商为空时靠卡名补判（DESKTOP-BBFI2D3 实测场景）', () => {
  assert.equal(vendorFromNameOnly('AMD Radeon RX 9070 XT'), 'amd')
  assert.equal(vendorFromNameOnly('NVIDIA Tesla T4'), 'nvidia')
  assert.equal(vendorFromNameOnly('AMD Radeon(TM) 8060S Graphics'), 'amd')
  assert.equal(vendorFromNameOnly('Intel Arc A770'), 'intel')
  // 认不出就认不出，不硬猜
  assert.equal(vendorFromNameOnly('Microsoft Basic Display Adapter'), '')
  assert.equal(vendorFromNameOnly('未知显卡'), '')
  assert.equal(vendorFromNameOnly(''), '')
  assert.equal(vendorFromNameOnly(null), '')
})

test('mapInventory：gpus[].vendor 为空时不能把真卡丢掉（截图自相矛盾的根因）', () => {
  // 实测：对端 Win32_VideoController 的 Vendor 字段为空串，两张真卡都是 ''。
  // 修复前 realGpus 过滤 !!g.vendor 会得到 0 张 → 分卡行整个消失，
  // 而绑定下拉框（deviceInventory）里 Vulkan0 还在 → 面板两处说法矛盾。
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: '', virtual: false, vramMB: 16304 },
    { name: 'NVIDIA Tesla T4', vendor: '', virtual: false, vramMB: 15360 },
  ]
  const r = mapInventory({
    gpus,
    inventory: [
      { backend: 'llamacpp-vulkan', label: 'Vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB, 15419 MiB free)'], error: '' },
      { backend: 'llamacpp-cuda', label: 'CUDA', devices: [], error: '该后端运行时未安装' },
    ],
  })
  const real = r.gpus.filter((g) => !g.virtual && g.vendor)
  assert.equal(real.length, 2, '两张真卡都必须在，不能被 vendor 空值过滤掉')
  const amd = r.gpus.find((g) => g.vendor === 'amd')
  const nv = r.gpus.find((g) => g.vendor === 'nvidia')
  assert.deepEqual(amd.devices.map((d) => d.id), ['Vulkan0'], '名字匹配仍要正确归卡')
  // 1.9.9：这张卡确实没设备（CUDA 未安装），一句话说明即可，不再列举别人的设备号
  assert.equal(nv.noDeviceReason, '当前已装后端没有把这张卡报成设备')
  assert.equal(r.multiVendor, true, '补判出 amd + nvidia 后应识别为跨厂商')
})

test('mapInventory：vendor 已有值时不被卡名覆盖（PNP 证据优先）', () => {
  // detect.mjs 用 VEN_xxxx 判出的厂商更硬，不能因为卡名像别家就被改掉
  const r = mapInventory({
    gpus: [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }],
    inventory: [],
  })
  assert.equal(r.gpus[0].vendor, 'amd')
})

/* ===== 1.9.3：Tesla TCC / 兼容性安装（T4驱动装T10卡）的 Vulkan 提醒 ===== */

test('detectNvidiaModelMismatch：nvidia-smi 报 Tesla T10、显示适配器报 Tesla T4 → 识别为兼容性安装', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  // 1.9.13：按 PCI 位置配对，并给出三方数据
  const gpus = [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false, busId: '7:0.0', pciDevice: '1E37' }]
  const nv = [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC', displayActive: false }]
  const mm = detectNvidiaModelMismatch(gpus, nv)
  assert.equal(mm.length, 1)
  assert.equal(mm[0].smiName, 'Tesla T10', 'nvidia-smi 报的名字')
  assert.equal(mm[0].windowsName, 'NVIDIA Tesla T4', 'Windows 驱动自称的名字')
  assert.equal(mm[0].pciDevice, '1E37', 'PCI 设备号')
  // 关键：1E37 是 T10 的设备号，所以结论必须以 PCI 号为准，不能被驱动名带成 T4
  assert.equal(mm[0].authoritative, 'Tesla T10', 'PCI 设备号 1E37 指向 Tesla T10')
  assert.equal(mm[0].source, 'pci', '结论来自 PCI 设备号')
  assert.equal(mm[0].mismatch, true)
})

test('detectNvidiaModelMismatch：型号名一致（普通 N 卡）不误报', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  const gpus = [{ name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', virtual: false }]
  const nv = [{ name: 'NVIDIA GeForce RTX 4090', driverModel: 'WDDM', displayActive: true }]
  assert.deepEqual(detectNvidiaModelMismatch(gpus, nv), [])
})

test('fillMissingDevices：Vulkan 缺卡 + TCC → 提示切 WDDM，并说明 CUDA 不受影响', async () => {
  const { fillMissingDevices } = await import('../lib/devices.mjs')
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: '', virtual: false },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
  ]
  const inv = [{ backend: 'llamacpp-vulkan', label: 'GGUF · Vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], error: '' }]
  fillMissingDevices(gpus, inv, {
    nvidiaDriverModels: [{ name: 'Tesla T10', driverModel: 'TCC', displayActive: false }],
    nvidiaModelMismatch: [{ detected: 'Tesla T10', reported: 'NVIDIA Tesla T4', driverModel: 'TCC' }],
  })
  const reason = inv[0].missing[0].reason
  assert.match(reason, /TCC/, '要点明 TCC 是原因')
  assert.match(reason, /WDDM/, '要给出切 WDDM 的方向')
  assert.match(reason, /CUDA 不受影响/, '要说明 CUDA 还能用')
  assert.match(reason, /兼容性安装/, '要指出 T4 驱动装 T10 卡这个特殊情况')
  assert.match(reason, /注册表/, '要提示改注册表')
  assert.equal(inv[0].missing[0].driverModel, 'TCC')
})

test('fillMissingDevices：已是 WDDM 但仍枚举不到 + 型号不一致 → 提示改注册表让 Windows 识别', async () => {
  const { fillMissingDevices } = await import('../lib/devices.mjs')
  const gpus = [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false }]
  const inv = [{ backend: 'llamacpp-vulkan', label: 'GGUF · Vulkan', devices: [], error: '' }]
  fillMissingDevices(gpus, inv, {
    nvidiaDriverModels: [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'WDDM', displayActive: false }],
    nvidiaModelMismatch: [{
      busId: '7:0.0', windowsName: 'NVIDIA Tesla T4', smiName: 'Tesla T10',
      pciDevice: '1E37', authoritative: 'Tesla T10', source: 'pci', mismatch: true, driverModel: 'WDDM',
    }],
  })
  const reason = inv[0].missing[0].reason
  assert.match(reason, /注册表/)
  assert.match(reason, /Tesla T10/)
  assert.doesNotMatch(reason, /切到 WDDM/, '已经是 WDDM 了，不该再让人去切')
})

test('fillMissingDevices：普通 N 卡（WDDM、无型号问题）缺卡 → 退回通用说明，不硬套 TCC 文案', async () => {
  const { fillMissingDevices } = await import('../lib/devices.mjs')
  const gpus = [{ name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', virtual: false }]
  const inv = [{ backend: 'llamacpp-vulkan', label: 'GGUF · Vulkan', devices: [], error: '' }]
  fillMissingDevices(gpus, inv, {
    nvidiaDriverModels: [{ name: 'NVIDIA GeForce RTX 4090', driverModel: 'WDDM', displayActive: true }],
    nvidiaModelMismatch: [],
  })
  const reason = inv[0].missing[0].reason
  assert.doesNotMatch(reason, /TCC/, '普通卡不该出现 TCC 话术')
  assert.doesNotMatch(reason, /注册表/, '普通卡不该出现注册表话术')
  assert.match(reason, /不是插件漏列/)
})

test('TCC 提醒只作用于 Vulkan 这类图形后端，CUDA 缺 AMD 卡时不会被套上 TCC 文案', async () => {
  const { fillMissingDevices } = await import('../lib/devices.mjs')
  const gpus = [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false }]
  const inv = [{ backend: 'llamacpp-cuda', label: 'GGUF · CUDA', devices: ['CUDA0 Tesla T10 (15359 MiB)'], error: '' }]
  fillMissingDevices(gpus, inv, {
    nvidiaDriverModels: [{ name: 'Tesla T10', driverModel: 'TCC', displayActive: false }],
    nvidiaModelMismatch: [],
  })
  const reason = inv[0].missing[0].reason
  assert.doesNotMatch(reason, /TCC/)
  assert.match(reason, /不是插件漏列/)
})

/* ===== 1.9.4：显存容量归一到标准档位（ECC 占用后不得显示「15G」）===== */

test('vramCapacityGB：Tesla T10 开 ECC 后报 15359 MiB → 16 GB，绝不出现 15G', async () => {
  const { vramCapacityGB } = await import('../lib/detect.mjs')
  // 实测：标称 16GB 的卡开 ECC 后固定少 1/16，--list-devices 报 15359 MiB。
  // 直接 Math.round(15359/1024) = 15 会造出一个不存在的规格，用户当场指出。
  for (const mb of [15359, 15360, 15190, 15300]) {
    assert.equal(vramCapacityGB(mb), 16, mb + ' MiB 应归一为 16GB')
    assert.notEqual(vramCapacityGB(mb), 15, '绝不允许显示 15G（没有这种卡）')
  }
})

test('vramCapacityGB：常见容量档位归一正确', async () => {
  const { vramCapacityGB } = await import('../lib/detect.mjs')
  const cases = [
    [12288, 12], [8192, 8], [24576, 24], [11264, 11], [4096, 4],
    [16304, 16], [16368, 16], [16459, 16], [32768, 32], [49152, 48],
  ]
  for (const [mb, gb] of cases) assert.equal(vramCapacityGB(mb), gb, mb + ' MiB → ' + gb + 'GB')
})

test('vramCapacityGB：误差过大（非标准容量）时按观测值报，不硬套档位', async () => {
  const { vramCapacityGB } = await import('../lib/detect.mjs')
  // 5120 MiB 距 6144 差 16.7%，超阈值 → 按原值 5GB，而不是硬说成 6GB
  assert.equal(vramCapacityGB(5120), 5)
  assert.equal(vramCapacityGB(0), 0)
})

test('detectHardware：每张卡同时给 vramMB（观测）与 vramGB（归一标称）', async () => {
  const { detectHardware } = await import('../lib/detect.mjs')
  const fake = async () => ({
    gpus: [{ Name: 'NVIDIA Tesla T4', PNPDeviceID: 'PCI\\VEN_10DE&DEV_1E37', DriverVersion: '616.92', AdapterRAM: 4293918720 }],
    vram: { 'NVIDIA Tesla T4': 16106127360 }, // 15360 MiB
    npus: [],
  })
  const hw = await detectHardware({ psJson: fake, nvidiaDriverModels: async () => [] })
  const g = hw.gpus[0]
  assert.equal(g.vramMB, 15360, 'vramMB 保留观测值，供诊断')
  assert.equal(g.vramGB, 16, 'vramGB 是归一后的标称容量，界面用它')
})

/* ===== 1.9.5：ECC 状态探测与展示 ===== */

test('detectNvidiaDriverModels：解析 ECC 状态（Enabled / Disabled / 不支持）', async () => {
  const { detectNvidiaDriverModels } = await import('../lib/detect.mjs')
  const fakeExec = (out) => (_cmd, _args, _opts, cb) => cb(null, out, '')
  const run = (out) => detectNvidiaDriverModels({ execFile: fakeExec(out) })

  const on = await run('Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Enabled')
  assert.equal(on[0].eccSupported, true, 'ecc.mode.current=Enabled 视为支持')
  assert.equal(on[0].eccEnabled, true)

  const off = await run('Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Disabled')
  assert.equal(off[0].eccSupported, true, 'ecc.mode.current=Disabled 仍是支持 ECC 的卡')
  assert.equal(off[0].eccEnabled, false)

  // 消费级卡报 [N/A] / [Not Supported] → 不支持 ECC，界面不该出现 ECC 字样
  for (const raw of ['NVIDIA GeForce RTX 4090, 00000000:01:00.0, 0x268410DE, WDDM, Enabled, [N/A]',
    'NVIDIA GeForce RTX 4090, 00000000:01:00.0, 0x268410DE, WDDM, Enabled, [Not Supported]']) {
    const r = await run(raw)
    assert.equal(r[0].eccSupported, null, raw + ' 应视为无 ECC 功能')
    assert.equal(r[0].eccEnabled, null)
  }
})

test('mapInventory：NVIDIA 卡挂上 ECC 状态，并给出归一后的 16GB', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const run = (nv) => mapInventory({
    gpus: [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15359 }],
    inventory: [{ backend: 'llamacpp-cuda', label: 'CUDA', devices: ['CUDA0 Tesla T10 (15359 MiB)'], error: '' }],
    nvidiaDriverModels: nv,
  }).gpus[0]

  const on = run([{ name: 'Tesla T10', driverModel: 'TCC', eccSupported: true, eccEnabled: true }])
  assert.equal(on.vramGB, 16, 'ECC 吃掉 1/16 后仍应显示 16GB，不是 15G')
  assert.equal(on.eccSupported, true)
  assert.equal(on.eccEnabled, true)

  const off = run([{ name: 'Tesla T10', driverModel: 'TCC', eccSupported: true, eccEnabled: false }])
  assert.equal(off.eccEnabled, false, 'ECC 关闭时必须是 false，界面显示 ECC OFF')

  const none = run([{ name: 'Tesla T10', driverModel: 'TCC', eccSupported: null, eccEnabled: null }])
  assert.equal(none.eccSupported, null, '无 ECC 功能时保持 null，界面不显示 ECC')
})

test('mapInventory：没有 nvidia-smi 时不伪造 ECC 状态', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const g = mapInventory({
    gpus: [{ name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304 }],
    inventory: [],
  }).gpus[0]
  assert.equal(g.eccSupported, null, 'AMD 卡没有 ECC 概念，不得显示 ECC 标记')
  assert.equal(g.eccEnabled, null)
  assert.equal(g.vramGB, 16)
})

test('mapInventory：多张 NVIDIA 卡时 ECC 不串卡（按名匹配而非取第一张）', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const r = mapInventory({
    gpus: [
      { name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15359 },
      { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramMB: 24564 },
    ],
    inventory: [],
    nvidiaDriverModels: [
      { name: 'Tesla T10', driverModel: 'TCC', eccSupported: true, eccEnabled: true },
      { name: 'NVIDIA GeForce RTX 4090', driverModel: 'WDDM', eccSupported: null, eccEnabled: null },
    ],
  })
  const t4 = r.gpus.find((g) => /Tesla/.test(g.name))
  const rtx = r.gpus.find((g) => /4090/.test(g.name))
  assert.equal(t4.eccEnabled, true, 'Tesla 的 ECC ON 不能串到 4090 上')
  assert.equal(rtx.eccSupported, null, '4090 不该被标成 ECC 卡')
})

test('detectNvidiaDriverModels：ECC 改了没重启时 current 与 pending 不同（用户实测状态）', async () => {
  const { detectNvidiaDriverModels } = await import('../lib/detect.mjs')
  const fakeExec = (out) => (_cmd, _args, _opts, cb) => cb(null, out, '')
  // 对端真实输出：`Tesla T10, TCC, Disabled, Enabled, Disabled`
  // → 当前 ECC 还开着（占显存），但已排队关闭，重启后才释放
  const r = await detectNvidiaDriverModels({ execFile: fakeExec('Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Enabled, Disabled') })
  assert.equal(r[0].eccEnabled, true, '当前仍是 Enabled，显存还被 ECC 占着')
  assert.equal(r[0].eccPending, false, 'pending 是 Disabled，说明已排队关闭')
  assert.equal(r[0].eccSupported, true)

  // 重启后：两者一致，不再提示
  const r2 = await detectNvidiaDriverModels({ execFile: fakeExec('Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Disabled, Disabled') })
  assert.equal(r2[0].eccEnabled, false)
  assert.equal(r2[0].eccPending, false, '一致时不该再提示要重启')
  assert.equal(r2[0].vramMB, 0, '旧 7 列输出兼容：缺 memory.total 时为 0')

  // 8 列输出带 nvidia-smi 实测 memory.total（如 16384 MiB）
  const r3 = await detectNvidiaDriverModels({ execFile: fakeExec('Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Disabled, Disabled, 16384 MiB') })
  assert.equal(r3[0].vramMB, 16384)
})

test('mapInventory：ECC 待重启状态透传到卡上，供界面提示', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const g = mapInventory({
    gpus: [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15359 }],
    inventory: [],
    nvidiaDriverModels: [{ name: 'Tesla T10', driverModel: 'TCC', eccSupported: true, eccEnabled: true, eccPending: false }],
  }).gpus[0]
  assert.equal(g.eccEnabled, true)
  assert.equal(g.eccPending, false, '待重启状态要传出去，否则用户不懂为什么关了还少 1G')
  assert.equal(g.vramGB, 16)
})

/* ===== 1.9.9：用户截图反馈的三个小问题 ===== */

test('matchGpu：T4 兼容驱动报成 T10 时仍能归到同一张卡（问题2 的根因）', async () => {
  const { matchGpu, mapInventory } = await import('../lib/devices.mjs')
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: '', vramMB: 16304 },
    { name: 'NVIDIA Tesla T4', vendor: '', vramMB: 15359 },
  ]
  // 用户对端真实情况：卡本体 T10，装的是 T4 兼容驱动 → 两个来源型号不同
  assert.equal(matchGpu('CUDA0 Tesla T10 (15190 MiB, 15049 MiB free)', gpus), 1,
    'Tesla T10 必须归到 WMI 报的 Tesla T4 上，不能判成「没有设备号」')

  const r = mapInventory({
    gpus,
    inventory: [
      { backend: 'llamacpp-vulkan', label: 'Vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], error: '' },
      { backend: 'llamacpp-cuda', label: 'CUDA', devices: ['CUDA0 Tesla T10 (15190 MiB)'], error: '' },
    ],
  })
  const tesla = r.gpus.find((g) => /Tesla/.test(g.name))
  assert.deepEqual(tesla.devices.map((d) => d.id), ['CUDA0'], 'Tesla 必须带上 CUDA0 设备号')
  assert.equal(tesla.noDeviceReason, '', '有设备号后不该再有「没被报成设备」的解释')
})

test('matchGpu：同族多张卡时不猜（宁可认不出也不认错卡）', async () => {
  const { matchGpu } = await import('../lib/devices.mjs')
  // 两张 Tesla 就无法判断 CUDA0 是哪一张，只能返回 null
  const twoTesla = [{ name: 'NVIDIA Tesla T4' }, { name: 'NVIDIA Tesla T10' }]
  assert.equal(matchGpu('CUDA0 Tesla T20', twoTesla), null, '同族多卡不能乱认')
  // 不同族仍可安全匹配
  const mixed = [{ name: 'NVIDIA Tesla T4' }, { name: 'NVIDIA GeForce RTX 4090' }]
  assert.equal(matchGpu('CUDA0 Tesla T10', mixed), 0, 'Tesla 族唯一时可以认')
})

test('noDeviceReason：删掉「已识别的设备是 ...」这段啰嗦解释（问题2 的要求）', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const r = mapInventory({
    gpus: [{ name: 'NVIDIA GeForce RTX 9999', vendor: 'nvidia' }],
    inventory: [
      { backend: 'llamacpp-vulkan', label: 'Vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], error: '' },
    ],
  })
  const g = r.gpus[0]
  assert.ok(g.noDeviceReason, '真没设备号时仍要给一句原因')
  assert.doesNotMatch(g.noDeviceReason, /已识别的设备是/, '不该再列举其它已识别设备')
  assert.doesNotMatch(g.noDeviceReason, /Vulkan0/, '更不该把别的卡的设备号塞进来')
})

test('canonicalGpuLabel & resolveTtsDevice unify NVIDIA Tesla T10 16G naming', async () => {
  const { canonicalGpuLabel } = await import('../lib/detect.mjs')
  const { resolveTtsDevice } = await import('../lib/tts-service.mjs')

  assert.equal(canonicalGpuLabel({ name: 'NVIDIA Tesla T4', displayName: 'Tesla T10', vendor: 'nvidia', vramMB: 16384 }), 'NVIDIA Tesla T10 16G')
  assert.equal(canonicalGpuLabel({ name: 'AMD Radeon(TM) RX 9070 XT', vendor: 'amd', vramMB: 16304 }), 'AMD Radeon RX 9070 XT 16G')
  assert.equal(canonicalGpuLabel({ name: 'Tesla T10', vendor: 'nvidia', vramGB: 16 }), 'NVIDIA Tesla T10 16G')

  const res = resolveTtsDevice(
    { provider: 'auto', deviceId: '1' },
    [
      { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304 },
      { index: 1, name: 'NVIDIA Tesla T4', displayName: 'Tesla T10', canonicalName: 'NVIDIA Tesla T10 16G', vendor: 'nvidia', vramMB: 16384 },
    ],
    {},
  )
  assert.equal(res.label, 'GPU1 · NVIDIA Tesla T10 16G')
})
