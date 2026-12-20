import { test } from 'node:test'
import assert from 'node:assert'
import os from 'node:os'
import net from 'node:net'
import { NpuSupervisor } from '../lib/supervisor.mjs'

/**
 * 1.9.77 修 G0：双栈监听。
 *
 * 复现的事故：绑 LAN IP 时只开 `<LAN>:port` 一条监听，于是 `127.0.0.1:port`
 * **积极拒绝**。同机插件只能写死局域网 IP，拔网线 / 换网段 / 开热点时
 * 本机自用也一起断。这里锁死修复后的语义。
 */

/** 取一个本机局域网 IPv4，没有就跳过 */
function lanIP() {
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets || {})) {
    for (const ni of nets[name] || []) {
      const v4 = ni.family === 'IPv4' || ni.family === 4
      if (v4 && !ni.internal && !ni.address.startsWith('169.254.')) return ni.address
    }
  }
  return ''
}

const LAN = lanIP()
const skip = !LAN && '没有局域网地址'

test('绑 LAN IP 时 loopback 也必须可达（G0 核心）', { skip }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: LAN, slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    const front = await sup.start()
    const port = Number(new URL(front).port)

    // 事故现场：修复前这一条会 ECONNREFUSED
    const loop = await fetch(`http://127.0.0.1:${port}/v1/models`)
    assert.equal(loop.status, 200, '绑 LAN IP 后 127.0.0.1 必须可达（这就是 G0 的修复）')

    // LAN 侧仍然可用
    const lan = await fetch(`http://${LAN}:${port}/v1/models`)
    assert.equal(lan.status, 200, 'LAN 侧不能因为加了 loopback 而失效')

    // 两条监听必须**同端口**，否则同机插件与跨机调用方拿到的地址会对不上
    const addrs = sup.securityInfo().listenAddrs.slice().sort()
    assert.equal(addrs.length, 2, '双栈 = 恰好两条监听，实际：' + addrs.join(','))
    assert.deepEqual(addrs, [LAN, '127.0.0.1'].sort())
    assert.equal(sup.securityInfo().dualStack, true)
    assert.equal(sup.securityInfo().port, port, '两条监听必须共用同一个端口')
  } finally {
    await sup.dispose()
  }
})

test('frontURLs 把 loopback 与 lan 分开报，且端口一致', { skip }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: LAN, slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    await sup.start()
    const urls = sup.frontURLs
    assert.match(urls.loopback, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    assert.equal(urls.lan, `http://${LAN}:${urls.port}/v1`)
    assert.equal(new URL(urls.loopback).port, String(urls.port))
    assert.equal(new URL(urls.lan).port, String(urls.port))
    // 旧字段 frontURL 语义不变：跟随 bindHost
    assert.equal(sup.frontURL, urls.lan)
  } finally {
    await sup.dispose()
  }
})

test('只绑 loopback 时不额外开 LAN 监听（保持原语义）', async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '127.0.0.1', slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    await sup.start()
    const info = sup.securityInfo()
    assert.equal(info.listenAddrs.length, 1)
    assert.equal(info.dualStack, false)
    assert.deepEqual(info.listenAddrs, ['127.0.0.1'])
    assert.equal(sup.frontURLs.loopback, sup.frontURLs.lan, '只绑 loopback 时两套地址相同')
  } finally {
    await sup.dispose()
  }
})

test('rebind loopback → LAN 起双栈；再 rebind 回 loopback 不泄漏端口', { skip }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '127.0.0.1', slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    await sup.start()
    assert.equal(sup.securityInfo().listenAddrs.length, 1)

    // 切到 LAN：必须变成两条
    await sup.rebind({ bindHost: LAN })
    const info = sup.securityInfo()
    assert.equal(info.listenAddrs.length, 2, '重绑到 LAN 后应起双栈')
    const port = info.port
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/models`)).status, 200)
    assert.equal((await fetch(`http://${LAN}:${port}/v1/models`)).status, 200)

    // 切回 loopback：必须只剩一条，而且旧端口要真的被让出来
    await sup.rebind({ bindHost: '127.0.0.1' })
    assert.equal(sup.securityInfo().listenAddrs.length, 1, '切回 loopback 后必须只剩一条')

    // 端口确实释放了（否则就是"漏关副监听"，下次启动会 EADDRINUSE）
    const freed = await new Promise((resolve) => {
      const probe = net.createServer()
      probe.once('error', () => resolve(false))
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
    })
    assert.equal(freed, true, '旧端口必须已释放，不能残留监听')
  } finally {
    await sup.dispose()
  }
})

test('dispose 关掉全部监听，副监听不留残端', { skip }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: LAN, slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  let port = 0
  try {
    await sup.start()
    port = sup.securityInfo().port
    assert.equal(sup.securityInfo().listenAddrs.length, 2)
  } finally {
    await sup.dispose()
  }
  // 两条都要放掉：LAN 那侧与 loopback 那侧分别能重新占用
  for (const host of [LAN, '127.0.0.1']) {
    const ok = await new Promise((resolve) => {
      const probe = net.createServer()
      probe.once('error', () => resolve(false))
      probe.listen(port, host, () => probe.close(() => resolve(true)))
    })
    assert.equal(ok, true, `dispose 后 ${host}:${port} 必须可重新占用（不留半开监听）`)
  }
})

test('副监听被占用时主监听照常起来（降级而不是整体失败）', { skip }, async () => {
  // 占住 loopback 上的某个固定端口，再让 supervisor 绑同一个端口到 LAN
  const blocker = net.createServer()
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const taken = blocker.address().port
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: taken, bindHost: LAN, slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    // 主监听绑 LAN:taken 会成功；副监听绑 127.0.0.1:taken 会 EADDRINUSE。
    // 期望：不抛错，主监听可用，副监听降级。
    const front = await sup.start()
    assert.ok(front, '副监听失败不该把整个代理判死')
    const status = sup.securityInfo()
    assert.equal((await fetch(`http://${LAN}:${status.port}/v1/models`)).status, 200, '主监听必须可用')
    assert.equal(status.listenAddrs.length, 1, '副监听应已降级，只剩主监听')
  } finally {
    await sup.dispose()
    await new Promise((r) => blocker.close(r))
  }
})

test('绑 0.0.0.0 时不重复开 loopback（0.0.0.0 已覆盖）', { skip }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '0.0.0.0', slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  try {
    await sup.start()
    const info = sup.securityInfo()
    assert.equal(info.listenAddrs.length, 1, '0.0.0.0 已覆盖 loopback，不该再多开一条')
    assert.deepEqual(info.listenAddrs, ['0.0.0.0'])
    // 但 two 套地址仍然都要能报出来（lan 报不出来时回落 loopback 也可以）
    assert.match(sup.frontURLs.loopback, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  } finally {
    await sup.dispose()
  }
})
