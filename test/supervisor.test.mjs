import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const definition = (extra = {}) => ({ id: 'one', model: 'one-model', ...extra })
const supervisor = (extra = {}) => new NpuSupervisor({ exePath: 'mock-only', slots: [definition()], ...extra })
function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
function exchange({ method = 'POST', url = '/v1/chat/completions' } = {}) {
  const req = Object.assign(new EventEmitter(), { method, url, headers: {}, aborted: false })
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableFinished: false, headersSent: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; this.headersSent = true },
    end(data) {
      this.body = data; this.writableEnded = true; this.writableFinished = true; this.emit('finish')
    },
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
  })
  return { req, res }
}
const bodyChunks = (body = { model: 'one-model' }) => [Buffer.from(JSON.stringify(body))]
function mockSpawn(t) {
  const calls = []
  t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    const proc = Object.assign(new EventEmitter(), { exitCode: 0 })
    calls.push({ exe, args, options, proc })
    return proc
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return calls
}

test('withExclusive 同步挡新请求，等待全局 busy 后执行回调', async () => {
  const sup = supervisor()
  sup.beginBusy()
  let called = false
  const operation = sup.withExclusive(async () => { called = true })
  assert.equal(sup.switching, true)
  assert.equal(called, false)
  await assert.rejects(sup.ensure('one'), { status: 503 })
  await assert.rejects(sup.withExclusive(() => {}), { status: 409 })
  sup.endBusy()
  await operation
  assert.equal(called, true)
  assert.equal(sup.switching, false)
})

test('exclusive 超时409保留引擎，同时等待槽位busy和starting', async () => {
  for (const field of ['busy', 'starting']) {
    const sup = supervisor()
    const slot = sup.slots.get('one')
    const proc = { marker: '原引擎' }
    slot.proc = proc
    slot.ready = true
    slot[field] = field === 'busy' ? 1 : Promise.resolve()
    await assert.rejects(sup.withExclusive(() => assert.fail('不应执行'), { timeoutMs: 0 }), { status: 409 })
    assert.equal(slot.proc, proc)
    assert.equal(slot.ready, true)
    assert.equal(sup.switching, false)
  }
})

test('只有exclusive回调上下文可internal ensure，外部与遗留异步上下文不得绕锁', async () => {
  const sup = supervisor({ runtimeEnabled: false })
  sup.slots.get('one').ready = true
  await assert.rejects(sup.ensure('one', { internal: true }), { status: 503 })
  const entered = deferred()
  const finish = deferred()
  const late = deferred()
  let lateEnsure
  const operation = sup.withExclusive(async () => {
    await sup.ensure('one', { internal: true })
    lateEnsure = late.promise.then(() => sup.ensure('one', { internal: true }))
    entered.resolve()
    await finish.promise
  })
  await entered.promise
  await assert.rejects(sup.ensure('one', { internal: true }), { status: 503 })
  finish.resolve()
  await operation
  late.resolve()
  await assert.rejects(lateEnsure, { status: 503 })
})

test('exclusive回调失败后锁释放，runtimeEnabled=false阻止外部加载和推理', async () => {
  const sup = supervisor({ runtimeEnabled: false })
  await assert.rejects(sup.withExclusive(() => { throw new Error('测试错误') }), /测试错误/)
  assert.equal(sup.switching, false)
  tNoSpawn(sup)
  await assert.rejects(sup.ensure('one'), { status: 503 })
  const { req, res } = exchange()
  await sup._handleBody(req, res, req.url, bodyChunks())
  assert.equal(res.statusCode, 503)
  assert.equal(sup.busyGlobal, 0)
})

function tNoSpawn(sup) {
  sup._spawn = async () => assert.fail('不允许启动真实模型')
}

