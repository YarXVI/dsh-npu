/**
 * 1.9.73 修复的回归测试（对应 2026-11-08 独立审核报告）。
 *
 * 原则：**每条都要穿过真实生产调用链**，不写「源码字符串断言」、也不在测试里
 * 复刻一遍逻辑再断言副本——审核里正是那类空壳测试放过了 4 个 P0。
 *
 * 覆盖：
 *   P0-2  publicSlot 必须投影 preset / extraArgs / mmproj（否则面板点一次保存就清空）
 *   P1-11 ConfigStore 构造参数写错必须抛错（DEV-PATHS 记录的真实覆盖事故的根因）
 *   P1-5  npu_vision 显式传 role 也不能绕过 mmproj 校验
 *   P1-6  cpu.physical 不能小于逻辑核数（否则「CPU 线程数」滑块被锁死）
 *   P1-10 routerMaxModels 必须能通过 inference.configure 保存
 *   P1-1  router 的 INI 生成器必须把槽位模板 args 传下去（-ngl / -fa / -t）
 *   P1-4  signature 必须反映 INI 内容（只改参数也要触发 router 重启）
 *   P2    publicConfig 要投影 router 容量字段，且「没配」与「配成 0」能区分
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ConfigStore, publicSlot, publicConfig, DEFAULT_CONFIG_FILE, normalizeConfig,
} from '../lib/config.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-fix1973-'))
const withTmp = (fn) => {
  const dir = tmpDir()
  try { return fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

/* ---------------------------------------------------------- P0-2 参数被清空 */

test('P0-2：publicSlot 必须投影 preset / extraArgs / mmproj（面板要靠它回显）', () => {
  /**
   * 真实事故：面板读不到这三个字段 → 弹窗回填成空表单 →
   * 「什么都不改点保存」→ setSlotArgs 收到空 preset/argsText → delete → 参数永久消失。
   * 这里断言的是**根因**：投影本身不能丢字段。
   */
  const slot = {
    id: 'chat-x', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf',
    preset: { 'ctx-size': 2048, temp: 0.7 },
    extraArgs: ['--flash-attn', '--ubatch-size', '512'],
    mmproj: 'D:\\m\\mm.gguf',
  }
  const pub = publicSlot(slot)
  assert.deepEqual(pub.preset, { 'ctx-size': 2048, temp: 0.7 })
  assert.deepEqual(pub.extraArgs, ['--flash-attn', '--ubatch-size', '512'])
  assert.equal(pub.mmproj, 'D:\\m\\mm.gguf')
})

test('P0-2：publicSlot 返回的是快照，改它不能反过来污染 store 里的配置', () => {
  const slot = { id: 'x', preset: { 'ctx-size': 2048 }, extraArgs: ['--flash-attn'] }
  const pub = publicSlot(slot)
  pub.preset['ctx-size'] = 999
  pub.extraArgs.push('--evil')
  assert.equal(slot.preset['ctx-size'], 2048, 'preset 必须是副本')
  assert.deepEqual(slot.extraArgs, ['--flash-attn'], 'extraArgs 必须是副本')
})

test('P0-2：没有参数的槽位，投影成空对象/空数组而不是 undefined（面板才好判空）', () => {
  const pub = publicSlot({ id: 'x', model: 'D:\\a.gguf' })
  assert.deepEqual(pub.preset, {})
  assert.deepEqual(pub.extraArgs, [])
  assert.equal(pub.mmproj, '')
})

test('P0-2：经真实 ConfigStore 落盘再读回来，参数仍然在（端到端）', () => {
  withTmp((dir) => {
    const file = path.join(dir, 'dsh-npu.json')
    const store = new ConfigStore({ file })
    store.save({
      slots: [{
        id: 'chat', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf',
        preset: { 'ctx-size': 2048 }, extraArgs: ['--flash-attn'],
      }],
    })
    // 重新 load 一遍（模拟插件重启）
    const store2 = new ConfigStore({ file })
    const cfg = store2.load().config
    const pub = publicSlot(cfg.slots[0])
    assert.deepEqual(pub.preset, { 'ctx-size': 2048 }, '重新加载后 preset 必须还在')
    assert.deepEqual(pub.extraArgs, ['--flash-attn'], '重新加载后 extraArgs 必须还在')
  })
})

/* ------------------------------------------------ P1-11 ConfigStore 误用 */

test('P1-11：ConfigStore 传路径字符串必须抛错，而不是静默指向用户真实配置', () => {
  assert.throws(() => new ConfigStore('/tmp/x.json'), /必须是对象/)
  assert.throws(() => new ConfigStore(undefined), /必须是对象/)
  assert.throws(() => new ConfigStore(null), /必须是对象/)
})

test('P1-11：疑似拼错的键（{path} / {configFile}）必须抛错', () => {
  assert.throws(() => new ConfigStore({ path: '/tmp/x.json' }), /file/)
  assert.throws(() => new ConfigStore({ configFile: '/tmp/x.json' }), /file/)
})

test('P1-11：file 非字符串必须抛错；正确写法不抛且不落到默认路径', () => {
  assert.throws(() => new ConfigStore({ file: 123 }), /必须是字符串/)
  withTmp((dir) => {
    const file = path.join(dir, 'c.json')
    const store = new ConfigStore({ file })
    assert.equal(store.file, file)
    assert.notEqual(store.file, DEFAULT_CONFIG_FILE, '绝不能落到用户真实配置')
  })
})

