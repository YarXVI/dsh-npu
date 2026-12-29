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
import path from 'node:path'

/** 扩散/生图/生视频 GGUF 架构识别表（用于避免把 SD/Flux/Wan GGUF 误判为 LLM） */
export const DIFFUSION_ARCH_RE = /^(flux|sd1|sd2|sd3|sdxl|wan|hunyuan_video|ltxv|cogvideo|auraflow|chroma)/i

/** 扩散模型文件名识别（image-service / video-service 共用单一事实源） */
export const IMAGE_DIFFUSION_MODEL_RE = /(?:flux|sd[-_]?xl|sd[-_]?3|sd[-_]?1\.5|sd[-_]?2|stable[-_]?diffusion|z[-_]?image|qwen[-_]?image|chroma|hidream|diffusion|kolors|pixart|hunyuan[-_]?dit)/i
export const VIDEO_DIFFUSION_MODEL_RE = /(?:wan[-_]?2|ltx[-_]?(?:video|2)|cogvideo|hunyuan[-_]?video|mochi|svd|stable[-_]?video|skyreels|framepack|vace)/i

/** llama.cpp 默认常驻 CPU 的大查找表（含 Qwen4/Gemma4 的 per_layer_token_embd / ngm / ngram / ple） */
export const CPU_ONLY_TENSOR_RE = /(?:^|\.)(?:per_layer_token_embd|token_embd_ngram|ngram_embd|ngm|ple)(?:\.|_|$)/i

/** GGUF 常量 */
const GGUF_MAGIC = 'GGUF'
const MAX_KV_COUNT = 65536
const MAX_ARRAY_STRINGS = 1_000_000
const MAX_TENSOR_COUNT = 65536
const MAX_HEADER_SCAN_BYTES = 64 * 1024 * 1024
const MAX_ALIGNMENT = 1048576
const MAX_TENSOR_DIMS = 16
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
const isUncPath = (p) => /^(\\\\|\/\/)/.test(String(p || '').trim())

