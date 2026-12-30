#!/usr/bin/env node
/**
 * Strata 参数自动寻优脚本（升级 Strata 引擎 / 更换模型后一键复测）。
 *
 * 用法：
 *   node scripts/auto-tune-strata.mjs              # 只测速出报告，不改配置
 *   node scripts/auto-tune-strata.mjs --apply      # 测速后备份并写入最优参数
 *   node scripts/auto-tune-strata.mjs --dry-run    # 只打印候选参数，不启进程
 *   node scripts/auto-tune-strata.mjs --slot chat-strata-cuda --margin-mb 1024
 *
 * 注意：不要在每次冷启动模型前自动跑本脚本（完整寻优约 2~4 分钟）；
 * 正确做法是在升级引擎、更换显卡或模型后跑一次 `--apply` 把最优解持久化到配置中。
 */
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { publicSlot } from '../lib/config.mjs'
import { strataSlotLaunchArgs, applyStrataServeOverrides, detectStrataFamily } from '../lib/strata-service.mjs'
import { strataPresetFor, strataServeConfigPath } from '../lib/strata.mjs'
import { strataCacheDir } from '../lib/paths.mjs'

const DEFAULT_NPU_CFG = path.join(os.homedir(), '.dsh', 'dsh-npu.json')
const DEFAULT_STRATA_CFG = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Strata', 'launch', 'dsh-chat-strata-cuda.json')

function parseArgs(argv) {
  const opts = {
    npuConfig: DEFAULT_NPU_CFG,
    strataConfig: DEFAULT_STRATA_CFG,
    strataConfigExplicit: false,
    slotId: 'chat-strata-cuda',
    profile: 'balanced',
    nativeTune: true,
    marginMB: 1024,
    marginExplicit: false,
    ctx: 0,
    includeSpec0: false,
    apply: false,
    dryRun: false,
    maxTokens: 256,
    prefillRepeats: 140,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--apply') opts.apply = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--no-native-tune') opts.nativeTune = false
    else if (a === '--include-spec0') opts.includeSpec0 = true
    else if (a === '--profile' && argv[i + 1]) {
      const p = String(argv[++i] || '').trim().toLowerCase()
      if (['speed', 'balanced', 'quality', 'longctx', 'custom'].includes(p)) opts.profile = p
    }
    else if (a === '--ctx' && argv[i + 1]) opts.ctx = Math.max(512, Number(argv[++i]) || 0)
    else if (a === '--config' && argv[i + 1]) opts.npuConfig = argv[++i]
    else if (a === '--strata-config' && argv[i + 1]) { opts.strataConfig = argv[++i]; opts.strataConfigExplicit = true }
    else if (a === '--slot' && argv[i + 1]) opts.slotId = argv[++i]
    else if (a === '--margin-mb' && argv[i + 1]) { opts.marginMB = Math.max(256, Number(argv[++i]) || 1024); opts.marginExplicit = true }
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(64, Number(argv[++i]) || 256)
  }
  return opts
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function removeFlag(args, flag) {
  const out = []
  const arr = Array.isArray(args) ? args : []
  for (let i = 0; i < arr.length; i += 1) {
    if (arr[i] === flag) { i += 1; continue }
    out.push(arr[i])
  }
  return out
}

function replaceFlag(args, flag, value) {
  const out = Array.isArray(args) ? args.slice() : []
  const i = out.indexOf(flag)
  if (i >= 0 && i + 1 < out.length) out[i + 1] = String(value)
  else out.push(flag, String(value))
  return out
}

function replaceContextFlag(args, ctxVal, cfg) {
  const arr = Array.isArray(args) ? args.slice() : []
  if (!ctxVal) return arr
  const isLing = /ling/i.test(String((cfg && (cfg.arch || cfg.exe || cfg.model_name)) || ''))
  if (isLing) return replaceFlag(arr, '--ctx', ctxVal)
  return replaceFlag(removeFlag(removeFlag(arr, '--ctx'), '--max-ctx'), '--max-context', ctxVal)
}

function queryGpu() {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'], {
      encoding: 'utf8', windowsHide: true, timeout: 5000,
    }).trim()
    const line = out.split(/\r?\n/)[0] || ''
    const [total, used, free] = line.split(',').map((x) => Number(x.trim()))
    return Number.isFinite(total) ? { total, used, free } : null
  } catch { return null }
}

function resolveControl(dataRoot) {
  const ctrlRoot = path.join(dataRoot, 'runtimes', 'Strata', 'components', 'control')
  let best = ''
  try {
    const dirs = fs.readdirSync(ctrlRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+(\.\d+)+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    best = dirs[0] ? path.join(ctrlRoot, dirs[0]) : ''
  } catch { /* ignore */ }
  const py = best ? path.join(best, 'python', 'python.exe') : ''
  return { cwd: best, python: py }
}

async function waitReady(port, proc, timeoutMs = 150000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`serve.server exited code=${proc.exitCode}`)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return Date.now() - t0
    } catch { /* waiting */ }
    await sleep(500)
  }
  throw new Error('timeout waiting for Strata server')
}

