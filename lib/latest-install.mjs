/**
 * 「安装即最新版」：面板点「安装运行时」时**直接取官方 Release 的最新版**，
 * 而不是先装一个插件内置的旧版本、再让用户在「框架更新」里发现还能更新。
 *
 * 设计约束（跟用户确认过的语义）：
 *   - 能联网 + Release 给了 sha256 → 装最新版（source: 'latest'）；
 *   - 解析不到 / 下载失败 / 没有校验和 → **回退到插件内置的锁定版本**（source: 'pinned'），
 *     并在返回值里带 `fallbackReason`，面板与日志都要写明，不能静默装旧版；
 *   - 两者都失败才抛错；
 *   - 复用 lib/framework-update.mjs 的 Release 解析与安装实现（sha256 必校验、解压防 zip-slip），
 *     不在这里另写一套下载/解压逻辑，避免两条安全路径漂移。
 *
 * 为什么不用 ensureRuntime 装最新版：它按 `lib/runtimes.mjs` 里锁定的构建号拼 URL，
 * 而最新构建号要到运行时才知道；它的 sha256 也在清单里写死。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  LLAMACPP_BUILD,
  LLAMA_DOWNLOAD_BASE,
  RUNTIMES,
  assertInsideDir,
  ensureRuntime,
  installed,
  readRuntimeVersion,
} from './runtimes.mjs'
import {
  compareBuild,
  compareVersions,
  flmRelease,
  installFlmUpdate,
  installLlamaUpdate,
  llamaRelease,
  withMirror,
} from './framework-update.mjs'
import { runtimesDir, runtimeDir } from './paths.mjs'
import { isInstallInProgress } from './install-lock.mjs'

/** FLM 也能「一键装最新版」；llama.cpp 的三种后端各算一个 id */
export const INSTALLABLE = Object.freeze(['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda'])

const isLoopback = (base) => {
  try {
    const host = new URL(String(base || '')).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || /^127\./.test(host)
  } catch { return false }
}

/** 组装失败原因：区分「解析不到最新版」和「解析到了但装不上」，面板要能看懂 */
function reasonOf(prefix, e) {
  const msg = String((e && e.message) || e || '').trim()
  return msg ? `${prefix}：${msg}` : prefix
}

/**
 * 装 llama.cpp 某个后端的最新版，失败回退内置锁定版本。
 *
 * @param {string} id llamacpp-vulkan / llamacpp-rocm / llamacpp-cuda
 * @param {{dataRoot:string, mirror?:string, onProgress?:Function, log?:Function,
 *   allowMissingSha?:boolean, allowLoopbackForTest?:boolean,
 *   resolve?:Function, installLatest?:Function, installPinned?:Function}} opts
 * @returns {Promise<{id:string, exe:string, version:string, source:'latest'|'pinned',
 *   fallbackReason?:string, notes:string[], latest?:{version:string,page:string},
 *   downloaded?:boolean, already?:boolean, sha256?:string}>}
 */
