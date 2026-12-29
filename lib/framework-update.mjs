/**
 * 框架更新：启动时检查镜像仓库（GitHub Release，可选镜像前缀）里 FLM / llama.cpp 是否有新版本，
 * 面板上给出「更新框架」按钮；更新包下载到插件自己的数据根，不覆盖用户手动安装的那份。
 *
 * 设计约束：
 *   - 只认官方 Release（FLM: ROCm/FastFlowLM，llama.cpp: ggml-org/llama.cpp）；
 *   - 下载必须校验 sha256（GitHub API 现在会返回 asset.digest）；
 *   - 解压用系统自带 tar（Windows 10+ 的 bsdtar 支持 zip）；
 *   - 安装到 <dataRoot>/frameworks/flm-<ver> 或 <dataRoot>/runtimes/llamacpp-<variant>-<build>；
 *   - 网络失败/没资产都只报「无法检查」，绝不影响插件主流程。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, spawn as childSpawn } from 'node:child_process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { LLAMACPP_BUILD, assertInsideDir, assertSafeArchiveFile, assertSafeArchiveEntries, assertDownloadBytes, readRuntimeVersion, writeRuntimeVersion, resolveTarBin } from './runtimes.mjs'
import { assertSafeRemoteUrl } from './mirrors.mjs'
import { PLUGIN_VERSION } from './plugin-version.mjs'
import { runtimeDir, runtimesDir, frameworkInstallDir, frameworkUpdatesStateFile } from './paths.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { withInstallLock } from './install-lock.mjs'
// 1.9.8：后端「在本机可不可用」统一由 policy.mjs 的后端注册表决定，
// 与 planBackends、面板设备绑定共用同一套规则，避免各处自己判断而走偏。
import { backendSupportedByHardware } from './policy.mjs'

const UA = 'dsh-npu/' + PLUGIN_VERSION + ' (+https://github.com/YarXVI/dsh-npu)'
const API = 'https://api.github.com'
const FLM_REPO = 'ROCm/FastFlowLM'
const LLAMA_REPO = 'ggml-org/llama.cpp'
const FLM_PAGE = 'https://github.com/ROCm/FastFlowLM/releases'
const LLAMA_PAGE = 'https://github.com/ggml-org/llama.cpp/releases'
/**
 * 把 GitHub 网页地址转成国内可访问的地址 —— **实测结论：不要这么做**。
 *
 * 1.9.6 曾尝试把 `page`（Releases 网页）也套下载镜像，实测发现
 * `gh-proxy.com` 对**网页**只返回一个广告跳转页（`<title>GitHub加速下载代理</title>`），
 * 根本不是 GitHub 页面内容。这类代理只适合代理**文件**，不适合代理 HTML 页面。
 *
 * 所以策略是：
 *   - **文件下载**（asset.url）→ 走国内镜像（这是用户真正要的「不要走 github」）；
 *   - **网页跳转**（page）→ 保持 GitHub 原址。用户在浏览器里打开时若有梯子/插件
 *     能正常看；套一层假页面反而更糟（点进去是广告）。
 * 这里保留函数只为集中记录这个判断，调用方直接返回原址。
 */
function pageUrl(page) {
  return page
}

/**
 * 1.9.0：安装路径要「一次成功就装最新版」，所以 API 查询不能因为一次 TLS 瞬断
 * 就把用户降级到内置旧版本。
 *
 * 本机实测（2026-11-03）：GitHub API 在**新进程的第一次**请求上偶发
 * `ECONNRESET` / `UND_ERR_CONNECT_TIMEOUT`（TLS 握手前后被掐），
 * 而同一进程内后续请求几乎 100% 成功。所以这里退避重试 3 次（0.7s / 1.6s），
 * 只重试网络层失败；HTTP 4xx/5xx 立即上抛（限流重试没意义）。
 * 离线时最多多等约 2.3s 就回退到内置版本，代价可接受。
 */
async function getJsonRetry(url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 15000
  const gaps = Array.isArray(opts.delays) ? opts.delays : [700, 1600]
  let lastError = null
  for (let i = 0; i <= gaps.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, gaps[i - 1]))
    try {
      return await getJson(url, timeoutMs)
    } catch (e) {
      lastError = e
      const msg = String((e && e.message) || '')
      const retriable = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket|TLS/i.test(msg)
      if (!retriable || i === gaps.length) throw e
    }
  }
  throw lastError || new Error('请求失败：' + url)
}

/** 通过国内镜像读取 GitHub API（default: gh-proxy；失败依次回退其它国内镜像）。 */
async function getJsonViaMirror(rawUrl, mirror, opts = {}) {
  const candidates = githubMirrorCandidates(rawUrl, mirror)
  let lastError = null
  for (const url of candidates) {
    try {
      return await getJsonRetry(url, opts)
    } catch (e) {
      lastError = e
    }
  }
  throw lastError || new Error('请求失败：' + rawUrl)
}

/**
 * GitHub API 未认证配额（60 次/小时）用尽时，403 不能只显示「HTTP 403」——
 * 用户会以为是插件坏了或网络断了，实际只要等一会儿。
 *
 * 本机实测（2026-11-04）：短时间内反复点「检查更新」很容易把 60 次打满，
 * 之后所有检查都失败，面板只显示 `HTTP 403 https://api.github.com/...`。
 * 这里把 403 翻译成「配额用尽，约 X 分钟后恢复」。
 *
 * @returns {string} 可读原因；不是限流则返回 ''
 */
export function explainApiError(err) {
  const msg = String((err && err.message) || err || '')
  const is403 = /\b403\b/.test(msg)
  if (!is403) return ''
  // getJson 只抛出 `HTTP 403 <url>`，拿不到响应头；用固定的配额窗口估算更实际：
  // GitHub 未认证配额按整点滚动 1 小时。准确重置时间由调用方从 rate_limit 拿。
  return 'GitHub API 配额已用尽（未登录每小时 60 次），稍后会自动恢复；这不是插件故障，也不影响本地推理'
}

/** 剩余配额（用于界面提示与「别点了」的判断）；拿不到返回 null */
export async function apiRateLimit(mirror = '') {
  try {
    const j = await getJsonViaMirror(`${API}/rate_limit`, mirror, { timeoutMs: 8000, delays: [] })
    const core = j && j.resources && j.resources.core
    if (!core) return null
    return {
      limit: Number(core.limit) || 0,
      remaining: Number(core.remaining) || 0,
      resetAt: Number(core.reset) * 1000 || 0,
    }
  } catch { return null }
}

/**
 * 把内部错误转成用户能看懂的一句话。
 * 403（配额用尽）最容易被误判成「插件坏了」，必须点名说明。
 */
function describeError(err) {
  const raw = String((err && err.message) || err || '')
  const friendly = err && typeof err.message === 'string' ? explainApiError(err) : ''
  return friendly || raw
}

const VARIANTS = {
  'llamacpp-vulkan': 'vulkan',
  'llamacpp-rocm': 'rocm-10.0',
  'llamacpp-cuda': 'cuda-12.4',
}

