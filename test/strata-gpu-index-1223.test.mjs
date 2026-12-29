import test from 'node:test'
import assert from 'node:assert/strict'
import { strataVendorGpuIndex } from '../lib/strata-service.mjs'

const DUAL_GPUS = [
  { vendor: 'amd', name: 'AMD Radeon RX 9070 XT 16G', virtual: false },
  { vendor: 'nvidia', name: 'NVIDIA Tesla T10 16G', virtual: false },
]

test('跨厂商物理下标映射为 Strata 厂商内下标（AMD=0, NVIDIA=1）', () => {
  assert.equal(strataVendorGpuIndex('1', 'strata-cuda', DUAL_GPUS), '0', 'NVIDIA 在物理列表第 1 位，但 CUDA 下是 GPU 0')
  assert.equal(strataVendorGpuIndex('0', 'strata-hip', DUAL_GPUS), '0', 'AMD 在物理列表第 0 位，HIP 下也是 GPU 0')
})

test('多张同厂商显卡按同厂商顺序编号', () => {
  const gpus = [
    { vendor: 'amd', name: 'RX 9070 XT', virtual: false },
    { vendor: 'nvidia', name: 'RTX 4090', virtual: false },
    { vendor: 'nvidia', name: 'Tesla T10', virtual: false },
  ]
  assert.equal(strataVendorGpuIndex('1', 'strata-cuda', gpus), '0')
  assert.equal(strataVendorGpuIndex('2', 'strata-cuda', gpus), '1')
})

test('单张目标厂商显卡但传入旧下标时兜底为 0；无硬件列表时保持原值', () => {
  assert.equal(strataVendorGpuIndex('0', 'strata-cuda', DUAL_GPUS), '0')
  assert.equal(strataVendorGpuIndex('1', 'strata-cuda', []), '1')
  assert.equal(strataVendorGpuIndex('', 'strata-cuda', DUAL_GPUS), '')
})
