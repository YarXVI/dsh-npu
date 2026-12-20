/**
 * 1.9.82：懒加载 / 显存策略。
 *
 * 目标（用户要求）：保留响应速度的前提下尽可能压低显存。
 *   1. 自适应空闲阈值：加载越慢越不轻易回收；
 *   2. 显存压力回收：GPU 剩余显存低于阈值时按 LRU 收一个（不等 idleSec）；
 *   3. Strata 引擎级空闲卸载（idle_unload_s）写进 serve 的 run config 副本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  DEFAULTS, LAZY_LOAD_DEFAULTS, normalizeConfig, publicConfig,
} from '../lib/config.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { createStrataService } from '../lib/strata-service.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-lazy-'))

test('1.9.82：懒加载默认值（显存优先、Strata 空闲卸载 300s）', () => {
  assert.deepEqual(DEFAULTS.lazyLoad, LAZY_LOAD_DEFAULTS)
  assert.equal(LAZY_LOAD_DEFAULTS.minFreeVramMB, 1024)
  assert.equal(LAZY_LOAD_DEFAULTS.strataIdleUnloadSec, 300)
})

test('1.9.82：配置归一化（非法值回退、0 表示关闭、形状完整）', () => {
  const n = normalizeConfig({
    schema: 2,
    dataRoot: 'D:\\d',
    lazyLoad: { minFreeVramMB: 'abc', strataIdleUnloadSec: 0, preemptKeepLoaded: true, enabled: false },
  })
  assert.equal(n.config.lazyLoad.minFreeVramMB, 1024, '非法值回退默认')
  assert.equal(n.config.lazyLoad.strataIdleUnloadSec, 0, '0 = 关闭，不能被 || 吞掉')
  assert.equal(n.config.lazyLoad.preemptKeepLoaded, true)
  assert.equal(n.config.lazyLoad.enabled, false)
  const pub = publicConfig(n.config)
  assert.deepEqual(Object.keys(pub.lazyLoad).sort(), Object.keys(LAZY_LOAD_DEFAULTS).sort())
})

test('1.9.82：自适应空闲阈值 —— 加载越慢，回收越保守', () => {
  const sup = new NpuSupervisor({
    slots: [{ id: 'a', model: 'm', idleSec: 60 }],
    lazyLoad: () => ({ adaptiveIdle: true }),
  })
  const s = sup.slots.get('a')
  s.loadMs = 0
  assert.equal(sup._effectiveIdle(s), 60, '没记录加载耗时就用槽位自己的值')
  s.loadMs = 3000
  assert.equal(sup._effectiveIdle(s), 60, '2~3 秒的小模型：60s 已经够保守')
  s.loadMs = 30000
  assert.equal(sup._effectiveIdle(s), 60, '加载 30s 仍低于用户配的 60s：不放大')
  s.loadMs = 120000
  assert.equal(sup._effectiveIdle(s), 120, '加载 120s → 下限抬到 120s')
  s.loadMs = 300000
  assert.equal(sup._effectiveIdle(s), 300, '加载 300s → 300s')

  const sup2 = new NpuSupervisor({
    slots: [{ id: 'a', model: 'm', idleSec: 60 }],
    lazyLoad: () => ({ adaptiveIdle: false }),
  })
  const s2 = sup2.slots.get('a')
  s2.loadMs = 30000
  assert.equal(sup2._effectiveIdle(s2), 60, '关掉自适应就完全按用户配置')
})

test('1.9.82：显存压力回收 —— 按 LRU 收一个，常驻默认不动', () => {
  const sup = new NpuSupervisor({
    slots: [
      { id: 'old', model: 'a', idleSec: 60 },
      { id: 'new', model: 'b', idleSec: 60 },
      { id: 'pin', model: 'c', idleSec: 60, keepLoaded: true },
    ],
    lazyLoad: () => ({ minFreeVramMB: 1024, preemptKeepLoaded: false }),
  })
  const old = sup.slots.get('old'); old.ready = true; old.lastUsed = 100
  const nu = sup.slots.get('new'); nu.ready = true; nu.lastUsed = 200
  const pin = sup.slots.get('pin'); pin.ready = true; pin.lastUsed = 50
  sup._vramFreeMB = () => 512
  const killed = []
  sup._kill = (s) => { killed.push(s.id) }

  sup._reapForVram()
  assert.deepEqual(killed, ['old'], '最久没用的先收，常驻不参与（即使它更旧）')

  // 显存极低（< 阈值一半）时，常驻也要让路
  killed.length = 0
  sup._vramFreeMB = () => 100
  sup._reapForVram()
  assert.deepEqual(killed, ['pin'], 'hard 模式下回收最旧的常驻')

  // 剩余显存充足 → 不动
  killed.length = 0
  sup._vramFreeMB = () => 4096
  sup._reapForVram()
  assert.deepEqual(killed, [])
})

test('1.9.82：显存压力回收不碰 router 组（免得连坐整组）', () => {
  const sup = new NpuSupervisor({
    slots: [{ id: 'r', model: 'a', idleSec: 60 }],
    lazyLoad: () => ({ minFreeVramMB: 1024 }),
  })
  const r = sup.slots.get('r'); r.ready = true; r.lastUsed = 1; r.routerKey = 'llamacpp-cuda'
  sup._vramFreeMB = () => 256
  const killed = []
  sup._kill = (s) => { killed.push(s.id) }
  sup._reapForVram()
  assert.deepEqual(killed, [], 'router 槽位交给 router 自己的空闲回收')
})

test('1.9.82：Strata 的 serve run config 副本带上 idle_unload_s / min_free_vram_mib', async () => {
  const dir = tmp()
  const root = path.join(dir, 'terminal', '1.0.0')
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '')
  const launch = path.join(dir, 'launch')
  fs.mkdirSync(launch, { recursive: true })
  const preset = 'dsh-chat-strata'
  fs.writeFileSync(path.join(launch, preset + '.json'), JSON.stringify({
    args: ['--model', 'D:\\m\\Qwen4.strata', '--max-ctx', '8192'], gpu: 0,
  }))
  const seen = []
  const spawn = (exe, argv) => {
    seen.push(argv)
    const child = new EventEmitter()
    child.pid = 5151
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.kill = () => {}
    setTimeout(() => {
      child.stdout.write(JSON.stringify({ event: 'ready', bound_port: 43210, model_id: 'm1' }) + '\n')
    }, 1)
    return child
  }
  const svc = createStrataService({
    getConfig: () => ({
      dataRoot: dir,
      strataExe: root,
      strataStartTimeoutSec: 120,
      lazyLoad: { strataIdleUnloadSec: 120, strataMinFreeVramMB: 2048 },
    }),
    log: () => {},
    spawn,
  })
  const r = await svc.start({ id: 'chat-strata', backend: 'strata', model: 'D:\\m\\Qwen4.strata', contextWindow: 8192 })
  assert.equal(r.ok, true)
  const argv = seen[0]
  const cfgPath = argv[argv.indexOf('--config') + 1]
  assert.notEqual(cfgPath, path.join(launch, preset + '.json'), '应使用带懒加载字段的副本')
  const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  assert.equal(written.idle_unload_s, 120)
  assert.equal(written.min_free_vram_mib, 2048)
  assert.deepEqual(written.args, ['--model', 'D:\\m\\Qwen4.strata', '--max-ctx', '8192'], '原字段必须原样保留')
})

/* ------------------------------------------------------------ 面板 ---- */

