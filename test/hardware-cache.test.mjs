/**
 * 1.6.0 硬件探测缓存回归：内存 TTL + 落盘缓存 + stale-while-revalidate。
 *
 * 背景：`detectHardware()` 每次 spawn 一次 PowerShell（本机 1.7–4.7 s），此前面板每 3 秒的
 * `GET state` 都会走到它。1.6.0 起：内存 10 分钟、落盘 24 小时，过期后先返回旧值再后台重探。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'

const HW = { gpus: [{ name: 'AMD Radeon', vendor: 'amd', pnp: 'PCI\\VEN_1002', virtual: false, vramMB: 2048 }], npus: [{ name: 'AMD NPU', vendor: 'amd', pnp: 'PCI\\VEN_1022', status: 'OK' }], available: true }

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'npu-hw-cache-')) }
function counter() {
  const box = { calls: 0 }
  box.detect = async () => { box.calls += 1; return HW }
  return box
}
const make = (root, detect, opts = {}) => new BackendService({ root, inject: { detectHardware: detect }, log: () => {}, ...opts })
const diskFile = (root) => path.join(root, '.cache', 'hardware.json')

test('内存 TTL：连续两次 hardware() 只探测一次', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  const a = await svc.hardware()
  const b = await svc.hardware()
  assert.equal(c.calls, 1)
  assert.deepEqual(b, a)
  assert.ok(svc._hardwareFresh())
})

test('落盘缓存：新实例（相当于 DSH 重启）不再 spawn 探测', async () => {
  const root = tmpRoot()
  const first = counter()
  await make(root, first.detect).hardware()
  assert.equal(first.calls, 1)
  assert.ok(fs.existsSync(diskFile(root)), '应写出 .cache/hardware.json')

  const second = counter()
  const svc2 = make(root, second.detect)
  const hw = await svc2.hardware()
  assert.equal(second.calls, 0, '落盘命中时不得再 spawn')
  assert.equal(hw.gpus.length, 1)
  assert.equal(hw.npus.length, 1)
})

test('invalidateHardware 后下一次必须重新探测（面板「重新探测」/配置变更）', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  await svc.hardware()
  svc.invalidateHardware()
  await svc.hardware()
  assert.equal(c.calls, 2)
})

test('force 绕过所有缓存', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  await svc.hardware()
  await svc.hardware({ force: true })
  assert.equal(c.calls, 2)
})

test('落盘过期：先返回旧值（不阻塞），再后台刷新', async () => {
  const root = tmpRoot()
  fs.mkdirSync(path.join(root, '.cache'), { recursive: true })
  const old = Date.now() - 60 * 60 * 1000 // 1 小时前（超内存 TTL，未超落盘 TTL）
  fs.writeFileSync(diskFile(root), JSON.stringify({ format: 1, at: old, hw: HW }))
  const c = counter()
  const svc = make(root, c.detect)
  const t = Date.now()
  const hw = await svc.hardware()
  assert.ok(Date.now() - t < 500, '命中落盘不得等待探测')
  // 后台刷新可能在本次微任务里已经启动（calls 可能已是 1），关键是不能同步阻塞：见上面的耗时断言
  assert.ok(c.calls <= 1, '同步路径最多只允许启动一次后台探测')
  assert.equal(hw.gpus.length, 1)
  // 后台重探（stale-while-revalidate）
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(c.calls, 1, '返回旧值后应在后台重新探测一次')
  assert.ok(Date.now() - svc._hwAt < 60 * 1000, '刷新后内存时间戳应是新的')
})

test('落盘超过 24 小时：直接重新探测（不用极旧数据）', async () => {
  const root = tmpRoot()
  fs.mkdirSync(path.join(root, '.cache'), { recursive: true })
  fs.writeFileSync(diskFile(root), JSON.stringify({ format: 1, at: Date.now() - 25 * 60 * 60 * 1000, hw: HW }))
  const c = counter()
  await make(root, c.detect).hardware()
  assert.equal(c.calls, 1)
})

test('损坏的落盘缓存被忽略且不影响功能', async () => {
  const root = tmpRoot()
  fs.mkdirSync(path.join(root, '.cache'), { recursive: true })
  fs.writeFileSync(diskFile(root), '{ not json')
  const c = counter()
  const hw = await make(root, c.detect).hardware()
  assert.equal(c.calls, 1)
  assert.equal(hw.gpus.length, 1)
})
/* ============================================================================
 * 1.9.56：并发调用共享同一次硬件探测（单飞）
 *
 * 为什么必须锁住：state 改成并行取 probe.health() 与 svc.inspect() 之后，
 * 两条路都会调 svc.hardware()。冷启动时缓存还没填，它们会**同时**判定
 * "没有缓存"并各起一次 detectHardware()——本机实测一次 3.5 秒，
 * 等于把刚省下的那次又赔回去，还可能让两次探测互相覆盖附加字段。
 * ========================================================================== */

test('1.9.56 并发 hardware() 只探测一次（单飞）', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  // 关键：三个调用必须**并发**发出，否则测不出单飞
  const [a, b, d] = await Promise.all([svc.hardware(), svc.hardware(), svc.hardware()])
  assert.equal(c.calls, 1, '并发 3 次只应探测 1 次，实测 ' + c.calls)
  assert.deepEqual(a, b)
  assert.deepEqual(b, d)
})

test('1.9.56 单飞结束后再调用仍命中内存缓存', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  await Promise.all([svc.hardware(), svc.hardware()])
  await svc.hardware()
  assert.equal(c.calls, 1, '后续调用应命中缓存，不应再探测')
})

test('1.9.56 force 仍然强制重新探测（不受单飞缓存影响）', async () => {
  const root = tmpRoot()
  const c = counter()
  const svc = make(root, c.detect)
  await svc.hardware()
  assert.equal(c.calls, 1)
  await svc.hardware({ force: true })
  assert.equal(c.calls, 2, 'force 必须绕过缓存与单飞')
})

/* ============================================================================
 * 1.9.79：内存缓存过期后的 stale-while-revalidate
 *
 * 文件头注释一直写着「过期后先返回旧值再后台重探」，但代码只在「内存里还没有值」
 * 时这么做。内存值超过 hwTtlMs 后，hardware() 会落到冷路径**同步**重探
 * （本机 3.5 秒），而 inspect() 是面板 3 秒轮询的入口 → 面板每 10 分钟卡一次。
 * ========================================================================== */

test('1.9.79 内存缓存过期：先返回旧值、后台刷新，不阻塞调用方', async () => {
  const root = tmpRoot()
  let calls = 0
  let resolveDetect = null
  const detect = () => {
    calls += 1
    return new Promise((resolve) => { resolveDetect = () => resolve(HW) })
  }
  const svc = make(root, detect, { hwTtlMs: 0 })
  const first = svc.hardware()
  await new Promise((r) => setTimeout(r, 20))
  resolveDetect()
  const hw1 = await first
  assert.equal(calls, 1, '首次冷启动同步探测一次')

  // hwTtlMs=0：内存值已经过期。第二次必须立刻返回旧值，不能等第二次探测
  const t = Date.now()
  const hw2 = await svc.hardware()
  const ms = Date.now() - t
  assert.ok(ms < 100, '内存过期后必须立即返回旧值，实测 ' + ms + 'ms')
  assert.deepEqual(hw2, hw1)

  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls, 2, '返回旧值后应后台重新探测一次')
})
