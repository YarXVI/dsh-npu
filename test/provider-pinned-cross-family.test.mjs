import test from 'node:test'
import assert from 'node:assert/strict'
import { activeSlots, createInferenceManager } from '../lib/inference.mjs'
import { providerModels, modelDisplayName } from '../lib/provider.mjs'
import { normalizeConfig } from '../lib/config.mjs'

test('统一工作台：backendPref=llamacpp-cuda 时，backendPinned=true 的 Strata chat 槽位进入 activeSlots 与 DSH providerModels', () => {
  const STRATA_MODEL = 'D:\\DSHQK\\SuiXin\\Mods\\Strata\\Qwen4-35B-A3B-Strata\\Qwen4-35B-A3B-Strata-Ultra.strata'
  const { config } = normalizeConfig({
    backendPref: 'llamacpp-cuda',
    slots: [
      { id: 'vision-llamacpp-cuda', role: 'vision', backend: 'llamacpp-cuda', model: 'D:\\m\\lfm3.gguf', enabled: true, llm: true },
      { id: 'translate-llamacpp-cuda', role: 'translate', backend: 'llamacpp-cuda', model: 'D:\\m\\trans.gguf', enabled: true, llm: true },
      { id: 'memory-llamacpp-cuda', role: 'memory', backend: 'llamacpp-cuda', model: 'D:\\m\\wemm.gguf', enabled: true, llm: false, embed: true },
      { id: 'chat-strata-cuda', role: 'chat', backend: 'strata-cuda', backendPinned: true, model: STRATA_MODEL, enabled: true, llm: true },
    ],
  })

  const active = activeSlots(config)
  assert.ok(active.some((s) => s.id === 'chat-strata-cuda'), 'pinned Strata 槽位必须进入 activeSlots')
  assert.equal(active.length, 4)

  const models = providerModels({ slots: active })
  assert.equal(models.length, 1)
  assert.equal(models[0].id, STRATA_MODEL)
  assert.equal(models[0].name, 'Qwen4-35B-A3B-Strata-Ultra')
})

test('modelDisplayName：剥离 .strata 后缀与末尾路径斜杠', () => {
  assert.equal(modelDisplayName({ model: 'D:\\Strata\\Qwen4-35B-A3B-Strata\\' }), 'Qwen4-35B-A3B-Strata')
  assert.equal(modelDisplayName({ model: 'D:\\Strata\\Qwen4-35B-A3B-Strata.strata' }), 'Qwen4-35B-A3B-Strata')
})

test('beforeEnsure：允许拉起跨框架但 backendPinned=true 的槽位', async () => {
  const cfg = {
    backendPref: 'llamacpp-cuda',
    dataRoot: 'D:\\DSHQK\\SuiXin',
    slots: [
      { id: 'chat-strata-cuda', role: 'chat', backend: 'strata-cuda', backendPinned: true, model: 'D:\\Strata\\Qwen4', enabled: true, llm: true },
    ],
  }
  let probed = false
  const inf = createInferenceManager({
    store: { get: () => cfg, save: () => {} },
    service: { prepare: async () => ({ chosen: { id: 'llamacpp-cuda' }, skipped: [] }) },
    supervisor: { updateSlots: () => {} },
    apply: () => {},
    models: async () => ({ flm: [], gguf: [], strata: [] }),
    strataProbe: async () => { probed = true; return { available: true, python: 'python.exe', version: '0.2.42' } },
  })
  await inf.beforeEnsure(cfg.slots[0])
  assert.equal(probed, true, '应对 pinned 的 strata-cuda 槽位执行 strataProbe 而不抛 409')
})
