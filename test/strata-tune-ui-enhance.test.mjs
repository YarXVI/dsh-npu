import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizePreset, STRATA_EXTRA_PRESET_KEYS } from '../lib/slot-params.mjs'
import { applyStrataServeOverrides, detectStrataFamily, strataSlotLaunchArgs } from '../lib/strata-service.mjs'
import { fixture, response, flush, harness, byTestId, text } from './client-harness.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

test('slot-params: 支持新增 Strata 参数（ram-keep-gib / conversation-cache-mib / kv-mode / vram-reserve-mib / prefill-batch / ple-io / fp8 / draft-vocab）并拦截越界值', () => {
  for (const k of ['ram-keep-gib', 'conversation-cache-mib', 'kv-mode', 'vram-reserve-mib', 'prefill-batch', 'ple-io', 'prefill-cpu-share']) {
    assert.ok(STRATA_EXTRA_PRESET_KEYS.includes(k), `缺少 Strata 预设键: ${k}`)
  }
  const ok = normalizePreset({
    'kv-quant': 'fp8',
    'kv-mode': 'resident',
    'ram-keep-gib': '32',
    'conversation-cache-mib': '0',
    'vram-reserve-mib': '320',
    'prefill-batch': '2048',
    'ple-io': 'ram',
    'prefill-cpu-share': '0.25',
    effort: 'xhigh',
    'draft-vocab': 'cjk',
  }, STRATA_EXTRA_PRESET_KEYS)
  assert.deepEqual(ok.rejected, [])
  assert.equal(ok.preset['kv-quant'], 'fp8')
  assert.equal(ok.preset['ram-keep-gib'], '32')
  assert.equal(ok.preset['conversation-cache-mib'], '0')
  assert.equal(ok.preset['ple-io'], 'ram')
  assert.equal(ok.preset.effort, 'xhigh')
  assert.equal(ok.preset['draft-vocab'], 'cjk')

  const legacyNum = normalizePreset({ 'draft-vocab': '32768' }, STRATA_EXTRA_PRESET_KEYS)
  assert.deepEqual(legacyNum.rejected, [])
  assert.equal(legacyNum.preset['draft-vocab'], '32768')

  const bad = normalizePreset({
    'kv-mode': 'bogus',
    'ram-keep-gib': '999',
    'conversation-cache-mib': '100000',
    'vram-reserve-mib': '64',
    'prefill-batch': '100',
    'ple-io': 'async',
    'prefill-cpu-share': '0.9',
    'draft-vocab': 'klingon',
  }, STRATA_EXTRA_PRESET_KEYS)
  assert.equal(bad.rejected.length, 8)
})

test('strata-service: detectStrataFamily 与 strataSlotLaunchArgs 自动过滤冲突家族参数', () => {
  assert.equal(detectStrataFamily({ model: 'D:\\Mods\\Qwen4-35B-A3B-Strata' }), 'qwen4')
  assert.equal(detectStrataFamily({ model: 'D:\\Mods\\Ling-3.2-Air' }), 'ling')
  assert.equal(detectStrataFamily({ model: 'D:\\Mods\\Hy4-Flash' }), 'hy4')
  assert.equal(detectStrataFamily({}), 'generic')

  const sharedPreset = {
    parallel: '2',
    effort: 'high',
    'ram-budget-gib': '32',
    'vram-budget-gib': '12',
    'cpu-coexec': '4',
    'expert-vram': '8',
    ple: 'q4',
    'draft-tokens': '2',
  }

  const q4Args = strataSlotLaunchArgs({ model: 'Qwen4-35B-A3B-Strata', preset: sharedPreset })
  assert.ok(q4Args.includes('--effort'))
  assert.ok(q4Args.includes('--ple'))
  assert.equal(q4Args.includes('--ram-budget-gib'), false)
  assert.equal(q4Args.includes('--vram-budget-gib'), false)
  assert.equal(q4Args.includes('--cpu-coexec'), false)
  assert.equal(q4Args.includes('--expert-vram'), false)

  const lingArgs = strataSlotLaunchArgs({ model: 'Ling-3.2-Air', preset: sharedPreset })
  assert.ok(lingArgs.includes('--ram-budget-gib'))
  assert.ok(lingArgs.includes('--vram-budget-gib'))
  assert.ok(lingArgs.includes('--cpu-coexec'))
  assert.equal(lingArgs.includes('--effort'), false)
  assert.equal(lingArgs.includes('--ple'), false)
  assert.equal(lingArgs.includes('--expert-vram'), false)

  const hy4Args = strataSlotLaunchArgs({ model: 'Hy4-Flash', preset: sharedPreset })
  assert.ok(hy4Args.includes('--expert-vram'))
  assert.equal(hy4Args.includes('--parallel'), false)
  assert.equal(hy4Args.includes('--ram-budget-gib'), false)
})