test('ensure在beforeEnsure之前登记starting，同槽位并发共享启动', async () => {
  const gate = deferred()
  let beforeCalls = 0
  let spawnCalls = 0
  const sup = supervisor({ beforeEnsure: async (slot) => {
    beforeCalls++
    assert.ok(slot.starting)
    await gate.promise
  } })
  sup._spawn = async (slot) => { spawnCalls++; slot.ready = true; return slot }
  const first = sup.ensure('one')
  const second = sup.ensure('one')
  assert.equal(first, second)
  assert.ok(sup.slots.get('one').starting)
  await Promise.resolve()
  gate.resolve()
  await first
  assert.equal(beforeCalls, 1)
  assert.equal(spawnCalls, 1)
  assert.equal(sup.slots.get('one').starting, null)
})

test('killAll在beforeEnsure或复用probe期间取消启动，不可恢复旧槽位', async () => {
  for (const stage of ['beforeEnsure', 'probe']) {
    const gate = deferred()
    const entered = deferred()
    const sup = supervisor({ slots: [definition({ reusePort: 12345 })] })
    const wait = async () => { entered.resolve(); await gate.promise; return true }
    if (stage === 'beforeEnsure') sup.opts.beforeEnsure = wait
    else sup._probe = wait
    tNoSpawn(sup)
    const starting = sup.ensure('one')
    await entered.promise
    sup.killAll()
    gate.resolve()
    await assert.rejects(starting, { status: 503 })
    const slot = sup.slots.get('one')
    assert.equal(slot.ready, false)
    assert.equal(slot.port, 0)
    assert.equal(slot.starting, null)
  }
})

test('updateSlots只保留相同启动签名，启动字段改变或disabled取消旧启动', () => {
  const sup = supervisor()
  const first = sup.slots.get('one')
  first.ready = true
  first.port = 12345
  sup.updateSlots([definition({ name: '新显示名', idleSec: 5 })])
  assert.equal(sup.slots.get('one'), first)
  assert.equal(first.ready, true)
  assert.equal(first.idleSec, 5)
  for (const change of [
    { model: 'other' }, { backend: 'llamacpp-vulkan' }, { args: ['-m', '{model}'] },
    { contextWindow: 2048 }, { extraArgs: ['--threads', '2'] }, { exePath: 'other.exe' },
    { env: { TEST: '1' } }, { cwd: 'D:/mock' }
  ]) {
    const previous = sup.slots.get('one')
    sup.updateSlots([definition(change)])
    assert.notEqual(sup.slots.get('one'), previous)
    assert.equal(previous.ready, false)
  }
  sup.updateSlots([definition()])
  const slot = sup.slots.get('one')
  slot.ready = true
  sup.updateSlots([definition({ enabled: false })])
  assert.equal(slot.ready, false)
  assert.equal(sup._pickSlot({ model: 'one-model' }), null)
  sup.updateSlots([])
  assert.equal(sup.slots.size, 0)
})

test('disabled槽位无法ensure，未知模型不fallback到第一槽位', async () => {
  const sup = supervisor({ slots: [definition({ enabled: false }), definition({ id: 'two', model: 'two-model' })] })
  tNoSpawn(sup)
  await assert.rejects(sup.ensure('one'), { status: 503 })
  assert.equal(sup._pickSlot({ model: 'unknown' }), null)
  assert.equal(sup._pickSlot({}), null)
  assert.equal(sup._pickSlot({ model: 'two-model' }).id, 'two')
})

test('_spawn使用槽位env/cwd与loopback默认参数，旧proc exit不清理新proc', async (t) => {
  const calls = mockSpawn(t)
  const sup = supervisor({
    env: { BASE: 'base' }, envForSlot: () => ({ EXTRA: 'hook' }),
    cwdForSlot: () => 'D:/mock-cwd', exeForSlot: () => 'mock-slot.exe',
    slots: [definition({ env: { SLOT: 'slot' }, contextWindow: 2048 })]
  })
  sup._probe = async () => true
  const slot = sup.slots.get('one')
  await sup._spawn(slot)
  assert.equal(calls[0].exe, 'mock-slot.exe')
  assert.ok(calls[0].args.includes('127.0.0.1'))
  assert.ok(calls[0].args.includes('2048'))
  assert.equal(calls[0].options.cwd, 'D:/mock-cwd')
  assert.equal(calls[0].options.env.BASE, 'base')
  assert.equal(calls[0].options.env.SLOT, 'slot')
  assert.equal(calls[0].options.env.EXTRA, 'hook')
  sup._kill(slot)
  await sup._spawn(slot)
  const second = slot.proc
  calls[0].proc.emit('exit', 0, null)
  assert.equal(slot.proc, second)
  assert.equal(slot.ready, true)
})

