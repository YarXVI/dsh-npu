/**
 * 1.9.59：模型族判定 —— 只有同族框架之间才允许迁移槽位
 *
 * 用户要求：
 *   「同样是 llama.cpp 的框架才能迁移同样的 GGUF 模型，不能 llama.cpp 切到 FLM
 *    结果调用表里还是 GGUF 模型，同样 ONNX 模型不能出现在 llama.cpp 的框架中。」
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  modelFamilyOfBackend, modelFamilyOfModel, canMigrateSlots, normalizeConfig,
} from '../lib/config.mjs'

test('1.9.59 框架族：llama.cpp 四档都是 gguf，flm/oga 各自独立', () => {
  for (const b of ['llamacpp', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'llamacpp-sycl']) {
    assert.equal(modelFamilyOfBackend(b), 'gguf', b + ' 应属于 gguf 族')
  }
  assert.equal(modelFamilyOfBackend('flm'), 'flm')
  assert.equal(modelFamilyOfBackend('amd-hybrid'), 'onnx')
  assert.equal(modelFamilyOfBackend('unknown-x'), '')
  assert.equal(modelFamilyOfBackend(''), '')
})

test('1.9.59 模型形状：能认出 GGUF 与 ONNX，FLM 标签不猜', () => {
  assert.equal(modelFamilyOfModel('D:\\mods\\x\\Ling.gguf'), 'gguf')
  assert.equal(modelFamilyOfModel('Ling.GGUF'), 'gguf')
  assert.equal(modelFamilyOfModel('D:\\oga\\pkg\\model.onnx'), 'onnx')
  assert.equal(modelFamilyOfModel('D:\\oga\\pkg\\genai_config.json'), 'onnx')
  // FLM 模型标签是自由格式，没有可判定形状 → 必须返回空串（不能猜）
  assert.equal(modelFamilyOfModel('llama3.2:1b'), '')
  assert.equal(modelFamilyOfModel('gemma3:4b'), '')
  assert.equal(modelFamilyOfModel(''), '')
})

test('1.9.59 canMigrateSlots：只有同族才允许迁移', () => {
  // ✅ 允许：llama.cpp 内部互迁
  assert.equal(canMigrateSlots('llamacpp-vulkan', 'llamacpp-cuda'), true)
  assert.equal(canMigrateSlots('llamacpp-cuda', 'llamacpp-rocm'), true)
  assert.equal(canMigrateSlots('llamacpp-vulkan', 'llamacpp'), true)
  // ❌ 禁止：跨族
  assert.equal(canMigrateSlots('llamacpp-vulkan', 'flm'), false, 'llama.cpp → FLM 不能迁移 GGUF')
  assert.equal(canMigrateSlots('flm', 'llamacpp-vulkan'), false, 'FLM → llama.cpp 不能迁移')
  assert.equal(canMigrateSlots('llamacpp-vulkan', 'amd-hybrid'), false, 'llama.cpp → OGA 不能迁移')
  assert.equal(canMigrateSlots('amd-hybrid', 'llamacpp-vulkan'), false, 'OGA → llama.cpp 不能迁移')
  assert.equal(canMigrateSlots('flm', 'amd-hybrid'), false, 'FLM ↔ OGA 也不能互相迁移')
  // 未知框架一律不允许（不猜）
  assert.equal(canMigrateSlots('nope', 'llamacpp-vulkan'), false)
  assert.equal(canMigrateSlots('llamacpp-vulkan', ''), false)
})

test('1.9.59 配置归一化：GGUF 模型出现在 FLM 槽位要报警并标 stale', () => {
  const r = normalizeConfig({
    slots: [
      { id: 'bad-flm', backend: 'flm', model: 'D:\\mods\\Ling-3.0.gguf', enabled: true },
    ],
  })
  const slot = r.config.slots.find((s) => s.id === 'bad-flm')
  assert.ok(slot, '槽位不能被静默删除（配置是用户资产）')
  assert.equal(slot.stale, true, '错配的槽位应标 stale')
  assert.ok(r.warnings.some((w) => w.includes('模型类型与框架不匹配')),
    '应给出族不匹配警告，实际：' + JSON.stringify(r.warnings))
})

test('1.9.59 配置归一化：ONNX 模型出现在 llama.cpp 槽位要报警', () => {
  const r = normalizeConfig({
    slots: [
      { id: 'bad-ll', backend: 'llamacpp-vulkan', model: 'D:\\oga\\pkg\\model.onnx', enabled: true },
    ],
  })
  const slot = r.config.slots.find((s) => s.id === 'bad-ll')
  assert.equal(slot.stale, true)
  assert.ok(r.warnings.some((w) => w.includes('模型类型与框架不匹配')))
})

test('1.9.59 配置归一化：正常配置不产生族警告（避免误报）', () => {
  const r = normalizeConfig({
    slots: [
      { id: 'ok-ll', backend: 'llamacpp-vulkan', model: 'D:\\mods\\Ling.gguf', enabled: true },
      { id: 'ok-flm', backend: 'flm', model: 'llama3.2:1b', enabled: true },
    ],
  })
  assert.equal(r.warnings.some((w) => w.includes('模型类型与框架不匹配')), false,
    'FLM 标签没有可判定形状，不能误报：' + JSON.stringify(r.warnings))
})

test('1.9.59 索引：addSlot 会挡住单模型框架的跨族模型', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /modelFamilyOfBackend, modelFamilyOfModel/, 'index.js 应引入族判定')
  assert.match(src, /FastFlowLM 只能用它自己的模型标签/, 'flm 错配应有明确报错文案')
  assert.match(src, /AMD OGA 只能用 ONNX 模型包目录/, 'oga 错配应有明确报错文案')
})

test('1.9.99 推理层：槽位列表按模型族共享，切换不再复制', () => {
  const src = fs.readFileSync(new URL('../lib/inference.mjs', import.meta.url), 'utf8')
  assert.match(src, /modelFamilyOfBackend/, 'inference.mjs 应引入族判定')
  assert.match(src, /modelFamilyOfBackend\(s\.backend\) === fam/, 'activeSlots 应按族匹配（共享列表）')
  assert.doesNotMatch(src, /migrateSlotsBetween\(c, prevBackend, id\)/,
    '切换框架不应再复制槽位（会造成同一模型两份、删一份另一份还在）')
})