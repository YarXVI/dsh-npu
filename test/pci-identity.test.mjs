import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.13：型号判定按 PCI 位置配对 + 设备号裁决（阶梯验证）===== */

test('PCI 解析：总线位置归一（nvidia-smi 与 Windows 两种形态都能对上）', async () => {
  const { normalizeBusId, parseWindowsLocation, parseNvidiaDeviceId, parsePnpDeviceId } = await import('../lib/detect.mjs')
  // nvidia-smi 的 bus_id 带 8 位域前缀
  assert.equal(normalizeBusId('00000000:07:00.0'), '7:0.0')
  assert.equal(normalizeBusId('00000000:0A:00.0'), '10:0.0')
  // Windows LocationInfo：中文 / 英文系统两种写法
  assert.equal(parseWindowsLocation({ location: 'PCI 总线 7、设备 0、功能 0' }), '7:0.0')
  assert.equal(parseWindowsLocation({ location: 'PCI bus 7, device 0, function 0' }), '7:0.0')
  // 只有总线号 → 给不出设备/功能，返回空串（宁可不配对）
  assert.equal(parseWindowsLocation({ bus: '7' }), '')
  assert.equal(parseWindowsLocation({}), '')
  // 设备号：nvidia-smi 的 8 位十六进制取低 4 位；PNPDeviceID 的 DEV_xxxx
  assert.equal(parseNvidiaDeviceId('0x1E3710DE'), '1E37')
  assert.equal(parseNvidiaDeviceId('1E3710DE'), '1E37')
  assert.equal(parseNvidiaDeviceId('garbage'), '')
  assert.equal(parsePnpDeviceId('PCI\\VEN_10DE&DEV_1E37&SUBSYS_137010DE&REV_A1\\6&9197FF2&0&00000011'), '1E37')
  assert.equal(parsePnpDeviceId('ROOT\\DISPLAY\\0000'), '')
})

test('T10 装 T4 驱动：结论必须以 PCI 设备号为准（1E37 = T10），不能被驱动名带成 T4', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  // 对端实测原始数据
  const gpus = [
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false, busId: '3:0.0', pciDevice: '7550' },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false, busId: '7:0.0', pciDevice: '1E37' },
  ]
  const nvidia = [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC' }]
  const mm = detectNvidiaModelMismatch(gpus, nvidia)
  assert.equal(mm.length, 1)
  assert.equal(mm[0].authoritative, 'Tesla T10', '1E37 是 T10 的设备号，结论必须是 T10 而不是驱动自称的 T4')
  assert.equal(mm[0].source, 'pci')
  assert.equal(mm[0].windowsName, 'NVIDIA Tesla T4')
  assert.equal(mm[0].smiName, 'Tesla T10')
})

test('按总线位置配对：多卡时不会把证据挂到错误的那张卡上', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  // 两张 NVIDIA 卡：一张正常（bus 1），一张兼容性安装（bus 7）
  const gpus = [
    { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', virtual: false, busId: '1:0.0', pciDevice: '2684' },
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false, busId: '7:0.0', pciDevice: '1E37' },
  ]
  const nvidia = [
    { name: 'NVIDIA GeForce RTX 4090', busId: '1:0.0', pciDevice: '2684', driverModel: 'WDDM' },
    { name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC' },
  ]
  const mm = detectNvidiaModelMismatch(gpus, nvidia)
  assert.equal(mm.length, 1, '只有真正冲突的那张卡入结果')
  assert.equal(mm[0].busId, '7:0.0', '证据必须挂在 bus 7 上，不能算到 4090 头上')
  assert.equal(mm[0].windowsName, 'NVIDIA Tesla T4')
})

test('配不上总线位置时不硬匹配（宁可不报，也不报错卡）', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  // 两张 NVIDIA 卡但 busId 全缺失 → 无法确定是哪张，不该断言
  const gpus = [
    { name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false },
    { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', virtual: false },
  ]
  const nvidia = [{ name: 'Tesla T10', driverModel: 'TCC' }]
  assert.deepEqual(detectNvidiaModelMismatch(gpus, nvidia), [], '多卡且无总线信息时不猜')
})

test('型号名一致时保持静默（普通 N 卡不产生任何提示）', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  const gpus = [{ name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', virtual: false, busId: '1:0.0', pciDevice: '2684' }]
  const nvidia = [{ name: 'NVIDIA GeForce RTX 4090', busId: '1:0.0', pciDevice: '2684', driverModel: 'WDDM' }]
  assert.deepEqual(detectNvidiaModelMismatch(gpus, nvidia), [])
})

test('PCI 设备号查不到时按用户选择回退到 nvidia-smi 的报法', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  // 一个不在表里的设备号（模拟新卡）
  const gpus = [{ name: 'NVIDIA Some New Card', vendor: 'nvidia', virtual: false, busId: '2:0.0', pciDevice: 'FFFF' }]
  const nvidia = [{ name: 'Tesla Brand New', busId: '2:0.0', pciDevice: 'FFFF', driverModel: 'WDDM' }]
  const mm = detectNvidiaModelMismatch(gpus, nvidia)
  assert.equal(mm.length, 1)
  assert.equal(mm[0].authoritative, 'Tesla Brand New', '表里没有就回退到 nvidia-smi 报的名字')
  assert.equal(mm[0].source, 'smi-report', '要标明结论来源，不能假装是 PCI 裁决的')
})

test('虚拟显示适配器不参与配对', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  const gpus = [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: true, busId: '7:0.0', pciDevice: '1E37' }]
  const nvidia = [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC' }]
  assert.deepEqual(detectNvidiaModelMismatch(gpus, nvidia), [])
})

test('fillMissingDevices：三方数据都进提示文案，且标明是哪张卡', async () => {
  const { fillMissingDevices } = await import('../lib/devices.mjs')
  const gpus = [{ name: 'NVIDIA Tesla T4', vendor: 'nvidia', virtual: false, busId: '7:0.0', pciDevice: '1E37' }]
  const inv = [{ backend: 'llamacpp-vulkan', label: 'GGUF · Vulkan', devices: [], error: '' }]
  fillMissingDevices(gpus, inv, {
    nvidiaDriverModels: [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'WDDM' }],
    nvidiaModelMismatch: [{
      busId: '7:0.0', windowsName: 'NVIDIA Tesla T4', smiName: 'Tesla T10',
      pciDevice: '1E37', authoritative: 'Tesla T10', source: 'pci', mismatch: true, driverModel: 'WDDM',
    }],
  })
  const reason = inv[0].missing[0].reason
  assert.match(reason, /注册表/)
  assert.match(reason, /Tesla T10/, '结论型号必须是 T10')
  assert.match(reason, /1E37/, '要把 PCI 设备号作为依据告诉用户')
  assert.doesNotMatch(reason, /切到 WDDM/, '已经是 WDDM，不该再让人去切')
})
