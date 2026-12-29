/**
 * 1.9.133 (2026-12-23): launch-args dialog echoes current effective params
 * (global KV defaults + template + preset + extraArgs) and exposes new flags
 * (MTP draft count, ngram lookup cache paths, etc.).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ADVANCED_PARAM_GROUPS, KNOWN_PRESET_KEYS, normalizePreset, parseCliParams, effectiveParamsOf,
} from '../lib/slot-params.mjs'
import { publicConfig } from '../lib/config.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { fixture, response, flush, harness, byTestId } from './client-harness.mjs'

test('new param keys: MTP draft count / lookup cache paths / moe cache etc are accepted', () => {
  for (const k of ['spec-type', 'spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling', 'lookup-cache-static', 'lookup-cache-dynamic', 'threads-batch', 'moe-cache-mib', 'moe-cache-cpu-share', 'ctx-checkpoints']) {
    assert.ok(KNOWN_PRESET_KEYS.includes(k), 'missing key ' + k)
  }
  const r = normalizePreset({
    'spec-type': 'draft-mtp',
    'spec-draft-n-max': '2',
    'spec-draft-n-min': '0',
    'spec-draft-p-min': '0.1',
    'spec-draft-sampling': 'probabilistic',
    'lookup-cache-static': 'D:/cache/ngram.static.bin',
    'lookup-cache-dynamic': 'D:/cache/ngram.dynamic.bin',
    'threads-batch': '16',
    'moe-cache-mib': '0',
    'moe-cache-cpu-share': '0.25',
    'ctx-checkpoints': '32',
  })
  assert.equal(Object.keys(r.preset).length, 11, JSON.stringify(r))
  assert.deepEqual(r.rejected, [])
  assert.deepEqual(normalizePreset({ 'spec-draft-n-max': '999' }).rejected, ['spec-draft-n-max'], 'range must be enforced')
  assert.deepEqual(normalizePreset({ 'spec-draft-n-max': '2.5' }).rejected, ['spec-draft-n-max'], 'MTP count stays integer')
})

test('parseCliParams: only known keys are extracted; unknown flags are ignored', () => {
  assert.deepEqual(
    parseCliParams(['--spec-draft-n-max', '2', '--n-cpu-moe', '30', '--lora', 'D:/x.gguf', '--temp', '0.7', '-fa', 'on']),
    { 'spec-draft-n-max': '2', 'n-cpu-moe': '30', temp: '0.7', 'flash-attn': 'on' },
  )
  assert.deepEqual(parseCliParams(['-lcs', 'D:/a.bin', '-lcd=D:/b.bin']), { 'lookup-cache-static': 'D:/a.bin', 'lookup-cache-dynamic': 'D:/b.bin' })
})

test('effectiveParamsOf: global < template args < contextWindow < preset < extraArgs', () => {
  const eff = effectiveParamsOf({
    contextWindow: 16384,
    args: ['-m', '{model}', '-c', '{ctx}', '-ngl', 'all'],
    preset: { 'ctx-size': '16384', 'cache-type-k': 'q4_0' },
    extraArgs: ['--spec-draft-n-max', '2', '--flash-attn', 'off'],
  }, ['-c', '8192', '-ngl', 'all', '-fa', 'on', '-ctk', 'q8_0', '-ctv', 'q8_0'])
  assert.equal(eff['ctx-size'], '16384', 'preset wins over contextWindow/global')
  assert.equal(eff['flash-attn'], 'off', 'extraArgs wins over global kv default')
  assert.equal(eff['cache-type-k'], 'q4_0', 'preset wins over global default')
  assert.equal(eff['cache-type-v'], 'q8_0')
  assert.equal(eff['spec-draft-n-max'], '2')
  assert.equal(eff['n-gpu-layers'], 'all')
})

test('publicConfig: effective is attached only for llamacpp slots when the hook is provided', () => {
  const slot = { id: 'chat', backend: 'llamacpp', model: 'D:/m.gguf', enabled: true, llm: true, contextWindow: 4096, preset: {}, extraArgs: ['--spec-draft-n-max', '2'] }
  const strata = { id: 's', backend: 'strata-cuda', model: 'D:/strata-model', enabled: true, llm: true }
  const plain = publicConfig({ slots: [slot, strata] })
  assert.equal(plain.slots[0].effective, undefined, 'no hook -> unchanged shape')
  const out = publicConfig({ slots: [slot, strata] }, { effectiveForSlot: (s) => effectiveParamsOf(s, ['-fa', 'on']) })
  assert.equal(out.slots[0].effective['flash-attn'], 'on')
  assert.equal(out.slots[0].effective['spec-draft-n-max'], '2')
  assert.equal(out.slots[1].effective, undefined, 'strata slot has no llama effective map')
})

test('buildPresetIni emits new keys as INI lines', () => {
  const { text } = buildPresetIni([{
    id: 'chat', model: 'D:/m.gguf', alias: 'chat', contextWindow: 4096,
    extraArgs: ['--spec-draft-n-max', '2', '--lookup-cache-dynamic', 'D:/cache/ngram.dyn.bin'],
    preset: { 'spec-type': 'draft-mtp', 'lookup-cache-static': 'D:/cache/ngram.static.bin', 'moe-cache-mib': '0' },
  }])
  assert.match(text, /spec-draft-n-max = 2/)
  assert.match(text, /lookup-cache-static = D:\/cache\/ngram\.static\.bin/)
  assert.match(text, /lookup-cache-dynamic = D:\/cache\/ngram\.dyn\.bin/)
  assert.match(text, /spec-type = draft-mtp/)
  assert.match(text, /moe-cache-mib = 0/)
})

test('lookup-cache-static/dynamic reject existing directory paths in normalizePreset and buildPresetIni', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-lcs-dir-'))
  try {
    const res = normalizePreset({
      'lookup-cache-static': dir,
      'lookup-cache-dynamic': path.join(dir, 'ngram.dyn.bin'),
    })
    assert.deepEqual(res.rejected, ['lookup-cache-static'])
    assert.equal(res.preset['lookup-cache-static'], undefined)
    assert.equal(res.preset['lookup-cache-dynamic'], path.join(dir, 'ngram.dyn.bin'))

    const { text } = buildPresetIni([{
      id: 'chat', model: 'D:/m.gguf', alias: 'chat', contextWindow: 4096,
      preset: { 'lookup-cache-static': dir, 'lookup-cache-dynamic': dir },
      extraArgs: ['--lookup-cache-static', dir],
    }])
    assert.doesNotMatch(text, /lookup-cache-static\s*=/)
    assert.doesNotMatch(text, /lookup-cache-dynamic\s*=/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------- UI echo */

