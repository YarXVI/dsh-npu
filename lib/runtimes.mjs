/**
 * 运行时管理：插件自己把后端二进制下载、校验、解压到自己的目录。
 *
 * 为什么要自己做：
 *   - 不依赖用户装 Ollama / LM Studio，也不要求用户手动放 exe；
 *   - 版本由插件锁定，出问题能对齐；
 *   - 解压后目录结构固定，spawn 时不用猜路径。
 *
 * 解压用系统自带的 tar（Win10+ 的 bsdtar 能解 zip），不引第三方依赖。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { assertSafeRemoteUrl } from './mirrors.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { withInstallLock } from './install-lock.mjs'
import { RUNTIME_DIR_NAMES, runtimeDirName, runtimeDir, runtimesDir } from './paths.mjs'

export const LLAMA_DOWNLOAD_BASE = 'https://github.com/ggml-org/llama.cpp/releases/download'
const GITHUB = LLAMA_DOWNLOAD_BASE

/**
 * 已锁定的运行时清单（**兜底**用）。
 *
 * 正常安装走 lib/latest-install.mjs：先解析官方 Release 的最新版，装不上才回退到这里
 * 登记的版本。所以这里的版本号不是「用户一定会装到的版本」，只是「离线时至少能装上这个」。
 * sha256 用于校验下载完整性；换版本时三个字段一起改。
 * b11871 是 2026-10 实测可用的版本（Vulkan 包在本机 AMD 8060S 上跑通）。
 */
export const LLAMACPP_BUILD = 'b11871'

/** llama.cpp 各后端的 zip 变体名（与 GitHub Release 里的文件名片段一致） */
export const VARIANTS = {
  'llamacpp-vulkan': 'vulkan',
  'llamacpp-rocm': 'rocm-10.0',
  'llamacpp-cuda': 'cuda-12.4',
}

/** 某个 id + 构建号对应的主包文件名 */
export function fileNameFor(id, build = LLAMACPP_BUILD) {
  const variant = Object.hasOwn(VARIANTS, id) ? VARIANTS[id] : undefined
  if (!variant) throw new Error('未知运行时: ' + id)
  return `llama-${build}-bin-win-${variant}-x64.zip`
}

export const RUNTIMES = {
  'llamacpp-vulkan': {
    id: 'llamacpp-vulkan',
    kind: 'llamacpp',
    label: 'llama.cpp · Vulkan',
    note: 'AMD / Intel / NVIDIA 通吃，装它最稳',
    variant: VARIANTS['llamacpp-vulkan'],
    file: `llama-${LLAMACPP_BUILD}-bin-win-vulkan-x64.zip`,
    sizeMB: 35,
    sha256: '34a0366b9d9d22d09a58dd2958570f2549568067f3f15de771fc1909e888dd80',
    exe: 'llama-server.exe',
    // Vulkan 版是自包含的，不需要额外的运行库
    needs: [],
  },
  'llamacpp-cuda': {
    id: 'llamacpp-cuda',
    kind: 'llamacpp',
    label: 'llama.cpp · CUDA 12.4',
    note: 'NVIDIA 显卡专用，还要额外下 cudart 包',
    variant: VARIANTS['llamacpp-cuda'],
    file: `llama-${LLAMACPP_BUILD}-bin-win-cuda-12.4-x64.zip`,
    sizeMB: 260,
    sha256: '',
    exe: 'llama-server.exe',
    needs: [`cudart-llama-bin-win-cuda-12.4-x64.zip`],
    sizeNote: '合计约 630 MB',
  },
  'llamacpp-rocm': {
    id: 'llamacpp-rocm',
    kind: 'llamacpp',
    label: 'llama.cpp · ROCm 10.0',
    note: 'AMD 显卡（独显支持较好，核显常常识别不到）',
    variant: VARIANTS['llamacpp-rocm'],
    file: `llama-${LLAMACPP_BUILD}-bin-win-rocm-10.0-x64.zip`,
    sizeMB: 252,
    sha256: '',
    exe: 'llama-server.exe',
    needs: [],
  },
}

/**
 * @param {string} id 运行时 id
 * @param {string} [baseUrl] 下载源前缀；默认 GitHub。给镜像站或测试用
 * @param {string} [build] 构建号；默认清单里锁定的那个
 */
export function urlOf(id, baseUrl, build = LLAMACPP_BUILD) {
  const r = RUNTIMES[id]
  if (!r) throw new Error('未知运行时: ' + id)
  if (r.external || !r.file) throw new Error(`${id} 是外挂运行时，需要用户自己准备`)
  const base = baseUrl || GITHUB
  const tag = String(build || LLAMACPP_BUILD)
  return `${base.replace(/\/+$/, '')}/${tag}/${fileNameFor(id, tag)}`
}

