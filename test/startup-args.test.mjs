/** 启动参数文件：默认生成 / 占位符 / 坏 JSON 回退 / 框架归属 / 恢复默认 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  startupArgsFile, ensureStartupArgsFile, readStartupArgs, substituteArgs,
  frameworkOfSlot, argsForSlot, resetStartupArgsFile, DEFAULT_STARTUP_ARGS,
} from '../lib/startup-args.mjs'

function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-args-'))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('文件不存在时生成带说明的默认文件', () => {
  const t = tmpRoot()
  try {
    const file = ensureStartupArgsFile(t.dir)
    assert.equal(file, startupArgsFile(t.dir))
    assert.ok(fs.existsSync(file))
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.ok(j._readme)
    assert.deepEqual(j.flm.args, DEFAULT_STARTUP_ARGS.flm.args)
    assert.ok(j.llamacpp.args.includes('{ctx}'))
  } finally { t.cleanup() }
})

test('占位符替换：model / serveModel / port / ctx', () => {
  assert.deepEqual(substituteArgs(['serve', '{model}', '--port', '{port}', '--ctx-len', '{ctx}'], {
    model: 'qwen3.5:0.8b', port: 51234, ctx: 8192,
  }), ['serve', 'qwen3.5:0.8b', '--port', '51234', '--ctx-len', '8192'])
  assert.deepEqual(substituteArgs(['{serveModel}'], { model: 'a', serveModel: 'b' }), ['b'])
})

test('坏 JSON 整体回退默认并报错，不会抛异常', () => {
  const t = tmpRoot()
  try {
    const file = startupArgsFile(t.dir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ not json')
    const loaded = readStartupArgs(t.dir)
    assert.equal(loaded.errors.length, 1)
    assert.deepEqual(loaded.entries.flm.args, DEFAULT_STARTUP_ARGS.flm.args)
  } finally { t.cleanup() }
})

test('自定义 args 生效；args 不是字符串数组时该框架回退默认', () => {
  const t = tmpRoot()
  try {
    const file = startupArgsFile(t.dir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({
      flm: { args: ['serve', '{model}', '--port', '{port}', '--quiet', '--pmode', 'turbo'] },
      llamacpp: { args: 'oops' },
    }))
    const loaded = readStartupArgs(t.dir)
    assert.ok(loaded.entries.flm.args.includes('turbo'))
    assert.deepEqual(loaded.entries.llamacpp.args, DEFAULT_STARTUP_ARGS.llamacpp.args)
    assert.equal(loaded.errors.length, 1)
  } finally { t.cleanup() }
})

test('框架归属：有 -m 参数的是 llama.cpp，其余是 FLM', () => {
  assert.equal(frameworkOfSlot({ args: ['-m', '{model}', '--port', '{port}'] }), 'llamacpp')
  assert.equal(frameworkOfSlot({ args: ['serve', '{model}', '--port', '{port}'] }), 'flm')
  assert.equal(frameworkOfSlot({ framework: 'llamacpp', args: [] }), 'llamacpp')
})

test('argsForSlot：文件模板 > 槽位 args，并完成占位符替换', () => {
  const t = tmpRoot()
  try {
    ensureStartupArgsFile(t.dir)
    const loaded = readStartupArgs(t.dir)
    const slot = { model: 'qwen3.5:0.8b', port: 50001, contextWindow: 4096, args: ['serve', '{model}'] }
    const args = argsForSlot(slot, loaded)
    // 期望值由内置默认模板推导（1.5.0 默认串新增 --host / --ctx-len，不再写死字面量），
    // 断言价值不变：文件模板优先于槽位自带 args，且占位符全部替换。
    const expected = substituteArgs(DEFAULT_STARTUP_ARGS.flm.args, {
      model: 'qwen3.5:0.8b', serveModel: 'qwen3.5:0.8b', port: 50001, ctx: 4096,
    })
    assert.deepEqual(args, expected)
    assert.notDeepEqual(args, slot.args, '不能直接沿用槽位自带 args')
    assert.equal(args.includes('{model}') || args.includes('{port}') || args.includes('{ctx}'), false, '占位符必须全部替换')
    assert.deepEqual(args.slice(0, 2), ['serve', 'qwen3.5:0.8b'])
    assert.ok(args.includes('--port') && args.includes('50001'))
    // 安全加固回归：默认模板必须绑定回环地址，不能监听 0.0.0.0
    assert.ok(args.includes('--host') && args[args.indexOf('--host') + 1] === '127.0.0.1')
  } finally { t.cleanup() }
})

test('恢复默认：改坏后 reset 能回到默认内容', () => {
  const t = tmpRoot()
  try {
    ensureStartupArgsFile(t.dir)
    const file = startupArgsFile(t.dir)
    fs.writeFileSync(file, JSON.stringify({ flm: { args: ['x'] } }))
    resetStartupArgsFile(t.dir)
    const loaded = readStartupArgs(t.dir)
    assert.deepEqual(loaded.entries.flm.args, DEFAULT_STARTUP_ARGS.flm.args)
    assert.equal(loaded.errors.length, 0)
  } finally { t.cleanup() }
})

test('startup-args：ensureStartupArgsFile 能在文件缺失时补齐（「打开参数文件」无反应的前提）', async () => {
  // 1.9.11 用户反馈「打开参数文件无法正常使用」：
  // 旧实现只 mkdir 父目录、不创建文件，而 explorer /select,<不存在的文件> 静默失败。
  // 修复是「打开前先按默认模板补齐」，这里锁定补齐这一环真的有效。
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { startupArgsFile, ensureStartupArgsFile, readStartupArgs } = await import('../lib/startup-args.mjs')
  const root = path.join(os.tmpdir(), 'dnp-args-test-' + Date.now())
  fs.mkdirSync(root, { recursive: true })
  try {
    const file = startupArgsFile(root)
    assert.equal(fs.existsSync(file), false, '前置条件：文件本来不存在')
    ensureStartupArgsFile(root)
    assert.equal(fs.existsSync(file), true, '补齐后文件必须真实存在，否则 explorer 定位不到')
    const loaded = readStartupArgs(root)
    assert.equal(loaded.exists, true, '读回来必须标记文件已存在')
    assert.equal(loaded.errors.length, 0, '补齐出的文件必须能被干净解析（无错误）')
    assert.ok(loaded.entries && Object.keys(loaded.entries).length, '要有默认参数条目')
    // 幂等：再调一次不能把用户已改的内容覆盖掉
    const before = fs.readFileSync(file, 'utf8')
    ensureStartupArgsFile(root)
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'ensure 必须幂等，不能覆盖已有文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