test('_spawn在freePort之后重新检查disposed/generation且不执行进程', async (t) => {
  const calls = mockSpawn(t)
  for (const invalidate of [(sup) => { sup.disposed = true }, (sup) => sup.killAll()]) {
    const sup = supervisor()
    const operation = sup._spawn(sup.slots.get('one'))
    invalidate(sup)
    await assert.rejects(operation, { status: 503 })
  }
  assert.equal(calls.length, 0)
})

test('最终启动参数禁止non-loopback host，包括extraArgs覆盖', async (t) => {
  const calls = mockSpawn(t)
  for (const extraArgs of [['--host', '0.0.0.0'], ['--host=192.168.1.5'], ['--host', 'example.test'], ['--host']]) {
    const sup = supervisor({ slots: [definition({ extraArgs })] })
    await assert.rejects(sup._spawn(sup.slots.get('one')), { status: 400 })
  }
  assert.equal(calls.length, 0)
})

test('_probe只接受非空OpenAI模型列表及精确id或文件basename', async (t) => {
  let data = { data: [] }
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(data), { status: 200 }))
  const sup = supervisor()
  assert.equal(await sup._probe(1), false)
  for (const id of ['one-model-extra', 'other-one-model']) {
    data = { data: [{ id }] }
    assert.equal(await sup._probe(1, 'one-model'), false)
  }
  data = { data: [{ id: 'D:\\mods\\one.gguf' }] }
  assert.equal(await sup._probe(1, '/models/one.gguf'), true)
  data = { data: [{ id: 'one-model' }] }
  assert.equal(await sup._probe(1, 'one-model'), true)
  data = { data: [null, {}, { id: 1 }] }
  assert.equal(await sup._probe(1), false)
})

test('路由白名单拒绝未知/v1、错误method和非法JSON且不拉模型', async () => {
  const sup = supervisor({ slots: [definition(), definition({ id: 'two', model: 'two-model', enabled: false })] })
  let hybrids = 0
  sup.opts.tryHybrid = async () => { hybrids++; return false }
  tNoSpawn(sup)
  for (const [url, method, chunks, expected] of [
    // 1.6.2：/v1 现在是自述页（GET 200），非 GET 走 405 而不是 404
    ['/v1', 'POST', bodyChunks(), 405], ['/v1/images/generations', 'POST', bodyChunks(), 404],
    ['/v1/chat/completions', 'GET', [], 405], ['/v1/models', 'POST', bodyChunks(), 405],
    ['/v1/chat/completions', 'POST', [Buffer.from('{')], 400],
    ['/v1/completions', 'POST', [Buffer.from('[]')], 400],
    ['/v1/embeddings', 'POST', bodyChunks({}), 400]
  ]) {
    const { req, res } = exchange({ url, method })
    await sup._handleBody(req, res, url, chunks)
    assert.equal(res.statusCode, expected)
  }
  const { req, res } = exchange({ url: '/v1/models', method: 'GET' })
  await sup._handleBody(req, res, req.url, [])
  assert.deepEqual(JSON.parse(res.body).data.map((m) => m.id), ['one-model'])
  // 1.6.2：GET /v1 与 /v1/ 返回自述 JSON（端口探活不再 404/403）
  for (const url of ['/v1', '/v1/']) {
    const ex = exchange({ url, method: 'GET' })
    await sup._handleBody(ex.req, ex.res, url, [])
    assert.equal(ex.res.statusCode, 200, url)
    const body = JSON.parse(ex.res.body)
    assert.equal(body.service, 'dsh-npu', url)
    assert.match(String(body.endpoints && body.endpoints.chat), /\/v1\/chat\/completions/, url)
  }
  assert.equal(hybrids, 0)
})

