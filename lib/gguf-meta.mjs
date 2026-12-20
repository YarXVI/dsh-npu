/**
 * GGUF 元数据读取 + 加载失败解释（1.9.41）
 *
 * ## 为什么需要这个模块
 *
 * 对端 vision 槽位永远 500，插件只回一句 `model name=vision failed to load`。
 * 用户拿不到任何有用信息。手动跑 llama-server 才看到真因：
 *
 *     E mtmd_get_memory_usage: error: Failed to load CLIP model from ...mmproj...gguf
 *     E llama_model_load: error loading model: unknown model architecture: 'lfm3'
 *
 * 也就是**运行时不认识 `lfm3` 架构**（LFM3 是 2026-10-27 才进 llama.cpp 的：
 * #31252 → b11938，omni 的 #31257 → b11960；对端跑 b11871）。
 *
 * 这不能靠插件修（要升级运行时），但插件可以**在加载前就读出架构**，
 * 直接告诉用户「需要 b11960」，而不是让他去翻 stderr。
 *
 * ## 只做提示，不做拦截
 *
 * 版本表是外部知识，可能不准（比如有人自己 backport 了）。所以绝不因为
 * 「表里说需要更新版本」就拒绝启动——误拦一个能跑的模型，
 * 比给一个不准确的报错糟糕得多。
 */
import fs from 'node:fs'

/** GGUF 常量 */
const GGUF_MAGIC = 'GGUF'
/**
 * GGUF 元数据值类型。
 * 规范见 https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
 */
const T_UINT8 = 0, T_INT8 = 1, T_UINT16 = 2, T_INT16 = 3
const T_UINT32 = 4, T_INT32 = 5, T_FLOAT32 = 6, T_BOOL = 7
const T_STRING = 8, T_ARRAY = 9, T_UINT64 = 10, T_INT64 = 11, T_FLOAT64 = 12

/**
 * 架构 → 需要的最低 llama.cpp build 号。
 *
 * 来源（外部权威）：
 *   - LFM3 架构：PR ggml-org/llama.cpp#31252，commit 19cce69，**b11938**
 *   - LFM3-Omni（含 mmproj / 音频）：PR #31257，**v0.8.0 / b11960**
 *
 * 这里取较严的 b11960：LFM3-Omni 带 F16 mmproj，低于该版本连 CLIP
 * 都加载不了（实测 `Failed to load CLIP model`）。
 *
 * 只列**已知有硬性版本门槛**的架构。其它一律不设限，避免误报。
 */
export const MIN_BUILD_FOR_ARCH = Object.freeze({
  lfm3: 11960,
})

/** 从字符串里读一个 u64 长度 的可变长度数据 */
function readU64(buf, off) {
  if (off + 8 > buf.length) return null
  const v = buf.readBigUInt64LE(off)
  // 超过安全整数说明数据坏了（GGUF 里不会有这么大的字符串）
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(v)
}

function readString(buf, off) {
  const len = readU64(buf, off)
  if (len == null) return null
  const start = off + 8
  const end = start + len
  if (end > buf.length) return null
  return { value: buf.toString('utf8', start, end), next: end }
}

/** 各标量类型的字节数（字符串/数组单独处理） */
const SCALAR_SIZE = {
  [T_UINT8]: 1, [T_INT8]: 1,
  [T_UINT16]: 2, [T_INT16]: 2,
  [T_UINT32]: 4, [T_INT32]: 4, [T_FLOAT32]: 4,
  [T_BOOL]: 1,
  [T_UINT64]: 8, [T_INT64]: 8, [T_FLOAT64]: 8,
}

/**
 * 读 GGUF 头里的 `general.architecture`。
 *
 * 只解析到找到这个 key 就停，不加载张量表——大模型文件的张量表可能很大，
 * 而我们只关心第一个元数据项附近的几个字节。
 *
 * @param {string} file .gguf 路径
 * @returns {string} 架构名（如 `qwen2` / `llama` / `lfm3`），读不到返回空串
 */
