import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

test('P0: _isRouterSlotConfirmedUnloaded supports selfBusy so HTTP inference triggers beforeModelLoad', () => {
  const sup = new NpuSupervisor({ cfg: () => ({ lazyLoad: { enabled: true } }) })
  const fakeRouter = { modelStates: new Map([['vision', 'unloaded']]) }
  sup._routers.set('rk1', fakeRouter)
  const slot = { id: 'vision', routerKey: 'rk1', routerModel: 'vision', busy: 1, _warmInFlight: false, ready: true }

  // Without selfBusy: busy=1 treated as already serving -> false (old bug)
  assert.equal(sup._isRouterSlotConfirmedUnloaded(slot), false)
  // With selfBusy=1 (from _forward): recognized as unloaded -> true (fixed)
  assert.equal(sup._isRouterSlotConfirmedUnloaded(slot, 1), true)
  // With another concurrent request (busy=2 > selfBusy=1): false
  slot.busy = 2
  assert.equal(sup._isRouterSlotConfirmedUnloaded(slot, 1), false)

  const supSrc = fs.readFileSync(path.join(ROOT, 'lib', 'supervisor.mjs'), 'utf8')
  assert.match(supSrc, /this\.ensure\(slot\.id,\s*\{\s*selfBusy:\s*1\s*\}\)/)
})

test('P1: index.js filters self out of otherActive, guards startAutoTune race, awaits strataSvc.stopAll, and kills before saveConfig', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.match(src, /const otherActive = active\.filter\(\(e\) => e && e\.id !== target\.id\)/)
  assert.match(src, /isFresh && otherActive\.length > 0/)
  assert.match(src, /await strataSvc\.stopAll\(\)/)
  assert.match(src, /if \(autoTuneJob !== job\) return/)
  // setSlotArgs kills old slot BEFORE saveConfig
  const setArgsIdx = src.indexOf('setSlotArgs:') >= 0 ? src.indexOf('setSlotArgs:') : src.indexOf('slot/args')
  const fnSlice = src.slice(Math.max(0, setArgsIdx), setArgsIdx + 4000)
  const killIdx = fnSlice.indexOf('killResult = sup._kill(s)')
  const saveIdx = fnSlice.indexOf('saveConfig(c, { replace: true })')
  if (killIdx >= 0 && saveIdx >= 0) {
    assert.ok(killIdx < saveIdx, 'setSlotArgs must call sup._kill(s) before saveConfig')
  }
})

test('P1: strata-service recomputes configPath after cold launch; auto-tune-strata uses strataPresetFor and syncs contextWindow', () => {
  const svcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'strata-service.mjs'), 'utf8')
  assert.match(svcSrc, /const launchedConfigPath = strataServeConfigPath\(l,\s*preset/)
  assert.match(svcSrc, /readStrataServeConfig\(launchedConfigPath\)/)

  const stTuneSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune-strata.mjs'), 'utf8')
  assert.match(stTuneSrc, /strataPresetFor\(opts\.slotId\)/)
  assert.match(stTuneSrc, /strataServeConfigPath\(/)
  assert.match(stTuneSrc, /targetSlot\.contextWindow = Number\(opts\.effectiveCtx\)/)
  assert.match(stTuneSrc, /slotargs\.json/)

  const llTuneSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune.mjs'), 'utf8')
  assert.match(llTuneSrc, /freshSlot\.contextWindow = Number\(ctx\)/)
})

test('P2: router-agent buildPresetIni preserves repeatable override-tensor and array preset values', () => {
  const { text: ini } = buildPresetIni([{
    id: 'moe',
    backend: 'llamacpp-cuda',
    model: 'm.gguf',
    contextWindow: 4096,
    preset: { 'override-tensor': ['blk.0.ffn=CPU', 'blk.1.ffn=CPU'] },
    extraArgs: ['--override-tensor', 'blk.2.ffn=CPU'],
  }])
  const lines = ini.split(/\r?\n/).filter((l) => l.startsWith('override-tensor ='))
  assert.deepEqual(lines, [
    'override-tensor = blk.0.ffn=CPU',
    'override-tensor = blk.1.ffn=CPU',
    'override-tensor = blk.2.ffn=CPU',
  ])
})

test('P2: resource-lease zero-GPU acquire rejects AbortError without leaking lease if aborted during sampleGpuLoad', async () => {
  const ac = new AbortController()
  let resolveSample
  const mgr = createResourceLeaseManager({
    getLoad: () => ({ gpus: [] }),
    getFreeRamMB: () => 8192,
    sampleGpuLoad: () => new Promise((r) => { resolveSample = r }),
    checkLaunchGuard: () => ({ allowed: true }),
  })
  mgr.registerEngine('flm-test', { device: 'npu', gpuId: 'npu', vramMB: 0 })
  const p = mgr.acquire('flm-test', { signal: ac.signal })
  await Promise.resolve()
  ac.abort()
  resolveSample({ gpus: [], gpuTelemetryAt: Date.now() })
  await assert.rejects(p, (e) => e && (e.name === 'AbortError' || /abort|取消/i.test(e.message)))
  assert.equal(mgr.snapshot().stats.grants, 0)
  assert.equal((mgr.snapshot().leases || []).length, 0)
})
