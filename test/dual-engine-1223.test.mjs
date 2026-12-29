/**
 * 双框架运行模式（2026-12-23）：
 * Strata（GPU 单卡）负责 chat 大模型，llama.cpp（CPU -ngl 0）负责小工具模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { activeSlots } from '../lib/inference.mjs'
import { normalizeConfig, DUAL_ENGINE_DEFAULTS } from '../lib/config.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { providerModels } from '../lib/provider.mjs'
import { routerSlotProjection } from '../index.js'

const SLOTS = [
  { id: 'chat-strata-cuda', role: 'chat', backend: 'strata-cuda', model: 'D:\\Strata\\qwen4', enabled: true, llm: true },
  { id: 'chat-llamacpp', role: 'chat', backend: 'llamacpp', model: 'D:\\GGUF\\qwen4.gguf', enabled: true, llm: true },
  { id: 'vision-llamacpp-cuda', role: 'vision', backend: 'llamacpp-cuda', model: 'D:\\GGUF\\lfm3.gguf', enabled: true, llm: true },
  { id: 'translate-llamacpp-cuda', role: 'translate', backend: 'llamacpp-cuda', model: 'D:\\GGUF\\trans.gguf', enabled: true, llm: true },
  { id: 'memory-llamacpp-cuda', role: 'memory', backend: 'llamacpp-cuda', model: 'D:\\GGUF\\wemm.gguf', enabled: true, llm: false, embed: true },
]

test('默认关闭 dualEngine：保持原有单框架互斥行为', () => {
  const { config: cfg } = normalizeConfig({ backendPref: 'strata-cuda', slots: SLOTS })
  assert.equal(cfg.dualEngine.enabled, DUAL_ENGINE_DEFAULTS.enabled)
  assert.equal(cfg.dualEngine.enabled, false)
  assert.deepEqual(activeSlots(cfg).map((s) => s.id), ['chat-strata-cuda'])
})

test('开启 dualEngine：Strata 负责 chat，非 chat 的 llama.cpp 工具槽位同时激活', () => {
  const { config: cfg } = normalizeConfig({
    backendPref: 'strata-cuda',
    dualEngine: { enabled: true, utilityBackend: 'llamacpp-cuda', utilityCpuOnly: true },
    slots: SLOTS,
  })
  const ids = activeSlots(cfg).map((s) => s.id)
  assert.deepEqual(ids, ['chat-strata-cuda', 'vision-llamacpp-cuda', 'translate-llamacpp-cuda', 'memory-llamacpp-cuda'])
  // 模型选择器仍然只暴露 chat（Strata 大模型）
  assert.deepEqual(providerModels({ slots: activeSlots(cfg) }).map((m) => m.id), ['D:\\Strata\\qwen4'])
})

test('cpuOnly 槽位生成 router INI 时强制 n-gpu-layers = 0 并剔除 GPU/MTP 项', () => {
  const projected = routerSlotProjection({
    id: 'vision-llamacpp-cuda',
    alias: 'vision',
    model: 'D:\\GGUF\\lfm3.gguf',
    backend: 'llamacpp-cuda',
    contextWindow: 4096,
    args: ['-m', '{model}', '-ngl', 'all', '--no-webui'],
    extraArgs: ['--n-cpu-moe', '10'],
    mtp: 'D:\\GGUF\\mtp.gguf',
    cpuOnly: true,
  })
  assert.equal(projected.cpuOnly, true)
  const { text } = buildPresetIni([projected])
  assert.match(text, /n-gpu-layers = 0/)
  assert.match(text, /no-mmproj-offload = true/)
  assert.match(text, /device = none/)
  assert.doesNotMatch(text, /n-cpu-moe =/)
  assert.doesNotMatch(text, /model-draft =/)
  assert.doesNotMatch(text, /spec-type =/)
})

test('显式 n-gpu-layers = 0 也输出 no-mmproj-offload = true 与 device = none，GPU 槽位不输出', () => {
  const { text: cpuText } = buildPresetIni([{
    id: 'translate-cpu',
    alias: 'translate',
    model: 'D:\\GGUF\\trans.gguf',
    backend: 'llamacpp-cuda',
    mmproj: 'D:\\GGUF\\mmproj.gguf',
    preset: { 'n-gpu-layers': '0' },
  }])
  assert.match(cpuText, /n-gpu-layers = 0/)
  assert.match(cpuText, /no-mmproj-offload = true/)
  assert.match(cpuText, /device = none/)

  const { text: gpuText } = buildPresetIni([{
    id: 'translate-gpu',
    alias: 'translate',
    model: 'D:\\GGUF\\trans.gguf',
    backend: 'llamacpp-cuda',
    mmproj: 'D:\\GGUF\\mmproj.gguf',
    preset: { 'n-gpu-layers': 'all' },
  }])
  assert.doesNotMatch(gpuText, /no-mmproj-offload =/)
  assert.doesNotMatch(gpuText, /device = none/)
})
