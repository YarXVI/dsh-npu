/**
 * 1.9.108：多设备绑定（双卡均衡）。
 *
 * 场景：Tesla T10 换成带 Vulkan 的驱动后，Vulkan 后端能同时枚举到 AMD + NVIDIA 两张卡。
 * llama.cpp 的 Vulkan 后端支持多设备 + 按显存比例切层（默认 --split-mode layer），
 * 所以「绑哪张」不该只有二选一，要能两张一起用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateDeviceBinding } from '../lib/config.mjs'
import { bindingEnv, bindingLabel, compareBinding, splitBindingIds } from '../lib/devices.mjs'

test('1.9.108：配置接受多设备绑定，并统一大小写', () => {
  const { value, warnings } = validateDeviceBinding({ 'llamacpp-vulkan': 'vulkan0,vulkan1' })
  assert.equal(value['llamacpp-vulkan'], 'Vulkan0,Vulkan1')
  assert.deepEqual(warnings, [])
})

test('1.9.108：跨后端混填（Vulkan0,CUDA1）直接拒绝，不猜', () => {
  const { value, warnings } = validateDeviceBinding({ 'llamacpp-vulkan': 'Vulkan0,CUDA1' })
  assert.equal(value['llamacpp-vulkan'], '')
  assert.ok(warnings.length > 0, '要告警说明为什么被忽略')
})

test('1.9.108：单设备仍然照旧（不破坏既有配置）', () => {
  const { value, warnings } = validateDeviceBinding({ 'llamacpp-cuda': 'CUDA0' })
  assert.equal(value['llamacpp-cuda'], 'CUDA0')
  assert.deepEqual(warnings, [])
})

test('1.9.108：环境变量变成逗号列表（ggml 的 *_VISIBLE_DEVICES 语义）', () => {
  assert.deepEqual(bindingEnv('llamacpp-vulkan', 'Vulkan0,Vulkan1'), { GGML_VK_VISIBLE_DEVICES: '0,1' })
  assert.deepEqual(bindingEnv('llamacpp-cuda', 'CUDA0,CUDA1'), { CUDA_VISIBLE_DEVICES: '0,1' })
  assert.deepEqual(bindingEnv('llamacpp-vulkan', 'Vulkan0'), { GGML_VK_VISIBLE_DEVICES: '0' })
})

test('1.9.108：环境变量对脏绑定不猜——只要一段前缀不对就整体不绑', () => {
  assert.deepEqual(bindingEnv('llamacpp-vulkan', 'Vulkan0,CUDA1'), {})
  assert.deepEqual(bindingEnv('llamacpp-vulkan', ''), {})
})

test('1.9.108：展示文案', () => {
  assert.equal(bindingLabel('llamacpp-vulkan', 'Vulkan0,Vulkan1'), 'Vulkan0 + Vulkan1（双卡均衡）')
  assert.equal(bindingLabel('llamacpp-vulkan', ''), '自动（由驱动决定）')
})

test('1.9.108：落卡核验——实际落在绑定列表里就算一致', () => {
  const ok = compareBinding(
    { backend: 'llamacpp-vulkan', deviceId: 'Vulkan0,Vulkan1' },
    { backend: 'llamacpp-vulkan', deviceId: 'Vulkan1', deviceName: 'Tesla T10', onGpu: true },
  )
  assert.equal(ok.ok, true, ok.reason)
  assert.match(ok.reason, /双卡均衡/)
})

test('1.9.108：落卡核验——实际不在列表里要标红', () => {
  const bad = compareBinding(
    { backend: 'llamacpp-vulkan', deviceId: 'Vulkan0,Vulkan1' },
    { backend: 'llamacpp-vulkan', deviceId: 'Vulkan2', onGpu: true },
  )
  assert.equal(bad.ok, false, bad.reason)
})

test('1.9.108：splitBindingIds 容忍 + 分隔与空白', () => {
  assert.deepEqual(splitBindingIds('Vulkan0, Vulkan1'), ['Vulkan0', 'Vulkan1'])
  assert.deepEqual(splitBindingIds('Vulkan0+Vulkan1'), ['Vulkan0', 'Vulkan1'])
  assert.deepEqual(splitBindingIds('auto'), [])
})
