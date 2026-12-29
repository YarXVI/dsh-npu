/**
 * 统一 AI 模型运行框架部署中心（AI Runtime Hub · 100% Windows 原生）。
 *
 * 将运行时管理扩展至全部 5 大模态（LLM / 生图生视频 / 语音合成 TTS / 语音识别 ASR / 媒体与文档工具）。
 * 仅保留两种纯 Windows 原生安装通道：
 *   - release  ：官方 GitHub Release Windows 预编译包（国内镜像优先 + 安全校验 + 解压/单文件）
 *   - win-venv ：Windows 独立 Python 虚拟环境（优先 uv，回退 python/py + 清华 PyPI 镜像）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { runtimesDir } from './paths.mjs'
import { fetchSafeUrl } from './safe-fetch.mjs'
import { assertSafeRemoteUrl } from './mirrors.mjs'
import { withInstallLock, isInstallLocked, installInProgressError } from './install-lock.mjs'
import {
  assertInsideDir,
  assertDownloadBytes,
  assertSafeArchiveFile,
  readRuntimeVersion,
  writeRuntimeVersion,
  resolveTarBin,
} from './runtimes.mjs'
import { githubMirrorCandidates } from './framework-update.mjs'

export const HUB_CATEGORIES = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'llm', label: '大语言模型' },
  { id: 'media', label: '生图与生视频' },
  { id: 'tts', label: '语音合成 TTS' },
  { id: 'asr', label: '语音识别 ASR' },
  { id: 'tools', label: '媒体工具' },
])

export const HUB_FRAMEWORKS = Object.freeze({
  /* ----------------------------------------------------------- LLM */
  ollama: {
    id: 'ollama',
    name: 'Ollama',
    category: 'llm',
    badge: 'LLM',
    installType: 'release',
    desc: '开箱即用的本地大模型服务与模型库（支持 CUDA / ROCm / CPU）',
    repo: 'ollama/ollama',
    exeNames: ['ollama.exe'],
    variants: [
      { id: 'ollama-win', label: 'Ollama · CUDA / CPU', desc: 'NVIDIA 显卡与通用 CPU', dir: 'ollama-win', pattern: /^ollama-windows-amd64\.zip$/i },
      { id: 'ollama-rocm', label: 'Ollama · AMD ROCm', desc: 'AMD 显卡 ROCm 加速', dir: 'ollama-rocm', pattern: /^ollama-windows-amd64-rocm\.zip$/i },
    ],
  },
  koboldcpp: {
    id: 'koboldcpp',
    name: 'KoboldCpp',
    category: 'llm',
    badge: 'LLM',
    installType: 'release',
    singleExe: true,
    desc: '免依赖单文件 GGUF 推理引擎（内置 WebUI / 兼容 OpenAI API / 支持故事创作）',
    repo: 'LostRuins/koboldcpp',
    exeNames: ['koboldcpp.exe', 'koboldcpp-nocuda.exe', 'koboldcpp-oldpc.exe'],
    variants: [
      { id: 'koboldcpp-std', label: 'KoboldCpp · 标准版', desc: 'CUDA + Vulkan + CPU', dir: 'koboldcpp-std', pattern: /^koboldcpp\.exe$/i },
      { id: 'koboldcpp-nocuda', label: 'KoboldCpp · 轻量版', desc: 'Vulkan + CPU（无 CUDA）', dir: 'koboldcpp-nocuda', pattern: /^koboldcpp-nocuda\.exe$/i },
      { id: 'koboldcpp-oldpc', label: 'KoboldCpp · 兼容版', desc: '老旧 CPU 兼容模式', dir: 'koboldcpp-oldpc', pattern: /^koboldcpp-oldpc\.exe$/i },
    ],
  },
  basalt: {
    id: 'basalt',
    name: 'Basalt',
    category: 'llm',
    badge: 'LLM',
    installType: 'release',
    desc: '面向 NVIDIA Blackwell (NVFP4/FP8) 与 MoE 内存卸载的高性能本地 LLM 引擎（支持 MTP/DFlash 投机解码）',
    repo: 'jesdga95/basalt',
    exeNames: ['basalt.exe', 'basalt-server.exe'],
    variants: [
      { id: 'basalt-win', label: 'Basalt · Win64', desc: 'Windows x64（Blackwell CUDA）', dir: 'basalt-win', pattern: /^basalt-.*-windows-x64\.zip$/i },
    ],
  },
  exllamav2: {
    id: 'exllamav2',
    name: 'ExLlamaV2',
    category: 'llm',
    badge: 'LLM · Py',
    installType: 'win-venv',
    desc: 'EXL2 量化高速 NVIDIA 推理引擎（低显存高吞吐，Windows 原生 Python 虚拟环境）',
    repo: 'turboderp/exllamav2',
    exeNames: [],
    variants: [
      { id: 'exllamav2-win', label: 'ExLlamaV2 · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'exllamav2-win', pipPackages: ['exllamav2'] },
    ],
  },

  /* ------------------------------------------------- Image / Video */
  comfyui: {
    id: 'comfyui',
    name: 'ComfyUI Portable',
    category: 'media',
    badge: 'Media',
    installType: 'release',
    desc: '主流节点式生图/生视频便携版（Flux / SDXL / Wan / LTX / 工作流生态）',
    repo: 'comfyanonymous/ComfyUI',
    exeNames: ['run_nvidia_gpu.bat', 'run_cpu.bat', 'main.py'],
    variants: [
      { id: 'comfyui-nvidia', label: 'ComfyUI · NVIDIA', desc: 'NVIDIA 显卡便携版', dir: 'comfyui-nvidia', pattern: /^ComfyUI_windows_portable_nvidia\.7z$/i },
      { id: 'comfyui-nvidia-cu126', label: 'ComfyUI · CUDA 12.6', desc: 'NVIDIA CUDA 12.6 便携版', dir: 'comfyui-nvidia-cu126', pattern: /^ComfyUI_windows_portable_nvidia_cu126\.7z$/i },
      { id: 'comfyui-amd', label: 'ComfyUI · AMD', desc: 'AMD 显卡便携版', dir: 'comfyui-amd', pattern: /^ComfyUI_windows_portable_amd\.7z$/i },
      { id: 'comfyui-intel', label: 'ComfyUI · Intel', desc: 'Intel 显卡便携版', dir: 'comfyui-intel', pattern: /^ComfyUI_windows_portable_intel\.7z$/i },
    ],
  },
  diffusers: {
    id: 'diffusers',
    name: 'Diffusers',
    category: 'media',
    badge: 'Media · Py',
    installType: 'win-venv',
    desc: 'HuggingFace 官方图像与视频扩散管线运行时（Flux / SD3.5 / Wan / LTX）',
    repo: 'huggingface/diffusers',
    exeNames: [],
    variants: [
      { id: 'diffusers-win', label: 'Diffusers · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'diffusers-win', pipPackages: ['diffusers', 'accelerate', 'transformers', 'safetensors'] },
    ],
  },
  invokeai: {
    id: 'invokeai',
    name: 'InvokeAI',
    category: 'media',
    badge: 'Media · Py',
    installType: 'win-venv',
    desc: '专业画布、局部重绘与节点工作流生图引擎（Windows 独立 Python 虚拟环境）',
    repo: 'invoke-ai/InvokeAI',
    exeNames: [],
    variants: [
      { id: 'invokeai-win', label: 'InvokeAI · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'invokeai-win', pipPackages: ['invokeai'] },
    ],
  },

  /* ----------------------------------------------------------- TTS */
  'piper-tts': {
    id: 'piper-tts',
    name: 'Piper TTS',
    category: 'tts',
    badge: 'TTS',
    installType: 'release',
    desc: '超轻量级离线神经语音合成引擎（低延迟、纯 CPU 零显存占用）',
    repo: 'rhasspy/piper',
    exeNames: ['piper.exe'],
    variants: [
      { id: 'piper-win', label: 'Piper · Win64', desc: 'Windows x64 便携版', dir: 'piper', pattern: /^piper_windows_amd64\.zip$/i },
    ],
  },
  'f5-tts': {
    id: 'f5-tts',
    name: 'F5-TTS',
    category: 'tts',
    badge: 'TTS · Py',
    installType: 'win-venv',
    desc: '开源零样本声音克隆与流式语音合成引擎（Windows 独立 Python 虚拟环境）',
    repo: 'SWivid/F5-TTS',
    exeNames: [],
    variants: [
      { id: 'f5-tts-win', label: 'F5-TTS · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'f5-tts-win', pipPackages: ['f5-tts'] },
    ],
  },
  'kokoro-onnx': {
    id: 'kokoro-onnx',
    name: 'Kokoro ONNX',
    category: 'tts',
    badge: 'TTS · ONNX',
    installType: 'win-venv',
    desc: '极轻极快的高自然度多语种 ONNX 语音合成引擎（低内存/纯 CPU 可跑）',
    repo: 'thewh1teagle/kokoro-onnx',
    exeNames: [],
    variants: [
      { id: 'kokoro-onnx-win', label: 'Kokoro ONNX · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'kokoro-onnx-win', pipPackages: ['kokoro-onnx', 'soundfile'] },
    ],
  },
  'fish-speech': {
    id: 'fish-speech',
    name: 'Fish Speech',
    category: 'tts',
    badge: 'TTS · Py',
    installType: 'win-venv',
    desc: '高质量多语种零样本 TTS 与独立 API 服务（Windows 独立 Python 虚拟环境）',
    repo: 'fishaudio/fish-speech',
    exeNames: [],
    variants: [
      { id: 'fish-speech-win', label: 'Fish Speech · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'fish-speech-win', pipPackages: ['fish-speech'] },
    ],
  },

  /* ----------------------------------------------------------- ASR */
  'whisper-cpp': {
    id: 'whisper-cpp',
    name: 'whisper.cpp',
    category: 'asr',
    badge: 'ASR',
    installType: 'release',
    desc: '轻量级 C/C++ 本地语音识别与字幕转录引擎（支持 CUDA / CPU）',
    repo: 'ggml-org/whisper.cpp',
    scanReleases: true,
    exeNames: ['whisper-cli.exe', 'main.exe'],
    variants: [
      { id: 'whisper-cpp-cuda12', label: 'whisper.cpp · CUDA 12', desc: 'NVIDIA CUDA 12.4 加速', dir: 'whisper-cuda12', pattern: /^whisper-bin-win-cuda-12.*-x64\.zip$/i },
      { id: 'whisper-cpp-cuda11', label: 'whisper.cpp · CUDA 11', desc: 'NVIDIA CUDA 11.8 加速', dir: 'whisper-cuda11', pattern: /^whisper-bin-win-cuda-11.*-x64\.zip$/i },
      { id: 'whisper-cpp-cpu', label: 'whisper.cpp · CPU', desc: '纯 CPU 通用版', dir: 'whisper-cpu', pattern: /^whisper-bin-(?:win-cpu-)?x64\.zip$/i },
    ],
  },
  'faster-whisper-xxl': {
    id: 'faster-whisper-xxl',
    name: 'Faster-Whisper-XXL',
    category: 'asr',
    badge: 'ASR',
    installType: 'release',
    desc: 'CTranslate2 加速版 Whisper 便携包（带词级时间戳与字幕导出，比原版更快）',
    repo: 'Purfview/whisper-standalone-win',
    scanReleases: true,
    exeNames: ['faster-whisper-xxl.exe'],
    variants: [
      { id: 'faster-whisper-xxl-win', label: 'Faster-Whisper-XXL · Win64', desc: 'Windows 便携版 (.7z)', dir: 'faster-whisper-xxl', pattern: /^Faster-Whisper-XXL_.*_windows\.7z$/i },
    ],
  },
  'sherpa-onnx': {
    id: 'sherpa-onnx',
    name: 'sherpa-onnx',
    category: 'asr',
    badge: 'ASR',
    installType: 'release',
    desc: '次世代跨平台 ONNX 语音全栈运行时（SenseVoice / Paraformer / VAD / TTS）',
    repo: 'k2-fsa/sherpa-onnx',
    exeNames: ['sherpa-onnx-offline.exe', 'sherpa-onnx.exe', 'sherpa-onnx-offline-tts.exe'],
    variants: [
      { id: 'sherpa-onnx-win', label: 'sherpa-onnx · Win64', desc: 'Windows x64 ONNX 共享库版', dir: 'sherpa-onnx', pattern: /^sherpa-onnx-.*-windows-x64-shared\.tar\.bz2$/i },
    ],
  },
  funasr: {
    id: 'funasr',
    name: 'FunASR / SenseVoice',
    category: 'asr',
    badge: 'ASR · Py',
    installType: 'win-venv',
    desc: '阿里达摩院中文高精度语音识别、标点恢复与说话人分离（Windows Python 环境）',
    repo: 'modelscope/FunASR',
    exeNames: [],
    variants: [
      { id: 'funasr-win', label: 'FunASR · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'funasr-win', pipPackages: ['funasr', 'modelscope'] },
    ],
  },

  /* ------------------------------------------------- Media & Docs */
  ffmpeg: {
    id: 'ffmpeg',
    name: 'FFmpeg',
    category: 'tools',
    badge: 'Tool',
    installType: 'release',
    desc: '音视频编解码、字幕烧录、Ken Burns 动态镜头合成与转码核心工具',
    repo: 'BtbN/FFmpeg-Builds',
    exeNames: ['ffmpeg.exe'],
    variants: [
      { id: 'ffmpeg-gpl', label: 'FFmpeg · GPL 完整版', desc: 'Windows x64 含 libx264/libx265', dir: 'ffmpeg', pattern: /^ffmpeg-master-latest-win64-gpl\.zip$/i },
    ],
  },
  mineru: {
    id: 'mineru',
    name: 'MinerU',
    category: 'tools',
    badge: 'OCR · Py',
    installType: 'win-venv',
    desc: '高精度 PDF、学术论文、复杂表格与公式解析引擎（转 Markdown/JSON）',
    repo: 'opendatalab/MinerU',
    exeNames: [],
    variants: [
      { id: 'mineru-win', label: 'MinerU · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'mineru-win', pipPackages: ['mineru'] },
    ],
  },
  'ace-step': {
    id: 'ace-step',
    name: 'ACE-Step',
    category: 'tools',
    badge: 'BGM · Py',
    installType: 'win-venv',
    desc: '开源本地 AI 原创配乐与歌曲生成引擎（可补齐视频工作流原创 BGM）',
    repo: 'ace-step/ACE-Step',
    exeNames: [],
    variants: [
      { id: 'ace-step-win', label: 'ACE-Step · Win Py', desc: 'Windows 独立 Python 虚拟环境', dir: 'ace-step-win', pipPackages: ['ace-step'] },
    ],
  },
})

const PYPI_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple'

function isFile(p) {
  const s = String(p || '')
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isFile() } catch { return false }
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

function runStreamed(cmd, args, opts = {}) {
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {}
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20 * 60 * 1000
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || undefined,
      env: opts.env || process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`${cmd} 执行超时（>${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const handle = (chunk) => {
      const lines = String(chunk || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      for (const line of lines) onLine(line.slice(0, 240))
    }
    child.stdout.on('data', handle)
    child.stderr.on('data', handle)
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${cmd} 退出码 ${code}`))
    })
  })
}

