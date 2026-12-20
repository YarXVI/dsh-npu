/**
 * router 模式单测（1.9.20）
 *
 * 覆盖：
 *   - INI 生成（段名消毒、去重、每模型独立参数、extraArgs 透传）
 *   - /v1/models 解析（loaded/unloaded/loading）
 *   - supervisor 的「哪些槽位走 router」判定
 *   - status 输出诚实标注 via=router
 *   - 关键约束：flm/oga 不进 router（二进制能力边界）
 *   - 时序陷阱：router 未就绪时不能把槽位标成 ready
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildPresetIni, presetSectionName, presetPath, parseRouterModels,
  routerArgs, usesRouter, writePreset,
} from '../lib/router-agent.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-router-test-'))

/* ------------------------------------------------------------ INI 生成 */

test('INI：每个槽位一段，段名用 alias 而不是路径', () => {
  const { text, sections } = buildPresetIni([
    { id: 'main', model: 'D:\\models\\a.gguf', alias: 'translator' },
    { id: 'memory', model: 'D:\\models\\b.gguf', alias: 'memory' },
  ])
  assert.match(text, /^\[translator\]$/m)
  assert.match(text, /^\[memory\]$/m)
  // 绝不能把完整路径当段名（会把本机路径暴露给 API 客户端）
  assert.doesNotMatch(text, /^\[.*\\\\/m)
  assert.equal(sections.length, 2)
})

test('INI：每模型独立 ctx-size（--models-preset 相对 --models-dir 的核心优势）', () => {
  const { text } = buildPresetIni([
    { id: 'a', model: 'D:\\a.gguf', alias: 'small', contextWindow: 2048 },
    { id: 'b', model: 'D:\\b.gguf', alias: 'big', contextWindow: 32768 },
  ])
  // 两个段各自的 ctx-size 不能串
  const smallSec = text.slice(text.indexOf('[small]'), text.indexOf('[big]'))
  const bigSec = text.slice(text.indexOf('[big]'))
  assert.match(smallSec, /ctx-size = 2048/)
  assert.doesNotMatch(smallSec, /32768/)
  assert.match(bigSec, /ctx-size = 32768/)
})

test('INI：disabled 槽位不进清单（否则 router 会去加载一个被关掉的模型）', () => {
  const { text, sections } = buildPresetIni([
    { id: 'on', model: 'D:\\on.gguf', alias: 'on', enabled: true },
    { id: 'off', model: 'D:\\off.gguf', alias: 'off', enabled: false },
  ])
  assert.match(text, /\[on\]/)
  assert.doesNotMatch(text, /\[off\]/)
  assert.equal(sections.length, 1)
})

test('INI：段名消毒——去掉 [] 与换行，不能让原始值破坏结构', () => {
  // 段名里出现 ] 会提前结束段；换行会凭空多出一行
  assert.equal(presetSectionName({ alias: 'a]b\nc' }, 1), 'a b c')
  assert.equal(presetSectionName({ alias: '   ' }, 7), 'model-7')
  assert.equal(presetSectionName({}, 3), 'model-3')
})

test('INI：同名 alias 去重，绝不丢模型', () => {
  const { sections } = buildPresetIni([
    { id: 'x1', model: 'D:\\1.gguf', alias: 'same' },
    { id: 'x2', model: 'D:\\2.gguf', alias: 'same' },
  ])
  assert.equal(sections.length, 2)
  const names = sections.map((s) => s.section)
  assert.equal(new Set(names).size, 2, '段名必须唯一：' + names.join(','))
})

test('INI：模型路径含换行时被清理（否则一条配置被拆成两行）', () => {
  const { text } = buildPresetIni([{ id: 'a', model: 'D:\\x\ny.gguf', alias: 'a' }])
  const modelLine = text.split('\n').find((l) => l.startsWith('model = '))
  assert.ok(modelLine, '应有 model 行')
  assert.doesNotMatch(modelLine, /[\r\n]/)
})

test('INI：槽位自定义参数透传，但 router 自管参数（port/model/host）被过滤', () => {
  const { text } = buildPresetIni([{
    id: 'a', model: 'D:\\a.gguf', alias: 'a',
    extraArgs: ['--n-gpu-layers', '99', '--port', '9999', '--flash-attn'],
  }])
  assert.match(text, /n-gpu-layers = 99/)
  assert.match(text, /flash-attn = true/)
  // 这些必须由 router 统一管，不能被槽位覆盖
  assert.doesNotMatch(text, /port = 9999/)
  assert.doesNotMatch(text, /^model = .*9999/m)
})

test('INI：preset 对象里的 mmproj 等参数按 key=value 输出', () => {
  const { text } = buildPresetIni([{
    id: 'v', model: 'D:\\v.gguf', alias: 'vision',
    preset: { mmproj: 'D:\\mmproj.gguf', 'n-gpu-layers': 99, ignored: null },
  }])
  assert.match(text, /mmproj = D:\\mmproj\.gguf/)
  assert.match(text, /n-gpu-layers = 99/)
  assert.doesNotMatch(text, /ignored/)
})

test('writePreset：内容未变时不重写文件（避免无谓磁盘写）', () => {
  const dir = tmp()
  const slots = [{ id: 'a', model: 'D:\\a.gguf', alias: 'a', contextWindow: 4096 }]
  const r1 = writePreset(dir, slots)
  assert.equal(r1.written, true)
  const r2 = writePreset(dir, slots)
  assert.equal(r2.written, false, '第二次不应重写')
  assert.equal(r2.path, presetPath(dir))
  // 内容变了要重写
  const r3 = writePreset(dir, [{ ...slots[0], contextWindow: 8192 }])
  assert.equal(r3.written, true)
})

test('writePreset：目录不存在时自动创建（首次启动场景）', () => {
  const dir = path.join(tmp(), 'nested', 'deeper')
  const r = writePreset(dir, [{ id: 'a', model: 'D:\\a.gguf', alias: 'a' }])
  assert.equal(r.written, true)
  assert.ok(fs.existsSync(r.path))
})

/* ------------------------------------------------------ /v1/models 解析 */

test('parseRouterModels：区分 loaded / unloaded / loading', () => {
  const out = parseRouterModels({
    data: [
      { id: 'a', status: { value: 'loaded' }, context_length: 32768, source: 'preset' },
      { id: 'b', status: { value: 'unloaded' }, context_length: 8192, source: 'preset' },
      { id: 'c', status: { value: 'loading' }, context_length: 4096, source: 'preset' },
    ],
  })
  assert.deepEqual(out.map((x) => [x.id, x.loaded, x.loading]), [
    ['a', true, false], ['b', false, false], ['c', false, true],
  ])
})

test('parseRouterModels：context_length 是模型能力上限，不是运行 ctx（实测陷阱）', () => {
  // 实测：INI 写 ctx-size=2048，日志 n_ctx_slot=2048，但 /v1/models 仍报 32768。
  // 字段名必须叫 ctxMax 以免后续误用成「当前上下文窗口」。
  const [m] = parseRouterModels({ data: [{ id: 'a', status: { value: 'loaded' }, context_length: 32768 }] })
  assert.equal(m.ctxMax, 32768)
  assert.equal(m.ctx, undefined, '不能提供易被误解为运行值的 ctx 字段')
})

test('parseRouterModels：容忍畸形输入，绝不抛异常', () => {
  for (const bad of [null, undefined, {}, { data: null }, { data: [null, {}, { id: '' }] }, 'x', 42]) {
    assert.doesNotThrow(() => parseRouterModels(bad))
    assert.deepEqual(parseRouterModels(bad), [])
  }
})

/* -------------------------------------------------------- 启动参数 */

test('routerArgs：包含 preset / host / port / models-max', () => {
  const a = routerArgs({ presetFile: 'D:\\m.ini', port: 1234 })
  assert.ok(a.includes('--models-preset'))
  assert.equal(a[a.indexOf('--models-preset') + 1], 'D:\\m.ini')
  assert.equal(a[a.indexOf('--port') + 1], '1234')
  assert.equal(a[a.indexOf('--host') + 1], '127.0.0.1')
  assert.ok(a.includes('--models-max'))
})

test('routerArgs：models-max<=0 时回落到 4（0 会让显存无限增长）', () => {
  const a = routerArgs({ presetFile: 'x.ini', port: 1, modelsMax: 0 })
  assert.equal(a[a.indexOf('--models-max') + 1], '4')
})

test('routerArgs：memory-margin 只在显式配置时才传（0 是 llama.cpp 默认，传了反而覆盖）', () => {
  const without = routerArgs({ presetFile: 'x.ini', port: 1 })
  assert.ok(!without.includes('--models-memory-margin'))
  const withMargin = routerArgs({ presetFile: 'x.ini', port: 1, memoryMarginMB: 512 })
  assert.equal(withMargin[withMargin.indexOf('--models-memory-margin') + 1], '512')
})

test('usesRouter：只有 llamacpp* 走 router；flm / oga 是能力边界', () => {
  assert.equal(usesRouter('llamacpp-cuda'), true)
  assert.equal(usesRouter('llamacpp-vulkan'), true)
  assert.equal(usesRouter('llamacpp-rocm'), true)
  // FastFlowLM 只支持 `serve <model_tag>`，一次一个模型，没有目录/预设模式
  assert.equal(usesRouter('flm'), false)
  assert.equal(usesRouter('amd-hybrid'), false)
  assert.equal(usesRouter(''), false)
  assert.equal(usesRouter(null), false)
})

/* ------------------------------------------------ supervisor 集成判定 */

const mkSup = (slots, extra = {}) => new NpuSupervisor({
  slots,
  log: () => {},
  exeForSlot: () => 'x.exe',
  presetForRouter: () => ({ presetFile: 'D:\\fake.ini', signature: 's', sections: [] }),
  routerArgsFor: () => ['--models-preset', 'D:\\fake.ini', '--port', '1'],
  ...extra,
})

test('_routerKeyFor：llama 系返回自身 backend 作为分组键，其余 null', () => {
  const sup = mkSup([])
  assert.equal(sup._routerKeyFor('llamacpp-cuda'), 'llamacpp-cuda')
  assert.equal(sup._routerKeyFor('llamacpp-vulkan'), 'llamacpp-vulkan')
  assert.equal(sup._routerKeyFor('flm'), null)
  assert.equal(sup._routerKeyFor('amd-hybrid'), null)
  sup.dispose()
})

test('_routerGroups：同 backend 的多个槽位归入同一组（共享一个 router 进程）', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\b.gguf' },
    { id: 'c', backend: 'flm', model: 'qwen' },
  ])
  const g = sup._routerGroups()
  assert.equal(g.size, 1, '只有 llamacpp 一组')
  assert.deepEqual(g.get('llamacpp-cuda').map((s) => s.id).sort(), ['a', 'b'])
  sup.dispose()
})

