/**
 * 1.8.0 多显卡「启动后核验实际落卡」的 supervisor 侧回归。
 *
 * 关键点：
 *   - 只有 llama.cpp 槽位才接 stderr（stdio 第三位 pipe），FLM 槽位保持 ignore（不改变 1.7 行为）；
 *   - 日志尾巴有上限，反复输出不会无限涨内存；
 *   - 解析函数由 index.js 注入（lib/devices.mjs），这里注入 fake，验证状态透传与失败隔离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { NpuSupervisor } from '../lib/supervisor.mjs'

function mockSpawn(t) {
  const calls = []
  t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    const proc = Object.assign(new EventEmitter(), { exitCode: 0, pid: 4242, stderr: new EventEmitter() })
    calls.push({ exe, args, options, proc })
    return proc
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return calls
}

function makeSupervisor(over = {}, slot = {}) {
  const sup = new NpuSupervisor({
    exePath: process.execPath,
    readyTimeoutSec: 2,
    slots: [{ id: 'one', model: 'm.gguf', backend: 'llamacpp-vulkan', ...slot }],
    ...over,
  })
  // 不走真实 HTTP 就绪探测
  sup._probe = async () => true
  return sup
}

test('llama.cpp 槽位只接 stderr；FLM 槽位保持 stdio ignore', async (t) => {
  const calls = mockSpawn(t)
  const sup = makeSupervisor()
  const slot = sup.slots.get('one')
  await sup._spawn(slot, slot.generation)
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'ignore', 'pipe'])

  const flmSup = new NpuSupervisor({ exePath: process.execPath, readyTimeoutSec: 2, slots: [{ id: 'f', model: 'x', backend: 'flm' }] })
  flmSup._probe = async () => true
  const fslot = flmSup.slots.get('f')
  await flmSup._spawn(fslot, fslot.generation)
  assert.deepEqual(calls.at(-1).options.stdio, ['ignore', 'ignore', 'ignore'], 'FLM 不接日志，保持 1.7 行为')
})

test('实际落卡：stderr 里的设备日志按版本号缓存解析，status().device 透传', async (t) => {
  const calls = mockSpawn(t)
  let parses = 0
  const sup = makeSupervisor({
    parseEvidence: (text) => {
      parses += 1
      const m = /using device (\w+)/.exec(text)
      return { backend: 'llamacpp-vulkan', deviceId: m ? m[1] : '', deviceName: m ? 'AMD Radeon RX 9070 XT' : '', onGpu: !/CPU/.test(text), offloaded: null, total: null, evidence: [] }
    },
  })
  const slot = sup.slots.get('one')
  await sup._spawn(slot, slot.generation)
  assert.equal(sup.status().slots[0].device, null, '还没日志时不该编造设备')

  calls[0].proc.stderr.emit('data', 'ggml_vulkan: 0 = AMD Radeon RX 9070 XT\nusing device Vulkan0: AMD Radeon RX 9070 XT\n')
  const device = sup.status().slots[0].device
  assert.equal(device.deviceId, 'Vulkan0')
  assert.equal(device.onGpu, true)

  // 轮询多次不重复解析（status 每 3 秒调一次）
  const before = parses
  sup.status(); sup.status()
  assert.equal(parses, before, '同一尾巴版本不应重复解析')

  // 新输出才重新解析
  calls[0].proc.stderr.emit('data', 'offloading 0 repeating layers to GPU\n')
  const again = sup.status().slots[0].device
  assert.equal(parses, before + 1)
  assert.ok(again, '新日志应重新解析')
})

test('日志尾巴有上限，不会无限增长', async (t) => {
  const calls = mockSpawn(t)
  const sup = makeSupervisor({ outputTailBytes: 1024, parseEvidence: () => ({ onGpu: null }) })
  const slot = sup.slots.get('one')
  await sup._spawn(slot, slot.generation)
  for (let i = 0; i < 50; i++) calls[0].proc.stderr.emit('data', 'x'.repeat(200))
  assert.ok(slot.outputTail.length <= 1024, '尾巴应被截断，实际 ' + slot.outputTail.length)
  assert.ok(slot.outputTail.endsWith('x'), '应保留最新一段')
})

test('解析函数抛错不影响状态查询（失败隔离）', async (t) => {
  const calls = mockSpawn(t)
  const sup = makeSupervisor({ parseEvidence: () => { throw new Error('boom') } })
  const slot = sup.slots.get('one')
  await sup._spawn(slot, slot.generation)
  calls[0].proc.stderr.emit('data', 'using device CUDA0\n')
  assert.equal(sup.status().slots[0].device, null)
})

test('captureDeviceOutput:false 可整体关掉日志采集（排查用）', async (t) => {
  const calls = mockSpawn(t)
  const sup = makeSupervisor({ captureDeviceOutput: false })
  const slot = sup.slots.get('one')
  await sup._spawn(slot, slot.generation)
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'ignore', 'ignore'])
  calls[0].proc.stderr.emit('data', 'using device CUDA0\n')
  assert.equal(sup.status().slots[0].device, null)
})
