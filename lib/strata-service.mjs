/**
 * Strata 的外部托管服务（supervisor 的 externalService 钩子实现）。
 *
 * 分层：
 *   lib/strata.mjs          —— 只跟 CLI 打交道（探测 / scan / launch / stop），无状态
 *   lib/strata-service.mjs  —— 有状态：每个槽位一个 preset、一个端口、一条串行队列
 *
 * 为什么需要串行队列：
 *   supervisor 的 _kill 是同步的，它把 stop 甩给 Promise（不能阻塞回收流程）。
 *   于是「刚停又立刻启动同一槽位」时，stop 与 start 会并发：
 *   如果 stop 后到，会把刚起来的服务停掉，面板显示就绪、请求全 502。
 *   这里对**同一个 preset** 的所有操作排队，天然消除这个竞态。
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { strataModsDir, legacyStrataDataDir, strataCacheDir } from './paths.mjs'
import { vendorFromNameOnly } from './devices.mjs'
import {
  strataLaunch,
  strataPresetFor,
  strataRunning,
  strataStop,
  resolveStrataLauncher,
  strataScanModel,
  probeStrata,
  // 1.9.80：前台托管（与 llama.cpp 同一形态）
  strataServeConfigPath,
  readStrataServeConfig,
  serveConfigMatches,
  startStrataServe,
  stopStrataServe,
} from './strata.mjs'

/** 取一个本机空闲端口（supervisor 里的 freePort 没有导出，这里实现同一语义） */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(Number(port)))
    })
  })
}

/**
 * 1.9.125：Strata 自己管理的 launch 参数（安全边界）：
 * 这些选项由插件负责拼接（路径/端口/后端/引擎/PLE/视觉/数据目录/管理命令等），
 * 不允许来自槽位 extraArgs 覆盖，避免破坏托管或绕过本地访问限制。
 */
const STRATA_MANAGED_VALUE_FLAGS = new Set([
  '--model-path', '--custom-label', '--save-preset', '--port', '--access', '--data-dir', '--gpu',
  '--gpus', '--gpu-roles', '--backend', '--ple', '--vision', '--context', '--host', '--listen',
  '--api-key', '--api-key-env', '--feed', '--output', '--model', '--family', '--preset',
  '--models-dir', '--gguf-dir', '--gguf-file', '--engine-path', '--pack-path', '--expert-vram',
  '--draft-tokens', '--vram-budget-gib', '--ram-budget-gib', '--expert-skip', '--cpu-coexec',
  '--draft-vocab', '--cluster', '--set', '--delete-preset',
])
const STRATA_MANAGED_BOOL_FLAGS = new Set([
  '--no-api-key', '--yes', '--no-tui', '--new-key', '--no-browser', '--browser', '--open',
  '--stop', '--status', '--list-presets', '--plan', '--show-key', '--restart', '--retune',
  '--move-data', '--setup', '--no-start', '--update', '--rollback-engine', '--build', '--check',
  '--calibrate', '--tune-allow-small',
])

/** 过滤 Strata 槽位手填命令行：保留用户可调的 launch 选项，剔除插件托管的管理/安全项 */
export function filterStrataExtraArgs(list) {
  const raw = Array.isArray(list) ? list.map((x) => String(x)) : []
  const out = []
  const managedFlags = [...STRATA_MANAGED_VALUE_FLAGS, ...STRATA_MANAGED_BOOL_FLAGS]
  for (let i = 0; i < raw.length; i += 1) {
    const tok = String(raw[i] || '').trim()
    if (!tok) continue
    const lower = tok.toLowerCase()
    const eq = lower.indexOf('=')
    const name = eq >= 0 ? lower.slice(0, eq) : lower
    /**
     * 第五轮 R5-STRATA-02：真实 Strata CLI 的 argparse 默认允许长选项**无歧义前缀缩写**
     * （--acc → --access，--por → --port，--no-a → --no-api-key）。旧实现只做精确匹配，
     * 被缩写绕过并可在 admin 参数之后覆盖 --access local / --port，造成局域网无鉴权暴露。
     * 这里把任何「精确匹配或托管长选项的前缀」都按托管项过滤（并丢弃其独立值）。
     */
    const isFlagName = name.startsWith('--')
    const matched = isFlagName ? managedFlags.filter((f) => f === name || f.startsWith(name)) : []
    if (matched.length) {
      const takesValue = matched.some((f) => STRATA_MANAGED_VALUE_FLAGS.has(f))
      if (eq < 0 && takesValue && i + 1 < raw.length && !String(raw[i + 1]).startsWith('-')) i += 1
      continue
    }
    out.push(raw[i])
  }
  return out
}

/**
 * 识别 Strata 槽位对应的模型家族（用于过滤冲突的家族专属参数）。
 * 无法确定时返回 'generic'（保守放行）。
 */
export function detectStrataFamily(slot) {
  const hint = [slot && slot.model, slot && slot.serveModel, slot && slot.name].filter(Boolean).join(' ')
  if (!hint) return 'generic'
  if (/qwen4|qwen-4|q4_lite/i.test(hint)) return 'qwen4'
  if (/ling[-_.\s]*3\.?2|ling32/i.test(hint)) return 'ling'
  if (/hy4[-_.\s]*flash|hy4/i.test(hint)) return 'hy4'
  if (/inkling/i.test(hint)) return 'inkling'
  if (/nemochonk/i.test(hint)) return 'nemochonk'
  if (/qwen3\.?8|qwen3\.?6|unsloth/i.test(hint)) return 'qwen3'
  return 'generic'
}

/**
 * 把 Strata 槽位的模型级启动参数翻译成 strata launch 参数：
 *   根据 detectStrataFamily(slot) 自动过滤与模型家族冲突的专属参数，
 *   避免把 Ling-3.2-Air 专属的 --ram-budget-gib / --cpu-coexec 传给 Qwen4，
 *   或把 Hy4 专属的 --expert-vram 传给其他模型。
 */
