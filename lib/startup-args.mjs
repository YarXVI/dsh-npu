/**
 * 启动参数文件：让用户不改代码就能调各框架（FLM / llama.cpp）的启动参数。
 *
 * 文件位置：<数据根>/frameworks/startup-args.json
 * 结构：
 *   {
 *     "_readme": "占位符：{model} {serveModel} {port} {ctx}；改完在面板点「重新加载启动参数」",
 *     "flm":      { "label": "FastFlowLM (AMD NPU)", "args": ["serve", "{model}", "--port", "{port}", "--quiet"] },
 *     "llamacpp": { "label": "llama.cpp",            "args": ["-m", "{model}", "--port", "{port}", "--host", "127.0.0.1", "-c", "{ctx}", "-ngl", "all", "--no-webui"] }
 *   }
 *
 * 规则：
 *   - 文件 > 内置默认；单个框架缺失时用内置默认；
 *   - 支持 {model} {serveModel} {port} {ctx} 占位符；
 *   - JSON 解析失败时整份回退默认，并在面板显示错误（不会让插件起不来）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { startupArgsFile as layoutStartupArgsFile, kvCacheDir } from './paths.mjs'

export const DEFAULT_STARTUP_ARGS = {
  flm: {
    label: 'FastFlowLM (AMD NPU)',
    args: ['serve', '{model}', '--host', '127.0.0.1', '--port', '{port}', '--ctx-len', '{ctx}', '--quiet'],
  },
  llamacpp: {
    label: 'llama.cpp',
    args: ['-m', '{model}', '--alias', '{model}', '--port', '{port}', '--host', '127.0.0.1', '-c', '{ctx}', '-ngl', 'all', '--no-webui'],
  },
}

const README = [
  '启动参数文件（JSON）。改完保存，在 dsh-npu 面板点「重新加载启动参数」；',
  '正在运行的引擎仍用旧参数，空闲回收或点「强制回收槽位」后新启动的引擎才会用新参数。',
  '可用占位符：{model} 模型名/路径、{serveModel} 实际 serve 的模型、{port} 监听端口、{ctx} 上下文长度。',
  '不写某个框架的 args 时用内置默认；JSON 写坏会整体回退默认并在面板报错。',
].join('\n')

export function startupArgsFile(dataRoot) {
  return layoutStartupArgsFile(dataRoot || '.')
}

function defaultFileBody() {
  return {
    _readme: README,
    flm: { label: DEFAULT_STARTUP_ARGS.flm.label, args: [...DEFAULT_STARTUP_ARGS.flm.args] },
    llamacpp: { label: DEFAULT_STARTUP_ARGS.llamacpp.label, args: [...DEFAULT_STARTUP_ARGS.llamacpp.args] },
  }
}

function atomicWriteFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, content)
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

/** 文件不存在就创建一份带说明的默认文件；返回文件路径 */
export function ensureStartupArgsFile(dataRoot) {
  const file = startupArgsFile(dataRoot)
  try {
    if (!fs.existsSync(file)) {
      atomicWriteFile(file, JSON.stringify(defaultFileBody(), null, 2))
    }
  } catch { /* 目录只读就只走内置默认 */ }
  return file
}

/**
 * 读取启动参数文件。
 * @returns {{file:string, exists:boolean, mtime:number, entries:object, errors:string[], defaults:object}}
 */
