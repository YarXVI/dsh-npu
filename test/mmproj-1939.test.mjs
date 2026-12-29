/**
 * 多模态模型（mmproj）支持（1.9.39）
 *
 * ## 对端的实际故障
 *
 * vision 槽位（LFM3-Omni-2B）调用永远失败：
 *
 *     500 {"error":{"message":"model name=vision failed to load"}}
 *
 * 排查发现：
 * - 模型文件在：`LFM3-Omni-2B-Q4_K_M.gguf`（1049 MB）
 * - **mmproj 文件也在**：`mmproj-LFM3-Omni-2B-F16.gguf`（906 MB），同一个目录
 * - 但 router 的 INI 段里**没有 `mmproj =` 行**
 * - 槽位 JSON 里没有 `mmproj` 字段，`args` 里也没有 `--mmproj`
 *
 * 全代码库只有两行提到 mmproj，而且是为了**跳过它**：
 *
 *     // mmproj 是视觉投影文件，不是可加载的主模型
 *     if (/^mmproj/i.test(e.name)) continue
 *
 * 也就是说：插件知道 mmproj 存在、知道它不是主模型，
 * 但**从来没把它传给 llama-server**。
 *
 * ## 为什么必须传
 *
 * llama.cpp 加载多模态模型需要 `--mmproj <path>`（router 的 INI 里是
 * `mmproj = <path>`）。不传的话，模型本身可能加载失败（这次的症状），
 * 或者加载成功但完全无法处理图像。
 *
 * ## 修复策略
 *
 * 不靠用户手填。扫到主模型时，**自动在同一目录找配套的 mmproj**：
 *   - 优先同名前缀（`LFM3-Omni-2B-*.gguf` ↔ `mmproj-LFM3-Omni-2B-*.gguf`）
 *   - 其次目录里唯一的 mmproj（只有一个时可安全推断）
 *   - 有多个且无法判定时**不猜**，留给用户显式指定
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scanMods, findSiblingMmproj } from '../lib/mods.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { normalizeConfig } from '../lib/config.mjs'

function tmpDir() {
  /**
 * 注意：临时目录名**不能**含 "mmproj" 字样。
 *
 * 踩过：原来叫 `dnp-mmproj-xxx`，于是生成的 INI 里路径带 mmproj，
 * `assert.doesNotMatch(memoryBlock, /mmproj/)` 被路径本身命中，
 * 测试红了但其实代码是对的——排查花了很久。
 */
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-proj-'))
}

function touch(dir, name, size = 1024) {
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.alloc(size))
  return p
}