export function extrasDir(root, id) {
  const r = RUNTIMES[id]
  const folder = (r && r.folder) || id
  return path.join(root, '..', 'extras', folder)
}

/**
 * 固定目录名（一个框架一个文件夹）统一由 `lib/paths.mjs` 定义；这里 re-export 兼容调用方。
 * `runtimeDir(root, id)` 的第一个参数是 runtimes 根目录（如 `<dataRoot>/runtimes`）。
 */
export { RUNTIME_DIR_NAMES, runtimeDirName, runtimeDir } from './paths.mjs'

/** 目录里记录的构建号（`b12100`）；没有 `.version` 返回 '' */
export function readRuntimeVersion(dir) {
  try { return String(fs.readFileSync(path.join(dir, '.version'), 'utf8')).trim() } catch { return '' }
}

/** 写构建号（安装/更新成功后调用；写失败不影响功能） */
export function writeRuntimeVersion(dir, build) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.version'), String(build || '').trim() + '\n')
  } catch { /* ignore */ }
}

/** 目录名 → 构建号（`llamacpp-vulkan-b12029` → `b12029`），不是该 id 的安装目录就返回 '' */
export function buildOfDirName(id, name) {
  const re = new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-b(\\d+)$')
  const m = re.exec(String(name || ''))
  return m ? 'b' + m[1] : ''
}

/** 某个 id 下所有已安装的构建目录（按构建号从新到旧） */
export function installedBuilds(root, id) {
  const found = []
  try {
    for (const name of fs.readdirSync(root)) {
      const build = buildOfDirName(id, name)
      if (build) found.push({ dir: path.join(root, name), build: Number(build.slice(1)) })
    }
  } catch { /* 目录不存在 */ }
  found.sort((a, b) => b.build - a.build)
  return found.map((x) => path.basename(x.dir))
}

/* ------------------------------------------------ 路径 / 解压 / 体积边界 */

const pathKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))

/**
 * 断言 target 位于 rootDir 之内（`path.resolve` 前缀校验）。
 * 审计 R-13：`removeRuntime` 是全插件唯一的参数化递归删除，删除前必须过这一关。
 * @returns {string} resolve 后的绝对路径
 */
export function assertInsideDir(rootDir, target, label = '目标路径') {
  if (!String(rootDir || '').trim()) throw new Error(`${label}：根目录为空，拒绝操作`)
  if (!String(target || '').trim()) throw new Error(`${label}：目标路径为空，拒绝操作`)
  const root = pathKey(rootDir)
  const t = pathKey(target)
  if (t === root) throw new Error(`${label}不能是根目录本身：${target}`)
  if (!t.startsWith(root + path.sep)) throw new Error(`${label}不在根目录内，拒绝操作：${target}`)
  return path.resolve(target)
}

/** 运行时根目录本身不能被解析成盘符根 / 用户主目录（避免 dataRoot 被写坏后递归删盘） */
function assertSafeRuntimeRoot(root) {
  const resolved = path.resolve(String(root || ''))
  if (!String(root || '').trim()) throw new Error('缺运行时根目录')
  if (resolved === path.parse(resolved).root) throw new Error('运行时根目录不能是盘符根：' + resolved)
  const home = String(process.env.USERPROFILE || process.env.HOME || '').trim()
  if (home && path.resolve(home) === resolved) throw new Error('运行时根目录不能是用户主目录：' + resolved)
  return resolved
}

/**
 * 字节级体积校验（审计 P2）。
 *
 * 为什么还需要一个字节版：GitHub Release 的 `asset.size` 是**精确字节数**，
 * 比清单里的 `sizeMB` 可靠（MB 是四舍五入的，±5% 只是兜底）。
 * 附加包（cudart）没有 sha256 时，这是**唯一**能真正校验的一层——
 * 以前只打一句「已按体积粗校验」却一行校验代码都没有，日志等于在说谎。
 * @returns {true}
 */
export function assertDownloadBytes(bytes, expectedBytes, label = '下载包') {
  const expected = Number(expectedBytes || 0)
  if (!(expected > 0)) return true
  const got = Number(bytes || 0)
  if (got !== expected) throw new Error(`${label} 体积异常：期望 ${expected} 字节，实际 ${got} 字节`)
  return true
}

/**
 * 体积粗校验：没有 sha256 的附加包至少按清单里的 sizeMB 校验（±5%）。
 * @returns {true}
 */
