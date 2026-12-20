import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.15：正常显示的卡也要按 PCI 裁决显示正确型号 ===== */

const MISMATCH = [{
  busId: '7:0.0', windowsName: 'NVIDIA Tesla T4', smiName: 'Tesla T10',
  pciDevice: '1E37', authoritative: 'Tesla T10', source: 'pci', mismatch: true, driverModel: 'TCC',
}]

test('mapInventory：型号冲突时给 displayName（T10），而不是驱动自称的 T4', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const out = mapInventory({
    gpus: [{
      index: 0, name: 'NVIDIA Tesla T4', vendor: 'nvidia', driver: '32.0.16.1692',
      vramMB: 15360, vramGB: 16, busId: '7:0.0', pciDevice: '1E37',
    }],
    inventory: [{ backend: 'llamacpp-cuda', devices: ['CUDA0 Tesla T10 (15190 MiB, 15049 MiB free)'], missing: [] }],
    nvidiaDriverModels: [{ name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC', eccSupported: true, eccEnabled: true }],
    nvidiaModelMismatch: MISMATCH,
  })
  const card = (out.gpus || []).find((g) => /tesla/i.test(String(g.name || '')))
  assert.ok(card, '应映射出 Tesla 卡，实际：' + JSON.stringify((out.gpus || []).map((g) => g.name)))
  if (!card) return
  // 关键回归：界面标题必须显示裁决后的 T10，而不是驱动 INF 错标的 T4
  assert.equal(card.displayName, 'Tesla T10', '标题要用 PCI 裁决结果（用户反馈 1.9.14 仍显示 T4）')
  assert.ok(card.modelMismatch, '卡上要带 modelMismatch 供界面说明为什么叫 T10')
  assert.equal(card.modelMismatch.reported, 'NVIDIA Tesla T4')
  assert.equal(card.modelMismatch.authoritative, 'Tesla T10')
  assert.equal(card.modelMismatch.pciDevice, '1E37')
})

test('mapInventory：没有冲突时 displayName 就是原名，不额外标注', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const out = mapInventory({
    gpus: [{
      index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', driver: '32.0.32015.7029',
      vramMB: 16304, vramGB: 16, busId: '3:0.0', pciDevice: '7550',
    }],
    inventory: [{ backend: 'llamacpp-vulkan', devices: ['Vulkan0 AMD Radeon RX 9070 XT (16304 MiB)'], missing: [] }],
    nvidiaModelMismatch: [],
  })
  const card = (out.gpus || []).find((g) => /9070/i.test(String(g.name || '')))
  assert.ok(card)
  if (!card) return
  assert.equal(card.displayName, 'AMD Radeon RX 9070 XT', '无冲突时沿用原名')
  assert.equal(card.modelMismatch, null, '无冲突不该带 modelMismatch')
})

test('mapInventory：总线位置对不上时不许乱标（宁可不裁决）', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  // 真实场景：本机是 AMD 卡，冲突记录报的是另一台机器的 NVIDIA（busId 7:0.0）。
  // 绝不能把别人的裁决结果扣到这台机器的卡上。
  const out = mapInventory({
    gpus: [
      { index: 0, name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, vramGB: 16, busId: '3:0.0', pciDevice: '7550' },
    ],
    inventory: [],
    nvidiaModelMismatch: MISMATCH, // 指向 busId 7:0.0 的 Tesla
  })
  const card = (out.gpus || [])[0]
  assert.ok(card)
  if (!card) return
  assert.equal(card.modelMismatch, null, '位置对不上的卡绝不能借用别人的裁决结果')
  assert.equal(card.displayName, 'AMD Radeon RX 9070 XT', '没有自己证据就显示原名')
})

test('mapInventory：多张 NVIDIA 卡时按 busId 精确配对，不串数据', async () => {
  const { mapInventory } = await import('../lib/devices.mjs')
  const out = mapInventory({
    gpus: [
      { index: 0, name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15360, vramGB: 16, busId: '7:0.0', pciDevice: '1E37' },
      { index: 1, name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15360, vramGB: 16, busId: '8:0.0', pciDevice: '1EB8' },
    ],
    inventory: [],
    nvidiaDriverModels: [
      { name: 'Tesla T10', busId: '7:0.0', pciDevice: '1E37', driverModel: 'TCC' },
      { name: 'Tesla T4', busId: '8:0.0', pciDevice: '1EB8', driverModel: 'TCC' },
    ],
    // 只有 7:0.0 那张是 T10（1E37）；8:0.0 是真 T4（1EB8），不能跟着标 T10
    nvidiaModelMismatch: MISMATCH,
  })
  const cards = out.gpus || []
  const bus7 = cards.find((g) => g.busId === '7:0.0')
  const bus8 = cards.find((g) => g.busId === '8:0.0')
  assert.ok(bus7 && bus8, '两张卡都要在')
  if (!bus7 || !bus8) return
  assert.equal(bus7.displayName, 'Tesla T10', '位置上匹配的那张按裁决显示')
  assert.equal(bus8.modelMismatch, null, '位置对不上的那张不能借用别人的裁决结果')
  assert.equal(bus8.displayName, 'NVIDIA Tesla T4', '没有自己证据就显示原名')
})