export function readGgufArchitecture(file) {
  const p = String(file || '')
  if (!p) return ''
  let fd
  try {
    fd = fs.openSync(p, 'r')
    const head = Buffer.alloc(64 * 1024)
    const read = fs.readSync(fd, head, 0, head.length, 0)
    const buf = head.subarray(0, read)

    if (buf.length < 4 || buf.toString('ascii', 0, 4) !== GGUF_MAGIC) return ''
    let off = 4
    // version u32
    if (off + 4 > buf.length) return ''
    off += 4
    // tensorCount u64 + kvCount u64
    off += 8
    const kvCount = readU64(buf, off)
    if (kvCount == null) return ''
    off += 8

    for (let i = 0; i < kvCount; i += 1) {
      const key = readString(buf, off)
      if (!key) return ''
      off = key.next
      if (off + 4 > buf.length) return ''
      const type = buf.readUInt32LE(off)
      off += 4

      if (key.value === 'general.architecture') {
        // 期望是字符串类型；万一不是就放弃（不猜）
        if (type !== T_STRING) return ''
        const val = readString(buf, off)
        return val ? val.value : ''
      }

      // 跳过这个值
      const size = SCALAR_SIZE[type]
      if (size != null) { off += size; continue }
      if (type === T_STRING) {
        const s = readString(buf, off)
        if (!s) return ''
        off = s.next
        continue
      }
      if (type === T_ARRAY) {
        if (off + 4 > buf.length) return ''
        const itemType = buf.readUInt32LE(off)
        off += 4
        const count = readU64(buf, off)
        if (count == null) return ''
        off += 8
        const itemSize = SCALAR_SIZE[itemType]
        if (itemSize != null) { off += itemSize * count; continue }
        if (itemType === T_STRING) {
          for (let k = 0; k < count; k += 1) {
            const s = readString(buf, off)
            if (!s) return ''
            off = s.next
          }
          continue
        }
        // 嵌套数组极少见；遇到就放弃解析（返回空比猜错好）
        return ''
      }
      // 未知类型：放弃
      return ''
    }
    return ''
  } catch {
    return ''
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

/**
 * 读 GGUF 头里的**规模参数**：上下文上限、层数、嵌入维度。
 *
 * ## 为什么需要这个（1.9.54）
 *
 * 用户原话：「GPU 卸载 CPU 线程以及最大上下文可以参考 LM Studio 那样做滑块，
 * 不然用些用户也不知道究竟能设置多大多小，给你直接填个 999999 那你不炸了吗」。
 *
 * 要给出**滑块的真实上界**，就必须知道模型自己声明了多少：
 *   - 上下文滑块的上界 = 模型训练时的 `context_length`（超过它没有意义，
 *     RoPE 外推也不是靠界面能解决的问题）；
 *   - GPU 卸载层数的上界 = `block_count`（比层数还多就是废话）。
 *
 * ## 为什么读 64KB 就够
 *
 * 元数据区在文件最前面，实测 4 个本机模型（含 262144 上下文的）全部
 * 在 64KB 内读完所需键。读 64KB 耗时 **0.04ms**，可以随模型清单一起算。
 * 千万不要为了「保险」读几 MB——那是只读盘 IO，会拖慢每 3 秒一次的 state 轮询。
 *
 * ## 读不到就返回 null 字段
 *
 * 键顺序不保证（`general.architecture` 不一定最先出现），所以做**两遍**：
 * 第一遍先定位 arch，第二遍才用 arch 拼出 `<arch>.context_length` 之类。
 * 两遍都在同一个 buffer 上做，不额外读盘。
 *
 * @param {string} file .gguf 路径
 * @returns {{contextLength:number|null, blockCount:number|null, embeddingLength:number|null, architecture:string}}
 */
export function readGgufLimits(file) {
  const empty = { contextLength: null, blockCount: null, embeddingLength: null, expertCount: null, architecture: '' }
  const p = String(file || '')
  if (!p) return empty
  let fd
  try {
    fd = fs.openSync(p, 'r')
    // 64KB 覆盖实测所有情况；读不到就诚实返回 null，不为了凑数读更大
    const head = Buffer.alloc(64 * 1024)
    const read = fs.readSync(fd, head, 0, head.length, 0)
    const buf = head.subarray(0, read)
    if (buf.length < 24 || buf.toString('ascii', 0, 4) !== GGUF_MAGIC) return empty

    let off = 4
    off += 4 // version
    off += 8 // tensorCount
    const kvCount = readU64(buf, off)
    if (kvCount == null) return empty
    off += 8

    /** 收集所有 <string, scalar> 键值；只保留我们关心的那几个前缀 */
    const vals = new Map()
    const starts = [] // 每个 kv 的起始偏移，供第二遍复用
    for (let i = 0; i < kvCount; i += 1) {
      starts.push(off)
      const key = readString(buf, off)
      if (!key) break
      off = key.next
      if (off + 4 > buf.length) break
      const type = buf.readUInt32LE(off)
      off += 4

      const scalarSize = SCALAR_SIZE[type]
      if (scalarSize != null) {
        if (off + scalarSize > buf.length) break
        // 只对可能用到的键取值（其余只跳过，省解析）
        if (/\.(context_length|block_count|embedding_length|expert_count)$/.test(key.value) || key.value === 'general.architecture') {
          let v = null
          if (type === T_UINT32) v = buf.readUInt32LE(off)
          else if (type === T_INT32) v = buf.readInt32LE(off)
          else if (type === T_UINT64) v = readU64(buf, off)
          else if (type === T_FLOAT32) v = buf.readFloatLE(off)
          vals.set(key.value, v)
        }
        off += scalarSize
        continue
      }
      if (type === T_STRING) {
        const s = readString(buf, off)
        if (!s) break
        if (key.value === 'general.architecture') vals.set(key.value, s.value)
        off = s.next
        continue
      }
      if (type === T_ARRAY) {
        if (off + 12 > buf.length) break
        const itemType = buf.readUInt32LE(off)
        off += 4
        const count = readU64(buf, off)
        if (count == null) break
        off += 8
        const itemSize = SCALAR_SIZE[itemType]
        if (itemSize != null) { off += itemSize * count; continue }
        if (itemType === T_STRING) {
          for (let k = 0; k < count; k += 1) {
            const s = readString(buf, off)
            if (!s) { off = buf.length; break }
            off = s.next
          }
          continue
        }
        break
      }
      break
    }

    const arch = String(vals.get('general.architecture') || '')
    if (!arch) return empty
    const num = (k) => {
      const v = vals.get(arch + '.' + k)
      const n = Number(v)
      return Number.isFinite(n) && n > 0 ? n : null
    }
    return {
      contextLength: num('context_length'),
      blockCount: num('block_count'),
      embeddingLength: num('embedding_length'),
      /** 1.9.82：MoE 判定与自动分层要用（>1 才是 MoE） */
      expertCount: num('expert_count'),
      architecture: arch,
    }
  } catch {
    return empty
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

/**
 * 从 `0.7.0-dev (build 11871, commit ...)` 或纯数字里解析 build 号 */
export function parseBuildNumber(text) {
  const s = String(text || '')
  const m = /build\s+(\d+)/i.exec(s)
  if (m) return Number(m[1])
  const digits = /^\s*(\d{4,6})\s*$/.exec(s)
  return digits ? Number(digits[1]) : 0
}

/**
 * 给「模型加载失败」补一句能行动的解释。
 *
 * 用户现在的处境：面板上只看到 `model name=vision failed to load`，
 * 得自己去翻 stderr 才知道是「运行时不支持这个架构」。
 *
 * @param {{modelPath?:string, architecture?:string, currentBuild?:number}} info
 * @returns {string} 人类可读的解释；无法判断时给通用说明
 */
export function explainLoadFailure(info = {}) {
  const arch = String(info.architecture || '').trim().toLowerCase()
  const build = Number(info.currentBuild) || 0
  const need = arch ? MIN_BUILD_FOR_ARCH[arch] : undefined

  if (arch && need && build > 0 && build < need) {
    return `模型要求 llama.cpp 构建号 ≥ b${need}（当前 b${build}）。`
      + `架构 ${arch} 是较新加入的，旧运行时会报 unknown model architecture。`
      + `请升级推理运行时后重试。`
  }
  if (arch && need && build === 0) {
    return `模型架构为 ${arch}，需要 llama.cpp ≥ b${need}。若加载失败，请先确认运行时版本。`
  }
  if (arch && need && build >= need) {
    /**
     * 1.9.43：架构读到了、版本也**够**，原来会掉进最后那条兜底文案，
     * 说「读不到模型架构信息」——明明读到了。
     *
     * 对端就撞上过：b12069 明明 ≥ b11960，报错却让人去怀疑「文件不完整」。
     * 版本不是原因时必须**明确排除版本**，否则用户会去升一个已经够新的运行时。
     */
    return `模型架构为 ${arch}，当前 llama.cpp b${build} 已满足该架构要求的 ≥ b${need}，`
      + `所以不是运行时版本问题；加载失败更可能是模型文件不完整、mmproj 不匹配或显存不足。`
  }
  if (arch && !need) {
    // 架构已知但不需要特定版本 —— 不要误导用户去升级
    return `模型架构为 ${arch}，当前运行时版本不构成限制；加载失败可能是模型文件不完整或显存不足。`
  }
  /**
   * 读不到架构：只给通用说明。
   *
   * 绝不能在这里断言「你的运行时太旧」——那会让用户白升一次级，
   * 而且真正的原因（文件损坏 / 显存不足 / mmproj 不匹配）被掩盖了。
   */
  return '模型加载失败：读不到模型架构信息，可能是文件不完整或运行时内部错误。请查看插件日志里的运行时输出。'
}
