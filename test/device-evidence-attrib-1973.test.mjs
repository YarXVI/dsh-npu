/**
 * 1.9.73 修 P1-2：router 的落卡证据必须按槽位归属。
 *
 * 事故现场：`_captureRouterOutput` 把证据行累积在**共享的 router state** 上，
 * `_deviceOf` 对每个槽位都解析同一份汇总文本 → 同一 router 下所有槽位的
 * `device` 逐字相同（线上实测 1 个 distinct / 4 个槽位）。
 * 后果：一个 `offloaded 0/N`、实际跑在 CPU 上的模型，会被同组另一个模型的
 * `33/33` 洗成 `onGpu=true` —— 自检永远不会红（AD-1 只修了一半）。
 *
 * 这里用**真实 NpuSupervisor 实例**验证（不写源码字符串断言）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { NpuSupervisor } from '../lib/supervisor.mjs'
import { parseDeviceEvidence } from '../lib/devices.mjs'

const mkSup = (slots) => new NpuSupervisor({
  slots,
  log: () => {},
  parseEvidence: parseDeviceEvidence,
  bindHost: '127.0.0.1',
  frontPort: 0,
  readyTimeoutSec: 2,
  presetForRouter: () => ({ presetFile: 'D:\\fake.ini', signature: 's', sections: [] }),
  routerArgsFor: () => ['--models-preset', 'D:\\fake.ini', '--port', '1'],
})

const MIXED = [
  '[11146] using device CUDA0 (Tesla T10)',
  '[11146] load_tensors: offloaded 33/33 layers to GPU',
  '[10715] using device CUDA0 (Tesla T10)',
  '[10715] load_tensors: offloaded 0/25 layers to GPU',
].join('\n')

test('P1-2：同组多个子进程的证据归不了因时，必须标 ambiguous 且不给 onGpu 结论', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a', ready: true },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\m\\b.gguf', alias: 'b', ready: true },
  ])
  const sa = sup.slots.get('a')
  sa.routerKey = 'llamacpp-cuda'; sa.routerModel = 'a'
  sa.ready = true // 1.9.102：证据只对「已加载」的槽位成立（见 _deviceOf）
  const sb = sup.slots.get('b')
  sb.routerKey = 'llamacpp-cuda'; sb.routerModel = 'b'
  sb.ready = true
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', ready: true, proc: null,
    evidenceLines: MIXED.split('\n'), evidenceVer: 1, tail: MIXED, tailVer: 1,
  })

  const da = sup._deviceOf(sa)
  const db = sup._deviceOf(sb)
  assert.equal(da.ambiguous, true, '多子进程且读不到归属时必须标 ambiguous')
  assert.equal(da.onGpu, null, '不能给出 onGpu 的肯定结论（含假阳性 true）')
  assert.equal(da.offloaded, null, '不能报出别人的层数')
  assert.equal(db.ambiguous, true)
  assert.ok(da.reason && /归属/.test(da.reason), '要能说清为什么归不了因')
  sup.dispose()
})

test('P1-2：同组只有一个子进程时，证据归属明确，照常解析（不能把功能修没了）', () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a', ready: true }])
  const s = sup.slots.get('a')
  s.routerKey = 'llamacpp-cuda'; s.routerModel = 'a'
  s.ready = true
  const single = '[11146] using device CUDA0 (Tesla T10)\n[11146] load_tensors: offloaded 33/33 layers to GPU'
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', ready: true, proc: null,
    evidenceLines: single.split('\n'), evidenceVer: 1, tail: single, tailVer: 1,
  })
  const d = sup._deviceOf(s)
  assert.equal(d.ambiguous, undefined, '单子进程不该被标 ambiguous')
  assert.equal(d.onGpu, true)
  assert.equal(d.offloaded, 33)
  sup.dispose()
})

test('P1-2：能在日志里读到「段名↔pid」时，按归属精确过滤', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'a', ready: true },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\m\\b.gguf', alias: 'b', ready: true },
  ])
  const sa = sup.slots.get('a')
  sa.routerKey = 'llamacpp-cuda'; sa.routerModel = 'a'
  sa.ready = true // 1.9.102：证据只对「已加载」的槽位成立（见 _deviceOf）
  const sb = sup.slots.get('b')
  sb.routerKey = 'llamacpp-cuda'; sb.routerModel = 'b'
  sb.ready = true
  // router 日志里带了「段名 + pid」，可以建立映射
  const text = [
    'spawning server instance with name=a pid=11146',
    'spawning server instance with name=b pid=10715',
    ...MIXED.split('\n'),
  ].join('\n')
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', ready: true, proc: null,
    evidenceLines: text.split('\n'), evidenceVer: 1, tail: text, tailVer: 1,
  })
  const da = sup._deviceOf(sa)
  const db = sup._deviceOf(sb)
  assert.equal(da.onGpu, true, 'a 自己 33/33，应报 onGpu=true')
  assert.equal(db.onGpu, false, 'b 自己 0/25，必须报 onGpu=false（这是修复的核心）')
  assert.equal(da.offloaded, 33)
  assert.equal(db.offloaded, 0)
  sup.dispose()
})
