/**
 * 1.9.106：DSH 模型选择器只暴露 chat 槽位，且显示名用**模型名称**。
 *
 * 用户截图：DSH 的模型菜单里「本机 NPU」分组列出了 vision / translate / organize / chat。
 * 后三个是插件内部的工具角色（npu_vision / npu_run 按用途调度），不该出现在聊天模型里 ——
 * 选中 translate 只会拿到一个翻译模型的「对话」结果。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { providerModels, modelDisplayName } from '../lib/provider.mjs'

const GGUF = 'D:\\DSHQK\\SuiXin\\Mods\\GGUF\\Qwen4-35B-A3B-Uncensored-GGUF\\Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf'

test('1.9.106：只把 role=chat 的槽位注册给 DSH 模型选择器', () => {
  const models = providerModels({
    slots: [
      { id: 'chat-llamacpp', role: 'chat', model: GGUF, enabled: true, llm: true, name: 'chat' },
      { id: 'translate-llamacpp-cuda', role: 'translate', model: 'D:\\m\\t.gguf', enabled: true, llm: true, name: 'translate' },
      { id: 'vision-llamacpp-cuda', role: 'vision', model: 'D:\\m\\v.gguf', enabled: true, llm: true, name: 'vision' },
      { id: 'organize-llamacpp-cuda', role: 'organize', model: 'D:\\m\\o.gguf', enabled: true, llm: true, name: 'organize' },
      { id: 'memory-llamacpp-cuda', role: 'memory', model: 'D:\\m\\e.gguf', enabled: true, llm: false, name: 'memory' },
    ],
  })
  assert.equal(models.length, 1, '只有 chat 槽位该出现在模型选择器里：' + JSON.stringify(models))
  assert.equal(models[0].id, GGUF, 'id 仍是模型标识（路由靠它）')
})

test('1.9.106：显示名映射为模型名称，不是槽位用途名', () => {
  const models = providerModels({
    slots: [{ id: 'chat-llamacpp', role: 'chat', model: GGUF, enabled: true, llm: true, name: 'chat' }],
  })
  assert.equal(models[0].name, 'Qwen4-35B-A3B-Uncensored-Q4_K_M',
    '选择器里要显示模型名称，而不是「chat」：' + models[0].name)
})

test('1.9.106：FLM 的模型标签原样保留（不是路径）', () => {
  const models = providerModels({
    slots: [{ id: 'chat-flm', role: 'chat', model: 'qwen3.5:0.8b', enabled: true, llm: true, name: 'chat' }],
  })
  assert.equal(models[0].id, 'qwen3.5:0.8b')
  assert.equal(models[0].name, 'qwen3.5:0.8b')
  assert.equal(modelDisplayName({ model: 'qwen3.5:0.8b' }), 'qwen3.5:0.8b')
})

test('1.9.106：没有 chat 槽位时清单为空（不再把工具角色顶上来）', () => {
  const models = providerModels({
    slots: [
      { id: 'translate', role: 'translate', model: 'D:\\m\\t.gguf', enabled: true, llm: true },
      { id: 'vision', role: 'vision', model: 'D:\\m\\v.gguf', enabled: true, llm: true },
    ],
  })
  assert.deepEqual(models, [])
})

test('1.9.106：老配置没写 role 时按 chat 处理（默认值），不会被误过滤', () => {
  const models = providerModels({
    slots: [{ id: 'main', model: 'D:\\m\\m.gguf', enabled: true, llm: true }],
  })
  assert.equal(models.length, 1, 'role 缺省是 chat（SLOT_DEFAULTS.role），不能把老槽位吃掉')
  assert.equal(models[0].name, 'm')
})