export async function installLatestLlama(id, opts = {}) {
  const r = Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : null
  if (!r) throw new Error('没有这个附加包：' + id)
  const dataRoot = String(opts.dataRoot || '')
  if (!dataRoot) throw new Error('缺数据根，拒绝安装')
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const notes = []
  const resolve = opts.resolve || ((mirror) => llamaRelease(mirror))
  const installLatest = opts.installLatest || installLlamaUpdate
  const ensureImpl = typeof opts.ensureRuntime === 'function' ? opts.ensureRuntime : ensureRuntime
  const installPinned = opts.installPinned || (async (o) => {
    // 第三轮 F-06：ensureRuntime 默认「有 exe 就 already」，不校验版本。这里先看真实构建号：
    // 只有已经达到/超过内置锁定版本才复用；比锁定版旧则带 force 真正重新下载并解压覆盖。
    const have = installedLlamaBuildOf(o.root, id)
    const exe = installed(o.root, id) || ''
    if (exe && have && compareBuild(have, LLAMACPP_BUILD) >= 0) {
      return { exe, downloaded: false, already: true, version: have }
    }
    return ensureImpl(id, { ...o, force: true })
  })
  const root = runtimesDir(dataRoot)
  assertInsideDir(dataRoot, root, 'runtime 根目录')

  // 1) 解析最新 Release（离线/被墙/限流都到这里 fail-soft，不抛给用户）
  let latest = null
  let resolveError = ''
  try {
    const rel = await resolve(opts.mirror || '')
    const asset = rel && rel.assets ? rel.assets[id] : null
    if (rel && rel.build && asset && asset.url) {
      // CUDA 版还要同一 Release 里的 cudart 附加包，否则装完缺 cudart64_*.dll
      const needs = (rel.needs && rel.needs[id]) || {}
      latest = { build: rel.build, asset, needs, page: rel.page, repo: rel.repo || '' }
    }
  } catch (e) {
    resolveError = reasonOf('检查最新版失败', e)
  }

  // 2) 已经是最新版就不重复下（面板「重新安装最新版」也不该白跑 260 MB）
  if (latest) {
    const have = installedLlamaBuildOf(root, id)
    // 审计 P1-9：只有**真的有 exe** 才算已安装。以前只看目录名，一个解压失败留下的
    // `llamacpp-vulkan-b19999`（里面可能只有 readme/半截 dll）就会被当成「已是最新」，
    // 用户点重装什么都不做，且永远修不好。exe 为空时落到下面继续安装。
    const exe = installed(root, id) || ''
    if (have && exe && compareBuild(have, latest.build) >= 0) {
      return { id, exe, version: have, source: 'latest', notes, latest: { version: latest.build, page: latest.page || '' }, downloaded: false, already: true }
    }
  }

  // 3) 装最新版
  let fallbackReason = ''
  if (latest) {
    try {
      const out = await installLatest({
        dataRoot,
        backendId: id,
        build: latest.build,
        asset: latest.asset,
        // CUDA 的 cudart 附加包（没有它 llama-server.exe 起不来）
        needs: latest.needs || {},
        // github.com 那一跳在本机会成片连不通；带 repo 是为了让下载器能用 API 解析对象存储直链
        repo: latest.repo || '',
        mirror: opts.mirror || '',
        onProgress: opts.onProgress,
        log,
        allowLoopbackForTest: opts.allowLoopbackForTest === true,
      })
      log(`已安装 ${r.label} ${latest.build}（官方 Release 最新版）：${out.exe}`)
      return {
        id,
        exe: out.exe,
        version: out.version || latest.build,
        source: 'latest',
        notes,
        latest: { version: latest.build, page: latest.page || '' },
        downloaded: out.downloaded === true,
        already: out.already === true,
        sha256: out.sha256 || '',
      }
    } catch (e) {
      // 第四轮 R4-UPDATE-04：已有同目标安装在进行中时，不能把它当作「最新版失败」
      // 再走 pinned 回退去并发写同一目录；直接把互斥错误交还调用方。
      if (isInstallInProgress(e)) throw e
      fallbackReason = reasonOf(`安装最新版 ${latest.build} 失败`, e)
      log(`⚠ ${fallbackReason}；回退到内置锁定版本 ${LLAMACPP_BUILD}`)
      notes.push(fallbackReason)
    }
  } else {
    fallbackReason = resolveError || '解析不到官方 Release 的最新版（可能离线或镜像不可用）'
    log(`⚠ ${fallbackReason}；回退到内置锁定版本 ${LLAMACPP_BUILD}`)
    notes.push(fallbackReason)
  }

  // 4) 回退：内置锁定版本（离线也能装上）
  const out = await installPinned({
    root,
    dataRoot,
    allowMissingSha: opts.allowMissingSha === true,
    allowLoopbackForTest: opts.allowLoopbackForTest === true,
    // 回退到锁定版本时同样走国内镜像（default gh-proxy；off 才直连）。
    baseUrl: opts.baseUrl || withMirror(LLAMA_DOWNLOAD_BASE, opts.mirror || ''),
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
    log,
    onProgress: opts.onProgress,
  })
  // 以磁盘上真实存在的版本为准；注入的 installPinned 没落盘时才用它返回的 version / 锁定常量。
  const actualVersion = installedLlamaBuildOf(root, id) || String((out && out.version) || '') || LLAMACPP_BUILD
  log(`已安装 ${r.label} ${actualVersion}（内置锁定版本，回退原因：${fallbackReason}）`)
  return {
    id,
    exe: out.exe,
    version: actualVersion,
    source: 'pinned',
    fallbackReason,
    notes,
    latest: latest ? { version: latest.build, page: latest.page || '' } : null,
    downloaded: out.downloaded === true,
    already: out.already === true,
  }
}