export function assertDownloadSize(bytes, sizeMB, tolerance = 0.05) {
  const expected = Number(sizeMB || 0) * 1024 * 1024
  if (!(expected > 0)) return true
  const got = Number(bytes || 0)
  if (got < expected * (1 - tolerance) || got > expected * (1 + tolerance)) {
    throw new Error(`下载体积异常：期望约 ${Number(sizeMB).toFixed(1)} MB（±${Math.round(tolerance * 100)}%），实际 ${(got / 1048576).toFixed(1)} MB`)
  }
  return true
}

/**
 * 校验解压包条目**名字**（`tar -tf` 的每行，或直接传条目数组）：
 * 拒绝绝对路径、盘符路径、UNC 路径、以及含 `..` 段的条目。
 *
 * ⚠️ **这只是半条防线**：`tar -tf` 只给名字，**丢了条目类型**，
 * 所以符号链接/硬链接条目会被它放过（实测可写穿解压目录，审计 P0-1）。
 * 真正的完整性校验必须走 `assertSafeArchiveFile(zip)`（内部再调
 * `assertNoArchiveLinks` 读 `tar -tvf` 的类型列）。
 *
 * 1.9.73 起这个函数**不再被任何生产路径直接调用**（untar/unzip 都改成走
 * assertSafeArchiveFile）。保留导出只为兼容旧调用方，并在 §dev 上加了一条
 * 程序化告警：直接调用它 = 少了链接校验那一半。
 *
 * @param {string[]|string} entries
 * @deprecated 请改用 `assertSafeArchiveFile(zip, label)`
 */
export function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe')
    try { if (fs.existsSync(sysTar)) return sysTar } catch { /* fallback */ }
  }
  return 'tar'
}

export function assertSafeArchiveEntries(entries, label = '解压包') {
  const list = Array.isArray(entries) ? entries : String(entries == null ? '' : entries).split(/\r?\n/)
  for (const item of list) {
    const raw = String(item == null ? '' : item).trim()
    if (!raw) continue
    if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error(`${label}含控制字符条目，拒绝解压：${raw.slice(0, 200)}`)
    let entry = raw
    while (/^\.[\\/]/.test(entry)) entry = entry.slice(2)
    if (!entry || entry === '.') continue
    if (entry.includes(':')) throw new Error(`${label}含盘符或流路径条目，拒绝解压：${raw.slice(0, 200)}`)
    if (/^[\\/]/.test(entry)) throw new Error(`${label}含绝对路径条目，拒绝解压：${raw.slice(0, 200)}`)
    const segments = entry.split(/[\\/]+/).filter(Boolean)
    if (segments.some((s) => s === '..')) throw new Error(`${label}含 .. 穿越条目，拒绝解压：${raw.slice(0, 200)}`)
  }
  return true
}

/** 列出解压包条目（不解压） */
function listArchiveEntries(zip) {
  return new Promise((resolve, reject) => {
    execFile(resolveTarBin(), ['-tf', zip], { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error('读取解压包条目失败：' + ((err && err.message) || err)))
      resolve(String(stdout || '').split(/\r?\n/).map((s) => s.replace(/\r$/, '')).filter(Boolean))
    })
  })
}

/**
 * 列出解压包的**长格式**条目（`tar -tvf`，不解压）。
 *
 * 为什么不复用 `tar -tf` 的输出：那个只给名字，**丢了条目类型**，
 * 于是符号链接/硬链接条目被当成普通条目放过（审计 P0-1）。
 * 这里只取类型字符（行首），不解析名字部分 —— 各版本 tar 的日期/属主字段格式不同
 * （本机是 bsdtar：`lrw-rw-rw-  0 0 0 0 Nov 08 17:38 escape -> ../../outside`，
 * GNU tar 是 `lrwxrwxrwx user/group ...`），解析名字很容易出错，而类型字符
 * 在所有实现里都稳定在行首第一列。
 */
function listArchiveVerbose(zip) {
  return new Promise((resolve, reject) => {
    execFile(resolveTarBin(), ['-tvf', zip], { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error('读取解压包条目失败：' + ((err && err.message) || err)))
      resolve(String(stdout || '').split(/\r?\n/).map((s) => s.replace(/\r$/, '')).filter((s) => s.trim()))
    })
  })
}

/**
 * 拒绝包内的**符号链接（l）与硬链接（h）**条目（审计 P0-1）。
 *
 * 为什么只校验名字不够：条目名完全合法（如 `flux/escape -> ../../outside`），
 * 但 bsdtar 会照条目建出这个链接；之后同包里的 `flux/escape/PWNED.txt`
 * 就会被写到解压目录**之外**（本机实测成立）。链接没法用「名字规范化」挡住，
 * 只能看条目类型。llama.cpp / FLM 的官方包全是普通文件与目录，拒绝链接不会误伤正常安装。
 * @param {string[]|string} lines `tar -tvf` 的每行（或整段文本）
 */
