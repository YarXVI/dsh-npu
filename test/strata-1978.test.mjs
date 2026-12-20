/**
 * 1.9.78：第六框架 Strata 的接入层测试。
 *
 * 这里**不真装 Strata、不起 Python**：所有 CLI 交互都通过注入的 spawn 替身，
 * 断言的是「命令怎么拼、输出怎么解析、失败怎么说」这三件事。
 * 真机验证（真的起一个 Qwen 模型）在 README/CHANGELOG 里单独记，测试不依赖它。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  parseLastJson,
  resolveStrataLauncher,
  shortError,
  strataLaunch,
  strataPresetFor,
  strataScanModel,
  strataStop,
  strataRunning,
  strataSlug,
} from '../lib/strata.mjs'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-strata-'))

/**
 * 假的 spawn：记录 argv，按脚本回放 stdout/stderr 与退出码。
 * 返回一个与 child_process.ChildProcess 形状兼容的替身（stdout/stderr 是 EventEmitter）。
 */
function fakeSpawn(script) {
  const calls = []
  const spawn = (exe, argv, opts) => {
    calls.push({ exe, argv, opts })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => { child.killed = true }
    const out = typeof script === 'function' ? script(exe, argv) : script
    setImmediate(() => {
      if (out.stdout) child.stdout.emit('data', out.stdout)
      if (out.stderr) child.stderr.emit('data', out.stderr)
      child.emit('close', out.code == null ? 0 : out.code, null)
    })
    return child
  }
  return { spawn, calls }
}

/** 造一个「文件确实存在」的假安装树（resolveStrataLauncher 会 stat 它们） */
function fakeInstall(root) {
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '')
  return { root, python: path.join(root, 'python', 'python.exe'), script: path.join(root, 'strata.py'), source: 'exe-dir' }
}

/* ------------------------------------------------------------------ 路径 */

