/**
 * 1.9.84：模型搜索 / 仓库文件列表（hf-mirror / ModelScope 魔搭双镜像 API）。
 *
 * 用户要求：下载不该再让用户自己去找模型，而是「搜索 → 选择 → 下载 → 刷新 → 启动」。
 *
 * 安全与网络口径沿用 mirrors.mjs：
 *   - 只走镜像（hf-mirror.com / modelscope.cn），**直连 huggingface.co 一律不用**（国内连不上）；
 *   - repo 必须是 `owner/name`，只允许字母数字 . _ -，拒绝 `..` / 双斜杠 / 绝对路径；
 *   - 搜索结果只暴露公开字段，文件列表按格式过滤（GGUF / Strata / ONNX / FLM）。
 *
 * 下载本身不在这里：复用 backend-service 的 downloadModel({ repo, file })，
 * 它已经处理镜像 URL、大小上限、.part 残留与 sha256。
 */
import { MIRRORS, assertSafeRemoteUrl, assertSafeRemoteUrlResolved, isDirectHuggingFace } from './mirrors.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { parseQuant, looksLikeMmprojName, formatOfModelFile, looksLikeMtpName } from './mods.mjs'
import { PLUGIN_VERSION } from './plugin-version.mjs'

const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/

/** repo 形态校验（供 search / files / download 共用） */
export function isSafeRepo(repo) {
  const s = String(repo || '').trim()
  if (!s || s.includes('..') || s.includes('//') || s.length > 200) return false
  return REPO_RE.test(s)
}

function mirrorOf(opts = {}) {
  const m = String(opts.mirror || '').trim().toLowerCase()
  return m === 'modelscope' ? 'modelscope' : 'hf-mirror'
}

