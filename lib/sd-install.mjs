/**
 * stable-diffusion.cpp 托管运行时管理（与 llama.cpp / Strata 同逻辑）。
 *
 * 目录约定：
 *   `<dataRoot>/runtimes/sd-cuda`
 *   `<dataRoot>/runtimes/sd-vulkan`
 *   `<dataRoot>/runtimes/sd-rocm`
 *   `<dataRoot>/runtimes/sd-cpu`
 *
 * 版本记录在对应目录的 `.version` 文件中；可执行文件优先 `sd-cli.exe`，其次 `sd.exe`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { managedRuntimeDir, runtimesDir } from './paths.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { assertSafeRemoteUrl } from './mirrors.mjs'
import { withInstallLock, isInstallLocked, installInProgressError } from './install-lock.mjs'
import {
  assertInsideDir,
  assertDownloadBytes,
  assertSafeArchiveFile,
  readRuntimeVersion,
  resolveTarBin,
  writeRuntimeVersion,
} from './runtimes.mjs'
import { githubMirrorCandidates } from './framework-update.mjs'

export const SD_REPO = 'leejet/stable-diffusion.cpp'
export const SD_LATEST_API = `https://api.github.com/repos/${SD_REPO}/releases/latest`
export const SD_RELEASE_PAGE = `https://github.com/${SD_REPO}/releases`
export const SD_VARIANTS = Object.freeze([
  'sd-cpp-cuda',
  'sd-cpp-vulkan',
  'sd-cpp-rocm',
  'sd-cpp-cpu',
])

export const SD_VARIANT_LABELS = Object.freeze({
  'sd-cpp-cuda': 'stable-diffusion.cpp · CUDA',
  'sd-cpp-vulkan': 'stable-diffusion.cpp · Vulkan',
  'sd-cpp-rocm': 'stable-diffusion.cpp · ROCm',
  'sd-cpp-cpu': 'stable-diffusion.cpp · CPU',
})

const ASSET_PATTERNS = Object.freeze({
  'sd-cpp-cuda': /bin-win-cuda.*-x64\.zip$/i,
  'sd-cpp-vulkan': /bin-win-vulkan.*-x64\.zip$/i,
  'sd-cpp-rocm': /bin-win-(?:rocm|hip).*-x64\.zip$/i,
  'sd-cpp-cpu': /bin-win-(?:cpu|avx2).*-x64\.zip$/i,
})

const CUDART_PATTERN = /cudart.*(?:cu12|cuda.*12).*x64\.zip$/i
const EXE_NAMES = Object.freeze(['sd-cli.exe', 'sd.exe'])

function isFile(p) {
  try { return !!p && fs.statSync(p).isFile() } catch { return false }
}

/** 在目录根及 1 层子目录内查找 sd-cli.exe / sd.exe */
export function findSdExeInDir(dir) {
  if (!dir || !fs.existsSync(dir)) return ''
  for (const name of EXE_NAMES) {
    const direct = path.join(dir, name)
    if (isFile(direct)) return direct
  }
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return '' }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    for (const name of EXE_NAMES) {
      const nested = path.join(dir, e.name, name)
      if (isFile(nested)) return nested
    }
  }
  return ''
}

/**
 * 探测本机 stable-diffusion.cpp 可用性（托管目录 + 可选手动覆盖路径）。
 *
 * @param {string} dataRoot
 * @param {string} [manualExe]
 */
export function probeSdCpp(dataRoot, manualExe = '') {
  const root = String(dataRoot || '').trim()
  const manual = String(manualExe || '').trim()
  const installedVariants = []

  if (root) {
    for (const variant of SD_VARIANTS) {
      const dir = managedRuntimeDir(root, variant)
      const exe = findSdExeInDir(dir)
      if (exe) {
        installedVariants.push({
          variant,
          label: SD_VARIANT_LABELS[variant] || variant,
          dir,
          exe,
          version: readRuntimeVersion(dir),
        })
      }
    }
  }

  if (manual && !/^(\\\\|\/\/)/.test(manual) && isFile(manual)) {
    const dir = path.dirname(manual)
    return {
      available: true,
      exe: manual,
      variant: 'manual',
      version: readRuntimeVersion(dir),
      dir,
      source: 'manual',
      installedVariants,
    }
  }

  if (installedVariants.length > 0) {
    const top = installedVariants[0]
    return {
      available: true,
      exe: top.exe,
      variant: top.variant,
      version: top.version,
      dir: top.dir,
      source: 'managed',
      installedVariants,
    }
  }

  return {
    available: false,
    exe: '',
    variant: '',
    version: '',
    dir: '',
    source: '',
    installedVariants: [],
  }
}