export function assertNoArchiveLinks(lines, label = '解压包') {
  const list = Array.isArray(lines) ? lines : String(lines == null ? '' : lines).split(/\r?\n/)
  for (const item of list) {
    const raw = String(item == null ? '' : item).trim()
    if (!raw) continue
    const type = raw[0]
    if (type === 'l' || type === 'h') {
      const kind = type === 'l' ? '符号链接' : '硬链接'
      throw new Error(`${label}含${kind}条目，拒绝解压（链接可把后续条目写到解压目录之外）：${raw.slice(0, 200)}`)
    }
    if (type !== '-' && type !== 'd') {
      throw new Error(`${label}含特殊文件条目（类型 ${type}），拒绝解压：${raw.slice(0, 200)}`)
    }
  }
  return true
}

/** 解压前先列条目再校验（zip-slip / tar-slip 防护） */
export async function assertSafeArchiveFile(zip, label = '解压包') {
  const entries = await listArchiveEntries(zip)
  if (!entries.length) throw new Error(`${label}是空包，拒绝解压`)
  assertSafeArchiveEntries(entries, label)
  // 审计 P0-1：名字合法不代表条目安全 —— 符号链接/硬链接条目照样能把后续条目
  // 写到解压目录外。名字仍用 `-tf`（干净、无需解析），类型用 `-tvf`（只看行首字符）。
  assertNoArchiveLinks(await listArchiveVerbose(zip), label)
  return entries
}

/**
 * 已经装好了吗（exe 存在）。
 *
 * 1.9.79：**固定目录优先**（`runtimes/llama-cuda/llama-server.exe`）；找不到再扫旧布局
 * 的 `<id>-bXXXXX`（取最新），这样「更新后还没迁移」的机器不会突然变成「未安装」。
 */
export function installed(root, id) {
  const r = RUNTIMES[id]
  if (!r) return null
  if (r.external) {
    const exe = path.join(extrasDir(root, id), r.exe)
    return fs.existsSync(exe) ? exe : null
  }
  const fixedExe = path.join(runtimeDir(root, id), r.exe)
  if (fs.existsSync(fixedExe)) {
    /**
     * 第四轮 R4-UPDATE-03：带附加包（CUDA 的 cudart）的运行时，只有主包与全部附加包
     * 都解压成功才写 `.version`。固定目录里只有主包 exe、没有 `.version` = 半截安装，
     * 不能算已安装——否则安装失败后再次调用会被 early return 当成功返回（缺 dll 起不来）。
     */
    const hasNeeds = Array.isArray(r.needs) && r.needs.length > 0
    if (!hasNeeds || fs.existsSync(path.join(runtimeDir(root, id), '.version'))) return fixedExe
  }
  for (const name of installedBuilds(root, id)) {
    const exe = path.join(root, name, r.exe)
    if (fs.existsSync(exe)) return exe
  }
  return null
}

/**
 * 把旧布局（`llamacpp-cuda-b12100` 这种「一版一目录」）整理成固定目录。
 *
 * 规则（幂等，可以在每次启动时调）：
 *   - 固定目录已经有 exe → 把残留的旧目录全删掉；
 *   - 固定目录没有 → 把**最新**的旧目录 rename 成固定名，写 `.version`，其余旧目录删掉；
 *   - 任何一步失败（多半是 exe 正在被占用）只记日志，绝不影响启动。
 *
 * 为什么必须做：旧布局每更新一次就多一个目录，本机攒了 `-b11871`/`-b12100`/
 * `-b12182.staging-*`，用户既不知道哪个在用，也不敢删。固定目录之后「一个框架一个
 * 文件夹」，版本写在里面的 `.version`。
 */