function endpointOf(opts = {}) {
  const fallback = mirrorOf(opts) === 'modelscope' ? MIRRORS.modelscope : MIRRORS.hfMirror
  const raw = String(opts.endpoint || fallback).trim()
  if (isDirectHuggingFace(raw)) throw new Error('不允许直连 huggingface.co，请使用镜像地址')
  const u = assertSafeRemoteUrl(raw, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
  return u.origin
}

function normalizeSearchText(q, filter, mirror = 'hf-mirror') {
  let searchText = String(q || '').trim()
  if (filter === 'strata' && !/strata/i.test(searchText)) {
    searchText = (searchText ? searchText + ' ' : '') + 'strata'
  } else if (mirror === 'modelscope') {
    if (filter === 'gguf' && !/gguf/i.test(searchText)) {
      searchText = (searchText ? searchText + ' ' : '') + 'gguf'
    } else if (filter === 'onnx' && !/onnx/i.test(searchText)) {
      searchText = (searchText ? searchText + ' ' : '') + 'onnx'
    } else if (filter === 'diffusion' && !/gguf|safetensors|ckpt/i.test(searchText)) {
      searchText = (searchText ? searchText + ' ' : '') + 'gguf'
    } else if (filter === 'audio' && !/onnx|gguf/i.test(searchText)) {
      searchText = (searchText ? searchText + ' ' : '') + 'onnx'
    }
  }
  return searchText
}

function safeRevision(raw, fallback) {
  const s = String(raw || '').trim()
  if (s && /^[A-Za-z0-9._-]+$/.test(s)) return s
  return fallback
}

/** 搜索接口地址（按镜像源切换：hf-mirror 用 /api/models，modelscope 用 /api/v1/dolphin/models） */
export function searchUrl(q, opts = {}) {
  const origin = endpointOf(opts)
  if (mirrorOf(opts) === 'modelscope') {
    return new URL('/api/v1/dolphin/models', origin).href
  }
  const u = new URL('/api/models', origin)
  const filter = String(opts.filter || '').trim().toLowerCase()
  const searchText = normalizeSearchText(q, filter)
  u.searchParams.set('search', searchText)
  u.searchParams.set('limit', String(Math.max(1, Math.min(50, Number(opts.limit) || 20))))
  u.searchParams.set('sort', 'downloads')
  u.searchParams.set('direction', '-1')
  if (filter === 'gguf') u.searchParams.set('filter', 'gguf')
  else if (filter === 'onnx') u.searchParams.set('filter', 'onnx')
  else if (filter === 'diffusion') u.searchParams.set('filter', 'diffusers')
  else if (filter === 'audio') u.searchParams.set('filter', 'text-to-speech')
  return u.href
}

/** 仓库文件树（递归，只认文件） */
export function treeUrl(repo, opts = {}) {
  const s = String(repo || '').trim()
  if (!isSafeRepo(s)) throw new Error('repo 要写成 owner/name（只允许字母数字 . _ -）')
  const [owner, name] = s.split('/')
  const origin = endpointOf(opts)
  if (mirrorOf(opts) === 'modelscope') {
    const u = new URL(`/api/v1/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/repo/files`, origin)
    u.searchParams.set('Revision', safeRevision(opts.revision, 'master'))
    u.searchParams.set('Recursive', 'true')
    return u.href
  }
  const rev = safeRevision(opts.revision, 'main')
  const u = new URL(`/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tree/${encodeURIComponent(rev)}`, origin)
  u.searchParams.set('recursive', 'true')
  return u.href
}

/** 搜索响应 → 稳定结构（丢掉判空后不可用的条目） */
export function parseSearch(json) {
  const arr = Array.isArray(json) ? json : []
  return arr
    .filter((x) => x && typeof x.id === 'string' && x.id.includes('/'))
    .map((x) => ({
      id: x.id,
      downloads: Number(x.downloads) || 0,
      likes: Number(x.likes) || 0,
      pipelineTag: String(x.pipeline_tag || ''),
      tags: Array.isArray(x.tags) ? x.tags.filter((t) => typeof t === 'string').slice(0, 12) : [],
      updatedAt: String(x.lastModified || x.createdAt || ''),
    }))
}

/** 魔搭搜索响应 → 与 parseSearch 一致的稳定结构 */
export function parseModelScopeSearch(json) {
  if (json && json.Success === false) {
    throw new Error('ModelScope 接口返回错误：' + String(json.Message || json.Code || '未知错误'))
  }
  const list = (json && json.Data && json.Data.Model && Array.isArray(json.Data.Model.Models))
    ? json.Data.Model.Models
    : (json && json.Data && Array.isArray(json.Data.Models) ? json.Data.Models : [])
  return list
    .map((x) => {
      if (!x) return null
      const owner = String(x.Path || x.Owner || '').trim()
      const name = String(x.Name || '').trim()
      const rawId = (owner && name) ? `${owner}/${name}` : String(x.Id || x.id || '').trim()
      if (!rawId || !rawId.includes('/')) return null
      const tags = []
      if (Array.isArray(x.Tags)) {
        for (const t of x.Tags) {
          const s = typeof t === 'string' ? t : (t && (t.Name || t.Tag || t.value))
          if (typeof s === 'string' && s.trim()) tags.push(s.trim())
        }
      }
      const task = Array.isArray(x.Tasks) && x.Tasks[0] ? String(x.Tasks[0].Name || x.Tasks[0] || '') : ''
      const ts = Number(x.LastUpdatedTime || x.GmtModified || x.CreatedTime || 0)
      let updatedAt = ''
      if (Number.isFinite(ts) && ts > 0) {
        const d = new Date(ts < 1e12 ? ts * 1000 : ts)
        if (!Number.isNaN(d.getTime())) updatedAt = d.toISOString()
      } else if (x.LastUpdatedTime || x.GmtModified) {
        updatedAt = String(x.LastUpdatedTime || x.GmtModified || '')
      }
      return {
        id: rawId,
        downloads: Number(x.Downloads || x.downloads || 0) || 0,
        likes: Number(x.Stars || x.Likes || x.likes || 0) || 0,
        pipelineTag: task,
        tags: tags.slice(0, 12),
        updatedAt,
      }
    })
    .filter(Boolean)
}

function extractModelScopeEntries(json) {
  if (json && json.Success === false) {
    throw new Error('ModelScope 接口返回错误：' + String(json.Message || json.Code || '未知错误'))
  }
  const rawFiles = (json && json.Data && Array.isArray(json.Data.Files))
    ? json.Data.Files
    : (json && json.Data && Array.isArray(json.Data.files)
      ? json.Data.files
      : (Array.isArray(json && json.Data) ? json.Data : []))
  return rawFiles.map((f) => {
    if (!f) return null
    const t = String(f.Type ?? f.type ?? '').toLowerCase()
    const isDir = t === 'tree' || t === 'directory' || t === 'dir'
    return {
      type: isDir ? 'directory' : 'file',
      path: String(f.Path ?? f.path ?? f.Name ?? f.name ?? '').replace(/^\/+/, ''),
      size: Number(f.Size ?? f.size ?? 0) || 0,
    }
  }).filter(Boolean)
}

function summarizeUnsupportedWeights(entries) {
  const arr = Array.isArray(entries) ? entries : []
  let count = 0
  const fmts = new Set()
  for (const x of arr) {
    if (!x || x.type !== 'file') continue
    const p = String(x.path || '')
    const m = /\.(safetensors|bin|pt|pth|ckpt)$/i.exec(p)
    if (m) {
      count += 1
      fmts.add(m[1].toLowerCase())
    }
  }
  if (!count) return null
  return { count, formats: [...fmts] }
}

/** 魔搭文件树响应 → 归一化成 HF 树结构后复用 parseTree */
export function parseModelScopeTree(json, opts = {}) {
  return parseTree(extractModelScopeEntries(json), opts)
}

/**
 * 文件树 → 按格式过滤（默认只留 GGUF；可显式要求 onnx）。
 * 每个条目带 `format`，面板据此提示「会落到哪个目录」。
 */
/** 分片 GGUF 命名：`xxx-00001-of-\d{5}.gguf`（llama.cpp 靠它自动合并） */
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i

/** Strata 配套分词器文件（位于 tokenizer/ 子目录或仓库根目录） */
const STRATA_TOKENIZER_NAME_RE = /^(tokenizer\.json|tokenizer_config\.json|chat_template\.jinja|generation_config\.json|vocab\.json|merges\.txt|special_tokens_map\.json|added_tokens\.json|tokenizer\.model|tiktoken\.model)$/i

/** Strata 附加 .safetensors 模块（Loop 适配器 / DFlash2 / MTP 草稿） */
const STRATA_SIDECAR_SAFETENSORS_RE = /(^|[-_.])(loop|dflash\d*|mtp|draft)([-_.]|$)/i

/** ONNX 外部权重数据文件（model.onnx.data / model.onnx_data / model.onnx_data_0） */
const ONNX_EXTERNAL_DATA_RE = /\.onnx(?:\.data|_data(?:_\d+)?)$/i

/** ONNX 运行时必需配置文件（OGA / ASR / TTS） */
const ONNX_COMPANION_NAME_RE = /^(genai_config\.json|config\.json|manifest\.json|tokens\.txt|tokenizer\.json|tokenizer_config\.json|special_tokens_map\.json|chat_template\.jinja|generation_config\.json|vocab\.json|merges\.txt|added_tokens\.json|tokenizer\.model|voices[^/]*\.(?:bin|json))$/i

export function isStrataTokenizerPath(p) {
  const norm = String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!norm) return false
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  if (/^tokenizer(?:[-_a-z0-9]*)?\//i.test(norm)) {
    return /\.(json|jinja|txt|model)$/i.test(base)
  }
  return STRATA_TOKENIZER_NAME_RE.test(base)
}

