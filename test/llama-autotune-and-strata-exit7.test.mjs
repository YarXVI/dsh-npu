import test from 'node:test'
import assert from 'node:assert/strict'
import { strataUpdateFailureReason } from '../lib/strata-install.mjs'
import { detectStrataComponentVersions } from '../lib/strata.mjs'
import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'
import {
  KNOWN_PRESET_KEYS,
  normalizePreset,
  parseCliParams,
  presetToArgs,
} from '../lib/slot-params.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import {
  parseFitParamsOutput,
  parseFitEstimateOutput,
  candidateSignature,
  scoreLlamaRelative,
  buildCandidateArgs,
  applyWinnerToPreset,
} from '../scripts/auto-tune.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('strataUpdateFailureReason: Strata 0.1.98 exit code 7 running server captures NOT changed line', () => {
  const realOutput = [
    'Strata update (https://gh-proxy.com/https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json)',
    'Feed sequence 172, signed by 5d1bc23abbeffd0d',
    'Engine  0.1.94   NOT changed: a running Strata server started while the update was running, and nobody agreed to stop it, so nothing more was changed. Stop it, then run `strata update` again (the download is kept).',
    'Model engine  none-installed',
    'Control 0.1.98   up to date',
  ].join('\n')
  const reason = strataUpdateFailureReason({ code: 7, output: realOutput })
  assert.match(reason, /Strata 更新被它自己已加载的 Strata 模型拦住/)
  assert.match(reason, /退出码 7/)
  assert.match(reason, /已下载的更新包已保留/)
  assert.match(reason, /NOT changed: a running Strata server/)
  assert.doesNotMatch(reason, /原始输出：Control 0\.1\.98/)
  assert.match(reason, /llama\.cpp 正在跑不受影响/)
})

test('scoreLlamaRelative: speed profile respects 80/20 weighting for both 2B small and 35B MoE models', () => {
  // 2B small GPU model: baseline ~200 decode, 6610 prefill
  const smallBase = { decode: 199.92, prefill: 6610.31 }
  const sFasterDecode = scoreLlamaRelative('speed', 200.31, 6517.69, {}, smallBase)
  const sSlowerDecode = scoreLlamaRelative('speed', 199.92, 6610.31, {}, smallBase)
  // With old /50 vs /400 formula, sSlowerDecode wrongly beat sFasterDecode by 0.04!
  // With relative normalization, faster decode has a tiny edge or is properly weighted 80/20
  assert.equal(sSlowerDecode, 1.0)
  // Larger decode gain (+2%) vs prefill drop (-2%) must win under speed (80% decode / 20% prefill)
  assert.ok(scoreLlamaRelative('speed', 204.0, 6478.0, {}, smallBase) > sSlowerDecode)

  // Same relative gain produces identical score on 35B MoE
  const moeBase = { decode: 40, prefill: 400 }
  const rSmall = scoreLlamaRelative('speed', smallBase.decode * 1.1, smallBase.prefill * 0.9, {}, smallBase)
  const rMoe = scoreLlamaRelative('speed', moeBase.decode * 1.1, moeBase.prefill * 0.9, {}, moeBase)
  assert.equal(rSmall, rMoe)
  assert.equal(rSmall, 1.06) // 1.1*0.8 + 0.9*0.2 = 1.06
  assert.ok(sFasterDecode < sSlowerDecode || Math.abs(sFasterDecode - sSlowerDecode) < 0.005)
})

test('parseFitParamsOutput & parseFitEstimateOutput parse llama-fit-params outputs', () => {
  const p = parseFitParamsOutput('0.00.12 I log...\n-c 4096 -ngl -1 --n-cpu-moe 12\n')
  assert.equal(p.ctx, 4096)
  assert.equal(p.ngl, '-1')
  assert.equal(p.nCpuMoe, 12)
  assert.equal(p.cpuMoe, false)

  const est = parseFitEstimateOutput('CUDA0 1145 67 505 \nHost 272 0 20 \n')
  assert.equal(est.length, 2)
  assert.deepEqual(est[0], { device: 'CUDA0', modelMB: 1145, contextMB: 67, computeMB: 505, totalMB: 1717 })
  assert.deepEqual(est[1], { device: 'Host', modelMB: 272, contextMB: 0, computeMB: 20, totalMB: 292 })
})

