/**
 * 模型目录（mods）：插件不预装任何模型，只扫描用户自己放进来的 GGUF。
 *
 * ## 1.9.75 起的目录约定（一个文件夹 = 一个模型）
 *
 *   <数据根目录>/mods/
 *     <模型文件夹>/
 *       主模型.gguf          ← 文件夹里最大的非投影 gguf，就是要加载的那个
 *       mmproj-xxx.gguf      ← 可选：视觉投影文件，自动挂到主模型上
 *       任意其他文件          ← 忽略（tokenizer / 配置 / 说明文档都行）
 *
 * 为什么改成「以文件夹为单位」：
 *
 *   1. **mmproj 不再可能被当成主模型**。
 *      旧版只认「文件名以 mmproj 开头」的投影文件，于是
 *      `Index-Translate-2B.mmproj-f16.gguf`（mmproj 在中间）被当成
 *      一个 637 MB 的「模型」放进列表，用户点了会加载失败。
 *
 *   2. **目录名可控**。文件名五花八门（带量化后缀、带作者、带版本），
 *      而文件夹名是用户自己起的，列表里显示的就是它——干净、稳定，
 *      换量化版本不用改配置。
 *
 *   3. **mmproj 自动配对零歧义**。同一个文件夹里的投影文件必然属于
 *      这个文件夹的主模型，不需要靠文件名猜前缀。
 *
 * 兼容：mods 根目录下的散装 `*.gguf` 仍然会扫（老用户不用搬家），
 * 但**根目录下的散装 mmproj 会被忽略**——没有主模型可配，收进来只会添乱。
 */
import fs from 'node:fs'
import path from 'node:path'
import { readGgufLimits, readGgufArchitecture } from './gguf-meta.mjs'
import {
  DIR_NAMES, LEGACY_NAMES, MODS_DIRNAME, MODS_FORMAT_DIRS, modsDir, legacyStrataDataDir, trashDir,
} from './paths.mjs'
export { MODS_DIRNAME, MODS_FORMAT_DIRS } from './paths.mjs'

/**
 * 目录名/格式目录清单统一来自 `lib/paths.mjs`（MODS_DIRNAME / MODS_FORMAT_DIRS）。
 * 仅在此 re-export 以兼容既有 import；本文件不再保留第二份字面量。
 */

/**
 * 1.9.85：按扩展名判断模型格式（下载分流用）。
 *
 * 用户要求：下载时自动分格式目录——GGUF 进 GGUF/，ONNX 进 ONNX/。
 * 只认有明确归属的后缀；其余返回空串，由调用方拒绝（不猜、不乱放）。
 */
export function formatOfModelFile(name) {
  const s = String(name || '').trim().toLowerCase()
  if (!s) return ''
  if (/\.gguf$/.test(s)) return 'GGUF'
  if (/\.(onnx|ort)$/.test(s)) return 'ONNX'
  if (/\.strata$/.test(s)) return 'Strata'
  if (/\.flm$/.test(s)) return 'FLM'
  return ''
}

/** GGUF 模型根（`<dataRoot>/Mods/GGUF`） */
export function ggufDirOf(root) {
  return path.join(String(root || ''), MODS_FORMAT_DIRS[0])
}

/** 从文件名里认量化等级，认不出返回空串 */
export function parseQuant(file) {
  const base = path.basename(String(file || ''), '.gguf')
  // IQ4_XS / Q4_K_M / Q8_0 / F16 / BF16 / Q4_0 等
  // 1.9.86：`Q\d+_K_*` 允许任意字母后缀（Q2_K_XL / Q4_K_XXL 这类 UD 变清算法中常见）
  const m = /\b(IQ\d+_[A-Z0-9]+|Q\d+_K_[A-Z]+|Q\d+_K|Q\d+_\d+|Q\d+|BF16|F16|F32)\b/i.exec(base)
  return m ? m[1].toUpperCase() : ''
}

/** 从文件名猜模型家族（只用于展示分组，不影响加载） */
export function parseFamily(file) {
  const base = path.basename(String(file || ''), '.gguf').toLowerCase()
  const known = ['qwen', 'llama', 'gemma', 'phi', 'mistral', 'deepseek', 'yi', 'glm', 'internlm', 'baichuan', 'minicpm']
  for (const k of known) if (base.includes(k)) return k
  return ''
}

/** 参数规模（如 1.5B / 7B），从文件名里读 */
export function parseParams(file) {
  const m = /(\d+(?:\.\d+)?)\s*B(?![a-z])/i.exec(path.basename(String(file || ''), '.gguf'))
  return m ? m[1] + 'B' : ''
}

/**
 * 文件名像不像视觉投影（mmproj）。
 *
 * **1.9.75 放宽到「任意位置含 mmproj」**：
 * 旧版用 `/^mmproj/i`（必须开头），于是官方发布的
 * `Index-Translate-2B.mmproj-f16.gguf` 完全没被认出来，
 * 637 MB 的投影文件被当成可加载的主模型塞进了列表。
 *
 * 现在同时认：
 *   - `mmproj-xxx.gguf`        （llama.cpp 官方命名）
 *   - `xxx.mmproj-f16.gguf`    （Index-Translate / 部分第三方命名）
 *   - `xxx-mmproj.gguf`
 */