test('_routerGroups：disabled 槽位不进组（否则 router 会加载被关掉的模型）', () => {
  const sup = mkSup([
    { id: 'on', backend: 'llamacpp-cuda', model: 'D:\\a.gguf', enabled: true },
    { id: 'off', backend: 'llamacpp-cuda', model: 'D:\\b.gguf', enabled: false },
  ])
  const g = sup._routerGroups()
  assert.deepEqual(g.get('llamacpp-cuda').map((s) => s.id), ['on'])
  sup.dispose()
})

test('_routerGroups：不同 backend 各自一组（cuda/vulkan 的 exe 不同，不能混）', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' },
    { id: 'b', backend: 'llamacpp-vulkan', model: 'D:\\b.gguf' },
  ])
  const g = sup._routerGroups()
  assert.equal(g.size, 2)
  sup.dispose()
})

test('status：未启动时诚实标 via=process，且 routers 为空', () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' }])
  const st = sup.status()
  assert.equal(st.slots[0].via, 'process')
  assert.deepEqual(st.routers, [])
  sup.dispose()
})

test('_kill 对 router 槽位：清状态**并真的关掉共享进程**（1.9.73 修 P1-3）', () => {
  /**
   * 1.9.73 改期望：旧用例断言「槽位被 kill 不连带干掉 router」，
   * 那条**把一个真 bug 锁成了期望行为**——
   * 面板「回收槽位」文案写着「立刻腾出显存」，实际 router 槽位 s.proc 恒 null，
   * _kill 直接 return，进程与显存一动不动，用户接着加载大模型就 OOM。
   *
   * router 没有「只卸载单个模型」的接口，所以正确语义只能是「整组回收」，
   * 但必须**如实告诉调用方**它连带影响了谁（返回值里的 shared）。
   */
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\b.gguf' },
  ])
  const s = sup.slots.get('a')
  s.routerModel = 'a'
  s.routerKey = 'llamacpp-cuda'
  s.ready = true
  // 同组第二个槽位也要真的挂在 router 上，才能验证「连带影响」被如实报告
  const sb = sup.slots.get('b')
  sb.routerModel = 'b'
  sb.routerKey = 'llamacpp-cuda'
  sb.ready = true
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: true, proc: null })
  const r = sup._kill(s)
  assert.equal(s.routerModel, null, '必须清掉段名，否则下次会改写成不存在的模型')
  assert.equal(s.routerKey, null)
  assert.equal(sup._routers.size, 0, '必须真的关掉共享 router（否则「回收」是假的）')
  assert.equal(r.killed, true)
  assert.equal(r.reason, 'router')
  assert.deepEqual(r.shared, ['b'], '要如实回报告诉调用方连带影响了哪些槽位')
  // 同组另一个槽位的 ready 也必须被清（否则它会 502）
  assert.equal(sup.slots.get('b').ready, false, '_killRouter 必须同步清掉同组槽位的 ready')
  sup.dispose()
})