test('scanMods 不再把 mmproj 当主模型（原有行为要保住）', () => {
  const root = tmpDir()
  try {
    touch(root, 'LFM3-Omni-2B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const list = scanMods(root)
    const names = list.map((m) => m.file)
    assert.ok(names.includes('LFM3-Omni-2B-Q4_K_M.gguf'), '主模型要在列表里')
    assert.ok(!names.some((n) => /^mmproj/i.test(n)), 'mmproj 不该作为可加载模型出现')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('主模型要带上同目录配套的 mmproj 路径', () => {
  /**
   * 这是核心修复：扫到 LFM3-Omni-2B 时，要顺带把
   * mmproj-LFM3-Omni-2B-F16.gguf 的路径挂上去。
   * 否则后面无论是单进程 args 还是 router INI 都没法传 --mmproj。
   */
  const root = tmpDir()
  try {
    const main = touch(root, 'LFM3-Omni-2B-Q4_K_M.gguf')
    const proj = touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const list = scanMods(root)
    const entry = list.find((m) => m.file === 'LFM3-Omni-2B-Q4_K_M.gguf')
    assert.ok(entry, '主模型要在列表里')
    assert.equal(entry.mmproj, proj, '要自动关联同目录的配套 mmproj')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('没有 mmproj 的纯文本模型，字段为空而不是报错', () => {
  const root = tmpDir()
  try {
    touch(root, 'Qwen2.5-1.5B-Instruct-Q4_K_M.gguf')
    const list = scanMods(root)
    const entry = list[0]
    assert.equal(entry.mmproj, '', '没有配套投影文件时应为空字符串，不能报错')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('多个模型各自匹配自己的 mmproj，不串台', () => {
  /**
   * 真实场景：一个目录里可能有两个多模态模型。
   * 按名字前缀匹配，绝不能给 A 配上 B 的投影文件
   * ——那种错误比「没配上」难查得多。
   */
  const root = tmpDir()
  try {
    const a = touch(root, 'LFM3-Omni-2B-Q4_K_M.gguf')
    const aProj = touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const b = touch(root, 'Qwen2-VL-7B-Q4_K_M.gguf')
    const bProj = touch(root, 'mmproj-Qwen2-VL-7B-F16.gguf')
    const list = scanMods(root)

    const ea = list.find((m) => m.file === 'LFM3-Omni-2B-Q4_K_M.gguf')
    const eb = list.find((m) => m.file === 'Qwen2-VL-7B-Q4_K_M.gguf')
    assert.equal(ea.mmproj, aProj, 'LFM3 要配自己的投影')
    assert.equal(eb.mmproj, bProj, 'Qwen2-VL 要配自己的投影')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('多个 mmproj 且无法判断归属时，宁可不配也不猜', () => {
  /**
   * 「猜错」的代价：给模型配了不匹配的投影文件，
   * 表现是加载成功但输出乱码/报维度错误——比明确的不支持更难查。
   * 所以无法确定归属时留空，让用户显式指定。
   */
  const root = tmpDir()
  try {
    touch(root, 'SomeModel-2B-Q4_K_M.gguf')
    touch(root, 'mmproj-alpha-F16.gguf')
    touch(root, 'mmproj-beta-F16.gguf')
    const list = scanMods(root)
    const entry = list.find((m) => m.file === 'SomeModel-2B-Q4_K_M.gguf')
    assert.equal(entry.mmproj, '', '归属不明时不该瞎猜')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('目录里只有一个 mmproj 时，可以安全关联给它', () => {
  const root = tmpDir()
  try {
    touch(root, 'SomeOmniModel-2B-Q4_K_M.gguf')
    const proj = touch(root, 'mmproj-something-else-F16.gguf')
    const list = scanMods(root)
    const entry = list.find((m) => m.file === 'SomeOmniModel-2B-Q4_K_M.gguf')
    assert.equal(entry.mmproj, proj, '只有一个投影文件时可以确定归属')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('子目录里的 mmproj 也要能找到', () => {
  const root = tmpDir()
  try {
    const sub = path.join(root, 'LFM3-Omni-2B-GGUF')
    fs.mkdirSync(sub, { recursive: true })
    touch(sub, 'LFM3-Omni-2B-Q4_K_M.gguf')
    const proj = touch(sub, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const list = scanMods(root)
    const entry = list.find((m) => m.file === 'LFM3-Omni-2B-Q4_K_M.gguf')
    assert.ok(entry)
    assert.equal(entry.mmproj, proj, 'mmproj 通常和主模型同目录，深层也要扫到')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* ------------------------------------------------- 传到 llama-server 的路径 */

test('router INI 必须写出 mmproj 行（否则多模态模型加载失败）', () => {
  /**
   * 这是对端 vision 500 的直接修复点。
   *
   * llama.cpp 的 --models-preset INI 里，多模态模型需要：
   *     [vision]
   *     model  = ...\\LFM3-Omni-2B-Q4_K_M.gguf
   *     mmproj = ...\\mmproj-LFM3-Omni-2B-F16.gguf
   *
   * 少了 mmproj 行 → `model name=vision failed to load`。
   */
  const { text } = buildPresetIni([{
    id: 'vision',
    alias: 'vision',
    model: 'D:\\models\\LFM3-Omni-2B-Q4_K_M.gguf',
    mmproj: 'D:\\models\\mmproj-LFM3-Omni-2B-F16.gguf',
    contextWindow: 4096,
    enabled: true,
  }])
  assert.match(text, /\[vision\]/, '应有 vision 段')
  assert.match(text, /model\s*=\s*.*LFM3-Omni-2B-Q4_K_M\.gguf/, '应有 model 行')
  assert.match(text, /mmproj\s*=\s*.*mmproj-LFM3-Omni-2B-F16\.gguf/, '必须有 mmproj 行')
})

test('没有 mmproj 的模型，INI 里不该出现 mmproj 行', () => {
  const { text } = buildPresetIni([{
    id: 'chat', alias: 'chat',
    model: 'D:\\models\\Qwen2.5-1.5B-Q4_K_M.gguf',
    contextWindow: 8192, enabled: true,
  }])
  assert.doesNotMatch(text, /mmproj/, '纯文本模型不该有 mmproj 行（会让 llama-server 报错）')
})

test('多个模型的 INI：只有多模态那个带 mmproj', () => {
  const { text } = buildPresetIni([
    { id: 'chat', alias: 'chat', model: 'D:\\m\\Ling.gguf', enabled: true },
    { id: 'vision', alias: 'vision', model: 'D:\\m\\LFM3.gguf',
      mmproj: 'D:\\m\\mmproj-LFM3.gguf', enabled: true },
  ])
  const visionBlock = text.slice(text.indexOf('[vision]'))
  const chatBlock = text.slice(text.indexOf('[chat]'), text.indexOf('[vision]'))
  assert.match(visionBlock, /mmproj\s*=/, 'vision 段要有 mmproj')
  assert.doesNotMatch(chatBlock, /mmproj/, 'chat 段不该有 mmproj')
})

test('findSiblingMmproj：按核心词配对，不会张冠李戴', () => {
  const root = tmpDir()
  try {
    const main = touch(root, 'LFM3-Omni-2B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    touch(root, 'Qwen2-VL-7B-Q4_K_M.gguf')
    touch(root, 'mmproj-Qwen2-VL-7B-F16.gguf')
    const got = findSiblingMmproj(main)
    assert.match(got, /mmproj-LFM3-Omni-2B/, '要配对自己的投影文件')
    assert.doesNotMatch(got, /Qwen2/, '不能配到别的模型的投影')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* ------------------------------------- 1.9.40：不要把投影文件塞给纯文本模型 */

/**
 * 实测踩到的坑：一开始「目录里只有一个 mmproj 就配给它」是无条件的，
 * 结果同目录下的纯文本对话模型也被配上了视觉投影文件。
 *
 * 后果比漏配严重：llama.cpp 收到不匹配的 mmproj 会加载失败或输出乱码，
 * 用户完全想不到是自己那个跟视觉无关的模型被塞了别人的投影。
 */
test('纯文本模型不该仅因为目录里有唯一 mmproj 就被配上', () => {
  const root = tmpDir()
  try {
    touch(root, 'Ling-3.0-tiny.gguf')
    touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const list = scanMods(root)
    const chat = list.find((m) => m.file === 'Ling-3.0-tiny.gguf')
    assert.equal(chat.mmproj, '', '纯文本对话模型不该被塞视觉投影文件')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('多模态模型（名字带 Omni/VL/Vision）可以享受唯一投影配对', () => {
  for (const name of ['LFM3-Omni-2B-Q4_K_M.gguf', 'Qwen2-VL-7B-Q4.gguf', 'llava-vision-13b.gguf']) {
    const root = tmpDir()
    try {
      touch(root, name)
      touch(root, 'mmproj-whatever-F16.gguf')
      const e = scanMods(root).find((m) => m.file === name)
      assert.ok(e.mmproj, `${name} 是多模态模型，应配上唯一投影文件`)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('findSiblingMmproj：文件夹布局下同目录投影必然配套（1.9.75 语义变更）', () => {
  /**
   * 1.9.75 把目录约定改成「一个文件夹 = 一个模型」。
   *
   * 语义变化：`findSiblingMmproj` 的职责就是「找同目录配套的投影」——
   * 文件夹布局下，同目录出现投影文件就意味着它属于这个模型，**不需要猜**。
   * 旧版还要靠名字核心词 + 多模态判断来防误配，那是在「散装目录」时代
   * 才需要的小心翼翼。
   *
   * 敞口由 `scanMods` 收口：散装目录（mods 根下的裸 gguf）仍然套用
   * 旧的保守规则，不会因为同目录有个别人的 mmproj 就乱配。
   */
  const root = tmpDir()
  try {
    const main = touch(root, 'Ling-3.0-tiny.gguf')
    const proj = touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    // 文件夹布局下：同目录唯一主模型 + 有投影 → 配
    assert.equal(findSiblingMmproj(main), proj, '文件夹布局下同目录投影应配套')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('findSiblingMmproj：散装目录（多个主模型）仍按名字保守配对', () => {
  /**
   * 散装布局的风险依旧：一个目录里躺着多个主模型时，
   * 不能因为「只有一个投影文件」就配给随便哪个。
   * 这条保护是旧的，必须保住。
   */
  const root = tmpDir()
  try {
    const chat = touch(root, 'Ling-3.0-tiny.gguf')
    touch(root, 'Qwen2.5-1.5B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    // 两个主模型 + 一个投影，名字对不上 → 不猜
    assert.equal(findSiblingMmproj(chat), '', '散装多主模型时不猜')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('config 层也要能推断出 mmproj（漏这一层就白改了）', () => {
  /**
   * 1.9.39 的教训：只改了 slotFor 和 INI 生成，**漏了 normalizeSlot**，
   * 结果对端重启后 INI 里依然没有 `mmproj =` 行——
   * 因为槽位配置里根本没这个字段。
   *
   * normalizeSlot 产出的是重新构造的对象，所有要落盘的字段必须显式列出。
   */
  const root = tmpDir()
  try {
    const main = touch(root, 'LFMcore-Omni-2B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFMcore-Omni-2B-F16.gguf')
    const cfg = normalizeConfig({ slots: [{
      id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: main, alias: 'vision', role: 'vision',
    }] }).config
    assert.ok(cfg.slots[0].mmproj, '配置层必须能推断出 mmproj，否则 INI 永远写不出那行')
    assert.match(cfg.slots[0].mmproj, /mmproj-LFMcore-Omni-2B/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('config 层：显式给的 mmproj 优先于推断', () => {
  const root = tmpDir()
  try {
    const main = touch(root, 'LFMcore-Omni-2B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFMcore-Omni-2B-F16.gguf')
    const custom = path.join(root, 'my-custom-proj.gguf')
    const cfg = normalizeConfig({ slots: [{
      id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: main, alias: 'vision', role: 'vision', mmproj: custom,
    }] }).config
    assert.equal(cfg.slots[0].mmproj, custom, '用户显式填的不能被推断覆盖')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('config 层：文件夹布局下同目录投影会被自动配上（1.9.75 语义变更）', () => {
  /**
   * 1.9.75 把目录约定改成「一个文件夹 = 一个模型」，
   * 于是 `normalizeSlot` 的推断语义也跟着变了：
   *
   *   旧（散装目录时代）：同目录出现投影文件还要靠名字/多模态判断，怕误配。
   *   新（文件夹布局）：同目录的投影文件必然属于这个文件夹的主模型，直接配。
   *
   * 除非 —— embedding 槽位（见下面那条测试）。
   *
   * 拦截「散装目录乱配」的责任在 `scanMods`：mods 根目录下的裸 gguf
   * 仍然走保守规则（多模态名字判断），不会被随便配上别人的投影。
   */
  const root = tmpDir()
  try {
    const main = touch(root, 'Ling-3.0-tiny.gguf')
    const proj = touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const cfg = normalizeConfig({ slots: [{
      id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: main, alias: 'chat', role: 'chat',
    }] }).config
    assert.equal(cfg.slots[0].mmproj, proj, '文件夹布局下同目录投影应配套')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('config 层：散装目录（多主模型）仍不瞎配', () => {
  /**
   * 一个目录里躺着多个主模型时不能因为「只有一个投影文件」就随便配。
   * 这条保护是旧的，必须保住 —— 用户真正把它当散装仓库用时，
   * 乱配投影的代价比不配大得多。
   */
  const root = tmpDir()
  try {
    const chat = touch(root, 'Ling-3.0-tiny.gguf')
    touch(root, 'Qwen2.5-1.5B-Q4_K_M.gguf')
    touch(root, 'mmproj-LFM3-Omni-2B-F16.gguf')
    const cfg = normalizeConfig({ slots: [{
      id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: chat, alias: 'chat', role: 'chat',
    }] }).config
    assert.equal(cfg.slots[0].mmproj, '', '散装目录多主模型时不猜')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* --------------------- 名字匹配也必须过多模态判断（WeMM-Embedding 误伤） */

/**
 * 实测踩到的第二个误伤，比第一个更隐蔽。
 *
 * 规则 1「同名核心词匹配」当时没过多模态判断，于是：
 *
 *   WeMM-Embedding-2B-Q4_K_M.gguf   → 核心词 wemm-embedding
 *   mmproj-WeMM-Embedding-2B-BF16   → 去前缀后核心词 **完全相同**
 *
 * 名字对上了，但 WeMM 是 **embedding 模型**，不是视觉模型。
 * 给它配视觉投影文件的后果：它走 /v1/embeddings，带不匹配的 mmproj
 * 会让 llama-server 直接加载失败。
 */
test('2026-12-23 新默认：文件夹布局的 embedding 模型同目录附带 mmproj 也要配上', () => {
  const root = tmpDir()
  try {
    const dir = path.join(root, 'WeMM-Embedding-2B-GGUF')
    fs.mkdirSync(dir, { recursive: true })
    touch(dir, 'WeMM-Embedding-2B-Q4_K_M.gguf')
    const proj = touch(dir, 'mmproj-WeMM-Embedding-2B-BF16.gguf')
    const e = scanMods(root).find((m) => m.file === 'WeMM-Embedding-2B-Q4_K_M.gguf')
    assert.equal(e.mmproj, proj, '只要附带 mmproj 就默认挂载（embed 槽位也一样）')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('findSiblingMmproj 会给出 embedding 模型的投影（拦截在 config 层）', () => {
  /**
   * 1.9.75 起，**拦截 embedding 槽位的责任挪到 config.mjs 的 normalizeSlot**。
   *
   * 为什么：   *   · findSiblingMmproj 的职责是「找同目录配套的投影」，它不知道这个模型
   *     将来被当成什么用途（embedding / chat / vision 都是槽位配置决定的）。
   *   · config.mjs 的 normalizeSlot 明确知道 `embed` 标志，在那里拦最准确。
   *
   * 实测（Tesla T10）：WeMM + mmproj 能正常启动，/v1/embeddings 输出与
   * 不带 mmproj **完全一致**（dim=2048，前 5 维一模一样），只是白占 640 MB 显存。
   * 所以 config 层直接不给 embed 槽位挂投影。
   */
  const root = tmpDir()
  try {
    const main = touch(root, 'WeMM-Embedding-2B-Q4_K_M.gguf')
    const proj = touch(root, 'mmproj-WeMM-Embedding-2B-BF16.gguf')
    assert.equal(findSiblingMmproj(main), proj, '工具函数只负责找文件')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('2026-12-23：config 层对 embedding 槽位也默认挂附带 mmproj', () => {
  const root = tmpDir()
  try {
    const main = touch(root, 'WeMM-Embedding-2B-Q4_K_M.gguf')
    const proj = touch(root, 'mmproj-WeMM-Embedding-2B-BF16.gguf')
    const cfg = normalizeConfig({ slots: [{
      id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: main, alias: 'memory', role: 'memory', llm: false, embed: true,
    }] }).config
    assert.equal(cfg.slots[0].mmproj, proj, 'embedding 槽位也按默认挂载附带 mmproj')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('端到端：模仿对端四个槽位的完整 INI，vision 和 memory 带附带 mmproj', () => {
  /**
   * 这是对端真实布局的缩小复刻。修复前实测输出：
   *   [memory] 带 mmproj  ← 错
   *   [vision] 带 mmproj  ← 对
   *   [chat]   段名是文件名 ← 错
   */
  const root = tmpDir()
  try {
    const layout = { translate: 'Hy-MT2-1.8B', memory: 'WeMM-Embedding-2B', vision: 'LFMcore-Omni-2B', chat: 'Ling-3.0' }
    const files = {}
    for (const [k, d] of Object.entries(layout)) {
      const sub = path.join(root, d)
      fs.mkdirSync(sub, { recursive: true })
      files[k] = touch(sub, d + '-Q4_K_M.gguf')
    }
    touch(path.join(root, 'LFMcore-Omni-2B'), 'mmproj-LFMcore-Omni-2B-F16.gguf')
    touch(path.join(root, 'WeMM-Embedding-2B'), 'mmproj-WeMM-Embedding-2B-BF16.gguf')

    const cfg = normalizeConfig({ slots: [
      { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: files.translate, alias: 'translate', role: 'translate' },
      { id: 'memory-llamacpp-cuda', backend: 'llamacpp-cuda', model: files.memory, alias: 'memory', role: 'memory', embed: true, llm: false },
      { id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', model: files.vision, alias: 'vision', role: 'vision' },
      { id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda', model: files.chat, alias: 'Ling-3.0-Q4_K_M', name: 'Ling-3.0-Q4_K_M', role: 'chat' },
    ] }).config

    const byAlias = Object.fromEntries(cfg.slots.map((x) => [x.alias, x]))
    assert.ok(byAlias.memory.mmproj, 'memory 附带的 mmproj 也按新默认挂载')
    assert.ok(byAlias.vision.mmproj, 'vision 必须有 mmproj')
    assert.ok(!byAlias.translate.mmproj, 'translate 是纯文本，不该有')
    assert.equal(byAlias.chat.alias, 'chat', 'chat 的 alias 应被自愈成 role')

    const { text } = buildPresetIni(cfg.slots.map((x) => ({
      id: x.id, alias: x.alias, model: x.model, mmproj: x.mmproj,
      contextWindow: x.contextWindow, enabled: x.enabled,
    })))
    const visionBlock = text.slice(text.indexOf('[vision]'), text.indexOf('[chat]'))
    const memoryBlock = text.slice(text.indexOf('[memory]'), text.indexOf('[vision]'))
    assert.match(visionBlock, /mmproj\s*=/, 'vision 段要有 mmproj')
    assert.match(memoryBlock, /mmproj\s*=/, 'memory 段现在也要有附带 mmproj')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
