/**
 * Strata 的安装 / 更新（用户要求：Strata 应该和 llama.cpp 一样，安装操作都在插件面板里）。
 *
 * 为什么可以做成插件管理：
 *   官方 Terminal 的安装脚本 `install.ps1` 支持 `STRATA_DATA_DIR` 环境变量（默认
 *   `%LOCALAPPDATA%\Strata`），把它指到 `<dataRoot>/runtimes/Strata` 就能直接装进数据根，
 *   不需要装到用户 AppData 再搬 —— 与「框架只按 runtimes 分类」的约定一致。
 *   脚本还会把 `terminal/current/bin` 加进用户 PATH；我们用 `STRATA_NO_PATH=1` 关掉它
 *   （插件自己按 `runtimes/Strata/terminal/<version>` 探测，不污染用户的 PATH）。
 *
 * 安全边界：
 *   - 脚本**先下载到本地再执行**（不 `irm | iex`），落盘后可从日志里查到路径与大小；
 *   - 只从官方 GitHub Release 取，主镜像 gh-proxy，失败回退原址；
 *   - 执行超时 15 分钟，输出逐行转进插件日志；
 *   - 不传任何会修改系统驱动/PATH 的开关。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn as nodeSpawn } from 'node:child_process'
import { probeStrata, resolveStrataLauncher, strataComponentsDir as resolveLauncherComponentsDir } from './strata.mjs'
import { strataInstallRoot, strataCacheDir, strataComponentsDir as layoutStrataComponentsDir } from './paths.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { githubMirrorCandidates } from './framework-update.mjs'
import { withInstallLock } from './install-lock.mjs'

const RELEASE = 'https://github.com/Niko1221/Strata/releases/latest/download'
const FEED_URL = RELEASE + '/strata-feed.json'
const LATEST_API = 'https://api.github.com/repos/Niko1221/Strata/releases/latest'
const SCRIPT = 'install.ps1'

/**
 * 查询 Strata Terminal 最新正式版（GitHub Release latest）。
 * 失败不抛异常，交由面板显示「无法检查最新版本」，不会伪造更新可用。
 * @param {{fetchImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, latest:string, tag:string, checkedAt:number, error?:string}>}
 */
export async function fetchStrataLatest(opts = {}) {
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetchSafeUrl
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000
  const checkedAt = Date.now()
  // 默认走国内镜像；mirror='off' 才直连 GitHub。一个镜像失败依次尝试下一个国内镜像。
  const candidates = githubMirrorCandidates(LATEST_API, opts.mirror || '')
  let lastError = null
  for (const url of candidates) {
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
      const res = await fetchImpl(url, {
        headers: { 'user-agent': 'dsh-npu', accept: 'application/vnd.github+json' },
        signal,
      })
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'no-response'))
      const data = await res.json()
      const tag = String((data && (data.tag_name || data.name)) || '').trim()
      const latest = (tag.match(/v?(\d+(?:\.\d+){1,3})/i) || [])[1] || ''
      if (!latest) throw new Error('Release 缺少可解析的版本号')
      return { ok: true, latest, tag, checkedAt, source: url }
    } catch (error) {
      lastError = error
    }
  }
  return { ok: false, latest: '', tag: '', checkedAt, error: String((lastError && lastError.message) || lastError || '检查失败') }
}

/** 1.9.120：运行时变体 → Strata 引擎后端 family（传给 strata update --backend） */
export const STRATA_VARIANT_BACKEND = Object.freeze({
  'strata-cuda': 'cuda',
  'strata-hip': 'hip',
  'strata-sycl': 'sycl',
})

