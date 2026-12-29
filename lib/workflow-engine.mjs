/**
 * 阶段批处理视频 / 图文工作流编排器（Stage-Batch Workflow Engine）。
 *
 * 架构原则：
 *   - 绝不是封闭黑盒：每个阶段通过统一的原子服务与 ResourceLeaseManager（priority='batch'）
 *     申请/释放租约，每完成一个镜头立刻释放一次租约，允许外部 interactive 调用在安全点插队；
 *   - 按阶段批处理（script → audio → visuals → qa → clips → compose），
 *     将模型冷加载切换降到最低（4–5 次而非 N×4 次）；
 *   - 全程原子持久化 project.json，支持断点续跑（resume）与单镜重做（retryShot）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteJson } from './config.mjs'

const STAGE_DEFS = [
  { id: 'script', label: '脚本分镜' },
  { id: 'audio', label: '配音字幕' },
  { id: 'visuals', label: '批量出图' },
  { id: 'qa', label: '视觉质检' },
  { id: 'clips', label: '动态视频' },
  { id: 'compose', label: '合成成片' },
]

const MOTIONS = ['zoom-in', 'pan-right', 'zoom-out', 'pan-left']

function isFile(p) {
  try { return !!p && fs.statSync(p).isFile() } catch { return false }
}

function slugify(text) {
  const s = String(text || 'project')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return s || 'project'
}



function aspectSize(aspect) {
  if (aspect === '9:16') return { width: 720, height: 1280 }
  if (aspect === '3:4') return { width: 960, height: 1280 }
  if (aspect === '1:1') return { width: 1024, height: 1024 }
  return { width: 1280, height: 720 }
}

function htmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 从 LLM 输出中提取 JSON 对象，失败返回 null */
function parseJsonBlock(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  try { return JSON.parse(raw) } catch { /* continue */ }
  const m = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (m) {
    try { return JSON.parse(m[1].trim()) } catch { /* continue */ }
  }
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try { return JSON.parse(raw.slice(first, last + 1)) } catch { /* continue */ }
  }
  return null
}

/** 确定性分镜兜底（无本地 LLM 或输出非法 JSON 时保证管线仍可跑通） */
function buildFallbackStoryboard(prompt, shotCount) {
  const clean = String(prompt || '本地 AI 创作主题').trim()
  const title = clean.slice(0, 24)
  const parts = clean.split(/[。！？；;\n]+/).map((s) => s.trim()).filter(Boolean)
  const secondBody = (parts.length > 1 && parts[1])
    ? parts[1]
    : `围绕「${title}」，拆解资源预算、任务拆分与并发调度三项关键能力。`
  const templates = [
    { label: '开篇引入', body: clean },
    { label: '核心亮点', body: secondBody },
    { label: '实战方法', body: parts[2] || '通过阶段批处理与统一资源调度，在有限显存下稳步产出素材。' },
    { label: '总结收尾', body: parts[3] || '一键导出成片或图文卡片，支持随时单镜重做与外部独立调用。' },
    { label: '延伸要点', body: parts[4] || '兼顾隐私、本地可控与开放 OpenAI 兼容接口。' },
    { label: '行动建议', body: parts[5] || '现在就可以调整分镜文案或替换后端模型，继续迭代下一版。' },
  ]
  const count = Math.max(2, Math.min(8, Number(shotCount) || 4))
  const shots = []
  for (let i = 0; i < count; i += 1) {
    const tpl = templates[i % templates.length]
    shots.push({
      index: i + 1,
      title: tpl.label,
      narration: tpl.body,
      visualPrompt: `${title} - ${tpl.label}: ${tpl.body}`,
      caption: tpl.body.slice(0, 40),
      durationSec: 3.5,
      motion: MOTIONS[i % MOTIONS.length],
      audioPath: '',
      framePath: '',
      clipPath: '',
      qaNote: '',
      status: 'pending',
    })
  }
  return { title, summary: clean, shots }
}

