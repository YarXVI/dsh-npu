/**
 * 配置改了，router INI 必须跟着变（1.9.31）
 *
 * 真实故障（对端 192.168.1.3, 2026-11-04）：
 *
 *   09:48  INI 写成 [Ling-3.0-tiny-...#2]（当时 translate 槽位的 alias 还是 Ling）
 *   09:57  用户把 alias 改成 translate，配置正确了
 *   10:02  INI 仍是 09:48 的旧内容 → router 按旧清单加载 → 模型全 502
 *
 * 时间线铁证：
 *   INI  mtime: 09:48:20
 *   配置 mtime: 09:57:26   ← 比 INI 晚 9 分钟
 *
 * 根因：`router-models.ini` 唯一的写点是 `presetForRouter`，
 * 而它**只在 `_ensureRouter` 里被调用**——只有 router 真的重建时才刷新。
 * router 一旦「看起来活着」，INI 就永远不更新。
 *
 * 这类「配置文件正确、生效文件却是旧的」故障最难查，
 * 因为两边单独看都没问题。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

const stripComments = (src) => src
  .split('\n')
  .filter((ln) => {
    const t = ln.trim()
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
  })
  .join('\n')

test('源码：invalidateRuntimeCache 会顺带刷新 router INI', () => {
  const src = stripComments(read('index.js'))
  const i = src.indexOf('const invalidateRuntimeCache')
  assert.ok(i > 0, '要能找到 invalidateRuntimeCache')
  const body = src.slice(i, i + 1400)
  assert.match(body, /refreshRouterPreset/, '配置变更时必须刷新 INI，不能只清缓存')
})

test('源码：refreshRouterPreset 只在 llama.cpp 系才写', () => {
  const src = stripComments(read('index.js'))
  const i = src.indexOf('const refreshRouterPreset')
  assert.ok(i > 0, '要有 refreshRouterPreset')
  const body = src.slice(i, i + 900)
  assert.match(body, /startsWith\('llamacpp'\)/, '只有 llama.cpp 系有 router，别的后端不该写这个文件')
  assert.doesNotMatch(body, /supervisor\.(ensure|start|restart)/,
    '只重写文件，不能顺手启动/重启进程——那会让改个配置就重启所有模型')
})

test('源码：routerPresetFor 抽成了单一实现（避免两处逻辑漂移）', () => {
  const src = stripComments(read('index.js'))
  assert.match(src, /const routerPresetFor = \(backend, slots\) =>/, '要抽成独立函数')
  // opts 字面量必须委托给它，不能自己再写一遍
  assert.match(src, /presetForRouter: \(backend, slots\) => routerPresetFor\(backend, slots\)/,
    'supervisor 钩子要委托给同一个实现')
  // 只能有一处真正调用 writeRouterPreset
  const calls = (src.match(/writeRouterPreset\(/g) || []).length
  assert.equal(calls, 1, `writeRouterPreset 只应有一处调用（实际 ${calls} 处）——多写一份必然漂移`)
})

test('行为：routerSlotProjection 的字段白名单不能漏掉 embed / mmproj / args（D-2 / P1-1 的真根因）', async () => {
  /**
   * 1.9.44 修 D-2 时踩的坑：
   *
   * `buildPresetIni()` 里早就写好了
   *     if (s.embed === true) emit('embeddings', 'true')
   * 但 `routerPresetFor` 把这个 slot 映射成一个**白名单对象**再传进去，
   * 白名单里没有 `embed` —— 于是 `s.embed` 恒为 undefined，
   * INI 里永远不出 `embeddings = true`，embedding 槽位请求恒 501。
   *
   * 1.9.73 的 P1-1 是**同一个形态的第二次复发**：白名单又漏了 `args`，
   * 于是槽位模板里的 `-ngl` / `-fa` / `-t` 在 router 模式下全部静默失效。
   *
   * 1.9.73 起把映射体抽成模块级 `routerSlotProjection()` 并导出，
   * 测试因此可以**直接调用真实实现**断言（不再靠源码字符串正则——
   * 那种断言在重构时只会误报，也抓不到「字段被别的代码路径覆盖」这类问题）。
   */
  const { routerSlotProjection } = await import(url.pathToFileURL(path.join(root, 'index.js')).href)
  const projected = routerSlotProjection({
    id: 'memory-cuda',
    backend: 'llamacpp-cuda',
    model: 'D:\\m\\emb.gguf',
    alias: 'memory',
    embed: true,
    mmproj: 'D:\\m\\mm.gguf',
    args: ['-m', '{model}', '-ngl', 'all'],
    extraArgs: ['--ubatch-size', '512'],
  })
  assert.equal(projected.embed, true, 'embed 必须传下去，否则 INI 写不出 embeddings = true')
  assert.equal(projected.mmproj, 'D:\\m\\mm.gguf', 'mmproj 必须传下去，否则多模态模型加载失败')
  assert.deepEqual(projected.args, ['-m', '{model}', '-ngl', 'all'],
    'args 必须传下去，否则 -ngl/-fa/-t 在 router 模式下静默失效（P1-1）')
  assert.deepEqual(projected.extraArgs, ['--ubatch-size', '512'])

  // amd-hybrid 由 OGA 自己管参数，模板与额外参数都必须归空（防止把 OGA 参数混进 INI）
  const hybrid = routerSlotProjection({ id: 'h', backend: 'amd-hybrid', model: 'x', args: ['-ngl', 'all'], extraArgs: ['--x'] })
  assert.deepEqual(hybrid.args, [])
  assert.deepEqual(hybrid.extraArgs, [])
})