/** 从 Release assets 列表中按变体匹配 Windows zip 资产 */
export function matchSdReleaseAssets(assets = []) {
  const list = Array.isArray(assets) ? assets : []
  const matched = {}
  let cudart = null
  for (const a of list) {
    const name = String((a && a.name) || '')
    const url = String((a && a.browser_download_url) || '')
    const size = Number((a && a.size) || 0)
    const digM = /^sha256:([0-9a-f]{64})$/i.exec(String((a && a.digest) || '').trim())
    const sha256 = digM ? digM[1].toLowerCase() : ''
    if (!name || !url) continue
    if (!cudart && CUDART_PATTERN.test(name)) {
      cudart = { name, url, size, ...(sha256 ? { sha256 } : {}) }
    }
    for (const variant of SD_VARIANTS) {
      if (matched[variant]) continue
      if (ASSET_PATTERNS[variant].test(name)) {
        matched[variant] = { name, url, size, ...(sha256 ? { sha256 } : {}) }
      }
    }
  }
  if (matched['sd-cpp-cuda'] && cudart) {
    matched['sd-cpp-cuda'].cudart = cudart
  }
  return matched
}

async function fetchReleaseUrl(url, init = {}, opts = {}) {
  if (typeof opts.fetchImpl === 'function') {
    return opts.fetchImpl(url, init)
  }
  assertSafeRemoteUrl(url, { allowLoopbackForTest: opts.allowLoopbackForTest === true })
  return fetchSafeUrl(url, init, {
    allowLoopbackForTest: opts.allowLoopbackForTest === true,
    maxRedirects: 5,
  })
}