export function looksLikeMmprojName(file) {
  // 第六轮 R6-RT-01：只看文件名；调用方常传完整路径，若路径/目录名含 mmproj 会把主模型误判成投影。
  const name = path.basename(String(file || ''))
  if (!/\.gguf$/i.test(name)) return false
  return /mmproj/i.test(name)
}

/**
 * 判断一个模型是否可能是多模态（1.9.40 引入，1.9.75 仍保留）。
 *
 * 用途：散装目录（无文件夹结构）下，决定「目录里唯一的 mmproj 能否配给它」。
 *
 * 为什么不能无条件配：同目录下的纯文本模型（`Ling-3.0-tiny.gguf`）会被
 * 配上 `mmproj-LFM3-Omni-2B-F16.gguf`，llama.cpp 收到不匹配的投影文件会
 * 直接加载失败或输出乱码，而用户根本想不到是自己那个跟视觉无关的模型被塞了别人的投影。
 *
 * 同样是 embedding 模型（`WeMM-Embedding-2B`）的雷区——去前缀后核心词相同，
 * 名字匹配会命中，但它走 /v1/embeddings，带不匹配的 mmproj 直接加载失败。
 *
 * 宁可漏配（用户可显式填 mmproj 字段），也不要乱塞。
 */
/**
 * 1.9.90：**MTP 草稿模型**（Multi-Token Prediction / 投机解码）。
 *
 * 用户故障现场：`Qwen4-35B-A3B-Uncensored/` 里主模型还没下完（只有 .part），
 * 目录里唯一完整的 gguf 是 `mtp-...-Q4_K_M.gguf`（1.2GB 的草稿模型）。
 * scanMods 按「体积最大的非投影文件」把 mtp 当成了主模型 → 模型清单里
 * 出现一个「Qwen4-...-mtp」→ 用户选进 chat 槽位 → 加载「未运行」。
 *
 * 草稿模型只有预测头/小模型，**不能单独当对话模型**，所以：
 *   - 扫目录时排除它（不算主模型）；
 *   - 下载列表里标「投机解码草稿」，排到主模型后面。
 */
export function looksLikeMtpName(file) {
  const name = String(file || '')
  if (!/\.gguf$/i.test(name)) return false
  const stem = path.basename(name).replace(/\.gguf$/i, '')
  return /(^|[-_.])(mtp|draft)([-_.]|$)/i.test(stem)
}

/** 识别多分片 GGUF 的基础名（`foo-00001-of-00003.gguf` → `foo`） */
export function splitShardBase(fileName) {
  const name = path.basename(String(fileName || ''))
  const m = /^(.*)-\d{5}-of-\d{5}\.gguf$/i.exec(name)
  return m ? m[1].toLowerCase() : ''
}

/** 判断两个文件名是否属于同一个多分片 GGUF 模型 */
export function isSiblingShardOf(otherName, mainName) {
  const b1 = splitShardBase(otherName)
  const b2 = splitShardBase(mainName)
  return !!(b1 && b2 && b1 === b2)
}

/**
 * 从同目录的 gguf 列表里挑出 MTP 草稿文件。
 *
 * 优先与主模型同量化（Q4_K_M 主模型配 Q4_K_M 草稿）；有多份且量化对不上时
 * 取体积最大的那份（和 mmproj 的择优规则一致）。MTP 是可选附件，不能当主模型。
 *
 * @param {Array<{name:string,path:string,size?:number}>} files
 * @param {string} mainName 主模型文件名（不是完整路径）
 * @returns {{name:string,path:string,size?:number}|null}
 */
function pickMtpFromFiles(files, mainName) {
  const mtps = (Array.isArray(files) ? files : []).filter((f) => looksLikeMtpName(f.name))
  if (!mtps.length) return null
  if (mtps.length === 1) return mtps[0]
  const q = parseQuant(String(mainName || ''))
  const sameQ = q ? mtps.filter((f) => parseQuant(f.name) === q) : []
  const pool = sameQ.length ? sameQ : mtps
  pool.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))
  return pool[0]
}

function looksMultimodalName(file) {
  const stem = String(file || '').replace(/\.gguf$/i, '')
  // 注意：不要用裸 "mm" —— "WeMM-Embedding-2B" 会命中。
  return /(?:^|[-_.]|[a-z])(?:vl|vision|omni|multimodal|visual|llava|clip)(?=[-_.A-Z]|$)/i.test(stem)
}

/**
 * 读一个 gguf 的架构（只读前 64KB，1–3ms）。
 * 读不到返回空串，绝不猜。
 */
function archOf(file) {
  try { return String(readGgufArchitecture(file) || '').toLowerCase() } catch { return '' }
}

