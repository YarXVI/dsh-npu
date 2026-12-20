import { test } from 'node:test'
import assert from 'node:assert'
import os from 'node:os'
import { NpuSupervisor } from '../lib/supervisor.mjs'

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

test('绑定 0.0.0.0：本机（含本机网卡回连）免 token；陌生来源被分类为非本机', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '0.0.0.0',
    slots: [], readyTimeoutSec: 5, apiToken: ''
  })
  const front = await sup.start()
  const port = Number(new URL(front).port)
  try {
    const local = await fetch(`http://127.0.0.1:${port}/v1/models`)
    assert.equal(local.status, 200, '本机来源应该直接放行')

    // 1.1.0 语义：源地址 = 本机网卡 IP 时视为本机（DSH 自己的 provider adapter 绑 LAN IP
    // 后会以 http://<LAN IP>:port 回连；否则开了局域网访问反而连自用都 403）。
    // 真正的局域网陌生来源无法在本机模拟，用分类函数单测覆盖。
    const loopbackViaLan = await fetch(`http://${LAN}:${port}/v1/models`)
    assert.equal(loopbackViaLan.status, 200, '本机网卡回连应视为本机来源')
    assert.equal(sup._isLocalRemote('203.0.113.50'), false, '陌生来源必须判为非本机')
    assert.equal(sup._isLocalRemote(LAN), true, '本机网卡 IP 判为本机')
    assert.equal(sup._isLocalRemote('127.0.0.1'), true)
  } finally { sup.dispose() }
})

test('绑定 0.0.0.0 + token：控制面本机来源也要求 Bearer，推理面本机免 token', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '0.0.0.0',
    slots: [], readyTimeoutSec: 5, apiToken: 'secret-lan'
  })
  const front = await sup.start()
  const port = Number(new URL(front).port)
  try {
    // 推理面：本机（含本机网卡回连）免 token
    const inference = await fetch(`http://${LAN}:${port}/v1/models`)
    assert.equal(inference.status, 200)

    // 控制面：LAN 模式下即使本机来源也要求 Bearer（防本机浏览器页面 CSRF）
    const controlNoToken = await fetch(`http://${LAN}:${port}/npu/status`)
    assert.equal(controlNoToken.status, 401)
    const controlWithToken = await fetch(`http://${LAN}:${port}/npu/status`, {
      headers: { authorization: 'Bearer secret-lan' }
    })
    assert.equal(controlWithToken.status, 200)

    const local = await fetch(`http://127.0.0.1:${port}/v1/models`)
    assert.equal(local.status, 200, '本机来源不该被 token 拦住')
  } finally { sup.dispose() }
})

test('绑定 127.0.0.1 时局域网访问不通', { skip: !LAN && '没有局域网地址' }, async () => {
  const sup = new NpuSupervisor({
    exePath: process.execPath, frontPort: 0, bindHost: '127.0.0.1',
    slots: [], readyTimeoutSec: 5
  })
  const front = await sup.start()
  const port = Number(new URL(front).port)
  try {
    await assert.rejects(
      () => fetch(`http://${LAN}:${port}/v1/models`, { signal: AbortSignal.timeout(2500) }),
      '只绑回环时，局域网地址不该连得上'
    )
  } finally { sup.dispose() }
})