export function readStartupArgs(dataRoot) {
  const file = ensureStartupArgsFile(dataRoot)
  const out = { file, exists: false, mtime: 0, entries: { ...DEFAULT_STARTUP_ARGS }, errors: [], defaults: DEFAULT_STARTUP_ARGS }
  try {
    const st = fs.statSync(file)
    out.exists = st.isFile()
    out.mtime = st.mtimeMs
    const raw = fs.readFileSync(file, 'utf8')
    let j = null
    try { j = JSON.parse(raw) } catch (e) {
      out.errors.push('JSON 解析失败：' + ((e && e.message) || e))
      return out
    }
    for (const key of Object.keys(DEFAULT_STARTUP_ARGS)) {
      const entry = j && j[key]
      if (!entry) continue
      if (!Array.isArray(entry.args) || !entry.args.length || entry.args.some((a) => typeof a !== 'string')) {
        out.errors.push(`${key}.args 必须是字符串数组；已回退默认`)
        continue
      }
      out.entries[key] = { label: String(entry.label || DEFAULT_STARTUP_ARGS[key].label), args: entry.args.slice() }
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT') out.errors.push(String((e && e.message) || e))
  }
  return out
}

/** 占位符替换（不修改原数组） */
export function substituteArgs(args, vars = {}) {
  const model = String(vars.model == null ? '' : vars.model)
  const serveModel = String(vars.serveModel == null ? '' : vars.serveModel) || model
  const port = String(vars.port == null ? '' : vars.port)
  const ctx = String(vars.ctx == null ? '' : vars.ctx)
  const mmproj = String(vars.mmproj == null ? '' : vars.mmproj)
  /**
   * 第六轮 R6-LEAD-01：单次正则 + 函数替换。
   * 旧实现逐次 `.replace(pattern, string)` 会把替换值里的 `$&` / `$`` / `$'` / `$$`
   * 当成 String.replace 特殊替换序列展开，模型路径含这些序列时参数被悄悄改写；
   * 且多次替换会让 model 路径里字面出现的 `{port}` 等被后续占位符再次展开。
   */
  const values = { serveModel, model, port, ctx, mmproj }
  return (args || []).map((a) => String(a)
    .replace(/\{(serveModel|model|port|ctx|mmproj)\}/g, (_, key) => values[key]))
}

/**
 * 判断参数数组里是否已经带了多模态投影文件（`--mmproj <path>` / `--mmproj=<path>` 两种形态）。
 * `-mm` 是 llama.cpp 给 `--mmproj` 的短选项，实测同样有效。
 */
export function hasMmprojFlag(args) {
  return (args || []).some((a) => {
    const s = String(a == null ? '' : a)
    return s === '--mmproj' || s === '-mm' || s.startsWith('--mmproj=') || s.startsWith('-mm=')
  })
}

/**
 * 把槽位的 `mmproj` 补回参数数组（**1.9.44 修 C-1**）。
 *
 * 为什么必须有这一步：
 *   `startup-args.json` 一旦存在（插件启动时会自动创建），`llamacpp` 模板就
 *   **完全覆盖**槽位自带的 `args`。而 `--mmproj` 只由
 *   `lib/backend-service.mjs` 的 `buildSlotArgs()` 塞进槽位 args 里，模板里
 *   没有它 → 投影文件被静默丢弃，多模态模型退化成纯文本。
 *
 * 实测后果（Vulkan b12110 + LFM3-Omni-2B）：
 *   不带 --mmproj → /v1/models 的 input_modalities 只有 ["text"]
 *   带   --mmproj → ["text","image","audio","video"]
 *
 * 边界：`--mmproj` 属于「模型加载必需信息」，不是可被通用模板覆盖的调参项，
 * 所以这里在模板求值之后强制补齐；模板若显式写了 `--mmproj`（或 `{mmproj}`）
 * 则尊重模板，绝不重复添加。
 *
 * @param {string[]} args 已经过占位符替换的参数
 * @param {object} slot 槽位对象
 * @returns {string[]} 补过 mmproj 的新数组
 */
export function ensureMmprojArg(args, slot) {
  const list = Array.isArray(args) ? args.slice() : []
  const mmproj = String((slot && slot.mmproj) || '').trim()
  if (!mmproj) return list
  if (hasMmprojFlag(list)) return list
  // `--mmproj` 必须是两个 token（`--mmproj` + 路径），不能拼成 `--mmproj=path,path2`
  list.push('--mmproj', mmproj)
  return list
}

/** 根据槽位判断它属于哪个框架（优先显式 framework，其次 backend 前缀，最后看 -m 参数） */
export function frameworkOfSlot(slot) {
  if (!slot) return 'flm'
  if (slot.framework === 'llamacpp' || slot.framework === 'flm') return slot.framework
  const backend = String(slot.backend || '').trim().toLowerCase()
  if (/^llamacpp/.test(backend)) return 'llamacpp'
  /**
   * 1.9.78：Strata 没有「启动参数」这个概念 —— 它由 strata launch 自己拼命令
   * （见 lib/strata.mjs），插件不 spawn 进程。这里必须识别出来，
   * 否则会落到最后的 'flm' 默认值，面板「启动参数」区就会给 Strata 槽位
   * 显示一串 flm serve 参数，用户照着改也永远不会生效。
   */
  if (/^strata(?:-|$)/.test(backend)) return 'strata'
  if (backend === 'flm' || backend === 'npu') return 'flm'
  const args = slot.args || []
  if (args.some((a) => String(a) === '-m')) return 'llamacpp'
  return 'flm'
}

/** 槽位对象 vs 工厂参数（dataRoot 字符串 / {dataRoot}） */
function looksLikeSlot(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  return typeof v.model === 'string' || typeof v.id === 'string' || typeof v.backend === 'string' ||
    typeof v.framework === 'string' || Array.isArray(v.args) || typeof v.serveModel === 'string'
}

function templateForSlot(slot, readResult) {
  const key = frameworkOfSlot(slot)
  const entry = readResult && readResult.entries && readResult.entries[key]
  return entry && Array.isArray(entry.args) && entry.args.length ? entry.args : null
}

/** 旧签名（保持 0.13 语义）：槽位的最终启动参数（启动参数文件 > 槽位自带 args > 内置默认） */
function markPreSubstituted(out, slot) {
  // 第七轮：argsForSlot 已做单次占位符替换；supervisor spawn 前不应再对插入值做二次 replaceAll。
  if (out && (slot && (slot.serveModel || slot.model))) {
    try { Object.defineProperty(out, '__preSubstituted', { value: true, enumerable: false, configurable: true }) } catch { /* ignore */ }
  }
  return out
}

function argsForSlotNow(slot, readResult) {
  const key = frameworkOfSlot(slot)
  const entry = readResult && readResult.entries && readResult.entries[key]
  // 1.9.78：key 可能是 'strata'（没有内置模板）—— 缺模板时用槽位自带参数，再缺就用空数组，不能解引用 undefined
  const fallback = DEFAULT_STARTUP_ARGS[key] ? DEFAULT_STARTUP_ARGS[key].args : []
  const tpl = entry && Array.isArray(entry.args) && entry.args.length ? entry.args : (slot.args || fallback)
  const args = substituteArgs(tpl, {
    model: slot.serveModel || slot.model,
    serveModel: slot.serveModel || slot.model,
    port: slot.port,
    ctx: slot.contextWindow || 8192,
    mmproj: slot.mmproj,
  })
  // 1.9.44 修 C-1：模板覆盖槽位 args 后要补回 --mmproj
  // 1.9.82：再补 KV 策略默认值（这里拿不到 dataRoot，落盘目录由工厂路径注入）
  if (key !== 'llamacpp') return markPreSubstituted(args, slot)
  const out = applyKvDefaults(ensureMmprojArg(args, slot), '')
  markExplicitContext(out, tpl)
  return markPreSubstituted(out, slot)
}

/**
 * 审计 PA-11：把启动参数文件接到生产 spawn 路径。
 *
 * 两种调用形态（向后兼容旧测试/调用方）：
 *   - `argsForSlot(dataRoot[, opts])` → `(slot) => string[] | null`：工厂，供 supervisor 的
 *     `argsFor` 钩子使用；文件不存在 / 该框架没有模板时返回 `null`，让 supervisor 回退
 *     到槽位自带 args（这就是"文件缺失回 null"的语义）。
 *   - `argsForSlot(slot, readResult)` → `string[]`：旧签名，保留原行为。
 *
 * 工厂返回的数组仍保留 supervisor 尚未替换的 `{model}/{port}/{ctx}` 占位符
 * （槽位没有对应值时），由 supervisor 在 spawn 前统一替换，保持现有语义。
 * @param {string|{dataRoot?: string}|object} dataRootOrSlot
 * @param {object} [opts] 工厂选项：{ readResult?: readStartupArgs() 结果, forceDefaults?: boolean }
 */
export function argsForSlot(dataRootOrSlot, opts = {}) {
  if (looksLikeSlot(dataRootOrSlot)) return argsForSlotNow(dataRootOrSlot, opts)
  const root = typeof dataRootOrSlot === 'string'
    ? dataRootOrSlot
    : (dataRootOrSlot && typeof dataRootOrSlot === 'object' ? String(dataRootOrSlot.dataRoot || '') : '')
  const explicit = opts && typeof opts === 'object' ? opts.readResult : null
  return function argsFor(slot) {
    if (!slot || typeof slot !== 'object') return null
    let loaded = explicit
    if (!loaded) {
      const file = startupArgsFile(root)
      // 文件确实不存在时返回 null（不在这里偷偷创建；启动时 ensureStartupArgsFile 负责创建）
      try { if (!fs.existsSync(file)) return null } catch { return null }
      loaded = readStartupArgs(root)
    }
    if (!loaded || loaded.exists === false) return null
    const tpl = templateForSlot(slot, loaded)
    if (!tpl) return null
    const model = slot.serveModel || slot.model
    const args = substituteArgs(tpl, {
      model: model || '{model}',
      serveModel: model || '{serveModel}',
      port: slot.port == null ? '{port}' : slot.port,
      ctx: slot.contextWindow || 8192,
      mmproj: slot.mmproj,
    })
    /**
     * 1.9.44 修 C-1：模板覆盖了槽位 args，必须把 `--mmproj` 补回来。
     * 这里返回的就是生产 spawn 用的最终参数（index.js 的 argsFor 钩子），
     * 漏了它就等于多模态模型静默退化成纯文本。
     */
    if (frameworkOfSlot(slot) !== 'llamacpp') return markPreSubstituted(args, slot)
    // 1.9.82：KV 策略默认值（Q8 + FA + prompt cache + 落盘目录），用户显式设置优先
    const out = applyKvDefaults(ensureMmprojArg(args, slot), root)
    markExplicitContext(out, tpl)
    return markPreSubstituted(out, slot)
  }
}


/**
 * 1.9.82：KV 策略默认值（用户要求：固定 Q8 量化 + Flash Attention + 默认落盘复用）。
 *
 * 只在模板**没显式写**对应参数时补默认，所以用户仍可在
 * `startup-args.json` 里覆盖任何一项（逃生门）：
 *   -ctk q8_0 -ctv q8_0   KV 8bit 量化，显存约减半，质量几乎无损
 *   -fa on                Flash Attention（量化 KV 的常规搭配）
 *   --cache-ram 4096      内存 prompt cache：空闲 slot 的 KV 留在内存，同前缀自动复用
 *   --cache-idle-slots    空闲 slot 自动进 prompt cache（llama.cpp 默认开，这里显式写死）
 *   --slot-save-path ...  KV 落盘目录（<dataRoot>/.cache/kv）
 *
 * 注意：llama.cpp 的**落盘**没有自动 restore——`--slot-save-path` 只是让
 * `/slots/{id}?action=save|restore` 可用，恢复要显式调用。真正的"自动复用"
 * 是内存 prompt cache（--cache-ram）。插件把目录准备好、文件留在数据根，
 * 恢复由面板/客户端显式触发，避免把旧对话的 KV 接到新请求上。
 */
export function applyKvDefaults(args, dataRoot) {
  const list = Array.isArray(args) ? args.slice() : []
  if (!list.length) return list
  const has = (names) => list.some((a) => {
    const t = String(a)
    return names.some((n) => t === n || t.startsWith(n + '='))
  })
  if (!has(['-ctk', '--cache-type-k'])) list.push('-ctk', 'q8_0')
  if (!has(['-ctv', '--cache-type-v'])) list.push('-ctv', 'q8_0')
  if (!has(['-fa', '--flash-attn'])) list.push('-fa', 'on')
  if (!has(['-cram', '--cache-ram'])) list.push('--cache-ram', '4096')
  if (!has(['--cache-idle-slots', '--no-cache-idle-slots'])) list.push('--cache-idle-slots')
  const root = String(dataRoot || '').trim()
  if (root && !has(['--slot-save-path'])) {
  const dir = kvCacheDir(root)
    try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 只读目录就只给能力，不硬建 */ }
    list.push('--slot-save-path', dir)
  }
  return list
}


