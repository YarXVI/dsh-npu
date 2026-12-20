/**
 * GGUF 架构预检（1.9.41）
 *
 * ## 对端的真实故障
 *
 * vision 槽位永远 500，插件只说一句：
 *
 *     500 {"error":{"code":500,"message":"model name=vision failed to load"}}
 *
 * 用户看不出任何原因。手动跑 llama-server 才看到真正的原因：
 *
 *     E mtmd_get_memory_usage: error: Failed to load CLIP model from ...mmproj...gguf
 *     E llama_model_load: error loading model: unknown model architecture: 'lfm3'
 *     E srv  load_model: failed to load model, '...LFM3-Omni-2B-Q4_K_M.gguf'
 *
 * 也就是说：**运行时不支持 `lfm3` 这个架构**。
 *
 * LFM3 是 2026-10-27 才进 llama.cpp 的：
 *   - #31252 加 `lfm3` 架构 → b11938
 *   - #31257 加 LFM3-Omni（含 mmproj / 音频）→ v0.8.0 / b11960
 * 对端跑的是 b11871，比两者都旧，所以必然失败。
 *
 * 这不是插件能修的（要升级运行时），但**插件可以立刻说清原因**：
 * 现在用户只能拿到「failed to load」，得自己去翻 stderr。
 *
 * ## 做法
 *
 * GGUF 文件头里有 `general.architecture` 元数据，读它就知道模型是什么架构。
 * 配合一张「架构 → 最低运行时版本」的表，就能在**加载前**判断：
 *   - 不认识这个架构 → 明确告诉用户「运行时不支持 X，需要升级到 bN」；
 *   - 认识 → 正常启动。
 *
 * 只在**加载失败后**用于解释原因，不阻止启动——因为版本表可能不准，
 * 而误拦一个能跑的模型比给一个准确报错糟糕得多。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readGgufArchitecture, explainLoadFailure, MIN_BUILD_FOR_ARCH } from '../lib/gguf-meta.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

/** 手工构造一个最小 GGUF 头：magic + version + tensorCount + kvCount + 一个 general.architecture */
function writeMinimalGguf(file, architecture) {
  const parts = []
  // magic 'GGUF' (4 bytes) + version u32 = 3
  parts.push(Buffer.from('GGUF', 'ascii'))
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b }
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n), 0); return b }
  parts.push(u32(3))       // version
  parts.push(u64(0))       // tensorCount
  parts.push(u64(1))       // kvCount = 1
  // key: gguf string = u64 length + bytes
  const key = Buffer.from('general.architecture', 'utf8')
  parts.push(u64(key.length), key)
  // value type u32: 8 = string
  parts.push(u32(8))
  const val = Buffer.from(architecture, 'utf8')
  parts.push(u64(val.length), val)
  fs.writeFileSync(file, Buffer.concat(parts))
}

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-meta-'))
  return path.join(dir, name)
}

test('能从 GGUF 头里读出 general.architecture', () => {
  const f = tmpFile('m.gguf')
  try {
    writeMinimalGguf(f, 'lfm3')
    assert.equal(readGgufArchitecture(f), 'lfm3')
  } finally { fs.rmSync(path.dirname(f), { recursive: true, force: true }) }
})

test('非 GGUF 文件返回空，不抛错', () => {
  const f = tmpFile('bad.gguf')
  try {
    fs.writeFileSync(f, Buffer.from('not a gguf at all'))
    assert.equal(readGgufArchitecture(f), '')
  } finally { fs.rmSync(path.dirname(f), { recursive: true, force: true }) }
})

test('文件不存在返回空，不抛错', () => {
  assert.equal(readGgufArchitecture('D:\\no\\such\\model.gguf'), '')
})

test('真实 gguf 能读出架构（本机有就验，没有就 skip）', (t) => {
  /**
   * 用本机真实模型验证解析器对真实 GGUF 格式有效。
   * 没有模型文件时 skip（可见，不静默通过）。
   */
  const candidates = [
    path.join(here, '..', '..', '..', 'dsh-npu-data', 'mods', 'llamacpp', 'Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'),
    'D:\\dsh-npu-data\\mods\\llamacpp\\Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
  ]
  const found = candidates.find((p) => { try { return fs.statSync(p).isFile() } catch { return false } })
  if (!found) return t.skip('本机没有真实 gguf 可用于验证')
  const arch = readGgufArchitecture(found)
  assert.ok(arch, '真实模型应能读出架构')
  assert.match(arch, /^qwen/i, `Qwen2.5 的架构应是 qwen*，实际 ${arch}`)
})

test('架构 → 最低版本表：LFM3 需要 b11960（Omni）或 b11938（纯文本）', () => {
  /**
   * 依据（外部权威来源）：
   *   - LFM3 架构进 llama.cpp：PR #31252，commit 19cce69199，b11938
   *   - LFM3-Omni（含 mmproj）：PR #31257，v0.8.0 / b11960
   *
   * 表里取较严的 b11960：LFM3-Omni 用 F16 mmproj，低于这个版本
   * 连 CLIP 都加载不了（实测报 Failed to load CLIP model）。
   */
  assert.equal(MIN_BUILD_FOR_ARCH.lfm3, 11960)
})