/**
 * 把多分片 GGUF（`foo-00001-of-00003.gguf` …）折叠成一条主模型记录：
 * - 选分片序号最小（`00001`）的作为代表文件（llama-server 必须从 00001 读 metadata）
 * - `size` / `sizeMB` 汇总所有分片字节数，避免预算估算严重偏小
 * - 非分片文件原样透传
 */
function groupShardedMains(mains) {
  const groups = new Map()
  const out = []
  for (const f of mains) {
    const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(path.basename(f.name || ''))
    if (!m) {
      out.push(f)
      continue
    }
    const key = m[1].toLowerCase()
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ f, idx: Number(m[2]) || 0 })
  }
  for (const items of groups.values()) {
    items.sort((a, b) => a.idx - b.idx)
    const first = items[0].f
    const totalSize = items.reduce((sum, x) => sum + (Number(x.f.size) || 0), 0)
    out.push({
      ...first,
      size: totalSize,
      sizeMB: Math.round(totalSize / 1048576),
      shardCount: items.length,
    })
  }
  return out
}

/**
 * 判断一个 gguf 是不是视觉投影文件。**文件名 + GGUF 架构双保险**。
 *
 * 只看文件名会漏（有的投影文件没写 mmproj）；
 * 只看架构要多读一次文件头（每个模型 +1~3ms）。
 * 所以：**文件名像就直接认**（99% 的情况，零成本），
 * 文件名不像才去读架构兜底。
 */
function isMmprojFile(file) {
  if (looksLikeMmprojName(file)) return true
  // 名字里没有 mmproj 标记——读架构兜底。投影文件的架构固定是 clip。
  return archOf(file) === 'clip'
}

/**
 * 扫描 mods 目录。
 *
 * @param {string} dir mods 根目录
 * @param {object} [opts]
 * @param {number} [opts.maxDepth=1] 允许向文件夹内多探几层（默认 1：只在模型文件夹里找）
 * @returns {Array<{file:string, path:string, name:string, folder:string, sizeMB:number,
 *   quant:string, family:string, params:string, mmproj:string, limits:object}>}
 */