import { fixture, response, flush, harness, text, byTestId, writes } from './client-harness.mjs'

test('1.9.82：设置页有「懒加载与显存」卡片，保存时下发 lazyLoad', async () => {
  const f = fixture()
  f.config.lazyLoad = {
    enabled: true, minFreeVramMB: 1536, adaptiveIdle: true, preemptKeepLoaded: false,
    strataIdleUnloadSec: 120, strataMinFreeVramMB: 2048,
  }
  const app = harness(() => response(f))
  await flush()
  app.render()
  byTestId(app, 'dnp-tab-settings').props.onClick()
  app.render()
  assert.ok(byTestId(app, 'dnp-settings-lazy'), '缺少懒加载卡片')
  const input = byTestId(app, 'dnp-lazy-minfree')
  assert.ok(input, '缺少显存余量输入框')
  assert.equal(input.props.value, '1536')
  input.props.onChange({ target: { value: '2048' } })
  app.render()
  const save = app.nodes((n) => n.type === 'button' && text(n).trim() === '保存设置').pop()
  assert.ok(save, '缺少保存按钮')
  save.props.onClick()
  await flush()
  const post = writes(app).find((c) => /\/config$/.test(c.url))
  assert.ok(post, '缺少 POST config')
  const body = JSON.parse(post.options.body)
  assert.equal(body.patch.lazyLoad.minFreeVramMB, 2048)
  assert.equal(body.patch.lazyLoad.strataIdleUnloadSec, 120)
  app.dispose()
})