async function verifyAssetSha256(filePath, expectedSha256, label) {
  const want = String(expectedSha256 || '').trim().toLowerCase()
  if (!want) return
  if (!/^[a-f0-9]{64}$/.test(want)) throw new Error(`${label} 的 sha256 格式不合法，拒绝安装`)
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(filePath), hash)
  const got = hash.digest('hex').toLowerCase()
  if (got !== want) {
    try { fs.rmSync(filePath, { force: true }) } catch { /* ignore */ }
    throw new Error(`${label} SHA-256 校验失败（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
  }
}

/**
 * 查询 leejet/stable-diffusion.cpp 最新正式版。
 * 失败不抛异常，返回 `{ ok: false, ... }`。
 */
export async function fetchSdLatest(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000
  const checkedAt = Date.now()
  const candidates = githubMirrorCandidates(SD_LATEST_API, opts.mirror || '')
  let lastError = null

  for (const url of candidates) {
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
      const res = await fetchReleaseUrl(url, {
        headers: { 'user-agent': 'dsh-npu', accept: 'application/vnd.github+json' },
        signal,
      }, opts)
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'no-response'))
      const data = await res.json()
      const tag = String((data && (data.tag_name || data.name)) || '').trim()
      if (!tag) throw new Error('Release 缺少 tag_name')
      const assets = matchSdReleaseAssets(data && data.assets)
      return {
        ok: true,
        latest: tag,
        tag,
        assets,
        page: SD_RELEASE_PAGE,
        checkedAt,
        source: url,
      }
    } catch (e) {
      lastError = e
    }
  }

  return {
    ok: false,
    latest: '',
    tag: '',
    assets: {},
    page: SD_RELEASE_PAGE,
    checkedAt,
    error: String((lastError && lastError.message) || lastError || '检查失败'),
  }
}

function isDirectGithubUrl(raw) {
  try {
    const h = new URL(String(raw || '')).hostname.toLowerCase()
    return h === 'github.com' || h.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

async function downloadZipWithMirrors(asset, destZip, opts = {}) {
  const mirror = opts.mirror || ''
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const phaseLabel = opts.phaseLabel || `正在下载 ${asset.name}`
  const candidates = githubMirrorCandidates(asset.url, mirror)
  if (!candidates.includes(asset.url)) candidates.push(asset.url)
  let lastErr = null

  if (!asset.sha256 && opts.allowMissingSha !== true && opts.requireSha256 === true) {
    throw new Error(`${asset.name} 缺少 SHA-256 校验值，拒绝安装`)
  }

  for (const url of candidates) {
    if (!asset.sha256 && opts.allowMissingSha !== true && !isDirectGithubUrl(url)
      && opts.allowLoopbackForTest !== true && typeof opts.fetchImpl !== 'function') {
      log(`[sd-install] ${asset.name} 缺少 SHA-256 校验值，跳过第三方镜像：${url}`)
      if (!lastErr) lastErr = new Error(`${asset.name} 缺少 SHA-256 校验值，已跳过未校验镜像`)
      continue
    }
    try {
      log(`[sd-install] 下载：${url}`)
      onProgress({ phase: 'downloading', phaseLabel, percent: 0, got: 0, total: asset.size || 0, line: url })
      const res = await fetchReleaseUrl(url, {
        headers: { 'user-agent': 'dsh-npu' },
        signal: AbortSignal.timeout(Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15 * 60 * 1000),
      }, opts)
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'no-response'} ${url}`)
      const total = Number(res.headers && res.headers.get && res.headers.get('content-length')) || Number(asset.size) || 0
      fs.mkdirSync(path.dirname(destZip), { recursive: true })
      let got = 0
      let lastReport = 0
      let lastSpeedTs = Date.now()
      let lastSpeedGot = 0
      let speed = 0
      if (res.body && typeof res.body.getReader === 'function') {
        const outStream = fs.createWriteStream(destZip)
        const nodeReadable = Readable.fromWeb(res.body)
        nodeReadable.on('data', (chunk) => {
          got += chunk.length
          const now = Date.now()
          if (now - lastReport >= 250 || (total > 0 && got >= total)) {
            const dt = (now - lastSpeedTs) / 1000
            if (dt >= 0.4) {
              speed = Math.max(0, Math.round((got - lastSpeedGot) / dt))
              lastSpeedTs = now
              lastSpeedGot = got
            }
            lastReport = now
            const percent = total > 0 ? Math.min(99, Math.round((got / total) * 100)) : null
            onProgress({ phase: 'downloading', phaseLabel, percent, got, total, speed, line: '' })
          }
        })
        await pipeline(nodeReadable, outStream)
      } else {
        const buf = Buffer.from(await res.arrayBuffer())
        fs.writeFileSync(destZip, buf)
        got = buf.length
      }
      if (!got) throw new Error('下载到空文件')
      if (asset.size > 0) assertDownloadBytes(got, asset.size, asset.name)
      if (asset.sha256) await verifyAssetSha256(destZip, asset.sha256, asset.name)
      onProgress({ phase: 'downloading', phaseLabel, percent: 100, got, total: total || got, speed: 0, line: '' })
      return got
    } catch (e) {
      lastErr = e
      try { fs.rmSync(destZip, { force: true }) } catch { /* ignore */ }
      log(`[sd-install] 下载失败（${url}）：${(e && e.message) || e}`)
    }
  }
  throw new Error(`下载 ${asset.name} 失败：${(lastErr && lastErr.message) || lastErr}`)
}

function extractArchive(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true })
    execFile(resolveTarBin(), ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (err) => {
      if (err) return reject(new Error('解压失败：' + ((err && err.message) || err)))
      resolve()
    })
  })
}

/**
 * 安装或更新指定变体的 stable-diffusion.cpp 到 `<dataRoot>/runtimes/sd-<variant>`。
 */
