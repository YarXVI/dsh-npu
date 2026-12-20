/**
 * D-8：「主槽位」必须同时属于当前推理框架。
 *
 * ## 真实故障（本机 2026-11-05 复现）
 *
 * 切一次框架会在配置里留下一个 `main-<新后端>` 槽位，而**旧后端的槽位按设计保留**
 * （见 `lib/inference.mjs` 里 `activeSlots()` 的注释：
 *   "Settings retain all backend profiles; only the selected engine enters
 *    the proxy catalog."）。
 *
 * 于是 Vulkan → ROCm → Vulkan 之后，`dsh-npu.json` 同时存在：
 *   memory-llamacpp-vulkan / translate-… / vision-… / chat-llamacpp-vulkan
 *   main-llamacpp-rocm        ← 残留
 *
 * 旧实现只判 id 前缀：
 *   const isMainSlot = (s) => s.id === 'main' || String(s.id).startsWith('main-')
 *   isMain: isMainSlot(s)
 *
 * 结果 `main-llamacpp-rocm` 被标成 `isMain: true`，而**当前后端是 vulkan**——
 * 这个槽位永远不会被服务，却在界面上冒充「当前启动模型」：
 *   - 表格把它当主槽位置顶；
 *   - 「移除主槽位？」「移除主槽位后需要重新选一个启动模型」等确认文案指向它；
 *   - 真正的 chat 槽位反而显示为普通行。
 *
 * 实测证据（注入残留槽位后读 `panel/slots`）：
 *   currentBackend: llamacpp-vulkan
 *   main-llamacpp-rocm   isMain=True   onCurrent=False   ← 矛盾
 *
 * ## 修复
 *
 * `isMain` = 是 main-* 槽位 **且** 属于当前后端。
 * 跨后端槽位照常列出（设计如此），只是不再冒充主槽位；它们本来就通过
 * `onCurrentBackend: false` 显示为「不同框架」，两个字段语义一致。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const indexSrc = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')

/**
 * 复刻 index.js 里的判定逻辑，用它对真实数据集做行为断言。
 *
 * 为什么复刻而不是直接 import：该逻辑是 `/slots` handler 里的内联表达式，
 * 没有导出。这里保持与源码逐字一致的语义，并在下面用正则校验源码没有漂移——
 * 一旦有人改了源码的判定，本测试的"源码契约"用例会先失败，提醒同步这里。
 */
function buildIsMain(currentBackend) {
  const isMainSlot = (s) => s.id === 'main' || String(s.id).startsWith('main-')
  // 1.9.99 共享槽位存族名占位 `llamacpp`；它属于任一 llama.cpp 变体（修复 F-09）
  return (s) => isMainSlot(s) && (String(s.backend || '') === currentBackend
    || String(s.backend || '') === 'llamacpp')
}

test('D-8：其他后端残留的 main-* 槽位不得被标为主槽位', () => {
  const slots = [
    { id: 'memory-llamacpp-vulkan', backend: 'llamacpp-vulkan', role: 'memory' },
    { id: 'translate-llamacpp-vulkan', backend: 'llamacpp-vulkan', role: 'translate' },
    { id: 'vision-llamacpp-vulkan', backend: 'llamacpp-vulkan', role: 'vision' },
    { id: 'chat-llamacpp-vulkan', backend: 'llamacpp-vulkan', role: 'chat' },
    { id: 'main-llamacpp-rocm', backend: 'llamacpp-rocm', role: 'chat' }, // 残留
  ]
  const isMain = buildIsMain('llamacpp-vulkan')
  const mains = slots.filter(isMain)

  assert.equal(mains.length, 0,
    '真正的 4 个 vulkan 槽位 id 都不带 main- 前缀，所以当前后端**没有**主槽位；' +
    '残留的 main-llamacpp-rocm 绝不能顶替')
  // 反向确认：旧实现会把这个残留标成主槽位（这就是被修掉的 bug）
  const oldIsMain = (s) => s.id === 'main' || String(s.id).startsWith('main-')
  assert.equal(slots.filter(oldIsMain).length, 1,
    '旧实现确实会标出 1 个（证明这个回归用例有意义，不是空断言）')
})