function fetchTo(url, dest, fetchImpl, opts = {}) {
  const timeoutMs = Number(opts.downloadTimeoutMs) > 0 ? Number(opts.downloadTimeoutMs) : 60000
  return fetchSafeUrl(url, { signal: AbortSignal.timeout(timeoutMs) }, { fetch: fetchImpl, allowLoopbackForTest: opts.allowLoopbackForTest === true }).then(async (res) => {
    if (!res.ok) throw new Error('下载失败 HTTP ' + res.status + ' ' + url)
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error('下载到空文件：' + url)
    const expectedSha = String(opts.expectedSha256 || '').trim().toLowerCase()
    if (expectedSha) {
      const actual = crypto.createHash('sha256').update(buf).digest('hex')
      if (actual !== expectedSha) {
        throw new Error(`安装脚本 sha256 校验失败：期望 ${expectedSha.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`)
      }
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const part = dest + '.part-' + process.pid + '-' + Date.now()
    try {
      fs.writeFileSync(part, buf)
      fs.renameSync(part, dest)
    } catch (e) {
      try { fs.unlinkSync(part) } catch { /* ignore */ }
      throw e
    }
    return buf.length
  })
}

/**
 * Strata update / 变体引擎安装共用的子进程环境（第三轮 F-02）：
 * 与 runStrata / startStrataServe 同源，显式把组件目录指到 `<dataRoot>/runtimes/Strata/components`。
 * 否则 strata update 会把引擎装到 %LOCALAPPDATA%\\Strata\\components，而插件探测/启动只看数据根。
 */
function strataUpdateEnv(launcher, dataRoot, extra = {}) {
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONHOME: '',
    PYTHONPATH: '',
    ...extra,
  }
  // 第四轮 R4-UPDATE-01：只要数据根存在，引擎组件目录就**必须**跟随数据根布局，
  // 不能被宿主进程里残留的 STRATA_COMPONENTS_DIR（用户终端/其它启动器设过）劫持。
  // 旧实现只在 env 里没有该变量时才注入，于是 strata update / --backend 会把引擎
  // 装到外部目录，插件探测的 <dataRoot>/runtimes/Strata/components 仍是旧版或空。
  const explicit = !!(extra && Object.prototype.hasOwnProperty.call(extra, 'STRATA_COMPONENTS_DIR'))
  if (!explicit) {
    delete env.STRATA_COMPONENTS_DIR
    const comp = (dataRoot ? layoutStrataComponentsDir(dataRoot) : '')
      || resolveLauncherComponentsDir(launcher, env)
    if (comp) env.STRATA_COMPONENTS_DIR = comp
  }
  return env
}

/**
 * 安装最新版 Strata Terminal 到 `<dataRoot>/runtimes/Strata`。
 *
 * @param {{dataRoot:string, log?:(m:string)=>void, onLine?:(m:string)=>void, fetchImpl?:Function, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, version:string, root:string, script:string, bytes:number, reason:string}>}
 */