export function strataSlotLaunchArgs(slot) {
  const out = []
  const fam = detectStrataFamily(slot)
  const allowFor = (fams) => fam === 'generic' || fams.includes(fam)
  const preset = slot && slot.preset && typeof slot.preset === 'object' ? slot.preset : {}
  const parallel = Number(preset.parallel)
  if (fam !== 'hy4' && Number.isInteger(parallel) && parallel >= 1 && parallel <= 64) out.push('--parallel', String(parallel))
  const thinking = String(preset.thinking || '').trim().toLowerCase()
  if (allowFor(['ling', 'qwen4']) && (thinking === 'on' || thinking === 'off')) out.push('--thinking', thinking)
  const effort = String(preset.effort || '').trim().toLowerCase()
  if (allowFor(['qwen4']) && ['off', 'low', 'medium', 'high', 'xhigh'].includes(effort)) out.push('--effort', effort)
  const vramBud = Number(preset['vram-budget-gib'])
  if (allowFor(['ling', 'nemochonk']) && preset['vram-budget-gib'] != null && preset['vram-budget-gib'] !== '' && Number.isFinite(vramBud) && vramBud >= 0 && vramBud <= 256) {
    out.push('--vram-budget-gib', String(vramBud))
  }
  const ramBud = Number(preset['ram-budget-gib'])
  if (allowFor(['ling']) && preset['ram-budget-gib'] != null && preset['ram-budget-gib'] !== '' && Number.isFinite(ramBud) && ramBud >= 0 && ramBud <= 1024) {
    out.push('--ram-budget-gib', String(ramBud))
  }
  const expertVram = Number(preset['expert-vram'])
  if (allowFor(['hy4']) && preset['expert-vram'] != null && preset['expert-vram'] !== '' && Number.isInteger(expertVram) && expertVram >= 0 && expertVram <= 1024) {
    out.push('--expert-vram', String(expertVram))
  }
  const cpuCoexec = Number(preset['cpu-coexec'])
  if (allowFor(['ling']) && preset['cpu-coexec'] != null && preset['cpu-coexec'] !== '' && Number.isInteger(cpuCoexec) && cpuCoexec >= 1 && cpuCoexec <= 64) {
    out.push('--cpu-coexec', String(cpuCoexec))
  }
  const ple = String(preset.ple || '').trim().toLowerCase()
  if (allowFor(['qwen4']) && (ple === 'q4' || ple === 'q8')) out.push('--ple', ple)
  if (slot && slot.disableMtp === true) {
    out.push('--draft-tokens', '0')
  } else {
    const draftTokens = Number(preset['draft-tokens'])
    if (allowFor(['qwen4', 'hy4']) && preset['draft-tokens'] != null && preset['draft-tokens'] !== '' && Number.isInteger(draftTokens) && draftTokens >= 0 && draftTokens <= 8) {
      out.push('--draft-tokens', String(draftTokens))
    }
    const rawVocab = String(preset['draft-vocab'] == null ? '' : preset['draft-vocab']).trim().toLowerCase()
    if (rawVocab) {
      if (['cjk', 'en', 'cyrillic', 'fr', 'latin'].includes(rawVocab)) {
        out.push('--draft-vocab', rawVocab)
      } else if (/^\d+$/.test(rawVocab) && Number(rawVocab) >= 0 && Number(rawVocab) <= 500000) {
        out.push('--draft-vocab', rawVocab)
      }
    }
  }
  out.push(...filterStrataExtraArgs(slot && slot.extraArgs))
  return out
}

export function replaceStrataArgFlag(args, flag, value) {
  const out = Array.isArray(args) ? args.slice() : []
  const idx = out.indexOf(flag)
  if (idx >= 0 && idx + 1 < out.length) out[idx + 1] = String(value)
  else out.push(flag, String(value))
  return out
}

export function removeStrataArgFlag(args, flag) {
  const out = []
  const arr = Array.isArray(args) ? args : []
  for (let i = 0; i < arr.length; i += 1) {
    if (arr[i] === flag) { i += 1; continue }
    out.push(arr[i])
  }
  return out
}

export function setStrataBoolFlag(args, flag, enabled) {
  const out = (Array.isArray(args) ? args : []).filter((x) => x !== flag)
  if (enabled) out.push(flag)
  return out
}

/**
 * 把槽位级 Strata serve 覆盖参数（kv-quant / kv-mode / vram-reserve-mib /
 * ram-keep-gib / conversation-cache-mib / prefill-batch / ple-io /
 * prefill-cpu-share / draft-tokens / adapt-overlap）同步写回 run config 对象。
 * 对 Qwen4：若用户填了 Ling 专属的 ram-budget-gib 而未填 ram-keep-gib，
 * 自动换算为 --ram-keep-gib + STRATA_RAM_KEEP_GIB + --memory-limit-mib 生效。
 */