test('candidateSignature deduplicates identical configs and differentiates moeCacheFit', () => {
  const a = candidateSignature({ nCpuMoe: null, batchSize: 2048, ubatchSize: 1024, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', threads: 12, threadsBatch: 16 })
  const b = candidateSignature({ nCpuMoe: null, batchSize: 2048, ubatchSize: 1024, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', threads: 12, threadsBatch: 16, specMode: 'none' })
  const c = candidateSignature({ moeCacheFit: true, nCpuMoe: 10, batchSize: 2048, ubatchSize: 1024, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', threads: 12, threadsBatch: 16 })
  const d = candidateSignature({ moeCacheFit: true, nCpuMoe: null, batchSize: 2048, ubatchSize: 1024, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', threads: 12, threadsBatch: 16 })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(c, d)
})

test('buildCandidateArgs respects mmproj, no-mmproj-offload, --fit off, partial ngl, parallel, and --moe-cache-fit', () => {
  const slot = {
    id: 'vlm',
    model: 'model.gguf',
    mmproj: 'mmproj.gguf',
    preset: { 'n-gpu-layers': '20', parallel: '2', 'no-mmproj-offload': 'true', 'load-mode': 'mmap' },
  }
  const args = buildCandidateArgs(slot, { batchSize: 2048, ubatchSize: 1024, moeCacheFit: true, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }, {
    effectiveCtx: 4096,
    useMmproj: true,
    useFit: false,
    nativeCaps: { fit: true, fitTarget: true, fitCtx: true, moeCacheFit: true },
    device: 'CUDA0',
  }, 12345)

  assert.ok(args.includes('--mmproj'))
  assert.ok(args.includes('mmproj.gguf'))
  assert.ok(args.includes('--no-mmproj-offload'))
  assert.ok(args.includes('--fit'))
  assert.equal(args[args.indexOf('--fit') + 1], 'off')
  assert.equal(args[args.indexOf('-ngl') + 1], '20')
  assert.equal(args[args.indexOf('--parallel') + 1], '2')
  assert.ok(args.includes('--moe-cache-fit'))
  assert.ok(!args.includes('--n-cpu-moe'))
  assert.ok(args.includes('--mmap'))
})

test('applyWinnerToPreset cleans orphan MTP and MoE keys and preserves threads when skipped', () => {
  const prev = {
    'ctx-size': '4096',
    threads: '10',
    'threads-batch': '14',
    'cache-type-k': 'f16',
    'cache-type-v': 'f16',
    'spec-type': 'draft-mtp',
    'spec-draft-n-max': '2',
    'n-cpu-moe': '8',
    'moe-cache-mib': '512',
  }
  const next = applyWinnerToPreset(prev, {
    parallel: 2,
    batchSize: 2048,
    ubatchSize: 2048,
    cacheTypeK: 'q8_0',
    cacheTypeV: 'q8_0',
    threads: 8,
    threadsBatch: 16,
    nCpuMoe: null,
    specMode: 'none',
    specDraftNMax: null,
  }, { ctx: 4096, kvTuned: false, threadsTuned: false, isMoe: false, useMtp: false })

  assert.equal(next.parallel, '2')
  assert.equal(next.threads, '10')
  assert.equal(next['threads-batch'], '14')
  assert.equal(next['cache-type-k'], 'f16')
  assert.equal(next['cache-type-v'], 'f16')
  assert.equal(next['spec-draft-n-max'], undefined)
  assert.equal(next['spec-type'], undefined)
  assert.equal(next['n-cpu-moe'], undefined)
  assert.equal(next['moe-cache-mib'], undefined)
})

test('slot-params, router-agent, and supervisor support moe-cache-fit and moe-cache-host-mib', () => {
  assert.ok(KNOWN_PRESET_KEYS.includes('moe-cache-fit'))
  assert.ok(KNOWN_PRESET_KEYS.includes('moe-cache-host-mib'))

  const { preset, rejected } = normalizePreset({ 'moe-cache-fit': 'true', 'moe-cache-host-mib': '2048' })
  assert.deepEqual(rejected, [])
  assert.equal(preset['moe-cache-fit'], 'true')
  assert.equal(preset['moe-cache-host-mib'], '2048')

  const parsed = parseCliParams(['--moe-cache-fit', '--moe-cache-host-mib', '4096'])
  assert.equal(parsed['moe-cache-fit'], 'true')
  assert.equal(parsed['moe-cache-host-mib'], '4096')

  const argsTrue = presetToArgs({ 'moe-cache-fit': 'true', 'moe-cache-host-mib': '2048' })
  assert.deepEqual(argsTrue, ['--moe-cache-fit', '--moe-cache-host-mib', '2048'])
  const argsFalse = presetToArgs({ 'moe-cache-fit': 'false' })
  assert.deepEqual(argsFalse, [])

  const { text: ini } = buildPresetIni([
    { id: 'moe', backend: 'llamacpp-cuda', model: 'm.gguf', contextWindow: 4096, preset: { 'moe-cache-fit': 'true', 'moe-cache-host-mib': '2048' } },
    { id: 'moeOff', backend: 'llamacpp-cuda', model: 'm2.gguf', contextWindow: 4096, preset: { 'moe-cache-fit': 'false' } },
  ])
  assert.match(ini, /moe-cache-fit = true/)
  assert.match(ini, /moe-cache-host-mib = 2048/)
  assert.doesNotMatch(ini, /moe-cache-fit = false/)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-moefit-'))
  try {
    const modelFile = path.join(tmp, 'm.gguf')
    fs.writeFileSync(modelFile, 'fake')
    const sup = new NpuSupervisor({ cfg: () => ({ lazyLoad: { moeAuto: true } }) })
    const applied = sup._applyMoeAuto({ backend: 'llamacpp-cuda', model: modelFile, preset: { 'moe-cache-fit': 'true' } }, ['-m', modelFile])
    assert.equal(applied, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('detectStrataComponentVersions detects control ahead of engine mismatch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-comp-'))
  try {
    fs.mkdirSync(path.join(tmp, 'control', '0.1.98'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'control', 'active.json'), JSON.stringify({ version: '0.1.98', folder: '0.1.98' }))
    fs.mkdirSync(path.join(tmp, 'engine', '0.1.94-windows-x86_64-hip'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'engine', '0.1.94-windows-x86_64-hip', 'engine-component.json'), JSON.stringify({ version: '0.1.94' }))

    const v1 = detectStrataComponentVersions(tmp)
    assert.equal(v1.controlBuild, '0.1.98')
    assert.equal(v1.engineVersion, '0.1.94')
    assert.deepEqual(v1.engineVersions, ['0.1.94'])

    fs.mkdirSync(path.join(tmp, 'engine', '0.1.98-windows-x86_64-hip'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'engine', '0.1.98-windows-x86_64-hip', 'engine-component.json'), JSON.stringify({ version: '0.1.98' }))
    const v2 = detectStrataComponentVersions(tmp)
    assert.equal(v2.engineVersion, '0.1.98')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('UI Strata update row shows 重试更新 on error and 更新引擎到 X when engineOutdated', async () => {
  const openRuntimes = async (app) => {
    await flush(6); app.render()
    const navModels = app.nodes((n) => n.type === 'button' && text(n).includes('模型'))[0]
    if (navModels && navModels.props.onClick) { navModels.props.onClick(); await flush(4); app.render() }
    const tab = byTestId(app, 'dnp-models-pane-runtimes')
    if (tab && tab.props.onClick) { tab.props.onClick(); await flush(4); app.render() }
  }

  // Case 1: error with available=false must show 重试更新 instead of 已是最新
  const fErr = fixture()
  fErr.backends = { ...fErr.backends, strata: { available: true, version: '0.2.46' } }
  fErr.updates = {
    ...(fErr.updates || {}),
    strata: { installed: true, current: '0.2.46', latest: '0.2.46', available: false, checked: true, checkedAt: Date.now(), error: '' },
  }
  fErr.strataUpdate = { state: 'error', error: 'Strata 更新失败（退出码 7）', reason: 'Strata 更新失败（退出码 7）' }
  const appErr = harness(() => response(fErr))
  await openRuntimes(appErr)
  const rowErr = byTestId(appErr, 'dnp-update-strata')
  assert.ok(rowErr, 'Strata update row should exist')
  const retryBtn = byTestId(appErr, 'dnp-runtime-update-strata')
  assert.ok(retryBtn, 'Should render retry button instead of 已是最新')
  assert.match(text(retryBtn), /重试更新/)
  assert.doesNotMatch(text(rowErr), /已是最新/)
  appErr.dispose()

  // Case 2: engineOutdated=true must show 更新引擎到 0.1.98
  const fOut = fixture()
  fOut.backends = { ...fOut.backends, strata: { available: true, version: '0.2.46' } }
  fOut.updates = {
    ...(fOut.updates || {}),
    strata: {
      installed: true, current: '0.2.46', latest: '0.2.46',
      controlBuild: '0.1.98', engineVersion: '0.1.94', engineOutdated: true,
      available: true, checked: true, checkedAt: Date.now(), error: '',
    },
  }
  const appOut = harness(() => response(fOut))
  await openRuntimes(appOut)
  const rowOut = byTestId(appOut, 'dnp-update-strata')
  assert.ok(rowOut)
  assert.match(text(rowOut), /引擎 0\.1\.94 待升级到 0\.1\.98/)
  const updBtn = byTestId(appOut, 'dnp-runtime-update-strata')
  assert.ok(updBtn)
  assert.match(text(updBtn), /更新引擎到 0\.1\.98/)
  appOut.dispose()
})
