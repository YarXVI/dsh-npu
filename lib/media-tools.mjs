/**
 * 确定性媒体加工工具层（零 GPU 显存占用，基于系统 ffmpeg 与纯 JS SVG/WAV）。
 *
 * 能力：
 *   - detectFfmpeg()        自动探测配置 / PATH / WinGet / dataRoot 下的 ffmpeg
 *   - probeWavDurationSec() 纯 JS 解析 WAV 头计算精确时长
 *   - buildSrt()            生成标准 UTF-8 .srt 字幕
 *   - renderSvgCard()       生成高质量矢量图文卡片（XML 转义 + 自动换行）
 *   - renderCardPng()       将卡片渲染为 PNG（供 ffmpeg 图生视频 / 静态封面使用）
 *   - composeKenBurnsClip() 用 ffmpeg zoompan 生成平滑推拉摇移 MP4 片段
 *   - composeFinalVideo()   拼接视频片段 + 旁白音频 + 可选 BGM + 字幕成片
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function isFile(p) {
  const s = String(p || '')
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
}

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 按视觉宽度换行（CJK 字符按 2 宽度，ASCII 按 1 宽度） */
export function wrapText(text, maxUnits = 28, maxLines = 4) {
  const raw = String(text || '').replace(/\r?\n/g, ' ').trim()
  if (!raw) return []
  const lines = []
  let cur = ''
  let width = 0
  for (const ch of raw) {
    const cw = /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1
    if (width + cw > maxUnits && cur.length > 0) {
      lines.push(cur.trim())
      if (lines.length >= maxLines) {
        const last = lines[lines.length - 1]
        lines[lines.length - 1] = last.length > 1 ? last.slice(0, -1) + '…' : last
        return lines
      }
      cur = ch
      width = cw
    } else {
      cur += ch
      width += cw
    }
  }
  if (cur.trim()) lines.push(cur.trim())
  return lines
}

export async function detectFfmpeg(cfg = {}) {
  const media = cfg && cfg.media && typeof cfg.media === 'object' ? cfg.media : {}
  const dataRoot = String((cfg && cfg.dataRoot) || '').trim()
  const localAppData = process.env.LOCALAPPDATA || ''
  const managedFfmpeg = []
  if (dataRoot) {
    const ffRoot = path.join(dataRoot, 'runtimes', 'ffmpeg')
    managedFfmpeg.push(path.join(ffRoot, 'ffmpeg.exe'), path.join(ffRoot, 'bin', 'ffmpeg.exe'))
    try {
      for (const e of fs.readdirSync(ffRoot, { withFileTypes: true })) {
        if (!e.isDirectory()) continue
        managedFfmpeg.push(
          path.join(ffRoot, e.name, 'ffmpeg.exe'),
          path.join(ffRoot, e.name, 'bin', 'ffmpeg.exe'),
        )
      }
    } catch { /* ignore */ }
  }
  const candidates = [
    media.ffmpegExe,
    ...managedFfmpeg,
    localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe') : '',
    'ffmpeg',
  ].filter(Boolean)

  for (const exe of candidates) {
    if (exe !== 'ffmpeg' && !isFile(exe)) continue
    try {
      const { stdout } = await execFileAsync(exe, ['-hide_banner', '-version'], {
        timeout: 4000,
        windowsHide: true,
      })
      const first = String(stdout || '').split(/\r?\n/)[0] || ''
      const m = first.match(/ffmpeg version\s+([^\s]+)/i)
      return { available: true, exe, version: m ? m[1] : 'detected' }
    } catch { /* try next */ }
  }
  return { available: false, exe: '', version: '' }
}