export function applyStrataServeOverrides(config, slot, opts = {}) {
  const next = config && typeof config === 'object' ? { ...config } : {}
  const sp = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const fam = detectStrataFamily(slot)
  const totalRamGib = Number(opts && opts.totalRamGib) > 0 ? Number(opts.totalRamGib) : (os.totalmem() / (1024 ** 3))
  const kvQuant = String(sp['kv-quant'] || '').trim().toLowerCase()
  const kvMode = String(sp['kv-mode'] || '').trim().toLowerCase()
  const vramResRaw = sp['vram-reserve-mib']
  const vramReserve = vramResRaw != null && vramResRaw !== '' && Number.isInteger(Number(vramResRaw))
    ? Number(vramResRaw)
    : null
  const ramKeepRaw = sp['ram-keep-gib']
  const explicitRamKeep = ramKeepRaw != null && ramKeepRaw !== '' && Number.isFinite(Number(ramKeepRaw)) && Number(ramKeepRaw) > 0
    ? Number(ramKeepRaw)
    : null
  const ramBudRaw = sp['ram-budget-gib']
  const ramBudgetGib = ramBudRaw != null && ramBudRaw !== '' && Number.isFinite(Number(ramBudRaw)) && Number(ramBudRaw) > 0
    ? Number(ramBudRaw)
    : null
  const convCacheRaw = sp['conversation-cache-mib']
  const convCacheMib = convCacheRaw != null && convCacheRaw !== '' && Number.isInteger(Number(convCacheRaw)) && Number(convCacheRaw) >= 0 && Number(convCacheRaw) <= 32768
    ? Number(convCacheRaw)
    : null
  const prefillRaw = sp['prefill-batch']
  const prefillBatch = prefillRaw != null && prefillRaw !== '' && Number.isInteger(Number(prefillRaw))
    ? Number(prefillRaw)
    : null
  const pleIo = String(sp['ple-io'] || '').trim().toLowerCase()
  const prefillCpuShare = String(sp['prefill-cpu-share'] || '').trim().toLowerCase()
  const adaptOverlap = sp['adapt-overlap'] === '0' || sp['adapt-overlap'] === '1' ? String(sp['adapt-overlap']) : ''
  const wantSpec = slot && slot.disableMtp === true
    ? 0
    : (sp['draft-tokens'] != null && sp['draft-tokens'] !== '' && Number.isInteger(Number(sp['draft-tokens'])) ? Number(sp['draft-tokens']) : null)
  let changed = false
  if (Array.isArray(next.args)) {
    if (kvQuant) {
      next.args = replaceStrataArgFlag(next.args, '--kv', kvQuant)
      changed = true
    }
    if (kvMode === 'grow') {
      next.args = removeStrataArgFlag(next.args, '--kv-resident')
      next.args = setStrataBoolFlag(next.args, '--kv-grow', true)
      changed = true
    } else if (kvMode === 'resident') {
      next.args = setStrataBoolFlag(next.args, '--kv-grow', false)
      next.args = replaceStrataArgFlag(next.args, '--kv-resident', 20480)
      changed = true
    }
    if (vramReserve !== null && vramReserve >= 128 && vramReserve <= 8192) {
      next.args = replaceStrataArgFlag(next.args, '--vram-reserve-mib', vramReserve)
      changed = true
    }
    if (prefillBatch !== null && prefillBatch >= 256 && prefillBatch <= 16384) {
      next.args = replaceStrataArgFlag(next.args, '--prefill', prefillBatch)
      changed = true
    }
    if (['direct', 'mmap', 'ram', 'anon'].includes(pleIo)) {
      next.args = replaceStrataArgFlag(next.args, '--ple-io', pleIo)
      changed = true
    }
    if (convCacheMib !== null) {
      next.args = replaceStrataArgFlag(next.args, '--conversation-cache-mib', convCacheMib)
      changed = true
    }
  }
  if (explicitRamKeep !== null) {
    const keepStr = String(explicitRamKeep)
    if (Array.isArray(next.args)) next.args = replaceStrataArgFlag(next.args, '--ram-keep-gib', keepStr)
    next.env = { ...(next.env || {}), STRATA_RAM_KEEP_GIB: keepStr }
    changed = true
  } else if (fam === 'qwen4' && ramBudgetGib !== null && totalRamGib > ramBudgetGib) {
    const derivedKeep = Math.max(8, Math.round(totalRamGib - ramBudgetGib))
    const memLimitMib = Math.round(ramBudgetGib * 1024)
    if (Array.isArray(next.args)) {
      next.args = replaceStrataArgFlag(next.args, '--ram-keep-gib', derivedKeep)
      next.args = replaceStrataArgFlag(next.args, '--memory-limit-mib', memLimitMib)
    }
    next.env = { ...(next.env || {}), STRATA_RAM_KEEP_GIB: String(derivedKeep), STRATA_MEMORY_LIMIT_MIB: String(memLimitMib) }
    changed = true
  }
  if (wantSpec !== null) {
    next.qwen4_mtp_spec = wantSpec
    if (Array.isArray(next.args)) next.args = replaceStrataArgFlag(next.args, '--spec', wantSpec)
    changed = true
  }
  if (adaptOverlap) {
    next.env = { ...(next.env || {}), STRATA_ADAPT_OVERLAP: adaptOverlap }
    changed = true
  }
  if (['auto', '0', '0.25', '0.5'].includes(prefillCpuShare)) {
    next.env = { ...(next.env || {}), STRATA_PREFILL_CPU_SHARE: prefillCpuShare }
    changed = true
  }
  if (changed) {
    if (Array.isArray(next.args_written)) next.args_written = next.args.slice()
    if (Array.isArray(next.args_derived)) next.args_derived = next.args.slice()
  }
  return { config: next, changed }
}

/** Strata 后端变体 → launch/serve 的 --backend 与引擎名（实际启动与诊断摘要共用）。 */
export const STRATA_VARIANT_BACKENDS = Object.freeze({
  'strata-cuda': { launch: 'nvidia', engine: 'cuda' },
  'strata-hip': { launch: 'amd', engine: 'hip' },
  'strata-sycl': { launch: 'intel', engine: 'sycl' },
})

const STRATA_VARIANT_VENDOR = Object.freeze({
  'strata-cuda': 'nvidia',
  'strata-hip': 'amd',
  'strata-sycl': 'intel',
})

function loadCachedGpus(config) {
  try {
    const dataRoot = String((config && config.dataRoot) || '').trim()
    if (!dataRoot) return []
    const f = path.join(dataRoot, '.cache', 'hardware.json')
    if (!fs.existsSync(f)) return []
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (Array.isArray(j && j.gpus)) return j.gpus
    if (Array.isArray(j && j.hw && j.hw.gpus)) return j.hw.gpus
    if (Array.isArray(j && j.hardware && j.hardware.gpus)) return j.hardware.gpus
    return []
  } catch { return [] }
}

/**
 * Convert UI's cross-vendor physical GPU index (deviceBinding.strata) into the
 * vendor-local index expected by `strata launch --backend <vendor> --gpu <N>`.
 * Example: [AMD idx 0, NVIDIA idx 1] + strata-cuda + "1" -> "0".
 */
export function strataVendorGpuIndex(rawIndex, backend, gpus = []) {
  const s = String(rawIndex == null ? '' : rawIndex).trim()
  const m = /^(\d+)/.exec(s)
  if (!m) return ''
  const idx = Number(m[1])
  const wantVendor = STRATA_VARIANT_VENDOR[String(backend || '').trim()]
  const list = Array.isArray(gpus) ? gpus : []
  if (!wantVendor || !list.length) return m[1]
  const vendorOf = (g) => String((g && g.vendor) || '').trim().toLowerCase() || vendorFromNameOnly(g && g.name)
  const valid = (g) => !!g && typeof g === 'object' && g.virtual !== true && !!vendorOf(g)
  const target = idx >= 0 && idx < list.length ? list[idx] : null
  if (valid(target) && vendorOf(target) === wantVendor) {
    let local = 0
    for (let i = 0; i < idx; i += 1) {
      if (valid(list[i]) && vendorOf(list[i]) === wantVendor) local += 1
    }
    return String(local)
  }
  const sameVendor = list.filter((g) => valid(g) && vendorOf(g) === wantVendor)
  if (sameVendor.length === 1) return '0'
  return m[1]
}

function strataBindingGpu(config, slot) {
  const bound = String((config && config.deviceBinding && config.deviceBinding.strata) || '').trim()
  if (!bound || /^auto$/i.test(bound)) return String((slot && slot.gpu) || '').trim()
  return strataVendorGpuIndex(bound, slot && slot.backend, loadCachedGpus(config))
}