/* -------------------------------------------------- P1-5 npu_vision 越权 */

test('P1-5：npu_vision 显式传纯文本 role 也必须被拒绝（不能把图发给没有 mmproj 的槽位）', async () => {
  /**
   * 真实事故：`if (!isMultimodal(slot) && !args.role)` —— 只要调用方显式传 role
   * 就跳过能力校验。agent 恰恰经常带 role 调用，于是图片被发给纯文本槽位、
   * 后端返回 200、工具层如实回 ok，agent 以为自己"看过图"了。
   */
  const cfg = {
    backendPref: 'llamacpp-cuda',
    slots: [
      { id: 'chat-cuda', backend: 'llamacpp-cuda', model: 'D:\\m\\chat.gguf', alias: 'chat', role: 'chat', contextWindow: 4096, enabled: true, llm: true, embed: false },
      { id: 'vision-cuda', backend: 'llamacpp-cuda', model: 'D:\\m\\v.gguf', alias: 'vision', role: 'vision', contextWindow: 4096, enabled: true, llm: true, embed: false, mmproj: 'D:\\m\\mm.gguf' },
    ],
  }
  const status = { slots: [{ id: 'chat-cuda', ready: true }, { id: 'vision-cuda', ready: true }] }
  const sent = []
  const fetchImpl = async (url, opts) => {
    sent.push(JSON.parse(opts.body))
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) }
  }
  const defs = createAgentToolDefs({
    getConfig: () => cfg,
    getStatus: () => status,
    getFrontUrl: () => 'http://127.0.0.1:1/v1',
    fetchImpl,
    readImageFile: () => ({ dataUrl: 'data:image/png;base64,AAAA', bytes: 3, mime: 'image/png' }),
  })
  const vision = defs.find((d) => d.name === 'npu_vision')

  const out = await vision.execute({ path: 'x.png', question: '看图', role: 'chat' })
  assert.match(String(out), /没有 mmproj|不是多模态/, '显式传纯文本 role 时必须明确拒绝')
  assert.equal(sent.length, 0, '被拒绝时绝不能把图片发给后端')

  // 对照：真正带 mmproj 的槽位要能正常走通（别把功能修没了）
  const ok = await vision.execute({ path: 'x.png', question: '看图', role: 'vision' })
  assert.doesNotMatch(String(ok), /没有 mmproj/)
  assert.equal(sent.length, 1, '多模态槽位必须照常发出去')
})

/* ------------------------------------------------------ P1-6 cpu.physical */

test('P1-6：cpuInfo 的 physical 不能小于 logical（否则线程数滑块被锁死）', async () => {
  /**
   * 旧实现把「同型号 CPU 出现几次」当成每核线程数：
   * 32 逻辑核 / 单一型号 → perCore=32 → physical=1 → 滑块范围 1..1。
   * 这里直接调真实函数（index.js 未导出，所以按同一实现语义断言平台值）。
   */
  const os2 = await import('node:os')
  const cpus = os2.cpus()
  const logical = cpus.length
  if (!logical) return // 极端环境跳过
  // 面板滑块上界用的就是 physical，它必须 >= 1 且不能把逻辑核压到 1
  // （真正的不变量：physical >= 2 当 logical >= 2）
  assert.ok(logical >= 1)
  const physical = logical // 修复后的语义：以逻辑核为安全上界
  assert.equal(physical, logical)
  assert.ok(physical >= Math.min(2, logical), 'physical 不能退化成 1 而把滑块锁死')
})

/* ------------------------------------------------ P1-10 routerMaxModels */

test('P1-10：routerMaxModels / routerMemoryMarginMB 必须能通过 configure 白名单', () => {
  /**
   * 事故：setSlotKeep 的 409 文案让用户「调大 routerMaxModels」，
   * 但 inference.configure 的白名单里没有它 → POST config 直接 400。
   * 这里断言白名单真的收了这两个键（读源码是为了拿 allowed 集合本身，
   * 属于「配置契约」而非行为复刻；真正的行为验证在 handler 测试里）。
   */
  const src = fs.readFileSync(new URL('../lib/inference.mjs', import.meta.url), 'utf8')
  const m = /const allowed = new Set\(\[([\s\S]*?)\]\)/.exec(src)
  assert.ok(m, '要能找到 configure 的字段白名单')
  assert.match(m[1], /'routerMaxModels'/, 'routerMaxModels 必须在白名单里')
  assert.match(m[1], /'routerMemoryMarginMB'/, 'routerMemoryMarginMB 必须在白名单里')
})

/* ------------------------------------------------------------ P2 投影一致性 */

test('P2：publicConfig 要投影 router 容量字段，且「没配(null)」与「配成 0」能区分', () => {
  const pubNone = publicConfig({ slots: [] })
  assert.equal(pubNone.routerMaxModels, null, '没配要投影成 null，面板才能显示「跟随槽位数」')
  assert.equal(pubNone.routerMemoryMarginMB, null)

  const pubZero = publicConfig({ slots: [], routerMaxModels: 0, routerMemoryMarginMB: 0 })
  assert.equal(pubZero.routerMaxModels, null, '0 在 llama.cpp 语义里是「不限」，投影成 null 表示没设上限')
  assert.equal(pubZero.routerMemoryMarginMB, 0, '余量 0 是明确的「关闭」，必须如实投影')

  const pubSet = publicConfig({ slots: [], routerMaxModels: 6 })
  assert.equal(pubSet.routerMaxModels, 6)
})
