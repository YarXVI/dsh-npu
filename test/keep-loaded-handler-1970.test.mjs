/**
 * 1.9.70：从 index.js 抠出真实的 setSlotKeep 实现，验证「常驻」开关的落盘与容量校验。
 * 范式与 slot-preset-runtime-1952.test.mjs 一致：不做源码正则，跑真实实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SRC = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

function extractSetSlotKeep() {
  const marker = 'setSlotKeep: async (body) => {'
  const start = SRC.indexOf(marker)
  assert.ok(start >= 0, 'index.js 里应有 setSlotKeep 实现')
  // 结束位置：下一个同级 handler（mailbox 段前的注释）或 removeSlot 之流
  const endMark = SRC.indexOf('    /* ------------------------------------------------------------------', start)
  assert.ok(endMark > start, '应能找到结束位置')
  const inner = SRC.slice(start + marker.length, endMark)
  // 该 handler 的结尾是 `}\n    },`（函数体右括号 + 对象成员逗号）。
  // 直接拼回箭头函数即可，只需去掉最后那个成员逗号，不能再补一对 `{}`（否则会多出一层）。
  return '(async (body) => {' + inner.trimEnd().replace(/,$/, '') + ')'
}

function makeRunner(initial) {
  const saved = { slots: JSON.parse(JSON.stringify(initial)), routerMaxModels: undefined, pinned: {} }
  const ctx = {
    ApiError: class ApiError extends Error {
      constructor(code, msg) { super(msg); this.status = code }
    },
    cfg: () => saved,
    saveConfig: (c) => { saved.slots = c.slots; saved._saved = true },
    invalidateRuntimeCache: () => { saved._invalidated = true },
    publicConfig: () => ({ ok: true }),
    providerMgr: { models: () => [] },
    store: { revision: () => 'rev-1' },
    configFile: 'x.json',
    version: '1.9.70',
    log: () => {},
    structuredClone,
    console,
  }
  // extractSetSlotKeep() 已经返回完整的 `(async (body) => {...})` 表达式，不能再套一层
  const fn = vm.runInNewContext(extractSetSlotKeep(), ctx)
  return { fn, saved }
}

const slot = (id, extra) => ({ id, backend: 'llamacpp-vulkan', model: `D:/m/${id}.gguf`, enabled: true, keepLoaded: false, ...(extra || {}) })

test('1.9.70 真实实现：打开常驻 → 落盘 keepLoaded:true，返回 rev 与 config', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  const r = await fn({ id: 'a', on: true })
  assert.equal(r.ok, true)
  assert.equal(r.id, 'a')
  assert.equal(r.keepLoaded, true)
  assert.equal(r.rev, 'rev-1')
  assert.equal(saved.slots[0].keepLoaded, true)
  assert.equal(saved._invalidated, true, '改完配置必须让运行时缓存失效')
})

test('1.9.70 真实实现：关闭常驻 → keepLoaded:false（且不动进程）', async () => {
  const { fn, saved } = makeRunner([slot('a', { keepLoaded: true })])
  const r = await fn({ id: 'a', on: false })
  assert.equal(r.keepLoaded, false)
  assert.equal(saved.slots[0].keepLoaded, false)
})

test('1.9.70 真实实现：on 不是布尔 → 400（不给 truthy 值开后门）', async () => {
  const { fn } = makeRunner([slot('a')])
  await assert.rejects(fn({ id: 'a', on: 1 }), /on 必须是布尔值/)
  await assert.rejects(fn({ id: 'a' }), /on 必须是布尔值/)
})

test('1.9.70 真实实现：未知槽位 → 404；缺 id → 400', async () => {
  const { fn } = makeRunner([slot('a')])
  await assert.rejects(fn({ id: 'nope', on: true }), /没有这个槽位/)
  await assert.rejects(fn({ on: true }), /请指定要设置常驻的槽位 id/)
})

test('1.9.70 真实实现：同框架常驻数超过 routerMaxModels → 409 且给出具体数字', async () => {
  const { fn, saved } = makeRunner([
    slot('a', { keepLoaded: true }),
    slot('b'),
    slot('c'),
  ])
  saved.routerMaxModels = 2
  // 已有 1 个常驻，再设 1 个 = 2 个，刚好等于上限 → 允许（否则会把合法的上限内配置误拒）
  const r2 = await fn({ id: 'b', on: true })
  assert.equal(r2.keepLoaded, true)
  // 再设第 3 个就超过上限 → 409，且必须说清具体数字与原因
  await assert.rejects(fn({ id: 'c', on: true }), (e) => {
    assert.equal(e.status, 409)
    assert.match(e.message, /最多同时驻留 2 个模型/)
    assert.match(e.message, /routerMaxModels/)
    return true
  })
  // 关掉一个常驻后名额释放，又能开
  await fn({ id: 'a', on: false })
  const r3 = await fn({ id: 'c', on: true })
  assert.equal(r3.keepLoaded, true)
})

test('1.9.70 真实实现：不同框架分别计数（vulkan 的常驻不该挤占 cuda 的名额）', async () => {
  const { fn, saved } = makeRunner([
    { id: 'v1', backend: 'llamacpp-vulkan', model: 'D:/m/v1.gguf', enabled: true, keepLoaded: true },
    { id: 'v2', backend: 'llamacpp-vulkan', model: 'D:/m/v2.gguf', enabled: true, keepLoaded: true },
    { id: 'c1', backend: 'llamacpp-cuda', model: 'D:/m/c1.gguf', enabled: true, keepLoaded: false },
  ])
  saved.routerMaxModels = 2
  const r = await fn({ id: 'c1', on: true })
  assert.equal(r.keepLoaded, true, 'cuda 第一个常驻不该被 vulkan 的常驻数挡住')
})