function detectWindowsPython() {
  for (const [cmd, args] of [['uv', ['--version']], ['python', ['--version']], ['py', ['-3', '--version']]]) {
    try {
      const r = spawnSync(cmd, args, { windowsHide: true, timeout: 5000 })
      if (r && r.status === 0) return { tool: cmd }
    } catch { /* ignore */ }
  }
  return null
}

/** 递归最多 2 层查找目标可执行文件 */
export function findHubExeInDir(dir, exeNames = [], depth = 0) {
  if (!dir || depth > 2 || !fs.existsSync(dir)) return ''
  for (const name of exeNames) {
    const direct = path.join(dir, name)
    if (isFile(direct)) return direct
  }
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return '' }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const hit = findHubExeInDir(path.join(dir, e.name), exeNames, depth + 1)
    if (hit) return hit
  }
  return ''
}

export function getHubFrameworkSpec(id) {
  const key = String(id || '').trim()
  return Object.hasOwn(HUB_FRAMEWORKS, key) ? HUB_FRAMEWORKS[key] : null
}

/** 探测单个 Hub 框架在本机的安装状态与所有已安装变体 */
export function probeHubFramework(dataRoot, id) {
  const spec = getHubFrameworkSpec(id)
  if (!spec) return null
  const root = String(dataRoot || '').trim()
  const rtRoot = root ? runtimesDir(root) : ''
  const installedVariants = []

  if (rtRoot) {
    for (const v of spec.variants) {
      const dir = path.join(rtRoot, v.dir)
      if (spec.installType === 'win-venv') {
        const venvPy = path.join(dir, 'venv', 'Scripts', 'python.exe')
        const ver = readRuntimeVersion(dir)
        if (isFile(venvPy) && ver) {
          installedVariants.push({
            variant: v.id,
            label: v.label,
            dir,
            exe: venvPy,
            version: ver,
          })
        }
      } else {
        const exe = findHubExeInDir(dir, spec.exeNames)
        if (exe) {
          installedVariants.push({
            variant: v.id,
            label: v.label,
            dir,
            exe,
            version: readRuntimeVersion(dir),
          })
        }
      }
    }
  }

  const top = installedVariants[0] || null
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    badge: spec.badge,
    installType: spec.installType || 'release',
    desc: spec.desc,
    repo: spec.repo,
    available: !!top,
    variant: top ? top.variant : '',
    exe: top ? top.exe : '',
    version: top ? top.version : '',
    dir: top ? top.dir : (rtRoot && spec.variants[0] ? path.join(rtRoot, spec.variants[0].dir) : ''),
    installedVariants,
    variants: spec.variants.map((v) => ({ id: v.id, label: v.label, desc: v.desc })),
  }
}