/** 纯 JS 解析 RIFF/WAV 文件头获取精确时长（秒）：只读头部窗口，不把整文件加载进内存 */
export function probeWavDurationSec(filePath, fallback = 4.0) {
  let fd = -1
  try {
    fd = fs.openSync(filePath, 'r')
    const st = fs.fstatSync(fd)
    const fileSize = Number(st.size) || 0
    if (fileSize < 44) return fallback
    const headLen = Math.min(fileSize, 65536)
    const buf = Buffer.allocUnsafe(headLen)
    const nRead = fs.readSync(fd, buf, 0, headLen, 0)
    if (nRead < 44) return fallback
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      return fallback
    }
    let offset = 12
    let byteRate = 0
    let dataSize = 0
    while (offset + 8 <= nRead) {
      const id = buf.toString('ascii', offset, offset + 4)
      const size = buf.readUInt32LE(offset + 4)
      if (id === 'fmt ' && offset + 20 <= nRead) {
        byteRate = buf.readUInt32LE(offset + 16)
      } else if (id === 'data') {
        const remaining = Math.max(0, fileSize - (offset + 8))
        dataSize = Math.min(size, remaining)
        break
      }
      offset += 8 + size + (size % 2)
    }
    if (byteRate > 0 && dataSize > 0) {
      return Math.max(0.5, Math.round((dataSize / byteRate) * 100) / 100)
    }
  } catch { /* ignore */ } finally {
    if (fd >= 0) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
  return fallback
}

export function formatSrtTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const hrs = Math.floor(s / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = Math.floor(s % 60)
  const ms = Math.round((s - Math.floor(s)) * 1000)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${p(hrs)}:${p(mins)}:${p(secs)},${p(Math.min(999, ms), 3)}`
}

export function buildSrt(segments = []) {
  const out = []
  let idx = 1
  for (const seg of segments) {
    const text = String((seg && seg.text) || '').trim()
    if (!text) continue
    out.push(String(idx++))
    out.push(`${formatSrtTime(seg.startSec)} --> ${formatSrtTime(seg.endSec)}`)
    out.push(text)
    out.push('')
  }
  return out.join('\n')
}

const PALETTES = [
  { bg1: '#0f172a', bg2: '#1e293b', accent: '#38bdf8', glow: '#0284c7', text: '#f8fafc', sub: '#cbd5e1' },
  { bg1: '#18181b', bg2: '#27272a', accent: '#a78bfa', glow: '#7c3aed', text: '#fafafa', sub: '#d4d4d8' },
  { bg1: '#0c1a17', bg2: '#132a24', accent: '#34d399', glow: '#059669', text: '#ecfdf5', sub: '#a7f3d0' },
  { bg1: '#1f1419', bg2: '#331d26', accent: '#fb7185', glow: '#e11d48', text: '#fff1f2', sub: '#fecdd3' },
  { bg1: '#171510', bg2: '#2a2417', accent: '#fbbf24', glow: '#d97706', text: '#fffbeb', sub: '#fde68a' },
]

export function renderSvgCard(opts = {}) {
  const width = Math.max(320, Number(opts.width) || 1280)
  const height = Math.max(320, Number(opts.height) || 720)
  const index = Number(opts.index) || 1
  const total = Number(opts.total) || 1
  const pal = PALETTES[(Math.max(0, index - 1)) % PALETTES.length]
  const titleLines = wrapText(opts.title || '燧心 · 创作工坊', width >= height ? 26 : 16, 3)
  const bodyLines = wrapText(opts.body || opts.subtitle || '', width >= height ? 40 : 22, 4)
  const badge = String(opts.badge || `SCENE ${String(index).padStart(2, '0')} / ${String(total).padStart(2, '0')}`)

  const padX = Math.round(width * 0.08)
  const titleSize = Math.round(Math.min(width, height) * 0.075)
  const bodySize = Math.round(Math.min(width, height) * 0.036)
  const badgeSize = Math.round(Math.min(width, height) * 0.025)
  const titleStartY = Math.round(height * 0.36)
  const bodyStartY = titleStartY + titleLines.length * Math.round(titleSize * 1.28) + Math.round(height * 0.05)

  const titleSvg = titleLines.map((ln, i) =>
    `<text x="${padX}" y="${titleStartY + i * Math.round(titleSize * 1.28)}" font-family="Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif" font-size="${titleSize}" font-weight="700" fill="${pal.text}">${xmlEscape(ln)}</text>`,
  ).join('\n  ')

  const bodySvg = bodyLines.map((ln, i) =>
    `<text x="${padX}" y="${bodyStartY + i * Math.round(bodySize * 1.55)}" font-family="Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif" font-size="${bodySize}" font-weight="400" fill="${pal.sub}">${xmlEscape(ln)}</text>`,
  ).join('\n  ')

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${pal.bg1}"/>
      <stop offset="100%" stop-color="${pal.bg2}"/>
    </linearGradient>
    <radialGradient id="glow" cx="82%" cy="22%" r="55%">
      <stop offset="0%" stop-color="${pal.glow}" stop-opacity="0.38"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect width="${width}" height="${height}" fill="url(#glow)"/>
  <rect x="${padX}" y="${Math.round(height * 0.14)}" width="${Math.round(width * 0.06)}" height="6" rx="3" fill="${pal.accent}"/>
  <text x="${padX}" y="${Math.round(height * 0.21)}" font-family="Microsoft YaHei, Segoe UI, sans-serif" font-size="${badgeSize}" font-weight="600" letter-spacing="2" fill="${pal.accent}">${xmlEscape(badge)}</text>
  ${titleSvg}
  ${bodySvg}
  <line x1="${padX}" y1="${Math.round(height * 0.87)}" x2="${width - padX}" y2="${Math.round(height * 0.87)}" stroke="${pal.accent}" stroke-opacity="0.28" stroke-width="2"/>
  <text x="${padX}" y="${Math.round(height * 0.92)}" font-family="Microsoft YaHei, Segoe UI, sans-serif" font-size="${Math.max(16, Math.round(badgeSize * 0.85))}" fill="${pal.sub}" fill-opacity="0.72">Hearthcore Studio · dsh-npu</text>
</svg>
`
}