/**
 * 1.9.82：判断模板里的上下文是不是**用户显式写死的数字**。
 *
 *   `-c {ctx}`     → false（占位符 = 跟随面板/槽位设置）
 *   `-c 16384`     → true（用户显式指定，不能被槽位值覆盖）
 *   `--ctx-size=16384` → true
 *
 * 背景：1.9.77 修「模板硬编码 4096 盖掉面板 contextWindow」时，让槽位值
 * 无条件赢过模板；于是用户在启动参数文件里写 16K 也会被面板值覆盖。
 * 现在把「占位符」和「写死的数字」分开：前者跟随面板，后者尊重用户。
 */
export function hasExplicitContext(tpl) {
  const list = Array.isArray(tpl) ? tpl : []
  for (let i = 0; i < list.length; i += 1) {
    const t = String(list[i])
    if (t === '-c' || t === '--ctx-size') {
      const v = String(list[i + 1] == null ? '' : list[i + 1]).trim()
      return v !== '' && v !== '{ctx}'
    }
    if (t.startsWith('--ctx-size=')) {
      const v = t.slice('--ctx-size='.length).trim()
      return v !== '' && v !== '{ctx}'
    }
    if (t.startsWith('-c=')) {
      const v = t.slice('-c='.length).trim()
      return v !== '' && v !== '{ctx}'
    }
    if (/^-c\d+$/.test(t)) return true
  }
  return false
}