export function migrateRuntimeLayout(root, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const moved = []
  const removed = []
  const failed = []
  if (!root) return { moved, removed, failed }
  /**
   * 第三轮 storage：配置里 `runtimePaths` / `llamaExe` 显式指向的旧命目录不能被迁移清理删掉。
   * 用户可能刻意用某个低号但兼容当前驱动的构建（测试机 rocm-b1367 能识别 GPU，而高号不能）。
   */
  const protectedDirs = new Set()
  for (const raw of (Array.isArray(opts.keep) ? opts.keep : (opts.keep ? [opts.keep] : []))) {
    const s = String(raw || '').trim()
    if (!s) continue
    try {
      const resolved = path.resolve(s)
      const dir = /\.[a-z0-9]+$/i.test(path.basename(resolved)) ? path.dirname(resolved) : resolved
      protectedDirs.add(pathKey(dir))
    } catch { /* ignore */ }
  }
  for (const id of Object.keys(RUNTIMES)) {
    const r = RUNTIMES[id]
    if (!r || r.external) continue
    const target = runtimeDir(root, id)
    const targetExe = path.join(target, r.exe)
    const builds = installedBuilds(root, id)
    const buildInfos = builds.map((name) => {
      const full = path.join(root, name)
      return { name, full, isProtected: protectedDirs.has(pathKey(full)) }
    })
    const protectedBuild = buildInfos.find((b) => b.isProtected)
    const hasFixed = fs.existsSync(targetExe)
    if (!hasFixed && !builds.length) continue
    try {
      let chosenName = ''
      if (!hasFixed) {
        // 若有显式配置指向的旧构建，优先把它迁到固定目录（保持用户选择，而不是取最大构建号）
        chosenName = (protectedBuild || buildInfos[0]).name
        const bestName = chosenName
        const best = path.join(root, bestName)
        assertInsideDir(root, best, '旧运行时目录')
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true })
        fs.renameSync(best, target)
        writeRuntimeVersion(target, buildOfDirName(id, bestName))
        moved.push(id + ' ← ' + bestName)
      }
      // 迁移完（或本来就已就位）→ 清掉所有残留的旧命名目录
      for (const info of buildInfos) {
        const { name, full } = info
        if (name === chosenName) continue
        // runtimePaths / llamaExe 显式保留的目录绝不删除（固定目录已存在时它们仍可被配置优先使用）
        if (info.isProtected) continue
        if (pathKey(full) === pathKey(target)) continue
        try {
          assertInsideDir(root, full, '旧运行时目录')
          fs.rmSync(full, { recursive: true, force: true })
          removed.push(name)
        } catch (e) { failed.push(name + '：' + ((e && e.message) || e)) }
      }
    } catch (e) {
      failed.push(id + '：' + ((e && e.message) || e))
    }
  }
  /**
   * 顺带清掉**失败安装的残留**：`<id>-bXXXXX.staging-<ts>` / `.old-<ts>` / `.leftover`。
   * 这些目录 `installedBuilds()` 的正则不认（后缀不是纯 `-b<号>`），不主动清就会一直躺着。
   */
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/\.(staging|old)-\d+$|\.leftover$/i.test(name)) continue
      const full = path.join(root, name)
      try {
        assertInsideDir(root, full, '残留目录')
        fs.rmSync(full, { recursive: true, force: true })
        removed.push(name)
      } catch (e) { failed.push(name + '：' + ((e && e.message) || e)) }
    }
  } catch { /* 根目录读不了就算了 */ }
  if (moved.length) log('运行时目录已整理：' + moved.join('、'))
  if (removed.length) log('已删除旧运行时目录：' + removed.join('、'))
  if (failed.length) log('运行时目录整理未完成（可能被占用，重启后可再试）：' + failed.join('、'))
  return { moved, removed, failed }
}