test('_kill 对**非**router 槽位不误杀 router（隔离性仍在）', () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' }])
  const s = sup.slots.get('a')
  s.routerKey = null // 单进程/外部槽位
  s.ready = true
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: true, proc: null })
  sup._kill(s)
  assert.equal(sup._routers.size, 1, '不带 routerKey 的槽位绝不能连带杀 router')
  sup.dispose()
})

test('killAll 同时回收 router 共享进程（它不挂在任何槽位上）', () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' }])
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: false, proc: null })
  sup.killAll()
  assert.equal(sup._routers.size, 0, 'killAll 必须清掉 router，否则换 exe 时残留旧进程')
  sup.dispose()
})

test('dispose 也回收 router（DSH 退出后不能残留 llama-server）', async () => {
  const sup = mkSup([{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' }])
  sup._routers.set('llamacpp-cuda', { key: 'llamacpp-cuda', ready: false, proc: null })
  await sup.dispose()
  assert.equal(sup._routers.size, 0)
})

test('routerStatus：暴露 preset 路径与模型映射，便于面板显示', () => {
  const sup = mkSup([])
  sup._routers.set('llamacpp-cuda', {
    key: 'llamacpp-cuda', port: 51234, ready: true, presetFile: 'D:\\m.ini',
    sections: [{ slotId: 'a', section: 'chat' }],
  })
  const [r] = sup.routerStatus()
  assert.equal(r.backend, 'llamacpp-cuda')
  assert.equal(r.port, 51234)
  assert.equal(r.presetFile, 'D:\\m.ini')
  // 1.9.104：每个模型多带一个 state（真实加载状态，未探测前是 unknown）
  assert.deepEqual(r.models, [{ slotId: 'a', section: 'chat', state: 'unknown' }])
  assert.equal(r.probedAt, 0, '还没探测过时 probedAt 为 0')
  sup.dispose()
})

test('_sweepIdle：router 下所有槽位都空闲才回收，任一在用就不收', async () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf', idleSec: 1 },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\b.gguf', idleSec: 1 },
  ])
  const sa = sup.slots.get('a')
  const sb = sup.slots.get('b')
  for (const s of [sa, sb]) {
    s.routerKey = 'llamacpp-cuda'
    s.ready = true
    s.lastUsed = Date.now() - 60_000
  }
  // 假的 router 状态：proc 存在才会被 sweep 看见
  const state = { key: 'llamacpp-cuda', ready: true, proc: { pid: 1, exitCode: null }, sections: [] }
  sup._routers.set('llamacpp-cuda', state)
  // b 有在飞请求 → 整个 router 不能被收
  sb.busy = 1
  sup._sweepIdle()
  assert.equal(sup._routers.size, 1, '有槽位在用时不回收 router')
  // b 也空闲了 → 可以回收
  sb.busy = 0
  sup._sweepIdle()
  assert.equal(sup._routers.size, 0, '全部空闲超时后回收 router')
  sup.dispose()
})