test('加载失败 + 架构比运行时新 → 报错要说清「需要升级运行时」', () => {
  /**
   * 这是本修复的核心：把 `failed to load` 变成可行动的信息。
   * 用户现在的处境是「模型加载失败」，得自己去翻 stderr 才知道是版本问题。
   */
  const msg = explainLoadFailure({
    modelPath: 'D:\\m\\LFM3-Omni-2B-Q4_K_M.gguf',
    architecture: 'lfm3',
    currentBuild: 11871,
  })
  assert.match(msg, /lfm3/, '要提到架构名')
  assert.match(msg, /11(?:96|9\d\d)|b1[12]\d{3}/, '要给出需要的版本号')
  assert.match(msg, /升级|更新/, '要告诉用户该怎么办')
})

test('架构不新于运行时 → 不误导用户去升级', () => {
  const msg = explainLoadFailure({
    modelPath: 'D:\\m\\Qwen2.5.gguf',
    architecture: 'qwen2',
    currentBuild: 11871,
  })
  assert.doesNotMatch(msg, /升级运行时|需要升级/, '能跑的架构不该建议升级')
})

test('读不到架构时不瞎猜原因', () => {
  /**
   * 解析不出架构（旧格式/损坏/非 GGUF）时，给通用说明即可。
   * 编一个「你的运行时太旧」是错的——那会让用户白升一次级。
   */
  const msg = explainLoadFailure({
    modelPath: 'D:\\m\\broken.gguf',
    architecture: '',
    currentBuild: 11871,
  })
  assert.ok(msg.length > 0, '要有可读的信息')
  assert.doesNotMatch(msg, /lfm3|不认识的架构/, '读不到架构就不能断言是架构问题')
})

/* ------------------------------------------------ 接线检查：报错要真的被增强 */

test('supervisor 的失败路径必须调用 explainLoadFailure', () => {
  /**
   * 单测过了不等于线上生效。1.9.39 的教训就是「代码写了但没接线」：
   * mmproj 生成逻辑加在 slotFor/INI 里，漏了配置归一化那一层，
   * 结果对端重启后 INI 里连 `mmproj =` 都没出现。
   *
   * 所以这里直接检查 supervisor 源码里**确实调用了**这两个函数。
   */
  const sup = fs.readFileSync(path.join(here, '..', 'lib', 'supervisor.mjs'), 'utf8')
  assert.match(sup, /import\s*\{[^}]*readGgufArchitecture/, 'supervisor 要导入 readGgufArchitecture')
  assert.match(sup, /import\s*\{[^}]*explainLoadFailure/, 'supervisor 要导入 explainLoadFailure')
  assert.match(sup, /explainLoadFailure\(\{/, '失败路径要真的调用它')
  assert.match(sup, /readGgufArchitecture\(slot\.model\)/, '要读真实模型文件的架构')
})

test('index.js 要把 llama.cpp build 号传给 supervisor', () => {
  const idx = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')
  assert.match(idx, /llamaBuildFn/, '要提供 build 号来源，否则报错里给不出准确版本')
  /**
   * 1.9.44 修 R-1：不能用不分后端的 `installedLlamaBuild`。
   *
   * 旧断言要求必须出现 `installedLlamaBuild`，但那个函数扫全部
   * `llamacpp-*-b*` 目录取最大值，会让 CUDA 槽位拿到 Vulkan 的构建号，
   * 于是报错增强反过来说「版本够新，不是版本问题」。
   * 现在改为按后端取值，所以这里锁的是新契约。
   */
  assert.match(idx, /installedBuildOfBackend/, '要按后端探测，不能跨后端取最大值')
  assert.doesNotMatch(idx, /installedLlamaBuild\b/, 'installedLlamaBuild 不分后端，不能再用在报错增强上')
})

test('supervisor 调 explainLoadFailure 时必须把 backend 传下去（1.9.44 修 R-1）', () => {
  const sup = fs.readFileSync(path.join(here, '..', 'lib', 'supervisor.mjs'), 'utf8')
  assert.match(sup, /resolveLlamaBuild\(this\.opts,\s*slot\s*&&\s*slot\.backend\)/,
    '不传 backend 就又会退化成跨后端取号')
})

test('报错增强只在加载失败时触发，不干扰正常请求', () => {
  const sup = fs.readFileSync(path.join(here, '..', 'lib', 'supervisor.mjs'), 'utf8')
  const i = sup.indexOf('explainLoadFailure({')
  assert.ok(i > 0)
  const before = sup.slice(Math.max(0, i - 800), i)
  assert.match(before, /fail(?:\(ed\))?\\s\+to\\s\+load|fail.*to.*load/i,
    '应被「failed to load」模式守住，避免每个错误都去读文件')
})