function fetchToFile(url, dest, onProgress, opts = {}) {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part'
    const out = fs.createWriteStream(tmp)
    let received = 0
    let total = 0
    let reader = null
    let settled = false
    let ending = false
    const ctl = new AbortController()
    const idleMs = Number(opts.idleTimeoutMs) > 0 ? Number(opts.idleTimeoutMs) : 90000
    let idleTimer = null
    const clearIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    }
    const armIdle = () => {
      clearIdle()
      idleTimer = setTimeout(() => {
        try { ctl.abort() } catch { /* ignore */ }
        fail(new Error(`下载超时（超过 ${Math.round(idleMs / 1000)} 秒无数据）：${url}`))
      }, idleMs)
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref()
    }

    /**
     * 审计 R2-04：WriteStream 必须挂 error 监听。旧实现只靠 fetch 链调用 done()，
     * 遇到磁盘满/权限/`.part` 被目录占用时 'error' 事件无人接管 → unhandled error
     * 直接终止 DSH 宿主进程（即使宿主挂了 uncaughtException，Promise 也不会 settle）。
     */
    const fail = (err) => {
      if (settled) return
      settled = true
      clearIdle()
      try { reader?.cancel?.().catch(() => {}) } catch { /* ignore */ }
      try { out.destroy() } catch { /* ignore */ }
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    const done = (err) => {
      if (settled || ending) { if (err) fail(err); return }
      if (err) return fail(err)
      clearIdle()
      ending = true
      // 等 WriteStream close（fd 释放）后再 rename；Windows 上打开着句柄重命名会失败。
      out.once('close', () => {
        if (settled) return
        settled = true
        try {
          fs.renameSync(tmp, dest)
          resolve({ bytes: received, total })
        } catch (e) {
          try { fs.unlinkSync(tmp) } catch { /* ignore */ }
          reject(e)
        }
      })
      out.end()
    }
    out.on('error', fail)

    // Node 18+ 自带 fetch，用流式写盘避免把几百 MB 读进内存；
    // 第三轮 F-07：fetchSafeUrl 逐跳校验重定向 + DNS，不能把 redirect 交给 fetch 自动跟随。
    armIdle()
    fetchSafeUrl(url, { signal: ctl.signal }, opts).then((res) => {
      if (!res.ok) {
        try { res.body?.cancel?.() } catch { /* ignore */ }
        return done(new Error(`下载失败 HTTP ${res.status} ${url}`))
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        return done(new Error(`下载响应体不可读：${url}`))
      }
      total = Number(res.headers.get('content-length') || 0)
      reader = res.body.getReader()
      const pump = () => reader.read().then(({ done: fin, value }) => {
        if (settled || ending) return
        if (fin) {
          if (total > 0 && received !== total) {
            return done(new Error(`下载不完整：期望 ${total} 字节，实际 ${received} 字节`))
          }
          return done(null)
        }
        received += value.length
        armIdle()
        if (onProgress) onProgress(received, total)
        if (!out.write(Buffer.from(value))) { out.once('drain', pump); return }
        pump()
      }).catch(done)
      pump()
    }).catch(done)
  })
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })
}

function untar(zip, dest) {
  return new Promise((resolve, reject) => {
    // 审计 R-06：解压前先列条目，绝对路径 / `..` / 盘符条目一律拒绝（zip-slip）
    assertSafeArchiveFile(zip, '运行时解压包').then(() => {
      fs.mkdirSync(dest, { recursive: true })
      // Windows 10+ 自带 bsdtar，能直接解 zip，省掉 npm 依赖
      execFile(resolveTarBin(), ['-xf', zip, '-C', dest], { windowsHide: true, timeout: 300000 }, (err) => {
        if (err) return reject(new Error('解压失败：' + err.message))
        resolve()
      })
    }).catch(reject)
  })
}

/** 判断测试用的本地假源（仅 http://127.0.0.1 / localhost / [::1]） */
function isLoopbackBase(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || /^127\./.test(host)
  } catch { return false }
}

/**
 * 确保某个运行时可用；缺就下载 + 校验 + 解压。
 * 安全约束（审计 R-05/R-06）：
 *   - 下载 URL 与重定向最终地址过 assertSafeRemoteUrl（默认只允许 https 公网）；
 *   - 主包 sha256 必填必校验，缺失直接拒绝安装（fail-closed）；
 *   - 附加包没有 sha256 时按清单体积 ±5% 粗校验并 log warn；
 *   - 解压前校验条目，防 zip-slip。
 * @returns {Promise<{exe: string, downloaded: boolean}>}
 */
export async function ensureRuntime(id, opts = {}) {
  const r = Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : null
  if (!r) throw new Error('未知运行时: ' + id)
  const root = assertSafeRuntimeRoot(opts.root || runtimesDir(process.cwd()))
  if (opts.dataRoot) assertInsideDir(opts.dataRoot, root, 'runtime 根目录')
  // 第四轮 R4-UPDATE-04：同一运行时目标互斥安装，避免并发写同一目录/zip/解压暂存目录。
  // 锁与 installLlamaUpdate 用同一个 key（运行时目录的绝对路径），保证两个入口一起互斥。
  const lockKey = 'llama:' + path.resolve(runtimeDir(root, id))
  return withInstallLock(lockKey, () => ensureRuntimeUnlocked(id, opts))
}

