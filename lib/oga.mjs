import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'

export const OGA_DEFAULTS = Object.freeze({ pythonExe: '', modelDir: '', sdkRoot: '' })
const SERVER = fileURLToPath(new URL('./oga-server.py', import.meta.url))
const VERSION_NOTE = '需要配套的 AMD Ryzen AI SDK、AMD OGA wheel 和 hybrid 模型；1.8 使用 Python 3.12 / onnxruntime-genai-directml-ryzenai 0.14.0 / 1.8 模型包，普通 OGA 不可替代。'

function pathError(value, executable = false) {
  if (typeof value !== 'string') return '路径必须是字符串'
  if (/[\u0000-\u001f\u007f]/.test(value)) return '路径不能包含控制字符'
  if (/^[\\/]{2}/.test(value)) return '不允许 UNC 或设备路径'
  if (!path.isAbsolute(value) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) return '路径必须是本机绝对路径'
  if (executable) {
    if (!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(value))) return '只能使用 Python 可执行文件，不能使用系统命令解释器'
    if (/(^|[\\/])windows[\\/]/i.test(value)) return '不能使用 Windows 系统目录下的解释器'
  }
  return ''
}

export function validateOgaConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const value = { ...OGA_DEFAULTS }
  const warnings = []
  for (const key of Object.keys(value)) {
    const text = src[key] == null ? '' : src[key]
    if (text === '') continue
    const error = pathError(text, key === 'pythonExe')
    if (error) warnings.push(`oga.${key}：${error}`)
    else value[key] = path.normalize(text.trim())
  }
  return { value, warnings }
}

function checkedPath(value, kind, executable = false) {
  const error = pathError(value, executable)
  if (error) throw new Error(error)
  const real = fs.realpathSync(value)
  const realError = pathError(real, executable)
  if (realError) throw new Error(`真实路径无效：${realError}`)
  const stat = fs.statSync(real)
  if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) throw new Error(`${value} 不是${kind === 'dir' ? '目录' : '文件'}`)
  return real
}

function modelFile(root, relative) {
  if (typeof relative !== 'string' || !relative || /[\u0000-\u001f\u007f]/.test(relative) || path.isAbsolute(relative) || path.win32.isAbsolute(relative)) throw new Error('模型引用必须是目录内的相对文件路径')
  const real = checkedPath(path.resolve(root, relative), 'file')
  const rel = path.relative(root, real)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('模型文件或符号链接越过模型目录')
  return real
}

function readModel(root) {
  const file = modelFile(root, 'genai_config.json')
  if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error('genai_config.json 超过 2MB')
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  const model = config?.model
  const session = model?.decoder?.session_options
  if (!session || typeof session !== 'object') throw new Error('缺少 OGA decoder.session_options')
  const providers = Array.isArray(session.provider_options) ? session.provider_options : []
  const ryzen = providers.map((p) => p?.RyzenAI).find((p) => p && typeof p === 'object' && Object.keys(p).some((key) => key.startsWith('hybrid_opt_')))
  const legacy = session.custom_ops_library === 'onnx_custom_ops.dll' && session.custom_allocator === 'shared_d3d_xrt' && session.config_entries?.hybrid_opt_max_seq_length
  if (!ryzen && !legacy) throw new Error('不是 AMD hybrid 模型配置；纯 CPU、DirectML 或 NPU 模型不可作为 NPU prefill + iGPU decode')
  const hybridLimit = Number((ryzen || session.config_entries)?.hybrid_opt_max_seq_length)
  const modelLimit = Number(model.context_length)
  if (!Number.isSafeInteger(hybridLimit) || hybridLimit < 2 || !Number.isSafeInteger(modelLimit) || modelLimit < 2) throw new Error('缺少有效的 hybrid 最大序列长度或 context_length')
  modelFile(root, model.decoder.filename)
  const external = ryzen?.external_data_file || session.external_data_file
  if (external) modelFile(root, external)
  return { contextWindow: Math.min(modelLimit, hybridLimit), configFormat: ryzen ? 'ryzenai-provider' : 'legacy-custom-ops' }
}

