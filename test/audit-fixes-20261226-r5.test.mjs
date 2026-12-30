import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { fetchSafeUrl } from '../lib/safe-fetch.mjs'
import { parseDeviceEvidence, alignStrataDeviceBinding, mapInventory } from '../lib/devices.mjs'
import { serveConfigMatches } from '../lib/strata.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

test('r5: fetchSafeUrl respects followRedirects: false and returns 302 Location directly', async () => {
  const calls = []
  const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const fakeFetch = async (url) => {
    calls.push(url)
    return new Response(null, { status: 302, headers: { location: 'https://objects.example.org/asset.zip' } })
  }
  const res = await fetchSafeUrl('https://api.example.org/asset/1', {}, {
    fetch: fakeFetch,
    lookup: fakeLookup,
    followRedirects: false,
  })
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), 'https://objects.example.org/asset.zip')
  assert.equal(calls.length, 1)
})

test('r5: devices.mjs handles (TM) in parseUsingName & empty WMI vendor in alignStrataDeviceBinding / matchGpuBySoleCard', () => {
  const ev = parseDeviceEvidence('using device Vulkan0 (AMD Radeon(TM) RX 9070 XT)')
  assert.ok(ev, 'expected parsed device evidence')
  assert.equal(ev.deviceName, 'AMD Radeon(TM) RX 9070 XT')

  const gpusEmptyVendor = [
    { name: 'AMD Radeon RX 9070 XT', vendor: '', virtual: false },
    { name: 'NVIDIA Tesla T10', vendor: '', virtual: false },
  ]
  const aligned = alignStrataDeviceBinding({ strata: '1' }, 'strata-cuda', gpusEmptyVendor)
  assert.equal(aligned.changed, false)
  assert.equal(aligned.binding.strata, '1')

  const alignedSwitch = alignStrataDeviceBinding({ strata: '1' }, 'strata-hip', gpusEmptyVendor)
  assert.equal(alignedSwitch.changed, true)
  assert.equal(alignedSwitch.binding.strata, '0')

  const inv = mapInventory({
    gpus: [{ name: 'NVIDIA Tesla T10', vendor: '', virtual: false }],
    inventory: [{ id: 'llamacpp-cuda', devices: ['CUDA0 NVIDIA Tesla T10'] }],
  })
  assert.equal(inv.gpus[0].devices.length, 1)
  assert.equal(inv.gpus[0].devices[0].id, 'CUDA0')
})

test('r5: strata.serveConfigMatches rejects backend mismatch and rejects pinned gpu when auto requested', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r5-strata-'))
  try {
    const modelDir = path.join(tmpDir, 'qwen4')
    fs.mkdirSync(modelDir, { recursive: true })
    const cfg = {
      model_path: modelDir,
      max_ctx: 8192,
      gpu: 0,
      backend: 'nvidia',
      args: ['--model', modelDir, '--max-ctx', '8192'],
    }
    assert.equal(serveConfigMatches(cfg, { modelPath: modelDir, context: 8192, gpu: '0', backend: 'nvidia' }), true)
    assert.equal(serveConfigMatches(cfg, { modelPath: modelDir, context: 8192, gpu: '0', backend: 'amd' }), false)
    assert.equal(serveConfigMatches(cfg, { modelPath: modelDir, context: 8192, gpu: '' }), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('r5: backend-service cancelDownload validates paused-download.json path boundary', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r5-bs-'))
  const outsideFile = path.join(os.tmpdir(), `dsh-npu-r5-outside-${process.pid}.part`)
  fs.writeFileSync(outsideFile, 'do-not-delete')
  try {
    const cacheDir = path.join(dataDir, '.cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'paused-download.json'), JSON.stringify({
      state: 'paused',
      tmp: outsideFile,
      file: 'evil.gguf',
      got: 10,
      total: 100,
    }))
    const svc = new BackendService({ root: dataDir })
    assert.equal(svc._dlLastTmp, '')
    svc.cancelDownload({ pause: false })
    assert.equal(fs.existsSync(outsideFile), true, 'outside file must never be deleted')
  } finally {
    try { fs.rmSync(outsideFile, { force: true }) } catch { /* ignore */ }
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('r5: supervisor _clearRouterSlots resets deviceCache and start() deduplicates concurrent calls', async () => {
  const sup = new NpuSupervisor({ slots: [], frontPort: 0, log: () => {} })
  try {
    const s = {
      id: 'chat',
      routerKey: 'llamacpp-vulkan',
      ready: true,
      port: 1234,
      deviceCache: { onGpu: true },
      deviceCacheVer: 1,
    }
    sup.slots.set('chat', s)
    sup._clearRouterSlots('llamacpp-vulkan')
    assert.equal(s.deviceCache, null)
    assert.equal(s.deviceCacheVer, -1)

    const [u1, u2] = await Promise.all([sup.start(), sup.start()])
    assert.equal(u1, u2)
    assert.ok(u1.startsWith('http://127.0.0.1:'))
  } finally {
    await sup.dispose()
  }
})

test('r5: structural invariants across config, framework-update, backend-service, strata-service, and supervisor', () => {
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'lib/config.mjs'), 'utf8')
  assert.ok(cfgSrc.includes('await search(path.join(drive, e.name), 2)'), 'deepFindFlmExe must await search()')

  const updSrc = fs.readFileSync(path.join(ROOT, 'lib/framework-update.mjs'), 'utf8')
  assert.ok(updSrc.includes('followRedirects: false'), 'resolveAssetViaApi must disable auto-redirect')
  assert.ok(updSrc.includes('await unzip(extraZip, exeRoot)'), 'installLlamaUpdateUnlocked must extract needs into exeRoot')
  assert.ok(updSrc.includes('probe.status === 206'), 'downloadTo must require 206 on range probe')

  const bsSrc = fs.readFileSync(path.join(ROOT, 'lib/backend-service.mjs'), 'utf8')
  assert.ok(bsSrc.includes('typeof code !== \'number\' || code >= 8 || err.killed || err.signal'), 'linkFlmHome must reject ENOENT/killed robocopy')
  assert.ok(bsSrc.includes('resumeOffset === 0 && !metaExists'), '_downloadModelImpl must not accept missing Content-Range when metaExists')

  const stSrc = fs.readFileSync(path.join(ROOT, 'lib/strata-service.mjs'), 'utf8')
  assert.ok(stSrc.includes("x.name === 'launch-' + preset"), 'alive() must match launch- prefixed preset')
  assert.ok(stSrc.includes('const prev = live.get(preset)'), 'startNow must stop existing foreground serve child')

  const supSrc = fs.readFileSync(path.join(ROOT, 'lib/supervisor.mjs'), 'utf8')
  assert.ok(supSrc.includes('this._killRouter(key, { expect: st })'), '_probeRouters must pass { expect: st }')
  assert.ok(supSrc.includes('this._routers.get(key) === state && state.proc === proc'), '_ensureRouter proc handlers must guard state.proc === proc')
})