test('_forward在ensure前记busy，客户端close取消等待且finally释放', async (t) => {
  const sup = supervisor()
  const gate = deferred()
  let upstreams = 0
  sup.ensure = async (id) => {
    assert.equal(id, 'one')
    assert.equal(sup.busyGlobal, 1)
    assert.equal(sup.slots.get('one').busy, 1)
    await gate.promise
  }
  t.mock.method(http, 'request', () => { upstreams++; assert.fail('客户端已关闭不应发送上游请求') })
  const { req, res } = exchange()
  const operation = sup._forward(req, res, { model: 'one-model' }, bodyChunks())
  res.destroy()
  await operation
  assert.equal(req.npuSignal.aborted, true)
  assert.equal(sup.slots.get('one').busy, 0)
  assert.equal(sup.busyGlobal, 0)
  gate.resolve()
  assert.equal(upstreams, 0)
})

test('_forward在客户端close时销毁上游，失败响应结束后释放busy', async (t) => {
  for (const failure of [false, true]) {
    const sup = supervisor()
    sup.slots.get('one').ready = true
    sup.slots.get('one').port = 12345
    let destroyed = false
    const sent = deferred()
    const upstream = Object.assign(new EventEmitter(), {
      destroy() { destroyed = true },
      end() { sent.resolve(); if (failure) queueMicrotask(() => this.emit('error', new Error('mock failure'))) }
    })
    t.mock.method(http, 'request', () => upstream)
    const { req, res } = exchange()
    const operation = sup._forward(req, res, { model: 'one-model' }, bodyChunks())
    await sent.promise
    if (!failure) res.destroy()
    await operation
    if (failure) assert.equal(res.statusCode, 502)
    else assert.equal(destroyed, true)
    assert.equal(sup.busyGlobal, 0)
    assert.equal(sup.slots.get('one').busy, 0)
    t.mock.restoreAll()
  }
})

test('hybrid客户端断开后仍等待钩子清理，exclusive不能提前回收', async () => {
  const entered = deferred()
  const gate = deferred()
  const sup = supervisor({ tryHybrid: async (req) => {
    entered.resolve()
    await gate.promise
    assert.equal(req.npuSignal.aborted, true)
    return true
  } })
  const { req, res } = exchange()
  const request = sup._handleBody(req, res, req.url, bodyChunks())
  await entered.promise
  res.destroy()
  assert.equal(sup.busyGlobal, 1)
  await assert.rejects(sup.withExclusive(() => assert.fail('不应提前回收'), { timeoutMs: 0 }), { status: 409 })
  gate.resolve()
  await request
  assert.equal(sup.busyGlobal, 0)
  await sup.withExclusive(() => {})
})

test('空闲回收忽略starting、busy、external以及exclusive操作', () => {
  const sup = supervisor()
  const slot = sup.slots.get('one')
  slot.proc = { exitCode: 0 }
  slot.ready = true
  slot.lastUsed = 0
  for (const update of [{ busy: 1 }, { external: true }, { ready: false }]) {
    Object.assign(slot, { busy: 0, external: false, ready: true }, update)
    sup._sweepIdle()
    assert.ok(slot.proc)
  }
  Object.assign(slot, { busy: 0, external: false, ready: true })
  sup.switching = true
  sup._sweepIdle()
  assert.ok(slot.proc)
  sup.switching = false
  sup._sweepIdle()
  assert.equal(slot.proc, null)
})

test('dispose幂等并阻止后续ensure与start', async () => {
  const sup = supervisor()
  const first = sup.dispose()
  assert.equal(sup.dispose(), first)
  await first
  await assert.rejects(sup.ensure('one'), { status: 503 })
  await assert.rejects(sup.start(), /disposed/)
})