test('strata-service: applyStrataServeOverrides 回写 ram-keep-gib / conversation-cache-mib，且在 Qwen4 上自动换算遗留 ram-budget-gib', () => {
  const base = {
    args: ['--pack', 'p', '--kv', 'int8', '--kv-grow', '--prefill', '4096', '--ple-io', 'direct', '--spec', '2'],
    args_written: ['--pack', 'p'],
    args_derived: ['--pack', 'p'],
    env: { STRATA_PREFILL_CPU_SHARE: 'auto' },
  }
  const res1 = applyStrataServeOverrides(base, {
    model: 'Qwen4-35B-A3B-Strata',
    preset: {
      'kv-quant': 'k8v4',
      'kv-mode': 'resident',
      'vram-reserve-mib': '320',
      'ram-keep-gib': '28',
      'conversation-cache-mib': '0',
      'prefill-batch': '2048',
      'ple-io': 'mmap',
      'prefill-cpu-share': '0',
      'adapt-overlap': '1',
      'draft-tokens': '3',
    },
  }, { totalRamGib: 64 })
  assert.equal(res1.changed, true)
  const a1 = res1.config.args
  assert.equal(a1.includes('--kv-grow'), false)
  assert.equal(a1[a1.indexOf('--kv-resident') + 1], '20480')
  assert.equal(a1[a1.indexOf('--vram-reserve-mib') + 1], '320')
  assert.equal(a1[a1.indexOf('--ram-keep-gib') + 1], '28')
  assert.equal(a1[a1.indexOf('--conversation-cache-mib') + 1], '0')
  assert.equal(res1.config.env.STRATA_RAM_KEEP_GIB, '28')
  assert.equal(a1[a1.indexOf('--prefill') + 1], '2048')
  assert.equal(a1[a1.indexOf('--ple-io') + 1], 'mmap')
  assert.equal(res1.config.env.STRATA_PREFILL_CPU_SHARE, '0')
  assert.deepEqual(res1.config.args_written, a1)
  assert.deepEqual(res1.config.args_derived, a1)

  // 遗留 ram-budget-gib: 32 在 Qwen4 64 GiB 主机上自动换算为 --ram-keep-gib 32 + --memory-limit-mib 32768
  const derived = applyStrataServeOverrides(base, {
    model: 'Qwen4-35B-A3B-Strata',
    preset: { 'ram-budget-gib': '32' },
  }, { totalRamGib: 64 })
  assert.equal(derived.config.args[derived.config.args.indexOf('--ram-keep-gib') + 1], '32')
  assert.equal(derived.config.args[derived.config.args.indexOf('--memory-limit-mib') + 1], '32768')
  assert.equal(derived.config.env.STRATA_RAM_KEEP_GIB, '32')
  assert.equal(derived.config.env.STRATA_MEMORY_LIMIT_MIB, '32768')

  const res2 = applyStrataServeOverrides(res1.config, { preset: { 'kv-mode': 'grow' } })
  assert.equal(res2.config.args.includes('--kv-resident'), false)
  assert.equal(res2.config.args.includes('--kv-grow'), true)
})

test('auto-tune-strata.mjs: 静态接线校验（透传 --vision / strataSlotLaunchArgs / ram-keep-gib / 尊重用户预算）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune-strata.mjs'), 'utf8')
  assert.match(src, /strataSlotLaunchArgs/)
  assert.match(src, /applyStrataServeOverrides/)
  assert.match(src, /cliArgs\.push\('--vision'/)
  assert.match(src, /'ram-keep-gib'/)
  assert.match(src, /'conversation-cache-mib'/)
  assert.match(src, /effectiveRamLimitGib\s*>=\s*48/)
  assert.match(src, /nextPreset\['kv-mode'\]/)
  assert.match(src, /nextPreset\['vram-reserve-mib'\]/)
  assert.match(src, /launch_set\.filter\(\(x\) => x !== '--vision'\)/)
})

