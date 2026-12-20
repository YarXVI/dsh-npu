/**
 * 1.8.0 多显卡：配置层「设备绑定」归一化。
 *
 * 设备号是 llama.cpp `--list-devices` 的前缀（Vulkan0 / CUDA1 / ROCm0），
 * 同一张卡在不同后端下序号不同，所以按后端分别存；错后端/错形态一律拒绝并告警，
 * 但**不静默改用户选择**（面板会显示告警让他重选）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateDeviceBinding, normalizeConfig, publicConfig, DEFAULTS,
  DEVICE_BINDING_BACKENDS, DEVICE_BINDING_DEFAULTS,
} from '../lib/config.mjs'

test('默认三后端全为空（= 自动），不影响 1.7 行为', () => {
  assert.deepEqual(DEVICE_BINDING_BACKENDS, ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'strata'])
  assert.deepEqual(DEFAULTS.deviceBinding, DEVICE_BINDING_DEFAULTS)
  assert.deepEqual(validateDeviceBinding(undefined).value, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': '', strata: '' })
  assert.deepEqual(validateDeviceBinding(null).warnings, [])
})

test('合法设备号按后端收下，大小写归一', () => {
  const r = validateDeviceBinding({
    'llamacpp-vulkan': 'vulkan1',
    'llamacpp-rocm': 'rocm0',
    'llamacpp-cuda': 'CUDA3',
  })
  assert.deepEqual(r.value, { 'llamacpp-vulkan': 'Vulkan1', 'llamacpp-rocm': 'ROCm0', 'llamacpp-cuda': 'CUDA3', strata: '' })
  assert.deepEqual(r.warnings, [])
})

test('auto / 空 / 空格 = 自动，不告警', () => {
  const r = validateDeviceBinding({ 'llamacpp-vulkan': 'AUTO', 'llamacpp-rocm': '  ', 'llamacpp-cuda': '', strata: '' })
  assert.deepEqual(r.value, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': '', strata: '' })
  assert.deepEqual(r.warnings, [])
})

test('跨后端的设备号被拒绝并告警（给 Vulkan 填 CUDA0）', () => {
  const r = validateDeviceBinding({ 'llamacpp-vulkan': 'CUDA0', 'llamacpp-cuda': 'Vulkan1' })
  assert.equal(r.value['llamacpp-vulkan'], '')
  assert.equal(r.value['llamacpp-cuda'], '')
  assert.equal(r.warnings.length, 2)
  assert.match(r.warnings[0], /deviceBinding\.llamacpp-vulkan/)
  assert.match(r.warnings[0], /Vulkan0/)
})

test('垃圾输入 / 超长 / 非字符串不炸，且不会写进配置', () => {
  const r = validateDeviceBinding({
    'llamacpp-vulkan': { evil: true },
    'llamacpp-rocm': 'ROCm' + '9'.repeat(40),
    'llamacpp-cuda': 'CUDA-1',
  })
  assert.deepEqual(r.value, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': '', strata: '' })
  assert.equal(r.warnings.length, 3)
})

test('normalizeConfig 与 publicConfig 都带上 deviceBinding（空默认也给形状）', () => {
  const norm = normalizeConfig({ schema: 2, dataRoot: 'D:\\d', deviceBinding: { 'llamacpp-cuda': 'cuda2' } })
  assert.deepEqual(norm.config.deviceBinding, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': 'CUDA2', strata: '' })
  const pub = publicConfig(norm.config)
  assert.deepEqual(pub.deviceBinding, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': 'CUDA2', strata: '' })
  const pubEmpty = publicConfig({ ...DEFAULTS })
  assert.deepEqual(pubEmpty.deviceBinding, { 'llamacpp-vulkan': '', 'llamacpp-rocm': '', 'llamacpp-cuda': '', strata: '' })
})

test('无效值只告警，不阻断其它字段的归一化', () => {
  const norm = normalizeConfig({ schema: 2, dataRoot: 'D:\\d', displayName: 'X', deviceBinding: { 'llamacpp-vulkan': 'VulkanX' } })
  assert.equal(norm.config.displayName, 'X')
  assert.equal(norm.config.deviceBinding['llamacpp-vulkan'], '')
  assert.ok(norm.warnings.some((w) => /deviceBinding\.llamacpp-vulkan/.test(w)))
})

/* ===== 1.9.80：Strata 绑定的设备号形态是物理卡序号 =====
 *
 * 之前 DEVICE_ID_PATTERNS 里没有 strata 条目，而 DEVICE_BINDING_BACKENDS 里有它：
 * 只要值非空、且短于 32 字符，就会在 `rule.re` 上抛 TypeError ——
 * 面板里给 Strata 选一张卡再保存直接 500（旧版下拉存的是 30 多字的整串文案，
 * 正好被长度判断挡掉，所以这个崩溃一直没被测到）。
 */
test('1.9.80：Strata 存物理卡序号，不再抛 TypeError', () => {
  const r = validateDeviceBinding({ strata: '0' })
  assert.equal(r.value.strata, '0')
  assert.deepEqual(r.warnings, [])
  assert.equal(validateDeviceBinding({ strata: ' 12 ' }).value.strata, '12')
  // 前导零归一：00 → 0，别把序号当字符串原样塞给 --gpu
  assert.equal(validateDeviceBinding({ strata: '00' }).value.strata, '0')
})

test('1.9.80：Strata 绑定给错形态只告警，不阻断其它字段', () => {
  const bad = validateDeviceBinding({ strata: 'Vulkan0', 'llamacpp-cuda': 'cuda1' })
  assert.equal(bad.value.strata, '')
  assert.equal(bad.value['llamacpp-cuda'], 'CUDA1', '一个字段错不能连累其它后端')
  assert.match(bad.warnings[0], /deviceBinding\.strata/)
  assert.match(bad.warnings[0], /物理卡序号/)
  // 旧版下拉把整串选项文案（超过 32 字符）写回来：同样只告警
  const legacy = validateDeviceBinding({ strata: '0 AMD Radeon RX 9070 XT 16G · ECC OFF' })
  assert.equal(legacy.value.strata, '')
  assert.equal(legacy.warnings.length, 1)
})

test('1.9.80：normalizeConfig 收下 strata 序号并透传到 publicConfig', () => {
  const norm = normalizeConfig({ schema: 2, dataRoot: 'D:\\d', deviceBinding: { strata: '1' } })
  assert.equal(norm.config.deviceBinding.strata, '1')
  assert.equal(publicConfig(norm.config).deviceBinding.strata, '1')
})
