import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

test('首次 ensure(warm:true) 必须在 starting 清空后触发 _warmRouterModel（开机自启全量加载所依赖的时序）', async () => {
  const sup = Object.create(NpuSupervisor.prototype)
  sup.disposed = false
  sup.opts = { frontPort: 47300, bindHost: '127.0.0.1', log: () => {} }
  sup.slots = new Map()
  sup._assertAvailable = () => {}
  sup._assertGeneration = () => {}
  sup._routerKeyFor = () => 'llamacpp-cuda'
  sup._ensureRouter = async () => ({ port: 1542, sections: [{ slotId: 's', section: 's' }] })
  const calls = []
  sup._warmRouterModel = (slot) => { calls.push({ id: slot.id, starting: slot.starting }); return true }
  const slot = { id: 's', backend: 'llamacpp-cuda', enabled: true, generation: 0, starting: null, ready: false, alias: 's' }
  sup.slots.set('s', slot)
  await sup.ensure('s', { internal: true, warm: true })
  assert.equal(calls.length, 1, 'warm 应触发一次')
  assert.equal(calls[0].starting, null, '触发 warm 时 slot.starting 必须已由 finally 清空，否则 _warmRouterModel 会静默放弃')
  assert.equal(slot.starting, null)
})

test('静态接线：slot/warm 与 bootHost 加载循环都必须传 warm:true', () => {
  const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes('await sup.ensure(id, { warm: true })'))
  assert.ok(idx.includes('await sup.ensure(slot.id, { internal: true, warm: true })'))
})