function buildGalleryHtml(proj) {
  const cards = (proj.shots || []).map((s) => {
    const rel = s.framePath ? path.relative(proj.dir, s.framePath).replace(/\\/g, '/') : ''
    return `<article class="card">
      ${rel ? `<img src="${htmlEscape(rel)}" alt="${htmlEscape(s.title)}"/>` : '<div class="empty">无图片</div>'}
      <div class="meta">
        <div class="badge">SCENE ${String(s.index).padStart(2, '0')}</div>
        <h2>${htmlEscape(s.title)}</h2>
        <p>${htmlEscape(s.narration || s.caption || '')}</p>
      </div>
    </article>`
  }).join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${htmlEscape(proj.title || proj.prompt)} · Hearthcore 图文包</title>
<style>
  body{margin:0;padding:32px;background:#0f172a;color:#f8fafc;font-family:"Microsoft YaHei",system-ui,sans-serif}
  header{max-width:1120px;margin:0 auto 24px}
  h1{margin:0 0 8px;font-size:28px}
  p.sub{margin:0;color:#94a3b8}
  .grid{max-width:1120px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:20px}
  .card{background:#1e293b;border-radius:16px;overflow:hidden;border:1px solid #334155}
  .card img{width:100%;display:block;aspect-ratio:16/9;object-fit:cover}
  .meta{padding:16px}
  .badge{font-size:11px;letter-spacing:1.5px;color:#38bdf8;font-weight:700;margin-bottom:6px}
  h2{margin:0 0 8px;font-size:18px}
  .meta p{margin:0;font-size:13px;line-height:1.6;color:#cbd5e1}
</style>
</head>
<body>
<header><h1>${htmlEscape(proj.title || proj.prompt)}</h1><p class="sub">${htmlEscape(proj.summary || '')} · 生成自 燧心 Hearthcore Studio</p></header>
<main class="grid">${cards}</main>
</body>
</html>
`
}

export function createWorkflowEngine(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const leaseMgr = opts.leaseMgr || null
  const callChat = typeof opts.callChat === 'function' ? opts.callChat : null
  const callVision = typeof opts.callVision === 'function' ? opts.callVision : null
  const ttsService = opts.ttsService || null
  const imageService = opts.imageService || null
  const videoService = opts.videoService || null
  const mediaTools = opts.mediaTools || null
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const optDataDir = String(opts.dataDir || '').trim()

  const projects = new Map()
  const runners = new Map()
  const deletedIds = new Set()
  let loadedFromDisk = false

  function projectsRoot() {
    const c = getConfig() || {}
    const media = c.media && typeof c.media === 'object' ? c.media : {}
    if (media.projectsDir) return path.resolve(media.projectsDir)
    if (c.dataRoot) return path.join(c.dataRoot, 'projects')
    if (optDataDir) return path.resolve(optDataDir)
    return path.join(process.cwd(), 'projects')
  }

  function loadProjectsOnce() {
    if (loadedFromDisk) return
    loadedFromDisk = true
    const root = projectsRoot()
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const mf = path.join(root, e.name, 'project.json')
      if (!isFile(mf)) continue
      try {
        const proj = JSON.parse(fs.readFileSync(mf, 'utf8'))
        if (proj && proj.id && !/[\\/]|\.\./.test(String(proj.id))) {
          proj.dir = path.join(root, e.name)
          if (proj.status === 'running') proj.status = 'paused'
          projects.set(proj.id, proj)
        }
      } catch { /* ignore broken manifest */ }
    }
  }

  function saveProject(proj) {
    if (!proj || deletedIds.has(proj.id)) return
    proj.updatedAt = Date.now()
    projects.set(proj.id, proj)
    try {
      atomicWriteJson(path.join(proj.dir, 'project.json'), proj)
    } catch (e) {
      log(`[workflow] 保存项目清单失败：${(e && e.message) || e}`)
    }
  }

  function dirSizeBytes(dir, depth = 0) {
    if (!dir || depth > 3) return 0
    let total = 0
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      try {
        if (e.isFile()) total += fs.statSync(full).size
        else if (e.isDirectory()) total += dirSizeBytes(full, depth + 1)
      } catch { /* ignore */ }
    }
    return total
  }

  function cloneSummary(proj) {
    const out = JSON.parse(JSON.stringify(proj))
    out.diskBytes = dirSizeBytes(proj.dir)
    return out
  }

  function setStage(proj, stageId, status, note = '') {
    const st = proj.stages.find((x) => x.id === stageId)
    if (st) {
      st.status = status
      st.note = note
      st.updatedAt = Date.now()
    }
    proj.currentStage = status === 'running' ? stageId : proj.currentStage
    saveProject(proj)
  }

  async function maybeYieldForInteractive(proj, stageId) {
    if (!leaseMgr || typeof leaseMgr.hasInteractiveWaiting !== 'function') return
    if (leaseMgr.hasInteractiveWaiting()) {
      log(`[workflow] ${proj.id} 在 ${stageId} 安全点让出 GPU，优先响应外部交互请求`)
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  async function runProject(proj, ctrl) {
    const isAborted = () => ctrl.aborted
    const { width, height } = aspectSize(proj.aspect)
    try {
      proj.status = 'running'
      proj.error = ''
      saveProject(proj)

      // 阶段 1：脚本与分镜
      if (!proj.shots || !proj.shots.length) {
        if (isAborted()) throw new Error('已取消')
        setStage(proj, 'script', 'running', '生成脚本与分镜…')
        let board = null
        let llmFallbackReason = ''
        if (callChat) {
          let lease = null
          try {
            if (leaseMgr) lease = await leaseMgr.acquire('llm-gpu', { priority: 'batch', reason: 'workflow:script', signal: ctrl.signal })
            const sys = '你是专业短视频/图文导演。请严格只输出 JSON（不要 markdown 解释），格式：{"title":"标题","summary":"摘要","shots":[{"title":"镜头标题","narration":"口播或正文","visualPrompt":"英文或中文画面描述","caption":"简短字幕","durationSec":4,"motion":"zoom-in|zoom-out|pan-left|pan-right"}]}'
            const usr = `主题：${proj.prompt}\n类型：${proj.kind === 'graphic' ? '图文卡片' : '短视频'}\n风格：${proj.style}\n镜头数：${proj.shotCount}`
            const replyRaw = await callChat({
              slotId: (proj.routing && proj.routing.scriptSlot) || '',
              system: sys,
              prompt: usr,
              maxTokens: 1200,
              temperature: 0.4,
              signal: ctrl.signal,
            })
            const reply = typeof replyRaw === 'string' ? replyRaw : String((replyRaw && replyRaw.text) || '')
            if (replyRaw && typeof replyRaw === 'object') {
              proj.routing = { ...(proj.routing || {}), scriptModel: replyRaw.model || replyRaw.slotId || '' }
            }
            const parsed = parseJsonBlock(reply)
            if (parsed && Array.isArray(parsed.shots) && parsed.shots.length > 0) {
              board = {
                title: String(parsed.title || proj.prompt.slice(0, 24)),
                summary: String(parsed.summary || proj.prompt),
                shots: parsed.shots.slice(0, 8).map((s, i) => ({
                  index: i + 1,
                  title: String(s.title || `镜头 ${i + 1}`),
                  narration: String(s.narration || s.caption || ''),
                  visualPrompt: String(s.visualPrompt || s.narration || proj.prompt),
                  caption: String(s.caption || s.narration || '').slice(0, 50),
                  durationSec: Math.max(2, Math.min(15, Number(s.durationSec) || 4)),
                  motion: MOTIONS.includes(s.motion) ? s.motion : MOTIONS[i % MOTIONS.length],
                  audioPath: '',
                  framePath: '',
                  clipPath: '',
                  qaNote: '',
                  status: 'pending',
                })),
              }
            } else {
              llmFallbackReason = 'LLM 返回非有效 JSON 分镜'
            }
          } catch (e) {
            if (isAborted() || (e && (e.name === 'AbortError' || e.status === 499))) throw e
            llmFallbackReason = String((e && e.message) || e).slice(0, 120)
            log(`[workflow] LLM 分镜失败，启用确定性分镜模板：${llmFallbackReason}`)
          } finally {
            if (lease) lease.release()
          }
        } else {
          llmFallbackReason = '未配置本地 LLM'
        }
        const usedFallback = !board
        if (!board) board = buildFallbackStoryboard(proj.prompt, proj.shotCount)
        proj.title = board.title
        proj.summary = board.summary
        proj.shots = board.shots
        setStage(
          proj,
          'script',
          'done',
          usedFallback
            ? `模板分镜（LLM 降级：${llmFallbackReason}）`
            : `已生成 ${proj.shots.length} 个分镜`,
        )
      } else {
        setStage(proj, 'script', 'done', `沿用已有 ${proj.shots.length} 个分镜`)
      }

      // 人机协同模式：先审脚本，停在这里等待用户修改/确认后再继续音画生成
      if (proj.scriptOnly === true) {
        proj.status = 'awaiting-review'
        proj.currentStage = 'script'
        saveProject(proj)
        log(`[workflow] 项目 ${proj.id} 分镜已完成，等待人工审核确认`)
        return
      }

      // 阶段 2：配音与字幕（仅视频模式，且 TTS 已启用时执行）
      if (proj.kind === 'graphic') {
        setStage(proj, 'audio', 'skipped', '图文模式无需配音')
      } else {
        const ttsSt = ttsService ? ttsService.status() : null
        const canTts = !!(ttsSt && ttsSt.enabled && ttsSt.runtime && ttsSt.runtime.available && ttsSt.activeModel)
        if (!canTts) {
          setStage(proj, 'audio', 'skipped', '未启用内置 ONNX TTS，生成无旁白动态视频')
        } else {
          setStage(proj, 'audio', 'running', '批量合成配音与时间轴…')
          const audioDir = path.join(proj.dir, 'audio')
          fs.mkdirSync(audioDir, { recursive: true })
          const srtSegs = []
          let cursor = 0
          for (const shot of proj.shots) {
            if (isAborted()) throw new Error('已取消')
            const hasNarration = !!String(shot.narration || '').trim()
            if (!hasNarration) {
              shot.audioPath = ''
              cursor += Number(shot.durationSec) || 4
              continue
            }
            const outWav = path.join(audioDir, `shot-${String(shot.index).padStart(2, '0')}.wav`)
            if (!isFile(shot.audioPath)) {
              await maybeYieldForInteractive(proj, 'audio')
              let lease = null
              try {
                if (leaseMgr) lease = await leaseMgr.acquire('tts-gpu', { priority: 'batch', reason: `workflow:audio:${shot.index}`, signal: ctrl.signal })
                const res = await ttsService.handleSpeech({
                  input: shot.narration,
                  voice: (proj.routing && proj.routing.voice) || proj.voice || 'default',
                  ...(proj.routing && proj.routing.speed ? { speed: Number(proj.routing.speed) } : {}),
                  ...(proj.routing && proj.routing.refAudio ? { ref_audio: proj.routing.refAudio } : {}),
                }, { placement: lease ? lease.placement : null, signal: ctrl.signal })
                fs.writeFileSync(outWav, res.body)
                shot.audioPath = outWav
                if (mediaTools) {
                  shot.durationSec = mediaTools.probeWavDurationSec(outWav, shot.durationSec || 4)
                }
              } finally {
                if (lease) lease.release()
              }
              saveProject(proj)
            }
            srtSegs.push({ startSec: cursor, endSec: cursor + (Number(shot.durationSec) || 4), text: shot.narration })
            cursor += Number(shot.durationSec) || 4
          }
          if (mediaTools) {
            const srtPath = path.join(proj.dir, 'subtitles.srt')
            fs.writeFileSync(srtPath, mediaTools.buildSrt(srtSegs), 'utf8')
            proj.srtPath = srtPath
          }
          setStage(proj, 'audio', 'done', `完成 ${proj.shots.length} 段配音`)
        }
      }

      // 阶段 3：批量出图（每张释放一次租约）
      setStage(proj, 'visuals', 'running', '批量生成分镜画面…')
      const framesDir = path.join(proj.dir, 'frames')
      fs.mkdirSync(framesDir, { recursive: true })
      for (const shot of proj.shots) {
        if (isAborted()) throw new Error('已取消')
        if (isFile(shot.framePath)) continue
        await maybeYieldForInteractive(proj, 'visuals')
        const imgResolved = typeof imageService.status === 'function' ? (imageService.status() && imageService.status().resolvedBackend) : ''
        const wantExt = (proj.kind === 'graphic' && imgResolved === 'svg-card') ? '.svg' : '.png'
        const outPath = path.join(framesDir, `shot-${String(shot.index).padStart(2, '0')}${wantExt}`)
        const gen = await imageService.generate({
          prompt: shot.visualPrompt,
          title: shot.title,
          subtitle: shot.narration,
          badge: `SCENE ${String(shot.index).padStart(2, '0')} / ${String(proj.shots.length).padStart(2, '0')}`,
          index: shot.index,
          total: proj.shots.length,
          size: `${width}x${height}`,
          outputPath: outPath,
        }, { priority: 'batch', signal: ctrl.signal })
        const item = gen && gen.data && gen.data[0]
        shot.framePath = (item && item.path) ? item.path : outPath
        shot.status = 'visual-done'
        saveProject(proj)
      }
      setStage(proj, 'visuals', 'done', `完成 ${proj.shots.length} 张画面`)

      // 阶段 4：可选 VLM 视觉质检（真正调用 vision 槽位，不合格自动重绘 1 次）
      if (!proj.enableQa) {
        setStage(proj, 'qa', 'skipped', '未开启自动视觉质检')
      } else if (!callVision) {
        setStage(proj, 'qa', 'skipped', '未挂载多模态视觉槽位（vision）')
      } else {
        setStage(proj, 'qa', 'running', 'VLM 批量检查画面质量…')
        let passed = 0
        let retried = 0
        for (const shot of proj.shots) {
          if (isAborted()) throw new Error('已取消')
          if (!isFile(shot.framePath) || /\.svg$/i.test(shot.framePath)) {
            shot.qaNote = '矢量卡片跳过质检'
            passed += 1
            continue
          }
          let lease = null
          let verdict = 'PASS'
          let note = '通过'
          try {
            if (leaseMgr) {
              lease = await leaseMgr.acquire('utility-gpu', { priority: 'batch', reason: `workflow:qa:${shot.index}`, signal: ctrl.signal })
            }
            const res = await callVision({
              slotId: (proj.routing && proj.routing.qaSlot) || '',
              imagePath: shot.framePath,
              prompt: `请检查这张配图是否清晰、文字有无明显乱码/豆腐块、是否符合分镜「${shot.title}」。第一行只回答 PASS 或 FAIL，第二行一句话说明原因。`,
              signal: ctrl.signal,
            })
            const txt = String(typeof res === 'string' ? res : (res && res.text) || '').trim()
            if (/^FAIL\b/im.test(txt)) {
              verdict = 'FAIL'
              note = txt.slice(0, 120)
            } else {
              note = txt ? txt.slice(0, 120) : '通过'
            }
          } catch (e) {
            if (isAborted() || (e && (e.name === 'AbortError' || e.status === 499))) throw e
            note = '质检跳过：' + String((e && e.message) || e).slice(0, 80)
          } finally {
            if (lease) lease.release()
          }
          shot.qaNote = note
          if (verdict === 'FAIL' && !shot._qaRetried) {
            shot._qaRetried = true
            retried += 1
            const gen = await imageService.generate({
              prompt: shot.visualPrompt,
              title: shot.title,
              subtitle: shot.narration,
              badge: `SCENE ${String(shot.index).padStart(2, '0')} / ${String(proj.shots.length).padStart(2, '0')}`,
              index: shot.index,
              total: proj.shots.length,
              size: `${width}x${height}`,
              outputPath: shot.framePath,
            }, { priority: 'batch', signal: ctrl.signal })
            const item = gen && gen.data && gen.data[0]
            if (item && item.path) shot.framePath = item.path
            shot.clipPath = ''
            shot.qaNote += '（已自动重绘 1 次）'
          } else {
            passed += 1
          }
          saveProject(proj)
        }
        setStage(proj, 'qa', 'done', `质检完成（通过 ${passed}/${proj.shots.length}${retried ? `，重绘 ${retried} 镜` : ''}）`)
      }

      // 阶段 5：批量生成动态视频片段（仅视频模式）
      if (proj.kind === 'graphic') {
        setStage(proj, 'clips', 'skipped', '图文模式无需视频片段')
      } else {
        setStage(proj, 'clips', 'running', '批量生成动态镜头片段…')
        const clipsDir = path.join(proj.dir, 'clips')
        fs.mkdirSync(clipsDir, { recursive: true })
        for (const shot of proj.shots) {
          if (isAborted()) throw new Error('已取消')
          if (isFile(shot.clipPath)) continue
          await maybeYieldForInteractive(proj, 'clips')
          const outClip = path.join(clipsDir, `shot-${String(shot.index).padStart(2, '0')}.mp4`)
          const gen = await videoService.generate({
            prompt: shot.visualPrompt,
            imagePath: shot.framePath,
            durationSec: shot.durationSec || 4,
            width,
            height,
            fps: 30,
            motion: shot.motion || 'zoom-in',
            outputPath: outClip,
          }, { priority: 'batch', signal: ctrl.signal })
          shot.clipPath = gen.path || outClip
          shot.status = 'clip-done'
          saveProject(proj)
        }
        setStage(proj, 'clips', 'done', `完成 ${proj.shots.length} 段视频镜头`)
      }

      // 阶段 6：确定性合成成片 / 图文包
      setStage(proj, 'compose', 'running', proj.kind === 'graphic' ? '生成图文画廊…' : 'ffmpeg 合成最终成片…')
      if (proj.kind === 'graphic') {
        const galleryPath = path.join(proj.dir, 'gallery.html')
        fs.writeFileSync(galleryPath, buildGalleryHtml(proj), 'utf8')
        proj.outputPath = galleryPath
        setStage(proj, 'compose', 'done', '图文包已生成')
      } else {
        if (isAborted()) throw new Error('已取消')
        const ff = await mediaTools.detectFfmpeg()
        if (!ff.available) throw new Error('未检测到 ffmpeg，无法合成最终 MP4')
        if (!proj.srtPath) {
          const segs = []
          let cur = 0
          for (const s of proj.shots) {
            segs.push({ startSec: cur, endSec: cur + (Number(s.durationSec) || 4), text: s.narration || s.caption })
            cur += Number(s.durationSec) || 4
          }
          const srtPath = path.join(proj.dir, 'subtitles.srt')
          fs.writeFileSync(srtPath, mediaTools.buildSrt(segs), 'utf8')
          proj.srtPath = srtPath
        }
        const outMp4 = path.join(proj.dir, 'final.mp4')
        const parseVolume = (v) => (v !== '' && v != null && Number.isFinite(Number(v))) ? Number(v) : null
        const mux = await mediaTools.composeFinalVideo({
          ffmpegExe: ff.exe,
          clips: proj.shots.map((s) => s.clipPath),
          audioPaths: proj.shots.map((s) => s.audioPath || ''),
          shotDurations: proj.shots.map((s) => Number(s.durationSec) || 4),
          srtPath: proj.srtPath || '',
          burnSubtitles: !!(proj.routing && proj.routing.burnSubtitles),
          bgmPath: (proj.routing && proj.routing.bgmPath) || '',
          bgmVolume: parseVolume(proj.routing && proj.routing.bgmVolume) ?? 0.18,
          outputPath: outMp4,
          signal: ctrl.signal,
        })
        proj.outputPath = mux.path
        proj.outputBytes = mux.bytes
        setStage(proj, 'compose', 'done', `成片已导出（${(mux.bytes / 1024).toFixed(0)} KB）`)
      }

      proj.status = 'done'
      proj.currentStage = 'compose'
      saveProject(proj)
      log(`[workflow] 项目 ${proj.id} 完成：${proj.outputPath}`)
    } catch (e) {
      const msg = String((e && e.message) || e)
      if (deletedIds.has(proj.id)) {
        try { fs.rmSync(proj.dir, { recursive: true, force: true }) } catch { /* ignore */ }
        log(`[workflow] 项目 ${proj.id} 已删除，终止写回`)
      } else {
        if (ctrl.aborted || msg === '已取消' || (e && (e.name === 'AbortError' || e.status === 499))) {
          proj.status = 'cancelled'
          proj.error = '用户已取消'
          if (Array.isArray(proj.stages)) {
            for (const st of proj.stages) {
              if (st && st.status === 'running') { st.status = 'cancelled'; st.note = '用户已取消'; st.updatedAt = Date.now() }
            }
          }
        } else {
          proj.status = 'failed'
          proj.error = msg
          const runningStage = proj.stages.find((s) => s.status === 'running')
          if (runningStage) setStage(proj, runningStage.id, 'failed', msg)
        }
        saveProject(proj)
        log(`[workflow] 项目 ${proj.id} 结束（${proj.status}）：${msg}`)
      }
    } finally {
      if (runners.get(proj.id) === ctrl) runners.delete(proj.id)
      if (deletedIds.has(proj.id)) {
        projects.delete(proj.id)
        try { fs.rmSync(proj.dir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  }

  function launchRunner(proj) {
    if (runners.has(proj.id)) return
    const abortCtrl = new AbortController()
    const ctrl = {
      aborted: false,
      signal: abortCtrl.signal,
      cancel() {
        ctrl.aborted = true
        try { abortCtrl.abort(new Error('已取消')) } catch { /* ignore */ }
      },
    }
    runners.set(proj.id, ctrl)
    runProject(proj, ctrl).catch(() => {})
  }

  function start(req = {}) {
    loadProjectsOnce()
    const prompt = String(req.prompt || '').trim()
    if (!prompt) {
      const e = new Error('请输入一句话创作指令')
      e.status = 400
      throw e
    }
    const kind = req.kind === 'graphic' ? 'graphic' : 'video'
    const aspect = /^(16:9|9:16|3:4|1:1)$/.test(String(req.aspect || '')) ? String(req.aspect) : '16:9'
    const shotCount = Math.max(2, Math.min(8, Number(req.shotCount) || 4))
    const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
    const id = `wf_${ts}_${crypto.randomBytes(3).toString('hex')}`
    const dir = path.join(projectsRoot(), `${ts}-${slugify(prompt)}-${id.slice(-4)}`)
    fs.mkdirSync(dir, { recursive: true })
    const cfgWf = (getConfig() && getConfig().workflow) || {}
    const parseVolume = (v) => (v !== '' && v != null && Number.isFinite(Number(v))) ? Number(v) : null
    const rawBgm = String(req.bgmPath ?? cfgWf.bgmPath ?? '').trim()
    let safeBgm = rawBgm
    if (safeBgm && /^(\\\\|\/\/)/.test(safeBgm)) {
      const e = new Error('拒绝不安全的 BGM 路径（不允许 UNC 路径）')
      e.status = 400
      throw e
    }
    if (req.bgmPath && safeBgm) {
      const absBgm = path.resolve(safeBgm)
      const dataRootCfg = String((getConfig() && getConfig().dataRoot) || '').trim()
      const allowedBgmRoots = [path.resolve(projectsRoot()), path.resolve(os.tmpdir())]
      if (optDataDir) allowedBgmRoots.push(path.resolve(optDataDir))
      if (dataRootCfg) allowedBgmRoots.push(path.resolve(dataRootCfg))
      const inside = allowedBgmRoots.some((root) => {
        const rel = path.relative(root, absBgm)
        return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
      })
      if (!inside) {
        const e = new Error('API 传入的 BGM 路径必须位于工作区、dataRoot 或临时目录内')
        e.status = 400
        throw e
      }
      safeBgm = absBgm
    }
    const routing = {
      scriptSlot: String(req.scriptSlot ?? cfgWf.scriptSlot ?? '').trim(),
      qaSlot: String(req.qaSlot ?? cfgWf.qaSlot ?? '').trim(),
      voice: String(req.voice || 'default').trim(),
      speed: Number(req.speed) > 0 ? Number(req.speed) : 0,
      refAudio: String(req.refAudio || '').trim(),
      burnSubtitles: req.burnSubtitles === true || (req.burnSubtitles === undefined && cfgWf.burnSubtitles === true),
      bgmPath: safeBgm,
      bgmVolume: parseVolume(req.bgmVolume) ?? parseVolume(cfgWf.bgmVolume) ?? 0.18,
    }
    const proj = {
      id,
      dir,
      prompt,
      title: prompt.slice(0, 24),
      summary: prompt,
      kind,
      aspect,
      shotCount,
      style: String(req.style || 'modern'),
      voice: routing.voice,
      enableQa: req.enableQa === true,
      scriptOnly: req.scriptOnly === true,
      routing,
      status: 'running',
      currentStage: 'script',
      error: '',
      outputPath: '',
      outputBytes: 0,
      srtPath: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      stages: STAGE_DEFS.map((s) => ({ ...s, status: 'pending', note: '', updatedAt: 0 })),
      shots: [],
    }
    saveProject(proj)
    launchRunner(proj)
    return { ok: true, project: cloneSummary(proj) }
  }

  function list() {
    loadProjectsOnce()
    return Array.from(projects.values())
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 30)
      .map(cloneSummary)
  }

  function get(id) {
    loadProjectsOnce()
    const p = projects.get(String(id || ''))
    return p ? cloneSummary(p) : null
  }

  function cancel(id) {
    loadProjectsOnce()
    const key = String(id || '')
    const ctrl = runners.get(key)
    if (ctrl) ctrl.cancel()
    const p = projects.get(key)
    if (!p) {
      const e = new Error('未找到工作流项目：' + key)
      e.status = 404
      throw e
    }
    if (!ctrl && p.status === 'running') {
      p.status = 'cancelled'
      saveProject(p)
    }
    return { ok: true, project: cloneSummary(p) }
  }

  function resume(id) {
    loadProjectsOnce()
    const p = projects.get(String(id || ''))
    if (!p || deletedIds.has(p.id)) {
      const e = new Error('未找到工作流项目：' + id)
      e.status = 404
      throw e
    }
    if (runners.has(p.id)) return { ok: true, alreadyRunning: true, project: cloneSummary(p) }
    if (p.status === 'cancelled') p.status = 'running'
    p.error = ''
    p.scriptOnly = false
    launchRunner(p)
    return { ok: true, project: cloneSummary(p) }
  }

  function updateShot(id, shotIndex, patch = {}) {
    loadProjectsOnce()
    const p = projects.get(String(id || ''))
    if (!p) {
      const e = new Error('未找到工作流项目：' + id)
      e.status = 404
      throw e
    }
    if (runners.has(p.id)) {
      const e = new Error('工作流运行中，请先等待暂停或取消后再编辑分镜')
      e.status = 409
      throw e
    }
    const idx = Number(shotIndex)
    const shot = (p.shots || []).find((s) => Number(s.index) === idx)
    if (!shot) {
      const e = new Error(`未找到镜头 #${idx}`)
      e.status = 404
      throw e
    }
    if (patch.title !== undefined && String(patch.title).trim() !== shot.title) {
      shot.title = String(patch.title).trim()
      shot.framePath = ''
      shot.clipPath = ''
    }
    if (patch.narration !== undefined && String(patch.narration) !== shot.narration) {
      shot.narration = String(patch.narration)
      shot.audioPath = ''
      shot.clipPath = ''
      p.srtPath = ''
    }
    if (patch.visualPrompt !== undefined && String(patch.visualPrompt) !== shot.visualPrompt) {
      shot.visualPrompt = String(patch.visualPrompt)
      shot.framePath = ''
      shot.clipPath = ''
    }
    if (patch.caption !== undefined && String(patch.caption) !== shot.caption) {
      shot.caption = String(patch.caption)
      p.srtPath = ''
    }
    if (patch.durationSec !== undefined && Number(patch.durationSec) > 0) {
      const nextDur = Math.max(1, Math.min(30, Number(patch.durationSec)))
      if (nextDur !== shot.durationSec) {
        shot.durationSec = nextDur
        shot.clipPath = ''
        p.srtPath = ''
      }
    }
    if (patch.motion && MOTIONS.includes(String(patch.motion))) {
      shot.motion = String(patch.motion)
      shot.clipPath = ''
    }
    shot.status = 'edited'
    p.outputPath = ''
    saveProject(p)
    return { ok: true, project: cloneSummary(p) }
  }

  function retryShot(id, shotIndex) {
    loadProjectsOnce()
    const p = projects.get(String(id || ''))
    if (!p) {
      const e = new Error('未找到工作流项目：' + id)
      e.status = 404
      throw e
    }
    if (runners.has(p.id)) {
      const e = new Error('工作流运行中，请先等待暂停或取消后再重做镜头')
      e.status = 409
      throw e
    }
    const idx = Number(shotIndex)
    const shot = (p.shots || []).find((s) => Number(s.index) === idx)
    if (!shot) {
      const e = new Error(`未找到镜头 #${idx}`)
      e.status = 404
      throw e
    }
    shot.framePath = ''
    shot.clipPath = ''
    shot._qaRetried = false
    shot.status = 'pending'
    p.error = ''
    p.scriptOnly = false
    p.outputPath = ''
    saveProject(p)
    launchRunner(p)
    return { ok: true, project: cloneSummary(p) }
  }

  function remove(id) {
    loadProjectsOnce()
    const key = String(id || '')
    deletedIds.add(key)
    const ctrl = runners.get(key)
    if (ctrl) ctrl.cancel()
    const p = projects.get(key)
    if (!p) return { ok: false, removed: false }
    projects.delete(key)
    try { fs.rmSync(p.dir, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: true, removed: true }
  }

  function pruneFinished() {
    loadProjectsOnce()
    let removed = 0
    let freedBytes = 0
    for (const p of [...projects.values()]) {
      if (runners.has(p.id)) continue
      if (!['done', 'failed', 'cancelled'].includes(String(p.status || ''))) continue
      freedBytes += dirSizeBytes(p.dir)
      deletedIds.add(p.id)
      projects.delete(p.id)
      try { fs.rmSync(p.dir, { recursive: true, force: true }) } catch { /* ignore */ }
      removed += 1
    }
    return { ok: true, removed, freedBytes }
  }

  function dispose() {
    for (const ctrl of runners.values()) ctrl.cancel()
    runners.clear()
  }

  return {
    projectsRoot,
    start,
    list,
    get,
    cancel,
    resume,
    retryShot,
    updateShot,
    remove,
    pruneFinished,
    dispose,
  }
}