async function ensureRuntimeUnlocked(id, opts = {}) {
  const r = Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : null
  if (!r) throw new Error('未知运行时: ' + id)
  const root = assertSafeRuntimeRoot(opts.root || runtimesDir(process.cwd()))
  if (opts.dataRoot) assertInsideDir(opts.dataRoot, root, 'runtime 根目录')
  const already = installed(root, id)
  // 第三轮 F-06：安装内置锁定版本/电源重装时允许 force 绕过“有 exe 就返回”，
  // 由调用方判断现有 exe 的版本是否满足要求。
  if (already && opts.force !== true) return { exe: already, downloaded: false }

  if (r.external) {
    throw new Error(r.hint || '这个运行时需要你自己准备')
  }

  // 审计 R-06：主包 sha256 必填必校验，缺失默认 fail-closed 拒绝（下载/建目录之前）。
  // 仅当调用方显式传 allowMissingSha:true（面板对历史无哈希的 cuda/rocm 包）时，
  // 才退化为"按登记体积 ±5% 粗校验 + 明确 warn"。
  const mainSha = String(opts.sha256 || r.sha256 || '').trim().toLowerCase()
  const mainSizeMB = Number(r.sizeMB || 0)
  if (mainSha && !/^[a-f0-9]{64}$/.test(mainSha)) throw new Error(`sha256 格式不合法：${r.file}`)
  if (!mainSha) {
    if (opts.allowMissingSha !== true) {
      throw new Error(`缺少校验和（sha256），拒绝安装 ${r.file}；请在 lib/runtimes.mjs 的 RUNTIMES 里登记该版本的 sha256`)
    }
    if (!(mainSizeMB > 0)) {
      throw new Error(`缺少校验和（sha256）且没有登记体积，拒绝安装 ${r.file}`)
    }
    if (opts.log) opts.log(`⚠ 主包 ${r.file} 未登记 sha256，已按体积（±5%）粗校验；建议在 RUNTIMES 里补登该版本 sha256`)
  }

  const dir = runtimeDir(root, id)
  await fsp.mkdir(dir, { recursive: true })
  /**
   * 第七轮 R7-SVC-02：解压/校验全部在暂存目录完成，确认 exe 与 .version 就绪后才原子替换固定目录；
   * 旧实现直接解压进现有目录，附加包失败会把可运行旧版覆盖成半新半旧，且旧 .version 仍被 installed() 认作已安装。
   * 下载包仍先放固定目录（保持 .part/EISDIR 诊断与旧测试语义），但只有解压产物进 staging。
   */
  const staging = assertInsideDir(root, dir + '.staging-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), '运行时暂存目录')
  await fsp.mkdir(staging, { recursive: true })
  try {
  const base = opts.baseUrl || GITHUB
  const loop = opts.allowLoopbackForTest === true
  const downloads = [r.file, ...(r.needs || [])]
  for (const file of downloads) {
    const isMain = file === r.file
    const url = `${base.replace(/\/+$/, '')}/${LLAMACPP_BUILD}/${file}`
    const dest = path.join(dir, file)
    const expectSha = isMain
      ? mainSha
      : String((opts.needsSha256 && opts.needsSha256[file]) || (r.needsSha256 && r.needsSha256[file]) || '').trim().toLowerCase()
    if (expectSha && !/^[a-f0-9]{64}$/.test(expectSha)) throw new Error(`sha256 格式不合法：${file}`)
    // 出网闸门：默认只允许 https 公网地址（测试可显式放行回环）
    const safeUrl = assertSafeRemoteUrl(url, { allowLoopbackForTest: loop })
    if (!fs.existsSync(dest)) {
      if (opts.log) opts.log(`下载 ${file} …`)
      await fetchToFile(safeUrl.href, dest, opts.onProgress, { allowLoopbackForTest: loop, fetch: opts.fetchImpl || opts.fetch })
    }
    if (expectSha) {
      // 主包/有哈希的包：sha256 必须匹配，避免下到半截或代理返回 HTML
      const got = await sha256File(dest)
      if (got !== expectSha) {
        try { fs.unlinkSync(dest) } catch { /* ignore */ }
        throw new Error(`校验失败：${file} 的 sha256 不匹配（拿到 ${got.slice(0, 12)}…）`)
      }
    } else {
      // 没有 sha256：按登记体积 ±5% 粗校验，并明确 warn（不静默）。
      const sizeMB = isMain
        ? mainSizeMB
        : Number(((opts.needsSizeMB && opts.needsSizeMB[file]) != null
          ? opts.needsSizeMB[file]
          : (r.needsSizeMB && r.needsSizeMB[file])) || 0)
      let bytes = 0
      try { bytes = fs.statSync(dest).size } catch { /* ignore */ }
      try {
        assertDownloadSize(bytes, sizeMB)
      } catch (e) {
        // 审计 P2 配套：体积不符的包必须删掉。否则下次安装看到 dest 已存在就不再下载，
        // 每次都卡在同一处 —— 用户会陷入「怎么重装都没用」。
        try { fs.unlinkSync(dest) } catch { /* ignore */ }
        throw e
      }
      if (opts.log) {
        opts.log(sizeMB > 0
          ? `⚠ ${isMain ? '主包' : '附加包'} ${file} 没有 sha256，已按体积（±5%）粗校验；建议在 RUNTIMES 里补登 sha256`
          : `⚠ ${isMain ? '主包' : '附加包'} ${file} 没有 sha256 也没有登记体积，无法校验完整性（仅警告，请自行确认来源）`)
      }
    }
    try {
      await untar(dest, staging)
    } catch (e) {
      // 第四轮 R4-UPDATE-03：解压/条目校验失败说明缓存的 zip 已损坏（体积粗校验通过≠合法压缩包）。
      // 不删掉它，下次安装看到 dest 已存在就跳过下载，永远卡在同一坏包上；删掉让重试重新下载。
      try { fs.unlinkSync(dest) } catch { /* ignore */ }
      throw e
    }
    // 1.9.0：解压完就把包删掉。以前留在 runtimes/ 里，一次安装就多占 36–647 MB
    // （现网实测残留 llama-b12029…zip 35.8MB + fastflowlm…zip 31.6MB）。
    // 只在解压成功后才删，解压抛错时保留现场便于排查。
    try { fs.unlinkSync(dest) } catch { /* 删不掉不影响安装结果 */ }
  }

  const stagedExe = path.join(staging, r.exe)
  if (!fs.existsSync(stagedExe)) throw new Error(`解压后找不到 ${r.exe}（${staging}）`)
  // 1.9.79：固定目录里记下构建号；只有全部包成功后写进暂存目录，随交换一起生效
  writeRuntimeVersion(staging, LLAMACPP_BUILD)
  const oldDir = dir + '.old-' + Date.now()
  let oldMoved = false
  const restoreOld = () => {
    try {
      if (oldMoved && fs.existsSync(oldDir) && !fs.existsSync(dir)) {
        try { fs.renameSync(oldDir, dir) } catch {
          try { fs.cpSync(oldDir, dir, { recursive: true, force: true }); try { fs.rmSync(oldDir, { recursive: true, force: true }) } catch { /* ignore */ } } catch { /* best effort */ }
        }
      }
    } catch { /* 回滚尽力而为，保留原始错误 */ }
  }
  try {
    fs.renameSync(dir, oldDir)
    oldMoved = true
  } catch (e) {
    throw new Error('运行时目录正在被占用，无法替换旧版本：' + ((e && e.message) || e))
  }
  try {
    fs.renameSync(staging, dir)
  } catch (e) {
    restoreOld()
    throw e
  }
  try { if (fs.existsSync(oldDir)) fs.rmSync(oldDir, { recursive: true, force: true }) } catch { /* 旧版清理失败不影响新安装 */ }
  return { exe: path.join(dir, r.exe), downloaded: true }
  } catch (e) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
    throw e
  }
}

