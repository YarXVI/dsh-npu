/**
 * AMD OGA（ONNX Runtime GenAI）一键部署引擎。
 *
 * 面板「AMD OGA」提示卡与 scripts/oga-deploy.mjs 共用这一套引擎：
 *   - 能自动化的部分：定位 Python 3.12（可选自动安装）→ 建 venv → 装 AMD OGA wheel →
 *     定位 AMD Ryzen AI SDK → 定位 hybrid 模型包 → 依赖自检 → 回填 oga.pythonExe/sdkRoot/modelDir；
 *   - **不能**自动化的部分（AMD 账号、SDK 安装包、hybrid 模型包）只写进 nextActions，
 *     让 UI 显示「还差人工步骤」——脚本不假装装完。
 *
 * 设计约束（与 lib/oga.mjs 一致，不改它）：
 *   - 只在 `<dataRoot>/oga` 下创建目录、写文件；不删除任何东西（只有下载器的 .part 临时文件例外）；
 *   - 所有路径参数必须本机盘符绝对路径，拒绝 UNC/设备路径、控制字符；pythonExe 只接受 python 形态；
 *   - 子进程 windowsHide + 超时（venv 180s / pip 900s / probe 30s），取消时 abort；
 *   - 日志脱敏：URL 只留 host+path，丢掉 query / userinfo；
 *   - 依赖全部可注入（run/fsx/download/probe/saveConfig/now/sleep），测试不需要真实 Python、不联网。
 *
 * 状态机：start() 立刻返回 running 快照，任务在后台推进；state() 读当前快照；
 * detect() 只探测不写盘（面板空闲态展示）；cancel() 中止并置 cancelled；dispose() 释放。
 */

import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import { execFile } from 'node:child_process'
import { inspectOga } from './oga.mjs'
import { assertSafeRemoteUrl } from './mirrors.mjs'
import { PLUGIN_VERSION } from './plugin-version.mjs'
import { ogaRoot as layoutOgaRoot, ogaModelScanDirs, ogaModelsDir } from './paths.mjs'

export const OGA_WHEEL_PACKAGE = 'onnxruntime-genai-directml-ryzenai'
export const OGA_WHEEL_VERSION = '0.14.0'

/** AMD Ryzen AI 1.8 配套的 Python 安装包（官方 python.org 地址） */
const PYTHON_INSTALLER_VERSION = '3.12.10'
export const OGA_PYTHON = PYTHON_INSTALLER_VERSION.split('.').slice(0, 2).join('.')
const PYTHON_INSTALLER_NAME = `python-${PYTHON_INSTALLER_VERSION}-amd64.exe`
const PYTHON_INSTALLER_URL = `https://www.python.org/ftp/python/${PYTHON_INSTALLER_VERSION}/${PYTHON_INSTALLER_NAME}`
const PYTHON_DOWNLOAD_PAGE = 'https://www.python.org/downloads/windows/'
const RYZEN_AI_PAGE = 'https://ryzenai.docs.amd.com/'

/** 校验 Python：输出 `<major> <minor> <bits>`，例如 `3 12 64` */
const PY_PROBE = "import sys,struct;print(sys.version_info[0],sys.version_info[1],struct.calcsize('P')*8)"
const VENV_PROBE = 'import sys;print(sys.version_info[:2])'
const WHEEL_VERSION_PROBE = `import importlib.metadata as m;print(m.version('${OGA_WHEEL_PACKAGE}'))`

/** AMD 的 wheel 文件名形如 onnxruntime_genai_directml_ryzenai-0.14.0-cp312-cp312-win_amd64.whl */
const WHEEL_FILE_RE = /^onnxruntime[_-]genai[_-]directml[_-]ryzenai-.*\.whl$/i

const MAX_TAIL = 40
const MAX_LINE = 300
const MAX_MODEL_CANDIDATES = 24
const MAX_SCAN_DIRS = 300

const T_PY = 30000
const T_VENV = 180000
const T_PIP = 900000
const T_PROBE = 30000
const T_INSTALL = 900000
const T_SIGN = 60000
const T_DOWNLOAD = 30 * 60 * 1000

const STEP_DEFS = [
  ['python', '定位 Python 3.12（64 位）'],
  ['venv', '创建隔离运行环境（venv）'],
  ['wheel', '安装 AMD OGA wheel'],
  ['sdk', '定位 AMD Ryzen AI SDK'],
  ['model', '定位 hybrid 模型包'],
  ['verify', '依赖自检'],
  ['config', '回填插件配置'],
]

const VERSION_NOTE = 'AMD Ryzen AI SDK 与 hybrid 模型包需要人工准备（AMD 账号 / 模型包）；脚本只自动化 Python、venv、wheel 与配置回填。'

/* ------------------------------------------------------------------ 工具 */

function msg(error) {
  if (error == null) return ''
  if (typeof error === 'string') return error
  return String(error.message || error)
}

function trunc(value, max = MAX_LINE) {
  const text = String(value == null ? '' : value)
  return text.length > max ? text.slice(0, Math.max(0, max - 1)) + '…' : text
}

function lastLine(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.length ? lines[lines.length - 1] : ''
}

function tailText(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return trunc(lines.slice(-3).join(' '), 240)
}

/** 日志脱敏：只留 protocol + host + path，丢掉 query / hash / userinfo */
function redactUrl(raw) {
  try {
    const url = new URL(String(raw))
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return String(raw == null ? '' : raw).split('?')[0]
  }
}

function versionFromPath(dir) {
  const parts = String(dir == null ? '' : dir).split(/[\\/]+/).filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const match = /(\d+\.\d+(?:\.\d+)?)/.exec(parts[i])
    if (match) return match[1]
  }
  return ''
}

function pickWheelName(names) {
  const hits = names.filter((name) => WHEEL_FILE_RE.test(name))
  if (!hits.length) return ''
  const preferred = hits.filter((name) => name.includes(OGA_WHEEL_VERSION))
  const pool = (preferred.length ? preferred : hits).slice().sort()
  return pool[pool.length - 1] || ''
}

