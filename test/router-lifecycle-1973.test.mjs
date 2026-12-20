/**
 * 1.9.73 修 P0-3 / P0-4 / P1-3：router 生命周期竞态与回收。
 *
 * 三条都是**真机时序**问题，必须用真实 NpuSupervisor 实例 + 桩 router state 验证，
 * 不能写源码字符串断言（审核里正是那类空壳测试放过了它们）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { NpuSupervisor } from '../lib/supervisor.mjs'

const mkSup = (slots) => new NpuSupervisor({
  slots,
  log: () => {},
  exeForSlot: () => 'x.exe',
  bindHost: '127.0.0.1',
  frontPort: 0,
  readyTimeoutSec: 2,
  presetForRouter: () => ({ presetFile: 'D:\\fake.ini', signature: 's', sections: [] }),
  routerArgsFor: () => ['--models-preset', 'D:\\fake.ini', '--port', '1'],
})

/* ---------------------------------------------------------------- P0-3 */

test('P0-3：router 启动期间被 killAll 打断后，槽位不能带死端口标 ready', async () => {
  /**
   * 事故：`ensure()` 的 router 分支在 `await _ensureRouter()` 之后**没有**
   * 重新断言代次，于是「启动推理 → 加载中 → 停止推理」之后，
   * 槽位带着已经死掉的 router 端口被标成 ready，
   * 而 `ensure()` 开头 `if (s.ready) return` 会永久短路 → 每次调用 502。
   */
  let release
  const gate = new Promise((r) => { release = r })
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a' }])

  // 桩：_ensureRouter 挂起，模拟「还在等 router 就绪」
  sup._ensureRouter = async () => {
    await gate
    return { port: 12345, sections: [{ slotId: 'a', section: 'a' }] }
  }

  const p = sup.ensure('a').catch((e) => e)
  await new Promise((r) => setTimeout(r, 50))
  // 此刻用户点了「停止推理」
  sup.killAll()
  release()
  const result = await p

  const s = sup.slots.get('a')
  assert.ok(result instanceof Error, '被打断的启动必须失败/被取消，而不是「成功」返回')
  assert.equal(s.ready, false, '槽位绝不能带死端口标 ready（否则永久 502 且不再自愈）')
  assert.equal(s.port, 0)
  sup.dispose()
})

/* ---------------------------------------------------------------- P0-4 */

test('P0-4：旧启动流程的 catch 不能杀掉同 key 的**新** router', () => {
  /**
   * 事故：第一次 ensure 超时/失败，第二次已经起了新 router，
   * 第一次的 catch 这时才执行 `_killRouter(key)` —— 按 key 盲杀，把新进程带走。
   */
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a' }])
  const oldState = { key: 'llamacpp-cuda', ready: true, proc: null, generation: 1 }
  const newState = { key: 'llamacpp-cuda', ready: true, proc: null, generation: 2 }
  sup._routers.set('llamacpp-cuda', newState)

  sup._killRouter('llamacpp-cuda', { expect: oldState })
  assert.equal(sup._routers.size, 1, '旧流程不许误杀被取代后的新实例')
  assert.equal(sup._routers.get('llamacpp-cuda'), newState, '新实例必须还在')

  sup._killRouter('llamacpp-cuda', { expect: newState })
  assert.equal(sup._routers.size, 0, '持有当前实例时可以正常关停')
  sup.dispose()
})

/* ---------------------------------------------------------------- P1-3 */

test('P1-3：面板「回收槽位」对 router 槽位必须真的关掉共享进程，并如实报告影响范围', () => {
  /**
   * 事故：router 槽位 `s.proc` 恒 null，`_kill()` 直接 return ——
   * 文案写着「立刻腾出显存」，实际进程和显存一动不动，接着加载大模型就 OOM。
   */
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a' },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\m\\b.gguf', alias: 'b' },
  ])
  const sa = sup.slots.get('a')
  sa.routerKey = 'llamacpp-cuda'; sa.routerModel = 'a'; sa.ready = true; sa.port = 12345
  const sb = sup.slots.get('b')
  sb.routerKey = 'llamacpp-cuda'; sb.routerModel = 'b'; sb.ready = true; sb.port = 12345
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: true, proc: null })

  const r = sup._kill(sa)
  assert.equal(r.killed, true, '必须真的回收，不能像旧实现那样静默无效')
  assert.equal(r.reason, 'router', '要说明这是整组回收（router 没有单模型卸载接口）')
  assert.deepEqual(r.shared, ['b'], '要如实告诉调用方连带影响了哪些槽位')
  assert.equal(sup._routers.size, 0, '共享 router 进程必须被真正关掉')
  assert.equal(sb.ready, false, '同组其它槽位的 ready 也必须清掉（否则它们会 502）')
  sup.dispose()
})

test('P1-3 隔离性：非 router 槽位的 _kill 不能连带杀 router', () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a' }])
  const s = sup.slots.get('a')
  s.routerKey = null
  s.ready = true
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: true, proc: null })
  sup._kill(s)
  assert.equal(sup._routers.size, 1, '不带 routerKey 的槽位绝不能连带杀 router')
  sup.dispose()
})