async function getJson(url, timeoutMs = 15000) {
  const res = await fetchSafeUrl(url, { headers: { 'user-agent': UA, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return res.json()
}

/**
 * 默认下载镜像前缀（国内可直连，实测 2026-11 可用）。
 *
 * 为什么需要（1.9.6）：用户要求「所有框架更新路径不要走 github，默认国内镜像」。
 * 实测本机 `github.com/.../releases/download/...` 下载经常成片超时，
 * 而下面这个代理 1 秒内就返回 200 且 Content-Length 与官方一致（37,555,761 字节）。
 *
 * 注意它**只代理 Release 下载，不代理 GitHub API**（`api.github.com` 经它走返回 403），
 * 所以 API 仍旧直连，只有 asset 下载走这里。见 DEFAULT_MIRRORS 的注释。
 */
export const DEFAULT_DOWNLOAD_MIRROR = 'https://gh-proxy.com/'

/** 备用下载镜像（主镜像失败时按顺序重试） */
export const FALLBACK_DOWNLOAD_MIRRORS = Object.freeze([
  'https://gh-proxy.com/',
  'https://hk.gh-proxy.com/',
])

/**
 * 可选的下载镜像前缀：把 https://github.com/... 改写成 <mirror>https://github.com/...
 * 审计 R-06：镜像也必须是 https，否则忽略（不让用户配置把下载降级成明文 HTTP）。
 *
 * 1.9.6：mirror 为空时**不再返回原始 github 地址**，而是套用默认国内镜像。
 * 传 `mirror: 'off'` 或 `mirror: 'direct'` 可显式要求直连（给海外用户/排障用）。
 */
export function withMirror(url, mirror) {
  const text = String(url == null ? '' : url)
  // 非 GitHub 地址（如 hf-mirror）原样返回，不套 GitHub 代理
  if (!/^https?:\/\/(?:[\w.-]+\.)?github\.com\//i.test(text) &&
    !/^https?:\/\/(?:[\w.-]+\.)?githubusercontent\.com\//i.test(text)) return text
  const raw = String(mirror == null ? '' : mirror).trim()
  // 显式直连
  if (/^(?:off|direct|none)$/i.test(raw)) return text
  let use = DEFAULT_DOWNLOAD_MIRROR
  if (/^https:\/\//i.test(raw)) {
    try { use = assertSafeRemoteUrl(raw).href } catch { use = DEFAULT_DOWNLOAD_MIRROR }
  }
  const prefix = use.replace(/\/+$/, '') + '/'
  // 已经是这个镜像前缀的地址不再重复拼（release 信息里可能已经镜像过一次）
  if (text.startsWith(prefix)) return text
  return prefix + text
}

/**
 * 国内镜像候选列表：首选用户配置/默认 gh-proxy，再回退其它国内镜像。
 * mirror='off' 时只返回原址（显式直连/排障）。非 GitHub 地址不套镜像。
 * 同一个原始地址只拼一次；github.com、api.github.com 都适用。
 */
export function githubMirrorCandidates(url, mirror) {
  const raw = String(url == null ? '' : url)
  const first = withMirror(raw, mirror)
  const out = [first]
  if (first === raw) return out
  for (const fb of FALLBACK_DOWNLOAD_MIRRORS) {
    const alt = withMirror(raw, fb)
    if (alt !== raw && !out.includes(alt)) out.push(alt)
  }
  return out
}

/** 判断一个地址是否已经走镜像（供「是否还能再套一层」判断） */
export function isMirroredUrl(url) {
  const t = String(url || '')
  return FALLBACK_DOWNLOAD_MIRRORS.some((m) => t.startsWith(m))
}

/** 版本比较：1.0.11 > 1.0.10；非数字段按字符串比 */
export function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  const pb = String(b || '').replace(/^v/i, '').split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    let x = pa[i], y = pb[i]
    // 审计 R2-13：缺失的数字段必须按 0 与另一侧数字比较，不能直接判相等；
    // 只有「正式版 vs 预发布后缀」保留缺省侧更大的语义（1.0 > 1.0-beta）。
    if (x === undefined) {
      if (typeof y === 'string') return 1
      x = 0
    }
    if (y === undefined) {
      if (typeof x === 'string') return -1
      y = 0
    }
    if (typeof x === 'number' && typeof y === 'number') { if (x !== y) return x > y ? 1 : -1; continue }
    const s = String(x).localeCompare(String(y))
    if (s !== 0) return s > 0 ? 1 : -1
  }
  return 0
}

/** llama.cpp 构建号：b11981 > b11871 */
export function compareBuild(a, b) {
  const na = Number(String(a || '').replace(/^b/i, '')) || 0
  const nb = Number(String(b || '').replace(/^b/i, '')) || 0
  return na === nb ? 0 : na > nb ? 1 : -1
}

export function declaredLlamaBuild() {
  return LLAMACPP_BUILD
}

/**
 * 已安装的 llama.cpp 构建（各后端固定目录里 `.version` 的最大值）。
 *
 * 1.9.79：目录改成「一个框架一个文件夹」（`llama-cuda/` + `.version`），所以先读
 * `.version`；读不到再扫旧布局的 `<id>-bXXXXX` 目录名，保证「还没迁移」的机器也能
 * 正确显示当前版本。
 */
export function installedLlamaBuild(runtimeRoot) {
  let best = ''
  // 第三轮 F-05：必须与 runtimes.installed() 同判据——目录里真有 exe 才算，空壳目录不算。
  for (const id of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
    const v = installedBuildOfBackend(runtimeRoot, id)
    if (v && (!best || compareBuild(v, best) > 0)) best = v
  }
  return best || declaredLlamaBuild()
}

/**
 * 某个**指定后端**已安装的构建号（**1.9.44 修 R-1**）。
 *
 * 为什么需要它：
 *   `installedLlamaBuild()` 用 `/^llamacpp-(?:vulkan|rocm|cuda)-b(\d+)$/`
 *   扫全部目录并取**最大值**，完全不区分后端。
 *
 *   真机复现（本机 runtimes 目录同时有 cuda-b11871、cuda-b12100、
 *   vulkan-b12069、vulkan-b12110）：
 *     installedLlamaBuild(root) => 'b12110'   ← 取到了 Vulkan 的号
 *   但 CUDA 槽位实际 spawn 的是 b11871。
 *
 *   于是 `explainLoadFailure` 拿到 12110 ≥ 11960，输出
 *   「已满足要求，不是版本问题」——把真正的根因（CUDA 构建太旧、
 *   不认 lfm3 架构）**反向否定了**。这正是 1.9.43 想避免的那类坑：
 *   报错增强给出错误版本号，比不给更糟。
 *
 * @param {string} runtimeRoot 运行时根目录
 * @param {string} backendId   后端 id（llamacpp-cuda / llamacpp-vulkan / llamacpp-rocm）
 * @returns {string} `bXXXXX`；该后端没装时返回 ''（**不**回落到契约常量，
 *   否则又会把「没装」说成「装了个旧的」）
 */
export function installedBuildOfBackend(runtimeRoot, backendId) {
  const id = String(backendId || '').trim()
  if (!id) return ''
  const hasExe = (dir) => {
    try { return fs.statSync(path.join(dir, 'llama-server.exe')).isFile() } catch { return false }
  }
  // 1.9.79：固定目录里的 .version 才是「这个后端实际装的版本」；第三轮 F-05：还必须有 exe。
  const fixedDir = runtimeDir(runtimeRoot, id)
  if (hasExe(fixedDir)) {
    const fixed = readRuntimeVersion(fixedDir)
    if (fixed) return fixed
  }
  let best = ''
  try {
    for (const name of fs.readdirSync(runtimeRoot)) {
      const m = new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-b(\\d+)$').exec(name)
      if (!m) continue
      if (!hasExe(path.join(runtimeRoot, name))) continue
      const tag = 'b' + m[1]
      if (!best || compareBuild(tag, best) > 0) best = tag
    }
  } catch { /* 没有目录 */ }
  return best
}

/**
 * 从 exe 路径反推构建号（`...\llamacpp-cuda-b12100\llama-server.exe` → 'b12100'）。
 *
 * 比扫目录更准：配置里 `runtimePaths[backend]` 指向哪个目录，
 * 就说明**实际在跑**哪个构建（用户可能装了多个构建但只用一个）。
 * @param {string} exe
 * @returns {string} `bXXXXX` 或 ''
 */
export function buildOfExePath(exe) {
  const raw = String(exe || '')
  const norm = raw.replace(/\\/g, '/')
  // 1.9.79：固定目录布局 —— exe 在 runtimes/llama-cuda/ 里，版本看同目录的 .version
  if (/\/runtimes\/llama-(?:cuda|rocm|vulkan)\//i.test(norm)) {
    const v = readRuntimeVersion(path.dirname(raw))
    if (v) return v
  }
  // 旧布局：...\llamacpp-cuda-b12100\llama-server.exe
  const m = /llamacpp-[a-z]+-b(\d+)/i.exec(norm)
  return m ? 'b' + m[1] : ''
}

/** 本机 flm.exe 的版本（flm version -j → {"version":"1.0.10"}） */
export function localFlmVersion(flmExe) {
  return new Promise((resolve) => {
    if (!flmExe) return resolve('')
    let out = ''
    let child
    try { child = spawnQuiet(flmExe, ['version', '-j']) } catch { return resolve('') }
    if (!child) return resolve('')
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve('') }, 8000)
    child.stdout.on('data', (c) => { out += c })
    child.on('error', () => { clearTimeout(timer); resolve('') })
    child.on('close', () => {
      clearTimeout(timer)
      try { resolve(String(JSON.parse(out).version || '')) } catch { resolve('') }
    })
  })
}

function spawnQuiet(exe, args) {
  return childSpawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
}

/** FLM 最新 Release */
export async function flmRelease(mirror) {
  const j = await getJsonViaMirror(`${API}/repos/${FLM_REPO}/releases/latest`, mirror)
  const version = String(j.tag_name || '').replace(/^v/i, '')
  const win = (j.assets || []).filter((a) => /fastflowlm_.*windows_amd64\.zip$/i.test(a.name))
  const asset = win[0] || (j.assets || []).find((a) => /windows.*\.zip$/i.test(a.name))
  return {
    id: 'flm', label: 'FastFlowLM (AMD NPU)', version,
    page: pageUrl(FLM_PAGE), repo: FLM_REPO,
    asset: asset ? {
      id: asset.id,
      name: asset.name, size: asset.size, sha256: digestOf(asset),
      url: withMirror(asset.browser_download_url, mirror),
      rawUrl: asset.browser_download_url,
    } : null,
  }
}

/**
 * llama.cpp 每个后端的附加包（主包以外还要下的）。
 * CUDA 版**不含** CUDA 运行库，必须同时下 391 MB 的 cudart 包，否则 llama-server.exe
 * 一启动就缺 cudart64_*.dll（1.9.0 之前的 ensureRuntime 已处理，1.9.0 的最新版安装路径必须同样处理）。
 */
const NEEDS = {
  'llamacpp-cuda': ['cudart-'],
}

/** llama.cpp 最新 nightly（bXXXXX）Release 与 Windows 包 */
export async function llamaRelease(mirror) {
  // 先看最近的 Release 里有没有 bXXXXX 标签（v0.8.0 那种里程碑版没有 Windows 包）
  const list = await getJsonViaMirror(`${API}/repos/${LLAMA_REPO}/releases?per_page=10`, mirror)
  const nightly = (list || []).find((r) => /^b\d+$/.test(String(r.tag_name || '')))
  const build = nightly ? String(nightly.tag_name) : ''
  const assets = {}
  const needs = {}
  if (nightly) {
    const pick = (file) => {
      const asset = (nightly.assets || []).find((a) => a.name === file)
      return asset ? {
        id: asset.id,
        name: asset.name, size: asset.size, sha256: digestOf(asset),
        url: withMirror(asset.browser_download_url, mirror),
        rawUrl: asset.browser_download_url,
      } : null
    }
    for (const [id, variant] of Object.entries(VARIANTS)) {
      const asset = pick(`llama-${build}-bin-win-${variant}-x64.zip`)
      if (asset) assets[id] = asset
      // 附加包：按前缀在当前 Release 里找（cudart 的版本号段跟 llama 构建号无关）
      for (const prefix of NEEDS[id] || []) {
        const extra = (nightly.assets || []).find((a) => a.name.startsWith(prefix) && /win-cuda-12\.4-x64\.zip$/i.test(a.name))
        if (extra) {
          needs[id] = {
            ...(needs[id] || {}),
            [extra.name]: {
              id: extra.id,
              name: extra.name, size: extra.size, sha256: digestOf(extra),
              url: withMirror(extra.browser_download_url, mirror),
              rawUrl: extra.browser_download_url,
            },
          }
        }
      }
    }
  }
  return { id: 'llamacpp', label: 'llama.cpp', build, page: pageUrl(LLAMA_PAGE), assets, needs, repo: LLAMA_REPO }
}