/**
 * 「启动参数与诊断」里的 Strata 只读摘要：由模型调用表的 Strata 槽位与全局设置派生。
 * 不写 startup-args.json（Strata 没有按框架的 argv 模板），也不改动槽位配置。
 * 字段/过滤规则与实际 strata launch 共用 strataSlotLaunchArgs / STRATA_VARIANT_BACKENDS。
 */
export function summarizeStrataStartupArgs(config = {}) {
  const slots = Array.isArray(config && config.slots) ? config.slots : []
  const dataDir = String((config && config.strataDataDir) || '').trim()
  return slots
    .filter((slot) => slot && slot.enabled !== false && /^strata(?:-|$)/.test(String(slot.backend || '')))
    .map((slot) => {
      const preset = slot.preset && typeof slot.preset === 'object' ? slot.preset : {}
      const args = []
      const model = String(slot.serveModel || slot.model || '')
      if (model) args.push('--model-path', model)
      const ctx = Number(slot.contextWindow)
      if (Number.isFinite(ctx) && ctx > 0) args.push('--context', String(Math.trunc(ctx)))
      const presetArgs = strataSlotLaunchArgs(slot)
      args.push(...presetArgs)
      const backend = STRATA_VARIANT_BACKENDS[String(slot.backend || '')]
      if (backend) args.push('--backend', backend.launch)
      const gpu = strataBindingGpu(config, slot)
      if (gpu) args.push('--gpu', gpu)
      if (dataDir) args.push('--data-dir', dataDir)
      return {
        id: String(slot.id || ''),
        alias: String(slot.alias || ''),
        model,
        args,
        source: 'model-slot',
        automatic: ['--ple', '--vision'],
      }
    })
}