/**
 * 删掉某个运行时的**全部**已安装构建目录（换版本 / 清理磁盘 / 卸载）。
 *
 * 1.9.0 起「安装即最新版」会落到 `llamacpp-<variant>-b<新号>`，而 `installed()` 总是挑
 * 构建号最大的那个；只删锁定版本目录会留下「卸载了但还能被选中」的旧构建，
 * 所以这里按 id 把匹配 `^<id>-b\d+$` 的目录全部清理，同时兼容没有构建号的旧目录名。
 *
 * 审计 R-13：全插件唯一的参数化递归删除，删除前必须
 *   - id 必须在 RUNTIMES 白名单里；
 *   - 每个目标目录必须 resolve 到运行时根目录之内；
 *   - 传了 dataRoot 时，运行时根目录还必须在 dataRoot 之内。
 * @returns {Promise<string[]>} 被删除的目录（绝对路径）
 */
export async function removeRuntime(id, opts = {}) {
  if (!Object.hasOwn(RUNTIMES, id)) throw new Error('未知运行时: ' + id)
  const root = assertSafeRuntimeRoot(opts.root || runtimesDir(process.cwd()))
  if (opts.dataRoot) assertInsideDir(opts.dataRoot, root, 'runtime 根目录')
  const lockKey = 'llama:' + path.resolve(runtimeDir(root, id))
  return withInstallLock(lockKey, async () => {
    const targets = []
    const legacy = assertInsideDir(root, runtimeDir(root, id), '运行时目录')
    if (fs.existsSync(legacy)) targets.push(legacy)
    for (const name of installedBuilds(root, id)) {
      const full = assertInsideDir(root, path.join(root, name), '运行时目录')
      if (!targets.some((t) => pathKey(t) === pathKey(full))) targets.push(full)
    }
    for (const dir of targets) await fsp.rm(dir, { recursive: true, force: true })
    return targets
  })
}
