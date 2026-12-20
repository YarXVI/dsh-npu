/**
 * 1.9.80：Strata 前台托管（用户要求「严格按照 llama.cpp 一样内置」）。
 *
 * 验证四件事：
 *   1. `strata serve` 的参数形状（前台、jsonl 事件、ready-file）；
 *   2. run config 与本次启动期望的一致性判断（不一致要回退 launch 重新生成）；
 *   3. startStrataServe 能解析 ready / failed / 提前退出；
 *   4. 服务层：配置匹配时由插件 spawn（不再走 launch 的后台服务），并且
 *      serve 进程会被挂进 Job Object、stop 时被杀掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  strataServeArgv, serveConfigMatches, strataServeConfigPath, startStrataServe,
} from '../lib/strata.mjs'
import { createStrataService } from '../lib/strata-service.mjs'

function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-strata-serve-'))
  const root = path.join(dir, 'terminal', '1.0.0')
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '# fake')
  fs.mkdirSync(path.join(dir, 'launch'), { recursive: true })
  return { dir, root }
}

function writeConfig(dir, preset, over) {
  const cfg = {
    args: ['--model', 'D:\\models\\Qwen4-Compact.strata', '--max-ctx', '8192'],
    gpu: 0,
    ...over,
  }
  fs.writeFileSync(path.join(dir, 'launch', preset + '.json'), JSON.stringify(cfg))
  return cfg
}

function fakeChild() {
  const child = new EventEmitter()
  child.pid = 4242
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.kill = () => { child.exitCode = 0 }
  return child
}

/** 立刻吐一个 ready 事件的假 spawn */
function readySpawn(port = 12345, modelId = 'qwen4-custom-chat') {
  return () => {
    const child = fakeChild()
    setTimeout(() => {
      child.stdout.write(JSON.stringify({ schema_version: 1, event: 'starting', pid: 4242 }) + '\n')
      child.stdout.write(JSON.stringify({
        schema_version: 1, event: 'ready', pid: 4242, bound_port: port,
        api_url: 'http://127.0.0.1:' + port, model_id: modelId,
      }) + '\n')
    }, 1)
    return child
  }
}

test('1.9.80：strata serve 的参数是前台形态（jsonl 事件 + ready-file）', () => {
  const argv = strataServeArgv({}, {
    configPath: 'D:\\d\\launch\\dsh-chat.json',
    port: 41999,
    readyFile: 'C:\\tmp\\r.json',
    shutdownTimeout: 30,
  })
  assert.equal(argv[0], 'serve')
  assert.deepEqual(argv.slice(0, 2), ['serve', '--config'])
  assert.ok(argv.includes('--output') && argv[argv.indexOf('--output') + 1] === 'jsonl')
  assert.equal(argv[argv.indexOf('--port') + 1], '41999')
  assert.equal(argv[argv.indexOf('--ready-file') + 1], 'C:\\tmp\\r.json')
  assert.equal(argv[argv.indexOf('--shutdown-timeout') + 1], '30')
})

test('1.9.80：run config 与本次期望不一致时不硬跑（回退 launch）', () => {
  const cfg = { args: ['--model', 'D:\\m\\A.strata', '--max-ctx', '8192'], gpu: 0 }
  assert.equal(serveConfigMatches(cfg, { modelPath: 'D:\\m\\A.strata', context: 8192, gpu: '0' }), true)
  assert.equal(serveConfigMatches(cfg, { modelPath: 'D:\\m\\B.strata', context: 8192 }), false, '换模型必须重建')
  assert.equal(serveConfigMatches(cfg, { modelPath: 'D:\\m\\A.strata', context: 4096 }), false, '改上下文必须重建')
  assert.equal(serveConfigMatches(cfg, { modelPath: 'D:\\m\\A.strata', context: 8192, gpu: '1' }), false, '换卡必须重建')
  assert.equal(serveConfigMatches(null, {}), false)
})