export async function installStrata(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim()
  if (!dataRoot) throw new Error('缺数据根，拒绝安装 Strata')
  return withInstallLock('strata:' + path.resolve(dataRoot), async () => {
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {}
  const fetchImpl = opts.fetchImpl || fetch
  const execImpl = typeof opts.execImpl === 'function' ? opts.execImpl : execFile
  const target = strataInstallRoot(dataRoot)
  const cache = strataCacheDir(dataRoot)
  const script = path.join(cache, SCRIPT)
  fs.mkdirSync(cache, { recursive: true })

  // 1) 下载安装脚本（先落盘，再执行 —— 不 irm | iex）；默认只走国内镜像，mirror='off' 才直连。
  let expectedSha256 = ''
  if (!opts.fetchImpl && opts.allowUnsignedScript !== true) {
    const apiCandidates = githubMirrorCandidates(LATEST_API, opts.mirror || '')
    for (const apiUrl of apiCandidates) {
      try {
        const r = await fetchSafeUrl(apiUrl, {
          headers: { 'user-agent': 'dsh-npu', accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(15000),
        }, { fetch: fetchImpl, allowLoopbackForTest: opts.allowLoopbackForTest === true })
        if (!r || !r.ok) {
          try { await r?.body?.cancel?.() } catch { /* ignore */ }
          continue
        }
        const meta = await r.json()
        const asset = Array.isArray(meta && meta.assets) ? meta.assets.find((a) => a && a.name === SCRIPT) : null
        const dig = String((asset && asset.digest) || '').trim().toLowerCase()
        const m = /^sha256:([0-9a-f]{64})$/.exec(dig)
        if (m) {
          expectedSha256 = m[1]
          break
        }
      } catch { /* try next */ }
    }
    if (!expectedSha256) {
      throw new Error('无法获取 Strata 安装脚本的 SHA-256 校验值，已拒绝执行未校验脚本（如确需跳过校验请显式设置 allowUnsignedScript）')
    }
  }
  let bytes = 0
  let lastErr = null
  let scriptUrl = ''
  const scriptUrls = githubMirrorCandidates(RELEASE + '/' + SCRIPT, opts.mirror || '')
  for (const url of scriptUrls) {
    try {
      log('下载 Strata 安装脚本：' + url)
      bytes = await fetchTo(url, script, fetchImpl, { ...opts, expectedSha256 })
      log('安装脚本已保存：' + script + '（' + bytes + ' 字节）')
      lastErr = null
      scriptUrl = url
      break
    } catch (e) {
      lastErr = e
      log('安装脚本下载失败（' + url + '）：' + ((e && e.message) || e))
    }
  }
  if (lastErr) throw new Error('下载 Strata 安装脚本失败：' + ((lastErr && lastErr.message) || lastErr))

  // 2) 执行：STRATA_DATA_DIR 指到数据根，STRATA_NO_PATH 关掉改 PATH
  // 同时显式指定组件目录到数据根布局，并清掉宿主可能残留的外部 STRATA_COMPONENTS_DIR。
  // STRATA_FEED 用刚成功的同一镜像目录：install.ps1 默认自己直连 GitHub 下载 manifest/Terminal，
  // 不传就会绕过国内镜像。脚本随后把 $feed 传给 update --check，签名校验口径不变。
  const feedBase = scriptUrl.replace(/\/install\.ps1$/i, '')
  const env = { ...process.env, STRATA_DATA_DIR: target, STRATA_NO_PATH: '1', STRATA_COMPONENTS_DIR: layoutStrataComponentsDir(dataRoot), STRATA_FEED: feedBase }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15 * 60 * 1000
  const code = await new Promise((resolve) => {
    const child = execImpl(
      process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = String(stdout || '')
        const errText = String(stderr || '')
        if (out.trim()) for (const line of out.split(/\r?\n/).slice(-80)) if (line.trim()) onLine(line.trim())
        if (errText.trim()) for (const line of errText.split(/\r?\n/).slice(-40)) if (line.trim()) onLine('[stderr] ' + line.trim())
        resolve(err ? (typeof err.code === 'number' ? err.code : 1) : 0)
      },
    )
    child.on('error', () => resolve(1))
  })
  if (code !== 0) {
    return { ok: false, version: '', root: '', script, bytes, reason: '安装脚本退出码 ' + code + '（输出见日志）' }
  }

  // 3) 验证：探测必须真的找到它
  const probe = await probeStrata('', { dataRoot }).catch((e) => ({ available: false, version: '', reason: String((e && e.message) || e) }))
  if (!probe.available) {
    return { ok: false, version: probe.version || '', root: probe.root || '', script, bytes, reason: '安装脚本跑完了，但探测不到 Strata：' + (probe.reason || '') }
  }
  log('Strata 安装完成：' + probe.version + '（' + probe.root + '）')
  return { ok: true, version: probe.version || '', root: probe.root || '', script, bytes, reason: '', feed: feedBase }
  })
}

/**
 * 把 `strata update` 的非零退出翻译成真实原因（纯函数，便于单测）。
 *
 * 修复两个真实误报：
 *   1) 旧实现任何失败都拼「有模型在跑时需先停止推理」——网络连不上 GitHub 时用户会
 *      误以为 llama.cpp 在跑导致 Strata 更新被框架冲突拦住（事实完全无关）。
 *   2) 「another update is already running」是 Strata 自己组件目录的更新锁，也应
 *      单独说明，不能归因到推理框架/模型占用。
 * 只给中文归因，同时保留原始关键行，避免吞信息。
 */
