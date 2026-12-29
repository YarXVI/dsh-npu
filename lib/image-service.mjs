/**
 * 开放原子生图服务（/v1/images/generations & 工作流 batch 共享）。
 *
 * 支持三种后端：
 *   1. sd-cpp        本地 stable-diffusion.cpp（GPU 租约互斥，用完自动卸载）
 *   2. openai-compat 外部/局域网 OpenAI 兼容生图端点（零本机显存）
 *   3. svg-card      内置零依赖图文卡片渲染（可由 ffmpeg 转为 PNG，兜底保证工作流开箱即用）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { probeSdCpp } from './sd-install.mjs'
import { assertSafeCompatUrl, fetchSafeCompatUrl } from './safe-fetch.mjs'
import { IMAGE_DIFFUSION_MODEL_RE } from './gguf-meta.mjs'

const execFileAsync = promisify(execFile)

function runSdCliWithProgress(exe, args, { timeoutMs = 300000, env, signal, totalSteps = 0, onStep } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const err = new Error('已取消')
      err.name = 'AbortError'
      return reject(err)
    }
    const child = spawn(exe, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }
    const killChild = (cb) => {
      let exited = false
      const done = () => { if (!exited) { exited = true; clearTimeout(wt); if (cb) cb() } }
      const wt = setTimeout(done, 3000)
      wt.unref?.()
      if (child.exitCode !== null || child.signalCode !== null) { done(); return }
      child.once('close', done)
      if (process.platform === 'win32' && child.pid) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => { try { child.kill() } catch { /* ignore */ } })
          killer.unref?.()
        } catch { try { child.kill() } catch { /* ignore */ } }
      } else {
        try { child.kill() } catch { /* ignore */ }
      }
    }
    const onAbort = () => {
      const err = new Error('已取消')
      err.name = 'AbortError'
      killChild(() => finish(err))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      killChild(() => finish(new Error(`sd-cli 执行超时（>${Math.round(timeoutMs / 1000)}s）`)))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const parseChunk = (buf) => {
      const text = String(buf || '')
      tail = (tail + text).slice(-1200)
      if (typeof onStep !== 'function') return
      const mStep = /(\d{1,4})\s*\/\s*(\d{1,4})/.exec(text)
      if (mStep) {
        const cur = Number(mStep[1])
        const tot = Number(mStep[2]) || totalSteps
        if (tot > 0 && cur >= 0 && cur <= tot) {
          onStep({ step: cur, totalSteps: tot, percent: Math.min(100, Math.round((cur / tot) * 100)) })
          return
        }
      }
      const mPct = /(\d{1,3})\s*%/.exec(text)
      if (mPct) {
        const pct = Math.min(100, Math.max(0, Number(mPct[1])))
        onStep({ step: totalSteps > 0 ? Math.round((pct / 100) * totalSteps) : 0, totalSteps, percent: pct })
      }
    }
    if (child.stdout) child.stdout.on('data', parseChunk)
    if (child.stderr) child.stderr.on('data', parseChunk)
    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (code === 0) finish()
      else finish(new Error(`sd-cli 退出码 ${code}${tail ? '：' + tail.trim().slice(-240) : ''}`))
    })
  })
}

export function buildDeviceEnv(deviceId, variant = '') {
  const did = String(deviceId == null ? '' : deviceId).trim()
  if (!/^\d+$/.test(did)) return process.env
  const v = String(variant || '').trim().toLowerCase()
  if (v.includes('cuda')) return { ...process.env, CUDA_VISIBLE_DEVICES: did }
  if (v.includes('rocm') || v.includes('hip')) return { ...process.env, HIP_VISIBLE_DEVICES: did }
  if (v.includes('vulkan')) return { ...process.env, GGML_VK_VISIBLE_DEVICES: did }
  return {
    ...process.env,
    CUDA_VISIBLE_DEVICES: did,
    HIP_VISIBLE_DEVICES: did,
    GGML_VK_VISIBLE_DEVICES: did,
  }
}