export function isOnnxCompanionPath(p) {
  const norm = String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!norm) return false
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  return ONNX_COMPANION_NAME_RE.test(base)
}

export function shardOf(file) {
  const m = SHARD_RE.exec(String(file || ''))
  if (!m) return null
  return { base: m[1], index: Number(m[2]), total: Number(m[3]) }
}

/**
 * 文件树 → 按格式过滤，并把**分片合并成一条**。
 */
export function parseTree(json, opts = {}) {
  const want = Array.isArray(opts.formats) && opts.formats.length
    ? new Set(opts.formats.map((f) => String(f).toUpperCase()))
    : new Set(['GGUF', 'STRATA', 'ONNX', 'FLM'])
  const arr = Array.isArray(json) ? json : []
  /** @type {Map<string, {paths:string[], size:number, format:string, shard:{base:string,index:number,total:number}|null}>} */
  const groups = new Map()
  for (const x of arr) {
    if (!x || x.type !== 'file') continue
    const p = String(x.path || '')
    if (!p) continue
    const fmt = formatOfModelFile(p)
    if (!fmt || !want.has(fmt.toUpperCase())) continue
    const size = Number((x.lfs && x.lfs.size) || x.size) || 0
    const shard = shardOf(p)
    // shard.base 已包含子目录前缀（根目录时为空前缀），直接用作分组 key 即可同时合并根目录与子目录分片
    const key = shard ? shard.base : p
    if (!groups.has(key)) {
      groups.set(key, { paths: [], size: 0, format: fmt, shard })
    }
    const g = groups.get(key)
    g.paths.push(p)
    g.size += size
  }
  const files = []
  for (const g of groups.values()) {
    const first = g.shard
      ? g.paths.slice().sort((a, b) => {
        const ia = shardOf(a), ib = shardOf(b)
        return (ia ? ia.index : 0) - (ib ? ib.index : 0)
      })[0]
      : g.paths[0]
    const baseName = first.replace(/^.*[\\/]/, '')
    const total = g.shard ? g.shard.total : 1
    files.push({
      /** 下载入口（分片取第一片；llama.cpp 会自动找同目录其余分片） */
      path: first,
      /** 全部文件（分片全下，缺一片就加载不了） */
      paths: g.paths.slice().sort(),
      /** 面板显示名：文件名；分片组标注片数 */
      label: total > 1 ? baseName.replace(/-\d{5}-of-\d{5}\.gguf$/i, '') + `（${total} 个分片）` : baseName,
      shards: total,
      size: g.size,
      format: g.format,
      mmproj: g.format === 'GGUF' && !g.shard && looksLikeMmprojName(first),
      // 1.9.90：MTP 草稿模型单独标记（不能当主模型用）
      mtp: g.format === 'GGUF' && !g.shard && looksLikeMtpName(first),
      ple: false,
      role: 'main',
      roleLabel: '',
      quant: g.format === 'GGUF' ? parseQuant(first) : '',
    })
  }
  const isStrataRepo = files.some((f) => f.format === 'Strata')
  const isOnnxRepo = !isStrataRepo && files.some((f) => f.format === 'ONNX')
  for (const f of files) {
    const baseName = f.path.replace(/^.*[\\/]/, '')
    const stem = baseName.replace(/\.(strata|gguf|onnx|ort|flm)$/i, '')
    if (f.format === 'Strata') {
      if (/(^|[-_.])(mtp|draft|dflash\d*|loop)([-_.]|$)/i.test(stem)) {
        f.mtp = true
        f.role = 'mtp'
        f.roleLabel = /loop/i.test(stem) ? 'Loop 适配器' : (/dflash/i.test(stem) ? 'DFlash 草稿' : (/ptq/i.test(stem) ? 'MTP 草稿（PTQ）' : 'MTP 草稿'))
      } else if (/(^|[-_.])(vision|mmproj|vl-proj)([-_.]|$)/i.test(stem)) {
        f.mmproj = true
        f.role = 'vision'
        f.roleLabel = '视觉投影'
      } else if (/(^|[-_.])(engram|ple|ngm|ngram)([-_.]|$)/i.test(stem)) {
        f.ple = true
        f.role = 'ple'
        f.roleLabel = /engram/i.test(stem) ? 'Engram 嵌入表（Strata 配套）' : 'PLE 嵌入表（Strata 配套）'
      } else {
        f.role = 'main'
        f.roleLabel = 'Strata 主模型'
      }
    } else if (isStrataRepo && f.format === 'GGUF' && /(^|[-_.])(ple|ngm|ngram|engram|embd|embed)([-_.]|$)/i.test(stem)) {
      f.ple = true
      f.role = 'ple'
      f.roleLabel = 'PLE 嵌入表（Strata 配套）'
    } else if (f.mmproj) {
      f.role = 'vision'
      f.roleLabel = '视觉 mmproj'
    } else if (f.mtp) {
      f.role = 'mtp'
      f.roleLabel = '草稿 MTP'
    } else {
      f.role = 'main'
      f.roleLabel = f.format === 'GGUF' ? '' : f.format
    }
  }
  if (isStrataRepo) {
    // Strata 启动强依赖 tokenizer/ 配套文件（tokenizer.json / tokenizer_config.json / chat_template.jinja 等），
    // 以及部分家族的 .safetensors 附加模块（Qwen4 Loop / Inkling DFlash2 / MTP）。
    const tokEntries = []
    const seenTok = new Set()
    const seenSidecar = new Set(files.map((f) => f.path))
    for (const x of arr) {
      if (!x || x.type !== 'file') continue
      const p = String(x.path || '')
      if (!p) continue
      if (!seenTok.has(p) && isStrataTokenizerPath(p)) {
        seenTok.add(p)
        tokEntries.push({ path: p, size: Number((x.lfs && x.lfs.size) || x.size) || 0 })
        continue
      }
      if (!seenSidecar.has(p) && /\.safetensors$/i.test(p)) {
        const base = p.replace(/^.*[\\/]/, '')
        const stem = base.replace(/\.safetensors$/i, '')
        if (STRATA_SIDECAR_SAFETENSORS_RE.test(stem)) {
          seenSidecar.add(p)
          files.push({
            path: p,
            paths: [p],
            label: base,
            shards: 1,
            size: Number((x.lfs && x.lfs.size) || x.size) || 0,
            format: 'Strata',
            mmproj: false,
            mtp: true,
            ple: false,
            role: 'mtp',
            roleLabel: /loop/i.test(stem) ? 'Loop 适配器' : (/dflash/i.test(stem) ? 'DFlash 草稿' : 'MTP 草稿'),
            quant: '',
          })
        }
      }
    }
    const tokPaths = tokEntries.map((t) => t.path).sort()
    const tokSize = tokEntries.reduce((sum, t) => sum + t.size, 0)
    if (tokPaths.length) {
      const tokNames = tokPaths.map((p) => p.replace(/^.*[\\/]/, ''))
      const tokPreview = tokNames.includes('tokenizer.json')
        ? 'tokenizer.json 等'
        : (tokNames[0] + (tokNames.length > 1 ? ' 等' : ''))
      files.push({
        path: tokPaths[0],
        paths: tokPaths,
        label: tokPaths.length > 1 ? `tokenizer/（${tokPaths.length} 个文件：${tokPreview}）` : tokNames[0],
        shards: tokPaths.length,
        size: tokSize,
        format: 'Strata',
        mmproj: false,
        mtp: false,
        ple: false,
        tokenizer: true,
        role: 'tokenizer',
        roleLabel: 'Tokenizer 必需',
        quant: '',
      })
    }
    const pleFiles = files.filter((f) => f.role === 'ple').sort((a, b) => a.size - b.size)
    const mtpFiles = files.filter((f) => f.role === 'mtp').sort((a, b) => a.size - b.size)
    const visionFiles = files.filter((f) => f.role === 'vision').sort((a, b) => a.size - b.size)
    const pleOptions = pleFiles.map((p) => ({
      path: p.path,
      label: p.path.replace(/^.*[\\/]/, ''),
      size: Number(p.size) || 0,
      quant: /q8/i.test(p.path) ? 'Q8' : (/q4/i.test(p.path) ? 'Q4' : (p.quant || '')),
    }))
    // 默认优先选非 PTQ / 非 Loop 的标准 MTP / DFlash 草稿模型
    const defaultMtp = mtpFiles.find((m) => !/ptq|loop/i.test(m.path)) || mtpFiles[0] || null
    const mtpOptions = mtpFiles.map((m) => ({
      path: m.path,
      label: m.path.replace(/^.*[\\/]/, ''),
      size: Number(m.size) || 0,
      roleLabel: m.roleLabel || 'MTP 草稿',
    }))
    const defaultVision = visionFiles[0] || null
    const visionOptions = visionFiles.map((v) => ({
      path: v.path,
      label: v.path.replace(/^.*[\\/]/, ''),
      size: Number(v.size) || 0,
      roleLabel: v.roleLabel || '视觉投影',
    }))
    if (pleFiles.length || mtpFiles.length || visionFiles.length || tokPaths.length) {
      const q4Ple = pleFiles.find((p) => /q4/i.test(p.path)) || pleFiles[0] || null
      const q8Ple = pleFiles.find((p) => /q8/i.test(p.path)) || pleFiles[pleFiles.length - 1] || null
      for (const f of files) {
        if (f.format === 'Strata' && f.role === 'main') {
          const wantSmall = /compact/i.test(f.path)
          const rec = wantSmall ? q4Ple : q8Ple
          if (rec) {
            f.recommendedPle = rec.path
            f.recommendedPleLabel = rec.path.replace(/^.*[\\/]/, '')
          }
          if (pleOptions.length) f.pleOptions = pleOptions
          if (tokPaths.length) {
            f.tokenizerPaths = tokPaths
            f.tokenizerSize = tokSize
          }
          if (defaultMtp) {
            f.recommendedMtp = defaultMtp.path
            f.recommendedMtpLabel = defaultMtp.path.replace(/^.*[\\/]/, '')
          }
          if (mtpOptions.length) f.mtpOptions = mtpOptions
          if (defaultVision) {
            f.recommendedVision = defaultVision.path
            f.recommendedVisionLabel = defaultVision.path.replace(/^.*[\\/]/, '')
          }
          if (visionOptions.length) f.visionOptions = visionOptions
          f.bundleSize = (Number(f.size) || 0)
            + (rec ? Number(rec.size) || 0 : 0)
            + tokSize
            + (defaultMtp ? Number(defaultMtp.size) || 0 : 0)
        }
      }
    }
  } else if (isOnnxRepo) {
    // ONNX 仓库：自动把同目录的外部权重数据（*.onnx.data / *.onnx_data）合并到对应 .onnx 条目，
    // 并保留运行时必需的配置文件（genai_config.json / tokenizer.json / tokens.txt / voices*.bin 等）。
    const onnxByPath = new Map()
    for (const f of files) {
      if (f.format === 'ONNX') onnxByPath.set(f.path.toLowerCase(), f)
    }
    const compEntries = []
    const seenComp = new Set()
    for (const x of arr) {
      if (!x || x.type !== 'file') continue
      const p = String(x.path || '')
      if (!p) continue
      const size = Number((x.lfs && x.lfs.size) || x.size) || 0
      if (ONNX_EXTERNAL_DATA_RE.test(p)) {
        const ownerPath = p.replace(/\.onnx(?:\.data|_data(?:_\d+)?)$/i, '.onnx').toLowerCase()
        const owner = onnxByPath.get(ownerPath)
        if (owner) {
          if (!owner.paths.includes(p)) {
            owner.paths.push(p)
            owner.paths.sort()
            owner.shards = owner.paths.length
            owner.size += size
          }
          continue
        }
      }
      if (!seenComp.has(p) && isOnnxCompanionPath(p)) {
        seenComp.add(p)
        compEntries.push({ path: p, size })
      }
    }
    const compPaths = compEntries.map((c) => c.path).sort()
    const compSize = compEntries.reduce((sum, c) => sum + c.size, 0)
    if (compPaths.length) {
      const compNames = compPaths.map((p) => p.replace(/^.*[\\/]/, ''))
      const preview = compNames.includes('genai_config.json')
        ? 'genai_config.json 等'
        : (compNames.includes('tokens.txt') ? 'tokens.txt 等' : (compNames[0] + (compNames.length > 1 ? ' 等' : '')))
      files.push({
        path: compPaths[0],
        paths: compPaths,
        label: compPaths.length > 1 ? `配套配置与词表（${compPaths.length} 个文件：${preview}）` : compNames[0],
        shards: compPaths.length,
        size: compSize,
        format: 'ONNX',
        mmproj: false,
        mtp: false,
        ple: false,
        tokenizer: true,
        role: 'tokenizer',
        roleLabel: 'ONNX 配套必需',
        quant: '',
      })
      for (const f of files) {
        if (f.format === 'ONNX' && f.role === 'main') {
          f.tokenizerPaths = compPaths
          f.tokenizerSize = compSize
        }
      }
    }
  } else {
    // GGUF 仓库：也提供可选 vision (mmproj) / mtp 选项，方便一键整套下载
    const visionFiles = files.filter((f) => f.role === 'vision').sort((a, b) => a.size - b.size)
    const mtpFiles = files.filter((f) => f.role === 'mtp').sort((a, b) => a.size - b.size)
    if (visionFiles.length || mtpFiles.length) {
      const visionOptions = visionFiles.map((v) => ({
        path: v.path,
        label: v.path.replace(/^.*[\\/]/, ''),
        size: Number(v.size) || 0,
        roleLabel: v.roleLabel || '视觉 mmproj',
      }))
      const mtpOptions = mtpFiles.map((m) => ({
        path: m.path,
        label: m.path.replace(/^.*[\\/]/, ''),
        size: Number(m.size) || 0,
        roleLabel: m.roleLabel || '草稿 MTP',
      }))
      for (const f of files) {
        if (f.format === 'GGUF' && f.role === 'main') {
          if (visionOptions.length) f.visionOptions = visionOptions
          if (mtpOptions.length) f.mtpOptions = mtpOptions
        }
      }
    }
  }
  // 主模型在前 → 配套 PLE 嵌入表 → 配套分词器 → 视觉模块 → MTP 草稿；同组按体积升序
  const roleRank = (f) => ({ main: 0, ple: 1, tokenizer: 2, vision: 3, mtp: 4 })[f.role] ?? 0
  files.sort((a, b) => (roleRank(a) !== roleRank(b) ? roleRank(a) - roleRank(b) : a.size - b.size))
  return files
}