function findCjkFont() {
  const sysRoot = String(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows')
  const fontsDir = path.join(sysRoot, 'Fonts')
  const winFonts = [
    path.join(fontsDir, 'msyh.ttc'),
    path.join(fontsDir, 'msyhbd.ttc'),
    path.join(fontsDir, 'simhei.ttf'),
    path.join(fontsDir, 'simsun.ttc'),
  ]
  for (const f of winFonts) if (isFile(f)) return f
  return ''
}

function escapeDrawtextPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\''")
    .replace(/;/g, '\\;')
    .replace(/%/g, '\\%')
}

function escapeSubtitlesPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\''")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/%/g, '\\%')
}

function writeSilentWav(filePath, durationSec = 3.5, sampleRate = 24000) {
  const sr = Math.max(8000, Number(sampleRate) || 24000)
  const samples = Math.max(1, Math.round(Math.max(0.2, Number(durationSec) || 3.5) * sr))
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(sr * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  fs.writeFileSync(filePath, buf)
  return filePath
}

/** 渲染一张 PNG 帧：优先用 ffmpeg 栅格化 SVG；失败时退回 color + drawbox + drawtext。 */
export async function renderCardPng({ ffmpegExe, svgPath, pngPath, title, body, badge, index = 1, width = 1280, height = 720 }) {
  fs.mkdirSync(path.dirname(pngPath), { recursive: true })
  if (svgPath && isFile(svgPath) && ffmpegExe) {
    try {
      await execFileAsync(ffmpegExe, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', svgPath,
        '-vf', `scale=${width}:${height}`,
        '-frames:v', '1',
        pngPath,
      ], { timeout: 15000, windowsHide: true })
      if (isFile(pngPath) && fs.statSync(pngPath).size > 0) return pngPath
    } catch { /* 某些 ffmpeg 构建无 librsvg，自动走 drawtext 方案 */ }
  }
  if (!ffmpegExe) throw new Error('ffmpeg 不可用，无法生成 PNG 帧')
  const pal = PALETTES[(Math.max(0, (Number(index) || 1) - 1)) % PALETTES.length]
  const font = findCjkFont()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-card-'))
  try {
    const badgeText = String(badge || `SCENE ${String(index).padStart(2, '0')}`).replace(/[\r\n]+/g, ' ').trim()
    const titleLines = wrapText(title || '燧心 · 创作工坊', width >= height ? 22 : 14, 2)
    const bodyLines = wrapText(body || '', width >= height ? 44 : 22, 4)
    const fontOpt = font ? `fontfile='${escapeDrawtextPath(font)}':` : ''
    const padX = Math.round(width * 0.08)
    const badgeSize = Math.round(Math.min(width, height) * 0.03)
    const titleSize = Math.round(Math.min(width, height) * 0.07)
    const bodySize = Math.round(Math.min(width, height) * 0.036)
    const filters = [
      `drawbox=x=0:y=0:w=${width}:h=${height}:color=${pal.bg1}:t=fill`,
      `drawbox=x=${padX}:y=${Math.round(height * 0.16)}:w=${Math.round(width * 0.07)}:h=6:color=${pal.accent}:t=fill`,
      `drawbox=x=${padX}:y=${Math.round(height * 0.87)}:w=${width - padX * 2}:h=2:color=${pal.accent}@0.4:t=fill`,
    ]
    // FFmpeg 8.1 HarfBuzz drawtext 在 Windows 下会把 textfile 里的换行符渲染成豆腐块 □，
    // 因此改为逐行写单行文件、逐行挂一个 drawtext 滤镜，彻底消除方块。
    const pushLines = (lines, prefix, x, yStart, lineStep, size, color) => {
      lines.forEach((ln, i) => {
        const clean = String(ln || '').replace(/[\r\n]+/g, ' ').trim()
        if (!clean) return
        const f = path.join(tmpDir, `${prefix}-${i}.txt`)
        fs.writeFileSync(f, clean, 'utf8')
        filters.push(`drawtext=${fontOpt}textfile='${escapeDrawtextPath(f)}':x=${x}:y=${yStart + i * lineStep}:fontsize=${size}:fontcolor=${color}`)
      })
    }
    pushLines([badgeText], 'badge', padX, Math.round(height * 0.21), Math.round(badgeSize * 1.4), badgeSize, pal.accent)
    const titleY = Math.round(height * 0.34)
    const titleStep = Math.round(titleSize * 1.32)
    pushLines(titleLines, 'title', padX, titleY, titleStep, titleSize, pal.text)
    const bodyY = titleY + Math.max(1, titleLines.length) * titleStep + Math.round(height * 0.05)
    pushLines(bodyLines, 'body', padX, bodyY, Math.round(bodySize * 1.6), bodySize, pal.sub)

    await execFileAsync(ffmpegExe, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=${pal.bg1}:s=${width}x${height}:d=1`,
      '-vf', filters.join(','),
      '-frames:v', '1',
      pngPath,
    ], { timeout: 15000, windowsHide: true })
    return pngPath
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** 用 ffmpeg zoompan 把静态图转为平滑 Ken Burns 动态视频片段 */
export async function composeKenBurnsClip({
  ffmpegExe,
  imagePath,
  durationSec = 4,
  outputPath,
  width = 1280,
  height = 720,
  fps = 30,
  motion = 'zoom-in',
  signal,
}) {
  if (!ffmpegExe) throw new Error('ffmpeg 不可用，无法合成视频片段')
  if (!isFile(imagePath)) throw new Error('缺少画面文件：' + imagePath)
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const dur = Math.max(1, Math.min(60, Number(durationSec) || 4))
  const frames = Math.max(15, Math.round(dur * fps))
  let zExpr = `min(zoom+0.0012,1.12)`
  let xExpr = `iw/2-(iw/zoom/2)`
  let yExpr = `ih/2-(ih/zoom/2)`
  if (motion === 'zoom-out') {
    zExpr = `if(eq(on,1),1.12,max(1.0,zoom-0.0012))`
  } else if (motion === 'pan-left') {
    zExpr = `1.08`
    xExpr = `max(0,(iw-iw/zoom)*(1-on/${frames}))`
  } else if (motion === 'pan-right') {
    zExpr = `1.08`
    xExpr = `min(iw-iw/zoom,(iw-iw/zoom)*(on/${frames}))`
  }
  const vf = `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2},zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps},format=yuv420p`
  await execFileAsync(ffmpegExe, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-loop', '1',
    '-i', imagePath,
    '-vf', vf,
    '-t', String(dur),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '22',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath,
  ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
  return { path: outputPath, durationSec: dur }
}

/** 拼接多个 MP4 片段并混入可选音频/BGM/字幕（支持硬烧字幕与软字幕） */
export async function composeFinalVideo({
  ffmpegExe,
  clips = [],
  audioPaths = [],
  shotDurations = [],
  srtPath = '',
  burnSubtitles = false,
  bgmPath = '',
  bgmVolume = 0.18,
  outputPath,
  signal,
}) {
  if (!ffmpegExe) throw new Error('ffmpeg 不可用，无法合成最终成片')
  const validClips = clips.filter((c) => isFile(c))
  if (!validClips.length) throw new Error('没有可拼接的视频片段')
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-mux-'))
  try {
    const listFile = path.join(tmpDir, 'clips.txt')
    fs.writeFileSync(listFile, validClips.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8')
    const joinedVideo = path.join(tmpDir, 'joined.mp4')
    await execFileAsync(ffmpegExe, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c', 'copy',
      '-movflags', '+faststart',
      joinedVideo,
    ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })

    const rawAudios = Array.isArray(audioPaths) ? audioPaths : []
    const validAudios = rawAudios.filter((a) => isFile(a))
    const hasSrt = !!(srtPath && isFile(srtPath))
    const hasBgm = !!(bgmPath && isFile(bgmPath))
    const vol = Math.max(0.02, Math.min(1, Number(bgmVolume) || 0.18))

    // 可选：先将旁白与循环 BGM 混成单条 joinedAudio.wav（保证后续字幕步骤逻辑清晰）
    // 当 audioPaths 与 clips 一一对应但存在缺音镜头时，为缺音镜头补静音 WAV，避免后续全片音画错位。
    let finalAudio = ''
    if (validAudios.length > 0) {
      let alignedAudios = validAudios
      if (rawAudios.length === clips.length) {
        alignedAudios = []
        for (let i = 0; i < clips.length; i += 1) {
          if (!isFile(clips[i])) continue
          if (isFile(rawAudios[i])) {
            alignedAudios.push(rawAudios[i])
          } else {
            const silent = path.join(tmpDir, `silence-${i}.wav`)
            const dur = Math.max(0.5, Number(shotDurations[i]) || 3.5)
            writeSilentWav(silent, dur, 24000)
            alignedAudios.push(silent)
          }
        }
      }
      const narrationWav = path.join(tmpDir, 'narration.wav')
      if (alignedAudios.length === 1) {
        await execFileAsync(ffmpegExe, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', alignedAudios[0],
          '-ar', '24000', '-ac', '1',
          '-c:a', 'pcm_s16le',
          narrationWav,
        ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
      } else {
        const inputs = []
        const filterParts = []
        const concatRefs = []
        alignedAudios.forEach((p, idx) => {
          inputs.push('-i', p)
          filterParts.push(`[${idx}:a]aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono[a${idx}]`)
          concatRefs.push(`[a${idx}]`)
        })
        filterParts.push(`${concatRefs.join('')}concat=n=${alignedAudios.length}:v=0:a=1[aout]`)
        await execFileAsync(ffmpegExe, [
          '-y', '-hide_banner', '-loglevel', 'error',
          ...inputs,
          '-filter_complex', filterParts.join(';'),
          '-map', '[aout]',
          '-c:a', 'pcm_s16le',
          narrationWav,
        ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
      }
      if (hasBgm) {
        const mixedWav = path.join(tmpDir, 'mixed.wav')
        try {
          await execFileAsync(ffmpegExe, [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-i', narrationWav,
            '-stream_loop', '-1', '-i', bgmPath,
            '-filter_complex', `[0:a]volume=1.0[v0];[1:a]volume=${vol}[v1];[v0][v1]amix=inputs=2:duration=first:dropout_transition=2[aout]`,
            '-map', '[aout]',
            '-c:a', 'pcm_s16le',
            mixedWav,
          ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
          finalAudio = mixedWav
        } catch (e) {
          if ((signal && signal.aborted) || (e && e.name === 'AbortError')) throw e
          finalAudio = narrationWav
        }
      } else {
        finalAudio = narrationWav
      }
    } else if (hasBgm) {
      finalAudio = bgmPath
    }

    const isBgmOnly = !!(finalAudio && finalAudio === bgmPath)
    const audioEncArgs = isBgmOnly
      ? ['-af', `volume=${vol}`, '-c:a', 'aac', '-b:a', '160k', '-shortest']
      : ['-c:a', 'aac', '-b:a', '160k', '-shortest']

    const muxWithSrt = async (baseArgs, srtInputIdx) => {
      try {
        await execFileAsync(ffmpegExe, [
          ...baseArgs,
          '-i', srtPath,
          '-map', '0:v:0',
          ...(srtInputIdx === 2 ? ['-map', '1:a:0'] : []),
          '-map', `${srtInputIdx}:0`,
          '-c:v', 'copy',
          ...(srtInputIdx === 2 ? audioEncArgs : []),
          '-c:s', 'mov_text',
          '-metadata:s:s:0', 'language=zho',
          '-movflags', '+faststart',
          outputPath,
        ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
        return true
      } catch (e) {
        if ((signal && signal.aborted) || (e && e.name === 'AbortError')) throw e
        return false
      }
    }

    let burnedOk = false
    if (burnSubtitles && hasSrt) {
      const subTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-sub-'))
      try {
        fs.copyFileSync(srtPath, path.join(subTmpDir, 'sub.srt'))
        const burnArgs = [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', joinedVideo,
          ...(finalAudio ? [...(isBgmOnly ? ['-stream_loop', '-1'] : []), '-i', finalAudio] : []),
          '-vf', "subtitles='sub.srt':force_style='FontName=Microsoft YaHei,FontSize=20,Outline=1.5'",
          '-map', '0:v:0',
          ...(finalAudio ? ['-map', '1:a:0', ...audioEncArgs] : []),
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outputPath,
        ]
        await execFileAsync(ffmpegExe, burnArgs, { cwd: subTmpDir, timeout: 180000, windowsHide: true, ...(signal ? { signal } : {}) })
        burnedOk = isFile(outputPath) && fs.statSync(outputPath).size > 0
      } catch (e) {
        if ((signal && signal.aborted) || (e && e.name === 'AbortError')) throw e
        burnedOk = false
      } finally {
        try { fs.rmSync(subTmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }

    if (!burnedOk) {
      if (finalAudio) {
        const baseArgs = [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', joinedVideo,
          ...(isBgmOnly ? ['-stream_loop', '-1'] : []),
          '-i', finalAudio,
        ]
        const okSrt = hasSrt && await muxWithSrt(baseArgs, 2)
        if (!okSrt) {
          await execFileAsync(ffmpegExe, [
            ...baseArgs,
            '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'copy',
            ...audioEncArgs,
            '-movflags', '+faststart',
            outputPath,
          ], { timeout: 120000, windowsHide: true, ...(signal ? { signal } : {}) })
        }
      } else {
        const okSrt = hasSrt && await muxWithSrt([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', joinedVideo,
        ], 1)
        if (!okSrt) {
          fs.copyFileSync(joinedVideo, outputPath)
        }
      }
    }

    return {
      path: outputPath,
      bytes: isFile(outputPath) ? fs.statSync(outputPath).size : 0,
      hasAudio: !!finalAudio,
      hasSrt,
      burnedSubtitles: burnedOk,
      hasBgm,
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

export function createMediaTools({ getConfig } = {}) {
  let cachedFf = null
  let cachedKey = ''
  let cachedAt = 0
  const detectCached = async () => {
    const c = typeof getConfig === 'function' ? getConfig() : {}
    const key = String((c && c.media && c.media.ffmpegExe) || '') + '|' + String((c && c.dataRoot) || '')
    if (cachedFf && cachedKey === key && Date.now() - cachedAt < 60000) return cachedFf
    const res = await detectFfmpeg(c)
    cachedFf = res
    cachedKey = key
    cachedAt = Date.now()
    return res
  }
  return {
    detectFfmpeg: detectCached,
    probeWavDurationSec,
    formatSrtTime,
    buildSrt,
    renderSvgCard,
    renderCardPng,
    composeKenBurnsClip,
    composeFinalVideo,
  }
}