function isFile(p) {
  const s = String(p || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

function parseSize(sizeStr) {
  const m = String(sizeStr || '1280x720').match(/^(\d{2,5})\s*[xX×]\s*(\d{2,5})$/)
  if (!m) return { width: 1280, height: 720 }
  return {
    width: Math.max(256, Math.min(2048, Number(m[1]))),
    height: Math.max(256, Math.min(2048, Number(m[2]))),
  }
}

const SKIP_MOD_DIRS = new Set(['tts', 'asr', 'strata', 'flm', 'trash', 'runtimes', '.cache'])
const DIFFUSION_GGUF_RE = IMAGE_DIFFUSION_MODEL_RE

export function scanImageModels(dataRoot) {
  const root = String(dataRoot || '').trim()
  if (!root) return []
  const modsRoot = path.join(root, 'Mods')
  const seen = new Set()
  const out = []

  const walk = (dir, depth, insideImageDir) => {
    if (depth > 3) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        const lower = e.name.toLowerCase()
        if (depth === 0 && SKIP_MOD_DIRS.has(lower)) continue
        walk(full, depth + 1, insideImageDir || lower === 'image')
        continue
      }
      if (!e.isFile()) continue
      const isDiffExt = /\.(safetensors|ckpt)$/i.test(e.name)
      const isGguf = /\.gguf$/i.test(e.name)
      if (!isDiffExt && !(isGguf && (insideImageDir || DIFFUSION_GGUF_RE.test(e.name)))) continue
      const key = full.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      let bytes = 0
      try { bytes = fs.statSync(full).size } catch { /* ignore */ }
      const relPath = path.relative(modsRoot, full).replace(/\\/g, '/')
      out.push({
        id: e.name,
        name: e.name.replace(/\.(safetensors|gguf|ckpt)$/i, ''),
        relPath,
        path: full,
        bytes,
      })
    }
  }

  walk(modsRoot, 0, false)
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

export function createImageService(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const leaseMgr = opts.leaseMgr || null
  const mediaTools = opts.mediaTools || null
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const fetchOpt = typeof opts.fetch === 'function' ? opts.fetch : undefined
  const lookupOpt = typeof opts.lookup === 'function' ? opts.lookup : undefined

  let inFlight = 0
  const IDLE_PROGRESS = Object.freeze({ state: 'idle', step: 0, totalSteps: 0, percent: null, label: '', startedAt: 0 })
  const activeProgress = new Map()

  function currentProgress() {
    let latest = null
    for (const p of activeProgress.values()) latest = p
    return latest ? { ...latest } : { ...IDLE_PROGRESS }
  }

  function assertSafeCompatEndpoint(raw) {
    return assertSafeCompatUrl(raw, '外部生图服务').toString().replace(/\/+$/, '')
  }

  function resolveConfig() {
    const c = getConfig() || {}
    const media = c.media && typeof c.media === 'object' ? c.media : {}
    const img = media.image && typeof media.image === 'object' ? media.image : {}
    const models = scanImageModels(c.dataRoot)
    const configured = String(img.backend || 'auto').toLowerCase()
    const sdProbe = probeSdCpp(c.dataRoot, img.exePath)
    const exe = sdProbe.available ? sdProbe.exe : String(img.exePath || '').trim()
    const endpoint = String(img.endpoint || '').trim()
    const safeCfgModel = !!(img.model && !/^(\\\\|\/\/)/.test(String(img.model)) && isFile(img.model))
    let resolved = 'svg-card'
    if (configured === 'openai-compat' && endpoint) resolved = 'openai-compat'
    else if (configured === 'sd-cpp' && sdProbe.available && (safeCfgModel || models.length)) resolved = 'sd-cpp'
    else if (configured === 'svg-card') resolved = 'svg-card'
    else if (configured === 'auto') {
      if (endpoint) resolved = 'openai-compat'
      else if (sdProbe.available && (safeCfgModel || models.length)) resolved = 'sd-cpp'
      else resolved = 'svg-card'
    }
    return { c, img, models, sdProbe, exe, endpoint, resolved }
  }

  function status() {
    const { c, img, models, sdProbe, exe, endpoint, resolved } = resolveConfig()
    return {
      available: true,
      backend: String(img.backend || 'auto'),
      resolvedBackend: resolved,
      exe,
      sdRuntime: {
        available: !!sdProbe.available,
        variant: sdProbe.variant || '',
        version: sdProbe.version || '',
        source: sdProbe.source || '',
      },
      endpoint,
      modelsDir: c.dataRoot ? path.join(c.dataRoot, 'Mods', 'Image') : '',
      models,
      vramMB: resolved === 'sd-cpp' ? (Number(img.vramMB) || 8192) : 0,
      ramMB: resolved === 'sd-cpp' ? (Number(img.ramMB) || 4096) : 0,
      busy: inFlight > 0,
      progress: currentProgress(),
    }
  }

  async function generate(req = {}, callOpts = {}) {
    const prompt = String(req.prompt || req.title || '').trim()
    if (!prompt) {
      const e = new Error('缺少必填参数 prompt')
      e.status = 400
      throw e
    }
    const { c, img, models, sdProbe, exe, endpoint, resolved } = resolveConfig()
    const { width, height } = parseSize(req.size || img.size || '1024x1024')
    const priority = callOpts.priority === 'batch' ? 'batch' : 'interactive'
    const signal = callOpts.signal

    let lease = null
    if (leaseMgr) {
      lease = await leaseMgr.acquire('image-gen', { priority, reason: `image:${resolved}`, signal })
    }
    inFlight += 1
    try {
      if (resolved === 'openai-compat') {
        const safeEndpoint = assertSafeCompatEndpoint(endpoint)
        const headers = { 'content-type': 'application/json' }
        if (img.apiKey) headers.authorization = 'Bearer ' + img.apiKey
        const r = await fetchSafeCompatUrl(safeEndpoint + '/v1/images/generations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: req.model || img.model || 'default',
            prompt,
            size: `${width}x${height}`,
            n: Math.max(1, Math.min(4, Number(req.n) || 1)),
            response_format: 'b64_json',
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
        }, { label: '外部生图服务', fetch: fetchOpt, lookup: lookupOpt })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) {
          const e = new Error((data && data.error && data.error.message) || `外部生图服务返回 HTTP ${r.status}`)
          e.status = r.status || 502
          throw e
        }
        const items = Array.isArray(data.data) ? data.data : []
        if (req.outputPath && items[0] && items[0].b64_json) {
          const actualOut = /\.svg$/i.test(String(req.outputPath)) ? String(req.outputPath).replace(/\.svg$/i, '.png') : req.outputPath
          fs.mkdirSync(path.dirname(actualOut), { recursive: true })
          fs.writeFileSync(actualOut, Buffer.from(items[0].b64_json, 'base64'))
          items[0].path = actualOut
        }
        return { created: Math.floor(Date.now() / 1000), backend: 'openai-compat', data: items }
      }

      if (resolved === 'sd-cpp') {
        const dataRoot = String((c && c.dataRoot) || '').trim()
        const reqModelRaw = String(req.model || '').trim()
        let reqModelOk = ''
        if (reqModelRaw && !/^(\\\\|\/\/)/.test(reqModelRaw)) {
          const absReq = path.resolve(reqModelRaw)
          const matched = models.find((m) => m && m.path && path.resolve(m.path).toLowerCase() === absReq.toLowerCase())
          if (matched) reqModelOk = matched.path
          else if (dataRoot) {
            const modsBase = path.resolve(path.join(dataRoot, 'Mods'))
            const rel = path.relative(modsBase, absReq)
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && isFile(absReq)) reqModelOk = absReq
          }
        }
        const modelPath = reqModelOk
          || ((img.model && !/^(\\\\|\/\/)/.test(String(img.model)) && isFile(img.model)) ? img.model : '')
          || (models[0] ? models[0].path : '')
        if (!modelPath) throw new Error('未找到可用的 stable-diffusion.cpp 模型文件（Mods/Image）')
        const hasExplicitOut = !!req.outputPath
        const normalizedExplicitOut = hasExplicitOut && /\.svg$/i.test(String(req.outputPath))
          ? String(req.outputPath).replace(/\.svg$/i, '.png')
          : req.outputPath
        const outPath = hasExplicitOut ? normalizedExplicitOut : path.join(os.tmpdir(), `dsh-npu-img-${crypto.randomUUID()}.png`)
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        const totalSteps = Math.max(1, Math.min(100, Math.round(Number(req.steps) || Number(img.steps) || 20)))
        const args = [
          '-m', modelPath,
          '-p', prompt,
          '-W', String(width),
          '-H', String(height),
          '--steps', String(totalSteps),
          '-o', outPath,
        ]
        const effNeg = req.negative_prompt != null ? String(req.negative_prompt).trim() : String(img.negativePrompt || '').trim()
        if (effNeg) args.push('-n', effNeg)
        if (req.seed != null) {
          const seedNum = Number(req.seed)
          if (Number.isFinite(seedNum)) args.push('-s', String(Math.trunc(seedNum)))
        }
        const effCfg = req.cfg_scale != null ? req.cfg_scale : img.cfgScale
        if (effCfg != null && effCfg !== '') {
          const cfgScale = Number(effCfg)
          if (Number.isFinite(cfgScale)) args.push('--cfg-scale', String(Math.max(0, Math.min(30, cfgScale))))
        }
        const progId = crypto.randomUUID()
        const progState = { state: 'running', step: 0, totalSteps, percent: 0, label: '正在生成图片…', startedAt: Date.now() }
        activeProgress.set(progId, progState)
        try {
          await runSdCliWithProgress(exe, args, {
            timeoutMs: 300000,
            env: buildDeviceEnv(img.deviceId, sdProbe && sdProbe.variant),
            signal,
            totalSteps,
            onStep: (p) => {
              Object.assign(progState, p, { label: `生图第 ${p.step}/${p.totalSteps} 步` })
            },
          })
          const b64 = fs.readFileSync(outPath).toString('base64')
          return {
            created: Math.floor(Date.now() / 1000),
            backend: 'sd-cpp',
            data: [{ b64_json: b64, path: hasExplicitOut ? outPath : '', mime: 'image/png', revised_prompt: prompt }],
          }
        } finally {
          activeProgress.delete(progId)
          if (!hasExplicitOut) {
            try { fs.rmSync(outPath, { force: true }) } catch { /* ignore */ }
          }
        }
      }

      if (!mediaTools) {
        const e = new Error('mediaTools 未初始化，无法渲染图文卡片')
        e.status = 503
        throw e
      }
      // 内置零依赖图文卡片渲染（自动兜底）
      const svgText = mediaTools.renderSvgCard({
        title: req.title || prompt.slice(0, 32),
        body: req.subtitle || req.body || prompt,
        badge: req.badge || `CARD ${String(Number(req.index) || 1).padStart(2, '0')}`,
        index: Number(req.index) || 1,
        total: Number(req.total) || 1,
        width,
        height,
      })
      const hasExplicitOut = !!req.outputPath
      const baseOut = hasExplicitOut ? req.outputPath : path.join(os.tmpdir(), `dsh-npu-card-${crypto.randomUUID()}.svg`)
      fs.mkdirSync(path.dirname(baseOut), { recursive: true })
      const wantPng = /\.png$/i.test(baseOut)
      const svgPath = wantPng ? baseOut.replace(/\.png$/i, '.svg') : baseOut
      try {
        fs.writeFileSync(svgPath, svgText, 'utf8')
        let finalPath = svgPath
        let mime = 'image/svg+xml'
        if (wantPng && mediaTools) {
          try {
            const ff = await mediaTools.detectFfmpeg()
            if (ff.available) {
              await mediaTools.renderCardPng({
                ffmpegExe: ff.exe,
                svgPath,
                pngPath: baseOut,
                title: req.title || prompt.slice(0, 32),
                body: req.subtitle || req.body || prompt,
                badge: req.badge || `CARD ${String(Number(req.index) || 1).padStart(2, '0')}`,
                index: Number(req.index) || 1,
                width,
                height,
              })
              finalPath = baseOut
              mime = 'image/png'
            }
          } catch (e) {
            log(`[image] PNG 栅格化回退为 SVG：${(e && e.message) || e}`)
          }
        }
        const b64 = fs.readFileSync(finalPath).toString('base64')
        return {
          created: Math.floor(Date.now() / 1000),
          backend: 'svg-card',
          data: [{ b64_json: b64, path: hasExplicitOut ? finalPath : '', svgPath: hasExplicitOut ? svgPath : '', mime, revised_prompt: prompt }],
        }
      } finally {
        if (!hasExplicitOut) {
          try { fs.rmSync(svgPath, { force: true }) } catch { /* ignore */ }
          if (wantPng) {
            try { fs.rmSync(baseOut, { force: true }) } catch { /* ignore */ }
          }
        }
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      if (lease) lease.release()
    }
  }

  return { status, generate }
}
