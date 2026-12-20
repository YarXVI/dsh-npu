/**
 * 1.9.104：router 里模型的**真实**加载状态（用户：「别点击运行实际没运行，
 * 或者已经掉了但还显示运行中，实际没有模型加载但前端还显示绿灯」）。
 *
 * 后端每 2 秒问一次 router 的 /v1/models，拿 status.value 当唯一事实来源：
 *   loaded / loading / unloaded；连续 3 次探测失败判定 router 已死并清状态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { NpuSupervisor } from '../lib/supervisor.mjs'

const mkSup = () => new NpuSupervisor({
  slots: [
    { id: 'chat', backend: 'llamacpp-cuda', model: 'D:\\m\\chat.gguf', alias: 'chat' },
    { id: 'translate', backend: 'llamacpp-cuda', model: 'D:\\m\\t.gguf', alias: 'translate' },
  ],
  log: () => {},
})

/** 起一个假的 router：返回给定的模型状态表 */
async function fakeRouter(states) {
  const srv = http.createServer((req, res) => {
    if (!String(req.url || '').startsWith('/v1/models')) { res.writeHead(404); res.end('{}'); return }
    const data = Object.entries(states).map(([id, v]) => ({ id, object: 'model', status: { value: v } }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { port: srv.address().port, close: () => new Promise((r) => srv.close(r)) }
}

function wire(sup, port) {
  const chat = sup.slots.get('chat')
  chat.routerKey = 'llamacpp-cuda'; chat.routerModel = 'chat'; chat.ready = true
  const tr = sup.slots.get('translate')
  tr.routerKey = 'llamacpp-cuda'; tr.routerModel = 'translate'; tr.ready = true // 曾经加载过
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', ready: true, port,
    proc: { pid: 4242, exitCode: null, killed: false },
    sections: [{ slotId: 'chat', section: 'chat' }, { slotId: 'translate', section: 'translate' }],
  })
}

/** 强制探一次并等它完成（_probeRouters 现在返回本次探测的 promise） */
async function probe(sup) {
  sup._probeAt = 0
  await sup._probeRouters()
}

test('1.9.104：模型被卸载后，槽位不再报 ready（旧实现会一直绿着）', async () => {
  const fr = await fakeRouter({ chat: 'loaded', translate: 'unloaded' })
  const sup = mkSup()
  try {
    wire(sup, fr.port)
    await probe(sup)
    const byId = new Map(sup.status().slots.map((s) => [s.id, s]))
    assert.equal(byId.get('chat').ready, true, 'loaded 的模型应报 ready')
    assert.equal(byId.get('chat').loadState, 'loaded')
    assert.equal(byId.get('translate').ready, false, 'llama.cpp 说 unloaded，就不能报 ready')
    assert.equal(byId.get('translate').loadState, 'unloaded')
    assert.equal(byId.get('translate').running, false)
  } finally { sup.dispose(); await fr.close() }
})

test('1.9.104：模型正在加载时报 loading，既不装绿也不装灰', async () => {
  const fr = await fakeRouter({ chat: 'loading', translate: 'unloaded' })
  const sup = mkSup()
  try {
    wire(sup, fr.port)
    await probe(sup)
    const byId = new Map(sup.status().slots.map((s) => [s.id, s]))
    assert.equal(byId.get('chat').loadState, 'loading')
    assert.equal(byId.get('chat').ready, false, '加载中不能报就绪')
    assert.equal(byId.get('chat').running, false)
  } finally { sup.dispose(); await fr.close() }
})

test('1.9.104：router 连不上 = 已经掉了，连续 3 次探测后清掉状态（不再显示运行中）', async () => {
  const sup = mkSup()
  const fr = await fakeRouter({ chat: 'loaded' })
  wire(sup, fr.port)
  await fr.close() // 服务没了，但插件还没察觉
  try {
    for (let i = 0; i < 2; i++) await probe(sup)
    assert.equal(sup._routers.size, 1, '两次失败先不动它（避免一次抖动就误杀）')
    await probe(sup)
    assert.equal(sup._routers.size, 0, '第三次失败应判定失效并清掉 router')
    const byId = new Map(sup.status().slots.map((s) => [s.id, s]))
    assert.equal(byId.get('chat').ready, false)
    assert.equal(byId.get('chat').running, false)
  } finally { sup.dispose() }
})

test('1.9.104：router 状态里带上每个模型的真实状态（面板/诊断直接用）', async () => {
  const fr = await fakeRouter({ chat: 'loaded', translate: 'unloaded' })
  const sup = mkSup()
  try {
    wire(sup, fr.port)
    await probe(sup)
    const r = sup.status().routers.find((x) => x.backend === 'llamacpp-cuda')
    assert.ok(r, '应有 router 概要')
    const bySection = new Map(r.models.map((m) => [m.section, m.state]))
    assert.equal(bySection.get('chat'), 'loaded')
    assert.equal(bySection.get('translate'), 'unloaded')
    assert.ok(r.probedAt > 0, '要带上探测时间戳')
  } finally { sup.dispose(); await fr.close() }
})