export function strataUpdateFailureReason(opts = {}) {
  const code = Number.isFinite(Number(opts.code)) ? Number(opts.code) : 1
  const raw = String(opts.output == null ? '' : opts.output)
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  // `Strata update (https://github.com/...)` 每次都有，不能拿它判断网络失败。
  const meaningful = lines.filter((l) => !/^Strata update \(/i.test(l) && !/^Reading the signed update feed$/i.test(l))
  const signalText = meaningful.join('\n')
  const failureLine = (() => {
    const hint = /(strata:|=|error|fail|timeout|timed out|did not|cannot|unable|another update|stop the model|a model is|loaded model|not changed|running strata server|nobody agreed to stop|stop it)/i
    return [...meaningful].reverse().find((l) => hint.test(l)) || meaningful[meaningful.length - 1] || ''
  })()
  const detail = failureLine ? '（原始输出：' + failureLine.slice(0, 600) + '）' : ''
  if (opts.timedOut) {
    return 'Strata 更新超过插件等待上限，已终止该更新进程。这与当前推理框架无关（llama.cpp 在跑不需要停），已安装的 Strata 不受影响；请检查网络/代理后重试。' + detail
  }
  // 审计 R2-05：被外部信号终止（code=null/signal 非空）必须单独归因，不能落进成功分支。
  if (opts.signal) {
    return 'Strata 更新进程被信号 ' + String(opts.signal).slice(0, 40) + ' 终止（不是插件超时），更新可能没有完成；已安装的旧版本不受影响。这与当前推理框架无关（llama.cpp 在跑不需要停）；请查看日志并重试。' + detail
  }
  if (/another update is already running|update\.lock/i.test(signalText)) {
    return 'Strata 报告「已有另一个更新在运行」（Strata 组件目录的更新锁被占用）。这是更新进程自己的锁，不是当前推理框架冲突；llama.cpp 正在跑也不需要停。可能是上一次更新仍在下载/测试（进度见日志），或上一次更新卡住；请等它完成，或结束残留的 strata.py update 进程后再试。' + detail
  }
  if (code === 7 || /(stop the model|--stop-model|a model is (?:loaded|running)|loaded model|model gate|--wait|a running strata server|nobody agreed to stop|not changed:.*running|stop it,\s*then run)/i.test(signalText)) {
    return 'Strata 更新被它自己已加载的 Strata 模型拦住（或正在运行的 Strata 服务/自动寻优，退出码 ' + code + '；llama.cpp 正在跑不受影响）。已下载的更新包已保留无需重下，请先停止 Strata 模型或等待自动寻优完成后再点一次「更新 Strata」即可完成切换。' + detail
  }
  if (/(did not answer|timed? ?out|network|connection|connect|urlopen|ssl|proxy|getaddrinfo|name resolution|http error|no route|refused)/i.test(signalText)) {
    return 'Strata 更新检查连不上更新源（常见为 GitHub 45 秒内无响应/网络受限）。这与当前推理框架无关（llama.cpp 正在跑不需要停），已安装的 Strata 保持可用；请检查网络/代理后重试。' + detail
  }
  return 'Strata 更新失败（退出码 ' + code + '）。这不是推理框架冲突，llama.cpp 正在跑也不需要停；请按原始输出/日志排查。' + detail
}

/**
 * 把 `strata update` 的逐行输出映射成面板可轮询的进度阶段（纯函数）。
 * 不伪造总进度：只有真实下载行带百分比，解压/校验/试启动/切换阶段 percent=null（UI 用不确定进度条）。
 * 真实输出样例：
 *   Strata update (https://github.com/...)
 *   Reading the signed update feed
 *   downloading engine 0.1.83 windows-x86_64-hip-rx9070: 80%
 *   Unpacking 0.1.83 windows-x86_64-hip-rx9070
 *   Checking the package signature and every file
 *   Test-starting engine 0.1.83 windows-x86_64-hip-rx9070 before switching to it
 *   Switching to engine 0.1.83 windows-x86_64-hip-rx9070
 *   downloading Control 0.1.83: 100% / Unpacking Control 0.1.83 / Test-starting Control 0.1.83
 */
export function strataUpdateProgress(prev, line) {
  const clean = String(line == null ? '' : line).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim()
  const base = prev && typeof prev === 'object'
    ? { ...prev }
    : { phase: 'starting', phaseLabel: '正在准备 Strata 更新…', percent: null, line: '' }
  if (!clean) return base
  const set = (phase, phaseLabel, percent) => ({
    ...base, phase, phaseLabel,
    percent: typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null,
    line: clean.slice(0, 300),
  })
  if (/^Strata update(?:\s*\(.*\))?$/i.test(clean)) return set('prepare', '准备更新 Strata（读取官方更新源）', null)
  if (/^Reading the signed update feed/i.test(clean)) return set('feed', '读取签名更新源（连接 GitHub，最长约 45 秒）', null)
  // 2026-12-19：新版 Strata 输出是 "downloading the engine for inkling2 0.1.83: 60%"，
  // 旧正则只认 "downloading engine ..." —— 会把真实进度全部落到未知行分支，
  // phaseLabel/percent 永远停在「读取签名更新源」，前端看起来就像卡在 50%。
  let m = clean.match(/^downloading\s+(?:the\s+)?(engine|Control)\s+(.+?)\s*:\s*(\d+)%\s*$/i)
  if (m) {
    const pct = Number(m[3])
    const comp = /^engine$/i.test(m[1]) ? '引擎' : 'Control'
    const target = m[2].replace(/^for\s+/i, '')
    return set('download', '下载 ' + comp + ' ' + target + '：' + pct + '%', pct)
  }
  m = clean.match(/^Unpacking\s+(.+)$/i)
  if (m) return set('unpack', '解压 ' + m[1], null)
  if (/^Checking\b/i.test(clean)) {
    return set('verify', /signature|every file/i.test(clean) ? '校验安装包签名与文件完整性' : '校验更新包', null)
  }
  m = clean.match(/^Test-starting\s+(.+?)\s*$/i)
  if (m) return set('test', '试启动 ' + m[1].replace(/\s+before switching to it$/i, '') + '（通过后才切换）', null)
  m = clean.match(/^Switching to\s+(.+)$/i)
  if (m) return set('switch', '切换到 ' + m[1], null)
  if (/^Engine\b.*\binstalled\b/i.test(clean)) return set('finalize', '引擎安装完成，准备切换并继续更新其它组件', null)
  if (/^Engine\b.*\bupdated\b/i.test(clean)) return set('finalize', '引擎更新完成，继续处理其它组件', null)
  if (/^Control\b.*\bupdated\b/i.test(clean)) return set('finalize', 'Control 更新完成，收尾', null)
  if (/^Feed sequence\b/i.test(clean)) return set('finalize', '校验更新源签名并汇总结果', null)
  // 未识别行只刷新 line 方便日志/排障；阶段标签保持现状，避免被进度条噪声覆盖。
  return { ...base, line: clean.slice(0, 300) }
}

/**
 * 更新已安装的 Strata（`strata update`）。
 *
 * 官方语义：有模型在跑时 `strata update` 会先问；脚本场景要用 `--yes` + `--stop-model`。
 * 这里不传 `--stop-model`（不替用户停掉正在服务的模型），让 update 自己在「无需停止」时完成；
 * 需要停的场景由 Strata 报错，原因由 strataUpdateFailureReason 准确解释。
 *
 * 修复：由 execFile（只在退出后回调；几分钟的更新期间一行进度都看不到，UI 只能显示
 * 通用等待文案）改为流式 spawn（PYTHONUNBUFFERED=1，逐行写插件日志）。超时 15 分钟
 * 到期后终止整棵更新进程树。
 */
export async function updateStrata(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim()
  const runBody = async () => {
  // 更新签名源也走国内镜像（默认 gh-proxy；mirror='off' 才直连）。
  // feed 内组件地址是相对路径，会基于镜像 feed 地址解析，因此组件包同样走镜像。
  const feedUrl = githubMirrorCandidates(FEED_URL, opts.mirror || '')[0] || FEED_URL
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {}
  // 第七轮 R7-SVC-03：与启动/探测一致，支持配置的自定义 strataExe / 显式 launcher
  const strataExe = String(opts.strataExe || opts.exe || '').trim()
  const launcher = opts.launcher || resolveStrataLauncher(strataExe, process.env, { dataRoot })
  if (!launcher) return { ok: false, version: '', reason: '没有找到 Strata：先安装' }
  // 2026-12-19：原 15 分钟硬上限会在慢镜像（实测 20–45 KB/s）下正好卡在 50%–90% 处杀进程，
  // 即使下载仍在持续前进。改为 45 分钟总上限；partial 文件会保留，再次更新可从断点续传。
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 45 * 60 * 1000
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn
  const run = await new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let timer = null
    let forceTimer = null
    let stdout = ''
    let stderr = ''
    const maxChars = 4 * 1024 * 1024
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (forceTimer) clearTimeout(forceTimer)
      // 审计 R2-05：close(null, 'SIGTERM') 时 Number(null)===0 会被误判为成功；
      // code 为空或带 signal 一律记为失败退出码 -1，保留 signal 供失败归因。
      const rawCode = code == null ? NaN : Number(code)
      const normalized = Number.isFinite(rawCode) ? rawCode : -1
      resolve({ code: signal ? (rawCode === 0 ? -1 : normalized) : normalized, signal: signal || '', stdout, stderr, timedOut })
    }
    let child
    try {
      child = spawnImpl(launcher.python, [launcher.script, 'update', '--yes'], {
        env: strataUpdateEnv(launcher, dataRoot, { PYTHONUNBUFFERED: '1', STRATA_UPDATE_FEED: feedUrl }),
        cwd: launcher.root || undefined,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      resolve({ code: 1, signal: '', stdout: '', stderr: String((e && e.message) || e), timedOut: false })
      return
    }
    const decoders = { out: new TextDecoder('utf-8'), err: new TextDecoder('utf-8') }
    const pending = { out: '', err: '' }
    const emit = (line, isErr) => {
      const text = String(line || '').trim()
      if (!text) return
      if (isErr) stderr = (stderr + text + '\n').slice(-maxChars)
      else stdout = (stdout + text + '\n').slice(-maxChars)
      try { onLine(text) } catch { /* 日志失败不影响更新 */ }
    }
    const pump = (chunk, key) => {
      let text = ''
      try { text = decoders[key].decode(chunk, { stream: true }) } catch { text = String(chunk) }
      if (!text) return
      pending[key] += text
      const lines = pending[key].split(/\r\n|\n|\r/)
      pending[key] = lines.pop() || ''
      for (const line of lines) emit(line, key === 'err')
    }
    const flush = (key) => {
      let tail = pending[key]
      pending[key] = ''
      try { tail += decoders[key].decode() } catch { /* ignore */ }
      for (const line of tail.split(/\r\n|\n|\r/)) emit(line, key === 'err')
    }
    if (child.stdout) child.stdout.on('data', (c) => pump(c, 'out'))
    if (child.stderr) child.stderr.on('data', (c) => pump(c, 'err'))
    child.on('error', (e) => {
      if (settled) return
      stderr = (stderr + String((e && e.message) || e)).slice(-maxChars)
      finish(1, '')
    })
    child.on('close', (code, signal) => {
      flush('out')
      flush('err')
      finish(code, signal)
    })
    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = nodeSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => {})
        } else child.kill('SIGKILL')
      } catch { try { child.kill() } catch { /* ignore */ } }
      // 第三轮 F-09：taskkill/kill 发出后若 close 一直不来，不能永久 pending；
      // 最多再等一个短截止，强制以超时失败收尾（进度/日志已有原始输出可查）。
      const forceMs = Number(opts.killWaitMs) > 0 ? Number(opts.killWaitMs) : 500
      forceTimer = setTimeout(() => {
        if (settled) return
        stderr = (stderr + '\n[插件] 超时终止后子进程未在 ' + forceMs + 'ms 内回报退出，按超时失败收尾').slice(-maxChars)
        finish(-1, 'SIGKILL')
      }, forceMs)
    }, timeoutMs)
    if (settled) clearTimeout(timer)
  })
  const probe = typeof opts.probe === 'function'
    ? await opts.probe().catch(() => ({ available: false, version: '' }))
    : await probeStrata(strataExe, { dataRoot }).catch(() => ({ available: false, version: '' }))
  if (run.code !== 0 || run.timedOut || run.signal) {
    const output = [run.stdout, run.stderr].filter(Boolean).join('\n')
    const reason = strataUpdateFailureReason({ code: run.code, output, timedOut: run.timedOut, signal: run.signal })
    const summary = reason.split('（原始输出：')[0] || reason
    log('Strata 更新失败：' + summary)
    return { ok: false, version: probe.version || '', reason, exitCode: run.code, timedOut: run.timedOut, signal: run.signal || '' }
  }
  // 审计 R2-05：进程退出码 0 不等于更新可用；探测不到可用 Strata 时不能报成功。
  if (!probe || probe.available !== true) {
    const reason = 'strata update 已退出（退出码 0），但随后探测不到可用的 Strata'
      + (probe && probe.reason ? '：' + probe.reason : '（版本未知）')
      + '。更新可能没有完成或安装目录未被识别，请查看日志。'
    log('Strata 更新失败：' + reason)
    return { ok: false, version: (probe && probe.version) || '', reason }
  }
  log('Strata 更新完成：' + (probe.version || '(版本未知)'))
  return { ok: true, version: probe.version || '', reason: '' }
  }
  const lockTarget = dataRoot || (opts.launcher && opts.launcher.root) || (() => {
    const l = resolveStrataLauncher(String(opts.strataExe || opts.exe || '').trim(), process.env, { dataRoot })
    return (l && l.root) || ''
  })()
  return withInstallLock('strata:' + (lockTarget ? path.resolve(lockTarget) : 'default'), runBody)
}