export function readGgufArchitecture(file) {
  const p = String(file || '')
  if (!p || isUncPath(p)) return ''
  const limits = readGgufLimits(p)
  return (limits && limits.architecture) || ''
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
  if (!p || isUncPath(p)) return empty
  let fd
  try {
    const st = fs.statSync(p)
    if (!st.isFile() || st.size < 24) return empty
    fd = fs.openSync(p, 'r')
    // 轻量游标缓冲：常规头部一次读完；遇到大数组（如数 MB 的 tokenizer.ggml.tokens）直接按字节跳过文件偏移，绝不截断也不占内存
    const CHUNK = 64 * 1024
    let buf = Buffer.alloc(Math.min(CHUNK, st.size))
    let bufStart = 0
    let bufLen = fs.readSync(fd, buf, 0, buf.length, 0)
    let pos = 0

    const ensure = (need) => {
      if (pos + need > st.size) return false
      if (pos >= bufStart && pos + need <= bufStart + bufLen) return true
      const readLen = Math.min(Math.max(CHUNK, need), st.size - pos)
      if (buf.length < readLen) buf = Buffer.alloc(readLen)
      bufStart = pos
      bufLen = fs.readSync(fd, buf, 0, readLen, bufStart)
      return bufLen >= need
    }
    const readU32 = () => {
      if (!ensure(4)) return null
      const v = buf.readUInt32LE(pos - bufStart)
      pos += 4
      return v
    }
    const readU64Pos = () => {
      if (!ensure(8)) return null
      const v = buf.readBigUInt64LE(pos - bufStart)
      pos += 8
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null
      return Number(v)
    }
    const readStr = (maxKeep = 256) => {
      const len = readU64Pos()
      if (len == null || pos + len > st.size) return null
      if (len > maxKeep) {
        pos += len
        return ''
      }
      if (!ensure(len)) return null
      const s = buf.toString('utf8', pos - bufStart, pos - bufStart + len)
      pos += len
      return s
    }

    if (!ensure(24) || buf.toString('ascii', 0, 4) !== GGUF_MAGIC) return empty
    pos = 4
    pos += 4 // version
    pos += 8 // tensorCount
    const kvCount = readU64Pos()
    if (kvCount == null || kvCount > MAX_KV_COUNT) return empty

    const vals = new Map()
    for (let i = 0; i < kvCount; i += 1) {
      if (pos > MAX_HEADER_SCAN_BYTES) break
      const key = readStr(256)
      if (key === null) break
      const type = readU32()
      if (type == null) break

      const scalarSize = SCALAR_SIZE[type]
      if (scalarSize != null) {
        if (!ensure(scalarSize)) break
        if (key && (/\.(context_length|block_count|embedding_length|expert_count)$/.test(key) || key === 'general.architecture')) {
          const off = pos - bufStart
          let v = null
          if (type === T_UINT32) v = buf.readUInt32LE(off)
          else if (type === T_INT32) v = buf.readInt32LE(off)
          else if (type === T_UINT64) {
            const bv = buf.readBigUInt64LE(off)
            if (bv <= BigInt(Number.MAX_SAFE_INTEGER)) v = Number(bv)
          } else if (type === T_FLOAT32) v = buf.readFloatLE(off)
          vals.set(key, v)
        }
        pos += scalarSize
        continue
      }
      if (type === T_STRING) {
        if (key === 'general.architecture') {
          const s = readStr(128)
          if (s === null) break
          vals.set(key, s)
        } else {
          const len = readU64Pos()
          if (len == null || pos + len > st.size) break
          pos += len
        }
        continue
      }
      if (type === T_ARRAY) {
        const itemType = readU32()
        const count = readU64Pos()
        if (itemType == null || count == null) break
        const itemSize = SCALAR_SIZE[itemType]
        if (itemSize != null) {
          const skip = itemSize * count
          if (!Number.isSafeInteger(skip) || pos + skip > st.size) break
          pos += skip
          continue
        }
        if (itemType === T_STRING) {
          if (count > MAX_ARRAY_STRINGS) break
          let ok = true
          for (let k = 0; k < count; k += 1) {
            const len = readU64Pos()
            if (len == null || pos + len > st.size) { ok = false; break }
            pos += len
          }
          if (!ok) break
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

/** 按文件指纹缓存 GGUF 张量分类大小，避免重复解析大模型头 */
const _tensorBreakdownCache = new Map()

/**
 * 读取 GGUF 张量表，按 GPU 显存归属汇总 MB（仅供 MoE 自动分层低频调用，绝不进状态轮询）：
 * - expertMB: `blk.*.*_exps.*` / `ffn_*_exps` MoE 专家权重
 * - cpuOnlyMB: `per_layer_token_embd.*` 等 llama.cpp 默认常驻 CPU 的大查找表
 * - denseMB: 其余常规权重（注意力/共享专家/norm/head 等）
 *
 * @param {string} file .gguf 路径
 * @returns {{expertMB:number, denseMB:number, cpuOnlyMB:number, tensorCount:number}|null}
 */
function readSingleGgufTensorBreakdown(file) {
  const p = String(file || '')
  if (!p || isUncPath(p)) return null
  let fd
  try {
    const st = fs.statSync(p)
    const cacheKey = `${p}|${st.size}|${st.mtimeMs}`
    if (_tensorBreakdownCache.has(cacheKey)) return _tensorBreakdownCache.get(cacheKey)

    fd = fs.openSync(p, 'r')
    // 渐进读取：多数 GGUF 头/张量表 < 2MB（分片 2..N 更小），避免每次同步分配/读取 32MB
    const windows = [2 * 1024 * 1024, 8 * 1024 * 1024, 32 * 1024 * 1024]
    let out = null
    for (const win of windows) {
      const maxRead = Math.min(st.size, win)
      const buf = Buffer.allocUnsafe(maxRead)
      const read = fs.readSync(fd, buf, 0, maxRead, 0)
      const view = buf.subarray(0, read)
      if (view.length < 24 || view.toString('ascii', 0, 4) !== GGUF_MAGIC) return null

      let off = 4
      off += 4 // version
      const tensorCount = readU64(view, off)
      off += 8
      const kvCount = readU64(view, off)
      off += 8
      if (tensorCount == null || kvCount == null || tensorCount === 0 || tensorCount > MAX_TENSOR_COUNT || kvCount > MAX_KV_COUNT) return null

      let alignment = 32
      let truncated = false
      const skipValue = (type) => {
        const sz = SCALAR_SIZE[type]
        if (sz != null) { if (off + sz > view.length) { truncated = true; return false } off += sz; return true }
        if (type === T_STRING) { const s = readString(view, off); if (!s) { truncated = true; return false } off = s.next; return true }
        if (type === T_ARRAY) {
          if (off + 12 > view.length) { truncated = true; return false }
          const itemType = view.readUInt32LE(off); off += 4
          const count = readU64(view, off); if (count == null) { truncated = true; return false } off += 8
          const itemSz = SCALAR_SIZE[itemType]
          if (itemSz != null) {
            const skip = itemSz * count
            if (!Number.isSafeInteger(skip) || off + skip > view.length) { truncated = true; return false }
            off += skip
            return true
          }
          if (itemType === T_STRING) {
            if (count > MAX_ARRAY_STRINGS) return false
            for (let k = 0; k < count; k += 1) { const s = readString(view, off); if (!s) { truncated = true; return false } off = s.next }
            return true
          }
          return false
        }
        return false
      }

      for (let i = 0; i < kvCount; i += 1) {
        const key = readString(view, off)
        if (!key) { truncated = true; break }
        off = key.next
        if (off + 4 > view.length) { truncated = true; break }
        const type = view.readUInt32LE(off); off += 4
        if (key.value === 'general.alignment' && type === T_UINT32 && off + 4 <= view.length) {
          const a = view.readUInt32LE(off)
          if (a > 0 && a <= MAX_ALIGNMENT && (a & (a - 1)) === 0) alignment = a
          off += 4
          continue
        }
        if (!skipValue(type)) {
          if (!truncated) return null
          break
        }
      }
      if (truncated) {
        if (maxRead < st.size && win < 32 * 1024 * 1024) continue
        return null
      }

      const tensors = []
      for (let i = 0; i < tensorCount; i += 1) {
        const name = readString(view, off)
        if (!name) { truncated = true; break }
        off = name.next
        if (off + 4 > view.length) { truncated = true; break }
        const nDims = view.readUInt32LE(off); off += 4
        if (nDims > MAX_TENSOR_DIMS) return null
        const skipDims = nDims * 8 + 4
        if (off + skipDims > view.length) { truncated = true; break }
        off += skipDims
        const tOff = readU64(view, off)
        if (tOff == null) { truncated = true; break }
        off += 8
        tensors.push({ name: name.value, offset: tOff })
      }
      if (truncated) {
        if (maxRead < st.size && win < 32 * 1024 * 1024) continue
        return null
      }

      const dataStart = Math.ceil(off / alignment) * alignment
      if (dataStart > st.size) return null
      if (tensors.some((t) => t.offset > st.size - dataStart)) return null
      tensors.sort((a, b) => a.offset - b.offset)

      let expertBytes = 0
      let cpuOnlyBytes = 0
      let denseBytes = 0
      for (let i = 0; i < tensors.length; i += 1) {
        const cur = tensors[i]
        const endOff = i + 1 < tensors.length ? tensors[i + 1].offset : Math.max(cur.offset, st.size - dataStart)
        const bytes = Math.max(0, endOff - cur.offset)
        const nm = cur.name
        if (/_exps\./.test(nm) || /ffn_.*_exps/.test(nm)) expertBytes += bytes
        else if (CPU_ONLY_TENSOR_RE.test(nm)) cpuOnlyBytes += bytes
        else denseBytes += bytes
      }

      out = {
        expertBytes,
        denseBytes,
        cpuOnlyBytes,
        expertMB: Math.round(expertBytes / 1048576),
        denseMB: Math.round(denseBytes / 1048576),
        cpuOnlyMB: Math.round(cpuOnlyBytes / 1048576),
        hasSpecialTables: cpuOnlyBytes > 0,
        tensorCount,
      }
      break
    }
    if (!out) return null
    if (_tensorBreakdownCache.size >= 128) {
      const oldest = _tensorBreakdownCache.keys().next().value
      if (oldest !== undefined) _tensorBreakdownCache.delete(oldest)
    }
    _tensorBreakdownCache.set(cacheKey, out)
    return out
  } catch {
    return null
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

export function readGgufTensorBreakdown(file) {
  const p = String(file || '')
  if (!p || isUncPath(p)) return null
  const base = path.basename(p)
  const shardMatch = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(base)
  if (!shardMatch) return readSingleGgufTensorBreakdown(p)

  const prefix = shardMatch[1].toLowerCase()
  const dir = path.dirname(p)
  let shardFiles = []
  try {
    shardFiles = fs.readdirSync(dir)
      .filter((n) => {
        const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(n)
        return m && m[1].toLowerCase() === prefix
      })
      .sort()
      .map((n) => path.join(dir, n))
  } catch {
    return readSingleGgufTensorBreakdown(p)
  }
  if (!shardFiles.length) return readSingleGgufTensorBreakdown(p)

  let expertBytes = 0
  let denseBytes = 0
  let cpuOnlyBytes = 0
  let tensorCount = 0
  let anyOk = false
  for (const sf of shardFiles) {
    const part = readSingleGgufTensorBreakdown(sf)
    if (!part) continue
    anyOk = true
    expertBytes += part.expertBytes || 0
    denseBytes += part.denseBytes || 0
    cpuOnlyBytes += part.cpuOnlyBytes || 0
    tensorCount += part.tensorCount || 0
  }
  if (!anyOk) return null
  return {
    expertBytes,
    denseBytes,
    cpuOnlyBytes,
    expertMB: Math.round(expertBytes / 1048576),
    denseMB: Math.round(denseBytes / 1048576),
    cpuOnlyMB: Math.round(cpuOnlyBytes / 1048576),
    hasSpecialTables: cpuOnlyBytes > 0,
    tensorCount,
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
