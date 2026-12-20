import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.14：核显/APU 的共享显存 ===== */

test('isIntegratedGpu：核显与独显的正确区分', async () => {
  const { isIntegratedGpu } = await import('../lib/detect.mjs')
  const yes = [
    'AMD Radeon(TM) 8060S Graphics',
    'AMD Radeon Graphics',
    'AMD Radeon 780M',
    'AMD Radeon 680M',
    'Intel(R) Iris(R) Xe Graphics',
    'Intel(R) UHD Graphics 630',
  ]
  for (const n of yes) assert.equal(isIntegratedGpu(n, '', ''), true, n + ' 应判为核显')
  const no = [
    'AMD Radeon RX 9070 XT',
    'NVIDIA GeForce RTX 4090',
    'NVIDIA Tesla T10',
    'AMD Radeon PRO W6800',
  ]
  for (const n of no) assert.equal(isIntegratedGpu(n, '', ''), false, n + ' 应判为独显，不能标共享')
})

test('parseDxdiagText：解析 Display/Dedicated/Shared 三件套（真实 dxdiag 片段）', async () => {
  const { parseDxdiagText } = await import('../lib/detect.mjs')
  // 本机 dxdiag 实测原样
  const text = [
    '           Card name: AMD Radeon(TM) 8060S Graphics',
    '      Display Memory: 16282 MB',
    '    Dedicated Memory: 334 MB',
    '       Shared Memory: 15947 MB',
  ].join('\r\n')
  const r = parseDxdiagText(text)
  assert.equal(r.length, 1)
  assert.equal(r[0].name, 'AMD Radeon(TM) 8060S Graphics')
  assert.equal(r[0].displayMB, 16282, '总量')
  assert.equal(r[0].dedicatedMB, 334, '专用')
  assert.equal(r[0].sharedMB, 15947, '共享')
})

test('parseDxdiagText：多卡时分段解析，空输入不炸', async () => {
  const { parseDxdiagText } = await import('../lib/detect.mjs')
  const text = [
    '           Card name: AMD Radeon RX 9070 XT',
    '      Display Memory: 16304 MB',
    '    Dedicated Memory: 16304 MB',
    '       Shared Memory: 0 MB',
    '           Card name: AMD Radeon(TM) 8060S Graphics',
    '      Display Memory: 16282 MB',
    '    Dedicated Memory: 334 MB',
    '       Shared Memory: 15947 MB',
  ].join('\r\n')
  const r = parseDxdiagText(text)
  assert.equal(r.length, 2)
  assert.equal(r[0].sharedMB, 0, '独显共享为 0')
  assert.equal(r[1].sharedMB, 15947)
  assert.deepEqual(parseDxdiagText(''), [])
  assert.deepEqual(parseDxdiagText('no card name here'), [])
})

/**
 * 1.9.34 修：这两条测试**依赖本机硬件**（AMD 8060S 核显），
 * 但一度写成硬失败，于是在对端真机（Tesla T10 + RX 9070 XT，无 8060S）上必挂。
 *
 * 硬件相关的冒烟测试应该「不适用就跳过」，而不是「没有就失败」——
 * 否则任何在多台机器上跑测试的人都会看到假失败，久了就习惯性忽略红灯。
 *
 * 用 `t.skip()` 明确表达「这条不适用于本机」，而不是删掉或用 if 悄悄绕过：
 * 跳过会显示在报告里，看的人知道它没跑；if 绕过则是静默的。
 */
test('核心回归：APU 核显不能被算成 512MB（本机 8060S 的真实事故）', async (t) => {
  const { detectHardware } = await import('../lib/detect.mjs')
  // 注入 dxdiag 结果，模拟本机真实数据；不真的跑 dxdiag（慢且依赖机器）
  const hw = await detectHardware({
    dxdiagVram: async () => ([
      { name: 'AMD Radeon(TM) 8060S Graphics', displayMB: 16282, dedicatedMB: 334, sharedMB: 15947 },
    ]),
  })
  const amd = hw.gpus.find((g) => /8060/i.test(g.name))
  if (!amd) {
    t.skip('本机没有 AMD 8060S 核显（对端是 Tesla T10 + RX 9070 XT），跳过')
    return
  }
  // CIM 与注册表都只报 512MB，这是核显的「专用」部分，绝不能当总量
  assert.notEqual(amd.vramMB, 512, '不能把 512MB 专用显存当成全部显存（旧 bug）')
  assert.equal(amd.vramGB, 16, '总容量应归一为 16 GB')
  assert.equal(amd.integrated, true, '要识别为核显')
  assert.equal(amd.vramShared, true, '要标记显存含共享系统内存')
})

test('核显拿不到 dxdiag 时：保留专用值但必须标共享，不能假装是全部', async (t) => {
  const { detectHardware } = await import('../lib/detect.mjs')
  const hw = await detectHardware({ dxdiagVram: async () => [] })
  const amd = hw.gpus.find((g) => /8060/i.test(g.name))
  if (!amd) {
    t.skip('本机没有 AMD 8060S 核显，跳过')
    return
  }
  assert.equal(amd.integrated, true)
  assert.equal(amd.vramShared, true, '拿不到总量也要标明这是专用（可能不全）')
  assert.match(String(amd.vramNote || ''), /专用/, '要说明只读到专用显存')
})

test('独显不受影响：仍用注册表/AdapterRAM 的值，且不标共享', async () => {
  const { detectHardware } = await import('../lib/detect.mjs')
  const hw = await detectHardware({
    dxdiagVram: async () => ([
      { name: 'AMD Radeon RX 9070 XT', displayMB: 16304, dedicatedMB: 16304, sharedMB: 0 },
    ]),
  })
  // 本机没有 9070 XT，这条只验证「没有核显时不会误标」
  for (const g of hw.gpus) {
    if (!g.integrated) assert.equal(g.vramShared, false, '独显不该标共享')
  }
})