/**
 * 1.9.120：安装/更新某个 Strata 后端变体对应的引擎组件。
 *
 * Strata 的 Terminal 安装包是共享的（不像 llama.cpp 每个后端一个独立压缩包）；
 * 后端变体的真正差异在引擎组件，由 `strata update --backend <family>` 按后端
 * 下载/更新。这个函数就是「安装其他版本」按钮在后端的动作。
 *
 * @param {string} variant strata-cuda | strata-hip | strata-sycl
 * @param {{dataRoot:string, log?:(m:string)=>void, onLine?:(m:string)=>void, timeoutMs?:number}} opts
 */
export async function installStrataVariant(variant, opts = {}) {
  const id = String(variant || '').trim()
  const backend = Object.hasOwn(STRATA_VARIANT_BACKEND, id) ? STRATA_VARIANT_BACKEND[id] : ''
  if (!backend) return { ok: false, variant: id, backend: '', reason: '未知的 Strata 版本：' + id }
  const dataRoot = String(opts.dataRoot || '').trim()
  const runBody = async () => {
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {}
  const strataExe = String(opts.strataExe || opts.exe || '').trim()
  const launcher = opts.launcher || resolveStrataLauncher(strataExe, process.env, { dataRoot })
  if (!launcher) return { ok: false, variant: id, backend, reason: '没有找到 Strata：先安装 Strata Terminal' }
  const exec = typeof opts.execFile === 'function' ? opts.execFile : execFile
  log('Strata：安装/更新后端变体 ' + id + '（--backend ' + backend + '）')
  const feedUrl = githubMirrorCandidates(FEED_URL, opts.mirror || '')[0] || FEED_URL
  const env = strataUpdateEnv(launcher, dataRoot, { STRATA_UPDATE_FEED: feedUrl })
  const code = await new Promise((resolve) => {
    const child = exec(
      launcher.python,
      [launcher.script, 'update', '--yes', '--no-control', '--backend', backend],
      { env, cwd: launcher.root || undefined, windowsHide: true, timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = String(stdout || '') + String(stderr || '')
        for (const line of out.split(/\r?\n/).slice(-60)) if (line.trim()) onLine(line.trim())
        resolve(err ? (typeof err.code === 'number' ? err.code : 1) : 0)
      },
    )
    child.on('error', () => resolve(1))
  })
  const probe = typeof opts.probe === 'function'
    ? await opts.probe().catch(() => ({ available: false, version: '' }))
    : await probeStrata(strataExe, { dataRoot }).catch(() => ({ available: false, version: '' }))
  if (code !== 0) {
    return { ok: false, variant: id, backend, version: probe.version || '', reason: 'strata update --backend ' + backend + ' 退出码 ' + code + '（输出见日志）' }
  }
  // 第三轮 F-03：与 updateStrata 对齐——退出码 0 但探测不到可用 Strata 不能报成功/记已安装。
  if (!probe || probe.available !== true) {
    const reason = 'strata update --backend ' + backend + ' 退出码 0，但随后探测不到可用的 Strata'
      + (probe && probe.reason ? '：' + probe.reason : '（版本未知）')
      + '。变体引擎可能未装到数据根 components，请查看日志。'
    log('Strata 变体安装失败：' + reason)
    return { ok: false, variant: id, backend, version: (probe && probe.version) || '', reason }
  }
  log('Strata 变体已就绪：' + id + '（' + (probe.version || '版本未知') + '）')
  return { ok: true, variant: id, backend, version: probe.version || '', reason: '' }
  }
  const lockTarget = dataRoot || (opts.launcher && opts.launcher.root) || (() => {
    const l = resolveStrataLauncher(String(opts.strataExe || opts.exe || '').trim(), process.env, { dataRoot })
    return (l && l.root) || ''
  })()
  return withInstallLock('strata:' + (lockTarget ? path.resolve(lockTarget) : 'default'), runBody)
}
