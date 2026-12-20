import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/* ===== 1.9.14：dxdiag 显存缓存（性能与准确性兼顾）===== */

function tmpRoot() {
  const d = path.join(os.tmpdir(), 'dnp-dxc-' + Date.now() + '-' + Math.random().toString(36).slice(2))
  fs.mkdirSync(d, { recursive: true })
  return d
}

test('detectHardware 冷缓存时绝不等 dxdiag（性能红线）', async () => {
  const { detectHardware, invalidateDxdiagVram } = await import('../lib/detect.mjs')
  const root = tmpRoot()
  try {
    invalidateDxdiagVram(root)
    const t0 = Date.now()
    const hw = await detectHardware({ cacheDir: root })
    const ms = Date.now() - t0
    // dxdiag 实测 14–19 秒；冷缓存下必须远低于此（本机 detectHardware 基线约 4.5s）
    assert.ok(ms < 12000, `冷缓存不该跑 dxdiag，实测 ${ms}ms`)

    /**
     * 1.9.34 修：**只核对「核显」的显存标注，独显不该被套用这条规则。**
     *
     * 原来写 `const amd = hw.gpus.find(g => g.vendor === 'amd')` 然后
     * 无条件断言 `amd.vramShared === true`。本机 AMD 8060S 是核显，能过；
     * 但对端真机的 AMD RX 9070 XT 是**独显**，它的 vramShared 本来就是
     * false（独显没有共享内存概念），断言必挂。
     *
     * 「AMD」不等于「核显」——这条测试把两者混为一谈了。
     * 正确做法：用 detect 自己给出的 `integrated` 字段判断，
     * 只对核显校验显存标注语义。
     */
    const amdIntegrated = hw.gpus.find((g) => g.vendor === 'amd' && g.integrated)
    if (amdIntegrated) {
      // 没缓存时退回专用显存，但必须如实标记，不能假装是全部
      assert.equal(amdIntegrated.vramShared, true, '核显拿不到总量时要标明含共享')
      assert.match(String(amdIntegrated.vramNote || ''), /专用/, '要说明这是专用显存')
    }
    // 独显（无论 AMD 还是 NVIDIA）没有共享显存概念，不该被标成含共享
    const amdDiscrete = hw.gpus.find((g) => g.vendor === 'amd' && !g.integrated)
    if (amdDiscrete) {
      assert.equal(amdDiscrete.vramShared, false, '独显不该标成含共享系统内存')
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('warm 之后 detectHardware 读到准确总量（16 GB）且不重复跑 dxdiag', async () => {
  const { detectHardware, warmDxdiagVram, readDxdiagVramCache } = await import('../lib/detect.mjs')
  const root = tmpRoot()
  try {
    // 直接写磁盘缓存，模拟「后台已经预热过」，避免测试真的跑 19 秒 dxdiag
    fs.mkdirSync(path.join(root, '.cache'), { recursive: true })
    fs.writeFileSync(path.join(root, '.cache', 'dxdiag-vram.json'), JSON.stringify({
      at: Date.now(),
      list: [{ name: 'AMD Radeon(TM) 8060S Graphics', displayMB: 16282, dedicatedMB: 334, sharedMB: 15947 }],
    }), 'utf8')
    // 清内存缓存，强制走磁盘
    const mod = await import('../lib/detect.mjs')
    mod.invalidateDxdiagVram('')
    const cache = readDxdiagVramCache(root)
    assert.equal(cache.length, 1, '能读到磁盘缓存')

    const t0 = Date.now()
    const hw = await detectHardware({ cacheDir: root })
    const ms = Date.now() - t0
    assert.ok(ms < 12000, `读缓存不该慢，实测 ${ms}ms`)
    const amd = hw.gpus.find((g) => /8060/i.test(g.name))
    if (amd) {
      assert.equal(amd.vramMB, 16282, '要用缓存里的总量')
      assert.equal(amd.vramGB, 16)
      assert.equal(amd.vramShared, true)
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('invalidateDxdiagVram 会删掉磁盘缓存（面板「重新探测」要能刷新）', async () => {
  const { invalidateDxdiagVram } = await import('../lib/detect.mjs')
  const root = tmpRoot()
  try {
    const f = path.join(root, '.cache', 'dxdiag-vram.json')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, JSON.stringify({ at: Date.now(), list: [] }), 'utf8')
    assert.equal(fs.existsSync(f), true, '前置条件：缓存文件存在')
    invalidateDxdiagVram(root)
    assert.equal(fs.existsSync(f), false, '作废后磁盘缓存应被删除，否则改了 BIOS 显存也刷新不到')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('warmDxdiagVram 是 fire-and-forget：不阻塞调用方', async () => {
  const { warmDxdiagVram } = await import('../lib/detect.mjs')
  const root = tmpRoot()
  try {
    const t0 = Date.now()
    const p = warmDxdiagVram({ cacheDir: root })
    const returnedMs = Date.now() - t0
    // 立刻返回（不 await dxdiag 的 14+ 秒）
    assert.ok(returnedMs < 1000, `warm 必须立刻返回，实测 ${returnedMs}ms`)
    assert.ok(p && typeof p.then === 'function', '要返回 Promise 以便需要时可等')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