function staticInspect(config) {
  const { value, warnings } = validateOgaConfig(config?.oga)
  const result = { ...value, ready: false, installed: false, available: false, loaded: false, hardwareVerified: false, modelId: '', contextWindow: 0, reason: '', versionNote: VERSION_NOTE }
  try {
    if (warnings.length) throw new Error(warnings.join('；'))
    if (!value.pythonExe || !value.modelDir) throw new Error(`尚未配置 oga.pythonExe 和 oga.modelDir。${VERSION_NOTE}`)
    checkedPath(value.pythonExe, 'file', true)
    result.modelDir = checkedPath(value.modelDir, 'dir')
    if (value.sdkRoot) result.sdkRoot = checkedPath(value.sdkRoot, 'dir')
    Object.assign(result, readModel(result.modelDir))
    result.modelId = path.basename(result.modelDir)
    result.available = true
    result.reason = '模型与路径静态检查通过；尚未检测 AMD OGA 依赖或加载模型。'
  } catch (error) {
    result.reason = error.message
  }
  return result
}

export function ogaEnv(config) {
  const { value, warnings } = validateOgaConfig(config?.oga)
  if (warnings.length) throw new Error(warnings.join('；'))
  const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' }
  // 禁止继承任意模块搜索路径；只给本次子进程设置 SDK 环境。
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  if (value.sdkRoot) {
    const root = checkedPath(value.sdkRoot, 'dir')
    env.RYZEN_AI_INSTALLATION_PATH = root
    const dirs = ['deployment', path.join('LLM', 'lib')].map((p) => path.join(root, p)).filter((p) => {
      try {
        const real = checkedPath(p, 'dir')
        const rel = path.relative(root, real)
        return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
      } catch { return false }
    })
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    if (dirs.length) env[key] = [...dirs, env[key] || ''].join(path.delimiter)
  }
  return env
}

export async function inspectOga(config, { probe = false } = {}) {
  const result = staticInspect(config)
  if (!probe || !result.available) return result
  return new Promise((resolve) => {
    try {
      execFile(result.pythonExe, ['-I', '-B', SERVER, '--model', result.modelDir, '--check'], {
        env: ogaEnv(config), cwd: path.dirname(SERVER), windowsHide: true,
        timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        try {
          const check = JSON.parse(stdout.trim())
          result.installed = check.installed === true
          result.ready = !error && check.ready === true && check.backend === 'amd-hybrid'
          result.version = check.version || ''
          result.reason = check.reason || (result.ready ? '依赖检查通过；尚未加载模型或进行硬件推理验证。' : 'AMD OGA 依赖不可用')
          result.dependencyCheck = check
        } catch {
          result.reason = error?.killed ? 'AMD OGA 依赖检测超过 15 秒，未加载模型。' : `AMD OGA 依赖检测失败：${(stderr || error?.message || '输出不是 JSON').slice(0, 1200)}`
        }
        resolve(result)
      })
    } catch (e) {
      result.reason = String((e && e.message) || e)
      resolve(result)
    }
  })
}

export function ogaSlot(config) {
  const info = staticInspect(config)
  if (!info.available) throw new Error(info.reason)
  return {
    id: 'oga', backend: 'amd-hybrid', model: info.modelId, name: `${info.modelId} · AMD OGA Hybrid`,
    exePath: info.pythonExe,
    args: ['-I', '-B', '-u', SERVER, '--model', info.modelDir, '--port', '{port}', '--host', '127.0.0.1'],
    /** 1.9.127：默认空闲 CD 与 config.mjs SLOT_DEFAULTS.idleSec 对齐（300s = 5 分钟；不反向 import config 以免循环依赖） */
    contextWindow: info.contextWindow, enabled: true, llm: true, embed: false, idleSec: 300,
  }
}