export function scanMods(dir, opts = {}) {
  // 默认只往下探 1 层：mods/<文件夹>/<文件>。
  // 原来的默认是 3，会钻进文件夹的子目录去把别人的 gguf 捞出来。
  const maxDepth = opts.maxDepth == null ? 1 : opts.maxDepth
  const out = []

  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }

  /** 收集一个目录里所有 .gguf（含子层，受 maxDepth 限制） */
  const collectGguf = (d, depth) => {
    const found = []
    let list
    try { list = fs.readdirSync(d, { withFileTypes: true }) } catch { return found }
    for (const e of list) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) {
        if (depth < maxDepth) found.push(...collectGguf(full, depth + 1))
        continue
      }
      if (!/\.gguf$/i.test(e.name) || /^(\\\\|\/\/)/.test(full)) continue
      let size = 0
      try { size = fs.statSync(full).size } catch { /* ignore */ }
      found.push({ name: e.name, path: full, size, sizeMB: Math.round(size / 1048576) })
    }
    return found
  }

  /**
   * 从一个 gguf 集合里挑出「主模型 + 投影文件」。
   *
   * 主模型 = 体积最大的非投影文件。
   * 为什么按体积：投影文件一定比主模型小得多（几百 MB vs 1~5 GB），
   * 而用户可能往文件夹里放多个量化版本——此时取最大的那个不如取
   * 「没有投影标记的第一个」，但体积法对「多量化同目录」会选最大量化（通常是质量最高的），
   * 这个行为对用户更有利。
   */
  const pickFrom = (files, folderName, folderPath) => {
    if (!files.length) return null
    const projs = []
    const rawMains = []
    for (const f of files) {
      if (isMmprojFile(f.path)) projs.push(f)
      else if (looksLikeMtpName(f.path)) { /* 草稿模型：不算主模型 */ }
      else rawMains.push(f)
    }
    if (!rawMains.length) return null   // 只有投影文件，没有主模型 → 整个文件夹跳过
    const mains = groupShardedMains(rawMains)
    mains.sort((a, b) => b.size - a.size)
    const main = mains[0]
    projs.sort((a, b) => b.size - a.size)
    const mmproj = projs.length ? projs[0].path : ''
    const mtp = pickMtpFromFiles(files, main.name)

    return {
      file: main.name,
      path: main.path,
      /**
       * 显示名：**文件夹名优先**（1.9.75）。
       * 这样换量化版本不用改配置，列表里也不会有 `Q4_K_M` 这种噪音。
       * 散装文件（不在文件夹里）才退回文件名。
       */
      name: folderName || main.name.replace(/\.gguf$/i, ''),
      folder: folderName || '',
      sizeMB: main.sizeMB,
      quant: parseQuant(main.name),
      family: parseFamily(main.name) || parseFamily(folderName || ''),
      params: parseParams(main.name) || parseParams(folderName || ''),
      mmproj,
      /** 同目录附带的 MTP 草稿模型（没有就是空字符串）。MTP 本身不算主模型。 */
      mtp: mtp ? mtp.path : '',
      alternateMains: mains.slice(1).map((m) => m.path),
      limits: readGgufLimits(main.path),
    }
  }

  /**
   * 扫一个根目录下的「文件夹 = 模型」。
   *
   * `skipFormatDirs` 用于**旧布局兼容**：`Mods/GGUF`、`Mods/FLM`、`Mods/ONNX`、`Mods/Strata`
   * 这些是按格式分的容器目录，不能当成「一个叫 GGUF 的模型」。
   */
  const scanFolders = (root, skipFormatDirs) => {
    let list = []
    try { list = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      if (!e.isDirectory()) continue
      const lower = e.name.toLowerCase()
      if (skipFormatDirs && (MODS_FORMAT_DIRS.some((f) => f.toLowerCase() === lower) || /^(tts|asr|runtimes|image|video)$/i.test(lower))) continue
      // 保留目录：llm 运行时放这里，不是模型（老布局 / flm）
      if (lower === DIR_NAMES.runtimes) continue
      const folderPath = path.join(root, e.name)
      const files = collectGguf(folderPath, 1)
      const entry = pickFrom(files, e.name, folderPath)
      if (entry) out.push(entry)
    }
  }

  /** ① 新布局：`Mods/GGUF/<模型>/<文件>` */
  const ggufRoot = path.join(dir, MODS_FORMAT_DIRS[0])
  if (!/^(\\\\|\/\/)/.test(ggufRoot)) {
    try { if (fs.statSync(ggufRoot).isDirectory()) scanFolders(ggufRoot, false) } catch { /* 没有 GGUF 目录 */ }
  }
  /** ② 旧布局：`Mods/<模型>/<文件>`（跳过按格式分的容器目录） */
  scanFolders(dir, true)

  /**
   * ③ 兼容：根目录下的散装 gguf（老用户不用搬家）。
   *
   * 1.9.79：**两个根都要扫** —— `Mods/GGUF` 下的散装 gguf（下载器默认落在这里）
   * 和 `Mods` 根下的散装 gguf（更老的布局）。只扫 `Mods` 根的话，面板「下载 GGUF」
   * 装完的模型会**看不见**（文件在 `Mods/GGUF/xxx.gguf`，而扫描只认文件夹）。
   */
  const scanLoose = (root) => {
    let list = []
    try { list = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
    const loose = []
    for (const e of list) {
      if (e.isDirectory()) continue
      if (!/\.gguf$/i.test(e.name)) continue
      const full = path.join(root, e.name)
      let size = 0
      try { size = fs.statSync(full).size } catch { /* ignore */ }
      loose.push({ name: e.name, path: full, size, sizeMB: Math.round(size / 1048576) })
    }
    if (!loose.length) return
    /**
     * 散装区**不配对 mmproj**：没有文件夹做归属边界，只能靠文件名猜。
     * 但旧逻辑（名字前缀匹配 + 多模态判断）是对的，这里保留。
     * 2026-12-23：MTP 附件只要同目录有就补上（与 mmproj 的保守规则分开：MTP 文件名本身
     * 带 mtp 标记、归属清楚；mmproj 同名/多份时仍按旧规则不瞎配）。
     */
    const projs = []
    const rawMains = []
    for (const f of loose) {
      if (isMmprojFile(f.path)) projs.push(f)
      else if (!looksLikeMtpName(f.name)) rawMains.push(f)
    }
    const mains = groupShardedMains(rawMains)
    for (const main of mains) {
      let mmproj = ''
      if (projs.length) {
        const mainBase = main.name.replace(/\.gguf$/i, '')
        const core = (s) => s.replace(/\.mmproj/i, '').replace(/^mmproj-/i, '').split('-').slice(0, 2).join('-').toLowerCase()
        const byName = projs.filter((p) => core(p.name.replace(/\.gguf$/i, '').replace(/^mmproj-/i, '')) === core(mainBase))
        if (byName.length === 1 && looksMultimodalName(main.name)) mmproj = byName[0].path
        else if (projs.length === 1 && looksMultimodalName(main.name)) mmproj = projs[0].path
      }
      const mtpHit = pickMtpFromFiles(loose.filter((f) => looksLikeMtpName(f.name)), main.name)
      const mtp = mtpHit ? mtpHit.path : ''
      out.push({
        file: main.name,
        path: main.path,
        name: main.name.replace(/\.gguf$/i, ''),
        folder: '',
        sizeMB: main.sizeMB,
        quant: parseQuant(main.name),
        family: parseFamily(main.name),
        params: parseParams(main.name),
        mmproj,
        mtp,
        alternateMains: [],
        limits: readGgufLimits(main.path),
      })
    }
    // 散装 mmproj 一个都不进列表（没有主模型可配，收进来只会让用户点错）
  }
  scanLoose(ggufRoot)
  scanLoose(dir)

  // 同名优先浅层，方便用户覆盖
  out.sort((a, b) => (a.file === b.file ? a.path.length - b.path.length : a.file.localeCompare(b.file)))
  return out
}