export async function installSdCpp(variant, opts = {}) {
  const v = String(variant || '').trim()
  if (!SD_VARIANTS.includes(v)) {
    throw new Error(`未知 stable-diffusion.cpp 变体：${v || '(空)'}`)
  }
  const dataRoot = String(opts.dataRoot || '').trim()
  if (!dataRoot) throw new Error('缺数据根 dataRoot，拒绝安装 stable-diffusion.cpp')
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const rtRoot = runtimesDir(dataRoot)
  const targetDir = assertInsideDir(rtRoot, managedRuntimeDir(dataRoot, v), 'sd-cpp 安装目录')

  return withInstallLock(`${rtRoot}:sd-cpp:${v}`, async () => {
    onProgress({ phase: 'checking', phaseLabel: '正在查询最新版本…', percent: null, line: SD_REPO })
    const latest = await fetchSdLatest({
      fetchImpl: opts.fetchImpl,
      mirror: opts.mirror || '',
      timeoutMs: opts.timeoutMs,
    })
    if (!latest.ok) throw new Error(`查询 stable-diffusion.cpp 最新版本失败：${latest.error || '未知错误'}`)
    const asset = latest.assets && latest.assets[v]
    if (!asset || !asset.url) {
      throw new Error(`Release ${latest.tag} 未提供 ${v} 对应的 Windows 预编译包`)
    }

    const tmpRoot = path.join(rtRoot, `.sd-install-${v}-${Date.now()}`)
    const stagingDir = path.join(tmpRoot, 'staging')
    const mainZip = assertInsideDir(tmpRoot, path.join(tmpRoot, path.basename(String(asset.name || 'sd.zip'))), 'sd-cpp 下载包路径')
    fs.mkdirSync(stagingDir, { recursive: true })

    try {
      await downloadZipWithMirrors(asset, mainZip, {
        ...opts,
        phaseLabel: `正在下载 ${asset.name}`,
      })

      onProgress({ phase: 'extracting', phaseLabel: '正在校验并解压主包…', percent: null, line: asset.name })
      await assertSafeArchiveFile(mainZip, asset.name)
      await extractArchive(mainZip, stagingDir)

      if (v === 'sd-cpp-cuda' && asset.cudart && asset.cudart.url) {
        const cudartZip = assertInsideDir(tmpRoot, path.join(tmpRoot, path.basename(String(asset.cudart.name || 'cudart.zip'))), 'sd-cpp cudart 下载包路径')
        await downloadZipWithMirrors(asset.cudart, cudartZip, {
          ...opts,
          phaseLabel: `正在下载 CUDA 运行库 ${asset.cudart.name}`,
        })
        onProgress({ phase: 'extracting', phaseLabel: '正在校验并解压 CUDA 运行库…', percent: null, line: asset.cudart.name })
        await assertSafeArchiveFile(cudartZip, asset.cudart.name)
        await extractArchive(cudartZip, stagingDir)
      }

      const stagingExe = findSdExeInDir(stagingDir)
      if (!stagingExe) {
        throw new Error(`解压后未找到 sd-cli.exe 或 sd.exe（${asset.name}）`)
      }

      onProgress({ phase: 'installing', phaseLabel: '正在写入运行时目录…', percent: 98, line: targetDir })
      const backupDir = fs.existsSync(targetDir) ? `${targetDir}.bak-${Date.now()}` : ''
      if (backupDir) {
        assertInsideDir(rtRoot, backupDir, 'sd-cpp 备份目录')
        fs.renameSync(targetDir, backupDir)
      }
      try {
        fs.renameSync(stagingDir, targetDir)
        writeRuntimeVersion(targetDir, latest.tag)
        if (backupDir) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch { /* ignore */ }
        }
      } catch (swapErr) {
        if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
          try { fs.renameSync(backupDir, targetDir) } catch { /* ignore */ }
        }
        throw swapErr
      }

      const exe = findSdExeInDir(targetDir)
      log(`[sd-install] ${v} 已安装到 ${targetDir}（版本 ${latest.tag}）`)
      return {
        ok: true,
        variant: v,
        version: latest.tag,
        dir: targetDir,
        exe,
      }
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
}

/**
 * 删除已安装的指定变体目录。
 */
export function removeSdCpp(dataRoot, variant) {
  const v = String(variant || '').trim()
  if (!SD_VARIANTS.includes(v)) throw new Error(`未知 stable-diffusion.cpp 变体：${v || '(空)'}`)
  const root = String(dataRoot || '').trim()
  if (!root) throw new Error('缺数据根 dataRoot')
  const rtRoot = runtimesDir(root)
  if (isInstallLocked(`${rtRoot}:sd-cpp:${v}`)) throw installInProgressError(`stable-diffusion.cpp (${v})`)
  const targetDir = assertInsideDir(rtRoot, managedRuntimeDir(root, v), 'sd-cpp 删除目录')
  if (!fs.existsSync(targetDir)) return { ok: true, removed: false, variant: v, dir: targetDir }
  fs.rmSync(targetDir, { recursive: true, force: true })
  return { ok: true, removed: true, variant: v, dir: targetDir }
}