function digestOf(asset) {
  const d = String((asset && asset.digest) || '')
  return d.startsWith('sha256:') ? d.slice(7) : ''
}

/**
/**
 * 框架描述表：**所有框架更新都按这张表统一驱动**，不再给某个框架写 if 分支。
 *
 * 1.9.8：用户要求「改成和其他 GPU 类似的方式，统一所有后端设置逻辑」。
 * 之前 FLM 是特例——这里给它单开 `hasNpu ? ... : ...` 分支，llama.cpp 走另一套，
 * 加第三个框架还得再开一条分支；更糟的是门控规则会与 policy.mjs 的 planBackends
 * 走偏（1.9.7 「无 NPU 仍显示 FLM 更新」的 bug 就是这么来的）。
 *
 * 现在每个框架只声明元数据：
 *   backend  → 对应 policy.mjs 的后端 id；**硬件门控由后端注册表统一决定**，
 *              这里绝不写「有没有 NPU」这类硬件判断。
 *   repo/page→ 上游仓库
 *   local    → 怎么读本机已装版本
 *   remote   → 怎么查最新版
 */
const FRAMEWORKS = Object.freeze([
  {
    id: 'flm',
    kind: 'flm',
    label: 'FastFlowLM (AMD NPU)',
    backend: 'flm', // → policy.BACKENDS.flm.hardware = 'npu-amd'
    repo: FLM_REPO,
    page: FLM_PAGE,
    local: (opts) => localFlmVersion(opts.flmExe || ''),
    remote: (mirror) => flmRelease(mirror),
    currentFallback: '（未检测到 flm.exe）',
    compare: compareVersions,
    // 单包安装：asset 已在 remote 阶段归一好
    install: async ({ item, mirror, dataRoot, onProgress, installFlm }) => {
      if (!item.asset) throw new Error('官方 Release 没有 Windows 包，请用「打开下载页」手动更新')
      const installed = await installFlm({ dataRoot, asset: item.asset, version: item.latest, onProgress, mirror })
      return { exe: installed.exe, installed, log: `FLM 已更新到 ${item.latest}：${installed.exe}` }
    },
  },
  {
    id: 'llamacpp',
    kind: 'llamacpp',
    label: 'llama.cpp',
    // llama.cpp 本体与 Vulkan 变体同源；具体变体细分在 assets 里，不在这里
    backend: 'llamacpp-vulkan',
    repo: LLAMA_REPO,
    page: LLAMA_PAGE,
    local: (opts) => Promise.resolve(installedLlamaBuild(opts.runtimeRoot || '')),
    remote: (mirror) => llamaRelease(mirror),
    currentFallback: '',
    compare: compareBuild,
    /** 第三轮 F-04：按后端变体分别判断是否有更新，优先当前 backendPref 在前 */
    variants: ({ latest, assets, opts }) => {
      const all = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']
      const pref = String((opts && opts.backendPref) || '')
      const ids = all.includes(pref) ? [pref, ...all.filter((x) => x !== pref)] : all
      return ids.map((id) => {
        const cur = installedBuildOfBackend((opts && opts.runtimeRoot) || '', id)
        return {
          id, installed: !!cur, current: cur,
          available: !!(cur && latest && assets && assets[id] && compareBuild(latest, cur) > 0),
        }
      })
    },
    // 多包安装：每个后端变体一个包，变体由请求体或当前偏好决定
    install: async ({ item, body, mirror, dataRoot, onProgress, installLlama, backendPref }) => {
      const variants = Array.isArray(item.variants) ? item.variants : []
      const outdated = variants.filter((v) => v && v.available).map((v) => v.id)
      const requested = String(body.variant || '')
      let variant
      if (requested.startsWith('llamacpp-')) {
        variant = requested
        if (variants.length) {
          const meta = variants.find((v) => v.id === variant)
          if (!meta) throw new Error('这个后端没有对应的更新包：' + variant)
          if (!meta.available) {
            throw new Error(meta.installed
              ? '该后端已是最新，无需更新：' + variant
              : '该后端尚未安装，请用「安装运行时」首次安装：' + variant)
          }
        }
      } else if (outdated.length) {
        const pref = String(backendPref || '')
        variant = outdated.includes(pref) ? pref : outdated[0]
      } else {
        variant = String(backendPref || '').startsWith('llamacpp-') ? String(backendPref) : 'llamacpp-vulkan'
      }
      const asset = item.assets && item.assets[variant]
      if (!asset) throw new Error('这个后端没有对应的更新包：' + variant)
      // 1.9.0：CUDA 版的 cudart 附加包也在同一 Release 里，更新路径同样要装
      const installed = await installLlama({
        dataRoot, backendId: variant, build: item.latest, asset,
        needs: (item.needs && item.needs[variant]) || {}, onProgress, mirror,
      })
      return { exe: installed.exe, variant, installed, log: `llama.cpp 已更新到 ${item.latest}（${variant}）：${installed.exe}` }
    },
  },
])

/** 把 1.9.6 的 hasNpu 旧参数折算成 hw；两者都没给返回 null（不做门控） */
function normalizeHardware(opts) {
  if (opts && opts.hw) return opts.hw
  if (opts && Object.hasOwn(opts, 'hasNpu')) {
    return { gpus: [], npus: opts.hasNpu === false ? [] : [{ vendor: 'amd', name: 'NPU' }] }
  }
  return null
}

/**
 * 检查框架的更新。
 *
 * @param {{mirror?:string, flmExe?:string, runtimeRoot?:string,
 *          hw?:{gpus?:Array,npus?:Array}, hasNpu?:boolean}} [opts]
 *   hw: **推荐传法**。硬件探测结果；哪些框架在本机可用由 policy.mjs 的后端注册表
 *       统一决定（与 planBackends、面板设备绑定同一套规则）。
 *   hasNpu: 1.9.6 的旧参数，仍兼容，内部折算成 hw。
 *   两者都没给时不做硬件门控（保持更早调用方的行为）。
 * @returns {Promise<{checkedAt:number, items:Array, errors:Array, mirror:string}>}
 */
export async function checkFrameworkUpdates(opts = {}) {
  const mirror = opts.mirror || ''
  const runtimeRoot = opts.runtimeRoot || ''
  const backendPref = String(opts.backendPref || '')
  const hw = normalizeHardware(opts)

  // 硬件门控：不支持的框架**根本不发起请求**（省一次网络 + 一次进程）。
  // 判断只走 backendSupportedByHardware，和 planBackends 是同一份规则。
  const active = FRAMEWORKS.filter((fw) => (hw ? backendSupportedByHardware(fw.backend, hw) : true))
  const items = []
  const errors = []

  const settled = await Promise.allSettled(active.flatMap((fw) => [
    fw.remote(mirror),
    fw.local({ ...opts, runtimeRoot }),
  ]))

  for (let i = 0; i < active.length; i++) {
    const fw = active[i]
    const remoteRes = settled[i * 2]
    const localRes = settled[i * 2 + 1]

    if (remoteRes.status === 'fulfilled' && remoteRes.value) {
      const rel = remoteRes.value
      const current = localRes.status === 'fulfilled' ? localRes.value : ''
      // 各框架的「最新版」字段名不同（FLM 用 version、llama.cpp 用 build），这里归一
      const latest = String(rel.version || rel.build || '')
      const hasAssets = rel.asset ? true : Object.keys(rel.assets || {}).length > 0
      const variants = typeof fw.variants === 'function'
        ? fw.variants({ latest, assets: rel.assets || {}, opts: { ...opts, runtimeRoot, backendPref } })
        : null
      const installedVariants = variants ? variants.filter((v) => v.installed) : []
      const available = variants
        // 已装后端里只要有一个落后于 latest 就可更新；一个后端都没装的才允许首次安装
        ? !!(latest && hasAssets && (installedVariants.some((v) => v.available) || installedVariants.length === 0))
        : !!(latest && hasAssets && (!current || fw.compare(latest, current) > 0))
      const entry = {
        id: fw.id, label: rel.label || fw.label, kind: fw.kind,
        current: current || fw.currentFallback || declaredLlamaBuild(),
        latest, available, page: rel.page || fw.page,
        note: hasAssets ? '' : '官方 Release 没有 Windows 包，只能打开下载页手动更新',
      }
      // 单包（FLM）与多包（llama.cpp 每个后端一个）统一成 assets 形状，下游不用分叉
      if (rel.assets) {
        Object.assign(entry, { assets: rel.assets, needs: rel.needs || {} })
      } else {
        Object.assign(entry, {
          asset: rel.asset,
          assets: rel.asset ? { [fw.id]: rel.asset } : {},
          needs: {},
        })
      }
      if (variants) entry.variants = variants
      items.push(entry)
    } else {
      // 检查失败：条目照样列出（标 checked:false），错误一并上报，不因一个框架挂了就吞掉
      errors.push({ id: fw.id, error: describeError(remoteRes.reason) })
      items.push({
        id: fw.id, label: fw.label, kind: fw.kind,
        current: fw.currentFallback || declaredLlamaBuild(), latest: '',
        available: false, page: fw.page, asset: null, assets: {}, needs: {}, checked: false,
      })
    }
  }

  return { checkedAt: Date.now(), items, errors, mirror }
}

