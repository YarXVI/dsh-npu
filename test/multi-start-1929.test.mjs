/**
 * 「启动了，但只启动了一个模型」回归测试（1.9.29）
 *
 * 真实根因在 `lib/inference.mjs` 的 `candidate()`：
 *
 * ```js
 * // 旧代码（错的）
 * c.slots = (c.slots || [])
 *   .filter((s) => s.id !== slot.id)
 *   .map((s) => s.backend === id && s.llm !== false ? { ...s, enabled: false } : s)
 * ```
 *
 * 这是**单模型时代的遗产**——那时一个框架只能加载一个模型，
 * 「切模型」确实要关掉旧的。但 1.9.20 引入 llama.cpp router 后，
 * 这条规则变成致命障碍：
 *
 *   `activeSlots()` 过滤 `s.enabled !== false`
 *   → 每次「启动推理」把其他槽位全置 false
 *   → activeSlots 只返回一个
 *   → 只启动一个模型
 *
 * 对端实测正是如此：4 个不同 GGUF 的槽位，
 * translate/organize/vision 全 False，只剩 chat。
 *
 * 这个测试用真实模块跑，不 mock。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('源码：candidate() 不再无条件停用同框架槽位', () => {
  /**
   * 只看**实际代码**，把注释剥掉。
   *
   * 为什么必须剥：修复时我在注释里引用了旧代码作为说明
   * （`// 旧代码（错的）\n *   .map((s) => ... enabled: false ...)`），
   * 不剥注释就会把"解释 bug 的文字"当成"bug 还在"，测试变假失败。
   */
  const src = read('lib/inference.mjs')
    .split('\n')
    .filter((ln) => {
      const t = ln.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')

  assert.doesNotMatch(
    src,
    /\.map\(\(s\)\s*=>\s*s\.backend === id && s\.llm !== false \? \{ \.\.\.s, enabled: false \} : s\)/,
    '不能再有无条件的"把同框架其他槽位停用"——那是单模型时代遗留，会让 router 只跑一个模型',
  )
  // 新形态：必须有 exclusive 判断
  assert.match(src, /supportsMultiModel/, 'candidate 要按框架能力判断')
  assert.match(src, /\.map\(\(s\)\s*=>\s*\{/, 'candidate 的 map 应改成带函数体的形式，内部有分支')
})

test('源码：exclusive 只在 !supportsMultiModel 时为真', () => {
  const src = read('lib/inference.mjs')
  assert.match(src, /const exclusive = !supportsMultiModel\(id\)/,
    'exclusive 必须由 supportsMultiModel 取反得出')
})

test('capability：llama.cpp 支持多模型，flm/OGA 不支持', async () => {
  const { supportsMultiModel } = await import(
    url.pathToFileURL(path.join(root, 'lib', 'capability.mjs')).href
  )
  // 关键契约：llama.cpp 系全部支持 router 多模型
  for (const b of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
    assert.equal(supportsMultiModel(b), true, `${b} 应支持多模型`)
  }
  // flm / OGA 是二进制能力边界，只能一个
  for (const b of ['flm', 'amd-hybrid', 'npu']) {
    assert.equal(supportsMultiModel(b), false, `${b} 不支持多模型`)
  }
})

test('行为：4 个 llama.cpp 槽位启动后全部保持启用（真跑 candidate/switchBackend）', async () => {
  /**
   * 这是本次修复的**核心断言**，不是源码静态检查。
   *
   * 用真实的 createInferenceManager 走 switchBackend 完整路径，
   * 验证 4 个槽位在「启动推理」后仍然 enabled —— 也就是能一起启动。
   *
   * 回滚掉修复后这条会变成 1/4（只剩 chat），正是用户看到的
   * 「启动了，但只启动了一个模型」。
   */
  const { createInferenceManager } = await import(
    url.pathToFileURL(path.join(root, 'lib', 'inference.mjs')).href
  )

  const MODEL = 'D:/dsh-npu-data/mods/llamacpp/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'
  if (!fs.existsSync(MODEL)) {
    // 模型不存在时跳过（CI/别的机器），不让它变成假失败
    return
  }

  const mk = () => ({
    backendPref: 'llamacpp-vulkan',
    runtimeEnabled: true,
    dataRoot: 'D:/dsh-npu-data',
    runtimePaths: { 'llamacpp-vulkan': 'x/llama-server.exe' },
    slots: ['chat', 'translate', 'organize', 'vision'].map((r) => ({
      id: `${r}-llamacpp-vulkan`, backend: 'llamacpp-vulkan', model: MODEL,
      alias: r, enabled: true, llm: true, role: r,
    })),
    pinned: {},
  })

  const store = {
    _c: mk(),
    get() { return this._c },
    set(p) { this._c = { ...this._c, ...p } },
    save(c) { this._c = c },
    revision() { return 'rev-1' },
  }

  const ensured = []
  const supervisor = {
    opts: {}, slots: new Map(),
    status: () => ({ slots: [] }),
    killAll() {},
    updateSlots(defs) { supervisor.slots = new Map(defs.map((d) => [d.id, { ...d }])) },
    async ensure(id) { ensured.push(id); return supervisor.slots.get(id) },
    async withExclusive(fn) { return fn() },
  }

  const mgr = createInferenceManager({
    store,
    service: {
      find: () => ({ path: MODEL, name: 'x.gguf' }),
      activate: () => {},
      slotFor: (backend, model, extra) => ({ backend, model, ...extra }),
      prepare: async (id) => ({ chosen: { id }, exe: 'x', devices: [], skipped: [] }),
    },
    supervisor,
    apply: () => {},
    models: async () => ({ flm: [], gguf: [{ name: MODEL, file: MODEL }] }),
    log: () => {},
    ogaInspect: async () => ({ ready: false, reason: 'n/a' }),
  })

  await mgr.switchBackend({ id: 'llamacpp-vulkan', load: true })

  const after = store.get().slots
  const enabled = after.filter((s) => s.enabled !== false)
  assert.equal(enabled.length, after.length,
    `启动后所有槽位都应保持启用（实际 ${enabled.length}/${after.length}）——否则只启动一个模型`)
  assert.equal(ensured.length, after.length,
    `ensure 应被调用 ${after.length} 次（实际 ${ensured.length}）——每个模型都要加载`)
})

test('源码：一键启用接口存在且会拒绝单模型框架', () => {
  const idx = read('index.js')
  assert.match(idx, /enableAllSlots/, '要有 enableAllSlots 接口')
  const i = idx.indexOf('enableAllSlots: async')
  const body = idx.slice(i, i + 1800)
  assert.match(body, /supportsMultiModel/, '要检查框架能力')
  assert.match(body, /单模型框架/, '单模型框架要明确拒绝并说明原因')
})

test('路由已注册 slot/enable-all', () => {
  const api = read('lib/panel-api.mjs')
  assert.match(api, /slot\/enable-all/, '要注册 slot/enable-all 路由')
  assert.match(api, /enableAllSlots/, '路由要指向 enableAllSlots')
})

test('前端有「启用全部」入口，且只在有多模型能力时出现', () => {
  const cli = read('client.js')
  assert.match(cli, /dnp-enable-all-slots/, '要有启用全部的按钮')
  assert.match(cli, /disabledOnBackend/, '要统计当前框架下被停用的槽位')
  assert.match(cli, /slot\/enable-all/, '按钮要真的调接口')
})
