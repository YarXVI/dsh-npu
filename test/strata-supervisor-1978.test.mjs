/**
 * 1.9.78：supervisor 的「外部托管服务」路径。
 *
 * 背景：Strata 的 strata launch 是**后台常驻**服务（它调 runtime.start），
 * 命令本身退出 = 启动完成，而不是「进程死了」。所以它不能走 supervisor 原来的
 * spawn + 等 exit 那套；这里为它单独开了 externalService 分支。
 *
 * 这组测试守四件事（每一条都对应一个会让面板撒谎的 bug）：
 *   1. ensure 走 external.start，端口写回槽位，状态显示「运行中」；
 *   2. 启动失败必须抛错并把槽位清干净，不能留个「就绪」的空壳；
 *   3. 停止必须**真的去停**（调 external.stop），不能像接管进程那样只解除关联；
 *   4. 空闲回收对它有作用（否则「按需加载」对 Strata 名存实亡）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const slotDef = (extra = {}) => ({ id: 'chat-strata', backend: 'strata', model: 'D:\\m\\qwen4.gguf', ...extra })

function fakeExternal(overrides = {}) {
  const calls = { start: [], stop: [] }
  return {
    calls,
    handles: (s) => s && s.backend === 'strata',
    start: async (s) => { calls.start.push(s.id); return overrides.start ? overrides.start(s) : { ok: true, port: 18123 } },
    stop: async (s) => { calls.stop.push(s.id); return { ok: true } },
  }
}

const make = (external, extra = {}) => new NpuSupervisor({
  exePath: 'mock-only',
  slots: [slotDef()],
  externalService: external,
  readyTimeoutSec: 2,
  ...extra,
})

const tick = () => new Promise((r) => setTimeout(r, 20))

test('1.9.78 ensure：外部托管服务启动后，槽位 ready、端口写回、via=external', async () => {
  const ext = fakeExternal()
  const sup = make(ext)
  const s = await sup.ensure('chat-strata')
  assert.equal(s.ready, true)
  assert.equal(s.port, 18123)
  assert.equal(s.external, true)
  assert.equal(s.externalOwned, true, '必须标记「本插件起的」，停止时才有权去停')
  assert.deepEqual(ext.calls.start, ['chat-strata'])

  const row = sup.status().slots.find((x) => x.id === 'chat-strata')
  assert.equal(row.running, true)
  assert.equal(row.ready, true)
  assert.equal(row.port, 18123)
  assert.equal(row.via, 'external')
  assert.equal(row.externalOwned, true)
  assert.equal(row.pid, null, '外部服务没有可报的 pid')
  sup.dispose()
})

test('1.9.78 ensure：外部服务启动失败 → 抛错、槽位清干净，不留「就绪」空壳', async () => {
  const ext = fakeExternal({ start: () => ({ ok: false, port: 0, reason: 'Strata 引擎不支持这个模型' }) })
  const sup = make(ext)
  await assert.rejects(sup.ensure('chat-strata'), /不支持这个模型/)
  const s = sup.slots.get('chat-strata')
  assert.equal(s.ready, false)
  assert.equal(s.port, 0)
  assert.equal(s.externalOwned, false)
  sup.dispose()
})

test('1.9.78 停止：外部托管服务必须真的去停（调 external.stop），不能只解除关联', async () => {
  const ext = fakeExternal()
  const sup = make(ext)
  await sup.ensure('chat-strata')
  await sup.withExclusive(async () => { sup._kill(sup.slots.get('chat-strata')) })
  await tick()
  assert.deepEqual(ext.calls.stop, ['chat-strata'])
  const s = sup.slots.get('chat-strata')
  assert.equal(s.ready, false)
  assert.equal(s.externalOwned, false, '清标记，避免重复停止')
  sup.dispose()
})

test('1.9.78 空闲回收：external 槽位也按 idleSec 回收（常驻则跳过）', async () => {
  const ext = fakeExternal()
  const sup = make(ext)
  const s = await sup.ensure('chat-strata')
  s.idleSec = 1
  s.lastUsed = Date.now() - 5000
  sup._sweepIdle()
  await tick()
  assert.equal(ext.calls.stop.length, 1, '空闲后应调 external.stop')
  assert.equal(sup.slots.get('chat-strata').ready, false)

  // keepLoaded：用户点了「常驻 ON」→ 空闲不回收
  const ext2 = fakeExternal()
  const sup2 = make(ext2)
  const s2 = await sup2.ensure('chat-strata')
  s2.idleSec = 1
  s2.keepLoaded = true
  s2.lastUsed = Date.now() - 5000
  sup2._sweepIdle()
  await tick()
  assert.equal(ext2.calls.stop.length, 0, '常驻槽位不参与空闲回收')
  sup.dispose(); sup2.dispose()
})
