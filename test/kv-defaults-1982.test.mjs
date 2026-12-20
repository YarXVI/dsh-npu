/**
 * 1.9.82：KV 策略默认值（用户要求：固定 Q8 + Flash Attention + 默认落盘复用）。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyKvDefaults, argsForSlot } from '../lib/startup-args.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-kv-'))

test('1.9.82：默认补 -ctk/-ctv q8_0、-fa on、cache-ram、cache-idle-slots、落盘目录', () => {
  const dir = tmp()
  const args = applyKvDefaults(['-m', 'a.gguf', '-ngl', 'all'], dir)
  assert.equal(args[args.indexOf('-ctk') + 1], 'q8_0')
  assert.equal(args[args.indexOf('-ctv') + 1], 'q8_0')
  assert.equal(args[args.indexOf('-fa') + 1], 'on')
  assert.equal(args[args.indexOf('--cache-ram') + 1], '4096')
  assert.ok(args.includes('--cache-idle-slots'))
  assert.equal(args[args.indexOf('--slot-save-path') + 1], path.join(dir, '.cache', 'kv'))
  assert.ok(fs.existsSync(path.join(dir, '.cache', 'kv')), '落盘目录要建好')
})

test('1.9.82：用户显式写的参数不被覆盖、不重复', () => {
  const args = applyKvDefaults([
    '-m', 'a.gguf', '-ctk', 'q4_0', '-fa', 'off', '--cache-ram', '1024', '--no-cache-idle-slots', '--slot-save-path', 'D:/kv',
  ], '')
  assert.equal(args.filter((a) => a === '-ctk').length, 1)
  assert.equal(args[args.indexOf('-ctk') + 1], 'q4_0', '用户设了 q4_0 就不能改回 q8_0')
  assert.equal(args[args.indexOf('-fa') + 1], 'off')
  assert.equal(args[args.indexOf('--cache-ram') + 1], '1024')
  assert.ok(!args.includes('--cache-idle-slots'), '用户关了就不能再打开')
  assert.equal(args[args.indexOf('--slot-save-path') + 1], 'D:/kv')
  assert.equal(args.filter((a) => a === '-ctv').length, 1, '没设的项仍然补默认')
})

test('1.9.82：argsForSlot 工厂对 llama.cpp 槽位补默认，FLM 不补', () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'frameworks'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'frameworks', 'startup-args.json'), JSON.stringify({
    _readme: 'x',
    llamacpp: { label: 'llama.cpp', args: ['-m', '{model}', '--port', '{port}', '-c', '{ctx}', '-ngl', 'all'] },
    flm: { label: 'flm', args: ['serve', '{model}', '--port', '{port}'] },
  }))
  const factory = argsForSlot(dir)
  const llama = factory({ id: 'm', backend: 'llamacpp-cuda', model: 'a.gguf', contextWindow: 4096 })
  assert.ok(llama.includes('-ctk') && llama.includes('-fa'), 'llama.cpp 应补 KV 默认：' + llama.join(' '))
  assert.ok(String(llama[llama.indexOf('--slot-save-path') + 1]).includes(path.join('.cache', 'kv')))
  const flm = factory({ id: 'f', backend: 'flm', model: 'qwen' })
  assert.ok(!flm.includes('-ctk'), 'FLM 不该出现 llama.cpp 的参数')
})

test('1.9.82：启动参数里写死 -c 16384 时，槽位 contextWindow 不能覆盖它', () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'frameworks'), { recursive: true })
  const write = (args) => fs.writeFileSync(path.join(dir, 'frameworks', 'startup-args.json'), JSON.stringify({
    _readme: 'x', llamacpp: { label: 'llama.cpp', args }, flm: { label: 'flm', args: ['serve', '{model}'] },
  }))
  const slot = { id: 'm', backend: 'llamacpp-cuda', model: 'x.gguf', contextWindow: 4096 }

  // 用户显式写死 16384 → 必须保留 16384（并打锁标记）
  write(['-m', '{model}', '--port', '{port}', '-c', '16384'])
  const fixed = argsForSlot(dir)(slot)
  assert.equal(fixed[fixed.indexOf('-c') + 1], '16384', '用户写死的 16K 不能被面板 4096 覆盖')
  assert.equal(fixed.__ctxLocked, true, '要打上「上下文已锁定」标记，supervisor 才不会再覆盖')

  // 占位符 → 跟随槽位 contextWindow（保留 1.9.77 的行为）
  write(['-m', '{model}', '--port', '{port}', '-c', '{ctx}'])
  const placeholder = argsForSlot(dir)(slot)
  assert.equal(placeholder[placeholder.indexOf('-c') + 1], '4096', '{ctx} 应跟随槽位设置')
  assert.equal(placeholder.__ctxLocked, undefined, '占位符不能锁定')

  // --ctx-size=16384 的写法同样识别
  write(['-m', '{model}', '--port', '{port}', '--ctx-size=16384'])
  const eq = argsForSlot(dir)(slot)
  assert.equal(eq.__ctxLocked, true, '--ctx-size=N 也要锁定')
})

import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { NpuSupervisor } from '../lib/supervisor.mjs'

test('1.9.82：supervisor 不覆盖启动参数里写死的上下文', async (t) => {
  const calls = []
  t.mock.method(childProcess, 'spawn', (exe, args) => {
    const proc = Object.assign(new EventEmitter(), { exitCode: 0 })
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.pid = 4242
    calls.push({ exe, args })
    return proc
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  const sup = new NpuSupervisor({
    slots: [{ id: 'm', backend: 'llamacpp-cuda', model: 'x.gguf', contextWindow: 4096, args: ['-m', 'x', '-c', '4096'] }],
    argsFor: () => {
      const a = ['-m', 'x', '--port', '{port}', '-c', '16384']
      Object.defineProperty(a, '__ctxLocked', { value: true, enumerable: false })
      return a
    },
    lazyLoad: () => ({ moeAuto: false }),
    readyTimeoutSec: 3,
    log: () => {},
  })
  sup._probe = async () => true
  const s = sup.slots.get('m')
  await sup._spawn(s, s.generation)
  const args = calls[0].args
  const i = args.indexOf('-c')
  assert.equal(args[i + 1], '16384', '写死的 16384 不能被槽位 4096 覆盖')
  assert.ok(args.includes('-ctk'), 'KV 默认仍然要补')
})