test('UI 冲突隐藏: Qwen4 隐藏 Ling/Hy4 专属项；Ling 隐藏 Qwen4 专属项；llama.cpp 稠密模型隐藏 MoE 项', async () => {
  const fQ4 = fixture()
  fQ4.config.backendPref = 'strata-cuda'
  fQ4.config.slots = [{
    id: 'chat-strata-cuda',
    role: 'chat',
    model: 'D:/models/Qwen4-35B-A3B-Strata',
    backend: 'strata-cuda',
    alias: 'chat',
    contextWindow: 262144,
    preset: { 'kv-quant': 'k8v4' },
  }]
  const appQ4 = harness(() => response(fQ4))
  await flush(6); appQ4.render()
  appQ4.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0].props.onClick()
  await flush(4); appQ4.render()
  assert.ok(byTestId(appQ4, 'dnp-param-ram-keep-gib'))
  assert.ok(byTestId(appQ4, 'dnp-param-conversation-cache-mib'))
  assert.equal(byTestId(appQ4, 'dnp-param-ram-budget-gib'), undefined)
  assert.equal(byTestId(appQ4, 'dnp-param-vram-budget-gib'), undefined)
  assert.equal(byTestId(appQ4, 'dnp-param-cpu-coexec'), undefined)
  assert.equal(byTestId(appQ4, 'dnp-param-expert-vram'), undefined)
  assert.ok(byTestId(appQ4, 'dnp-param-memtag-ram-keep-gib'))
  appQ4.dispose()

  const fLing = fixture()
  fLing.config.backendPref = 'strata-cuda'
  fLing.config.slots = [{
    id: 'ling-strata-cuda',
    role: 'chat',
    model: 'D:/models/Ling-3.2-Air',
    backend: 'strata-cuda',
    alias: 'ling',
    contextWindow: 32768,
    preset: {},
  }]
  const appLing = harness(() => response(fLing))
  await flush(6); appLing.render()
  appLing.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0].props.onClick()
  await flush(4); appLing.render()
  assert.ok(byTestId(appLing, 'dnp-param-ram-budget-gib'))
  assert.ok(byTestId(appLing, 'dnp-param-cpu-coexec'))
  assert.equal(byTestId(appLing, 'dnp-param-ram-keep-gib'), undefined)
  assert.equal(byTestId(appLing, 'dnp-param-ple'), undefined)
  assert.equal(byTestId(appLing, 'dnp-param-ple-io'), undefined)
  assert.equal(byTestId(appLing, 'dnp-param-effort'), undefined)
  appLing.dispose()

  const fDense = fixture()
  fDense.config.backendPref = 'llamacpp-cuda'
  fDense.config.slots = [{
    id: 'dense-chat',
    role: 'chat',
    model: 'D:/models/Qwen3-8B.gguf',
    backend: 'llamacpp-cuda',
    alias: 'chat',
    contextWindow: 32768,
    modelLimits: { contextLength: 32768, blockCount: 36, expertCount: 0 },
    preset: {},
  }]
  const appDense = harness(() => response(fDense))
  await flush(6); appDense.render()
  appDense.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0].props.onClick()
  await flush(4); appDense.render()
  byTestId(appDense, 'dnp-args-tab-raw').props.onClick()
  appDense.render()
  assert.equal(byTestId(appDense, 'dnp-param-n-cpu-moe'), undefined)
  assert.equal(byTestId(appDense, 'dnp-param-moe-cache-mib'), undefined)
  appDense.dispose()
})

test('UI 增强: 回填后高亮变更项并支持单项/一键清除高亮', async () => {
  const f = fixture()
  f.config.backendPref = 'strata-cuda'
  f.config.slots = [{
    id: 'chat-strata-cuda',
    role: 'chat',
    model: 'D:/models/Qwen4-35B-A3B-Strata',
    backend: 'strata-cuda',
    alias: 'chat',
    contextWindow: 262144,
    preset: { 'kv-quant': 'k8v4', parallel: '1', 'kv-mode': 'grow', 'vram-reserve-mib': '320' },
    extraArgs: [],
  }]
  f.autoTune = { state: 'done', slotId: 'chat-strata-cuda', profile: 'custom', line: '已完成自动寻优' }
  f.inference.selected = 'strata-cuda'

  const app = harness(() => response(f))
  await flush(6); app.render()
  app.nodes((n) => n.type === 'button' && text(n).includes('参数'))[0].props.onClick()
  await flush(4); app.render()
  byTestId(app, 'dnp-param-vram-reserve-mib').props.onChange({ target: { value: '' } })
  byTestId(app, 'dnp-param-kv-mode').props.onChange({ target: { value: '' } })
  app.render()

  byTestId(app, 'dnp-args-autotune-fillback').props.onClick()
  app.render()

  const summary = byTestId(app, 'dnp-args-fillback-summary')
  assert.ok(summary)
  assert.match(text(summary), /已回填 2 项变更/)
  assert.ok(byTestId(app, 'dnp-param-diff-vram-reserve-mib'))
  assert.ok(byTestId(app, 'dnp-param-diff-kv-mode'))
  const cellRes = app.nodes((n) => n.props && n.props['data-param-key'] === 'vram-reserve-mib')[0]
  assert.equal(cellRes && cellRes.props['data-changed'], 'true')

  byTestId(app, 'dnp-param-vram-reserve-mib').props.onChange({ target: { value: '512' } })
  app.render()
  assert.equal(byTestId(app, 'dnp-param-diff-vram-reserve-mib'), undefined)
  assert.ok(byTestId(app, 'dnp-param-diff-kv-mode'))

  byTestId(app, 'dnp-args-clear-highlights').props.onClick()
  app.render()
  assert.equal(byTestId(app, 'dnp-args-fillback-summary'), undefined)
  app.dispose()
})