test('行为：经 routerSlotProjection 后，-ngl 真的会进 INI（端到端，P1-1）', async () => {
  const { routerSlotProjection } = await import(url.pathToFileURL(path.join(root, 'index.js')).href)
  const { buildPresetIni } = await import(url.pathToFileURL(path.join(root, 'lib', 'router-agent.mjs')).href)
  const ini = buildPresetIni([routerSlotProjection({
    id: 'chat-cuda', backend: 'llamacpp-cuda', model: 'D:\\m\\a.gguf', alias: 'chat',
    // 插件自己建的默认槽位参数就是这个形状
    args: ['-m', '{model}', '--port', '{port}', '--host', '127.0.0.1', '-c', '4096', '-ngl', 'all', '--no-webui'],
  })]).text
  assert.match(ini, /n-gpu-layers = all/, '模板里的 -ngl 必须翻译成 INI 的 n-gpu-layers')
})

test('行为：embed 字段经映射后确实能进 INI', async () => {
  const { buildPresetIni } = await import(
    url.pathToFileURL(path.join(root, 'lib', 'router-agent.mjs')).href
  )
  // 模拟 routerPresetFor 映射出来的形状
  const mapped = {
    id: 'memory-llamacpp-vulkan',
    model: 'D:/models/WeMM-Embedding-2B-Q4_K_M.gguf',
    alias: 'memory',
    contextWindow: 4096,
    enabled: true,
    preset: undefined,
    extraArgs: [],
    mmproj: '',
    embed: true,
  }
  const ini = buildPresetIni([mapped]).text
  assert.match(ini, /^embeddings\s*=\s*true$/m,
    '映射带 embed:true 时 INI 必须写 embeddings = true（否则 /v1/embeddings 恒 501）')
})

test('行为：INI 内容随 alias 变化而变化', async () => {
  /**
   * 用真实的 buildPresetIni 跑两种配置，验证「alias 改了段名就变」。
   * 这正是对端故障里缺失的能力：段名该跟着 alias 走。
   */
  const { buildPresetIni } = await import(
    url.pathToFileURL(path.join(root, 'lib', 'router-agent.mjs')).href
  )

  const MODEL_A = 'D:/models/Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf'
  const MODEL_B = 'D:/models/Hy-MT2-1.8B-Q4_K_M.gguf'

  // 旧配置：translate 槽位的 alias 还是 Ling（故障当时的配置）
  const before = buildPresetIni([
    { id: 'chat-llamacpp-cuda', model: MODEL_A, alias: 'Ling-3.0-tiny-abliterated-APEX-I-Compact', contextWindow: 4096 },
    { id: 'translate-llamacpp-cuda', model: MODEL_A, alias: 'Ling-3.0-tiny-abliterated-APEX-I-Compact', contextWindow: 4096 },
  ])

  // 新配置：alias 改对了
  const after = buildPresetIni([
    { id: 'chat-llamacpp-cuda', model: MODEL_A, alias: 'Ling-3.0-tiny-abliterated-APEX-I-Compact', contextWindow: 4096 },
    { id: 'translate-llamacpp-cuda', model: MODEL_B, alias: 'translate', contextWindow: 4096 },
  ])

  // 旧配置：同名 → 加了 #2 后缀（正是对端 INI 里的 `Ling-...#2`）
  assert.match(before.text, /\[Ling-3\.0-tiny-abliterated-APEX-I-Compact#2\]/,
    '同名段应加 #2 后缀（复现故障现场）')
  // 新配置：translate 用回自己的名字、自己的文件
  assert.match(after.text, /\[translate\]/, '给 translate 别名后要有 [translate] 段')
  assert.match(after.text, /Hy-MT2-1\.8B-Q4_K_M\.gguf/, 'translate 段要指向它自己的模型文件')
  assert.doesNotMatch(after.text, /#2/, '没有重名就不该再有 #2')

  // 两次生成必须不同 —— 这就是「配置变了 INI 要变」
  assert.notEqual(before.text, after.text, '配置不同，INI 必须不同')
  // signature 也要变（router 靠它决定是否重启）。buildPresetIni 不返回 signature，
  // 这里按 index.js 的拼法复刻一份（`slotId:section` 用 `|` 连起来）。
  const sig = (b) => b.sections.map((x) => `${x.slotId}:${x.section}`).join('|')
  assert.notEqual(sig(before), sig(after), 'signature 必须变，否则 router 不会重建')
})

test('行为：段名去重不会丢模型（两个同名段都要在）', async () => {
  const { buildPresetIni } = await import(
    url.pathToFileURL(path.join(root, 'lib', 'router-agent.mjs')).href
  )
  const M = 'D:/models/X.gguf'
  const r = buildPresetIni([
    { id: 'a', model: M, alias: 'same', contextWindow: 4096 },
    { id: 'b', model: M, alias: 'same', contextWindow: 4096 },
  ])
  // 关键：绝不能因为重名就丢掉一个模型（丢模型 = 用户配了却不生效）
  assert.equal(r.sections.length, 2, '两个槽位都要有段，不能丢')
  assert.match(r.text, /\[same\]/)
  assert.match(r.text, /\[same#2\]/)
  // 两个段都必须有 model 行
  const modelLines = (r.text.match(/^model = /gm) || []).length
  assert.equal(modelLines, 2, '每个段都要有 model 行')
})