test('UI: args dialog echoes preset + extraArgs + inherited effective; edits strip stale CLI flags', async () => {
  const SAVED = 'D:\\mods\\saved.gguf'
  const base = fixture({
    config: {
      ...fixture().config, backendPref: 'llamacpp-vulkan', pinned: { 'llamacpp-vulkan': SAVED },
      slots: [{
        id: 'chat-llamacpp', backend: 'llamacpp', model: SAVED, name: 'saved', role: 'chat', alias: 'chat',
        contextWindow: 16384, enabled: true, preset: { 'ctx-size': '16384' },
        extraArgs: ['--flash-attn', 'on', '--spec-draft-n-max', '2'], args: [],
        effective: {
          'ctx-size': '16384', 'n-gpu-layers': 'all', 'flash-attn': 'on', 'cache-type-k': 'q8_0', 'cache-type-v': 'q8_0',
          'spec-draft-n-max': '2', 'n-cpu-moe': '30',
        },
      }],
    },
    models: [{ backend: 'llamacpp', path: SAVED, file: 'saved.gguf', name: 'saved', installed: true }],
  })
  base.inference = { ...base.inference, selected: 'llamacpp-vulkan', options: base.inference.options }
  const slots = { ok: true, currentBackend: 'llamacpp-vulkan', currentMultiModel: true, currentSlotsUsed: 1, capabilities: [{ id: 'llamacpp-vulkan', multiModel: true }], taskCatalog: [], slots: [] }
  let argsBody = null
  const fetcher = (url, options) => {
    const u = String(url); const method = (options && options.method) || 'GET'
    if (u.endsWith('/slots')) return response(slots)
    if (method === 'POST' && u.endsWith('/slot/args')) { argsBody = JSON.parse(options.body); return response({ ok: true, rev: 'rev-2' }) }
    return response(base)
  }
  const app = harness(fetcher)
  try {
    await flush(6); app.render()
    byTestId(app, 'dnp-tab-models').props.onClick(); app.render()
    const openBtn = byTestId(app, 'dnp-model-args-llamacpp-0')
    assert.ok(openBtn, 'args button present')
    openBtn.props.onClick(); app.render()
    assert.ok(byTestId(app, 'dnp-args-dialog'), 'dialog should open directly for existing slot')

    assert.equal(byTestId(app, 'dnp-param-ctx-size').props.value, '16384', 'preset ctx-size echoed')
    assert.equal(byTestId(app, 'dnp-param-flash-attn').props.value, 'on', 'extraArgs flash-attn echoed in select')
    assert.equal(byTestId(app, 'dnp-param-cache-type-k').props.value, 'q8_0', 'global KV default echoed via effective')
    assert.equal(byTestId(app, 'dnp-param-cache-type-k').props['data-empty'], '1', 'inherited value is not marked as explicitly set')
    byTestId(app, 'dnp-param-flash-attn').props.onChange({ target: { value: 'off' } }); app.render()

    // advanced tab: new params + CLI-backed / inherited values
    byTestId(app, 'dnp-args-mode-advanced').props.onClick(); app.render()
    assert.equal(byTestId(app, 'dnp-param-spec-draft-n-max').props.value, '2', 'new key spec-draft-n-max echoed from extraArgs')
    assert.equal(byTestId(app, 'dnp-param-n-cpu-moe').props.value, '30', 'effective n-cpu-moe echoed')
    assert.equal(byTestId(app, 'dnp-param-lookup-cache-dynamic').props.value, '', 'empty advanced path shows blank')
    byTestId(app, 'dnp-param-spec-draft-n-max').props.onChange({ target: { value: '4' } }); app.render()
    byTestId(app, 'dnp-param-n-cpu-moe').props.onChange({ target: { value: '31' } }); app.render()
    byTestId(app, 'dnp-args-save').props.onClick()
    await flush(8); app.render()
    assert.ok(argsBody, 'slot/args posted')
    assert.equal(argsBody.preset['ctx-size'], '16384', 'existing preset kept')
    assert.equal(argsBody.preset['spec-draft-n-max'], '4')
    assert.equal(argsBody.preset['flash-attn'], 'off')
    assert.equal(argsBody.preset['n-cpu-moe'], '31')
    assert.equal(String(argsBody.argsText || '').trim(), '', 'stale CLI flags for changed keys must be stripped')
  } finally { app.dispose() }
})