test('1.9.126 调用完成优先：最后一个调用 CD 未到，显存见底也不做任何回收', () => {
  const sup = new NpuSupervisor({
    slots: [
      { id: 'busy', model: 'a', idleSec: 60 },
      { id: 'idle', model: 'b', idleSec: 60 },
      { id: 'pin', model: 'c', idleSec: 60, keepLoaded: true },
    ],
    lazyLoad: () => ({ enabled: true, minFreeVramMB: 1024, preemptKeepLoaded: true }),
  })
  const busy = sup.slots.get('busy'); busy.ready = true; busy.busy = 1; busy.lastUsed = 100
  const idle = sup.slots.get('idle'); idle.ready = true; idle.lastUsed = 50
  const pin = sup.slots.get('pin'); pin.ready = true; pin.lastUsed = 1
  const killed = []
  sup._kill = (s) => { killed.push(s.id) }
  sup._vramFreeMB = () => 0 // 显存已见底（OOM 边缘）

  sup._reapForVram(); sup._sweepIdle()
  assert.deepEqual(killed, [], '有槽位 busy>0：不仅忙槽位，连其它空闲/常驻槽位也不能回收')

  busy.busy = 0; sup.beginBusy()
  sup._reapForVram(); sup._sweepIdle()
  assert.deepEqual(killed, [], 'busyGlobal>0（hybrid/显式长调用未完成）同样一律让路')
  sup.endBusy()

  busy.starting = Promise.resolve()
  sup._reapForVram(); sup._sweepIdle()
  assert.deepEqual(killed, [], '槽位还在 starting：调用未就绪/CD 未到，不能回收')
  busy.starting = null

  busy.externalStarting = true
  sup._reapForVram(); sup._sweepIdle()
  assert.deepEqual(killed, [], 'Strata 外部启动中（externalStarting）也不能被回收')
  busy.externalStarting = false

  // 最后一个调用的 CD 到达后：下一轮才允许按 LRU 回收
  busy.lastUsed = 200
  sup._reapForVram()
  assert.deepEqual(killed, ['pin'], '调用都结束后才轮到压力回收（preempt 下最旧的常驻 pin 被收）')
})

test('1.9.127 空闲 CD 优先：CD 未走完时显存压力回收不插手，CD 走完才按 LRU 回收', () => {
  const sup = new NpuSupervisor({
    slots: [
      { id: 'recent', model: 'a', idleSec: 300 },
      { id: 'old', model: 'b', idleSec: 300 },
    ],
    lazyLoad: () => ({ enabled: true, minFreeVramMB: 1024 }),
  })
  const recent = sup.slots.get('recent'); recent.ready = true; recent.lastUsed = Date.now() - 60 * 1000
  const old = sup.slots.get('old'); old.ready = true; old.lastUsed = Date.now() - 600 * 1000
  sup._vramFreeMB = () => 0 // 显存见底
  const killed = []
  sup._kill = (s) => { killed.push(s.id) }
  sup._reapForVram()
  assert.deepEqual(killed, [], '最近调用距今只有 1 分钟 < 5 分钟 CD：压力回收必须让路（哪怕有空闲槽位可收）')
  sup._sweepIdle()
  assert.deepEqual(killed, [], '空闲回收同样要等各自 CD 走完')
  // 模拟 CD 走完：两个槽位都超过各自 300s 的 CD
  recent.lastUsed = Date.now() - 301 * 1000
  old.lastUsed = Date.now() - 601 * 1000
  sup._reapForVram()
  assert.deepEqual(killed, ['old'], 'CD 走完后压力回收才按 LRU 收最久未用的槽位')
})

test('1.9.127 新槽位默认空闲 CD 不再写死 180 秒（与 SLOT_DEFAULTS=300s 对齐）', async () => {
  const fs2 = await import('node:fs')
  const { SLOT_DEFAULTS } = await import('../lib/config.mjs')
  assert.equal(SLOT_DEFAULTS.idleSec, 300)
  for (const rel of ['lib/backend-service.mjs', 'lib/inference.mjs', 'lib/oga.mjs']) {
    const src = fs2.readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /idleSec:\s*(?:opts\.idleSec\s*==\s*null\s*\?\s*)?180\b/, rel + ' 不应再把默认空闲 CD 写死 180 秒')
    assert.doesNotMatch(src, /\?\?\s*180\b/, rel + ' 不应回退到 180 秒')
  }
})