test('D-8：残留槽位与当前后端一致时，才认它是主槽位', () => {
  const slots = [
    { id: 'chat-llamacpp-rocm', backend: 'llamacpp-rocm', role: 'chat' },
    { id: 'main-llamacpp-rocm', backend: 'llamacpp-rocm', role: 'chat' },
  ]
  const isMain = buildIsMain('llamacpp-rocm')
  assert.equal(isMain(slots[0]), false, '普通槽位不是主槽位')
  assert.equal(isMain(slots[1]), true, '当前后端上的 main-* 才是主槽位')
  assert.equal(slots.filter(isMain).length, 1, '同一后端最多认一个')
})

test('D-8：切回原框架后，原后端若仍有 main-* 槽位则照常认', () => {
  const slots = [
    { id: 'main-llamacpp-vulkan', backend: 'llamacpp-vulkan', role: 'chat' },
    { id: 'main-llamacpp-rocm', backend: 'llamacpp-rocm', role: 'chat' },
  ]
  assert.equal(buildIsMain('llamacpp-vulkan')(slots[0]), true)
  assert.equal(buildIsMain('llamacpp-vulkan')(slots[1]), false,
    '切到 vulkan 时不能把 rocm 的 main 也认成主槽位')
  assert.equal(buildIsMain('llamacpp-rocm')(slots[0]), false)
  assert.equal(buildIsMain('llamacpp-rocm')(slots[1]), true)
})

test('1.9.99/F-09：共享槽位族名 llamacpp 在任意 llama.cpp 变体下都是当前框架的主槽位', () => {
  const slots = [
    { id: 'main-llamacpp', backend: 'llamacpp', role: 'chat' },
    { id: 'main-llamacpp-rocm', backend: 'llamacpp-rocm', role: 'chat' },
  ]
  const isMain = buildIsMain('llamacpp-vulkan')
  assert.equal(isMain(slots[0]), true, '存族名 llamacpp 的主槽位属于所有 llama.cpp 变体')
  assert.equal(isMain(slots[1]), false, '旧版残留的具体其它变体仍不能冒充（D-8 不放宽）')
})

test('D-8 源码契约：isMain 判定必须同时看后端', () => {
  assert.match(indexSrc, /const isMainSlot = \(s\) => s\.id === 'main' \|\| String\(s\.id\)\.startsWith\('main-'\)/,
    'isMainSlot 仍只判 id 前缀（它是纯谓词，保留）')
  assert.match(
    indexSrc,
    /isMain:\s*isMainSlot\(s\)\s*&&\s*\(String\(s\.backend \|\| ''\) === currentBackend\s*\|\|\s*String\(s\.backend \|\| ''\) === 'llamacpp'\)/,
    'isMain 必须是「id 是 main-*」且「属于当前后端」的合取',
  )
  // 明确禁止退回旧写法
  assert.doesNotMatch(indexSrc, /isMain:\s*isMainSlot\(s\)\s*,/,
    '不许退回只按 id 前缀判主槽位——那正是 D-8')
})

test('D-8：跨后端槽位仍要保留并列出，不能被过滤掉', () => {
  // 设计意图：Settings retain all backend profiles
  assert.match(indexSrc, /Settings retain all backend profiles/,
    '跨后端保留槽位是设计意图，注释应保留')
  // 不能靠 filter 把跨后端槽位从列表里删掉（那会让用户看不到"我还有哪些框架的槽位"）
  assert.doesNotMatch(indexSrc, /\.filter\([^)]*onCurrentBackend/,
    '不靠过滤隐藏跨后端槽位，而是标 onCurrentBackend 让前端弱化')
  assert.doesNotMatch(indexSrc, /slots:\s*\(c\.slots \|\| \[\]\)\.filter/,
    'slots 列表必须全量返回（1.9.21 契约）')
  // 1.9.99：onCurrentBackend 改为按模型族判定（llamacpp 各框架共享一份 GGUF 列表）
  assert.match(indexSrc, /onCurrentBackend:\s*\(\(\) => \{/,
    'onCurrentBackend 要如实标注（按模型族）')
  assert.match(indexSrc, /if \(v\.startsWith\('llamacpp'\)\) return 'gguf'/,
    'llama.cpp 系（cuda/vulkan/rocm）视为同一族')
})

test('D-8：修复不影响「调用表包含主槽位」的既有契约', () => {
  // 1.9.21 的契约：主槽位要出现在表里（标注而非过滤）
  assert.doesNotMatch(indexSrc, /filter\(isMultiSlot\)/,
    '1.9.21 起不再过滤主槽位')
  assert.match(indexSrc, /isMain:/, '仍要输出 isMain 字段')
})