/**
 * 这个后端**真正可用**的最高构建号（只看它自己的目录，不跟别的后端混）。
 *
 * 审计 P1-9：判据必须与 `runtimes.mjs` 的 `installed()` 一致 —— 目录里得真有该后端的
 * exe 才算装上。历史 bug：只看目录名取最大号，于是解压失败残留的空壳目录
 * （`llamacpp-vulkan-b19999` 里只有一个 readme）被当成「已是最新版」，
 * 用户点「重新安装」什么都不做，目录永远修不好。
 */
function installedLlamaBuildOf(root, id) {
  const exeName = (RUNTIMES[id] && RUNTIMES[id].exe) || 'llama-server.exe'
  // 1.9.79：固定目录（`runtimes/llama-cuda/` + `.version`）优先
  const fixedDir = runtimeDir(root, id)
  if (fs.existsSync(path.join(fixedDir, exeName))) {
    const v = readRuntimeVersion(fixedDir)
    if (v) return v
  }
  let best = ''
  let names = []
  try { names = fs.readdirSync(root) } catch { return '' }
  const re = new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-b(\\d+)$')
  for (const name of names) {
    const m = re.exec(name)
    if (!m) continue
    if (!fs.existsSync(path.join(root, name, exeName))) continue
    const tag = 'b' + m[1]
    if (!best || compareBuild(tag, best) > 0) best = tag
  }
  return best
}

/**
 * 装 FastFlowLM 最新版。
 *
 * 与 llama.cpp 的区别：插件里**没有**可回退的锁定版本（FLM 官方包一直由用户自己装，
 * 插件以前只提供「自动查找 flm.exe」）。所以回退策略是：
 *   1. 已经有一份可用的 flm.exe（用户自己的或上次装的）→ 直接沿用，source 'existing'；
 *   2. 否则报错，并把「手动下载页」写进消息里。
 * 这样离线又没装过的机器仍然明确知道该干什么，而不是被塞一个并不存在的旧包。
 *
 * @returns {Promise<{id:'flm', exe:string, version:string, source:'latest'|'existing',
 *   fallbackReason?:string, notes:string[], latest?:{version:string,page:string}, downloaded?:boolean}>}
 */