export function probeAllHubFrameworks(dataRoot) {
  const out = {}
  for (const id of Object.keys(HUB_FRAMEWORKS)) {
    out[id] = probeHubFramework(dataRoot, id)
  }
  return out
}

/** 根据框架 spec 的正则从 GitHub Release assets 中匹配 Windows 预编译包 */
export function matchHubReleaseAssets(spec, assets = []) {
  const list = Array.isArray(assets) ? assets : []
  const matched = {}
  for (const v of (spec && spec.variants) || []) {
    if (!v.pattern) continue
    for (const a of list) {
      const name = String((a && a.name) || '')
      const url = String((a && a.browser_download_url) || '')
      const size = Number((a && a.size) || 0)
      const digM = /^sha256:([0-9a-f]{64})$/i.exec(String((a && a.digest) || '').trim())
      const sha256 = digM ? digM[1].toLowerCase() : ''
      if (!name || !url) continue
      if (v.pattern.test(name)) {
        matched[v.id] = { name, url, size, ...(sha256 ? { sha256 } : {}) }
        break
      }
    }
  }
  return matched
}

/** 查询指定 Hub 框架的最新可用 Windows Release */
export async function fetchHubLatest(id, opts = {}) {
  const spec = getHubFrameworkSpec(id)
  if (!spec) throw new Error(`未知框架：${id || '(空)'}`)
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000
  const checkedAt = Date.now()
  const page = `https://github.com/${spec.repo}/releases`
  const apiUrl = spec.scanReleases
    ? `https://api.github.com/repos/${spec.repo}/releases?per_page=5`
    : `https://api.github.com/repos/${spec.repo}/releases/latest`
  const candidates = githubMirrorCandidates(apiUrl, opts.mirror || '')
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
      const releases = Array.isArray(data) ? data : [data]
      if (spec.installType === 'win-venv') {
        const firstTag = String((releases[0] && (releases[0].tag_name || releases[0].name)) || '').trim()
        return { ok: true, id: spec.id, latest: firstTag || 'latest', tag: firstTag || 'latest', assets: {}, page, checkedAt, source: url }
      }
      let chosen = null
      let matchedAssets = {}
      for (const rel of releases) {
        if (!rel || typeof rel !== 'object') continue
        const m = matchHubReleaseAssets(spec, rel.assets)
        if (Object.keys(m).length > 0) {
          chosen = rel
          matchedAssets = m
          break
        }
      }
      if (!chosen) {
        const firstTag = String((releases[0] && (releases[0].tag_name || releases[0].name)) || '').trim()
        return { ok: false, id: spec.id, latest: firstTag, tag: firstTag, assets: {}, page, checkedAt, error: '未找到兼容的 Windows 预编译包' }
      }
      const tag = String(chosen.tag_name || chosen.name || '').trim()
      return { ok: true, id: spec.id, latest: tag, tag, assets: matchedAssets, page, checkedAt, source: url }
    } catch (e) {
      lastError = e
    }
  }

  return {
    ok: false,
    id: spec.id,
    latest: '',
    tag: '',
    assets: {},
    page,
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

async function downloadFileWithMirrors(asset, destFile, opts = {}) {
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
      log(`[hub-install] ${asset.name} 缺少 SHA-256 校验值，跳过第三方镜像：${url}`)
      if (!lastErr) lastErr = new Error(`${asset.name} 缺少 SHA-256 校验值，已跳过未校验镜像`)
      continue
    }
    try {
      log(`[hub-install] 下载：${url}`)
      onProgress({ phase: 'downloading', phaseLabel, percent: 0, got: 0, total: asset.size || 0, line: asset.name })
      const res = await fetchReleaseUrl(url, {
        headers: { 'user-agent': 'dsh-npu' },
        signal: AbortSignal.timeout(Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20 * 60 * 1000),
      }, opts)
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'no-response'} ${url}`)
      const total = Number(res.headers && res.headers.get && res.headers.get('content-length')) || Number(asset.size) || 0
      fs.mkdirSync(path.dirname(destFile), { recursive: true })
      let got = 0
      let lastReport = 0
      let lastSpeedTs = Date.now()
      let lastSpeedGot = 0
      let speed = 0
      if (res.body && typeof res.body.getReader === 'function') {
        const outStream = fs.createWriteStream(destFile)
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
        fs.writeFileSync(destFile, buf)
        got = buf.length
      }
      if (!got) throw new Error('下载到空文件')
      if (asset.size > 0) assertDownloadBytes(got, asset.size, asset.name)
      if (asset.sha256) await verifyAssetSha256(destFile, asset.sha256, asset.name)
      onProgress({ phase: 'downloading', phaseLabel, percent: 100, got, total: total || got, speed: 0, line: '' })
      return got
    } catch (e) {
      lastErr = e
      try { fs.rmSync(destFile, { force: true }) } catch { /* ignore */ }
      log(`[hub-install] 下载失败（${url}）：${(e && e.message) || e}`)
    }
  }
  throw new Error(`下载 ${asset.name} 失败：${(lastErr && lastErr.message) || lastErr}`)
}

function extractArchive(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true })
    execFile(resolveTarBin(), ['-xf', archivePath, '-C', destDir], { windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024 }, (err) => {
      if (err) return reject(new Error('解压失败（若为 .7z 请确认系统支持 tar 解压或安装 7-Zip）：' + ((err && err.message) || err)))
      resolve()
    })
  })
}

/** 安装或更新指定 Hub 框架与变体到 `<dataRoot>/runtimes/<dir>` */
export async function installHubFramework(id, variant, opts = {}) {
  const spec = getHubFrameworkSpec(id)
  if (!spec) throw new Error(`未知框架：${id || '(空)'}`)
  const vObj = spec.variants.find((x) => x.id === variant) || (variant ? null : spec.variants[0])
  if (!vObj) throw new Error(`框架 ${spec.name} 不支持变体：${variant}`)
  const dataRoot = String(opts.dataRoot || '').trim()
  if (!dataRoot) throw new Error(`缺数据根 dataRoot，拒绝安装 ${spec.name}`)

  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const rtRoot = runtimesDir(dataRoot)
  const targetDir = assertInsideDir(rtRoot, path.join(rtRoot, vObj.dir), `${spec.name} 安装目录`)

  return withInstallLock(`${rtRoot}:hub:${spec.id}:${vObj.id}`, async () => {
    if (spec.installType === 'win-venv') {
      const py = detectWindowsPython()
      if (!py) {
        throw new Error('未检测到 Python 3 或 uv，请先安装 Python 3.10–3.12 后重试')
      }
      onProgress({ phase: 'checking', phaseLabel: `正在查询 ${spec.name} 最新版本…`, percent: null, line: spec.repo })
      const latest = await fetchHubLatest(spec.id, opts).catch(() => ({ ok: false, tag: 'latest' }))
      const version = (latest && latest.tag) || 'latest'
      fs.mkdirSync(targetDir, { recursive: true })
      const venvDir = path.join(targetDir, 'venv')
      const venvPy = path.join(venvDir, 'Scripts', 'python.exe')
      const pkgs = vObj.pipPackages || []
      const extraArgs = vObj.pipArgs || []
      const onLine = (line) => {
        log(`[hub-venv] ${line}`)
        onProgress({ phase: 'installing', phaseLabel: `正在安装 ${spec.name}…`, percent: null, line })
      }
      if (py.tool === 'uv') {
        if (!isFile(venvPy)) {
          onProgress({ phase: 'installing', phaseLabel: `正在创建 ${spec.name} 虚拟环境…`, percent: null, line: venvDir })
          await runStreamed('uv', ['venv', '--allow-existing', '--seed', venvDir], { onLine })
        }
        onProgress({ phase: 'installing', phaseLabel: `正在安装 ${spec.name} 依赖包…`, percent: null, line: pkgs.join(' ') })
        try {
          await runStreamed('uv', ['pip', 'install', '--upgrade', '--python', venvPy, '-i', PYPI_MIRROR, ...extraArgs, ...pkgs], { onLine })
        } catch {
          onProgress({ phase: 'installing', phaseLabel: `镜像失败，正在从官方 PyPI 安装 ${spec.name}…`, percent: null, line: pkgs.join(' ') })
          await runStreamed('uv', ['pip', 'install', '--upgrade', '--python', venvPy, ...extraArgs, ...pkgs], { onLine })
        }
      } else {
        const pyCmd = py.tool === 'py' ? 'py' : 'python'
        const pyPrefix = py.tool === 'py' ? ['-3'] : []
        if (!isFile(venvPy)) {
          onProgress({ phase: 'installing', phaseLabel: `正在创建 ${spec.name} 虚拟环境…`, percent: null, line: venvDir })
          await runStreamed(pyCmd, [...pyPrefix, '-m', 'venv', venvDir], { onLine })
        }
        onProgress({ phase: 'installing', phaseLabel: `正在安装 ${spec.name} 依赖包…`, percent: null, line: pkgs.join(' ') })
        try {
          await runStreamed(venvPy, ['-m', 'pip', 'install', '--upgrade', '-i', PYPI_MIRROR, ...extraArgs, ...pkgs], { onLine })
        } catch {
          onProgress({ phase: 'installing', phaseLabel: `镜像失败，正在从官方 PyPI 安装 ${spec.name}…`, percent: null, line: pkgs.join(' ') })
          await runStreamed(venvPy, ['-m', 'pip', 'install', '--upgrade', ...extraArgs, ...pkgs], { onLine })
        }
      }
      writeRuntimeVersion(targetDir, version)
      return { ok: true, id: spec.id, variant: vObj.id, version, dir: targetDir, exe: venvPy }
    }

    onProgress({ phase: 'checking', phaseLabel: `正在查询 ${spec.name} 最新版本…`, percent: null, line: spec.repo })
    const latest = await fetchHubLatest(spec.id, opts)
    if (!latest.ok) throw new Error(`查询 ${spec.name} 最新版本失败：${latest.error || '未知错误'}`)
    const asset = latest.assets && latest.assets[vObj.id]
    if (!asset || !asset.url) {
      throw new Error(`Release ${latest.tag} 未提供 ${vObj.label} 对应的 Windows 预编译包`)
    }

    const tmpRoot = path.join(rtRoot, `.hub-install-${spec.id}-${Date.now()}`)
    const stagingDir = path.join(tmpRoot, 'staging')
    const safeAssetName = path.basename(String(asset.name || 'download.bin'))
    const downloadDest = assertInsideDir(tmpRoot, path.join(tmpRoot, safeAssetName), `${spec.name} 下载包路径`)
    fs.mkdirSync(stagingDir, { recursive: true })

    try {
      await downloadFileWithMirrors(asset, downloadDest, {
        ...opts,
        phaseLabel: `正在下载 ${safeAssetName}`,
      })

      if (spec.singleExe || /\.exe$/i.test(safeAssetName)) {
        onProgress({ phase: 'installing', phaseLabel: `正在写入 ${spec.name} 可执行文件…`, percent: 95, line: safeAssetName })
        const dstExe = assertInsideDir(stagingDir, path.join(stagingDir, safeAssetName), `${spec.name} 目标可执行文件`)
        fs.copyFileSync(downloadDest, dstExe)
      } else {
        onProgress({ phase: 'extracting', phaseLabel: `正在校验并解压 ${safeAssetName}…`, percent: null, line: safeAssetName })
        await assertSafeArchiveFile(downloadDest, safeAssetName)
        await extractArchive(downloadDest, stagingDir)
      }

      const foundExe = findHubExeInDir(stagingDir, spec.exeNames)
      if (!foundExe) {
        throw new Error(`安装后未找到预期文件（${spec.exeNames.join(' / ')}）`)
      }

      onProgress({ phase: 'installing', phaseLabel: '正在写入运行时目录…', percent: 98, line: targetDir })
      const backupDir = fs.existsSync(targetDir) ? `${targetDir}.bak-${Date.now()}` : ''
      if (backupDir) {
        assertInsideDir(rtRoot, backupDir, `${spec.name} 备份目录`)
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

      const exe = findHubExeInDir(targetDir, spec.exeNames)
      log(`[hub-install] ${vObj.id} 已安装到 ${targetDir}（版本 ${latest.tag}）`)
      return { ok: true, id: spec.id, variant: vObj.id, version: latest.tag, dir: targetDir, exe }
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
}

/** 安全删除指定 Hub 框架的变体目录 */
export function removeHubFramework(dataRoot, id, variant) {
  const spec = getHubFrameworkSpec(id)
  if (!spec) throw new Error(`未知框架：${id || '(空)'}`)
  const root = String(dataRoot || '').trim()
  if (!root) throw new Error('缺数据根 dataRoot')
  const rtRoot = runtimesDir(root)
  const targets = variant
    ? spec.variants.filter((v) => v.id === variant)
    : spec.variants
  if (!targets.length) throw new Error(`框架 ${spec.name} 不支持变体：${variant}`)
  let removed = false
  for (const v of targets) {
    if (isInstallLocked(`${rtRoot}:hub:${spec.id}:${v.id}`)) {
      throw installInProgressError(`${spec.name} (${v.label || v.id})`)
    }
    const targetDir = assertInsideDir(rtRoot, path.join(rtRoot, v.dir), `${spec.name} 删除目录`)
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true })
      removed = true
    }
  }
  return { ok: true, id: spec.id, variant: variant || '', removed }
}
