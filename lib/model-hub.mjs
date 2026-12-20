/**
 * 1.9.84：模型搜索 / 仓库文件列表（HuggingFace 镜像 API）。
 *
 * 用户要求：下载不该再让用户自己去找模型，而是「搜索 → 选择 → 下载 → 刷新 → 启动」。
 *
 * 安全与网络口径沿用 mirrors.mjs：
 *   - 只走镜像（hf-mirror.com），**直连 huggingface.co 一律不用**（国内连不上）；
 *   - repo 必须是 `owner/name`，只允许字母数字 . _ -，拒绝 `..` / 双斜杠 / 绝对路径；
 *   - 搜索结果只暴露公开字段，文件列表只给 GGUF（主模型 + mmproj）。
 *
 * 下载本身不在这里：复用 backend-service 的 downloadModel({ repo, file })，
 * 它已经处理镜像 URL、大小上限、.part 残留与 sha256。
 */
import { MIRRORS } from './mirrors.mjs'
import { parseQuant, looksLikeMmprojName, formatOfModelFile, looksLikeMtpName } from './mods.mjs'

const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/

/** repo 形态校验（供 search / files / download 共用） */
export function isSafeRepo(repo) {
  const s = String(repo || '').trim()
  if (!s || s.includes('..') || s.includes('//') || s.length > 200) return false
  return REPO_RE.test(s)
}

function endpointOf(opts = {}) {
  const raw = String(opts.endpoint || MIRRORS.hfMirror).trim()
  try {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol)) throw new Error('bad protocol')
    return u.origin
  } catch { throw new Error('镜像地址不合法：' + raw) }
}

/** 搜索接口地址（HF 兼容 API：/api/models?search=...） */
export function searchUrl(q, opts = {}) {
  const u = new URL('/api/models', endpointOf(opts))
  u.searchParams.set('search', String(q || '').trim())
  u.searchParams.set('limit', String(Math.max(1, Math.min(50, Number(opts.limit) || 20))))
  u.searchParams.set('sort', 'downloads')
  u.searchParams.set('direction', '-1')
  u.searchParams.set('filter', 'gguf')
  return u.href
}

/** 仓库文件树（递归，只认文件） */
export function treeUrl(repo, opts = {}) {
  const s = String(repo || '').trim()
  if (!isSafeRepo(s)) throw new Error('repo 要写成 owner/name（只允许字母数字 . _ -）')
  const [owner, name] = s.split('/')
  const u = new URL(`/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/tree/main`, endpointOf(opts))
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

/**
 * 文件树 → 按格式过滤（默认只留 GGUF；可显式要求 onnx）。
 * 每个条目带 `format`，面板据此提示「会落到哪个目录」。
 */
/** 分片 GGUF 命名：`xxx-00001-of-00002.gguf`（llama.cpp 靠它自动合并） */
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i

export function shardOf(file) {
  const m = SHARD_RE.exec(String(file || ''))
  if (!m) return null
  return { base: m[1], index: Number(m[2]), total: Number(m[3]) }
}

/**
 * 文件树 → 按格式过滤，并把**分片合并成一条**。
 *
 * 用户截图反馈：一个 35B 模型被拆成
 * `UD-IQ1_S/xxx-00001-of-00002.gguf` + `-00002-of-00002.gguf`，
 * 面板却列成两条独立文件、标题还是仓库路径——用户点一个只下一个分片，
 * llama.cpp 加载时找不到另一半。现在按基础名合并：
 *   - 一条记录 = 一个模型（`paths` 是全部文件，`shards` 是片数，`size` 是总和）；
 *   - `label` 给面板显示（文件名，不再显示仓库路径前缀）。
 */
export function parseTree(json, opts = {}) {
  const want = Array.isArray(opts.formats) && opts.formats.length
    ? new Set(opts.formats.map((f) => String(f).toUpperCase()))
    : new Set(['GGUF'])
  const arr = Array.isArray(json) ? json : []
  /** @type {Map<string, {paths:string[], size:number, format:string, shard:{base:string,index:number,total:number}|null}>} */
  const groups = new Map()
  for (const x of arr) {
    if (!x || x.type !== 'file') continue
    const p = String(x.path || '')
    if (!p) continue
    const fmt = formatOfModelFile(p)
    if (!fmt || !want.has(fmt)) continue
    const size = Number((x.lfs && x.lfs.size) || x.size) || 0
    const shard = shardOf(p)
    // 同一基础名可能出现在不同子目录（如 UD-IQ1_S/ 与 UD-Q4_K_M/），目录也要进 key
    const dir = p.replace(/[\\/][^\\/]*$/, '')
    const key = shard ? dir + '|' + shard.base : p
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
      quant: g.format === 'GGUF' ? parseQuant(first) : '',
    })
  }
  // 主模型在前 → 草稿模型 → mmproj；同组按体积升序（小量化通常也小）
  const rank = (f) => (f.mmproj ? 2 : f.mtp ? 1 : 0)
  files.sort((a, b) => (rank(a) !== rank(b) ? rank(a) - rank(b) : a.size - b.size))
  return files
}

async function fetchJson(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  const timeoutMs = Number(opts.timeoutMs) || 15000
  const res = await fetchImpl(url, {
    headers: { 'user-agent': 'dsh-npu/model-hub' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res || !res.ok) throw new Error('镜像接口返回 HTTP ' + (res && res.status))
  try {
    return await res.json()
  } catch {
    throw new Error('镜像接口返回的不是 JSON（可能被代理/拦截页替换）')
  }
}

/** 搜索模型（返回 items 与所用镜像，方便面板显示来源） */
export async function searchModels(q, opts = {}) {
  const query = String(q || '').trim()
  if (query.length < 2) throw new Error('搜索关键字至少 2 个字符')
  const json = await fetchJson(searchUrl(query, opts), opts)
  return { endpoint: endpointOf(opts), query, items: parseSearch(json) }
}

/** 列一个仓库里的 GGUF 文件 */
export async function listRepoFiles(repo, opts = {}) {
  const r = String(repo || '').trim()
  const json = await fetchJson(treeUrl(r, opts), opts)
  return { repo: r, formats: (opts.formats || ['gguf']).map((f) => String(f).toUpperCase()), files: parseTree(json, opts) }
}
