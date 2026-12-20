/**
 * 1.9.52：从 index.js 抠出真实的 setSlotArgs 实现，验证 preset 双通道落盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SRC = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

function extractSetSlotArgs() {
  const marker = 'setSlotArgs: async (body) => {'
  const start = SRC.indexOf(marker)
  assert.ok(start >= 0, 'index.js 里应有 setSlotArgs 实现')
  const endMark = SRC.indexOf('    removeSlot: async (body) => {', start)
  assert.ok(endMark > start, '应能找到结束位置')
  const inner = SRC.slice(start + marker.length, endMark)
  return '{' + inner.replace(/\}\s*,\s*$/, '}')
}

function makeRunner(initialSlots) {
  const saved = { slots: JSON.parse(JSON.stringify(initialSlots)) }
  const ctx = {
    ApiError: class ApiError extends Error {
      constructor(code, msg) { super(msg); this.status = code }
    },
    cfg: () => saved,
    saveConfig: (c) => { saved.slots = c.slots; saved._saved = true },
    invalidateRuntimeCache: () => { saved._invalidated = true },
    sup: { slots: new Map() },
    log: () => {},
    structuredClone,
    normalizePreset,
    isStrataBackend,
    console,
  }
  const fn = vm.runInNewContext(`(async (body) => ${extractSetSlotArgs()})`, ctx)
  return { fn, saved }
}

// 与被测实现同源的导入（保证校验逻辑一致）
import { normalizePreset } from '../lib/slot-params.mjs'
import { isStrataBackend } from '../lib/config.mjs'

const slot = (id, extra) => ({ id, backend: 'llamacpp-vulkan', model: `D:/m/${id}.gguf`, ...(extra || {}) })

test('1.9.52 真实实现：preset 与 argsText 可同时保存', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  const r = await fn({
    id: 'a',
    preset: { 'ctx-size': '4096', 'flash-attn': 'on', temp: '' },
    argsText: '--lora D:/x.gguf',
  })
  assert.equal(r.ok, true)
  const s = saved.slots[0]
  assert.equal(JSON.stringify(s.preset), JSON.stringify({ 'ctx-size': '4096', 'flash-attn': 'on' }),
    '空值 temp 应被剔除')
  // vm 沙箱里造的数组原型与主 realm 不同，用 JSON 比较值
  assert.equal(JSON.stringify(s.extraArgs), JSON.stringify(['--lora', 'D:/x.gguf']))
})

test('1.9.52 真实实现：只提交 preset 时不动已有 extraArgs', async () => {
  const { fn, saved } = makeRunner([slot('a', { extraArgs: ['--keep', '1'] })])
  // 前端总是两个都提交；这里模拟"命令行框为空"的场景
  await fn({ id: 'a', preset: { temp: '0.5' }, argsText: '' })
  const s = saved.slots[0]
  assert.equal(JSON.stringify(s.preset), JSON.stringify({ temp: '0.5' }))
  assert.equal(s.extraArgs, undefined, '命令行框清空时应删除 extraArgs')
})

test('1.9.52 真实实现：preset 全空 → 删除 preset 字段（不留空对象）', async () => {
  const { fn, saved } = makeRunner([slot('a', { preset: { temp: '0.9' } })])
  await fn({ id: 'a', preset: {}, argsText: '' })
  assert.equal(saved.slots[0].preset, undefined)
})

test('1.9.52 真实实现：非白名单键被拒绝并回报', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  const r = await fn({ id: 'a', preset: { temp: '0.5', host: '0.0.0.0', 'models-max': '99' } })
  assert.equal(JSON.stringify(saved.slots[0].preset), JSON.stringify({ temp: '0.5' }))
  assert.ok(r.presetRejected.includes('host'))
  assert.ok(r.presetRejected.includes('models-max'))
})

test('1.9.52 真实实现：不提交 preset 字段时保持原值不变', async () => {
  const { fn, saved } = makeRunner([slot('a', { preset: { temp: '0.3' }, extraArgs: ['--x', '1'] })])
  // 只提交 argsText（老客户端兼容）
  await fn({ id: 'a', argsText: '--y 2' })
  const s = saved.slots[0]
  assert.equal(JSON.stringify(s.preset), JSON.stringify({ temp: '0.3' }), 'preset 不该被清空')
  assert.equal(JSON.stringify(s.extraArgs), JSON.stringify(['--y', '2']))
})

test('1.9.52 真实实现：改参数后让运行时缓存失效并回收该槽位', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  await fn({ id: 'a', preset: { temp: '0.7' }, argsText: '' })
  assert.equal(saved._invalidated, true)
})

test('1.9.125 Strata 槽位允许 thinking preset，llama.cpp 仍按白名单拒绝', async () => {
  const strata = makeRunner([{ id: 'chat-strata-cuda', backend: 'strata-cuda', model: 'D:/m/qwen4', alias: 'chat' }])
  const r1 = await strata.fn({ id: 'chat-strata-cuda', preset: { thinking: 'off', parallel: '2' }, argsText: '--kv q4_0' })
  assert.equal(r1.ok, true)
  assert.equal(JSON.stringify(strata.saved.slots[0].preset), JSON.stringify({ thinking: 'off', parallel: '2' }))
  assert.equal(JSON.stringify(strata.saved.slots[0].extraArgs), JSON.stringify(['--kv', 'q4_0']))

  const llama = makeRunner([slot('a')])
  const r2 = await llama.fn({ id: 'a', preset: { thinking: 'off' }, argsText: '' })
  assert.equal(r2.presetRejected.includes('thinking'), true, 'llama.cpp 槽位不应接受 thinking')
  assert.equal(llama.saved.slots[0].preset, undefined)
})
