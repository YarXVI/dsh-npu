/**
 * 框架能力边界（1.9.22）
 *
 * 现实约束（实测，不是偷懒）：
 *   - llama.cpp 有 router 模式（--models-preset），一个进程管多个模型；
 *   - FastFlowLM 是 `flm serve <model_tag>`，一次一个模型，没有目录/preset 模式；
 *   - AMD OGA 一个 hybrid 模型包就是一个 ONNX 目录，同样只能加载一个。
 *
 * 这些是**二进制能力边界**，面板必须如实反映：选 flm/OGA 时只能有一个模型槽。
 * 判定集中在 lib/capability.mjs，前后端共用，避免两边漂移。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  supportsMultiModel,
  singleModelReason,
  maxSlotsFor,
  capabilityMatrix,
  slotQuota,
} from '../lib/capability.mjs'

test('能力检测：llama.cpp 系都支持多模型', () => {
  for (const b of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'llamacpp']) {
    assert.equal(supportsMultiModel(b), true, b + ' 应支持多模型')
  }
})

test('能力检测：flm 与 amd-hybrid 只支持单模型', () => {
  for (const b of ['flm', 'amd-hybrid']) {
    assert.equal(supportsMultiModel(b), false, b + ' 不应支持多模型')
    assert.equal(maxSlotsFor(b), 1, b + ' 上限应为 1')
  }
})

test('能力检测：未知/空框架按不支持多模型处理（保守）', () => {
  for (const b of ['', null, undefined, 'something-new']) {
    assert.equal(supportsMultiModel(b), false, String(b) + ' 应保守判定为不支持')
  }
})

test('能力检测：用 startsWith 判据，新 llama.cpp 后端自动支持（无需改这里）', () => {
  // 以后可能加 SYCL / HIP 等新后端，能力与后端名无关，与「是不是 llama.cpp」有关
  assert.equal(supportsMultiModel('llamacpp-sycl'), true)
  assert.equal(supportsMultiModel('llamacpp-未来后端'), true)
})

test('单模型原因：flm 与 OGA 的原因要具体，不能只说「不支持」', () => {
  const flm = singleModelReason('flm')
  assert.match(flm, /flm serve/, 'flm 的原因要提到它的实际命令形态')
  assert.match(flm, /一次只能服务一个模型|一次只能/, '要说明一次只能一个')

  const oga = singleModelReason('amd-hybrid')
  assert.match(oga, /ONNX/, 'OGA 的原因要提到 ONNX 模型包')

  // llama.cpp 没有限制，原因应是空串
  assert.equal(singleModelReason('llamacpp-vulkan'), '')
})

test('能力矩阵：每个框架都有 id / multiModel / maxSlots / reason', () => {
  const m = capabilityMatrix()
  assert.ok(m.length >= 5, '应覆盖至少 5 个框架')
  for (const x of m) {
    assert.ok(typeof x.id === 'string' && x.id, 'id 必须是非空字符串')
    assert.equal(typeof x.multiModel, 'boolean')
    if (x.multiModel) {
      assert.equal(x.maxSlots, null, '多模型框架不设硬上限（由 --models-max 管）')
      assert.equal(x.reason, '', '多模型框架不该有「只能一个」的原因')
    } else {
      assert.equal(x.maxSlots, 1, '单模型框架上限必须是 1')
      assert.ok(x.reason.length > 10, '单模型框架必须给出可读原因')
    }
  }
})

test('配额：单模型框架已有 1 个槽位时判定为满', () => {
  const slots = [{ id: 'main', backend: 'flm' }]
  const q = slotQuota('flm', slots)
  assert.equal(q.full, true)
  assert.equal(q.count, 1)
  assert.equal(q.max, 1)
  assert.ok(q.reason.length > 0, '满时要给出原因')
})

test('配额：单模型框架没有槽位时不算满', () => {
  const q = slotQuota('flm', [{ id: 'a', backend: 'llamacpp-vulkan' }])
  assert.equal(q.full, false)
  assert.equal(q.count, 0)
})

test('配额：excludeId 让「替换自己」不被算作占用', () => {
  // 已经有 main(flm)，现在想编辑/替换它自己，不该因为「已满」被拒
  const slots = [{ id: 'main', backend: 'flm' }]
  const q = slotQuota('flm', slots, 'main')
  assert.equal(q.full, false, '排除自己后不该算满')
  assert.equal(q.count, 0)
})

test('配额：llama.cpp 不设上限，永远不满', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: 's' + i, backend: 'llamacpp-vulkan' }))
  const q = slotQuota('llamacpp-vulkan', many)
  assert.equal(q.full, false)
  assert.equal(q.max, null)
})
