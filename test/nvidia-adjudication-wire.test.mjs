import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.17：NVIDIA 型号裁决必须**真的接线**（连漏两版的根因） ===== */

const GPU_T4 = {
  name: 'NVIDIA Tesla T4', vendor: 'nvidia', driver: '32.0.16.1692', virtual: false,
  vramMB: 15360, vramGB: 16, pciDevice: '1E37', busId: '7:0.0', integrated: false,
}
const SMI_T10 = [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC', eccEnabled: true }]

test('detectHardware 会调用 nvidia-smi 并产出 nvidiaModelMismatch 字段', async () => {
  const { detectHardware } = await import('../lib/detect.mjs')
  const PNP = 'PCI\\VEN_10DE&DEV_1E37&SUBSYS_12A210DE&REV_A1\\4&1C0F1B2&0&0008'
  // 注入假探测：模拟一台只有 NVIDIA 卡的机器。
  // loc 是以 PnP 实例 ID 为键的对象，值是 { location }（Windows 的 PCI 位置字符串），
  // detectHardware 靠它算出 busId `7:0.0`，再和 nvidia-smi 的 bus_id 配对。
  const hw = await detectHardware({
    psJson: async () => ({
      gpus: [{
        Name: 'NVIDIA Tesla T4',
        PNPDeviceID: PNP,
        DriverVersion: '32.0.16.1692',
        AdapterRAM: 0,
      }],
      npus: [],
      loc: { [PNP]: { location: 'PCI bus 7, device 0, function 0' } },
    }),
    nvidiaDriverModels: async () => SMI_T10, // 不真起 nvidia-smi
    dxdiagVram: async () => [],
    cacheDir: '',
  })
  // 关键：字段必须存在（旧版根本没有这两个键，probe 读到 undefined → 裁决永远落空）
  assert.ok(Array.isArray(hw.nvidiaDriverModels), 'detectHardware 必须返回 nvidiaDriverModels')
  assert.ok(Array.isArray(hw.nvidiaModelMismatch), 'detectHardware 必须返回 nvidiaModelMismatch')
  assert.equal(hw.nvidiaDriverModels.length, 1)
  assert.equal(hw.nvidiaModelMismatch.length, 1, 'T4 vs T10 应判为冲突；busId=' + JSON.stringify(hw.gpus.map((g) => g.busId)))
  const m = hw.nvidiaModelMismatch[0]
  assert.equal(m.authoritative, 'Tesla T10', 'PCI 设备号 1E37 指向 T10')
  assert.equal(m.windowsName, 'NVIDIA Tesla T4')
})

test('没有 NVIDIA 卡时不产出裁决，也不该起 nvidia-smi', async () => {
  const { detectHardware } = await import('../lib/detect.mjs')
  let smiCalled = false
  const hw = await detectHardware({
    psJson: async () => ({
      gpus: [{
        Name: 'AMD Radeon RX 9070 XT',
        PNPDeviceID: 'PCI\\VEN_1002&DEV_7550&SUBSYS_0E3A1002&REV_C0\\6&2A1B3C4&0&0008',
        DriverVersion: '32.0.32015.7029',
        AdapterRAM: 0,
      }],
      npus: [], loc: {},
    }),
    nvidiaDriverModels: async () => { smiCalled = true; return [] },
    dxdiagVram: async () => [],
    cacheDir: '',
  })
  assert.equal(smiCalled, false, 'AMD 机器不该白起 nvidia-smi 进程')
  assert.deepEqual(hw.nvidiaModelMismatch, [])
})

test('probe 把 nvidiaModelMismatch 传给 mapInventory（漏参就是漏在这里）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  // 直接检查源码里 mapInventory 调用是否带上了判决参数——
  // 这个参数漏了不会报错，只会静默显示错型号，必须有测试盯着
  const src = fs.readFileSync(path.join(here, '..', 'lib', 'probe.mjs'), 'utf8')
  assert.match(src, /nvidiaModelMismatch:\s*Array\.isArray\(hw\.nvidiaModelMismatch\)/,
    'probe 调 mapInventory 时必须传 nvidiaModelMismatch，否则界面永远显示驱动自称的型号')
})

test('端到端：对端真实数据渲染出 Tesla T10 并标注驱动报 T4', async () => {
  const { detectNvidiaModelMismatch } = await import('../lib/detect.mjs')
  const { mapInventory } = await import('../lib/devices.mjs')
  const gpus = [
    GPU_T4,
    { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', virtual: false, vramMB: 16304, vramGB: 16, pciDevice: '7550', busId: '3:0.0' },
  ]
  const mismatch = detectNvidiaModelMismatch(gpus, SMI_T10)
  const mapped = mapInventory({
    gpus,
    inventory: [{ backend: 'llamacpp-cuda', devices: ['CUDA0 Tesla T10 (15190 MiB)'], missing: [] }],
    nvidiaDriverModels: SMI_T10,
    nvidiaModelMismatch: mismatch,
  })
  const nv = mapped.gpus.find((g) => /tesla/i.test(String(g.name || '')))
  assert.ok(nv, '应映射出 NVIDIA 卡')
  if (!nv) return
  assert.equal(nv.displayName, 'Tesla T10', '界面标题必须是裁决后的 T10')
  assert.equal(nv.modelMismatch.reported, 'NVIDIA Tesla T4', '要能说明驱动报的是 T4')
  assert.equal(nv.modelMismatch.pciDevice, '1E37')
})