/**
 * 按主模型路径找配套的 mmproj。
 *
 * 1.9.75：**文件夹布局下直接取同目录的投影文件**（零歧义）。
 * 散装布局退回到旧的「名字前缀 + 多模态判断」规则。
 *
 * @param {string} modelPath 主模型 .gguf 路径
 * @returns {string} 配套 mmproj 的绝对路径，找不到返回空串
 */
export function findSiblingMmproj(modelPath) {
  const p = String(modelPath || '')
  if (!/\.gguf$/i.test(p)) return ''       // flm 的 tag 不是文件
  const dir = path.dirname(p)

  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => /\.gguf$/i.test(n))
  } catch { return '' }
  if (!names.length) return ''

  const mainName = path.basename(p)
  /**
   * 文件夹布局：主模型和投影文件都在同一个「模型文件夹」里。
   * 判据：同级目录里除了它自己没有别的 gguf → 这就是文件夹布局，投影文件必然属于它。
   *
   * 用「同目录 gguf 数量」分两种局面，比猜名字可靠：
   *   - 集合里有 2~3 个 gguf，其中只有一个是投影 → 直接配（这是标准文件夹布局）
   *   - 集合里有多个主模型（散装）→ 退回名字匹配
   */
  const others = names.filter((n) => n !== mainName)
  const projNames = others.filter((n) => looksLikeMmprojName(n) || archOf(path.join(dir, n)) === 'clip')
  /**
   * MTP 草稿不是另一份「主模型」。之前把它算进 mainNames 会让「主模型 + mmproj + mtp」
   * 的文件夹被误判成散装多主模型，从而放弃目录布局的直接配对（Qwen4 实测 mmproj 丢失）。
   */
  const mainNames = others.filter((n) => !projNames.includes(n) && !looksLikeMtpName(n) && !isSiblingShardOf(n, mainName))

  // 局面 A：同目录只有一个主模型（就是它自己）+ 有投影 → 直接配，零歧义
  if (!mainNames.length && projNames.length) {
    const proj = projNames.sort((a, b) => {
      try { return fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size } catch { return 0 }
    })[0]
    return path.join(dir, proj)
  }

  // 局面 B：散装（同目录多个主模型）→ 旧规则，名字 + 多模态判断
  if (!projNames.length) return ''
  const basenameOf = (n) => n.replace(/\.gguf$/i, '')
  const core = (s) => s.replace(/\.mmproj/i, '').replace(/^mmproj-/i, '').split('-').slice(0, 2).join('-').toLowerCase()
  const mainCore = core(basenameOf(mainName))
  const byName = projNames.filter((n) => core(basenameOf(n)) === mainCore)
  if (byName.length === 1 && looksMultimodalName(mainName)) return path.join(dir, byName[0])
  if (projNames.length === 1 && looksMultimodalName(mainName)) return path.join(dir, projNames[0])
  return ''
}

/**
 * 找同目录附带的 MTP 草稿模型（mtp-*.gguf / *-mtp-*.gguf）。
 * 目录布局由 llama.cpp 的 --model-draft 在启动时消费；找不到返回空串。
 * @param {string} modelPath 主模型 .gguf 路径
 * @returns {string}
 */
export function findSiblingMtp(modelPath) {
  const p = String(modelPath || '')
  if (!/\.gguf$/i.test(p)) return ''
  const dir = path.dirname(p)
  let names = []
  try { names = fs.readdirSync(dir).filter((n) => /\.gguf$/i.test(n)) } catch { return '' }
  const mainName = path.basename(p)
  const others = names.filter((n) => n !== mainName)
  const mtpNames = others.filter((n) => looksLikeMtpName(n))
  if (!mtpNames.length) return ''
  const mainNames = others.filter((n) => !isMmprojFile(path.join(dir, n)) && !looksLikeMtpName(n) && !isSiblingShardOf(n, mainName))
  // 局面 A：单模型目录（同目录无其它主模型）→ 直接配对
  if (!mainNames.length) {
    const files = [mainName, ...mtpNames].map((name) => {
      let size = 0
      try { size = fs.statSync(path.join(dir, name)).size } catch { /* ignore */ }
      return { name, path: path.join(dir, name), size }
    })
    const hit = pickMtpFromFiles(files, mainName)
    return hit ? hit.path : ''
  }
  // 局面 B：散装多主模型目录 → 必须前缀核心名匹配，防止误挂其它模型的草稿
  const basenameOf = (n) => n.replace(/\.gguf$/i, '')
  const core = (s) => s.replace(/[-_.]?mtp[-_.]?/ig, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 2).join('-').toLowerCase()
  const mainCore = core(basenameOf(mainName))
  const matched = mtpNames.filter((n) => mainCore && core(basenameOf(n)) === mainCore)
  if (!matched.length) return ''
  const files = [mainName, ...matched].map((name) => {
    let size = 0
    try { size = fs.statSync(path.join(dir, name)).size } catch { /* ignore */ }
    return { name, path: path.join(dir, name), size }
  })
  const hit = pickMtpFromFiles(files, mainName)
  return hit ? hit.path : ''
}

/** 目录不存在就建好，返回绝对路径 */
/** 与 backend-service 的 `timestamp()` 同形状：20261206-172033-123 */
function tidyStamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