export function createStrataService(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({})
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  /**
   * 1.9.80：注入宿主能力。
   *   spawn —— 让测试能替换成假进程；生产用 node:child_process.spawn
   *   assign —— 把 serve 进程挂进 DSH 的 Job Object（DSH 退出/被杀时内核连带清理）
   */
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : undefined
  const assignJob = typeof opts.assign === 'function' ? opts.assign : null
  /** @type {Map<string, {port:number, preset:string, startedAt:number, profile:string}>} */
  const live = new Map()
  /** @type {Map<string, Promise<any>>} 每个 preset 的串行队列尾 */
  const queues = new Map()
  /**
   * 正在启动中的 preset。
   *
   * 为什么需要它：start 会跑几分钟~几小时（下载引擎/准备模型），这期间 live 里还没有
   * 这条记录。若此时 stopAll（插件退出）或 cleanupOwned（启动时清理遗留）只看 live，
   * 就会漏掉「正在起、马上要起」的那个 → 退出后留下一个刚被拉起来的服务。
   */
  // 第七轮 R7-SVC-04：pending 改为 Map<preset, 计数>，start() 同步登记（不再等队列 microtask）；
  // closing 在 stopAll 期间拒绝新启动，避免 stopAll 返回后又有 serve 子进程被拉起。
  const pending = new Map()
  const inflightChildren = new Set()
  let closingCount = 0
  const isClosing = () => closingCount > 0
  const trackChild = (ch) => {
    if (!ch || typeof ch !== 'object') return
    inflightChildren.add(ch)
    if (typeof ch.once === 'function') {
      ch.once('exit', () => { inflightChildren.delete(ch) })
      ch.once('error', () => { inflightChildren.delete(ch) })
    }
  }
  function markPending(preset) { pending.set(preset, (pending.get(preset) || 0) + 1) }
  function clearPending(preset) {
    const n = (pending.get(preset) || 0) - 1
    if (n > 0) pending.set(preset, n)
    else pending.delete(preset)
  }
  const startCancelled = () => ({ ok: false, port: 0, reason: 'Strata 服务正在停止，已取消启动' })

  /** 把操作排进该 preset 的队列，保证 stop 不会与 start 交错 */
  function enqueue(key, fn) {
    const prev = queues.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    // 队列尾只用于排序，错误由调用方各自的 Promise 承担
    queues.set(key, next.then(() => {}, () => {}))
    return next
  }

  const cfgOf = () => {
    try { return getConfig() || {} } catch { return {} }
  }

  function launcher() {
    const c = cfgOf()
    return resolveStrataLauncher(c.strataExe || '', process.env, { dataRoot: c.dataRoot })
  }

  /**
   * Strata 的数据根（模型 / 引擎包下载到哪里）。
   *
   * 1.9.79：用户可能把整个安装搬到 `<dataRoot>/runtimes/Strata`（与 llama.cpp 并列）。
   * 实测那种布局下 Strata **自己的默认数据根仍然指向 `%LOCALAPPDATA%\Strata\Strata-data`**
   * —— `launch --plan` 会去旧位置找模型然后报「This file does not exist」。
   * 所以：用户没显式配 `strataDataDir` 时，若数据根下存在 `Strata-data` 就自动用它。
   */
  function autoDataDir(c) {
    const custom = String((c && c.strataDataDir) || '').trim()
    if (custom) return custom
    const root = String((c && c.dataRoot) || '').trim()
    if (!root) return ''
    /**
     * 两条都必须在**数据根内**（用户要求：不许默认写 AppData）。
     *   1. `<dataRoot>/runtimes/Strata/Strata-data` —— Strata 自带的布局（本机现状，
     *      用户把整个安装搬到了 runtimes 下）；
     *   2. `<dataRoot>/Mods/strata` —— 按「模型归 Mods」的统一约定，新装走这里。
     * 两者都不存在时也返回第 2 条（让新下载落在 Mods 下，而不是 Strata 自己的 AppData 默认）。
     */
    /**
     * 1.9.79：按模型格式分目录 —— Strata 的模型归 `Mods/Strata`（里面有它自己的
     * `models/`）。旧的 `runtimes/Strata/Strata-data` 只在迁移前作为兜底。
     */
    const formatted = strataModsDir(root)
    try { if (fs.statSync(formatted).isDirectory()) return formatted } catch { /* 还没迁移 */ }
    const shipped = legacyStrataDataDir(root)
    try { if (fs.statSync(shipped).isDirectory()) return shipped } catch { /* 也没有 */ }
    return formatted
  }

  // 1.9.120：Strata 后端变体（映射定义在模块顶部，诊断摘要与实际启动共用）。
  const backendVariantOf = (slot) => STRATA_VARIANT_BACKENDS[String((slot && slot.backend) || '')] || null

  function handles(slot) {
    return /^strata(?:-|$)/.test(String((slot && slot.backend) || ''))
  }

  /** preset 名：用槽位 id（稳定、可读、重启后仍是同一个） */
  const presetOf = (slot) => strataPresetFor((slot && slot.id) || 'slot')

  /**
   * 启动一个槽位对应的 Strata 服务。
   * @returns {Promise<{ok:boolean, port:number, reason:string}>}
   */
  function start(slot) {
    const preset = presetOf(slot)
    if (isClosing()) return Promise.resolve(startCancelled())
    // 第七轮 R7-SVC-04：必须在 enqueue 前同步登记 pending，否则同一 tick 内 stopAll 看不到它。
    markPending(preset)
    return enqueue(preset, async () => {
      try {
        if (isClosing()) return startCancelled()
        return await startNow(slot, preset)
      } finally {
        clearPending(preset)
      }
    })
  }

  async function startNow(slot, preset) {
    {
      if (isClosing()) return startCancelled()
      const prev = live.get(preset)
      if (prev && prev.child) {
        try { stopStrataServe(prev.child) } catch { /* ignore */ }
        live.delete(preset)
      }
      const c = cfgOf()
      const l = launcher()
      if (!l) return { ok: false, port: 0, reason: '没有找到 Strata：先安装 Strata Terminal，或在面板「设置」里填 strata 路径' }
      const modelPath = String((slot && (slot.serveModel || slot.model)) || '').trim()
      if (!modelPath) return { ok: false, port: 0, reason: '槽位没有模型路径' }
      const variant = backendVariantOf(slot)

      /**
       * 启动前先清掉同 preset 的残留。
       * 为什么必须先清：Strata 的 launch 在「同一 preset 已有服务但 choices 不同」时
       * 会拒绝（--no-tui 模式不弹窗），报 "A server is already running ... use --restart"。
       * 我们自己起的一定是本插件的 preset，停它不存在误伤用户手动启动的 Strata
       * （那些的 profile 是 launch-<用户 preset>）。
       */
      try {
        const st = await strataRunning(l)
        const hit = st.ok && st.running.some((x) => x.name === preset || x.name === 'launch-' + preset)
        if (hit) {
          log('Strata：清理同一 preset 的残留引擎 ' + preset)
          await strataStop(l, preset)
        }
      } catch (e) {
        log('Strata：启动前检查残留失败（继续启动）：' + ((e && e.message) || e))
      }

      /**
       * 1.9.78：按盘上**实际有的文件**决定 --ple q4|q8。
       *
       * 真机踩到的：Qwen4 的 PLE 表有 Q4（11.5GB）和 Q8_0（21.7GB）两份，
       * Strata 默认「内存够就 Q8」。本机只下了 Q4，launch 直接报
       * 「Qwen4-35B-A3B-PLE-Q8_0.gguf is missing」——用户完全看不懂。
       * 这里先 scan 一次（只读、约 1 秒），按 use.files.ple 的实际文件名推导。
       */
      const extra = []
      /**
       * 图片 reader 的开关也要按**盘上有没有**来定，不能只看槽位填没填 mmproj。
       * Strata 的 reader 是独立的 Vision.strata（约 0.9GB）：没有它却传 --vision on，
       * launch 会尝试下载（HF 慢/不通时就是一次几十分钟的卡住）。
       */
      if (isClosing()) return startCancelled()
      let vision = 'off'
      const userPle = String((slot && slot.preset && slot.preset.ple) || '').trim().toLowerCase()
      try {
        const scan = await strataScanModel(l, modelPath, { timeoutMs: 60000 })
        const ple = scan && scan.files && scan.files.ple
        if (!userPle && ple && /\.gguf$/i.test(String(ple))) {
          extra.push('--ple', /q8/i.test(path.basename(String(ple))) ? 'q8' : 'q4')
        }
        if ((!slot || slot.disableMmproj !== true) && scan && scan.files && scan.files.vision) vision = 'on'
      } catch (e) {
        log('Strata：启动前扫描模型失败（继续按默认参数启动）：' + ((e && e.message) || e))
      }

      if (isClosing()) return startCancelled()
      const port = await freePort()
      if (isClosing()) return startCancelled()
      const startedAt = Date.now()
      // 秒 → 毫秒；配置缺省时交给内置默认（4 小时），不要传 0 让它变 NaN
      const secs = Number(c.strataStartTimeoutSec)
      const timeoutMs = Number.isFinite(secs) && secs >= 60 ? Math.round(secs * 1000) : undefined
      /**
       * 1.9.80：**先试前台托管**（用户要求「严格按照 llama.cpp 一样内置」）。
       *
       * Strata 官方的 `serve` 就是前台形态：给 run config + 端口，进程一直跑，
       * 杀进程即停 —— 与 llama-server 同构。run config 由 launch 生成一次
       * （`<Strata 根>/launch/<preset>.json`），之后每次直接 serve：
       *   - 进程是 supervisor 的子进程（`child` 记在 live 里，stop 直接杀树）；
       *   - 挂进 DSH 的 Job Object，DSH 退出/被杀时内核连带清理；
       *   - 不再需要「退出前 stopAll 外部服务」这套补救。
       *
       * 配置不存在或与本次期望不一致（首次 / 换模型 / 改上下文 / 换卡）时，
       * 回退 launch：它会重新派生配置，同时把服务起起来（本次照常可用）。
       */
      const gpuBind = strataBindingGpu(c, slot)
      const slotExtra = strataSlotLaunchArgs(slot)
      const argSig = JSON.stringify({ slotExtra, backend: variant ? variant.engine : '', gpu: gpuBind, vision, extra, disableMmproj: !!(slot && slot.disableMmproj), disableMtp: !!(slot && slot.disableMtp) })
      const readyBase = String((c && c.dataRoot) || '').trim() || os.tmpdir()
      const readyDir = strataCacheDir(readyBase)
      const argSidecar = path.join(readyDir, preset + '.slotargs.json')
      let storedArgSig = null
      try { storedArgSig = fs.readFileSync(argSidecar, 'utf8').trim() } catch { /* 还没有记录 */ }
      /**
       * 1.9.125：run config 匹配只检查模型/上下文/显卡，感知不到用户改过/清空过
       * parallel / thinking / 命令行参数；用 sidecar 记住上次 launch 的参数签名，
       * 不一致就回退 launch 重新生成配置（不匹配的 fast serve 会继续用旧参数）。
       */
      const argsMatch = (slotExtra.length === 0 && storedArgSig == null) ? true : storedArgSig === argSig
      const configPath = strataServeConfigPath(l, preset, { dataDir: autoDataDir(c) })
      const config = readStrataServeConfig(configPath)
      if (config && argsMatch && serveConfigMatches(config, { modelPath, context: Number(slot && slot.contextWindow) || 0, gpu: gpuBind, backend: variant ? variant.engine : '' })) {
        try {
          log('Strata：前台托管启动 ' + (slot.id || '') + '（配置 ' + configPath + '，端口 ' + port + '）')
          let lastServeLine = 0
          /**
           * 1.9.81：ready 是**插件的数据文件**，不写系统 temp —— 数据根优先
           * （`<dataRoot>/.cache/strata`），拿不到数据根才退回 os.tmpdir。
           * 与「框架/模型只按 <dataRoot> 分类」同一条约定。
           */
          try { fs.mkdirSync(readyDir, { recursive: true }) } catch { /* 建不出来由 Strata 报错 */ }
          const readyFile = path.join(readyDir, 'ready-' + preset + '-' + process.pid + '-' + Date.now() + '.json')
          /**
           * 1.9.82：懒加载 —— 把「空闲卸载 / 显存门槛」写进 serve 用的 run config。
           *
           * serve.server 原生支持 `idle_unload_s`（闲置后只卸权重、服务保活）与
           * `min_free_vram_mib`（显存不够就不加载，503 而不是 OOM），但 `strata serve`
           * 的命令行不暴露它们，只读 run config。所以在 <dataRoot>/.cache/strata
           * 写一份**副本**（原配置不动，Strata 仍按它判断新鲜度）。
           */
          let serveConfig = configPath
          try {
            const lazy = (c && c.lazyLoad) || {}
            const idleUnload = Number(lazy.strataIdleUnloadSec) || 0
            const minFree = Number(lazy.strataMinFreeVramMB) || 0
            const base = readStrataServeConfig(configPath) || {}
            const ov = applyStrataServeOverrides(base, slot)
            if (idleUnload > 0 || minFree > 0 || variant || ov.changed) {
              const next = ov.config
              if (idleUnload > 0) next.idle_unload_s = Math.max(1, Math.round(idleUnload))
              if (minFree > 0) next.min_free_vram_mib = Math.max(0, Math.round(minFree))
              if (variant) next.backend = variant.engine
              fs.mkdirSync(readyDir, { recursive: true })
              const copy = path.join(readyDir, preset + '.serve.json')
              fs.writeFileSync(copy, JSON.stringify(next, null, 1))
              serveConfig = copy
              if (variant) log('Strata：强制后端 ' + variant.engine + '（' + slot.backend + '）')
              if (idleUnload > 0 || minFree > 0) log('Strata：懒加载已启用（空闲 ' + idleUnload + 's 卸载，显存门槛 ' + minFree + ' MB）')
            }
          } catch (e) {
            log('Strata：写懒加载配置副本失败（继续用原配置）：' + ((e && e.message) || e))
            serveConfig = configPath
          }
          if (isClosing()) return startCancelled()
          let s = null
          let assignedChildPid = 0
          try {
            s = await startStrataServe(l, {
              configPath: serveConfig,
              port,
              readyFile,
              timeoutMs,
              spawn: spawnImpl,
              env: variant ? { STRATA_ENGINE_BACKEND: variant.engine } : undefined,
              onSpawn: (child) => {
                trackChild(child)
                if (assignJob && child && child.pid) {
                  assignedChildPid = Number(child.pid)
                  try {
                    const ok = assignJob(assignedChildPid)
                    if (!ok) log('Strata：serve 进程未能加入 Job Object（继续，靠 kill 兜底）')
                  } catch (e) { log('Strata：assign Job Object 失败：' + ((e && e.message) || e)) }
                }
              },
              onLine: (line) => {
                const now = Date.now()
                if (now - lastServeLine < 15000) return
                lastServeLine = now
                log('Strata[' + (slot.id || '') + '] ' + line.slice(0, 300))
              },
            })
          } finally {
            try { fs.rmSync(readyFile, { force: true }) } catch { /* ignore */ }
          }
          if (s && s.child) trackChild(s.child)
          // 第七轮 R7-SVC-04：若停止请求在 serve 启动期间到达，立即杀掉刚 spawn 的子进程，不登记 live。
          if (isClosing()) {
            try { stopStrataServe(s.child) } catch { /* ignore */ }
            return startCancelled()
          }
          // 挂进 DSH 的 Job Object：DSH 退出/被杀 → 内核连带结束 serve 与引擎
          if (assignJob) {
            const targetPid = Number(s.pid) || Number(s.child && s.child.pid) || 0
            if (targetPid && targetPid !== assignedChildPid) {
              try {
                const ok = assignJob(targetPid)
                if (!ok) log('Strata：serve 进程未能加入 Job Object（继续，靠 kill 兜底）')
              } catch (e) { log('Strata：assign Job Object 失败：' + ((e && e.message) || e)) }
            }
          }
          let modelId = s.modelId || ''
          if (!modelId) {
            try {
              const res = await fetch('http://127.0.0.1:' + s.port + '/v1/models', { signal: AbortSignal.timeout(5000) })
              if (res.ok) {
                const j = await res.json()
                modelId = String((j && Array.isArray(j.data) && j.data[0] && j.data[0].id) || '')
              }
            } catch (e) {
              log('Strata：读取 /v1/models 失败（请求里的 model 不会被改写）：' + ((e && e.message) || e))
            }
          }
          if (isClosing()) {
            try { stopStrataServe(s.child) } catch { /* ignore */ }
            return startCancelled()
          }
          live.set(preset, { port: s.port, preset, startedAt, profile: preset, modelId, child: s.child, mode: 'serve' })
          if (s.child && typeof s.child.once === 'function') {
            s.child.once('exit', () => {
              const cur = live.get(preset)
              if (cur && cur.child === s.child) live.delete(preset)
            })
          }
          log('Strata：已就绪 ' + (slot.id || '') + ' → http://127.0.0.1:' + s.port + '（前台托管' + (modelId ? '，模型 id ' + modelId : '') + '）')
          return { ok: true, port: s.port, reason: '', modelId, mode: 'serve' }
        } catch (e) {
          // 失败时可能留下半截 serve 进程：先清掉再回退，避免两个服务抢同一张卡
          try { if (e && e.child) stopStrataServe(e.child) } catch { /* 清理失败不掩盖原因 */ }
          log('Strata：前台托管失败，回退 launch 重新生成配置：' + ((e && e.message) || e))
        }
      }
      if (isClosing()) return startCancelled()
      log('Strata：启动 ' + (slot.id || '') + '（模型 ' + modelPath + '，端口 ' + port + '，preset ' + preset + '）')
      let lastLine = 0
      let r = null
      try {
        r = await strataLaunch(l, {
        modelPath,
        preset,
        /**
         * label 用**槽位 id**，不用 alias：Strata 会拿它拼 model id 与 packs 目录名。
         * 用户的 alias 可能是中文（'翻译'），拼进路径/模型 id 后既不好读也容易在
         * 不同工具链里出编码问题；id 一定是 ASCII（chat-strata）。
         */
        label: String((slot && slot.id) || '').slice(0, 60) || undefined,
        port,
        context: Number(slot && slot.contextWindow) || 0,
        vision,
        extra: [...extra, ...slotExtra],
        dataDir: autoDataDir(c) || undefined,
        /**
         * 1.9.79：GPU 绑定来自配置 `deviceBinding.strata`（物理卡序号），
         * 面板「GPU 设备绑定」里能选；留空/auto = 交给 Strata 自己挑。
         */
        gpu: gpuBind || undefined,
        backend: variant ? variant.launch : undefined,
        spawn: spawnImpl,
        timeoutMs,
        /**
         * 1.9.80：引导阶段（launch 重新生成配置并起后台服务）也要进同一个 Job Object。
         * launch 用 detached 方式起 owner host，但没带 CREATE_BREAKAWAY_FROM_JOB，
         * 所以 host/serve/引擎都会继承这里的 job：DSH 退出/被杀时一起结束。
         */
        onSpawn: (child) => {
          trackChild(child)
          if (assignJob && child && child.pid) {
            try { assignJob(Number(child.pid)) } catch { /* 挂 job 失败不影响启动 */ }
          }
        },
        // 下载/准备可能要几分钟：每 15 秒把最新一行进度转进插件日志
          onLine: (line) => {
            const now = Date.now()
            if (now - lastLine < 15000) return
            lastLine = now
            log('Strata[' + (slot.id || '') + '] ' + line.slice(0, 300))
          },
        })
      } catch (e) {
        /**
         * launch 自己抛了（超时/被 kill/无法启动）：它可能已经把 runtime 拉起来一半，
         * 也可能留下半截下载。必须清一次再往上抛，否则调用方只看到「启动失败」，
         * 而残留的 runtime 仍占端口/显存，下次启动撞「already running」。
         */
        try { await strataStop(l, preset) } catch { /* 清理失败不掩盖原始错误 */ }
        throw e
      }
      if (r && r.ok && isClosing()) {
        try { await strataStop(l, preset) } catch { /* ignore */ }
        return startCancelled()
      }
      if (r && r.ok) {
        try { fs.mkdirSync(readyDir, { recursive: true }); fs.writeFileSync(argSidecar, argSig, 'utf8') } catch { /* 非致命 */ }
        // 冷 launch 重新生成 run config 后，重新解析最新 configPath 再补回 kv-quant / draft-tokens / adapt-overlap 覆盖。
        try {
          const launchedConfigPath = strataServeConfigPath(l, preset, { dataDir: autoDataDir(c) })
          const launchedCfg = readStrataServeConfig(launchedConfigPath)
          if (launchedCfg) {
            const ov = applyStrataServeOverrides(launchedCfg, slot)
            if (ov.changed) fs.writeFileSync(launchedConfigPath, JSON.stringify(ov.config, null, 1), 'utf8')
          }
        } catch (e) {
          log('Strata：冷启动后回写 kv-quant/adapt-overlap 覆盖失败：' + ((e && e.message) || e))
        }
      }
      if (!r.ok) {
        log('Strata：启动失败 ' + (slot.id || '') + '：' + r.reason)
        /**
         * 失败也要清一次：launch 可能已经起了 runtime host（只是没通过健康检查/模型没装好），
         * 不清理的话它会一直占着端口与显存，而插件这边已经认定「启动失败」。
         * 幂等：什么都没有在跑时 strataStop 返回 0。
         */
        try { await strataStop(l, preset) } catch { /* 清理失败不掩盖原始错误 */ }
        return { ok: false, port: 0, reason: r.reason || 'Strata 启动失败' }
      }
      /**
       * 读出服务对外暴露的真实 model id。
       *
       * 为什么需要：Strata 的 id 是它自己拼的（`<family>-custom-<label>`），
       * 插件槽位的 alias 是另一套（chat/translate…）。不把这个 id 告诉
       * supervisor，客户端拿插件的 alias 去请求时会被 Strata 判为未知模型 400。
       * supervisor 会用 routerModel 那套改写机制自动换掉请求里的 model。
       */
      let modelId = ''
      try {
        const res = await fetch('http://127.0.0.1:' + r.port + '/v1/models', { signal: AbortSignal.timeout(5000) })
        if (res.ok) {
          const j = await res.json()
          modelId = String((j && Array.isArray(j.data) && j.data[0] && j.data[0].id) || '')
        }
      } catch (e) {
        log('Strata：读取 /v1/models 失败（请求里的 model 不会被改写）：' + ((e && e.message) || e))
      }
      if (isClosing()) {
        try { await strataStop(l, preset) } catch { /* ignore */ }
        return startCancelled()
      }
      live.set(preset, { port: r.port, preset, startedAt, profile: r.profile || '', modelId, child: null, mode: 'launch' })
      log('Strata：已就绪 ' + (slot.id || '') + ' → http://127.0.0.1:' + r.port + (r.reused ? '（复用已有服务）' : '') + (modelId ? '（模型 id ' + modelId + '）' : ''))
      return { ok: true, port: r.port, reason: '', modelId }
    }
  }

  /** 停止（幂等；没有记录时按 preset 名兜底） */
  function stop(slot) {
    const preset = presetOf(slot)
    return enqueue(preset, async () => {
      const l = launcher()
      /**
       * 1.9.80：前台托管的服务是**插件的子进程**，直接杀树即可（引擎是它的子进程，
       * serve 自己也有 winjob 兜底）。这条路径不看 launcher 是否还可解析 ——
       * 插件升级/路径改动时也要能把它停掉。
       */
      const rec = live.get(preset)
      if (rec && rec.child) {
        try {
          stopStrataServe(rec.child)
          live.delete(preset)
          log('Strata：已停止前台托管的 ' + preset)
          return { ok: true, reason: '' }
        } catch (e) {
          return { ok: false, reason: '停止 Strata 引擎失败：' + ((e && e.message) || e) }
        }
      }
      if (!l) return { ok: false, reason: '没有找到 Strata' }
      /**
       * 顺序要紧：**先停、成功后再删记录**。
       * 反过来的话，stop 失败（drain 超时、端口仍被占）时 live 里已经没有这条，
       * 面板显示「已停止」、cleanupOwned 也不会再管它 —— 正好是最糟的那种谎报。
       */
      const r = await strataStop(l, preset)
      if (r.ok) {
        live.delete(preset)
        log('Strata：已停止 ' + preset)
      } else log('Strata：停止失败 ' + preset + '：' + (r.reason || ''))
      return r
    })
  }

  /**
   * 只读健康：问 Strata 自己的 launch --status，看这个 preset 是否还在服务。
   * 面板/health 调用（频率低），不进 3 秒轮询。
   */
  async function alive(slot) {
    const preset = presetOf(slot)
    // 1.9.80：前台托管看子进程是否还活着（比问 Strata 的 launch --status 更直接）
    const rec = live.get(preset)
    if (rec && rec.child) return rec.child.exitCode == null && rec.child.signalCode == null
    const l = launcher()
    if (!l) return false
    try {
      const st = await strataRunning(l)
      return st.ok && st.running.some((x) => (x.name === preset || x.name === 'launch-' + preset) && x.state === 'ready')
    } catch { return false }
  }

  /** 探测（面板「框架」页用）：版本 + 安装路径 */
  async function inspect() {
    const c = cfgOf()
    const p = await probeStrata(c.strataExe || '', { dataRoot: c.dataRoot })
    return { ...p, running: live.size }
  }

  /** 校验模型是否被 Strata 引擎支持（添加槽位时用；只读） */
  async function checkModel(modelPath) {
    const l = launcher()
    if (!l) return { ok: false, reason: '没有找到 Strata' }
    return strataScanModel(l, modelPath)
  }

  /** 运行时记录（面板/日志用） */
  function snapshot() {
    // child 是 ChildProcess（带流、有循环引用），不能原样交给面板/日志
    return [...live.values()].map(({ child, ...rest }) => ({ ...rest, owned: !!child }))
  }

  /**
   * 清理「上一次插件被强杀」留下的、由本插件起的服务。
   *
   * 为什么需要：Strata 的服务是后台常驻的，不在 DSH 的 Job Object 里。
   * 插件正常退出会 stopAll「本次进程记录过的」，但崩溃/强杀时那份内存记录随进程消失，
   * 引擎会继续占着显存，下次启动还可能因为端口/preset 冲突起不来。
   *
   * 边界（很重要）：**只停 preset 以 dsh- 开头的**。用户自己用 strata launch 起的服务
   * 用的是别的 preset 名，必须原样留着——插件无权替他关掉。
   */
  async function cleanupOwned() {
    const l = launcher()
    if (!l) return { stopped: 0, checked: false }
    try {
      const st = await strataRunning(l)
      if (!st.ok) return { stopped: 0, checked: false }
      /**
       * 只清理「本插件起的、且**当前进程没在用它**的」服务。
       *
       * 为什么必须排除 live：cleanupOwned 在插件启动 5 秒后后台跑，
       * 而用户可能正好在这几秒里点了「启动推理」。若不过滤，清理会把自己
       * 刚拉起来的 dsh-* 服务停掉——表现为「启动成功后立刻变未运行」，极难排查。
       */
      const mine = st.running.filter((x) => {
        const name = String(x.name || '').replace(/^launch-/, '')
        return name.startsWith('dsh-') && !live.has(name) && !pending.has(name)
      })
      let stopped = 0
      for (const x of mine) {
        const name = String(x.name || '').replace(/^launch-/, '')
        // 跟着队列走，避免与「用户刚好点了启动」的 start 并发，并在队内二次检查
        const r = await enqueue(name, () => (live.has(name) || pending.has(name) ? { ok: false } : strataStop(l, name)))
        if (r && r.ok) stopped += 1
      }
      return { stopped, checked: true }
    } catch { return { stopped: 0, checked: false } }
  }

  /** 插件退出时兜底：把本插件起过的服务全停掉 */
  async function stopAll() {
    /**
     * 第七轮 R7-SVC-04：先关闭入口（新 start 立即取消），再杀已有 serve 子进程，
     * 然后等待所有 pending 启动队列收尾，并在每次收尾后重新扫描 live 杀刚生成的 child。
     * 旧实现只做一次快照：同 tick 尚未登记的 start 以及 pending 启动后生成的 serve 子进程
     * 都会漏杀，插件退出后留下孤儿。
     */
    closingCount += 1
    let stopped = 0
    const killServe = (preset) => {
      const rec = live.get(preset)
      if (!rec || !rec.child) return false
      try { stopStrataServe(rec.child); stopped += 1 } catch { /* 退出路径上不能再抛 */ }
      live.delete(preset)
      return true
    }
    try {
      for (const ch of [...inflightChildren]) {
        try { stopStrataServe(ch); stopped += 1 } catch { /* ignore */ }
        inflightChildren.delete(ch)
      }
      for (const preset of [...live.keys()]) killServe(preset)
      // start() 同步登记 pending；这里等待队列屏障，确保启动中的任务已收尾（或被取消）
      for (let guard = 0; guard < 1000; guard += 1) {
        const waiting = [...pending.keys()]
        if (!waiting.length) break
        for (const preset of waiting) {
          try { await enqueue(preset, async () => {}) } catch { /* ignore */ }
          killServe(preset)
        }
        // 兜底：若某条 pending 计数异常未清，避免无限循环
        if (waiting.every((p) => pending.has(p))) { for (const p of waiting) pending.delete(p); break }
      }
      // 启动刚好在 closing 前完成的 serve 记录
      for (const preset of [...live.keys()]) killServe(preset)
      const l = launcher()
      if (l) {
        for (const preset of [...live.keys()]) {
          try {
            /**
             * launch 模式没有 child 可杀：必须走队列，排在同一 preset 的 start 之后调用 CLI strataStop。
             */
            const r = await enqueue(preset, () => strataStop(l, preset))
            if (r && r.ok) stopped += 1
          } catch { /* 退出路径上不能再抛 */ }
          live.delete(preset)
          pending.delete(preset)
        }
      }
      return { stopped }
    } finally { closingCount = Math.max(0, closingCount - 1) }
  }

  return { handles, start, stop, alive, inspect, checkModel, snapshot, stopAll, cleanupOwned, presetOf, freePort, launcher }
}