function isRetryableHubError(err, status) {
  if (status != null) return status === 408 || status === 429 || (status >= 500 && status <= 599)
  const msg = String((err && err.message) || err || '')
  if (/不允许直连|重定向到了 huggingface\.co|内网|链路本地|元数据|拒绝访问|只允许|无效|至少 2 个字符|必须使用 https|重定向缺少 Location|重定向次数过多|下载重定向|返回的不是 JSON|ModelScope 接口返回错误/.test(msg)) return false
  if (/镜像接口返回 HTTP 4\d\d/.test(msg) && !/HTTP (408|429)\b/.test(msg)) return false
  return true
}

async function fetchJson(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  const timeoutMs = Number(opts.timeoutMs) || 15000
  const allowLoopbackForTest = opts.allowLoopbackForTest === true
  const maxRetries = opts.retries != null ? Math.max(0, Math.min(4, Math.floor(Number(opts.retries) || 0))) : 2
  const retryBaseMs = opts.retryBaseMs != null ? Math.max(0, Number(opts.retryBaseMs) || 0) : 500
  const maxRedirects = 5
  const method = String(opts.method || 'GET').toUpperCase()
  const baseHeaders = {
    'user-agent': `dsh-npu/${PLUGIN_VERSION || '0.1.0'}`,
  }
  let lastErr = null
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      let currentUrl = url
      let reqMethod = method
      let reqBody = opts.body
      let res = null
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        if (isDirectHuggingFace(currentUrl)) {
          throw new Error(hop > 0
            ? '镜像接口重定向到了 huggingface.co（禁止直连），请在设置中切换为 ModelScope（阿里魔搭）镜像源后重试'
            : '不允许直连 huggingface.co')
        }
        await assertSafeRemoteUrlResolved(currentUrl, { allowLoopbackForTest, lookup: opts.lookup })
        const reqHeaders = {
          ...baseHeaders,
          ...(reqBody != null && reqMethod !== 'GET' && reqMethod !== 'HEAD' ? { 'content-type': 'application/json' } : {}),
        }
        res = await fetchSafeUrl(currentUrl, {
          method: reqMethod,
          headers: reqHeaders,
          ...(reqBody != null && reqMethod !== 'GET' && reqMethod !== 'HEAD' ? { body: reqBody } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        }, {
          followRedirects: false,
          fetch: opts.fetchImpl,
          lookup: opts.lookup,
          allowLoopbackForTest,
        })
        if (res && res.status >= 300 && res.status < 400) {
          const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : ''
          try { await res.body?.cancel?.() } catch { /* ignore */ }
          if (!loc) throw new Error('镜像接口重定向缺少 Location')
          if (hop >= maxRedirects) throw new Error('镜像接口重定向次数过多')
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && reqMethod !== 'GET' && reqMethod !== 'HEAD')) {
            reqMethod = 'GET'
            reqBody = undefined
          }
          currentUrl = new URL(loc, currentUrl).href
          continue
        }
        break
      }
      if (!res || !res.ok) {
        const status = res && res.status
        try { await res?.body?.cancel?.() } catch { /* ignore */ }
        const err = new Error('镜像接口返回 HTTP ' + status)
        err.httpStatus = status
        throw err
      }
      try {
        return await res.json()
      } catch {
        throw new Error('镜像接口返回的不是 JSON（可能被代理/拦截页替换）')
      }
    } catch (e) {
      lastErr = e
      const status = e && e.httpStatus != null ? e.httpStatus : null
      if (attempt >= maxRetries || !isRetryableHubError(e, status)) throw e
      if (retryBaseMs > 0) {
        await new Promise((r) => setTimeout(r, retryBaseMs * Math.pow(2, attempt)))
      }
    }
  }
  throw lastErr
}