export async function installLatestFlm(opts = {}) {
  const dataRoot = String(opts.dataRoot || '')
  if (!dataRoot) throw new Error('缺数据根，拒绝安装')
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const notes = []
  const resolve = opts.resolve || ((mirror) => flmRelease(mirror))
  const installLatest = opts.installLatest || installFlmUpdate
  const localExe = String(opts.currentExe || '').trim()
  const hasLocal = !!localExe && fs.existsSync(localExe)

  let latest = null
  let resolveError = ''
  try {
    const rel = await resolve(opts.mirror || '')
    if (rel && rel.version && rel.asset && rel.asset.url) latest = rel
  } catch (e) {
    resolveError = reasonOf('检查最新版失败', e)
  }

  // 已经装到最新版（或本机 flm 版本已不低于最新）就不再下一次 31 MB
  if (latest) {
    const have = await localVersion(opts, localExe)
    if (have && compareVersions(have, latest.version) >= 0) {
      return { id: 'flm', exe: localExe, version: have, source: 'latest', notes, latest: { version: latest.version, page: latest.page || '' }, downloaded: false, already: true }
    }
  }

  if (latest) {
    try {
      const out = await installLatest({
        dataRoot,
        asset: latest.asset,
        version: latest.version,
        repo: latest.repo || '',
        mirror: opts.mirror || '',
        onProgress: opts.onProgress,
        allowLoopbackForTest: opts.allowLoopbackForTest === true,
      })
      log(`已安装 FastFlowLM ${out.version || latest.version}（官方 Release 最新版）：${out.exe}`)
      return {
        id: 'flm',
        exe: out.exe,
        version: out.version || latest.version,
        source: 'latest',
        notes,
        latest: { version: latest.version, page: latest.page || '' },
        downloaded: out.downloaded === true,
        already: out.already === true,
        sha256: out.sha256 || '',
      }
    } catch (e) {
      if (isInstallInProgress(e)) throw e
      notes.push(reasonOf('安装最新版 FastFlowLM 失败', e))
      log('⚠ ' + notes[notes.length - 1])
    }
  } else if (resolveError) {
    notes.push(resolveError)
  }

  // 回退：沿用已有的 flm.exe（不假装能装一个不存在的内置版本）
  if (hasLocal) {
    const version = await localVersion(opts, localExe)
    const fallbackReason = notes[0] || '无法联网安装最新版'
    log(`FastFlowLM 未安装新版本，继续使用已有的 flm.exe：${localExe}（原因：${fallbackReason}）`)
    return { id: 'flm', exe: localExe, version: version || '', source: 'existing', fallbackReason, notes, downloaded: false }
  }
  const why = notes[0] || '无法获取 FastFlowLM 官方 Release'
  throw new Error(
    `安装 FastFlowLM 失败：${why}。可以打开 https://github.com/ROCm/FastFlowLM/releases 手动下载 Windows 版，` +
    '解压后在面板里点「自动查找 flm.exe」或直接填路径。',
  )
}

/** 本机 flm 版本：优先用注入的探测函数（测试可注入），否则问 installFlmUpdate 上游的 localFlmVersion */
async function localVersion(opts, exe) {
  if (typeof opts.localVersion === 'function') {
    return String((await opts.localVersion(exe)) || '')
  }
  if (!exe) return ''
  const { localFlmVersion } = await import('./framework-update.mjs')
  return String((await localFlmVersion(exe)) || '')
}

/**
 * 统一入口：`id` 是 flm 走 FLM 分支，其余走 llama.cpp 分支。
 * @param {string} id
 * @param {object} opts 见 installLatestLlama / installLatestFlm
 */
export async function installLatest(id, opts = {}) {
  if (id === 'flm') return installLatestFlm(opts)
  if (Object.prototype.hasOwnProperty.call(RUNTIMES, id)) return installLatestLlama(id, opts)
  throw new Error('没有这个附加包：' + id)
}

/** 面板/日志用的一句话说明（「装了什么、为什么是这一版」） */
export function describeInstallResult(r) {
  if (!r) return ''
  const ver = r.version ? ' ' + r.version : ''
  if (r.source === 'latest') return `已安装最新版${ver}`
  if (r.source === 'existing') return `继续使用已有版本${ver}`
  return `已安装内置锁定版本${ver}（回退：${r.fallbackReason || '无法获取最新版'}）`
}

/** 测试/诊断用：本机是否已经装了某个能跑的最低版本 */
export function hasInstalled(dataRoot, id) {
  if (id === 'flm') return false
  return !!installed(runtimesDir(dataRoot || ''), id)
}

export { isLoopback }