/**
 * 整理模型目录（用户要求「模型目录也整理一下」）。
 *
 * 目录约定是「一个文件夹 = 一个模型」（1.9.75 起），正常情况下不需要动。真正会变脏的是两类：
 *
 *   1. **孤儿投影目录**：主模型被删了，只剩 `*.mmproj-*.gguf`（本机实测
 *      `Index-Translate-2B-GGUF/` 里就一个 637 MB 的投影文件，`scanMods` 根本不会列它，
 *      纯占空间）；
 *   2. **空目录**：下载中断 / 手动删文件留下的空壳。
 *
 * 两条硬约束：
 *   - **不删用户数据**（契约 §0.5）：一律移到 `<dataRoot>/trash/<时间戳>/mods-orphan/`，
 *     用户想恢复随时能拿回去；
 *   - **不碰有主模型的目录**，也不碰「有其它文件但没有 gguf」的目录（那可能是用户
 *     自己放的说明/脚本，不该替他判断）。
 *
 * @param {string} root 模型目录（`<dataRoot>/Mods`）
 * @param {{dataRoot?:string, trashDir?:string, dryRun?:boolean}} [opts]
 * @returns {{moved:Array<{name:string,reason:string}>, kept:string[], dryRun:boolean, trash:string}}
 */
export function tidyModsDir(root, opts = {}) {
  const dir = String(root || '').trim()
  if (!dir) throw new Error('缺模型目录')
  const dataRoot = String(opts.dataRoot || path.dirname(dir)).trim()
  const trashBase = String(opts.trashDir || trashDir(dataRoot)).trim()
  const dryRun = opts.dryRun === true
  const target = path.join(trashBase, tidyStamp(), 'mods-orphan')
  const moved = []
  const kept = []
  const inspect = (scanRoot, skipFormatDirs) => {
    let list = []
    try { list = fs.readdirSync(scanRoot, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      if (!e || typeof e.isDirectory !== 'function' || !e.isDirectory()) continue
      const lower = e.name.toLowerCase()
      if (skipFormatDirs && (MODS_FORMAT_DIRS.some((f) => f.toLowerCase() === lower) || /^(tts|asr|runtimes|image|video)$/i.test(lower))) continue
      const full = path.join(scanRoot, e.name)
      let files = []
      try { files = fs.readdirSync(full) } catch { continue }
      const ggufs = files.filter((n) => /\.gguf$/i.test(n))
      const mains = ggufs.filter((n) => !looksLikeMmprojName(n))
      let reason = ''
      if (!files.length) reason = '空目录'
      else if (ggufs.length && !mains.length) reason = '只有 mmproj，没有主模型'
      if (!reason) { kept.push(e.name); continue }
      if (!dryRun) {
        try {
          fs.mkdirSync(target, { recursive: true })
          fs.renameSync(full, path.join(target, e.name))
        } catch { kept.push(e.name); continue }
      }
      moved.push({ name: e.name, reason })
    }
  }
  /**
   * 1.9.79：模型按格式分目录之后，新布局的模型在 `Mods/GGUF/*`。
   * 只扫 `Mods/*` 的话，孤儿投影目录藏在 GGUF 里就永远发现不了。
   * 两个根都扫：新布局（GGUF 下）+ 旧布局（Mods 根下，跳过格式目录）。
   */
  inspect(path.join(dir, MODS_FORMAT_DIRS[0]), false)
  inspect(dir, true)
  return { moved, kept, dryRun, trash: moved.length ? target : '' }
}

/**
 * 把「旧布局的模型路径」改写成按格式分的新路径（纯函数，可单测）。
 *
 *   <root>/Mods/<模型>/x.gguf            → <root>/Mods/GGUF/<模型>/x.gguf
 *   <root>/runtimes/Strata/Strata-data/… → <root>/Mods/Strata/…
 *
 * 已经是格式目录的（GGUF/FLM/ONNX/Strata）原样返回，保证幂等。
 */
export function rewriteModsPath(p, dataRoot) {
  const raw = String(p == null ? '' : p)
  if (!raw) return raw
  /**
   * 分隔符跟随输入：配置里可能是 `/` 也可能是 `\\`，改写后不该变成混合分隔符。
   * （Windows 两种都认，但混着写用户看着难受。）
   */
  const sep = raw.includes('\\') ? '\\' : (raw.includes('/') ? '/' : path.sep)
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  /**
   * 1) 旧的 Strata 数据根 → `Mods/Strata`。
   */
  const oldStrata = /^(.*?[\\/])runtimes[\\/]Strata[\\/]Strata-data([\\/].*)?$/i.exec(raw)
  if (oldStrata) return oldStrata[1] + MODS_DIRNAME + sep + MODS_FORMAT_DIRS[3] + (oldStrata[2] || '')
  /**
   * 2) `Mods` 下的路径：统一大小写 + 旧布局补上 `GGUF/`。
   *
   * **给了 dataRoot 就只认数据根下的 Mods** —— 否则 `D:/other/mods/foo.gguf`
   * 这种用户别处的同名目录会被误改（实测过，是真 bug）。
   */
  const root = String(dataRoot || '').trim().replace(/[\\/]+$/, '')
  let prefix = ''
  let rest = ''
  if (root) {
    // 数据根的分隔符跟随输入（配置里可能是 `/` 也可能是 `\`）
    const rootSep = root.replace(/[\\/]/g, sep)
    const m = new RegExp('^' + escRe(rootSep) + '[\\\\/](?:Mods|mods)[\\\\/](.+)$', 'i').exec(raw)
    if (m) { prefix = root + sep + MODS_DIRNAME + sep; rest = m[1] }
  } else {
    const m = /^(.*?[\\/]Mods)[\\/](.+)$/i.exec(raw)
    if (m) { prefix = m[1].replace(/mods$/i, MODS_DIRNAME) + sep; rest = m[2] }
  }
  if (!rest) return raw
  const first = rest.split(/[\\/]/)[0]
  if (MODS_FORMAT_DIRS.some((f) => f.toLowerCase() === first.toLowerCase())) return prefix + rest
  if (/^(runtimes|flm|tts|asr|image|video)$/i.test(first)) return raw
  /** 第三轮 storage：旧 `<Mods>/llamacpp/...` 迁移后内容直接落在 `GGUF/` 根（见 migrateModsLayout），
   *  改写必须与迁移目标一致，否则配置会被指向不存在的 `GGUF/llamacpp/...`。 */
  if (first.toLowerCase() === LEGACY_NAMES.llamacppMods) {
    const inner = rest.split(/[\\/]/).slice(1).join(sep)
    return inner ? prefix + MODS_FORMAT_DIRS[0] + sep + inner : raw
  }
  return prefix + MODS_FORMAT_DIRS[0] + sep + rest
}

/**
 * 迁移后安全改写配置路径（统一迁移/存储/展示共用的规则）：
 *   - 旧路径仍存在（搬迁失败/目标冲突/本来无需搬）→ 原样保留，绝不把配置指向另一个文件；
 *   - 旧路径已不存在（已迁移走）→ 用 rewriteModsPath 改到规范新布局；
 *   - 非路径 token / 已是新布局 → 原样返回。
 */
export function resolveMovedModsPath(p, dataRoot) {
  const raw = String(p == null ? '' : p)
  if (!raw) return p
  try { if (fs.existsSync(raw)) return p } catch { /* ignore */ }
  return rewriteModsPath(raw, dataRoot)
}

/**
 * 把模型目录整理成「按格式分类」的布局（用户要求）。
 *
 *   <dataRoot>/Mods/<模型>/          → <dataRoot>/Mods/GGUF/<模型>/
 *   <dataRoot>/runtimes/Strata/Strata-data → <dataRoot>/Mods/Strata
 *
 * 幂等；只在目标不存在时才 rename，失败只记录（不中断启动）。
 * **不动配置** —— 配置里的路径由 index.js 用 `rewriteModsPath()` 统一改写。
 */
export function migrateModsLayout(dataRoot, opts = {}) {
  const root = String(dataRoot || '').trim()
  const movedGguf = []
  const failed = []
  let movedStrata = ''
  if (!root) return { movedGguf, movedStrata, failed }
  const mods = modsDir(root)
  const gguf = path.join(mods, MODS_FORMAT_DIRS[0])
  try { fs.mkdirSync(gguf, { recursive: true }) } catch { /* ignore */ }
  let entries = []
  try { entries = fs.readdirSync(mods, { withFileTypes: true }) } catch { /* 没有 Mods */ }
  for (const e of entries) {
    if (!e || typeof e.isDirectory !== 'function') continue
    const lower = e.name.toLowerCase()
    /**
     * 审计 R2-03：旧布局还允许 `<Mods>/xxx.gguf` 散装文件（scanMods 至今兼容）。
     * 迁移只搬目录会留下散装文件，随后 index.js 的 rewriteModsPath 却把配置改到
     * `<Mods>/GGUF/xxx.gguf` —— 新路径不存在，槽位直接失效。这里一并搬迁散装 GGUF。
     */
    if (typeof e.isFile === 'function' && e.isFile()) {
      if (!/\.gguf$/i.test(e.name)) continue
      const from = path.join(mods, e.name)
      const to = path.join(gguf, e.name)
      if (fs.existsSync(to)) { failed.push(e.name + '：目标已存在，跳过'); continue }
      try {
        fs.renameSync(from, to)
        movedGguf.push(e.name)
      } catch (err) {
        failed.push(e.name + '：' + ((err && err.message) || err))
      }
      continue
    }
    if (!e.isDirectory()) continue
    if (MODS_FORMAT_DIRS.some((f) => f.toLowerCase() === lower)) continue
    if (lower === DIR_NAMES.runtimes || lower === 'flm' || lower === 'tts' || lower === 'asr' || lower === 'image' || lower === 'video') continue
    const from = path.join(mods, e.name)
    /**
     * 第三轮 storage：`Mods/llamacpp/` 是**旧版下载器留下的扁平容器**，里面每个散装 .gguf 各自是
     * 一个模型、子文件夹各自是一个模型。整目录 rename 到 `Mods/GGUF/llamacpp` 会把 N 个模型
     * 塌缩成 1 个名叫 llamacpp 的模型（体积最大的当主文件）。应把内容摊平搬进 `Mods/GGUF/`。
     */
    if (lower === LEGACY_NAMES.llamacppMods) {
      let children = []
      try { children = fs.readdirSync(from, { withFileTypes: true }) } catch (err) { failed.push('llamacpp：' + ((err && err.message) || err)); continue }
      for (const child of children) {
        const src = path.join(from, child.name)
        const dst = path.join(gguf, child.name)
        if (fs.existsSync(dst)) { failed.push('llamacpp/' + child.name + '：目标已存在，跳过'); continue }
        try {
          fs.renameSync(src, dst)
          movedGguf.push(child.isDirectory() ? 'llamacpp/' + child.name : child.name)
        } catch (err) {
          failed.push('llamacpp/' + child.name + '：' + ((err && err.message) || err))
        }
      }
      try { if (fs.readdirSync(from).length === 0) fs.rmdirSync(from) } catch { /* 有残留/占用就留着，配置仍认旧路径 */ }
      continue
    }
    const to = path.join(gguf, e.name)
    if (fs.existsSync(to)) { failed.push(e.name + '：目标已存在，跳过'); continue }
    try {
      fs.renameSync(from, to)
      movedGguf.push(e.name)
    } catch (err) {
      failed.push(e.name + '：' + ((err && err.message) || err))
    }
  }
  const oldStrata = legacyStrataDataDir(root)
  const newStrata = path.join(mods, MODS_FORMAT_DIRS[3])
  try {
    if (fs.existsSync(oldStrata) && !fs.existsSync(newStrata)) {
      fs.renameSync(oldStrata, newStrata)
      movedStrata = oldStrata + ' → ' + newStrata
    }
  } catch (err) {
    failed.push('Strata：' + ((err && err.message) || err))
  }
  return { movedGguf, movedStrata, failed }
}

export function ensureModsDir(root) {
  const dir = modsDir(root)
  fs.mkdirSync(dir, { recursive: true })
  // 1.9.79：GGUF 模型统一放 `Mods/GGUF`（按格式分类）。先建好，用户直接往里丢文件。
  try { fs.mkdirSync(path.join(dir, MODS_FORMAT_DIRS[0]), { recursive: true }) } catch { /* ignore */ }
  return dir
}

/**
 * 按名字挑模型：先精确匹配文件名，再匹配去掉扩展名的名字，最后模糊包含。
 *
 * 1.9.18：**支持绝对路径**。
 * 用户实测「多模型同时推理」点添加，报「未找到已安装的 GGUF 模型：
 * D:\LM_Studio_Models\mods\Hy-MT2-1.8B-Q8_0.gguf」——模型明明就在列表里。
 * 原因是前面的下拉框用 `modelKey(m)` 当 option.value，那是个**完整路径**，
 * 而这里只比较 `m.file` / `m.name`，路径永远匹配不上。
 *
 * 1.9.75 补：**文件夹名也要认**。目录名就是列表里显示的名字，
 * 用户很可能拿它当参数（尤其从面板里复制粘贴）。
 *
 * 调用方传入的实际形态有五种（都得认）：
 *   1. `Hy-MT2-1.8B-Q4_K_M.gguf`          文件名
 *   2. `Hy-MT2-1.8B-Q4_K_M`               去扩展名主干
 *   3. `D:\...\Hy-MT2-1.8B-Q4_K_M.gguf`  绝对路径
 *   4. `Hy-MT2-1.8B-GGUF`                 文件夹名（1.9.75 新增）
 *   5. `Hy-MT2`                            模糊包含
 *
 * @returns {object|null}
 */
export function findModel(list, want) {
  const raw = String(want || '').trim()
  if (!raw || !list || !list.length) return null
  const w = raw.toLowerCase()
  // ① 路径形态：按完整路径比对（Windows 大小写不敏感），
  //    再退一步只比文件名——用户可能把配置从别的机器拷过来，目录不同但文件同名。
  const looksLikePath = (p) => /^[a-z]:[\\/]|^\\\\|^\//i.test(p) || /[\\/]/.test(p)
  if (looksLikePath(raw)) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase()
    const byExact = list.find((m) => norm(m.path) === norm(raw))
    if (byExact) return byExact
    const base = norm(raw).split('/').pop()
    const byBase = list.find((m) => norm(m.file) === base)
    if (byBase) return byBase
  }
  return list.find((m) => String(m.file || '').toLowerCase() === w) ||
    // ② 文件夹名（1.9.75）
    list.find((m) => String(m.folder || '').toLowerCase() === w) ||
    list.find((m) => String(m.name || '').toLowerCase() === w) ||
    list.find((m) => String(m.folder || '').toLowerCase().includes(w)) ||
    list.find((m) => String(m.name || '').toLowerCase().includes(w)) ||
    null
}