function runnableScore(item) {
  const id = String((item && item.id) || '')
  const tags = Array.isArray(item && item.tags) ? item.tags.join(' ') : ''
  if (/\b(gguf|strata|onnx|flm)\b/i.test(id) || /(?:^|[-_.])(gguf|strata|onnx|flm)(?:$|[-_.])/i.test(id)) return 2
  if (/\b(gguf|strata|onnx|flm)\b/i.test(tags)) return 1
  return 0
}

/** 搜索模型（返回 items 与所用镜像，方便面板显示来源） */
export async function searchModels(q, opts = {}) {
  const query = String(q || '').trim()
  if (query.length < 2) throw new Error('搜索关键字至少 2 个字符')
  const mirror = mirrorOf(opts)
  const filter = String(opts.filter || '').trim().toLowerCase()
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20))
  const buildMsReq = (name) => ({
    ...opts,
    method: 'PUT',
    body: JSON.stringify({
      PageSize: limit,
      PageNumber: 1,
      Name: name,
      SortBy: 'Default',
    }),
  })
  // 魔搭在 filter='all' 时默认排行几乎全是原始 safetensors 权重仓库：
  // 并行补查 `query gguf` 并把可直接运行的量化/推理仓库优先排序。
  if (mirror === 'modelscope' && filter === 'all' && !query.includes('/') && !/\b(gguf|strata|onnx|flm)\b/i.test(query)) {
    const endpoint = endpointOf(opts)
    const targetUrl = searchUrl(query, opts)
    const [ggufRes, rawRes] = await Promise.allSettled([
      fetchJson(targetUrl, buildMsReq(query + ' gguf')),
      fetchJson(targetUrl, buildMsReq(query)),
    ])
    if (ggufRes.status === 'rejected' && rawRes.status === 'rejected') {
      throw ggufRes.reason || rawRes.reason
    }
    const merged = []
    const seen = new Set()
    const pushAll = (list) => {
      for (const it of list) {
        if (!it || !it.id || seen.has(it.id)) continue
        seen.add(it.id)
        merged.push(it)
      }
    }
    if (ggufRes.status === 'fulfilled') pushAll(parseModelScopeSearch(ggufRes.value))
    if (rawRes.status === 'fulfilled') pushAll(parseModelScopeSearch(rawRes.value))
    merged.sort((a, b) => runnableScore(b) - runnableScore(a))
    return { endpoint, mirror, query, items: merged.slice(0, limit) }
  }
  const reqOpts = mirror === 'modelscope'
    ? buildMsReq(normalizeSearchText(query, filter, mirror))
    : opts
  const json = await fetchJson(searchUrl(query, opts), reqOpts)
  const items = mirror === 'modelscope' ? parseModelScopeSearch(json) : parseSearch(json)
  return { endpoint: endpointOf(opts), mirror, query, items }
}