function withTimeout(promise, timeoutMs, label = '操作') {
  let timer = null
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超过 ${Math.round(timeoutMs / 1000)} 秒未完成`)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * 与 lib/oga.mjs 同一套路径校验思路（不改那个模块）：
 * 拒绝非字符串/空/控制字符/UNC 或设备路径/非盘符绝对路径；可执行文件只接受 python 形态。
 */
function pathError(value, executable, platform) {
  if (typeof value !== 'string') return '路径必须是字符串'
  const text = value.trim()
  if (!text) return '路径不能为空'
  if (/[\u0000-\u001f\u007f]/.test(text)) return '路径不能包含控制字符'
  if (/^[\\/]{2}/.test(text)) return '不允许 UNC 或设备路径'
  const win = platform === 'win32'
  if (!path.isAbsolute(text)) return '路径必须是本机绝对路径'
  if (win && !/^[A-Za-z]:[\\/]/.test(text)) return '路径必须是盘符绝对路径'
  if (executable) {
    if (!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(text))) return '只能使用 Python 可执行文件（python.exe / python3.12.exe）'
    if (/(^|[\\/])windows[\\/]/i.test(text)) return '不能使用 Windows 系统目录下的解释器'
  }
  return ''
}

function normalizeFsx(raw) {
  const given = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const key of ['exists', 'readdir', 'stat', 'mkdirp', 'readFile']) {
    out[key] = typeof given[key] === 'function' ? given[key] : DEFAULT_FSX[key]
  }
  return out
}

const DEFAULT_FSX = {
  exists: (target) => { try { return fs.existsSync(target) } catch { return false } },
  readdir: (target) => fs.readdirSync(target),
  stat: (target) => fs.statSync(target),
  mkdirp: (target) => { fs.mkdirSync(target, { recursive: true }) },
  readFile: (target) => fs.readFileSync(target, 'utf8'),
}

function defaultRun(exe, args, opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : T_PY
    const childEnv = { ...process.env, ...(opts.env && typeof opts.env === 'object' ? opts.env : {}) }
    try {
      execFile(exe, args, {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        cwd: opts.cwd || undefined,
        env: childEnv,
        signal: opts.signal || undefined,
      }, (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
        const aborted = !!(opts.signal && opts.signal.aborted)
        const killed = error.killed === true || aborted
        const code = typeof error.code === 'number' ? error.code : (killed ? -1 : 1)
        resolve({
          code,
          stdout: String(stdout || ''),
          stderr: String(stderr || error.message || ''),
          killed,
          timedOut: killed && !aborted,
        })
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: msg(error) })
    }
  })
}

/**
 * 默认 https 下载：跟随重定向（每一跳都过 assertSafeRemoteUrl），先写 .part 再改名。
 * 测试一律注入 download，不会真的联网。
 */
function defaultDownload(rawUrl, destPath, onProgress, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : T_DOWNLOAD
  const signal = opts.signal || null
  const partPath = `${destPath}.part`
  return new Promise((resolve, reject) => {
    let settled = false
    let request = null
    let response = null
    let out = null
    let timer = null
    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      // 第三轮 F-08：取消/超时/出错时必须先销毁已创建的 WriteStream 并等 close 再清理/改名。
      // 旧实现只销毁 request，WriteStream 的 fd 一直开着（Windows 上还会让 unlink 失败）。
      const finalize = () => {
        try { if (out) out.destroy() } catch { /* ignore */ }
        try { if (response) response.destroy() } catch { /* ignore */ }
        try { request && request.destroy() } catch { /* ignore */ }
        if (error) {
          try { fs.unlinkSync(partPath) } catch { /* ignore */ }
          reject(error)
          return
        }
        try { fs.renameSync(partPath, destPath); resolve() } catch (renameError) { reject(renameError) }
      }
      if (out && !out.closed) {
        out.once('close', finalize)
        if (error) { try { out.destroy() } catch { finalize() } }
        return
      }
      finalize()
    }
    const onAbort = () => finish(Object.assign(new Error('下载已取消'), { cancelled: true }))
    if (signal && signal.aborted) return finish(Object.assign(new Error('下载已取消'), { cancelled: true }))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => finish(new Error('下载超时')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const get = (url, hops) => {
      let safe
      try { safe = assertSafeRemoteUrl(url) } catch (error) { return finish(error) }
  request = https.get(safe, { headers: { 'user-agent': 'dsh-npu/' + PLUGIN_VERSION + ' (+https://github.com/YarXVI/dsh-npu)' } }, (res) => {
        response = res
        const code = Number(res.statusCode) || 0
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume()
          if (hops <= 0) return finish(new Error('重定向次数过多'))
          return get(new URL(res.headers.location, safe).href, hops - 1)
        }
        if (code !== 200) { res.resume(); return finish(new Error(`下载失败 HTTP ${code}`)) }
        const total = Number(res.headers['content-length']) || 0
        let got = 0
        out = fs.createWriteStream(partPath)
        out.on('finish', () => finish())
        out.on('error', (error) => finish(error))
        res.on('error', (error) => finish(error))
        res.on('data', (chunk) => {
          got += chunk.length
          if (!onProgress) return
          try { onProgress(got, total) } catch (error) { finish(error) }
        })
        res.pipe(out)
      })
      request.on('error', (error) => finish(error))
    }
    try { get(String(rawUrl), 5) } catch (error) { finish(error) }
  })
}

/* --------------------------------------------------------------- 引擎本体 */

export function ogaRoot(dataRoot) {
  return layoutOgaRoot(dataRoot)
}

export function venvPython(venvDir) {
  return path.join(String(venvDir == null ? '' : venvDir), 'Scripts', 'python.exe')
}

export function createOgaInstaller(deps = {}) {
  const platform = typeof deps.platform === 'string' && deps.platform ? deps.platform : process.platform
  const env = deps.env && typeof deps.env === 'object' ? deps.env : process.env
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  const fsx = normalizeFsx(deps.fsx)
  const run = typeof deps.run === 'function' ? deps.run : defaultRun
  const download = typeof deps.download === 'function' ? deps.download : defaultDownload
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const getConfig = typeof deps.getConfig === 'function' ? deps.getConfig : () => ({})
  const probe = typeof deps.probe === 'function' ? deps.probe : (config) => inspectOga(config, { probe: true })
  const saveConfig = typeof deps.saveConfig === 'function'
    ? deps.saveConfig
    : () => { throw new Error('未注入 saveConfig，无法回填 oga 配置') }

  /* ------------------------------------------------------- 可序列化状态 */

  let status = 'idle'
  let revision = 0
  let startedAt = null
  let finishedAt = null
  let current = ''
  let error = ''
  let tail = []
  let nextActions = []
  let steps = STEP_DEFS.map(([id, title]) => ({ id, title, state: 'pending', detail: '', startedAt: null, finishedAt: null }))
  let detected = freshDetected()
  let applied = { pythonExe: '', sdkRoot: '', modelDir: '' }

  let running = false
  let disposed = false
  let activeToken = { cancelled: false, controller: null }
  let detectPromise = null
  let sdkCache
  let taskPromise = null

  function freshDetected() {
    return {
      python: { found: false, exe: '', version: '', arch: '', reason: '' },
      sdk: { found: false, root: '', version: '', reason: '' },
      model: { found: false, dir: '', reason: '' },
    }
  }

  function bump() { revision += 1 }

  function isStopped() { return !!(activeToken && activeToken.cancelled) }

  function cancelError() {
    return Object.assign(new Error('任务已取消'), { cancelled: true })
  }

  function isCancel(candidate) {
    return !!(candidate && candidate.cancelled === true)
  }

  function stepOf(id) { return steps.find((step) => step.id === id) || null }

  function beginStep(id) {
    const step = stepOf(id)
    if (!step) return
    step.state = 'running'
    step.detail = ''
    step.startedAt = now()
    step.finishedAt = null
    current = id
    bump()
  }

  function endStep(id, state, detail) {
    const step = stepOf(id)
    if (!step) return
    const finalState = isStopped() ? 'skipped' : state
    step.state = finalState
    step.detail = trunc(String(detail == null ? '' : detail), 600)
    step.finishedAt = now()
    if (current === id) current = ''
    bump()
  }

  function skipStep(id, detail) {
    const step = stepOf(id)
    if (!step || step.state !== 'pending') return
    step.state = 'skipped'
    step.detail = trunc(String(detail == null ? '' : detail), 300)
    step.finishedAt = now()
    bump()
  }

  function skipPending(detail) {
    for (const step of steps) skipStep(step.id, detail)
  }

  function logLine(message) {
    const text = String(message == null ? '' : message)
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      tail.push(line.length > MAX_LINE ? line.slice(0, MAX_LINE - 1) + '…' : line)
      while (tail.length > MAX_TAIL) tail.shift()
      try { log(line) } catch { /* 注入的日志函数异常不影响部署 */ }
    }
    bump()
  }

  function pushAction(action) {
    if (!action || !action.id) return
    if (nextActions.some((item) => item.id === action.id)) return
    nextActions.push(action)
    bump()
  }

  function snapshot() {
    return {
      status,
      revision,
      startedAt: startedAt == null ? null : startedAt,
      finishedAt: finishedAt == null ? null : finishedAt,
      current,
      steps: steps.map((step) => ({
        id: step.id,
        title: step.title,
        state: step.state,
        detail: step.detail,
        startedAt: step.startedAt == null ? null : step.startedAt,
        finishedAt: step.finishedAt == null ? null : step.finishedAt,
      })),
      detected: {
        python: { ...detected.python },
        sdk: { ...detected.sdk },
        model: { ...detected.model },
      },
      applied: { ...applied },
      nextActions: nextActions.map((action) => (action.url
        ? { id: action.id, title: action.title, detail: action.detail, url: action.url }
        : { id: action.id, title: action.title, detail: action.detail })),
      tail: tail.slice(),
      error: error || '',
    }
  }

  /* ---------------------------------------------------------- 环境读取 */

  function readConfig() {
    let config
    try { config = getConfig() } catch (cause) {
      throw Object.assign(new Error(`读取插件配置失败：${msg(cause)}`), { status: 500 })
    }
    return config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  }

  function pickApplied(config) {
    const oga = config && config.oga && typeof config.oga === 'object' ? config.oga : {}
    const pick = (key) => (typeof oga[key] === 'string' ? oga[key] : '')
    return { pythonExe: pick('pythonExe'), sdkRoot: pick('sdkRoot'), modelDir: pick('modelDir') }
  }

  function softDataRoot(config) {
    const raw = config && config.dataRoot
    if (typeof raw !== 'string' || !raw.trim()) return ''
    if (pathError(raw.trim(), false, platform)) return ''
    return path.resolve(raw.trim())
  }

  function requireDataRoot(config) {
    const raw = config && config.dataRoot
    if (typeof raw !== 'string' || !raw.trim()) {
      throw Object.assign(new Error('尚未设置插件数据根（dataRoot），无法部署 OGA 环境'), { status: 400 })
    }
    const problem = pathError(raw.trim(), false, platform)
    if (problem) throw Object.assign(new Error(`dataRoot 无效：${problem}`), { status: 400 })
    return path.resolve(raw.trim())
  }

  function normalizeBody(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
    const body = { confirm: true, pythonAutoInstall: raw.pythonAutoInstall === true }
    for (const key of ['pythonExe', 'sdkRoot', 'modelDir', 'wheelPath']) {
      const value = raw[key]
      if (value == null || value === '') continue
      const text = String(value).trim()
      if (!text) continue
      const problem = pathError(text, key === 'pythonExe', platform)
      if (problem) throw Object.assign(new Error(`${key}：${problem}`), { status: 400 })
      if (key === 'wheelPath' && !/\.whl$/i.test(text)) {
        throw Object.assign(new Error('wheelPath 必须指向 .whl 文件'), { status: 400 })
      }
      body[key] = path.normalize(text)
    }
    if (raw.indexUrl != null && String(raw.indexUrl).trim()) {
      const text = String(raw.indexUrl).trim()
      let url
      try { url = assertSafeRemoteUrl(text) } catch (cause) {
        throw Object.assign(new Error(`indexUrl 不被接受：${msg(cause)}`), { status: 400 })
      }
      body.indexUrl = url.href
    }
    return body
  }

  /* -------------------------------------------------------- fs 小工具 */

  function exists(target) {
    try { return fsx.exists(target) === true } catch { return false }
  }

  function safeStat(target) {
    try {
      const stat = fsx.stat(target)
      return stat && typeof stat === 'object' ? stat : null
    } catch { return null }
  }

  function isDir(target) {
    const stat = safeStat(target)
    if (!stat) return false
    if (typeof stat.isDirectory === 'function') return stat.isDirectory() === true
    return stat.isDirectory === true
  }

  function isFile(target) {
    const stat = safeStat(target)
    if (!stat) return false
    if (typeof stat.isFile === 'function') return stat.isFile() === true
    return stat.isFile === true
  }

  function fileSize(target) {
    const stat = safeStat(target)
    const size = stat && typeof stat.size === 'number' ? stat.size : 0
    return Number.isFinite(size) ? size : 0
  }

  function listNames(dir) {
    try {
      const entries = fsx.readdir(dir)
      if (!Array.isArray(entries)) return []
      return entries
        .map((entry) => (typeof entry === 'string' ? entry : String((entry && entry.name) || '')))
        .filter((name) => name && name !== '.' && name !== '..')
    } catch { return [] }
  }

  function listDirs(base) {
    const out = []
    for (const name of listNames(base)) {
      const full = path.join(base, name)
      if (isDir(full)) out.push(full)
    }
    return out
  }

  function ensureUnderRoot(root, target) {
    const resolved = path.resolve(target)
    const relative = path.relative(root, resolved)
    if (resolved !== root && (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
      throw new Error(`拒绝在部署目录（${root}）之外写文件：${resolved}`)
    }
    return resolved
  }

  function mkdirpUnderRoot(root, target) {
    const resolved = ensureUnderRoot(root, target)
    fsx.mkdirp(resolved)
    return resolved
  }

  function envValue(name) {
    if (!env || typeof env !== 'object') return ''
    if (typeof env[name] === 'string') return env[name]
    const key = Object.keys(env).find((item) => item.toLowerCase() === String(name).toLowerCase())
    return key && typeof env[key] === 'string' ? env[key] : ''
  }

  function pathEntries() {
    const raw = envValue('PATH') || envValue('Path')
    return String(raw || '')
      .split(path.delimiter)
      .map((entry) => entry.trim().replace(/^"|"$/g, ''))
      .filter(Boolean)
  }

  function pythonChildEnv() {
    return { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' }
  }

  /* ----------------------------------------------------------- 子进程 */

  async function runCommand(exe, args, opts = {}) {
    if (isStopped()) throw cancelError()
    const runOpts = {
      timeoutMs: opts.timeoutMs,
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      signal: activeToken && activeToken.controller ? activeToken.controller.signal : undefined,
    }
    let raw
    try {
      raw = await run(exe, args, runOpts)
    } catch (cause) {
      if (isStopped()) throw cancelError()
      raw = { code: -1, stdout: '', stderr: msg(cause) }
    }
    if (isStopped()) throw cancelError()
    const code = Number.isFinite(Number(raw && raw.code)) ? Number(raw.code) : 1
    return {
      code,
      stdout: String((raw && raw.stdout) || ''),
      stderr: String((raw && raw.stderr) || ''),
    }
  }

  async function probeOnce(config) {
    const result = await withTimeout(
      Promise.resolve().then(() => probe(config)),
      T_PROBE,
      '依赖探测',
    )
    return result && typeof result === 'object' ? result : {}
  }

  /* ------------------------------------------------------ Python 探测 */

  async function validatePythonCandidate(candidate) {
    const launcher = Array.isArray(candidate.launcherArgs) ? candidate.launcherArgs : []
    const args = [...launcher, '-c', PY_PROBE]
    let result
    try {
      result = await runCommand(candidate.exe, args, { timeoutMs: T_PY })
    } catch (cause) {
      if (isCancel(cause) || isStopped()) throw cancelError()
      return { found: false, reason: `${candidate.via}：无法执行（${msg(cause)}）` }
    }
    const output = lastLine(result.stdout)
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(output)
    if (result.code !== 0 || !match) {
      const extra = result.stderr ? `，${tailText(result.stderr)}` : ''
      return {
        found: false,
        reason: `${candidate.via}：不是可用的 Python（退出码 ${result.code}${output ? `，输出 ${trunc(output, 80)}` : ''}${extra}）`,
      }
    }
    const major = Number(match[1])
    const minor = Number(match[2])
    const bits = Number(match[3])
    if (major !== 3 || minor !== 12) return { found: false, reason: `${candidate.via}：发现 Python ${major}.${minor}，需要 3.12` }
    if (bits !== 64) return { found: false, reason: `${candidate.via}：发现 32 位 Python ${major}.${minor}，需要 64 位` }
    let exe = candidate.exe
    if (launcher.length) {
      const resolved = await runCommand(candidate.exe, [...launcher, '-c', 'import sys;print(sys.executable)'], { timeoutMs: T_PY })
      const real = lastLine(resolved.stdout)
      if (resolved.code !== 0 || !real) return { found: false, reason: `${candidate.via}：无法解析 Python 真实路径` }
      const problem = pathError(real, true, platform)
      if (problem) return { found: false, reason: `${candidate.via}：解析出的路径无效（${problem}）` }
      exe = real
    }
    const normalized = path.normalize(exe)
    return { found: true, exe: normalized, version: `${major}.${minor}`, arch: String(bits), reason: candidate.via }
  }

  function collectPythonCandidates(body, config, root) {
    const list = []
    const seen = new Set()
    const add = (exe, via, extra = {}) => {
      if (typeof exe !== 'string' || !exe.trim()) return
      const normalized = path.normalize(exe.trim())
      const key = normalized.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      list.push({ exe: normalized, via, ...extra })
    }
    if (body.pythonExe) add(body.pythonExe, '面板指定')
    const configured = config && config.oga && config.oga.pythonExe
    if (typeof configured === 'string' && configured.trim() && !pathError(configured, true, platform)) {
      add(configured, '已保存配置')
    }
    if (root) {
      const existing = venvPython(path.join(root, 'venv'))
      if (exists(existing)) add(existing, '已有 venv')
    }
    list.push({ exe: 'py', via: 'py 启动器（py -3.12）', launcherArgs: ['-3.12'] })
    for (const dir of pathEntries()) {
      for (const name of ['python3.12.exe', 'python.exe']) {
        const full = path.join(dir, name)
        if (exists(full)) add(full, `PATH（${dir}）`)
      }
    }
    const dirs = []
    // 1.9.81：不写死盘符。显式环境变量 > 用户/系统安装目录 > 数据根自带
    const explicitPy = envValue('PYTHON312_DIR')
    if (explicitPy) dirs.push(explicitPy)
    const localAppData = envValue('LOCALAPPDATA')
    if (localAppData) dirs.push(path.join(localAppData, 'Programs', 'Python', 'Python312'))
    const programFiles = envValue('ProgramFiles')
    if (programFiles) dirs.push(path.join(programFiles, 'Python312'))
    const programFilesX86 = envValue('ProgramFiles(x86)')
    if (programFilesX86) dirs.push(path.join(programFilesX86, 'Python312'))
    if (root) dirs.push(path.join(root, 'python312'))
    for (const dir of dirs) {
      const exe = path.join(dir, 'python.exe')
      if (exists(exe)) add(exe, dir)
    }
    return list
  }

  /* ----------------------------------------------------- Python 自动安装 */

  async function getAuthenticodeStatus(file) {
    const escaped = String(file).replace(/'/g, "''")
    const script = [
      `$s = Get-AuthenticodeSignature -LiteralPath '${escaped}';`,
      '[pscustomobject]@{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress',
    ].join(' ')
    const result = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: T_SIGN })
    if (result.code !== 0) {
      return { ok: false, status: '', subject: '', reason: `无法校验签名（退出码 ${result.code}）：${tailText(result.stderr) || '无输出'}` }
    }
    let data
    try { data = JSON.parse(result.stdout.trim()) } catch {
      return { ok: false, status: '', subject: '', reason: '签名校验输出无法解析' }
    }
    const statusText = String((data && data.status) || '').trim()
    const subject = String((data && data.subject) || '').trim()
    const ok = /^valid$/i.test(statusText) && /python software foundation/i.test(subject)
    return {
      ok,
      status: statusText,
      subject,
      reason: ok ? '' : `签名状态 ${statusText || '未知'}，签名者 ${subject ? trunc(subject, 120) : '未知'}`,
    }
  }

  async function installPython(root) {
    const downloadsDir = mkdirpUnderRoot(root, path.join(root, 'downloads'))
    const installerPath = path.join(downloadsDir, PYTHON_INSTALLER_NAME)
    const target = path.join(root, 'python312')
    const downloadInstaller = async () => {
      try { assertSafeRemoteUrl(PYTHON_INSTALLER_URL) } catch (cause) {
        throw new Error(`Python 安装包地址不可用：${msg(cause)}`)
      }
      logLine(`下载 Python 3.12 安装包（约 25 MB）：${redactUrl(PYTHON_INSTALLER_URL)}`)
      let reportedMb = 0
      const onProgress = (got, total) => {
        if (isStopped()) throw cancelError()
        const mb = Math.floor(Number(got || 0) / 1048576)
        if (mb > reportedMb) {
          reportedMb = mb
          const totalMb = total ? Math.floor(Number(total) / 1048576) : 0
          logLine(`下载进度：${mb} MB${totalMb ? ` / ${totalMb} MB` : ''}`)
        }
      }
      try {
        await download(PYTHON_INSTALLER_URL, installerPath, onProgress, {
          signal: activeToken && activeToken.controller ? activeToken.controller.signal : undefined,
          timeoutMs: T_DOWNLOAD,
        })
      } catch (cause) {
        if (isCancel(cause) || isStopped()) throw cancelError()
        throw new Error(`下载 Python 安装包失败：${msg(cause)}`)
      }
      if (isStopped()) throw cancelError()
      if (!(exists(installerPath) && fileSize(installerPath) > 0)) throw new Error('Python 安装包下载后不存在或为空')
    }
    const reusedCache = exists(installerPath) && fileSize(installerPath) > 0
    if (reusedCache) {
      logLine(`复用已下载的 Python 安装包：${installerPath}`)
    } else {
      await downloadInstaller()
    }
    let signature = await getAuthenticodeStatus(installerPath)
    /**
     * 审计 R2-12：缓存里的安装包可能上次下载损坏、或被代理/网络劫持成错误页。
     * 旧实现校验失败只抛错不删缓存 → 以后每次部署都复用同一坏文件、再也不下载。
     * 复用缓存校验失败时删除并重下一次（每轮仅重试一次，避免死循环）；新下载仍失败时
     * 保留现场报真实原因。
     */
    if (!signature.ok && reusedCache) {
      logLine(`已缓存的 Python 安装包校验失败（${signature.reason}），删除缓存并重新下载一次…`)
      try { fs.unlinkSync(installerPath) } catch (cause) {
        throw new Error(`Python 安装包签名校验未通过：${signature.reason}；且无法删除损坏的缓存：${msg(cause)}`)
      }
      await downloadInstaller()
      signature = await getAuthenticodeStatus(installerPath)
    }
    if (!signature.ok) throw new Error(`Python 安装包签名校验未通过：${signature.reason}`)
    logLine('安装包签名有效（Python Software Foundation），开始静默安装')
    const args = ['/quiet', 'InstallAllUsers=0', 'PrependPath=0', 'Include_pip=1', 'Include_venv=1', `TargetDir=${target}`]
    const result = await runCommand(installerPath, args, { timeoutMs: T_INSTALL })
    if (result.code !== 0 && result.code !== 3010) {
      throw new Error(`Python 安装器退出码 ${result.code}：${tailText(result.stderr || result.stdout) || '无输出'}`)
    }
    // 安装器返回后给文件系统一点时间落盘，再验证目标解释器
    await sleep(200)
    if (isStopped()) throw cancelError()
    const exe = path.join(target, 'python.exe')
    const check = await validatePythonCandidate({ exe, via: '自动安装' })
    if (!check.found) throw new Error(`Python 安装完成后仍不可用：${check.reason}`)
    return check.exe
  }

  /* ------------------------------------------------------------- 步骤 1 */

  async function stepPython(body, config, root) {
    beginStep('python')
    const candidates = collectPythonCandidates(body, config, root)
    let lastReason = ''
    for (const candidate of candidates) {
      if (isStopped()) throw cancelError()
      logLine(candidate.launcherArgs ? `检查 Python：py -3.12` : `检查 Python：${candidate.exe}`)
      const result = await validatePythonCandidate(candidate)
      if (result.found) {
        detected.python = {
          found: true,
          exe: result.exe,
          version: result.version,
          arch: result.arch,
          reason: `来自${result.reason}`,
        }
        endStep('python', 'ok', `Python ${result.version}（${result.arch} 位）：${result.exe}`)
        return { ok: true, exe: result.exe }
      }
      lastReason = result.reason
      logLine(`不可用：${result.reason}`)
    }
    if (body.pythonAutoInstall === true) {
      try {
        const installed = await installPython(root)
        detected.python = { found: true, exe: installed, version: OGA_PYTHON, arch: '64', reason: '自动安装（官网签名包）' }
        endStep('python', 'ok', `已自动安装 Python ${OGA_PYTHON}（64 位）：${installed}`)
        return { ok: true, exe: installed }
      } catch (cause) {
        if (isCancel(cause) || isStopped()) throw cancelError()
        lastReason = msg(cause)
        logLine(`自动安装不可用：${lastReason}`)
      }
    }
    const reason = lastReason || '未找到 Python 3.12（64 位）'
    detected.python = { found: false, exe: '', version: '', arch: '', reason }
    pushAction(pythonAction(reason))
    endStep('python', 'manual', `未找到可用的 Python 3.12（64 位）。${reason}`)
    return { manual: true }
  }

  /* ------------------------------------------------------------- 步骤 2 */

  async function stepVenv(pythonExe, root) {
    beginStep('venv')
    const venvDir = path.join(root, 'venv')
    const venvExe = venvPython(venvDir)
    if (exists(venvExe)) {
      const existing = await runCommand(venvExe, ['-c', VENV_PROBE], { timeoutMs: T_PY })
      if (existing.code === 0 && /3\s*,\s*12/.test(existing.stdout)) {
        detected.python = { ...detected.python, exe: venvExe, version: OGA_PYTHON, arch: '64', reason: '已有 venv 可用' }
        endStep('venv', 'ok', `已有可用的 venv（Python ${OGA_PYTHON}）：${venvExe}`)
        return { ok: true, exe: venvExe }
      }
      const detail = existing.code === 0
        ? `已有 venv 不是 Python ${OGA_PYTHON}（${trunc(lastLine(existing.stdout), 80)}）`
        : `已有 venv 无法启动（${tailText(existing.stderr) || '无输出'}）`
      endStep('venv', 'failed', `${detail}。脚本不删除目录：请手动删除 ${venvDir} 后重试。`)
      return { failed: true, detail: `${detail}（需要手动删除 ${venvDir}）` }
    }
    mkdirpUnderRoot(root, root)
    logLine(`创建 venv：${venvDir}`)
    const created = await runCommand(pythonExe, ['-m', 'venv', venvDir], {
      timeoutMs: T_VENV,
      env: pythonChildEnv(),
    })
    if (created.code !== 0) {
      const detail = `创建 venv 失败（退出码 ${created.code}）：${tailText(created.stderr || created.stdout) || '无输出'}`
      endStep('venv', 'failed', detail)
      return { failed: true, detail }
    }
    if (!exists(venvExe)) {
      const detail = `venv 创建后找不到解释器：${venvExe}`
      endStep('venv', 'failed', detail)
      return { failed: true, detail }
    }
    const check = await runCommand(venvExe, ['-c', VENV_PROBE], { timeoutMs: T_PY })
    if (!(check.code === 0 && /3\s*,\s*12/.test(check.stdout))) {
      const detail = `venv 里的 Python 不是 ${OGA_PYTHON}（退出码 ${check.code}，输出 ${trunc(lastLine(check.stdout), 60)}）`
      endStep('venv', 'failed', detail)
      return { failed: true, detail }
    }
    detected.python = { ...detected.python, exe: venvExe, version: OGA_PYTHON, arch: '64', reason: 'venv 已就绪' }
    endStep('venv', 'ok', `已创建 venv（Python ${OGA_PYTHON}）：${venvDir}`)
    return { ok: true, exe: venvExe }
  }

  /* ------------------------------------------------------------- 步骤 3 */

  function findWheelOnDisk(body, config, root) {
    if (body.wheelPath) {
      if (isFile(body.wheelPath)) return { kind: 'file', path: body.wheelPath, via: '面板指定' }
      logLine(`面板指定的 wheel 不存在：${body.wheelPath}`)
    }
    const dirs = []
    if (root) dirs.push(path.join(root, 'whl'))
    const sdk = resolveSdkRoot(body, config)
    if (sdk) {
      dirs.push(path.join(sdk.root, 'whl'))
      for (const child of listDirs(sdk.root)) dirs.push(path.join(child, 'whl'))
    }
    const seen = new Set()
    for (const dir of dirs) {
      const key = dir.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (!isDir(dir)) continue
      const picked = pickWheelName(listNames(dir))
      if (picked) return { kind: 'file', path: path.join(dir, picked), via: dir }
    }
    return null
  }

  async function installedWheelVersion(venvExe) {
    const result = await runCommand(venvExe, ['-c', WHEEL_VERSION_PROBE], { timeoutMs: T_PY })
    if (result.code !== 0) return ''
    const line = lastLine(result.stdout)
    return /^\d+\.\d+(?:\.\d+)?/.test(line) ? line.split(/\s+/)[0] : ''
  }

  async function stepWheel(body, config, root, venvExe) {
    beginStep('wheel')
    const local = findWheelOnDisk(body, config, root)
    let target = ''
    let args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input']
    if (local) {
      target = local.path
      logLine(`使用本地 wheel（${local.via}）：${target}`)
    } else if (body.indexUrl) {
      let safe
      try { safe = assertSafeRemoteUrl(body.indexUrl) } catch (cause) {
        const detail = `pip 索引源不被接受：${msg(cause)}`
        endStep('wheel', 'failed', detail)
        return { failed: true, detail }
      }
      target = `${OGA_WHEEL_PACKAGE}==${OGA_WHEEL_VERSION}`
      args = [...args, '--index-url', safe.href]
      logLine(`使用 pip 索引源：${redactUrl(safe.href)}`)
    } else {
      pushAction(wheelAction())
      endStep('wheel', 'manual', `未找到 AMD OGA wheel。${OGA_WHEEL_PACKAGE} ${OGA_WHEEL_VERSION} 随 AMD Ryzen AI 1.8 SDK 提供（在 SDK 的 whl 目录里），需要人工取得。`)
      return { manual: true }
    }
    args = [...args, target]
    logLine('安装 AMD OGA wheel（pip，最长 15 分钟）…')
    const result = await runCommand(venvExe, args, { timeoutMs: T_PIP, env: pythonChildEnv() })
    if (result.code !== 0) {
      const detail = `pip 安装失败（退出码 ${result.code}）：${tailText(result.stderr || result.stdout) || '无输出'}`
      endStep('wheel', 'failed', detail)
      return { failed: true, detail }
    }
    const version = await installedWheelVersion(venvExe)
    if (!version) {
      endStep('wheel', 'warn', `pip 返回成功，但无法确认 ${OGA_WHEEL_PACKAGE} 已安装（importlib.metadata 查询失败）。`)
      return { ok: true, warn: true }
    }
    if (version !== OGA_WHEEL_VERSION) {
      endStep('wheel', 'warn', `已安装 ${OGA_WHEEL_PACKAGE} ${version}，期望 ${OGA_WHEEL_VERSION}；可继续，但 AMD Ryzen AI 1.8 配套版本是 ${OGA_WHEEL_VERSION}。`)
      return { ok: true, warn: true }
    }
    endStep('wheel', 'ok', `已安装 ${OGA_WHEEL_PACKAGE} ${version}`)
    return { ok: true }
  }

  /* ------------------------------------------------------------- 步骤 4 */

  function isSdkRoot(dir) {
    if (!isDir(dir)) return false
    if (isFile(path.join(dir, 'deployment', 'onnx_custom_ops.dll'))) return true
    if (isDir(path.join(dir, 'LLM', 'lib'))) return true
    return false
  }

  function sdkCandidates(body, config) {
    const list = []
    const seen = new Set()
    const add = (dir, via) => {
      if (typeof dir !== 'string' || !dir.trim()) return
      const normalized = path.normalize(dir.trim())
      const key = normalized.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      list.push({ dir: normalized, via })
    }
    if (body.sdkRoot) add(body.sdkRoot, '面板指定')
    const configured = config && config.oga && config.oga.sdkRoot
    if (typeof configured === 'string' && configured.trim() && !pathError(configured, false, platform)) add(configured, '已保存配置')
    const fromEnv = envValue('RYZEN_AI_INSTALLATION_PATH')
    if (fromEnv && !pathError(fromEnv, false, platform)) add(fromEnv, '环境变量 RYZEN_AI_INSTALLATION_PATH')
    // 1.9.81：不写死盘符。Program Files 从环境变量来，空就不猜；显式 RYZENAI_DIR 优先。
    const programFiles = envValue('ProgramFiles')
    if (programFiles) {
      const ryzenDir = path.join(programFiles, 'RyzenAI')
      for (const dir of listDirs(ryzenDir)) add(dir, 'Program Files\\RyzenAI')
      for (const dir of listDirs(path.join(programFiles, 'AMD'))) {
        if (/^ryzenai/i.test(path.basename(dir))) add(dir, 'Program Files\\AMD')
      }
      for (const dir of listDirs(ryzenDir)) {
        if (/^1\.8/i.test(path.basename(dir))) add(dir, 'RyzenAI 1.8')
      }
    }
    const explicitSdk = envValue('RYZENAI_DIR')
    if (explicitSdk && !pathError(explicitSdk, false, platform)) add(explicitSdk, '环境变量 RYZENAI_DIR')
    return list
  }

  function resolveSdkRoot(body, config) {
    if (sdkCache !== undefined) return sdkCache
    let found = null
    for (const candidate of sdkCandidates(body, config)) {
      if (isStopped()) break
      if (!isSdkRoot(candidate.dir)) continue
      found = { root: candidate.dir, version: versionFromPath(candidate.dir), via: candidate.via }
      break
    }
    sdkCache = found
    return found
  }

  async function stepSdk(body, config) {
    beginStep('sdk')
    const sdk = resolveSdkRoot(body, config)
    if (sdk) {
      detected.sdk = { found: true, root: sdk.root, version: sdk.version, reason: `通过${sdk.via}找到` }
      endStep('sdk', 'ok', `AMD Ryzen AI SDK：${sdk.root}${sdk.version ? `（${sdk.version}）` : ''}`)
      return { ok: true, root: sdk.root, version: sdk.version }
    }
    detected.sdk = { found: false, root: '', version: '', reason: '未找到 AMD Ryzen AI SDK（缺少 deployment\\onnx_custom_ops.dll 或 LLM\\lib）' }
    logLine('未找到 AMD Ryzen AI SDK；SDK 需要人工从 AMD 官网下载安装。')
    pushAction(sdkAction())
    endStep('sdk', 'manual', '未找到 AMD Ryzen AI SDK。SDK 需人工从 AMD 下载安装（脚本不代下）。')
    return { ok: false, root: '', version: '' }
  }

  /* ------------------------------------------------------------- 步骤 5 */

  /** 扫描一个根目录（含自身，最多 maxDepth 层），返回目录列表；带总量预算防病态目录。 */
  function walkDirs(base, maxDepth) {
    const out = []
    const queue = [{ dir: base, depth: 0 }]
    let visited = 0
    while (queue.length) {
      const item = queue.shift()
      if (visited >= MAX_SCAN_DIRS) break
      if (!isDir(item.dir)) continue
      visited += 1
      out.push(item.dir)
      if (item.depth >= maxDepth) continue
      for (const name of listNames(item.dir)) {
        if (name.startsWith('.')) continue
        const full = path.join(item.dir, name)
        if (isDir(full)) queue.push({ dir: full, depth: item.depth + 1 })
      }
    }
    return out
  }

  function collectModelDirs(body, config, dataRoot, root) {
    const list = []
    const seen = new Set()
    const add = (dir, via) => {
      if (typeof dir !== 'string' || !dir.trim()) return
      const resolved = path.resolve(dir.trim())
      const key = resolved.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      list.push({ dir: resolved, via })
    }
    if (body.modelDir) add(body.modelDir, '面板指定')
    const configured = config && config.oga && config.oga.modelDir
    if (typeof configured === 'string' && configured.trim() && !pathError(configured, false, platform)) add(configured, '已保存配置')
    // 统一路径层给出的扫描起点：规范位置 `<dataRoot>/Mods/OGA`，再兼容旧 `<oga>/models`、`<dataRoot>/models`。
    for (const base of ogaModelScanDirs(dataRoot, root)) {
      for (const dir of walkDirs(base, 2)) {
        if (!isFile(path.join(dir, 'genai_config.json'))) continue
        add(dir, '扫描')
        if (list.length >= MAX_MODEL_CANDIDATES) return list
      }
    }
    return list
  }

  async function scanModels(body, config, dataRoot, root, pythonExe, sdkRoot) {
    const candidates = collectModelDirs(body, config, dataRoot, root)
    let lastReason = ''
    for (const candidate of candidates) {
      if (isStopped()) throw cancelError()
      logLine(`检查模型候选：${candidate.dir}`)
      const probeConfig = {
        ...(config || {}),
        oga: { pythonExe: pythonExe || '', sdkRoot: sdkRoot || '', modelDir: candidate.dir },
      }
      let info
      try {
        info = await probeOnce(probeConfig)
      } catch (cause) {
        if (isCancel(cause) || isStopped()) throw cancelError()
        lastReason = `探测失败：${msg(cause)}`
        logLine(`模型不可用：${lastReason}`)
        continue
      }
      if (info && info.available === true) return { found: true, dir: candidate.dir, info, lastReason: '' }
      lastReason = trunc(String((info && info.reason) || '不是可用的 AMD hybrid 模型'), 240)
      logLine(`模型不可用：${lastReason}`)
    }
    return { found: false, dir: '', info: null, lastReason }
  }

  async function stepModel(body, config, dataRoot, root, pythonExe, sdkRoot) {
    beginStep('model')
    const scanned = await scanModels(body, config, dataRoot, root, pythonExe, sdkRoot)
    if (scanned.found) {
      const contextWindow = Number(scanned.info && scanned.info.contextWindow) || 0
      detected.model = { found: true, dir: scanned.dir, reason: trunc(String(scanned.info.reason || '模型静态检查通过'), 240) }
      endStep('model', 'ok', `hybrid 模型：${scanned.dir}${contextWindow ? `（上下文 ${contextWindow} tokens）` : ''}`)
      return { ok: true, dir: scanned.dir, info: scanned.info }
    }
    detected.model = { found: false, dir: '', reason: scanned.lastReason || '未找到可用的 hybrid 模型包' }
    pushAction(modelAction(dataRoot))
    endStep('model', 'manual', `未找到可用的 hybrid 模型包。${detected.model.reason}`)
    return { ok: false, dir: '', info: null }
  }

  /* ------------------------------------------------------------- 步骤 6 */

  async function stepVerify(config, pythonExe, sdkRoot, modelDir) {
    beginStep('verify')
    const probeConfig = {
      ...(config || {}),
      oga: { pythonExe: pythonExe || '', sdkRoot: sdkRoot || '', modelDir: modelDir || '' },
    }
    let info = null
    try {
      info = await probeOnce(probeConfig)
    } catch (cause) {
      if (isCancel(cause) || isStopped()) throw cancelError()
      const detail = `依赖自检未能执行：${msg(cause)}`
      endStep('verify', 'warn', detail)
      return { ok: false, ready: false, installed: false }
    }
    const ready = info.ready === true
    const installed = info.installed === true
    const version = String(info.version || '')
    const reason = trunc(String(info.reason || ''), 240)
    const detail = `installed=${installed}，ready=${ready}${version ? `，版本 ${version}` : ''}${reason ? `；${reason}` : ''}`
    if (ready) endStep('verify', 'ok', detail)
    else endStep('verify', 'warn', detail)
    return { ok: ready, ready, installed }
  }

  /* ------------------------------------------------------------- 步骤 7 */

  async function stepConfig(config, ctx) {
    beginStep('config')
    const current = config && config.oga && typeof config.oga === 'object' ? config.oga : {}
    const desired = [
      ['pythonExe', ctx.pythonExe],
      ['sdkRoot', ctx.sdkRoot],
      ['modelDir', ctx.modelDir],
    ]
    const patch = {}
    let anyValue = false
    for (const [key, value] of desired) {
      const text = typeof value === 'string' && value.trim() ? path.normalize(value.trim()) : ''
      if (text) anyValue = true
      const before = typeof current[key] === 'string' && current[key].trim() ? path.normalize(current[key].trim()) : ''
      if (text && text !== before) patch[key] = text
    }
    if (!Object.keys(patch).length) {
      if (anyValue) endStep('config', 'ok', '配置已是目标值，无需写回。')
      else endStep('config', 'skipped', '没有可回填的路径（Python / SDK / 模型都未定位）。')
      return { ok: true }
    }
    if (isStopped()) throw cancelError()
    try {
      await saveConfig({ oga: patch })
    } catch (cause) {
      if (isCancel(cause)) throw cause
      const detail = `写配置失败：${msg(cause)}`
      endStep('config', 'failed', detail)
      return { failed: true, detail }
    }
    applied = { ...applied, ...patch }
    const pairs = Object.entries(patch).map(([key, value]) => `${key}=${value}`)
    logLine(`配置已回填：${pairs.join('，')}`)
    endStep('config', 'ok', `已回填 ${Object.keys(patch).join(' / ')}：${pairs.join('，')}`)
    return { ok: true }
  }

  /* ------------------------------------------------------- nextActions */

  function pythonAction(reason) {
    const detail = `自动安装未执行或不可用${reason ? `（${trunc(reason, 160)}）` : ''}。可在 python.org 下载 Python 3.12 的 Windows x64 安装包，或运行 winget install Python.Python.3.12；装好后回到面板重试。`
    return { id: 'python', title: '安装 Python 3.12（64 位）', detail, url: PYTHON_DOWNLOAD_PAGE }
  }

  function sdkAction() {
    return {
      id: 'sdk',
      title: '安装 AMD Ryzen AI 1.8 SDK',
      detail: 'Ryzen AI SDK 需要 AMD 账号从官网下载安装，脚本不代下；装好后重试，或把 SDK 根目录填进 oga.sdkRoot。',
      url: RYZEN_AI_PAGE,
    }
  }

  function wheelAction() {
    return {
      id: 'wheel',
      title: '准备 AMD OGA wheel',
      detail: `${OGA_WHEEL_PACKAGE} ${OGA_WHEEL_VERSION} 随 AMD Ryzen AI 1.8 SDK 提供（在 SDK 的 whl 目录里），需要人工取得；可用面板的 wheel 路径参数指定。`,
      url: RYZEN_AI_PAGE,
    }
  }

  function modelAction(dataRoot) {
    const target = dataRoot ? ogaModelsDir(dataRoot) : '<dataRoot>\\Mods\\OGA'
    return {
      id: 'model',
      title: '准备 AMD hybrid 模型包',
      detail: `需要 AMD Ryzen AI 1.8 的 hybrid 模型包：同一份模型图同时做 NPU prefill 与 iGPU decode（genai_config.json 带 RyzenAI hybrid_opt_*）。放到 ${target} 下再重试。`,
    }
  }

  /* --------------------------------------------------------- 任务收尾 */

  function finalize(nextStatus, detail) {
    if (nextStatus === 'failed') {
      for (const step of steps) {
        if (step.state === 'pending') {
          step.state = 'skipped'
          step.detail = '未执行（前序步骤失败）'
          step.finishedAt = now()
        } else if (step.state === 'running') {
          step.state = 'failed'
          step.detail = trunc(detail || step.detail || '失败', 600)
          step.finishedAt = now()
        }
      }
      error = trunc(String(detail || error || ''), 600)
    } else {
      skipPending('未执行')
    }
    status = isStopped() ? 'cancelled' : nextStatus
    finishedAt = now()
    current = ''
    bump()
  }

  function finalizeCancelled() {
    for (const step of steps) {
      if (step.state === 'running' || step.state === 'pending') {
        step.state = 'skipped'
        step.detail = '已取消'
        step.finishedAt = now()
      }
    }
    status = 'cancelled'
    finishedAt = now()
    current = ''
    bump()
  }

  async function runTask(ctx, body) {
    try {
      let venvExe = ''
      const python = await stepPython(body, ctx.config, ctx.root)
      if (python.manual) {
        skipStep('venv', '需要先完成 Python 3.12 安装')
        skipStep('wheel', '需要先完成 Python 3.12 安装')
      } else {
        const venv = await stepVenv(python.exe, ctx.root)
        if (venv.failed) return finalize('failed', venv.detail)
        venvExe = venv.exe
        ctx.pythonExe = venv.exe
        const wheel = await stepWheel(body, ctx.config, ctx.root, venvExe)
        if (wheel.failed) return finalize('failed', wheel.detail)
      }
      const sdk = await stepSdk(body, ctx.config)
      ctx.sdkRoot = sdk.root || ''
      const model = await stepModel(body, ctx.config, ctx.dataRoot, ctx.root, venvExe, ctx.sdkRoot)
      ctx.modelDir = model.dir || ''
      await stepVerify(ctx.config, venvExe, ctx.sdkRoot, ctx.modelDir)
      const configStep = await stepConfig(ctx.config, ctx)
      if (configStep.failed) return finalize('failed', configStep.detail)
      finalize('done')
    } catch (cause) {
      if (isCancel(cause) || isStopped()) return finalizeCancelled()
      if (current) endStep(current, 'failed', msg(cause))
      return finalize('failed', msg(cause))
    }
  }

  /* ---------------------------------------------------------- 对外接口 */

  async function start(rawBody) {
    if (!rawBody || typeof rawBody !== 'object' || rawBody.confirm !== true) {
      throw Object.assign(new Error('需要显式确认（body.confirm === true）'), { status: 428 })
    }
    if (running) throw Object.assign(new Error('OGA 部署任务已在运行，请等待完成或取消'), { status: 409 })
    if (disposed) throw Object.assign(new Error('部署引擎已释放（dispose 之后不能再 start）'), { status: 409 })

    const config = readConfig()
    const dataRoot = requireDataRoot(config)
    const body = normalizeBody(rawBody)
    const root = ogaRoot(dataRoot)

    status = 'running'
    // revision 跨任务保持单调递增：前端只要看到数字变了就刷新
    startedAt = now()
    finishedAt = null
    current = ''
    error = ''
    tail = []
    nextActions = []
    steps = STEP_DEFS.map(([id, title]) => ({ id, title, state: 'pending', detail: '', startedAt: null, finishedAt: null }))
    detected = freshDetected()
    applied = pickApplied(config)
    sdkCache = undefined
    activeToken = { cancelled: false, controller: new AbortController() }
    running = true
    bump()

    logLine(`开始部署 AMD OGA 环境：数据根 ${root}`)
    logLine(VERSION_NOTE)

    const ctx = { config, dataRoot, root, pythonExe: '', sdkRoot: '', modelDir: '' }
    // 直接调用（不是 Promise.resolve().then）：runTask 的同步前缀会立刻把第 1 步置成 running，
    // 这样 start() 返回的快照就已经有 current='python'，面板不用等一拍。
    let task
    try {
      task = runTask(ctx, body)
    } catch (cause) {
      task = Promise.reject(cause)
    }
    taskPromise = task
      .catch((cause) => {
        if (isCancel(cause)) return
        error = trunc(msg(cause), 600)
        if (status === 'running') finalize('failed', error)
      })
      .finally(() => { running = false })

    return snapshot()
  }

  function cancel() {
    // 只在真正 running 时动手：任务刚 finalize（status 已是 done/failed）时不再改写结果
    if (!running || status !== 'running') return snapshot()
    if (activeToken) {
      activeToken.cancelled = true
      try { if (activeToken.controller) activeToken.controller.abort() } catch { /* ignore */ }
    }
    status = 'cancelled'
    finishedAt = now()
    current = ''
    for (const step of steps) {
      if (step.state === 'running' || step.state === 'pending') {
        step.state = 'skipped'
        step.detail = '已取消'
        step.finishedAt = finishedAt
      }
    }
    bump()
    return snapshot()
  }

  async function detect() {
    if (running) return snapshot()
    if (detectPromise) return detectPromise
    detectPromise = (async () => {
      try {
        const config = readConfig()
        const dataRoot = softDataRoot(config)
        const root = dataRoot ? ogaRoot(dataRoot) : ''
        applied = pickApplied(config)
        sdkCache = undefined
        nextActions = []
        activeToken = { cancelled: false, controller: new AbortController() }
        bump()

        const candidates = collectPythonCandidates({}, config, root)
        let python = null
        let pythonReason = ''
        for (const candidate of candidates) {
          if (isStopped()) break
          const result = await validatePythonCandidate(candidate)
          if (result.found) { python = result; break }
          pythonReason = result.reason
        }
        if (python) {
          let exe = python.exe
          let reason = `来自${python.reason}`
          if (root) {
            const readyVenv = venvPython(path.join(root, 'venv'))
            if (exists(readyVenv)) { exe = readyVenv; reason = 'venv 已就绪' }
          }
          detected.python = { found: true, exe, version: python.version, arch: python.arch, reason }
        } else {
          detected.python = { found: false, exe: '', version: '', arch: '', reason: pythonReason || '未找到 Python 3.12（64 位）' }
        }

        const sdk = resolveSdkRoot({}, config)
        detected.sdk = sdk
          ? { found: true, root: sdk.root, version: sdk.version, reason: `通过${sdk.via}找到` }
          : { found: false, root: '', version: '', reason: '未找到 AMD Ryzen AI SDK（缺少 deployment\\onnx_custom_ops.dll 或 LLM\\lib）' }

        const scanned = await scanModels({}, config, dataRoot, root, python ? python.exe : '', sdk ? sdk.root : '')
        detected.model = scanned.found
          ? { found: true, dir: scanned.dir, reason: trunc(String(scanned.info.reason || '模型静态检查通过'), 240) }
          : { found: false, dir: '', reason: scanned.lastReason || '未找到可用的 hybrid 模型包' }

        const localWheel = findWheelOnDisk({}, config, root)
        if (!detected.python.found) pushAction(pythonAction(detected.python.reason))
        if (!detected.sdk.found) pushAction(sdkAction())
        if (!detected.model.found) pushAction(modelAction(dataRoot))
        if (!localWheel) pushAction(wheelAction())
        logLine(`环境检测：Python ${detected.python.found ? '✓' : '✗'} · SDK ${detected.sdk.found ? '✓' : '✗'} · 模型 ${detected.model.found ? '✓' : '✗'} · wheel ${localWheel ? '✓' : '✗'}`)
      } catch (cause) {
        if (!isCancel(cause)) logLine(`环境检测失败：${msg(cause)}`)
      } finally {
        detectPromise = null
        bump()
      }
      return snapshot()
    })()
    return detectPromise
  }

  function dispose() {
    disposed = true
    if (activeToken) {
      activeToken.cancelled = true
      try { if (activeToken.controller) activeToken.controller.abort() } catch { /* ignore */ }
    }
    if (running) {
      status = 'cancelled'
      finishedAt = now()
      current = ''
      for (const step of steps) {
        if (step.state === 'running' || step.state === 'pending') {
          step.state = 'skipped'
          step.detail = '已取消（引擎释放）'
          step.finishedAt = finishedAt
        }
      }
      bump()
    }
    taskPromise = null
  }

  return {
    state: () => snapshot(),
    start,
    cancel,
    detect,
    dispose,
  }
}
