/**
 * 1.9.102：router 槽位的「运行中 / 落卡证据」必须归到具体模型。
 *
 * 事故现场（本机 2026-12-07 实测）：router（5 个 INI 段共用一个进程）里只有
 * chat 加载了，但 `/npu/status` 把 translate / memory / organize / vision 四个
 * **未加载**的槽位也报成 running=true，并且每个都带着从 chat 子进程日志里
 * 解析出来的「实际落卡 CUDA0 · offloaded 41/41」。
 *
 * 面板因此显示「进程运行中 / 加载中」，模型调用表显示「加载中」；更隐蔽的是
 * lib/agent-tools.mjs 选 role 时给 running 加分，会优先挑中没加载的模型去冷启动。
 *
 * 这里用真实 NpuSupervisor 实例验证（不写源码字符串断言，除了参数过滤那一条）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { NpuSupervisor } from '../lib/supervisor.mjs'
import { parseDeviceEvidence } from '../lib/devices.mjs'

const mkSup = (slots) => new NpuSupervisor({
  slots,
  log: () => {},
  parseEvidence: parseDeviceEvidence,
  bindHost: '127.0.0.1',
  frontPort: 0,
  readyTimeoutSec: 2,
  presetForRouter: () => ({ presetFile: 'D:\\fake.ini', signature: 's', sections: [] }),
  routerArgsFor: () => ['--models-preset', 'D:\\fake.ini', '--port', '1'],
})

const LIVE_PROC = { exitCode: null, killed: false, pid: 11146 }
/** chat 子进程自己的加载日志（只有一个 pid） */
const CHAT_EVIDENCE = [
  '[11146] using device CUDA0 (Tesla T10)',
  '[11146] load_tensors: offloaded 41/41 layers to GPU',
]

function boot({ chatReady = true } = {}) {
  const sup = mkSup([
    { id: 'chat', backend: 'llamacpp-cuda', model: 'D:\\m\\chat.gguf', alias: 'chat' },
    { id: 'translate', backend: 'llamacpp-cuda', model: 'D:\\m\\translate.gguf', alias: 'translate' },
  ])
  const chat = sup.slots.get('chat')
  chat.routerKey = 'llamacpp-cuda'; chat.routerModel = 'chat'; chat.ready = chatReady
  const tr = sup.slots.get('translate')
  tr.routerKey = 'llamacpp-cuda'; tr.routerModel = 'translate' // 从没被 ensure 过 → ready=false
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', ready: true, proc: LIVE_PROC,
    evidenceLines: CHAT_EVIDENCE, evidenceVer: 1, tail: CHAT_EVIDENCE.join('\n'), tailVer: 1,
  })
  return { sup, chat, tr }
}

test('1.9.102：router 里未加载的槽位不能报 running（router 进程活着 ≠ 这个模型在跑）', () => {
  const { sup, chat, tr } = boot()
  const st = sup.status().slots
  const byId = new Map(st.map((s) => [s.id, s]))

  assert.equal(byId.get('chat').running, true, '已加载的槽位应报运行中')
  assert.equal(byId.get('chat').ready, true)
  assert.equal(byId.get('translate').running, false, '没加载的槽位不能报运行中')
  assert.equal(byId.get('translate').ready, false)
  assert.equal(byId.get('translate').pid, null, '没加载就没有进程号')
  assert.equal(tr.ready, false)
  assert.equal(chat.ready, true)
  sup.dispose()
})

test('1.9.102：router 里未加载的槽位不能拿到别的模型的落卡证据', () => {
  const { sup, tr } = boot()
  const st = sup.status().slots
  const byId = new Map(st.map((s) => [s.id, s]))

  assert.ok(byId.get('chat').device, '已加载的槽位应有自己的落卡证据')
  assert.equal(byId.get('chat').device.deviceId, 'CUDA0')
  assert.equal(byId.get('translate').device, null, '没加载的槽位不许拿 chat 的证据')

  // 直接问底层也一样（status 只是把它投影出来）
  assert.equal(sup._deviceOf(tr), null)
  sup.dispose()
})

test('1.9.102：router 进程死了，已加载的槽位也要报未运行（不能信缓存）', () => {
  const { sup } = boot()
  sup._routers.get('llamacpp-cuda').proc.exitCode = 1
  const byId = new Map(sup.status().slots.map((s) => [s.id, s]))
  assert.equal(byId.get('chat').running, false)
  assert.equal(byId.get('chat').ready, false)
  sup.dispose()
})

test('1.9.102 契约：router 全局参数不许带槽位级的 --mmproj', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const line = src.split('\n').find((l) => l.includes('const owned = /^('))
  assert.ok(line, '找不到 routerArgsFor 里的 owned 排除正则')
  // 短选项与长选项都要排除；mmproj-url 由 mmproj 前缀覆盖不到，单独列出
  assert.match(line, /mmproj/, '--mmproj 必须被排除：否则第一个槽位（视觉模型）的投影会进 router 全局命令行')
  assert.match(line, /models-\.\*/, '原有 --models-* 排除不能被改掉')
})