function isRevisionNotFoundError(err) {
  if (err && err.httpStatus === 404) return true
  const msg = String((err && err.message) || err || '')
  return /HTTP 404\b/i.test(msg) || (/ModelScope 接口返回错误/.test(msg) && /404|revision|not found/i.test(msg))
}

/** 列一个仓库里的模型文件 */
export async function listRepoFiles(repo, opts = {}) {
  const r = String(repo || '').trim()
  const mirror = mirrorOf(opts)
  const explicitRev = String(opts.revision || '').trim()
  let usedRevision = safeRevision(explicitRev, mirror === 'modelscope' ? 'master' : 'main')
  let json
  try {
    json = await fetchJson(treeUrl(r, { ...opts, revision: usedRevision }), opts)
  } catch (e) {
    if (mirror === 'modelscope' && !explicitRev && isRevisionNotFoundError(e)) {
      usedRevision = 'main'
      json = await fetchJson(treeUrl(r, { ...opts, revision: usedRevision }), opts)
    } else {
      throw e
    }
  }
  const entries = mirror === 'modelscope' ? extractModelScopeEntries(json) : (Array.isArray(json) ? json : [])
  const files = parseTree(entries, opts)
  const skippedWeights = files.length === 0 ? summarizeUnsupportedWeights(entries) : null
  return {
    repo: r,
    mirror,
    revision: usedRevision,
    formats: (Array.isArray(opts.formats) && opts.formats.length ? opts.formats : ['GGUF', 'STRATA', 'ONNX', 'FLM']).map((f) => String(f).toUpperCase()),
    files,
    ...(skippedWeights ? { skippedWeights } : {}),
  }
}