test('1.9.78 resolveStrataLauncher：目录 / python.exe / strata.py / strata.cmd 四种形态都能归一', () => {
  const dir = tmpDir()
  const root = path.join(dir, 'current')
  const want = fakeInstall(root)

  assert.equal(resolveStrataLauncher(root, { LOCALAPPDATA: dir }).python, want.python, '给根目录')
  assert.equal(resolveStrataLauncher(want.python, { LOCALAPPDATA: dir }).script, want.script, '给 python.exe')
  assert.equal(resolveStrataLauncher(want.script, { LOCALAPPDATA: dir }).python, want.python, '给 strata.py')

  // strata.cmd 在 <root>\bin\ 下，要反推回 <root>
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
  const cmd = path.join(root, 'bin', 'strata.cmd')
  fs.writeFileSync(cmd, '@echo off')
  assert.equal(resolveStrataLauncher(cmd, { LOCALAPPDATA: dir }).python, want.python, '给 strata.cmd')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.78 resolveStrataLauncher：默认根是 %LOCALAPPDATA%\\Strata\\terminal\\current；没有就返回 null', () => {
  const dir = tmpDir()
  const root = path.join(dir, 'Strata', 'terminal', 'current')
  const want = fakeInstall(root)
  assert.equal(resolveStrataLauncher('', { LOCALAPPDATA: dir }).root, want.root, '默认根')
  // 换一个没有安装的 LOCALAPPDATA + 空的 PATH → 必须返回 null（不能瞎猜一个路径）
  assert.equal(resolveStrataLauncher('', { LOCALAPPDATA: path.join(dir, 'nope'), PATH: '' }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* -------------------------------------------------------------- 输出解析 */

test('1.9.78 parseLastJson：一行一个 JSON，取最后一个；夹杂进度行也能找到它', () => {
  const text = [
    '    Strata Terminal',
    '{"schema_version":1,"ok":true,"plan":{"a":1}}',
    '    Downloading engine...',
    '{"schema_version":1,"ok":true,"serving":true,"urls":["http://127.0.0.1:8097"]}',
    'not json at all',
  ].join('\r\n')
  assert.equal(parseLastJson(text).urls[0], 'http://127.0.0.1:8097')
  assert.equal(parseLastJson(''), null)
  assert.equal(parseLastJson('{"broken":'), null)
})

test('1.9.78 shortError：优先 stdout 里的 error.message，其次 stderr 尾巴', () => {
  assert.equal(shortError({ stdout: '{"ok":false,"error":{"message":"模型不支持"}}', stderr: 'x' }), '模型不支持')
  assert.equal(shortError({ stdout: '', stderr: 'line1\nline2\n' }), 'line1 line2')
  assert.equal(shortError(null), '（无输出）')
})

/* ------------------------------------------------------------ launch 拼装 */

test('1.9.78 strataLaunch：命令显式、无 shell，端口/上下文/预设都进 argv，成功解析真实端口', async () => {
  const dir = tmpDir()
  const model = path.join(dir, 'x.gguf')
  fs.writeFileSync(model, 'gguf')
  const fake = fakeSpawn({ stdout: '{"ok":true,"serving":true,"urls":["http://127.0.0.1:8123"],"profile":"launch-dsh-chat","reused":false}' + '\n', code: 0 })
  const launcher = fakeInstall(path.join(dir, 'root'))

  const r = await strataLaunch(launcher, { modelPath: model, preset: 'dsh-chat', port: 8123, context: 32768, vision: 'off', spawn: fake.spawn })

  assert.equal(r.ok, true)
  assert.equal(r.port, 8123, '端口应取 urls 里的真实值')
  assert.equal(r.profile, 'launch-dsh-chat')
  assert.equal(fake.calls.length, 1)
  const argv = fake.calls[0].argv
  assert.equal(argv[0], launcher.script, '直接跑 strata.py（不经 .cmd，路径不会被 shell 解释）')
  // 关键参数一个都不能少
  for (const token of ['launch', '--model-path', model, '--custom-label', '--save-preset', 'dsh-chat',
    '--port', '8123', '--access', 'local', '--no-api-key', '--yes', '--no-tui', '--output', 'json',
    '--context', '32768', '--vision', 'off']) {
    assert.ok(argv.includes(token), 'argv 应包含 ' + token + '：' + argv.join(' '))
  }
  // 安全：没有 --restart（那会停掉用户自己用 Strata 起的服务）
  assert.ok(!argv.includes('--restart'), '不能带 --restart')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.78 strataLaunch：serving:false / 非零退出 / 无输出 都要变成一句能读的原因', async () => {
  const dir = tmpDir()
  const model = path.join(dir, 'x.gguf')
  fs.writeFileSync(model, 'gguf')
  const launcher = fakeInstall(path.join(dir, 'root'))

  const notServing = fakeSpawn({ stdout: '{"ok":true,"serving":false,"engine_problem":"引擎起不来：缺少显卡驱动"}\n' })
  const r1 = await strataLaunch(launcher, { modelPath: model, preset: 'p', port: 8000, spawn: notServing.spawn })
  assert.equal(r1.ok, false)
  assert.match(r1.reason, /缺少显卡驱动/)

  const failed = fakeSpawn({ stdout: '', stderr: 'this model type is not supported by the Strata engine', code: 7 })
  const r2 = await strataLaunch(launcher, { modelPath: model, preset: 'p', port: 8000, spawn: failed.spawn })
  assert.equal(r2.ok, false)
  assert.match(r2.reason, /not supported/)

  // 端口非法必须在启动前就拒绝（不能把非法值传给 CLI）
  await assert.rejects(strataLaunch(launcher, { modelPath: model, preset: 'p', port: 0, spawn: fakeSpawn({}).spawn }), /端口不合法/)
  // 模型不存在也要在启动前拒绝
  await assert.rejects(strataLaunch(launcher, { modelPath: path.join(dir, 'nope.gguf'), preset: 'p', port: 8000, spawn: fakeSpawn({}).spawn }), /模型路径不存在/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.78 strataStop：按 preset 停，不按端口猜', async () => {
  const dir = tmpDir()
  const launcher = fakeInstall(path.join(dir, 'root'))
  const fake = fakeSpawn({ stdout: 'Stopped chat.\n', code: 0 })
  const r = await strataStop(launcher, 'dsh-chat', { spawn: fake.spawn })
  assert.equal(r.ok, true)
  assert.deepEqual(fake.calls[0].argv, [launcher.script, 'launch', '--stop', '--preset', 'dsh-chat'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('1.9.78 strataRunning：解析 launch --status 的 running[]', async () => {
  const dir = tmpDir()
  const launcher = fakeInstall(path.join(dir, 'root'))
  const fake = fakeSpawn({ stdout: '{"ok":true,"running":[{"name":"dsh-chat","state":"ready","url":"http://127.0.0.1:8123"}]}\n' })
  const r = await strataRunning(launcher, { spawn: fake.spawn })
  assert.equal(r.ok, true)
  assert.deepEqual(r.running, [{ name: 'dsh-chat', state: 'ready', url: 'http://127.0.0.1:8123' }])
  fs.rmSync(dir, { recursive: true, force: true })
})

/* --------------------------------------------------------------- 模型校验 */

test('1.9.78 strataScanModel：use 为空 + problems 非空 = 不支持（这是添加槽位时挡住错模型的依据）', async () => {
  const dir = tmpDir()
  const model = path.join(dir, 'ling.gguf')
  fs.writeFileSync(model, 'gguf')
  const launcher = fakeInstall(path.join(dir, 'root'))

  const bad = fakeSpawn({
    stdout: JSON.stringify({
      ok: true, use: null,
      files: [{ role: 'model', arch: 'bailingmoe3', family: null }],
      problems: ['Strata does not know this model'],
    }) + '\n',
  })
  const r1 = await strataScanModel(launcher, model, { spawn: bad.spawn })
  assert.equal(r1.ok, false)
  assert.match(r1.reason, /does not know/)
  assert.equal(r1.arch, 'bailingmoe3')

  const good = fakeSpawn({
    stdout: JSON.stringify({
      ok: true, use: { files: [] },
      files: [{ role: 'model', arch: 'qwen4exp', family: 'qwen' }],
      problems: [],
    }) + '\n',
  })
  const r2 = await strataScanModel(launcher, model, { spawn: good.spawn })
  assert.equal(r2.ok, true)
  assert.equal(r2.family, 'qwen')

  // 路径不存在时不 spawn，直接给原因
  const r3 = await strataScanModel(launcher, path.join(dir, 'nope.gguf'), { spawn: bad.spawn })
  assert.equal(r3.ok, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------------------ 命名 */

test('1.9.78 预设名/槽位名：稳定、可读、只含 Strata 认的字符', () => {
  assert.equal(strataSlug('chat-llamacpp-vulkan'), 'chat-llamacpp-vulkan')
  assert.equal(strataSlug('Chat / 视觉 v2'), 'chat-v2')
  assert.equal(strataSlug(''), 'slot')
  assert.equal(strataPresetFor('translate-llamacpp-cuda'), 'dsh-translate-llamacpp-cuda')
  // 同一个槽位 id 每次都必须得到同一个 preset，否则 stop 找不到 start 起的那个
  assert.equal(strataPresetFor('a b c'), strataPresetFor('a b c'))
})

/* ------------------------------------------------ 回归：配置层与装配层 */

test('1.9.78 配置归一化：strata 槽位的 backend/model/args 往返不丢', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const raw = {
    schema: 2,
    slots: [{
      id: 'chat-strata',
      backend: 'strata',
      model: 'C:\\Users\\x\\AppData\\Local\\Strata\\Strata-data\\models\\qwen4-35b-a3b\\Qwen4-35B-A3B-Compact.strata',
      alias: 'chat',
      role: 'chat',
      args: [],
      contextWindow: 8192,
      idleSec: 180,
    }],
  }
  const { config } = normalizeConfig(raw)
  const s = config.slots.find((x) => x.id === 'chat-strata')
  assert.ok(s, '槽位必须还在')
  assert.equal(s.backend, 'strata-cuda', '旧自动 strata 迁移到具体变体，不能被推断改回 flm/llamacpp')
  assert.match(s.model, /Compact\.strata$/, 'model 路径必须原样保留')
  // 项目约定：空 args 不落盘（normalizeSlot 会删掉空数组），下游也不依赖它
  assert.ok(s.args === undefined || (Array.isArray(s.args) && s.args.length === 0),
    'args 不能变成 llama.cpp 的启动模板')
})

test('1.9.78 装配层回归：addSlot 对 strata 不能直接用 svc.slotFor(backend) 构造槽位', () => {
  /**
   * 真机 bug：slotFor 只认 llamacpp* 前缀，传 'strata' 返回 null；
   * 展开 null 得到空对象，于是落盘一个没有 model/backend 的空槽位。
   * 这条测试守的就是「别再退回那种写法」。
   */
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const start = src.indexOf('addSlot: async')
  const end = src.indexOf('renameSlot: async', start)
  const seg = src.slice(start, end > start ? end : start + 12000)
  assert.match(seg, /isStrataBackend\(backend\)/, 'addSlot 必须有 Strata 家族专用分支')
  assert.doesNotMatch(seg, /const fresh = svc\.slotFor\(backend, modelPath/,
    '不能再对 strata 直接调 slotFor(backend) —— 它返回 null')
})

test('1.9.78 preset 名与 Strata 的 S.slug 对齐（数字开头加 l、点号变横线）', () => {
  // S.slug: [a-z0-9_-] only, 首字符必须是字母
  assert.equal(strataSlug('1chat'), 'l1chat')
  assert.equal(strataSlug('a.b'), 'a-b')
  assert.equal(strataSlug('dsh-chat-strata'), 'dsh-chat-strata')
  assert.equal(strataPresetFor('chat-strata'), 'dsh-chat-strata')
})
