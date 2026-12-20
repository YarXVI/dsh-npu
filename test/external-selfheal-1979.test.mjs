/**
 * 1.9.79：外部托管服务（Strata）连接失败后的自愈。
 *
 * 事故模型：Strata 的服务跑在 DSH 的 Job Object 之外，用户手动
 * `strata launch --stop` 或引擎自己崩掉之后，插件这边没有任何进程事件可监听 ——
 * s.ready 一直是 true，ensure() 开头直接短路返回，于是之后**每一次**请求都
 * 502 到那个死端口，永不自愈（1.9.73 P0-3 修的是同一类谎报，只是那次在启动竞态上）。
 *
 * 这组测试守两件事：
 *   1. 连接级失败（ECONNREFUSED）必须写进 slot.lastError —— 面板才看得到原因，
 *      之前那条路径只在「收到响应」时写，连接失败根本走不到；
 *   2. 失败后 external 槽位要被清掉，下一次请求重新走 external.start()。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms))

/** 拿一个此刻没人监听的端口：模拟「Strata 服务已经不在了」 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

function post(url, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body))
    const u = new URL(url)
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(data.length) },
      timeout: 8000,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ status: 0, error: String((e && e.code) || e) }))
    req.end(data)
  })
}

test('1.9.79 外部托管服务连接失败：写 lastError、清槽位，下一次请求重新拉起', async () => {
  const dead = await freePort()
  const calls = { start: [], stop: [] }
  const external = {
    handles: (s) => s && s.backend === 'strata',
    start: async (s) => { calls.start.push(s.id); return { ok: true, port: dead } },
    stop: async (s) => { calls.stop.push(s.id); return { ok: true } },
  }
  const sup = new NpuSupervisor({
    exePath: 'mock-only',
    slots: [{ id: 'chat-strata', backend: 'strata', model: 'D:\\m\\qwen4.gguf', alias: 'chat' }],
    externalService: external,
    readyTimeoutSec: 2,
  })
  const front = await sup.start()
  try {
    const res = await post(front + '/chat/completions', {
      model: 'chat', messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(res.status, 502, '死端口必须回 502，而不是假装成功')
    const s = sup.slots.get('chat-strata')
    assert.equal(s.ready, false, '必须清掉 ready，否则 ensure 会继续短路')
    assert.equal(s.externalOwned, false, '必须清掉 externalOwned，避免重复 stop')
    assert.ok(s.lastError && s.lastError.status === 502, '面板要能看到失败原因')
    assert.match(String(s.lastError.message), /ECONNREFUSED|connect/i)
    await tick()
    assert.equal(calls.stop.length, 1, '清槽位时要把这个外部服务一起停掉（幂等）')

    // 第二次请求：必须重新走 external.start（证明自愈，而不是永远 502）
    const res2 = await post(front + '/chat/completions', {
      model: 'chat', messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(res2.status, 502)
    assert.equal(calls.start.length, 2, '第二次请求必须重新拉起外部服务')
  } finally {
    sup.dispose()
  }
})

test('1.9.79 成功响应仍然清空 lastError（失败后的恢复路径不被破坏）', async () => {
  // 用一个真的会回 200 的本地服务充当「Strata」
  let hits = 0
  const srv = http.createServer((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const external = {
    handles: (s) => s && s.backend === 'strata',
    start: async () => ({ ok: true, port }),
    stop: async () => ({ ok: true }),
  }
  const sup = new NpuSupervisor({
    exePath: 'mock-only',
    slots: [{ id: 'chat-strata', backend: 'strata', model: 'D:\\m\\qwen4.gguf', alias: 'chat' }],
    externalService: external,
    readyTimeoutSec: 2,
  })
  const front = await sup.start()
  try {
    const s = await sup.ensure('chat-strata')
    s.lastError = { status: 500, message: 'old failure', at: Date.now() }
    const res = await post(front + '/chat/completions', {
      model: 'chat', messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(res.status, 200)
    assert.equal(hits, 1)
    assert.equal(s.lastError, null, '2xx 必须清空 lastError')
  } finally {
    sup.dispose()
    await new Promise((r) => srv.close(r))
  }
})

/* ============================================================================
 * 1.9.79：启动途中被 killAll —— 不能留下孤儿服务
 *
 * strata launch 可能要几分钟~几小时（下载引擎/模型），这期间 externalOwned
 * 还是 false。用户点「停止推理」时 _kill 只看 externalOwned，就会「清状态但不停服务」，
 * launch 随后把服务拉起来 → 服务在后台跑着占显存，插件认为它从没启动过。
 * ========================================================================== */

test('1.9.79 外部服务启动途中被 killAll：必须也去停，不能留孤儿', async () => {
  let resolveStart = null
  const calls = { start: 0, stop: 0 }
  const external = {
    handles: (s) => s && s.backend === 'strata',
    start: async () => {
      calls.start += 1
      return new Promise((resolve) => { resolveStart = () => resolve({ ok: true, port: 18999 }) })
    },
    stop: async () => { calls.stop += 1; return { ok: true } },
  }
  const sup = new NpuSupervisor({
    exePath: 'mock-only',
    slots: [{ id: 'chat-strata', backend: 'strata', model: 'D:\\m\\qwen4.gguf', alias: 'chat' }],
    externalService: external,
    readyTimeoutSec: 2,
  })
  const pending = sup.ensure('chat-strata').catch((e) => e)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls.start, 1, '前置条件：启动已开始但还没返回')

  sup.killAll()          // 用户点「停止推理」/ 切框架
  resolveStart()          // 服务在这个时刻才真正起来
  const err = await pending
  assert.ok(err instanceof Error, '被取消的启动应当抛错，而不是标成就绪')

  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.stop, 1, '启动途中被 kill，也必须调用外部 stop（否则留下孤儿服务）')
  const s = sup.slots.get('chat-strata')
  assert.equal(s.ready, false)
  assert.equal(s.externalOwned, false)
  assert.equal(s.externalStarting, false)
  sup.dispose()
})
