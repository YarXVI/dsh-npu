/**
 * 1.9.44 修 D-5：双显卡机器上 ROCm 被完全吞掉
 *
 * 真实故障（本机 2026-11-05，AMD RX 9070 XT + NVIDIA Tesla T4）：
 *
 *   planBackends() 只取「厂商排名最高」的那一块卡：
 *     rank = { nvidia: 0, amd: 1, ... }  → 永远先选 NVIDIA
 *   然后 `if (gpu.vendor === 'nvidia') push(cuda) else if (amd) push(rocm)`
 *
 *   于是双卡机器上：
 *     plan = [llamacpp-cuda, llamacpp-vulkan]      ← ROCm 一次都不出现
 *   哪怕 AMD 卡完全可用、ROCm 运行时也装好了。
 *
 *   实测确认：ROCm 后端能识别 ROCm0 并跑出 145 t/s，
 *   但面板的推荐列表里根本没有这个选项，用户不会想到去装它。
 *
 * 修法：遍历所有真实显卡——有 NVIDIA 就推 CUDA，有 AMD 就推 ROCm，
 * 而不是只判断选出来的那一块。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { planBackends } from '../lib/policy.mjs'

const gpu = (name, vendor, vramMB = 16384) => ({ name, vendor, virtual: false, vramMB })
const hw = (gpus) => ({ gpus, npus: [], available: true })

const ids = (plan) => plan.map((p) => p.id)

test('D-5：双显卡（AMD + NVIDIA）必须同时推荐 CUDA 和 ROCm', () => {
  const plan = planBackends(hw([
    gpu('AMD Radeon RX 9070 XT', 'amd'),
    gpu('NVIDIA Tesla T4', 'nvidia'),
  ]))
  assert.ok(ids(plan).includes('llamacpp-cuda'), '有 NVIDIA 卡就该推 CUDA')
  assert.ok(ids(plan).includes('llamacpp-rocm'),
    '有 AMD 卡就该推 ROCm —— 修复前这里恒为 false，双卡机器永远看不到 ROCm 选项')
  assert.equal(ids(plan)[ids(plan).length - 1], 'llamacpp-vulkan', 'Vulkan 必须仍是最后的兜底')
})

test('D-5：NVIDIA 在前、AMD 在后时也不能漏掉 ROCm', () => {
  // 数组顺序不该影响结论
  const plan = planBackends(hw([
    gpu('NVIDIA RTX 4090', 'nvidia'),
    gpu('AMD Radeon RX 7900 XTX', 'amd'),
  ]))
  assert.ok(ids(plan).includes('llamacpp-cuda'))
  assert.ok(ids(plan).includes('llamacpp-rocm'))
})

test('D-5：只有 AMD 卡——只推 ROCm，不推 CUDA', () => {
  const plan = planBackends(hw([gpu('AMD Radeon RX 9070 XT', 'amd')]))
  assert.deepEqual(ids(plan), ['llamacpp-rocm', 'llamacpp-vulkan'])
})

test('D-5：只有 NVIDIA 卡——只推 CUDA，不推 ROCm', () => {
  const plan = planBackends(hw([gpu('NVIDIA RTX 4090', 'nvidia')]))
  assert.deepEqual(ids(plan), ['llamacpp-cuda', 'llamacpp-vulkan'])
})

test('D-5：无显卡时只有 Vulkan 兜底', () => {
  const plan = planBackends(hw([]))
  assert.deepEqual(ids(plan), ['llamacpp-vulkan'])
  assert.match(plan[0].reason, /没认出显卡/)
})

test('D-5：虚拟显卡不参与推荐', () => {
  const plan = planBackends(hw([
    { name: 'Microsoft Basic Render Driver', vendor: 'amd', virtual: true, vramMB: 0 },
  ]))
  assert.deepEqual(ids(plan), ['llamacpp-vulkan'],
    '虚拟卡不该触发 ROCm 推荐')
})

test('D-5：Intel 卡不触发 CUDA/ROCm，只走 Vulkan 兜底', () => {
  const plan = planBackends(hw([gpu('Intel Arc A770', 'intel')]))
  assert.deepEqual(ids(plan), ['llamacpp-vulkan'])
})