/** 在参数数组上挂一个非枚举标记：`-c` 是用户写死的数字，槽位值不该覆盖它 */
function markExplicitContext(args, tpl) {
  if (!hasExplicitContext(tpl)) return args
  try {
    Object.defineProperty(args, '__ctxLocked', { value: true, enumerable: false, configurable: true })
  } catch { /* 数组被冻结就放弃标记，退回旧行为 */ }
  return args
}

/** 恢复默认文件内容 */
export function resetStartupArgsFile(dataRoot) {
  const file = startupArgsFile(dataRoot)
  atomicWriteFile(file, JSON.stringify(defaultFileBody(), null, 2))
  return { file }
}

/** 生成给面板展示的摘要（不含文件内容） */
export function summarizeStartupArgs(loaded) {
  return {
    file: loaded.file,
    exists: loaded.exists,
    mtime: loaded.mtime,
    errors: loaded.errors,
    entries: Object.keys(loaded.entries).map((key) => ({
      key,
      label: loaded.entries[key].label,
      args: loaded.entries[key].args,
      isDefault: JSON.stringify(loaded.entries[key].args) === JSON.stringify(DEFAULT_STARTUP_ARGS[key].args),
    })),
    defaults: Object.keys(DEFAULT_STARTUP_ARGS).map((key) => ({ key, label: DEFAULT_STARTUP_ARGS[key].label, args: DEFAULT_STARTUP_ARGS[key].args })),
  }
}