async function chatStream(port, body) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true }),
    signal: AbortSignal.timeout(180000),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`)
  const reader = r.body.getReader()
  while (!(await reader.read()).done) { /* drain */ }
}

function parseEngineStats(logPath) {
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/)
    const stats = []
    let expertHit = null
    let vramFreeLog = null
    for (const l of lines) {
      let m
      if ((m = /(\d+) MiB of VRAM free with everything loaded/.exec(l))) vramFreeLog = Number(m[1])
      if ((m = /prompt (\d+) tokens = \d+ reused \+ (\d+) read in (\d+) ms \(([\d.]+) tok\/s\), (\d+) generated in (\d+) ms \(([\d.]+) tok\/s\), drafts accepted (\d+) of (\d+)/.exec(l))) {
        stats.push({ promptN: Number(m[1]), readN: Number(m[2]), prefillTps: Number(m[4]), genN: Number(m[5]), decodeTps: Number(m[7]), acc: Number(m[8]), draft: Number(m[9]) })
      }
      if ((m = /decode expert cache hit rate: ([\d.]+)%/.exec(l))) expertHit = Number(m[1])
    }
    return { vramFreeLog, expertHit, stats }
  } catch { return { vramFreeLog: null, expertHit: null, stats: [] } }
}

function mapBackendToken(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s || s === 'auto') return ''
  if (s === 'cuda' || s === 'strata-cuda' || s === 'llamacpp-cuda') return 'cuda'
  if (s === 'hip' || s === 'rocm' || s === 'strata-hip' || s === 'llamacpp-rocm') return 'hip'
  if (s === 'sycl' || s === 'strata-sycl') return 'sycl'
  return ''
}

function resolveEngineBackend(npu, slot, base, slotId) {
  const fromSlot = mapBackendToken(slot && slot.backend)
  if (fromSlot) return fromSlot
  const fromBase = mapBackendToken(base && base.backend)
  if (fromBase) return fromBase
  const fromPref = mapBackendToken(npu && npu.backendPref)
  if (fromPref) return fromPref
  const sid = String(slotId || '').toLowerCase()
  if (sid.includes('hip') || sid.includes('rocm')) return 'hip'
  if (sid.includes('sycl')) return 'sycl'
  if (sid.includes('cuda')) return 'cuda'
  return ''
}

function resolveGpuIndex(npu, slot, base, engineBackend) {
  const parseIdx = (v) => {
    const s = String(v ?? '').trim()
    if (!s || /^auto$/i.test(s)) return ''
    const m = /^(?:cuda|hip|rocm|vulkan)?(\d{1,4})$/i.exec(s)
    return m ? m[1] : ''
  }
  const db = (npu && npu.deviceBinding && typeof npu.deviceBinding === 'object') ? npu.deviceBinding : {}
  const fromSlot = parseIdx(slot && slot.gpu)
  if (fromSlot !== '') return fromSlot
  const fromBase = parseIdx(base && base.gpu)
  if (fromBase !== '') return fromBase
  if (engineBackend === 'cuda') {
    const cIdx = parseIdx(db['llamacpp-cuda'])
    if (cIdx !== '') return cIdx
  } else if (engineBackend === 'hip') {
    const hIdx = parseIdx(db['llamacpp-rocm'])
    if (hIdx !== '') return hIdx
  }
  const sIdx = parseIdx(db.strata)
  if (sIdx !== '') {
    // 物理卡序号在多厂商环境下优先按同厂商局部序号映射（与 strata-service.mjs 一致）
    const wantVendor = engineBackend === 'cuda' ? 'nvidia' : (engineBackend === 'hip' ? 'amd' : (engineBackend === 'sycl' ? 'intel' : ''))
    const cached = Array.isArray(npu && npu.detectedGpus) ? npu.detectedGpus : []
    if (wantVendor && cached.length) {
      const idx = Number(sIdx)
      const vOf = (g) => String((g && g.vendor) || '').trim().toLowerCase()
      const valid = (g) => !!g && g.virtual !== true && !!vOf(g)
      const target = cached[idx]
      if (valid(target) && vOf(target) === wantVendor) {
        let local = 0
        for (let i = 0; i < idx; i += 1) if (valid(cached[i]) && vOf(cached[i]) === wantVendor) local += 1
        return String(local)
      }
      if (cached.filter((g) => valid(g) && vOf(g) === wantVendor).length === 1) return '0'
    }
    return sIdx
  }
  return ''
}

// Strata 的专家缓存会主动吃满显存直至 --vram-reserve-mib（默认 700 MiB），
// 因此运行中 vramFreeLog 通常稳定在 650~850 MiB，不能按 llama.cpp 的 1024~1536 MiB 门槛误杀。
const PROFILE_META = Object.freeze({
  speed: { label: '速度最快', nativeTune: 'quick', allowSmall: true, decodeW: 0.80, prefillW: 0.20, defaultMarginMB: 512 },
  balanced: { label: '能力均衡', nativeTune: 'quick', allowSmall: false, decodeW: 0.70, prefillW: 0.30, defaultMarginMB: 600 },
  quality: { label: '质量最优', nativeTune: 'thorough', allowSmall: false, decodeW: 0.65, prefillW: 0.35, defaultMarginMB: 600 },
  longctx: { label: '长上下文', nativeTune: 'quick', allowSmall: false, decodeW: 0.45, prefillW: 0.55, defaultMarginMB: 640 },
  custom: { label: '当前配置', nativeTune: 'quick', allowSmall: false, decodeW: 0.60, prefillW: 0.40, defaultMarginMB: 512 },
})

function setBoolFlag(args, flag, enabled) {
  const out = (Array.isArray(args) ? args : []).filter((x) => x !== flag)
  if (enabled) out.push(flag)
  return out
}

/** 通用显存→专家缓存优化参数写入（--kv-resident 与 --kv-grow 互斥；--vram-reserve-mib 释放冗余预留给专家） */
function applyExpertVramFlags(args, c) {
  let out = Array.isArray(args) ? args.slice() : []
  if (c && Number(c.kvResident) >= 20480) {
    out = setBoolFlag(out, '--kv-grow', false)
    out = replaceFlag(out, '--kv-resident', Math.floor(Number(c.kvResident)))
  } else {
    out = removeFlag(out, '--kv-resident')
    out = setBoolFlag(out, '--kv-grow', Boolean(c && c.kvGrow))
  }
  if (c && Number(c.vramReserve) >= 128) {
    out = replaceFlag(out, '--vram-reserve-mib', Math.floor(Number(c.vramReserve)))
  } else {
    out = removeFlag(out, '--vram-reserve-mib')
  }
  return out
}

function buildStrataCandidates(profile, hasMtp, includeSpec0, slot, hwOpts = {}) {
  const baseCtx = Number(hwOpts.baseCtx) || 0
  const totalRamGib = Number(hwOpts.totalRamGib) || (os.totalmem() / (1024 ** 3))
  const gpu = hwOpts.gpu || null
  const isLargeCtx = baseCtx >= 65536
  const spAll = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const userRamKeep = Number(spAll['ram-keep-gib']) > 0 ? Number(spAll['ram-keep-gib']) : 0
  const userRamBudget = Number(spAll['ram-budget-gib']) > 0 ? Number(spAll['ram-budget-gib']) : 0
  const effectiveRamLimitGib = userRamKeep > 0
    ? Math.max(8, totalRamGib - userRamKeep)
    : (userRamBudget > 0 ? userRamBudget : totalRamGib)
  // 仅当有效可用内存预算 >= 48 GiB 且上下文 >= 64K 时才自动探测 --kv-resident 20480（避免撑爆用户的内存限制）
  const canKvResident = isLargeCtx && effectiveRamLimitGib >= 48
  // 中小显存卡（<= 20 GiB）：无显示副卡（空闲占用 < 512 MiB）可把显存预留从默认 700 压到 320 MiB；有桌面占用压到 512 MiB
  const optReserve = (gpu && gpu.total <= 20480) ? (gpu.used < 512 ? 320 : 512) : 0

  if (profile === 'custom') {
    const sp = spAll
    const userPar = Number.isInteger(Number(sp.parallel)) && Number(sp.parallel) >= 1 ? Number(sp.parallel) : 1
    const userKv = String(sp['kv-quant'] || '').trim().toLowerCase()
    const kv = userKv || 'k8v4'
    const userSpecRaw = sp['draft-tokens']
    const userSpec = userSpecRaw != null && userSpecRaw !== '' && Number.isInteger(Number(userSpecRaw)) ? Number(userSpecRaw) : null
    const spec = !hasMtp ? 0 : (userSpec !== null ? userSpec : 2)
    const userOv = sp['adapt-overlap'] === '0' || sp['adapt-overlap'] === '1' ? String(sp['adapt-overlap']) : ''
    const primaryOv = userOv || '1'
    const userKvMode = String(sp['kv-mode'] || '').trim().toLowerCase()
    const userResRaw = sp['vram-reserve-mib']
    const userRes = userResRaw != null && userResRaw !== '' && Number.isInteger(Number(userResRaw)) && Number(userResRaw) >= 128
      ? Math.floor(Number(userResRaw))
      : 0
    // 若用户已显式指定 vram-reserve-mib，则在 custom 档位锁定它，不再压低到 320 MiB
    const exploreReserve = userRes > 0 ? userRes : optReserve
    const baseKvGrow = userKvMode === 'resident' ? false : true
    const baseKvResident = userKvMode === 'resident' ? 20480 : 0
    const baseTag = (baseKvResident ? 'res20k' : 'grow') + (userRes ? '_r' + userRes : '')
    // 在严格锁定用户已设上下文/KV/MTP/并行度/显存预留/内存限制的前提下对比调优项
    const seen = new Set()
    const out = []
    const pushCand = (cand) => {
      const k = `${cand.parallel}|${cand.kv}|${cand.spec}|${cand.overlap}|${cand.kvGrow ? 1 : 0}|${cand.kvResident}|${cand.vramReserve}`
      if (seen.has(k)) return
      seen.add(k)
      out.push(cand)
    }
    pushCand({ label: `cur_p${userPar}_${kv}_${baseTag}_spec${spec}_ov${primaryOv}`, parallel: userPar, kv, spec, overlap: primaryOv, kvGrow: baseKvGrow, kvResident: baseKvResident, vramReserve: userRes })
    if (!userRes) {
      pushCand({ label: `cur_p${userPar}_${kv}_grow_spec${spec}_ov${primaryOv}`, parallel: userPar, kv, spec, overlap: primaryOv, kvGrow: true, kvResident: 0, vramReserve: 0 })
      if (optReserve) {
        pushCand({ label: `cur_p${userPar}_${kv}_grow_r${optReserve}_spec${spec}_ov${primaryOv}`, parallel: userPar, kv, spec, overlap: primaryOv, kvGrow: true, kvResident: 0, vramReserve: optReserve })
      }
    }
    if (canKvResident) {
      pushCand({ label: `cur_p${userPar}_${kv}_res20k${exploreReserve ? '_r' + exploreReserve : ''}_spec${spec}_ov${primaryOv}`, parallel: userPar, kv, spec, overlap: primaryOv, kvGrow: false, kvResident: 20480, vramReserve: exploreReserve })
    }
    if (!userOv) {
      pushCand({ label: `cur_p${userPar}_${kv}_grow_spec${spec}_ov0`, parallel: userPar, kv, spec, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: exploreReserve })
    }
    if (hasMtp && userSpec === null) {
      pushCand({ label: `cur_p${userPar}_${kv}_grow_spec3_ov${primaryOv}`, parallel: userPar, kv, spec: 3, overlap: primaryOv, kvGrow: true, kvResident: 0, vramReserve: exploreReserve })
    }
    return out.slice(0, 5)
  }
  if (profile === 'speed') {
    return hasMtp
      ? [
        { label: `spd_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec3_ov1`, parallel: 1, kv: 'k8v4', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        { label: `spd_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec4_ov1`, parallel: 1, kv: 'k8v4', spec: 4, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        ...(canKvResident ? [{ label: `spd_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec3_ov1`, parallel: 1, kv: 'k8v4', spec: 3, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve }] : []),
        { label: `spd_q4_grow${optReserve ? '_r' + optReserve : ''}_spec3_ov1`, parallel: 1, kv: 'q4_0', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        { label: `spd_int8_grow${optReserve ? '_r' + optReserve : ''}_spec3_ov1`, parallel: 1, kv: 'int8', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ]
      : [
        { label: `spd_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec0_ov1`, parallel: 1, kv: 'k8v4', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        ...(canKvResident ? [{ label: `spd_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec0_ov1`, parallel: 1, kv: 'k8v4', spec: 0, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve }] : []),
        { label: `spd_q4_grow${optReserve ? '_r' + optReserve : ''}_spec0_ov1`, parallel: 1, kv: 'q4_0', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ]
  }
  if (profile === 'quality') {
    return hasMtp
      ? [
        { label: 'qual_fp16_grow_spec2_ov0', parallel: 1, kv: 'fp16', spec: 2, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: 0 },
        { label: 'qual_fp16_grow_spec2_ov1', parallel: 1, kv: 'fp16', spec: 2, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: 0 },
        { label: 'qual_int8_grow_spec2_ov0', parallel: 1, kv: 'int8', spec: 2, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        { label: 'qual_int8_grow_spec2_ov1', parallel: 1, kv: 'int8', spec: 2, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ]
      : [
        { label: 'qual_fp16_grow_spec0_ov0', parallel: 1, kv: 'fp16', spec: 0, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: 0 },
        { label: 'qual_int8_grow_spec0_ov0', parallel: 1, kv: 'int8', spec: 0, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        { label: 'qual_int8_grow_spec0_ov1', parallel: 1, kv: 'int8', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ]
  }
  if (profile === 'longctx') {
    return hasMtp
      ? [
        { label: `lctx_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec2`, parallel: 1, kv: 'k8v4', spec: 2, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        ...(canKvResident ? [
          { label: `lctx_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec2`, parallel: 1, kv: 'k8v4', spec: 2, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve },
          { label: `lctx_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec3`, parallel: 1, kv: 'k8v4', spec: 3, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve },
        ] : [
          { label: `lctx_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec3`, parallel: 1, kv: 'k8v4', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        ]),
        { label: `lctx_q4_grow${optReserve ? '_r' + optReserve : ''}_spec2`, parallel: 1, kv: 'q4_0', spec: 2, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        { label: `lctx_int8_${canKvResident ? 'res20k' : 'grow'}${optReserve ? '_r' + optReserve : ''}_spec2`, parallel: 1, kv: 'int8', spec: 2, overlap: '1', kvGrow: !canKvResident, kvResident: canKvResident ? 20480 : 0, vramReserve: optReserve },
      ]
      : [
        { label: `lctx_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec0`, parallel: 1, kv: 'k8v4', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
        ...(canKvResident ? [{ label: `lctx_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec0`, parallel: 1, kv: 'k8v4', spec: 0, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve }] : []),
        { label: `lctx_q4_grow${optReserve ? '_r' + optReserve : ''}_spec0`, parallel: 1, kv: 'q4_0', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ]
  }
  // balanced（默认）
  return hasMtp
    ? [
      ...(includeSpec0 ? [{ label: 'p1_int8_grow_spec0_ov1', parallel: 1, kv: 'int8', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve }] : []),
      { label: 'p1_int8_grow_spec2_ov1', parallel: 1, kv: 'int8', spec: 2, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      { label: 'p1_int8_grow_spec3_ov1', parallel: 1, kv: 'int8', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      { label: `p1_k8v4_grow${optReserve ? '_r' + optReserve : ''}_spec3_ov1`, parallel: 1, kv: 'k8v4', spec: 3, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      ...(canKvResident ? [{ label: `p1_k8v4_res20k${optReserve ? '_r' + optReserve : ''}_spec2_ov1`, parallel: 1, kv: 'k8v4', spec: 2, overlap: '1', kvGrow: false, kvResident: 20480, vramReserve: optReserve }] : [{ label: 'p1_int8_grow_spec2_ov0', parallel: 1, kv: 'int8', spec: 2, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: optReserve }]),
    ]
    : [
      { label: 'p1_int8_grow_spec0_ov0', parallel: 1, kv: 'int8', spec: 0, overlap: '0', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      { label: 'p1_int8_grow_spec0_ov1', parallel: 1, kv: 'int8', spec: 0, overlap: '1', kvGrow: true, kvResident: 0, vramReserve: optReserve },
      { label: `p1_k8v4_${canKvResident ? 'res20k' : 'grow'}${optReserve ? '_r' + optReserve : ''}_spec0_ov1`, parallel: 1, kv: 'k8v4', spec: 0, overlap: '1', kvGrow: !canKvResident, kvResident: canKvResident ? 20480 : 0, vramReserve: optReserve },
    ]
}

function scoreStrataResult(profile, avgDecode, prefillTps, params, expertHit) {
  const meta = PROFILE_META[profile] || PROFILE_META.balanced
  let s = (avgDecode / 120) * meta.decodeW + ((prefillTps || 0) / 900) * meta.prefillW
  if (Number.isFinite(expertHit) && expertHit > 0) {
    // 专家显存命中率越高，长对话越稳，给予轻微加权（最多 +0.05）
    s += (Math.min(100, expertHit) / 100) * 0.05
  }
  if (profile === 'quality') {
    if (params.kv === 'fp16') s += 0.35
    else if (params.kv === 'int8') s += 0.12
    if (params.overlap === '0') s += 0.03
  } else if (profile === 'longctx' && (params.kvGrow || params.kvResident)) {
    s += 0.08
  }
  return Math.round(s * 1000) / 1000
}

function pushFlagIfAbsent(arr, flag, value) {
  if (arr.includes(flag)) return
  arr.push(flag, String(value))
}

function appendSlotFlags(cliArgs, slot, profile) {
  const sp = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  if (profile === 'custom') {
    const tokens = strataSlotLaunchArgs(slot)
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = String(tokens[i])
      if (tok.startsWith('--') && i + 1 < tokens.length && !String(tokens[i + 1]).startsWith('--')) {
        pushFlagIfAbsent(cliArgs, tok, tokens[i + 1])
        i += 1
      } else if (!cliArgs.includes(tok)) {
        cliArgs.push(tok)
      }
    }
    return
  }
  // 非 custom 档位也保留用户的硬性资源预算与 PLE/MTP 禁用约束
  for (const key of ['ram-budget-gib', 'vram-budget-gib', 'expert-vram', 'cpu-coexec', 'ple']) {
    const v = sp[key]
    if (v != null && String(v).trim() !== '') pushFlagIfAbsent(cliArgs, '--' + key, String(v).trim())
  }
  if (slot && slot.disableMtp === true) pushFlagIfAbsent(cliArgs, '--draft-tokens', '0')
}

async function runNativeStrataTune(ctrl, npu, slot, opts, dataRoot, pub) {
  if (!opts.nativeTune || !slot || !slot.model) return { ran: false, ok: false, reason: 'skip' }
  const meta = PROFILE_META[opts.profile] || PROFILE_META.balanced
  const launchBackend = opts.engineBackend === 'cuda' ? 'nvidia' : (opts.engineBackend === 'hip' ? 'amd' : (opts.engineBackend === 'sycl' ? 'intel' : ''))
  const cliArgs = [
    '-m', 'strata', 'launch',
    '--no-start', '--yes', '--no-tui', '--output', 'json',
    '--preset', strataPresetFor(opts.slotId),
    '--model-path', String(slot.serveModel || slot.model),
    '--tune', meta.nativeTune,
    '--retune',
  ]
  if (meta.allowSmall) cliArgs.push('--tune-allow-small')
  if (launchBackend) cliArgs.push('--backend', launchBackend)
  if (opts.gpuIndex !== undefined && opts.gpuIndex !== '') cliArgs.push('--gpu', String(opts.gpuIndex))
  if (opts.effectiveCtx) cliArgs.push('--context', String(opts.effectiveCtx))
  const visionOn = !(slot && slot.disableMmproj === true) && Boolean(pub && pub.availableMmproj)
  cliArgs.push('--vision', visionOn ? 'on' : 'off')
  appendSlotFlags(cliArgs, slot, opts.profile)
  const dataDir = String((npu && npu.strataDataDir) || '').trim() || path.join(dataRoot, 'runtimes', 'Strata')
  if (dataDir) cliArgs.push('--data-dir', dataDir)
  const childEnv = {
    ...process.env,
    STRATA_DATA_DIR: dataDir,
    STRATA_COMPONENTS_DIR: path.join(dataRoot, 'runtimes', 'Strata', 'components'),
  }
  if (opts.engineBackend) childEnv.STRATA_ENGINE_BACKEND = opts.engineBackend
  if (opts.gpuIndex !== undefined && opts.gpuIndex !== '') {
    if (opts.engineBackend === 'cuda') childEnv.CUDA_VISIBLE_DEVICES = String(opts.gpuIndex)
    else if (opts.engineBackend === 'hip') {
      childEnv.HIP_VISIBLE_DEVICES = String(opts.gpuIndex)
      childEnv.ROCR_VISIBLE_DEVICES = String(opts.gpuIndex)
    }
  }
  console.log(`[原生自举荐] 执行 Strata 原生校准：strata launch --no-start --tune ${meta.nativeTune}${meta.allowSmall ? ' --tune-allow-small' : ''} --retune ...`)
  return new Promise((resolve) => {
    const p = spawn(ctrl.python, cliArgs, { cwd: ctrl.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { p.kill() } catch { /* ignore */ } }, 180000)
    if (p.stdout) p.stdout.on('data', (d) => { out = (out + d.toString('utf8')).slice(-2000) })
    if (p.stderr) p.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-1000) })
    p.on('error', (e) => { clearTimeout(timer); resolve({ ran: true, ok: false, reason: String((e && e.message) || e) }) })
    p.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ran: true, ok: code === 0, code, reason: code === 0 ? 'ok' : (err || out || `exit=${code}`).trim().slice(-240) })
    })
  })
}

function applyUserFixedServeArgs(cfg, slot) {
  const sp = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const fam = detectStrataFamily(slot)
  const totalRamGib = os.totalmem() / (1024 ** 3)
  const prefillRaw = sp['prefill-batch']
  if (prefillRaw != null && prefillRaw !== '' && Number.isInteger(Number(prefillRaw))) {
    const n = Number(prefillRaw)
    if (n >= 256 && n <= 16384 && Array.isArray(cfg.args)) cfg.args = replaceFlag(cfg.args, '--prefill', n)
  }
  const pleIo = String(sp['ple-io'] || '').trim().toLowerCase()
  if (['direct', 'mmap', 'ram', 'anon'].includes(pleIo) && Array.isArray(cfg.args)) {
    cfg.args = replaceFlag(cfg.args, '--ple-io', pleIo)
  }
  const pcs = String(sp['prefill-cpu-share'] || '').trim().toLowerCase()
  if (['auto', '0', '0.25', '0.5'].includes(pcs)) {
    cfg.env = { ...(cfg.env || {}), STRATA_PREFILL_CPU_SHARE: pcs }
  }
  const convRaw = sp['conversation-cache-mib']
  if (convRaw != null && convRaw !== '' && Number.isInteger(Number(convRaw))) {
    const n = Number(convRaw)
    if (n >= 0 && n <= 32768 && Array.isArray(cfg.args)) cfg.args = replaceFlag(cfg.args, '--conversation-cache-mib', n)
  }
  const ramKeepRaw = sp['ram-keep-gib']
  const explicitRamKeep = ramKeepRaw != null && ramKeepRaw !== '' && Number.isFinite(Number(ramKeepRaw)) && Number(ramKeepRaw) > 0
    ? Number(ramKeepRaw)
    : null
  const ramBudRaw = sp['ram-budget-gib']
  const ramBudgetGib = ramBudRaw != null && ramBudRaw !== '' && Number.isFinite(Number(ramBudRaw)) && Number(ramBudRaw) > 0
    ? Number(ramBudRaw)
    : null
  if (explicitRamKeep !== null) {
    if (Array.isArray(cfg.args)) cfg.args = replaceFlag(cfg.args, '--ram-keep-gib', explicitRamKeep)
    cfg.env = { ...(cfg.env || {}), STRATA_RAM_KEEP_GIB: String(explicitRamKeep) }
  } else if (fam === 'qwen4' && ramBudgetGib !== null && totalRamGib > ramBudgetGib) {
    const derivedKeep = Math.max(8, Math.round(totalRamGib - ramBudgetGib))
    const memLimitMib = Math.round(ramBudgetGib * 1024)
    if (Array.isArray(cfg.args)) {
      cfg.args = replaceFlag(cfg.args, '--ram-keep-gib', derivedKeep)
      cfg.args = replaceFlag(cfg.args, '--memory-limit-mib', memLimitMib)
    }
    cfg.env = { ...(cfg.env || {}), STRATA_RAM_KEEP_GIB: String(derivedKeep), STRATA_MEMORY_LIMIT_MIB: String(memLimitMib) }
  }
}

async function benchCase(ctrl, base, dataRoot, c, opts, prefillText, tmpDir, slot) {
  const port = await freePort()
  const cfgPath = path.join(tmpDir, `strata-${c.label}.json`)
  const logPath = path.join(tmpDir, `strata-${c.label}.engine.log`)
  try { fs.rmSync(logPath, { force: true }) } catch { /* ignore */ }
  const cfg = structuredClone(base)
  cfg.port = port
  cfg.log = logPath
  cfg.qwen4_mtp_spec = c.spec
  cfg.args = replaceFlag(replaceFlag(cfg.args, '--kv', c.kv), '--spec', c.spec)
  if (opts.effectiveCtx) cfg.args = replaceContextFlag(cfg.args, opts.effectiveCtx, cfg)
  cfg.args = applyExpertVramFlags(cfg.args, c)
  applyUserFixedServeArgs(cfg, slot)
  const engineBackend = opts.engineBackend || ''
  if (engineBackend) cfg.backend = engineBackend
  const gpuIdx = opts.gpuIndex !== undefined && opts.gpuIndex !== '' ? String(opts.gpuIndex) : ''
  if (gpuIdx !== '') cfg.gpu = Number(gpuIdx)
  if (cfg.args_written) cfg.args_written = cfg.args.slice()
  if (cfg.args_derived) cfg.args_derived = cfg.args.slice()
  cfg.env = { ...(cfg.env || {}), STRATA_ADAPT_OVERLAP: c.overlap }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')

  const childEnv = {
    ...process.env,
    STRATA_DATA_DIR: path.join(dataRoot, 'runtimes', 'Strata'),
    STRATA_COMPONENTS_DIR: path.join(dataRoot, 'runtimes', 'Strata', 'components'),
  }
  if (engineBackend) childEnv.STRATA_ENGINE_BACKEND = engineBackend
  if (gpuIdx !== '') {
    if (engineBackend === 'cuda') childEnv.CUDA_VISIBLE_DEVICES = gpuIdx
    else if (engineBackend === 'hip') {
      childEnv.HIP_VISIBLE_DEVICES = gpuIdx
      childEnv.ROCR_VISIBLE_DEVICES = gpuIdx
    }
  }

  const proc = spawn(ctrl.python, [
    '-m', 'serve.server', '--engine', 'strata',
    '--config', cfgPath, '--host', '127.0.0.1', '--port', String(port),
    '--parallel', String(c.parallel), '--shutdown-timeout', '10.0',
  ], {
    cwd: ctrl.cwd,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: childEnv,
  })
  let errHead = ''
  let errTail = ''
  proc.stderr.on('data', (d) => {
    const s = d.toString('utf8')
    if (errHead.length < 800) errHead = (errHead + s).slice(0, 800)
    errTail = (errTail + s).slice(-800)
  })

  try {
    const loadMs = await waitReady(port, proc, 150000)
    await chatStream(port, { model: cfg.model_name, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 16, temperature: 0, seed: 42, chat_template_kwargs: { enable_thinking: false } })
    await chatStream(port, { model: cfg.model_name, messages: [{ role: 'user', content: '9.11和9.9哪个大？逐步推导后回答。' }], max_tokens: opts.maxTokens, temperature: 0, seed: 42, chat_template_kwargs: { enable_thinking: true } })
    await chatStream(port, { model: cfg.model_name, messages: [{ role: 'user', content: '用简洁中文说明快速排序与归并排序的区别、时间复杂度、空间复杂度与适用场景。' }], max_tokens: opts.maxTokens, temperature: 0, seed: 42, chat_template_kwargs: { enable_thinking: false } })
    await chatStream(port, { model: cfg.model_name, messages: [{ role: 'user', content: prefillText }], max_tokens: 128, temperature: 0, seed: 42, chat_template_kwargs: { enable_thinking: false } })
    await sleep(300)
    const eng = parseEngineStats(logPath)
    const sThink = eng.stats.at(-3) || {}
    const sDirect = eng.stats.at(-2) || {}
    const sPrefill = eng.stats.at(-1) || {}
    const avgDecode = Math.round((((sThink.decodeTps || 0) + (sDirect.decodeTps || 0)) / 2) * 100) / 100
    const score = scoreStrataResult(opts.profile, avgDecode, sPrefill.prefillTps || 0, c, eng.expertHit)
    if (!Array.isArray(eng.stats) || eng.stats.length < 3 || !(score > 0)) {
      return { ok: false, label: c.label, params: c, error: '未采集到有效推理速度统计（stats=' + (eng.stats ? eng.stats.length : 0) + '）', errTail: errTail.slice(-300) }
    }
    return {
      ok: true,
      label: c.label,
      params: c,
      loadMs,
      vramFreeLog: eng.vramFreeLog,
      thinkDecode: sThink.decodeTps,
      directDecode: sDirect.decodeTps,
      avgDecode,
      prefillTps: sPrefill.prefillTps,
      expertHit: eng.expertHit,
      score,
    }
  } catch (e) {
    const headFirst = errHead.trim()
    const summaryErr = /strata generate --pack|--adapt-async/i.test(errTail) && headFirst
      ? headFirst.slice(0, 300)
      : errTail.slice(-300)
    return { ok: false, label: c.label, params: c, error: String((e && e.message) || e), errTail: summaryErr }
  } finally {
    if (process.platform === 'win32' && proc.pid) {
      try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
    }
    try { proc.kill() } catch { /* ignore */ }
    await sleep(800)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const npu = JSON.parse(fs.readFileSync(opts.npuConfig, 'utf8'))
  const dataRoot = npu.dataRoot || path.join(os.homedir(), '.dsh', 'dsh-npu-data')
  const ctrl = resolveControl(dataRoot)
  if (!ctrl.python || !fs.existsSync(ctrl.python)) throw new Error(`找不到 Strata control python: ${ctrl.python}`)
  if (!opts.strataConfigExplicit) {
    const presetName = strataPresetFor(opts.slotId)
    const fallbackPreset = strataPresetFor('chat-strata')
    const dataDir = String(npu.strataDataDir || '').trim() || path.join(dataRoot, 'runtimes', 'Strata')
    const resolved = strataServeConfigPath({ root: path.join(dataRoot, 'runtimes', 'Strata', 'terminal', 'current') }, presetName, { dataDir })
    const localBase = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const cands = [
      resolved,
      path.join(localBase, 'Strata', 'launch', `${presetName}.json`),
      npu.strataDataDir ? path.join(npu.strataDataDir, 'launch', `${presetName}.json`) : '',
      path.join(dataRoot, 'runtimes', 'Strata', 'launch', `${presetName}.json`),
      path.join(localBase, 'Strata', 'launch', `${fallbackPreset}.json`),
      npu.strataDataDir ? path.join(npu.strataDataDir, 'launch', `${fallbackPreset}.json`) : '',
      path.join(dataRoot, 'runtimes', 'Strata', 'launch', `${fallbackPreset}.json`),
    ].filter(Boolean)
    const found = cands.find((p) => { try { return fs.existsSync(p) } catch { return false } })
    opts.strataConfig = found || cands[0] || DEFAULT_STRATA_CFG
  }
  if (!fs.existsSync(opts.strataConfig)) throw new Error(`找不到 Strata run config: ${opts.strataConfig}（请先在工作台启动加载一次该模型以生成运行配置）`)
  const base = JSON.parse(fs.readFileSync(opts.strataConfig, 'utf8'))
  const slot = (npu.slots || []).find((s) => s && s.id === opts.slotId) || null
  opts.engineBackend = resolveEngineBackend(npu, slot, base, opts.slotId)
  opts.gpuIndex = resolveGpuIndex(npu, slot, base, opts.engineBackend)
  // 启动压测前先校验 run config 引用的本地模型/pack 分词器是否依然存在，避免旧配置（如更换模型前的旧 pack）导致误报
  const argVal = (args, flag) => {
    const arr = Array.isArray(args) ? args.map(String) : []
    const idx = arr.indexOf(flag)
    return idx >= 0 && idx + 1 < arr.length ? arr[idx + 1] : ''
  }
  const cfgModelPath = argVal(base.args, '--model') || String(base.model_path || '')
  if (cfgModelPath && !fs.existsSync(cfgModelPath)) {
    throw new Error(`Strata 运行配置（${path.basename(opts.strataConfig)}）指向的模型文件已不存在：${cfgModelPath}。请先在工作台启动加载一次当前模型以重建运行配置，再执行自动最优。`)
  }
  const packTokDir = cfgModelPath && /[\\/]pack[\\/]/i.test(cfgModelPath)
    ? path.join(cfgModelPath.replace(/[\\/]pack[\\/].*$/i, ''), 'pack', 'tokenizer')
    : ''
  if (packTokDir && !fs.existsSync(path.join(packTokDir, 'vocab.json')) && !fs.existsSync(path.join(packTokDir, 'tokenizer.json'))) {
    throw new Error(`Strata 运行配置（${path.basename(opts.strataConfig)}）仍指向缺少分词器的旧 pack（${packTokDir}）。请先在工作台重新加载一次当前模型以重建 pack 与运行配置，再执行自动最优。`)
  }
  const profileMeta = PROFILE_META[opts.profile] || PROFILE_META.balanced
  if (!opts.marginExplicit) opts.marginMB = profileMeta.defaultMarginMB
  const pub = slot ? publicSlot(slot) : null
  const modelCtxMax = (pub && pub.modelLimits && pub.modelLimits.contextLength) || null
  const hasMtp = slot ? (!slot.disableMtp && Boolean(pub && pub.availableMtp)) : true
  let baseCtx = opts.ctx || Number((slot && slot.preset && slot.preset['ctx-size']) || (slot && slot.contextWindow)) || 0
  if (opts.profile === 'longctx' && !opts.ctx) {
    const targetLong = modelCtxMax ? Math.min(modelCtxMax, Math.max(baseCtx || 0, 262144)) : Math.max(baseCtx || 0, 131072)
    baseCtx = targetLong
  }
  if (baseCtx) opts.effectiveCtx = baseCtx
  if (modelCtxMax && baseCtx && baseCtx > modelCtxMax) {
    console.warn(`⚠ 警告：目标 ctx=${baseCtx} 超过模型原生上限 ${modelCtxMax}。`)
  }
  const gpu = queryGpu()
  const totalRamGib = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10
  const candidates = buildStrataCandidates(opts.profile, hasMtp, opts.includeSpec0, slot, { baseCtx, gpu, totalRamGib })

  console.log(`=== Strata 参数自动寻优（${profileMeta.label} / ${opts.profile}）===`)
  console.log(`Control: ${ctrl.cwd}`)
  console.log(`Config:  ${opts.strataConfig}`)
  console.log(`Backend: ${opts.engineBackend || 'auto'} | GPU#: ${opts.gpuIndex !== '' ? opts.gpuIndex : 'auto'}`)
  console.log(`Model:   ${slot ? path.basename(slot.model || '') : base.model_name || '-'} | ctx=${baseCtx || '默认'}${modelCtxMax ? '/' + modelCtxMax : ''} | MTP=${hasMtp ? 'enabled' : 'disabled/none'}`)
  console.log(`GPU:     ${gpu ? `${gpu.used}/${gpu.total} MiB (free ${gpu.free} MiB)` : 'N/A'} | RAM: ${totalRamGib} GiB | 安全余量: ${opts.marginMB} MiB`)
  if (opts.dryRun) {
    console.log(`\n[DRY-RUN] 原生自举荐：${opts.nativeTune ? `strata launch --no-start --tune ${profileMeta.nativeTune}${profileMeta.allowSmall ? ' --tune-allow-small' : ''} --retune` : '已关闭'}`)
    console.log('[DRY-RUN] 候选参数：')
    for (const c of candidates) console.log(`  - ${c.label}: parallel=${c.parallel} kv=${c.kv} spec=${c.spec} kvMode=${c.kvResident ? `resident:${c.kvResident}` : (c.kvGrow ? 'grow' : 'full')} vramReserve=${c.vramReserve || 'default(700)'} STRATA_ADAPT_OVERLAP=${c.overlap}`)
    return
  }

  let activeBase = base
  const nativeRes = await runNativeStrataTune(ctrl, npu, slot, opts, dataRoot, pub)
  if (nativeRes.ran) {
    if (nativeRes.ok) {
      console.log('[原生自举荐] Strata 原生校准完成，基于最新校准配置进行档位精调…')
      try { activeBase = JSON.parse(fs.readFileSync(opts.strataConfig, 'utf8')) } catch { /* fallback to base */ }
    } else {
      console.warn(`[原生自举荐] 跳过或未生效（${nativeRes.reason}），继续基于现有配置实测寻优…`)
    }
  }

  if (gpu && gpu.used > 2048) {
    console.warn(`⚠ 警告：当前 GPU 已占用 ${gpu.used} MiB（建议先停止 DSH 里的本地模型再跑寻优）。`)
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-strata-tune-'))
  const effectiveRepeats = opts.effectiveCtx > 0
    ? Math.max(8, Math.min(opts.prefillRepeats, Math.floor(Math.max(256, Math.floor((opts.effectiveCtx - 256) * 0.6)) / 40)))
    : opts.prefillRepeats
  const prefillText = 'Summarize the core architecture in two short sentences.\n\n' +
    'Strata executes sparse Mixture-of-Experts language models by keeping hot experts cached in GPU VRAM while streaming cold experts from host DDR5 memory with adaptive replacement policies and speculative multi-token prediction verification windows. '.repeat(effectiveRepeats)

  const results = []
  try {
    for (const c of candidates) {
      const r = await benchCase(ctrl, activeBase, dataRoot, c, opts, prefillText, tmpDir, slot)
      results.push(r)
      if (!r.ok) {
        console.log(`| \`${r.label}\` | FAIL | - | - | - | ${r.error} |`)
        if (/tokenizer is missing|needs its own engine|no such file|unrecognized arguments/i.test(String(r.errTail || ''))) break
      } else {
        console.log(`| \`${r.label}\` | ${r.score} | **${r.avgDecode}** (${r.thinkDecode}/${r.directDecode}) | **${r.prefillTps}** | ${r.expertHit ?? '-'}% | ${r.vramFreeLog ?? '-'} MiB free |`)
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  const reqMarginFor = (r) => {
    if (opts.marginExplicit) return opts.marginMB
    const resv = r && r.params && Number(r.params.vramReserve)
    if (resv >= 128) return Math.max(192, Math.floor(resv * 0.75))
    return opts.marginMB
  }
  const safe = results.filter((r) => r.ok && (r.vramFreeLog == null || r.vramFreeLog >= reqMarginFor(r))).sort((a, b) => b.score - a.score)
  let winner = safe[0]
  let relaxedMargin = false
  if (!winner && !opts.marginExplicit) {
    const relaxed = results.filter((r) => r.ok && (r.vramFreeLog == null || r.vramFreeLog >= 192)).sort((a, b) => b.score - a.score)
    if (relaxed[0]) {
      winner = relaxed[0]
      relaxedMargin = true
    }
  }
  const reportDir = path.join(dataRoot, '.cache')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportFile = path.join(reportDir, `tune-strata-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(reportFile, JSON.stringify({ opts, winner, relaxedMargin, results }, null, 2) + '\n', 'utf8')
  if (!winner) {
    const anyOk = results.some((r) => r.ok)
    if (anyOk) {
      console.log(`\n未找到满足显存安全余量（>= ${opts.marginMB} MiB）的有效配置，报告：`, reportFile)
    } else {
      const firstErr = results.find((r) => !r.ok)
      const tailLine = String((firstErr && firstErr.errTail) || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .pop() || (firstErr && firstErr.error) || '引擎启动失败'
      const reason = /tokenizer/i.test(tailLine)
        ? `模型缺少分词器（tokenizer）文件：${tailLine}`
        : `所有候选配置均启动失败：${tailLine}`
      console.log(`\n${reason}（报告：${reportFile}）`)
    }
    process.exitCode = 1
    return
  }
  console.log(`\n=== 最优安全配置：${winner.label}（得分 ${winner.score}）===`)
  console.log(`完整报告：${reportFile}`)

  if (opts.apply) {
    const ts = Date.now()
    fs.copyFileSync(opts.npuConfig, `${opts.npuConfig}.bak-strata-tune-${ts}`)
    fs.copyFileSync(opts.strataConfig, `${opts.strataConfig}.bak-strata-tune-${ts}`)
    const freshNpu = JSON.parse(fs.readFileSync(opts.npuConfig, 'utf8'))
    const freshBase = JSON.parse(fs.readFileSync(opts.strataConfig, 'utf8'))
    const targetSlot = (freshNpu.slots || []).find((s) => s && s.id === opts.slotId)
    if (targetSlot) {
      const nextPreset = {
        ...(targetSlot.preset || {}),
        parallel: String(winner.params.parallel),
        'kv-quant': String(winner.params.kv),
        'adapt-overlap': String(winner.params.overlap),
        'draft-tokens': String(winner.params.spec),
      }
      if (winner.params.kvResident >= 20480) nextPreset['kv-mode'] = 'resident'
      else if (winner.params.kvGrow) nextPreset['kv-mode'] = 'grow'
      else delete nextPreset['kv-mode']
      if (winner.params.vramReserve >= 128) nextPreset['vram-reserve-mib'] = String(Math.floor(winner.params.vramReserve))
      else delete nextPreset['vram-reserve-mib']
      if (opts.effectiveCtx) {
        nextPreset['ctx-size'] = String(opts.effectiveCtx)
        targetSlot.contextWindow = Number(opts.effectiveCtx)
      }
      targetSlot.preset = nextPreset
      // 同步更新 .slotargs.json sidecar，避免下次启动误判签名不一致而触发冷 launch 覆盖调优结果
      try {
        const presetName = strataPresetFor(opts.slotId)
        const readyDir = strataCacheDir(dataRoot)
        const argSidecar = path.join(readyDir, `${presetName}.slotargs.json`)
        const prevSigRaw = fs.existsSync(argSidecar) ? JSON.parse(fs.readFileSync(argSidecar, 'utf8')) : null
        const slotExtra = strataSlotLaunchArgs(targetSlot)
        const nextSig = {
          ...(prevSigRaw && typeof prevSigRaw === 'object' ? prevSigRaw : {}),
          slotExtra,
          disableMmproj: targetSlot.disableMmproj === true,
          disableMtp: targetSlot.disableMtp === true,
        }
        fs.mkdirSync(readyDir, { recursive: true })
        fs.writeFileSync(argSidecar, JSON.stringify(nextSig), 'utf8')
      } catch { /* sidecar 缺失或写入失败不影响主配置 */ }
    }
    const tmpNpu = `${opts.npuConfig}.tmp-${process.pid}-${ts}`
    fs.writeFileSync(tmpNpu, JSON.stringify(freshNpu, null, 2) + '\n', 'utf8')
    fs.renameSync(tmpNpu, opts.npuConfig)
    freshBase.qwen4_mtp_spec = winner.params.spec
    freshBase.args = replaceFlag(replaceFlag(freshBase.args, '--kv', winner.params.kv), '--spec', winner.params.spec)
    if (opts.effectiveCtx) freshBase.args = replaceContextFlag(freshBase.args, opts.effectiveCtx, freshBase)
    freshBase.args = applyExpertVramFlags(freshBase.args, winner.params)
    applyUserFixedServeArgs(freshBase, targetSlot || slot)
    if (targetSlot && typeof targetSlot === 'object') {
      const ov = applyStrataServeOverrides(freshBase, targetSlot)
      Object.assign(freshBase, ov.config)
      if (targetSlot.disableMmproj === true && Array.isArray(freshBase.launch_set)) {
        freshBase.launch_set = freshBase.launch_set.filter((x) => x !== '--vision')
      }
    }
    if (freshBase.args_written) freshBase.args_written = freshBase.args.slice()
    if (freshBase.args_derived) freshBase.args_derived = freshBase.args.slice()
    freshBase.env = { ...(freshBase.env || {}), STRATA_ADAPT_OVERLAP: winner.params.overlap }
    const tmpStrata = `${opts.strataConfig}.tmp-${process.pid}-${ts}`
    fs.writeFileSync(tmpStrata, JSON.stringify(freshBase, null, 1) + '\n', 'utf8')
    fs.renameSync(tmpStrata, opts.strataConfig)
    console.log(`已备份并写入 ${opts.npuConfig}（含 slot.preset）与 ${opts.strataConfig}（重启 DSH 或重新启动 Strata 生效）。`)
  }
}

main().catch((e) => {
  console.error('auto-tune-strata 失败：', (e && e.message) || e)
  process.exit(1)
})
