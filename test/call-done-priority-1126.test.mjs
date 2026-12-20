/** 1.9.126：调用完成（CD）优先于显存回收 —— 真实流式 HTTP 验证 busy 生命周期 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { NpuSupervisor } from '../lib/supervisor.mjs'

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('1.9.126 流式调用未结束（CD 未到）：busy 不归零，显存压力/空闲回收不得插手', async (t) => {
  const release = deferred()
  const upstreamStarted = deferred()
  const upstream = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: {"choices":[{"delta":{"content":"A"}}]}\n\n')
      upstreamStarted.resolve()
      release.promise.then(() => {
        res.end('data: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n\n')
      })
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const sup = new NpuSupervisor({
    slots: [
      { id: 'one', model: 'one-model', idleSec: 60 },
      { id: 'idle', model: 'idle-model', idleSec: 60 },
    ],
    lazyLoad: () => ({ enabled: true, minFreeVramMB: 1024, preemptKeepLoaded: true }),
  })
  const one = sup.slots.get('one')
  const idle = sup.slots.get('idle')
  one.proc = { exitCode: 0 }; one.ready = true; one.port = upPort; one.lastUsed = Date.now()
  idle.proc = { exitCode: 0 }; idle.ready = true; idle.port = 1; idle.lastUsed = 1
  const killed = []
  sup._kill = (s) => { killed.push(s.id); s.ready = false; s.proc = null }
  sup._vramFreeMB = () => 0
  const front = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {}
      sup._forward(req, res, body, chunks).catch((e) => {
        if (!res.headersSent) { try { res.writeHead(500); res.end(String(e)) } catch {} }
      })
    })
  })
  await new Promise((r) => front.listen(0, '127.0.0.1', r))
  const frontPort = front.address().port
  t.after(async () => {
    release.resolve()
    sup._kill = () => {}
    await sup.dispose()
    front.closeAllConnections?.()
    upstream.closeAllConnections?.()
    await new Promise((r) => front.close(r))
    await new Promise((r) => upstream.close(r))
  })
  const first = deferred()
  const ended = deferred()
  let gotFirst = false
  const clientReq = http.request({
    host: '127.0.0.1', port: frontPort, path: '/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json' },
  }, (res) => {
    res.on('data', (c) => { if (!gotFirst && c.length) { gotFirst = true; first.resolve() } })
    res.on('end', () => ended.resolve())
    res.on('error', (e) => first.resolve(e))
  })
  clientReq.on('error', (e) => { first.resolve(e); ended.resolve() })
  clientReq.end(JSON.stringify({ model: 'one-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
  await first.promise
  await upstreamStarted.promise
  assert.equal(one.busy, 1, '流式响应还在进行时 busy 必须为 1')
  assert.ok(sup.busyGlobal > 0, '全局在途请求计数应 > 0')
  sup._reapForVram()
  sup._sweepIdle()
  assert.deepEqual(killed, [], 'CD 未到：哪怕显存余量为 0，也不能回收任何槽位')
  assert.equal(one.ready, true)
  assert.equal(idle.ready, true)
  release.resolve()
  await ended.promise
  for (let i = 0; i < 100 && (one.busy > 0 || sup.busyGlobal > 0); i += 1) await new Promise((r) => setTimeout(r, 5))
  assert.equal(one.busy, 0, '响应结束（CD 到达）后 busy 才归零')
  assert.equal(sup.busyGlobal, 0)
  // 1.9.127：CD 到达后还有空闲 CD（idleSec=60s）窗口；窗口内显存压力回收仍不得插手
  sup._reapForVram()
  assert.deepEqual(killed, [], '调用刚结束但空闲 CD 还没走完：显存见底也不能回收')
  // 模拟空闲 CD 已走完（最后一次调用距今超过 idleSec）→ 下一轮才允许按 LRU 回收
  one.lastUsed = Date.now() - 61000
  idle.lastUsed = 1
  sup._reapForVram()
  assert.deepEqual(killed, ['idle'], '最后一个调用的 CD 也走完后，才允许下一轮按 LRU 回收空闲槽位')
})