/* ------------------------------------------------------------ 下载/安装 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 分块 Range 下载。
 * 实测 Node 的 fetch 在直连 GitHub release 大文件时偶尔会在几 MB 后卡死（PowerShell/浏览器正常），
 * 用 Range 分 4MB 拉取 + 每块重试，既稳又能续传，进度也更平滑。
 *
 * 1.9.0：本机实测这个网络的 TLS 会被成片掐断（同一块连挂 3 次，20MB/36MB 处整体失败）。
 * 「安装即最新版」意味着动辄 36–647MB 的包，3 次重试不够 —— 改成每块最多 6 次、
 * 指数退避（0.5/1/2/4/8s，最多累计约 15s），仍不通才放弃。单个包最坏多等约 1 分钟，
 * 比让用户重下 647MB 划算。
 */
async function downloadTo(url, dest, onProgress, opts = {}) {
  const tmp = dest + '.part'
  const CHUNK = 4 * 1024 * 1024
  // 默认值来自导出的 DOWNLOAD_RETRY_POLICY（测试断言那份数据，而不是源码里的字面量）
  const ATTEMPTS = Number(opts.chunkAttempts) || DOWNLOAD_RETRY_POLICY.chunkAttempts
  // 出网闸门：入口 URL 先校验一次
  const safeUrl = assertSafeRemoteUrl(url, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
  const isFatalSecurityErr = (e) => /拒绝访问|必须使用 https|只允许从镜像站|解析到内网|无法解析下载域名|重定向次数过多|重定向缺少 Location|Location 不合法/.test(String((e && e.message) || e))
  // 用 0-0 的 Range 问总大小（同时验证服务端支持 Range）
  let total = 0
  try {
    const probe = await fetchSafeUrl(safeUrl.href, { headers: { 'user-agent': UA, range: 'bytes=0-0' }, signal: AbortSignal.timeout(30000) }, opts)
    if (probe.status === 206) {
      const cr = probe.headers.get('content-range') || ''
      const m = /\/(\d+)\s*$/.exec(cr)
      if (m) total = Number(m[1])
    }
    try { await probe.body?.cancel?.() } catch { /* ignore */ }
  } catch (e) {
    if (isFatalSecurityErr(e)) {
      if (e && typeof e === 'object') e.fatalDownloadError = true
      throw e
    }
    /* 探测失败走普通下载 */
  }

  if (total > 0) {
    fs.writeFileSync(tmp, Buffer.alloc(0))
    let got = 0
    while (got < total) {
      const start = got
      const end = Math.min(start + CHUNK - 1, total - 1)
      let ok = false
      let lastErr = null
      let buf = null
      let resStatus = 0
      for (let attempt = 0; attempt < ATTEMPTS && !ok; attempt++) {
        try {
          const res = await fetchSafeUrl(safeUrl.href, {
            headers: { 'user-agent': UA, range: `bytes=${start}-${end}` },
            signal: AbortSignal.timeout(120000),
          }, opts)
          resStatus = res.status
          if (start > 0 ? resStatus !== 206 : (resStatus !== 206 && resStatus !== 200)) {
            try { await res.body?.cancel?.() } catch { /* ignore */ }
            throw new Error('HTTP ' + resStatus)
          }
          if (resStatus === 206) {
            const cr = String(res.headers.get('content-range') || '').toLowerCase()
            if (cr && !cr.startsWith(`bytes ${start}-`)) {
              try { await res.body?.cancel?.() } catch { /* ignore */ }
              throw new Error(`分块范围不符：请求 bytes ${start}-，返回 ${cr}`)
            }
          }
          buf = Buffer.from(await res.arrayBuffer())
          if (!buf.length) throw new Error('空分块')
          if (resStatus === 200 && start === 0 && buf.length !== total) {
            throw new Error(`服务端返回完整响应但长度不符：期望 ${total}，收到 ${buf.length}`)
          }
        } catch (e) {
          lastErr = e
          if (isFatalSecurityErr(e)) {
            try { fs.unlinkSync(tmp) } catch { /* ignore */ }
            if (e && typeof e === 'object') e.fatalDownloadError = true
            throw e
          }
          // 指数退避：0.5s / 1s / 2s / 4s / 8s（最后一次不必等）
          if (attempt < ATTEMPTS - 1) await sleep(Math.min(DOWNLOAD_RETRY_POLICY.chunkBackoffMaxMs, DOWNLOAD_RETRY_POLICY.chunkBackoffBaseMs * 2 ** attempt))
          continue
        }
        /**
         * 第四轮 R4-UPDATE-05：写盘/进度回调的异常不是网络错误，不能进入「重下同一分块」重试。
         * 旧实现把 onProgress 包在同一个 try 里：回调一抛异常，已 append 的分块会再下一遍，
         * got 涨到 N×total，最后被 sha256 不匹配掩盖真实回调异常。这里立刻清理并抛出原异常。
         */
        try { fs.appendFileSync(tmp, buf) } catch (e) {
          try { fs.unlinkSync(tmp) } catch { /* ignore */ }
          if (e && typeof e === 'object') e.fatalDownloadError = true
          throw e
        }
        got += buf.length
        if (resStatus === 200 && start === 0) got = total
        ok = true
        if (onProgress) {
          try { onProgress(got, total) } catch (e) {
            try { fs.unlinkSync(tmp) } catch { /* ignore */ }
            const err = e instanceof Error ? e : new Error(String(e))
            err.fatalDownloadError = true
            throw err
          }
        }
      }
      if (!ok) {
        try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw new Error(`下载中断（已下 ${(got / 1048576).toFixed(1)} MB / ${(total / 1048576).toFixed(1)} MB）：${(lastErr && lastErr.message) || lastErr}`)
      }
    }
    try {
      fs.renameSync(tmp, dest)
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      if (e && typeof e === 'object') e.fatalDownloadError = true
      throw e
    }
    return { bytes: got, total }
  }

  // 服务端不支持 Range：退回普通流式
  // 第三轮 F-01/F-07：走逐跳安全 fetch，并用 pipeline 接管读写流；写盘失败/中断不会再以
  // 未捕获 error 事件炸掉宿主进程，且失败后销毁 WriteStream、等 close 再删 .part。
  const res = await fetchSafeUrl(safeUrl.href, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15 * 60 * 1000) }, opts)
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`)
  if (!res.body) throw new Error('下载响应没有正文')
  const out = fs.createWriteStream(tmp)
  // 仅本地打开/写盘错误标为致命；不要把上游网络断流（如 ECONNRESET）误标成不可重试
  out.on('error', (e) => {
    if (!e || typeof e !== 'object' || e.fatalDownloadError) return
    const code = String(e.code || '')
    const syscall = String(e.syscall || '')
    if (/^(open|write|close)/.test(syscall) || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EISDIR', 'EBADF', 'EMFILE', 'ENFILE', 'EIO', 'ENAMETOOLONG', 'EBUSY'].includes(code)) e.fatalDownloadError = true
  })
  let got = 0
  try {
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        got += chunk.length
        if (onProgress) {
          try { onProgress(got, total) } catch (e) {
            // 第六轮 R6-UPD-03：流式回退分支的进度回调异常也是本地致命错误，
            // 必须标记 fatalDownloadError，避免 downloadAsset 把它当网络错误换镜像/轮次重试。
            const err = e instanceof Error ? e : new Error(String(e))
            if (err && typeof err === 'object') err.fatalDownloadError = true
            cb(err); return
          }
        }
        cb(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(res.body), meter, out)
  } catch (e) {
    try { out.destroy() } catch { /* ignore */ }
    if (!out.closed) await new Promise((resolve) => out.once('close', resolve))
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
  try {
    fs.renameSync(tmp, dest)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    if (e && typeof e === 'object') e.fatalDownloadError = true
    throw e
  }
  return { bytes: got, total }
}

/**
 * 下载一个 asset：**国内镜像优先**，其次 API 直链，最后才回落到 github.com 原址。
 *
 * 1.9.6（用户要求「所有框架更新路径不要走 github，默认国内镜像」）：
 *   顺序改为 镜像 → API 解析出的对象存储直链 → github.com 原址。
 *   原址放最后，只有在镜像全挂且 API 也拿不到直链时才用。
 *
 * 审计 R-06：每个候选 URL（含重定向）都过 assertSafeRemoteUrl。
 * sha256 在安装阶段统一校验（必须非空）。
 */
async function downloadAsset(rawUrl, mirror, dest, onProgress, opts = {}) {
  const tried = []
  const candidates = []
  // 1) 默认/自定义国内镜像（首选用户配置，再回退 gh-proxy、hk.gh-proxy）。
  //    只有显式 mirror='off' 才直连；国内模式下候选列表不含任何 GitHub 原址/对象存储直链。
  const mirrored = withMirror(rawUrl, mirror)
  if (mirrored !== rawUrl) {
    for (const url of githubMirrorCandidates(rawUrl, mirror)) {
      if (!candidates.includes(url)) candidates.push(url)
    }
  } else {
    // 2) 显式直连时的排障路径：API 解析对象存储直链 → GitHub 原址
    const viaApi = await resolveAssetViaApi(opts).catch(() => '')
    if (viaApi && !candidates.includes(viaApi)) candidates.push(viaApi)
    if (!candidates.includes(rawUrl)) candidates.push(rawUrl)
  }
  const safe = []
  for (const url of [...new Set(candidates)]) {
    try {
      safe.push(assertSafeRemoteUrl(url, { allowLoopbackForTest: opts.allowLoopbackForTest === true }).href)
    } catch (e) {
      tried.push(`${url}: ${(e && e.message) || e}`)
    }
  }
  if (!safe.length) throw new Error('下载地址不安全，已拒绝：' + tried.join('；'))
  // 1.9.0：单个 URL 整轮失败后再来一轮（分块内已重试 6 次，这里再兜一层）。
  // 本机实测网络会「成片」断流十几秒，隔一会儿往往又能下；重下一遍比让用户重来划算。
  const ROUNDS = Number(opts.downloadRounds) || DOWNLOAD_RETRY_POLICY.rounds
  let lastErr = null
  for (let round = 0; round < ROUNDS; round++) {
    for (const url of safe) {
      try {
        const r = await downloadTo(url, dest, onProgress, opts)
        return { ...r, via: url === rawUrl ? 'direct' : url }
      } catch (e) {
        // 本地写盘/进度回调抛出的异常：立刻上抛，不能换镜像/轮次重试（回调/磁盘问题对所有候选都一样）
        if (e && e.fatalDownloadError) throw e
        lastErr = e
        const label = url === rawUrl ? 'direct' : url
        // 同一轮里同一个错误只记一次，避免消息里堆 2 份一样的
        if (round === 0) tried.push(`${label}: ${(e && e.message) || e}`)
        // 进度回调复位失败不能打断候选/轮次重试（第四轮 R4-UPDATE-05 同族加固）
        if (onProgress) { try { onProgress(0, 0) } catch { /* 忽略复位回调异常 */ } }
      }
    }
    if (round < ROUNDS - 1) await sleep(1500)
  }
  throw new Error((mirrored !== rawUrl ? '下载失败（国内镜像均不可用）' : '下载失败（直连不可用）') + '：' + tried.join('；') + (lastErr ? `（最后错误：${lastErr.message}）` : '') + '。可在面板「下载镜像」里填一个 https 前缀，或填 off 直连排障')
}

/**
 * 用 GitHub API 的 asset 端点（`/repos/:repo/releases/assets/:id`，Accept: octet-stream）
 * 解析出 302 指向的对象存储直链（release-assets.githubusercontent.com）。
 *
 * 为什么需要：`browser_download_url` 要先经过 github.com 再 302。这台机器上
 * github.com 会成片连不通，而 API 与对象存储都通 —— 走这条路能绕开那一跳。
 * 只在 Release 解析时带了 `assetId`+`repo` 才可用；镜像模式优先用镜像（用户可能在国内走镜像）。
 */
async function resolveAssetViaApi(opts = {}) {
  const { assetId, repo, mirror } = opts
  if (!assetId || !repo) return ''
  const mStr = String(mirror || '').trim()
  if (mStr && !/^(?:off|direct|none)$/i.test(mStr)) return '' // 用户配了镜像就尊重镜像，不绕
  const url = `${API}/repos/${repo}/releases/assets/${assetId}`
  const res = await fetchSafeUrl(url, {
    headers: { 'user-agent': UA, accept: 'application/octet-stream' },
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
  }, { allowLoopbackForTest: opts.allowLoopbackForTest === true, followRedirects: false })
  const loc = res.headers.get('location') || ''
  try { await res.body?.cancel?.() } catch { /* ignore */ }
  if (res.status >= 300 && res.status < 400 && loc) return loc
  return ''
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')))
  })
}

/**
 * 版本号 / 构建号作为目录名的一部分：只允许安全字符（防 `../` 逃出 frameworks/）。
 */
function safeVersionName(version, label = '版本号') {
  const v = String(version == null ? '' : version).trim()
  if (!v) throw new Error(`缺${label}，拒绝安装`)
  if (v.length > 80 || !/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(v) || v.includes('..')) {
    throw new Error(`${label}含非法字符，拒绝安装：${v.slice(0, 80)}`)
  }
  return v
}

/** 更新包文件名只接受 basename，且必须是压缩包 */
function safeAssetName(name) {
  const raw = String(name == null ? '' : name).trim()
  const base = path.basename(raw)
  if (!raw || base !== raw || /[\\/]/.test(raw) || base === '.' || base === '..') {
    throw new Error('更新包文件名不合法，拒绝安装：' + raw.slice(0, 120))
  }
  if (!/\.(zip|tar|tar\.gz|tgz)$/i.test(base)) throw new Error('更新包必须是 zip/tar 压缩包：' + base)
  return base
}

/** 审计 R-06：sha256 必填必校验，空值直接拒绝安装（不再「没有就跳过」） */
function requireSha256(asset, label) {
  const sha = String((asset && asset.sha256) || '').trim().toLowerCase()
  if (!sha) throw new Error(`${label}缺少校验和（sha256），拒绝安装；只有 Release 提供 digest 时才能安装`)
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error(`${label}的 sha256 格式不合法，拒绝安装`)
  return sha
}

function unzip(zip, dest) {
  return new Promise((resolve, reject) => {
    // 审计 R-06：解压前先 `tar -tf` 列条目，绝对路径 / `..` / 盘符一律拒绝（zip-slip）
    assertSafeArchiveFile(zip, '更新包').then(() => {
      fs.mkdirSync(dest, { recursive: true })
      execFile(resolveTarBin(), ['-xf', zip, '-C', dest], { windowsHide: true, timeout: 600000 }, (err) => {
        if (err) return reject(new Error('解压失败：' + err.message))
        resolve()
      })
    }).catch(reject)
  })
}


function findFile(dir, nameRe) {
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isFile() && nameRe.test(e.name)) return full
      if (e.isDirectory()) stack.push(full)
    }
  }
  return ''
}

/**
 * 安装 FLM 更新包（下载 → 校验 → 解压 → <dataRoot>/frameworks/flm-<ver>）。
 * 审计 R-06：asset.sha256 必填；URL/镜像过闸门；解压前校验条目；装成功后删 zip。
 * @returns {Promise<{exe:string, version:string, sha256:string, downloaded?:boolean, already?:boolean}>}
 */
export async function installFlmUpdate(opts = {}) {
  const dataRoot = String((opts && opts.dataRoot) || '').trim()
  if (!dataRoot) throw new Error('缺 dataRoot')
  // 第四轮 R4-UPDATE-04：同一数据根下的 FLM 安装互斥（面板安装与框架更新共用这把锁）
  return withInstallLock('flm:' + path.resolve(dataRoot), () => installFlmUpdateUnlocked(opts))
}

async function installFlmUpdateUnlocked(opts = {}) {
  const { dataRoot, asset, version, onProgress, mirror } = opts
  if (!dataRoot) throw new Error('缺 dataRoot')
  if (!asset || !asset.url) throw new Error('没有可下载的 FLM 更新包')
  const rootDir = path.resolve(String(dataRoot))
  // 没有校验和 = 拒绝安装（不再静默跳过）
  const expectSha = requireSha256(asset, 'FLM 更新包')
  const ver = safeVersionName(version, 'FLM 版本号')
  const dest = assertInsideDir(rootDir, frameworkInstallDir(rootDir, 'flm-' + ver), 'FLM 安装目录')
  const exeName = process.platform === 'win32' ? /^flm\.exe$/i : /^flm$/i
  const existing = findFile(dest, exeName)
  if (existing) return { exe: existing, version: ver, sha256: expectSha, already: true }
  const stagingBase = path.dirname(dest)
  assertInsideDir(rootDir, stagingBase, 'FLM 解压目录')
  fs.mkdirSync(stagingBase, { recursive: true })
  // 下载 URL（含自定义镜像）先过出网闸门，再下载
  assertSafeRemoteUrl(asset.url, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
  const assetName = safeAssetName(asset.name)
  const zip = assertInsideDir(rootDir, path.join(stagingBase, assetName), 'FLM 更新包路径')
  if (!fs.existsSync(zip) || (asset.size && fs.statSync(zip).size !== Number(asset.size))) {
    if (fs.existsSync(zip)) { try { fs.unlinkSync(zip) } catch { /* ignore */ } }
    await downloadAsset(asset.rawUrl || asset.url, mirror, zip, onProgress, { ...opts, assetId: asset.id, repo: opts.repo || FLM_REPO })
  }
  const got = await sha256File(zip)
  if (got !== expectSha) {
    try { fs.unlinkSync(zip) } catch { /* ignore */ }
    throw new Error(`FLM 更新包 sha256 不匹配：期望 ${expectSha.slice(0, 12)}…，拿到 ${got.slice(0, 12)}…`)
  }
  const staging = dest + '.staging-' + Date.now()
  assertInsideDir(rootDir, staging, 'FLM 解压暂存目录')
  await unzip(zip, staging)
  const exe = findFile(staging, exeName)
  if (!exe) throw new Error('FLM 更新包里没找到 flm.exe（解压目录保留在 ' + staging + '）')
  // 包内可能有外层目录：把 flm.exe 所在的整个目录搬成版本目录
  const exeRoot = path.dirname(exe)
  const stamp = '.old-' + Date.now()
  const oldDir = dest + stamp
  const oldMoved = fs.existsSync(dest)
  /** 第六轮 R6-UPD-05 同源：FLM 目录交换失败同样回滚旧版 */
  const rollbackFlmSwap = () => {
    try {
      if (fs.existsSync(dest) && oldMoved) {
        const bad = dest + '.rollback-' + Date.now()
        try { fs.renameSync(dest, bad); fs.rmSync(bad, { recursive: true, force: true }) } catch { /* ignore */ }
      }
      if (oldMoved && fs.existsSync(oldDir) && !fs.existsSync(dest)) {
        try { fs.renameSync(oldDir, dest) } catch {
          // Windows 上目标目录路径仍被瞬时占用时 rename 可能继续 EPERM：退回递归复制恢复旧版
          fs.cpSync(oldDir, dest, { recursive: true, force: true })
          try { fs.rmSync(oldDir, { recursive: true, force: true }) } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
  // 不递归删除任何目录：旧目录改名保留，交给用户清理
  if (oldMoved) fs.renameSync(dest, oldDir)
  let finalExe = ''
  try {
    if (path.resolve(exeRoot) === path.resolve(staging)) {
      fs.renameSync(staging, dest)
    } else {
      fs.renameSync(exeRoot, dest)
      try { fs.renameSync(staging, staging + '.leftover') } catch { /* 保留即可 */ }
    }
    const finalExeFound = findFile(dest, exeName)
    if (!finalExeFound) throw new Error('迁移更新目录后找不到 flm.exe')
    finalExe = assertInsideDir(dest, finalExeFound, 'FLM 可执行文件')
  } catch (e) {
    rollbackFlmSwap()
    throw e
  }
  // 审计 R-06：安装成功后删掉 zip，不再长期留一份 ~100MB 的包
  try { fs.unlinkSync(zip) } catch { /* ignore */ }
  return { exe: finalExe, version: ver, sha256: expectSha, downloaded: true }
}

/**
 * 安装 llama.cpp 更新包（下载 → 校验 → 解压 → <dataRoot>/runtimes/<variant>-<build>）。
 *
 * 1.9.0：`needs` 是同一 Release 里的附加包（CUDA 版必须带 cudart，否则缺 cudart64_*.dll）。
 * 附加包**没有登记 sha256 时按体积粗校验并 warn**，与 `ensureRuntime` 对历史包的策略一致；
 * 主包永远 fail-closed（没哈希就拒绝）。
 *
 * @returns {Promise<{exe:string, version:string, build:string, sha256:string, downloaded?:boolean, already?:boolean, needs?:string[]}>}
 */
export async function installLlamaUpdate(opts = {}) {
  const dataRoot = String((opts && opts.dataRoot) || '').trim()
  if (!dataRoot) throw new Error('缺 dataRoot')
  const rootDir = path.resolve(dataRoot)
  const backendId = String((opts && opts.backendId) || '')
  // 第四轮 R4-UPDATE-04：锁 key 与 runtimes.ensureRuntime 一致（目标运行时目录的绝对路径）
  const lockKey = 'llama:' + path.resolve(runtimeDir(runtimesDir(rootDir), backendId))
  return withInstallLock(lockKey, () => installLlamaUpdateUnlocked(opts))
}

async function installLlamaUpdateUnlocked(opts = {}) {
  const { dataRoot, backendId, build, asset, onProgress, mirror } = opts
  if (!dataRoot) throw new Error('缺 dataRoot')
  if (!asset || !asset.url) throw new Error('这个后端没有对应的更新包')
  if (!Object.hasOwn(VARIANTS, backendId)) throw new Error('未知 llama.cpp 后端：' + backendId)
  const rootDir = path.resolve(String(dataRoot))
  const expectSha = requireSha256(asset, 'llama.cpp 更新包')
  const buildName = safeVersionName(build, 'llama.cpp 构建号')
  /**
   * 1.9.79：装到**固定目录**（`runtimes/llama-cuda/`），不再一版一个目录。
   * 是否「已是最新」看目录里的 `.version`，不是「有没有 exe」—— 否则装过旧版
   * 就再也不会更新了。
   */
  const dest = assertInsideDir(rootDir, runtimeDir(runtimesDir(rootDir), backendId), 'llama.cpp 安装目录')
  const exeName = /^llama-server\.exe$/i
  const existing = findFile(dest, exeName)
  if (existing && readRuntimeVersion(dest) === buildName) {
    return { exe: existing, version: buildName, build: buildName, sha256: expectSha, already: true }
  }
  const stagingBase = path.dirname(dest)
  assertInsideDir(rootDir, stagingBase, 'llama.cpp 解压目录')
  fs.mkdirSync(stagingBase, { recursive: true })
  assertSafeRemoteUrl(asset.url, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
  const assetName = safeAssetName(asset.name)
  const zip = assertInsideDir(rootDir, path.join(stagingBase, assetName), 'llama.cpp 更新包路径')
  if (!fs.existsSync(zip) || (asset.size && fs.statSync(zip).size !== Number(asset.size))) {
    if (fs.existsSync(zip)) { try { fs.unlinkSync(zip) } catch { /* ignore */ } }
    await downloadAsset(asset.rawUrl || asset.url, mirror, zip, onProgress, { ...opts, assetId: asset.id, repo: opts.repo || LLAMA_REPO })
  }
  const got = await sha256File(zip)
  if (got !== expectSha) {
    try { fs.unlinkSync(zip) } catch { /* ignore */ }
    throw new Error(`llama.cpp 更新包 sha256 不匹配：期望 ${expectSha.slice(0, 12)}…，拿到 ${got.slice(0, 12)}…`)
  }
  const staging = dest + '.staging-' + Date.now()
  assertInsideDir(rootDir, staging, 'llama.cpp 解压暂存目录')
  await unzip(zip, staging)
  const exe = findFile(staging, exeName)
  if (!exe) throw new Error('更新包里没找到 llama-server.exe（解压目录保留在 ' + staging + '）')
  const exeRoot = path.dirname(exe)

  // 附加包（cudart）：解压到 exeRoot（而不是外层 staging），避免主包带顶层目录时把 DLL 留在 .leftover。
  const installedNeeds = []
  for (const [fileName, extra] of Object.entries(opts.needs || {})) {
    if (!extra || !extra.url) continue
    const extraSha = String(extra.sha256 || '').trim().toLowerCase()
    if (extraSha && !/^[a-f0-9]{64}$/.test(extraSha)) throw new Error(`sha256 格式不合法：${fileName}`)
    // 审计 P2：没有 sha256 时以前只是打一句「已按体积粗校验」就放行，实际一行校验都没有 ——
    // 日志在骗人。现在改成用 Release asset 的**精确字节数**校验（asset.size 是字节，不是 MB）。
    // 连 size 都没有时才真的无从校验，日志必须如实说「无法校验」。
    const extraSize = Number(extra.size || 0)
    if (!extraSha && !(extraSize > 0)) {
      if (opts.log) opts.log(`⚠ 附加包 ${fileName} 既没有 sha256 也没有 Release 体积，无法校验完整性（仅警告，请自行确认来源）`)
    }
    assertSafeRemoteUrl(extra.url, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
    const extraZip = assertInsideDir(rootDir, path.join(stagingBase, safeAssetName(extra.name || fileName)), '附加包路径')
    if (!fs.existsSync(extraZip) || (extra.size && fs.statSync(extraZip).size !== Number(extra.size))) {
      if (fs.existsSync(extraZip)) { try { fs.unlinkSync(extraZip) } catch { /* ignore */ } }
      await downloadAsset(extra.rawUrl || extra.url, mirror, extraZip, opts.onNeedsProgress, { ...opts, assetId: extra.id, repo: opts.repo || LLAMA_REPO })
    }
    if (extraSha) {
      const extraGot = await sha256File(extraZip)
      if (extraGot !== extraSha) {
        try { fs.unlinkSync(extraZip) } catch { /* ignore */ }
        throw new Error(`附加包 ${fileName} sha256 不匹配：期望 ${extraSha.slice(0, 12)}…，拿到 ${extraGot.slice(0, 12)}…`)
      }
    } else if (extraSize > 0) {
      // 审计 P2：没有 sha256 就用 Release 的精确字节数校验，校验不过直接拒绝安装
      // （附加包是 CUDA 运行库，下到半截/被代理替换成 HTML 都会让 llama-server 起不来）。
      let extraBytes = 0
      try { extraBytes = fs.statSync(extraZip).size } catch { /* ignore */ }
      try {
        assertDownloadBytes(extraBytes, extraSize, `附加包 ${fileName}`)
      } catch (e) {
        try { fs.unlinkSync(extraZip) } catch { /* ignore */ }
        throw e
      }
      if (opts.log) opts.log(`附加包 ${fileName} 没有 sha256，已按 Release 中的精确体积（${extraSize} 字节）校验；建议在清单里补登 sha256`)
    }
    try {
      await unzip(extraZip, exeRoot)
    } catch (e) {
      // 第四轮 R4-UPDATE-03：附加包损坏（无 sha256 时只过了体积校验）必须删掉，
      // 否则下一次重试看到文件还在且体积相等 → 跳过下载 → 永远解压同一个坏 zip。
      try { fs.unlinkSync(extraZip) } catch { /* ignore */ }
      throw e
    }
    installedNeeds.push(fileName)
    try { fs.unlinkSync(extraZip) } catch { /* ignore */ }
  }

  /**
   * 1.9.79：固定目录是**替换**语义，不是并存。
   *
   * Windows 上「正在运行的 exe 所在目录」不能 rename。用户点更新时推理很可能还在跑
   * （面板上那个模型正在服务），这里必须给出人话，而不是一句 EPERM。
   */
  const oldDir = dest + '.old-' + Date.now()
  let oldMoved = false
  /**
   * 第六轮 R6-UPD-05：旧目录改名成功、但新目录替换/校验失败时必须回滚旧版，
   * 否则旧构建留在 .old-*，installed()/版本判定都不认它，随后还会被当垃圾清理。
   */
  const rollbackSwap = () => {
    try {
      if (fs.existsSync(dest) && oldMoved) {
        const bad = dest + '.rollback-' + Date.now()
        try { fs.renameSync(dest, bad); fs.rmSync(bad, { recursive: true, force: true }) } catch { /* ignore */ }
      }
      if (oldMoved && fs.existsSync(oldDir) && !fs.existsSync(dest)) {
        try { fs.renameSync(oldDir, dest) } catch {
          // Windows 上目标目录路径仍被瞬时占用时 rename 可能继续 EPERM：退回递归复制恢复旧版
          fs.cpSync(oldDir, dest, { recursive: true, force: true })
          try { fs.rmSync(oldDir, { recursive: true, force: true }) } catch { /* ignore */ }
        }
      }
    } catch { /* 回滚尽力而为，保留原始错误 */ }
  }
  if (fs.existsSync(dest)) {
    try {
      fs.renameSync(dest, oldDir)
      oldMoved = true
    } catch (e) {
      throw new Error('旧版本目录正在被占用（推理可能还在跑）：请先点「停止推理」，等引擎退出后再更新。原始错误：' + ((e && e.message) || e))
    }
  }
  let finalExe = ''
  try {
    if (path.resolve(exeRoot) === path.resolve(staging)) {
      fs.renameSync(staging, dest)
    } else {
      fs.renameSync(exeRoot, dest)
      try { fs.renameSync(staging, staging + '.leftover') } catch { /* 保留即可 */ }
    }
    const finalExeFound = findFile(dest, exeName)
    if (!finalExeFound) throw new Error('迁移更新目录后找不到 llama-server.exe')
    finalExe = assertInsideDir(dest, finalExeFound, 'llama-server 可执行文件')
    // 固定目录里记下构建号：面板/更新检查/load-failure 解释都靠它
    writeRuntimeVersion(dest, buildName)
  } catch (e) {
    rollbackSwap()
    throw e
  }
  // 旧版本已经换下来了，删掉；删不掉只是占空间，不影响使用
  try { if (fs.existsSync(oldDir)) fs.rmSync(oldDir, { recursive: true, force: true }) } catch { /* ignore */ }
  try { fs.unlinkSync(zip) } catch { /* ignore */ }
  return { exe: finalExe, version: buildName, build: buildName, sha256: expectSha, downloaded: true, needs: installedNeeds }
}

/**
 * 已安装的框架版本是否与配置里实际在用的 exe 不一致（审计 R-07 / DEP-04）。
 *
 * 背景：更新装到 `<dataRoot>/frameworks/flm-<ver>` 或 `<dataRoot>/runtimes/<variant>-<build>`，
 * 但配置里的 `flmExe`/`llamaExe` 可能还指向用户手动安装的旧 exe，导致「检查更新永远显示可更新」。
 * 面板/health 用这个辅助判断：true = 配置没指向刚安装/已安装的那份。
 *
 * @param {string} configExe 配置里实际 spawn 的 exe 路径
 * @param {string} installedVersion 已安装版本（FLM 如 1.0.11；llama 如 b11981）
 * @returns {boolean} 信息不足（任一为空）时返回 false，避免误报
 */
/**
 * 1.9.79：**更新装完后清掉旧版本**（用户要求「下载安装完成后刷新一次面板并删除旧版本」）。
 *
 * 为什么必须做：本机 `runtimes/` 里同时躺着 `llamacpp-cuda-b11871`、`-b12100`、
 * 还有一个 `-b12182.staging-1794067413998`（失败安装的残留）。每个 CUDA 包 260 MB +
 * cudart 391 MB，几个版本就是 1 GB 起步；用户完全不知道这些目录是干什么的，也不敢删。
 *
 * 只删「同一个变体的旧构建」和「失败安装的残留」，两条硬约束：
 *   1. `keep` 里的目录绝不删（新装的、以及配置里正在指向的）；
 *   2. 路径必须落在 `<dataRoot>/runtimes` 之内（assertInsideDir），不碰用户别的东西。
 * 删不掉（文件被占用）只记日志，绝不因为清理失败让安装报错。
 *
 * @param {string} dataRoot 数据根
 * @param {{variant?:string, keep?:string[]}} opts variant = llamacpp-cuda 这类后端 id
 * @returns {{removed:string[], failed:string[]}}
 */
export function cleanupOldRuntimes(dataRoot, opts = {}) {
  const removed = []
  const failed = []
  const root = String(dataRoot || '').trim()
  if (!root) return { removed, failed }
  const runtimes = runtimesDir(root)
  const keep = new Set((opts.keep || []).filter(Boolean).map((p) => path.resolve(String(p)).toLowerCase()))
  const variant = String(opts.variant || '').trim()
  let entries = []
  try { entries = fs.readdirSync(runtimes, { withFileTypes: true }) } catch { return { removed, failed } }
  const esc = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const variantRe = variant ? new RegExp('^' + esc + '-b\\d+$', 'i') : null
  /**
   * 第六轮 R6-UPD-02：同变体的安装暂存/回滚残留才可清；不同变体可以合法并行安装，
   * 旧实现见 .staging/.old 就删，会把 llama-cuda 正在进行的安装/回滚备份删掉。
   */
  const junkVariantOf = (name) => {
    const m = /^(.*?)\.(?:staging|old)-\d+(?:\.leftover)?$/i.exec(name) || /^(.*?)\.leftover$/i.exec(name)
    if (!m) return ''
    const owner = m[1].toLowerCase()
    const legacy = /^(llamacpp-(?:vulkan|rocm|cuda))(?:-b\d+)?$/.exec(owner)
    if (legacy) return legacy[1]
    const fixed = /^llama-(vulkan|rocm|cuda)$/.exec(owner)
    if (fixed) return 'llamacpp-' + fixed[1]
    return ''
  }
  for (const e of entries) {
    if (!e || typeof e.isDirectory !== 'function' || !e.isDirectory()) continue
    const name = e.name
    const full = path.join(runtimes, name)
    const isJunkPattern = /\.(staging|old)-\d+(?:\.leftover)?$|\.leftover$/i.test(name)
    const isJunk = isJunkPattern && (!variant || junkVariantOf(name) === variant.toLowerCase())
    const isOldBuild = !!(variantRe && variantRe.test(name))
    if (!isJunk && !isOldBuild) continue
    if (keep.has(path.resolve(full).toLowerCase())) continue
    try {
      assertInsideDir(root, full, '旧运行时目录')
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
      removed.push(name)
    } catch (err) {
      failed.push(name + '（' + ((err && err.message) || err) + '）')
    }
  }
  return { removed, failed }
}

export function installedVersionMismatch(configExe, installedVersion) {
  const exe = String(configExe == null ? '' : configExe).trim()
  const ver = String(installedVersion == null ? '' : installedVersion).trim().replace(/^v/i, '').toLowerCase()
  if (!exe || !ver) return false
  const norm = exe.replace(/\\/g, '/').toLowerCase()
  const m = /(?:^|\/)(frameworks|runtimes)\/(flm|llamacpp-[a-z0-9.]+)-([^/]+)\//.exec(norm)
  if (m) {
    let got = m[3].replace(/^v/, '')
    if (m[2].startsWith('llamacpp')) {
      const b = /(b\d+)$/.exec(got)
      got = b ? b[1] : got
    }
    return got !== ver
  }
  // 配置指向 frameworks/runtimes 之外（用户自己装的 exe）→ 与「已安装版本」必然不一致
  return true
}

export const FRAMEWORK_PAGES = { flm: FLM_PAGE, llamacpp: LLAMA_PAGE }

/**
 * 1.9.73：把「CUDA 附加包前缀表」导出，供测试**直接断言真实数据**。
 *
 * 原来 `test/download-safety.test.mjs` 用源码正则
 * `assert.match(src, /const NEEDS = {...'cudart-']/)` 来守这条契约——
 * 那种断言在改名/格式化时误报，在真被改坏时也可能因为注释里出现同样字样而漏报。
 * 导出数据本身，测试就能断言「llamacpp-cuda 的附加包前缀确实是 cudart-」。
 */
export const LLAMA_NEEDS = NEEDS

/**
 * 1.9.73：下载重试策略的**真实参数**（与 downloadTo 内部默认值同源）。
 *
 * 同上：测试不该靠正则匹配 `|| 6` / `|| 2` 这种实现细节，
 * 应该断言「策略对象里的数字」。downloadTo 仍从 opts 覆盖，默认取这份。
 */
export const DOWNLOAD_RETRY_POLICY = Object.freeze({
  chunkAttempts: 6,
  chunkBackoffBaseMs: 500,
  chunkBackoffMaxMs: 8000,
  rounds: 2,
})

/**
 * 解压条目校验的对外导出（与 runtimes.mjs 同一实现）。
 *
 * ⚠️ 1.9.73：这个函数**只校验条目名字**，看不到符号链接/硬链接（`tar -tf`
 * 不输出条目类型），直接拿它做安全判断会漏掉 P0-1 那类写穿。
 * 需要「解压前是否安全」的结论，请用 `assertSafeArchiveFile(zip)`。
 * 保留导出只为兼容既有调用方。
 */
export { assertSafeArchiveEntries }

/* ------------------------------------------------- 更新中心（状态 + 安装） */

/**
 * 框架更新状态机（从 index.js 拆出）。
 *
 * @param {{
 *   dataRoot: string,
 *   getFlmExe?: () => string,
 *   getMirror?: () => string,
 *   getBackendPref?: () => string,
 *   getHardware?: () => {gpus?:Array, npus?:Array} | Promise<...>, // 统一硬件门控（1.9.8）
 *   onInstalled?: (r:{id:string, exe:string, variant?:string, version?:string, sha256?:string}) => void,
 *   log?: Function,
 *   checkFn?: Function,          // 测试注入，默认 checkFrameworkUpdates
 *   installFlm?: Function,       // 测试注入
 *   installLlama?: Function,
 * }} opts
 */
export function createUpdateCenter(opts = {}) {
  const dataRoot = String(opts.dataRoot || '')
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const cacheFile = dataRoot ? frameworkUpdatesStateFile(dataRoot) : ''
  const checkFn = opts.checkFn || checkFrameworkUpdates
  const installFlm = opts.installFlm || installFlmUpdate
  const installLlama = opts.installLlama || installLlamaUpdate
  const empty = () => ({ checkedAt: 0, items: [], errors: [], mirror: '', checking: false })

  let state = (() => {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (cached && cached.checkedAt) return { ...empty(), ...cached, checking: false, cached: true }
    } catch { /* 没缓存 */ }
    return empty()
  })()
  let progress = null
  let checking = null

  function saveCache() {
    if (!cacheFile) return
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
      const tmp = `${cacheFile}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ ...state, checking: false }, null, 2))
      fs.renameSync(tmp, cacheFile)
    } catch { /* 缓存写不了不影响 */ }
  }

  function item(id) {
    return (state.items || []).find((x) => x.id === id) || null
  }

  let queuedCheck = null
  async function check(force = true) {
    if (checking) {
      if (!force) return checking
      // 第六轮 R6-UPD-04：force（例如安装成功后的刷新）不能复用安装开始前/进行中的旧检查结果；
      // 等旧检查收尾后再发一次真正的新检查；多个 force 调用共享同一个排队检查。
      if (!queuedCheck) {
        const previous = checking
        queuedCheck = previous.catch(() => {}).then(() => {
          queuedCheck = null
          return check(true)
        })
      }
      return queuedCheck
    }
    state = { ...state, checking: true }
    checking = (async () => {
      try {
        // 1.9.8：统一走硬件探测结果。**这里不再判断「有没有 NPU」**——
        // 哪些框架在本机可用由 policy.mjs 的后端注册表决定（与 planBackends 同源）。
        // getHardware 可能返回对象或 Promise；拿不到（null）就不做门控，
        // 保持「探测失败时宁可多显示，也不要误杀已配置的框架」。
        let hw = null
        try {
          if (typeof opts.getHardware === 'function') {
            hw = (await Promise.resolve(opts.getHardware())) || null
          }
        } catch { hw = null }
        const r = await checkFn({
          flmExe: typeof opts.getFlmExe === 'function' ? opts.getFlmExe() : '',
          runtimeRoot: dataRoot ? runtimesDir(dataRoot) : '',
          mirror: typeof opts.getMirror === 'function' ? opts.getMirror() : '',
          backendPref: typeof opts.getBackendPref === 'function' ? opts.getBackendPref() : '',
          hw,
        })
        state = { ...r, checking: false, cached: false }
        saveCache()
        const avail = (r.items || []).filter((x) => x.available).flatMap((x) => {
          const outdated = Array.isArray(x.variants) ? x.variants.filter((v) => v && v.available) : []
          if (outdated.length) return outdated.map((v) => `${x.label} ${v.id} ${v.current}→${x.latest}`)
          return [`${x.label} ${x.current}→${x.latest}`]
        })
        log(avail.length ? `运行时更新可用：${avail.join('；')}` : '运行时更新：已是最新')
      } catch (e) {
        state = { ...state, checking: false, errors: [{ id: 'all', error: String((e && e.message) || e) }] }
        log(`运行时更新检查失败：${(e && e.message) || e}`)
      } finally {
        checking = null
      }
      return state
    })()
    return checking
  }

  /**
   * 1.9.71：**前台安装 → 后台任务**。
   *
   * 真机症状（用户反馈 2026-11-07）：点「安装更新」后，必须退出面板再进来才能看到
   * 下载进度，装完也要退出重进才知道结果。
   *
   * 根因：安装是**同步阻塞**的一次 POST —— 下载 + 校验 + 解压 + 复检全程几分钟，
   * 这段时间前端 `perform()` 一直处于 pending，而 `refresh()` 第一行就是
   * `if (!g.alive || g.pending) return`（防止旧快照覆盖操作中状态），
   * 于是 **3 秒轮询整条被挡掉**，`state.updates.progress` 永远停在点击那一刻的 null。
   * 用户退出重进 = 重新拉一次 state，那时 pending 已经不存在，才能看到进度/结果。
   *
   * 修法：接口立刻返回 `{ started:true }`，真正的工作在后台跑；进度继续由
   * `state.updates.progress` 暴露，前端轮询自然能看见，也就不用「退出重进」。
   *
   * 同步前置校验（未知框架 / 没有可用更新 / 已有任务在跑）必须先做：
   * 否则用户点了会得到一句「已开始」然后永远等不到结果。
   */
  function installAsync(id, body) {
    if (progress && progress.state === 'running') throw new Error('已有更新正在下载，请稍候')
    const it = item(id)
    if (!it) throw new Error('未知框架：' + id)
    if (!it.available) throw new Error('没有可用更新；先点「检查更新」')
    const fw = FRAMEWORKS.find((x) => x.id === id)
    if (!fw || !fw.install) throw new Error('这个框架不支持自动安装：' + id)
    // 不在这里预置 progress：install() 的同步前奏会立刻把它置 running，
    // 预置反而会让 install 自己的「已有任务在跑」守卫把自己挡住。
    log(`开始安装运行时更新：${it.label || id} ${it.current || '?'} → ${it.latest || '?'}`)
    install(id, body).catch((e) => {
      // install 自己会把 progress 置 error 并抛出；这里只负责把异常留在日志里
      log(`运行时更新失败：${(e && e.message) || e}`)
    })
    return { started: true, id }
  }

  /** 安装框架更新（只装到插件数据根，不覆盖用户手动安装的那份） */
  async function install(id, body) {
    const it = item(id)
    if (!it) throw new Error('未知框架：' + id)
    if (progress && progress.state === 'running') throw new Error('已有更新正在下载，请稍候')
    if (!it.available) throw new Error('没有可用更新；先点「检查更新」')
    progress = { id, state: 'running', got: 0, total: 0 }
    const onProgress = (got, total) => { progress = { id, state: 'running', got, total } }
    const mirror = typeof opts.getMirror === 'function' ? opts.getMirror() : ''
    try {
      let exe = ''
      let variant = ''
      let installed = null
      // 1.9.8：安装也走同一张 FRAMEWORKS 表（每项声明自己的 install），
      // 不再按 id 写 if/else 分支。加新框架只需在表里加一项。
      const fw = FRAMEWORKS.find((x) => x.id === id)
      if (!fw) throw new Error('未知框架：' + id)
      if (!fw.install) throw new Error('这个框架不支持自动安装：' + id)
      const out = await fw.install({
        item: it, body: body || {}, mirror, dataRoot, onProgress,
        installFlm, installLlama,
        backendPref: typeof opts.getBackendPref === 'function' ? opts.getBackendPref() : '',
      })
      exe = out.exe
      variant = out.variant || ''
      installed = out.installed || null
      log(out.log || `${fw.label} 已更新到 ${it.latest}：${exe}`)
      const version = (installed && installed.version) || it.latest || ''
      const sha256 = (installed && installed.sha256) || ''
      // 1.9.71：done 保留一段时间再自动消失（同一 id 再次 install 会覆盖）。
      // 立刻清空会让面板在「刚装完」那一帧什么都看不到——用户又得退出重进。
      progress = { id, state: 'done', got: 0, total: 0, finishedAt: Date.now() }
      if (typeof opts.onInstalled === 'function') {
        // 把 version/sha256 一并交给 index.js：可用于回写配置 + 展示「已安装但配置未指向」提示
        try { opts.onInstalled({ id, exe, variant, version, sha256 }) } catch (e) { log(`更新后应用配置失败：${(e && e.message) || e}`) }
      }
      /**
       * 1.9.79：**装完就删旧版本**（用户要求「下载安装完成后刷新一次面板并删除旧版本」）。
       *
       * 放在 onInstalled 之后：那时配置已经指向新 exe、`sup.killAll()` 也已经跑过，
       * 旧目录不会再被任何进程占用。删除失败只记日志 —— 清理是收尾，不能让它
       * 把「装好了」变成「安装失败」。
       */
      if (variant) {
        try {
          const cleaned = cleanupOldRuntimes(dataRoot, { variant, keep: [path.dirname(exe)] })
          if (cleaned.removed.length) log(`已删除旧版本：${cleaned.removed.join('、')}`)
          if (cleaned.failed.length) log(`旧版本未能删除（可能被占用，可手动清理）：${cleaned.failed.join('、')}`)
        } catch (e) { log(`清理旧版本失败：${(e && e.message) || e}`) }
      }
      await check(true).catch(() => {})
      return { id, exe, variant, version, sha256, progress }
    } catch (e) {
      progress = { id, state: 'error', error: String((e && e.message) || e) }
      throw e
    }
  }

  return {
    state: () => {
      // 1.9.71：done 结果保留 10 分钟（够用户看到「已完成」），过期自动清，
      // 免得面板每次都渲染一句已经过时的「框架更新完成」。
      if (progress && progress.state === 'done' && progress.finishedAt && Date.now() - progress.finishedAt > 10 * 60 * 1000) {
        progress = null
      }
      return { ...state, progress }
    },
    progress: () => progress,
    // 1.9.17：暴露上次成功检查时间，供启动期自动检查做节流，
    // 也让面板能明确显示「上次检查：<时间>」而不是让用户以为在实时轮询。
    lastCheckedAt: () => Number(state.checkedAt) || 0,
    check,
    install,
    // 1.9.71：面板用的入口——立即返回，后台跑，进度走 state.progress
    installAsync,
    cacheFile: () => cacheFile,
  }
}