test('_forward 路径：/v1/models 对 router 槽位返回段名（客户端能直接回传）', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\models\\Qwen.gguf', alias: 'chat' },
  ])
  const s = sup.slots.get('a')
  s.routerModel = 'chat'
  s.ready = true
  const ids = sup._advertisedModels()
  assert.ok(ids.includes('chat'), '应包含 INI 段名，实际：' + ids.join(','))
  // 不能暴露绝对路径
  assert.ok(!ids.some((x) => /[\\/]/.test(x)), '不能暴露路径：' + ids.join(','))
  sup.dispose()
})

test('_pickSlot：按 INI 段名精确路由（/v1/models 给什么就能用什么）', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\models\\Qwen.gguf', alias: 'chat' },
    { id: 'b', backend: 'llamacpp-cuda', model: 'D:\\models\\Qwen.gguf', alias: 'memory' },
  ])
  sup.slots.get('a').routerModel = 'chat'
  sup.slots.get('b').routerModel = 'memory'
  assert.equal(sup._pickSlot({ model: 'chat' }).id, 'a')
  assert.equal(sup._pickSlot({ model: 'memory' }).id, 'b')
  assert.equal(sup._pickSlot({ model: 'CHAT' }).id, 'a', '应大小写不敏感')
  assert.equal(sup._pickSlot({ model: 'nope' }), null)
  sup.dispose()
})

test('_pickSlot：段名与文件名相同时优先按段名匹配（避免歧义）', () => {
  const sup = mkSup([
    { id: 'a', backend: 'llamacpp-cuda', model: 'D:\\models\\Qwen.gguf', alias: 'Qwen' },
  ])
  sup.slots.get('a').routerModel = 'Qwen'
  // 段名 Qwen 与文件名 Qwen 都能匹配到同一槽位，结果一致，不冲突
  assert.equal(sup._pickSlot({ model: 'Qwen' }).id, 'a')
  assert.equal(sup._pickSlot({ model: 'Qwen.gguf' }).id, 'a')
  sup.dispose()
})

test('presetForRouter 缺失时 ensure 明确报错，而不是静默降级到单进程', async () => {
  const sup = new NpuSupervisor({
    slots: [{ id: 'a', backend: 'llamacpp-cuda', model: 'D:\\a.gguf' }],
    log: () => {},
    exeForSlot: () => 'x.exe',
    // 故意不提供 presetForRouter
  })
  await assert.rejects(() => sup.ensure('a'), /router 模式未配置 preset 生成器|preset/)
  sup.dispose()
})
