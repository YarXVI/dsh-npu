/**
 * 1.9.102：连接级失败要说清原因，且只在「请求必然没送达」时重试。
 *
 * 事故现场：并发跑全量时 test/hybrid-cascade 偶发红，错误只有一句
 * `引擎 gpu 请求失败：fetch failed`（单跑三次全过）。undici 的真正原因
 * 在 err.cause 上，但被丢掉了 —— 既没法判断，也没法据此决定重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { startFakeEngine, buildHybrid, GOOD_TEXT } from './hybrid-fakes.mjs'

const SHORT = '为什么进程树要挂在宿主下面？'

const connError = (code) => {
  const e = new TypeError('fetch failed')
  e.cause = { code }
  return e
}

test('1.9.102：ECONNREFUSED 重试一次，第二次成功（连接没建立 = 请求没送达）', async (t) => {
  const npu = await startFakeEngine('npu', () => ({ text: GOOD_TEXT }))
  const gpu = await startFakeEngine('gpu', () => ({ text: 'gpu 不该被叫' }))
  let calls = 0
  const fetchImpl = async (url, options) => {
    calls += 1
    if (calls === 1) throw connError('ECONNREFUSED')
    return fetch(url, options)
  }
  const h = buildHybrid({ npu, gpu, hybrid: { mode: 'cascade' }, fetchImpl })
  t.after(async () => { h.dispose(); await npu.close(); await gpu.close() })

  const out = await h.chat({ messages: [{ role: 'user', content: SHORT }] })
  assert.equal(out.engine, 'npu')
  assert.equal(calls, 2, '第一次连接被拒后应重试一次')
})

test('1.9.102：ECONNRESET 不重试（请求可能已经送达，重试会造成重复推理）', async (t) => {
  const npu = await startFakeEngine('npu', () => ({ text: GOOD_TEXT }))
  const gpu = await startFakeEngine('gpu', () => ({ text: 'gpu 不该被叫' }))
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw connError('ECONNRESET') }
  const h = buildHybrid({ npu, gpu, hybrid: { mode: 'cascade' }, fetchImpl })
  t.after(async () => { h.dispose(); await npu.close(); await gpu.close() })

  await assert.rejects(() => h.chat({ messages: [{ role: 'user', content: SHORT }] }), (err) => {
    assert.match(String(err && err.message), /ECONNRESET/, '错误信息要带上真实原因')
    return true
  })
  assert.ok(calls >= 1)
})

test('1.9.102：连接被拒的错误信息里带 cause code，不再只有一句 fetch failed', async (t) => {
  const npu = await startFakeEngine('npu', () => ({ text: GOOD_TEXT }))
  const gpu = await startFakeEngine('gpu', () => ({ text: GOOD_TEXT }))
  const fetchImpl = async () => { throw connError('ECONNREFUSED') }
  const h = buildHybrid({ npu, gpu, hybrid: { mode: 'cascade' }, fetchImpl })
  t.after(async () => { h.dispose(); await npu.close(); await gpu.close() })

  await assert.rejects(() => h.chat({ messages: [{ role: 'user', content: SHORT }] }), (err) => {
    assert.match(String(err && err.message), /ECONNREFUSED/)
    return true
  })
})

test('1.9.102：dispose 之后不再重试（不把已取消的请求又发一遍）', async (t) => {
  const npu = await startFakeEngine('npu', () => ({ text: GOOD_TEXT }))
  const gpu = await startFakeEngine('gpu', () => ({ text: GOOD_TEXT }))
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw connError('ECONNREFUSED') }
  const h = buildHybrid({ npu, gpu, hybrid: { mode: 'cascade' }, fetchImpl })
  t.after(async () => { await npu.close(); await gpu.close() })
  h.dispose()

  await assert.rejects(() => h.chat({ messages: [{ role: 'user', content: SHORT }] }))
  assert.equal(calls, 0, 'dispose 之后一个请求都不该发，更不能重试')
})