test('1.9.80：run config 就在 <Strata 根>/launch/<preset>.json', () => {
  const { dir, root } = tmpRoot()
  writeConfig(dir, 'dsh-chat-strata')
  const p = strataServeConfigPath({ root }, 'dsh-chat-strata')
  assert.equal(p, path.join(dir, 'launch', 'dsh-chat-strata.json'))
  assert.equal(strataServeConfigPath({ root }, 'nope'), path.join(dir, 'launch', 'nope.json'))
})

test('1.9.80：startStrataServe 解析 ready 事件（端口 / 模型 id / pid）', async () => {
  const launcher = { root: 'D:\\x', python: 'python.exe', script: 'strata.py' }
  const r = await startStrataServe(launcher, {
    configPath: 'D:\\x\\launch\\p.json', port: 41999, timeoutMs: 5000, spawn: readySpawn(41999, 'm-1'),
  })
  assert.equal(r.ok, true)
  assert.equal(r.port, 41999)
  assert.equal(r.modelId, 'm-1')
  assert.equal(r.pid, 4242)
})

test('1.9.80：startStrataServe 遇到 failed 事件 / 提前退出要 reject', async () => {
  const launcher = { root: 'D:\\x', python: 'python.exe', script: 'strata.py' }
  await assert.rejects(
    startStrataServe(launcher, {
      configPath: 'D:\\x\\launch\\p.json', port: 41999, timeoutMs: 5000,
      spawn: () => {
        const child = fakeChild()
        setTimeout(() => child.stdout.write(JSON.stringify({ event: 'failed', phase: 'startup', exit_code: 6 }) + '\n'), 1)
        return child
      },
    }),
    /strata serve 启动失败/,
  )
  await assert.rejects(
    startStrataServe(launcher, {
      configPath: 'D:\\x\\launch\\p.json', port: 41999, timeoutMs: 5000,
      spawn: () => {
        const child = fakeChild()
        setTimeout(() => { child.exitCode = 7; child.emit('exit', 7, null) }, 1)
        return child
      },
    }),
    /提前退出/,
  )
})

test('1.9.80：配置匹配时由插件前台拉起 serve（不再走 launch 的后台服务）', async () => {
  const { dir, root } = tmpRoot()
  const preset = 'dsh-chat-strata'
  writeConfig(dir, preset)
  let assigned = 0
  const calls = []
  const svc = createStrataService({
    getConfig: () => ({ dataRoot: dir, strataExe: root, strataStartTimeoutSec: 120 }),
    log: () => {},
    assign: (pid) => { assigned = pid; return true },
    spawn: (...args) => { calls.push(args); return readySpawn(42001, 'qwen4-x').apply(null, args) },
  })
  const slot = { id: 'chat-strata', backend: 'strata', model: 'D:\\models\\Qwen4-Compact.strata', contextWindow: 8192 }
  const r = await svc.start(slot)
  assert.equal(r.ok, true)
  assert.equal(r.port, 42001)
  assert.equal(r.mode, 'serve', '应走前台托管分支')
  assert.equal(assigned, 4242, 'serve 进程要挂进 Job Object')
  assert.equal(calls.length, 1, '只应 spawn 一次（没有回退 launch）')
  const argv = calls[0][1]
  assert.ok(argv.includes('serve'), '起的应是 serve 子命令：' + argv.join(' '))
  // 1.9.81：ready 文件必须落在数据根，不许写系统 temp
  const readyArg = argv[argv.indexOf('--ready-file') + 1]
  assert.ok(String(readyArg).startsWith(path.join(dir, '.cache', 'strata')), '--ready-file 应在数据根下：' + readyArg)
  const snap = svc.snapshot()
  assert.equal(snap.length, 1)
  assert.equal(snap[0].mode, 'serve')
  assert.equal(snap[0].child, undefined, 'snapshot 不能把 ChildProcess 交给面板')

  // stop：杀掉子进程后记录要清掉
  const rec = svc.snapshot()[0]
  assert.equal(rec.owned, true)
  const stop = await svc.stop(slot)
  assert.equal(stop.ok, true)
  assert.equal(svc.snapshot().length, 0)
})
