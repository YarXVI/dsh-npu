/**
 * 开放原子生视频服务（/v1/videos/generations & 异步任务 /v1/videos/jobs/:id）。
 *
 * 支持三种后端：
 *   1. sd-cpp          本地 stable-diffusion.cpp（-M vid_gen，支持 T2V 与 I2V，GPU 租约互斥）
 *   2. openai-compat   外部/局域网生视频端点（远程执行时零本机显存占用）
 *   3. ffmpeg-kenburns 内置确定性动态镜头合成（静态图 → 平滑 Ken Burns MP4，纯 CPU 0 显存）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { probeSdCpp } from './sd-install.mjs'
import { assertSafeCompatUrl, fetchSafeCompatUrl } from './safe-fetch.mjs'
import { VIDEO_DIFFUSION_MODEL_RE } from './gguf-meta.mjs'

const execFileAsync = promisify(execFile)

function runSdCliWithProgress(exe, args, { timeoutMs = 900000, env, signal, totalSteps = 0, onStep } = {}) {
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

const SKIP_MOD_DIRS = new Set(['tts', 'asr', 'strata', 'flm', 'trash', 'runtimes', '.cache'])
const VIDEO_MODEL_RE = VIDEO_DIFFUSION_MODEL_RE

function isFile(p) {
  const s = String(p || '').trim()
  if (!s || /^(?:\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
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

/** 扫描 <dataRoot>/Mods 中的本地生视频模型（Mods/Video 或命中视频扩散关键词的权重） */
export function scanVideoModels(dataRoot) {
  const root = String(dataRoot || '').trim()
  if (!root) return []
  const modsRoot = path.join(root, 'Mods')
  const seen = new Set()
  const out = []

  const walk = (dir, depth, insideVideoDir) => {
    if (depth > 3) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        const lower = e.name.toLowerCase()
        if (depth === 0 && SKIP_MOD_DIRS.has(lower)) continue
        walk(full, depth + 1, insideVideoDir || lower === 'video')
        continue
      }
      if (!e.isFile()) continue
      if (!/\.(safetensors|ckpt|gguf)$/i.test(e.name)) continue
      if (!insideVideoDir && !VIDEO_MODEL_RE.test(e.name)) continue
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

function alignVideoFrames(rawFrames) {
  const n = Math.max(9, Math.min(129, Math.round(Number(rawFrames) || 33)))
  return Math.floor((n - 1) / 4) * 4 + 1
}

export function createVideoService(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const leaseMgr = opts.leaseMgr || null
  const mediaTools = opts.mediaTools || null
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const fetchOpt = typeof opts.fetch === 'function' ? opts.fetch : undefined
  const lookupOpt = typeof opts.lookup === 'function' ? opts.lookup : undefined

  const jobs = new Map()
  const MAX_JOBS = 100
  const MAX_ACTIVE_JOBS = 10
  let inFlight = 0
  const IDLE_PROGRESS = Object.freeze({ state: 'idle', step: 0, totalSteps: 0, percent: null, label: '', startedAt: 0 })
  const activeProgress = new Map()

  function currentProgress() {
    let latest = null
    for (const p of activeProgress.values()) latest = p
    return latest ? { ...latest } : { ...IDLE_PROGRESS }
  }

  function isWithinDir(baseDir, targetPath) {
    if (!baseDir || !targetPath) return false
    const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath))
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  function resolveSafeModsFile(rawPath, dataRoot, knownModels = []) {
    const raw = String(rawPath || '').trim()
    if (!raw || /^(\\\\|\/\/)/.test(raw)) return ''
    const abs = path.resolve(raw)
    const matched = knownModels.find((m) => m && m.path && path.resolve(m.path).toLowerCase() === abs.toLowerCase())
    if (matched && isFile(matched.path)) return matched.path
    if (dataRoot && isWithinDir(path.join(dataRoot, 'Mods'), abs) && isFile(abs)) return abs
    return ''
  }

  const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.svg'])
  function resolveSafeImagePath(rawPath, dataRoot, restrictToRoots = false) {
    const raw = String(rawPath || '').trim()
    if (!raw || /^(\\\\|\/\/)/.test(raw)) return ''
    const abs = path.resolve(raw)
    const ext = path.extname(abs).toLowerCase()
    if (!IMAGE_EXTS.has(ext) || !isFile(abs)) return ''
    if (restrictToRoots) {
      const allowed = (dataRoot && isWithinDir(dataRoot, abs)) || isWithinDir(os.tmpdir(), abs)
      if (!allowed) return ''
    }
    return abs
  }

  function assertSafeCompatEndpoint(raw) {
    return assertSafeCompatUrl(raw, '外部生视频服务').toString().replace(/\/+$/, '')
  }

  function pruneJobs() {
    if (jobs.size < MAX_JOBS) return
    for (const [k, j] of jobs) {
      if (jobs.size < MAX_JOBS) break
      if (j.status !== 'queued' && j.status !== 'running') jobs.delete(k)
    }
  }

  function resolveConfig() {
    const c = getConfig() || {}
    const media = c.media && typeof c.media === 'object' ? c.media : {}
    const vid = media.video && typeof media.video === 'object' ? media.video : {}
    const img = media.image && typeof media.image === 'object' ? media.image : {}
    const configured = String(vid.backend || 'auto').toLowerCase()
    const endpoint = String(vid.endpoint || '').trim()
    const models = scanVideoModels(c.dataRoot)
    const manualExe = String(vid.exePath || img.exePath || '').trim()
    const sdProbe = probeSdCpp(c.dataRoot, manualExe)
    const hasLocalModel = (vid.model && !/^(\\\\|\/\/)/.test(String(vid.model)) && isFile(vid.model)) || models.length > 0

    let resolved = 'ffmpeg-kenburns'
    if (configured === 'openai-compat' && endpoint) resolved = 'openai-compat'
    else if (configured === 'sd-cpp' && sdProbe.available && hasLocalModel) resolved = 'sd-cpp'
    else if (configured === 'ffmpeg-kenburns') resolved = 'ffmpeg-kenburns'
    else if (configured === 'auto') {
      if (endpoint) resolved = 'openai-compat'
      else if (sdProbe.available && hasLocalModel) resolved = 'sd-cpp'
      else resolved = 'ffmpeg-kenburns'
    }
    return { c, vid, models, sdProbe, exe: sdProbe.exe || '', endpoint, resolved }
  }

  /** 同步状态快照（供资源租约调度器同步查询，避免把 Promise 当对象读取） */
  function statusSync() {
    const { c, vid, models, sdProbe, exe, endpoint, resolved } = resolveConfig()
    return {
      backend: String(vid.backend || 'auto'),
      resolvedBackend: resolved,
      exe,
      sdRuntime: {
        available: !!sdProbe.available,
        variant: sdProbe.variant || '',
        version: sdProbe.version || '',
        source: sdProbe.source || '',
      },
      endpoint,
      modelsDir: c.dataRoot ? path.join(c.dataRoot, 'Mods', 'Video') : '',
      models,
      vramMB: resolved === 'sd-cpp' ? (Number(vid.vramMB) || 12288) : 0,
      ramMB: resolved === 'sd-cpp' ? (Number(vid.ramMB) || 6144) : (resolved === 'ffmpeg-kenburns' ? 512 : 0),
      busy: inFlight > 0,
      progress: currentProgress(),
      activeJobs: Array.from(jobs.values()).filter((j) => j.status === 'queued' || j.status === 'running').length,
    }
  }

  async function status() {
    const snap = statusSync()
    const ff = mediaTools ? await mediaTools.detectFfmpeg() : { available: false }
    return {
      available: snap.resolvedBackend === 'openai-compat' || snap.resolvedBackend === 'sd-cpp' || ff.available,
      ...snap,
      ffmpegAvailable: ff.available,
    }
  }

  async function generate(req = {}, callOpts = {}) {
    const { c, vid, models, sdProbe, exe, endpoint, resolved } = resolveConfig()
    const dataRoot = String((c && c.dataRoot) || '').trim()
    const priority = callOpts.priority === 'batch' ? 'batch' : 'interactive'
    const signal = callOpts.signal
    const restrictPaths = callOpts.restrictPaths === true
    let lease = null
    if (leaseMgr && (resolved === 'sd-cpp' || resolved === 'ffmpeg-kenburns')) {
      lease = await leaseMgr.acquire('video-gen', { priority, reason: `video:${resolved}`, signal })
    }
    inFlight += 1
    try {
      if (resolved === 'openai-compat') {
        const safeEndpoint = assertSafeCompatEndpoint(endpoint)
        const headers = { 'content-type': 'application/json' }
        if (vid.apiKey) headers.authorization = 'Bearer ' + vid.apiKey
        const r = await fetchSafeCompatUrl(safeEndpoint + '/v1/videos/generations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: req.model || vid.model || 'default',
            prompt: String(req.prompt || ''),
            duration: Number(req.durationSec) || 4,
            width: Number(req.width) || 1280,
            height: Number(req.height) || 720,
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000),
        }, { label: '外部生视频服务', fetch: fetchOpt, lookup: lookupOpt })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) {
          const e = new Error((data && data.error && data.error.message) || `外部生视频服务返回 HTTP ${r.status}`)
          e.status = r.status || 502
          throw e
        }
        return { backend: 'openai-compat', ...data }
      }

      if (resolved === 'sd-cpp') {
        const reqModelOk = resolveSafeModsFile(req.model, dataRoot, models)
        const modelPath = reqModelOk
          || ((vid.model && !/^(\\\\|\/\/)/.test(String(vid.model)) && isFile(vid.model)) ? vid.model : '')
          || (models[0] ? models[0].path : '')
        if (!modelPath) {
          const e = new Error('未找到可用的本地视频扩散模型（请放入 Mods/Video 或选择模型）')
          e.status = 400
          throw e
        }
        if (!exe || !isFile(exe)) {
          const e = new Error('未检测到 stable-diffusion.cpp 可执行文件，请先在「模型 → 推理引擎与更新」安装')
          e.status = 503
          throw e
        }
        const width = Math.max(256, Math.min(1920, Number(req.width) || 832))
        const height = Math.max(256, Math.min(1920, Number(req.height) || 480))
        const fps = Math.max(8, Math.min(30, Number(req.fps) || 16))
        const durationSec = Math.max(1, Math.min(10, Number(req.durationSec) || 3))
        const videoFrames = alignVideoFrames(req.videoFrames || Math.round(durationSec * fps))
        const wantPath = req.outputPath || path.join(os.tmpdir(), `dsh-npu-vid-${crypto.randomUUID()}.mp4`)
        const needTranscode = /\.mp4$/i.test(wantPath)
        const rawOut = needTranscode ? wantPath.replace(/\.mp4$/i, '.avi') : wantPath
        fs.mkdirSync(path.dirname(rawOut), { recursive: true })

        const args = [
          '-M', 'vid_gen',
          '--diffusion-model', modelPath,
          '-p', String(req.prompt || ''),
          '-W', String(width),
          '-H', String(height),
          '--video-frames', String(videoFrames),
          '--fps', String(fps),
          '--offload-to-cpu',
          '-o', rawOut,
        ]
        const safeInitImg = resolveSafeImagePath(req.imagePath, dataRoot, restrictPaths)
        if (safeInitImg) {
          args.push('--init-img', safeInitImg)
        }
        const effNeg = req.negative_prompt != null ? String(req.negative_prompt).trim() : String(vid.negativePrompt || '').trim()
        if (effNeg) args.push('-n', effNeg)
        const effectiveSteps = Math.max(1, Math.min(100, Math.round(Number(req.steps) || Number(vid.steps) || 12)))
        if (effectiveSteps > 0) args.push('--steps', String(effectiveSteps))
        const effCfg = req.cfg_scale != null ? req.cfg_scale : vid.cfgScale
        if (effCfg != null && effCfg !== '') {
          const cfgScale = Number(effCfg)
          if (Number.isFinite(cfgScale)) args.push('--cfg-scale', String(Math.max(0, Math.min(30, cfgScale))))
        }
        const safeVae = resolveSafeModsFile(req.vae, dataRoot)
        if (safeVae) args.push('--vae', safeVae)
        if (req.seed != null) {
          const seedNum = Number(req.seed)
          if (Number.isFinite(seedNum)) args.push('-s', String(Math.trunc(seedNum)))
        }

        let finalPath = rawOut
        const progId = crypto.randomUUID()
        const progState = { state: 'running', step: 0, totalSteps: effectiveSteps, percent: 0, label: '正在生成视频…', startedAt: Date.now() }
        activeProgress.set(progId, progState)
        try {
          await runSdCliWithProgress(exe, args, {
            timeoutMs: 900000,
            env: buildDeviceEnv(vid.deviceId, sdProbe && sdProbe.variant),
            signal,
            totalSteps: effectiveSteps,
            onStep: (p) => {
              Object.assign(progState, p, { label: `生视频第 ${p.step}/${p.totalSteps} 步` })
            },
          })
          if (!isFile(rawOut)) {
            const e = new Error('stable-diffusion.cpp 已退出但未生成预期视频文件')
            e.status = 502
            throw e
          }
          if (needTranscode) {
            if (!mediaTools) {
              const e = new Error('mediaTools 未初始化，无法将视频转码为 MP4')
              e.status = 503
              throw e
            }
            const ff = await mediaTools.detectFfmpeg()
            if (!ff.available) {
              const e = new Error('未检测到 ffmpeg，无法将视频转码为 MP4')
              e.status = 503
              throw e
            }
            await execFileAsync(ff.exe, [
              '-y', '-i', rawOut,
              '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
              '-movflags', '+faststart',
              wantPath,
            ], { timeout: 180000, windowsHide: true, ...(signal ? { signal } : {}) })
            if (!isFile(wantPath)) {
              const e = new Error('ffmpeg 转码完成但未生成目标 MP4 文件')
              e.status = 502
              throw e
            }
            finalPath = wantPath
          }
        } catch (err) {
          if (needTranscode || !req.outputPath) {
            try { fs.rmSync(rawOut, { force: true }) } catch { /* ignore */ }
          }
          if (!req.outputPath && wantPath !== rawOut) {
            try { fs.rmSync(wantPath, { force: true }) } catch { /* ignore */ }
          }
          throw err
        } finally {
          activeProgress.delete(progId)
          if (needTranscode) {
            try { fs.rmSync(rawOut, { force: true }) } catch { /* ignore */ }
          }
        }
        return {
          created: Math.floor(Date.now() / 1000),
          backend: 'sd-cpp',
          path: finalPath,
          durationSec: Number((videoFrames / fps).toFixed(2)),
          videoFrames,
          fps,
        }
      }

      const ff = mediaTools ? await mediaTools.detectFfmpeg() : { available: false }
      if (!ff.available) {
        const e = new Error('未检测到 ffmpeg，无法合成动态视频片段')
        e.status = 503
        throw e
      }
      const rawImagePath = String(req.imagePath || '').trim()
      if (!rawImagePath) {
        const e = new Error('ffmpeg-kenburns 模式需要提供 imagePath（首帧图片路径）')
        e.status = 400
        throw e
      }
      const imagePath = resolveSafeImagePath(rawImagePath, dataRoot, restrictPaths)
      if (!imagePath) {
        const e = new Error('imagePath 无效或超出允许目录范围')
        e.status = 403
        throw e
      }
      const outPath = req.outputPath || path.join(os.tmpdir(), `dsh-npu-clip-${crypto.randomUUID()}.mp4`)
      const res = await mediaTools.composeKenBurnsClip({
        ffmpegExe: ff.exe,
        imagePath,
        durationSec: Math.max(1, Math.min(30, Number(req.durationSec) || 4)),
        outputPath: outPath,
        width: Math.max(256, Math.min(1920, Number(req.width) || 1280)),
        height: Math.max(256, Math.min(1920, Number(req.height) || 720)),
        fps: Math.max(8, Math.min(60, Number(req.fps) || 30)),
        motion: req.motion || 'zoom-in',
        signal,
      })
      return {
        created: Math.floor(Date.now() / 1000),
        backend: 'ffmpeg-kenburns',
        path: res.path,
        durationSec: res.durationSec,
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      if (lease) lease.release()
    }
  }

  function createJob(req = {}, jobOpts = {}) {
    let activeCount = 0
    for (const j of jobs.values()) {
      if (j.status === 'queued' || j.status === 'running') activeCount += 1
    }
    if (activeCount >= MAX_ACTIVE_JOBS) {
      const e = new Error('视频任务队列已满，请等待现有任务完成')
      e.status = 429
      throw e
    }
    pruneJobs()
    const id = 'vid_' + crypto.randomBytes(6).toString('hex')
    const job = {
      id,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      result: null,
      error: '',
    }
    jobs.set(id, job)
    const wrap = typeof jobOpts.wrap === 'function' ? jobOpts.wrap : (fn) => fn()
    const runOpts = {
      priority: jobOpts.priority === 'batch' ? 'batch' : 'interactive',
      ...(jobOpts.restrictPaths === true ? { restrictPaths: true } : {}),
    }
    Promise.resolve().then(async () => {
      job.status = 'running'
      job.updatedAt = Date.now()
      try {
        job.result = await wrap(() => generate(req, runOpts))
        job.status = 'done'
      } catch (e) {
        job.status = 'failed'
        job.error = String((e && e.message) || e)
        log(`[video] 异步任务 ${id} 失败：${job.error}`)
      } finally {
        job.updatedAt = Date.now()
      }
    })
    return { ...job }
  }

  function getJob(id) {
    const j = jobs.get(String(id || ''))
    return j ? { ...j } : null
  }

  function listJobs() {
    return Array.from(jobs.values()).slice(-20).reverse()
  }

  return { status, statusSync, generate, createJob, getJob, listJobs }
}
