#!/usr/bin/env node
/**
 * llama.cpp 参数自动寻优脚本（升级运行时/更换模型后一键复测）。
 *
 * 用法：
 *   node scripts/auto-tune.mjs                    # 只测速出报告，不改配置
 *   node scripts/auto-tune.mjs --apply            # 测速后备份 dsh-npu.json 并写入最优 preset
 *   node scripts/auto-tune.mjs --slot chat-llamacpp --margin-mb 1280
 *   node scripts/auto-tune.mjs --test-ngram       # 额外对比 draft-mtp 与 ngram-cache（SSD 查找表）
 *   node scripts/auto-tune.mjs --keep-fit         # 压测时保留原生 --fit on（默认传 --fit off 保证与参数一致）
 *   node scripts/auto-tune.mjs --dry-run          # 只打印将要测试的候选参数，不启进程
 *
 * 策略（原生推荐起点 + 去重分阶段坐标下降）：
 *   0. 原生 llama-fit-params.exe 毫秒级规划起点与逐设备显存估算（缺失时回退到 GGUF 张量估算）
 *   1. MoE 专家分布（仅 MoE 模型）：对比 native fit / n-cpu-moe 邻域与原生 --moe-cache-fit
 *   2. batch-size / ubatch-size：对比候选组合
 *   3. threads / threads-batch（仅涉及 CPU 计算时扫描；纯 GPU 稠密模型直接跳过）
 *   4. KV 缓存量化（speed/quality/longctx 或 --tune-kv）
 *   5. 投机解码（挂有 MTP 时）
 */
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { readGgufLimits, readGgufTensorBreakdown } from '../lib/gguf-meta.mjs'
import { planMoeOffload } from '../lib/moe-plan.mjs'

const DEFAULT_CONFIG = path.join(os.homedir(), '.dsh', 'dsh-npu.json')

export const LLAMA_PROFILE_META = Object.freeze({
  speed: { label: '速度最快', decodeW: 0.80, prefillW: 0.20, defaultMarginMB: 768 },
  balanced: { label: '能力均衡', decodeW: 0.65, prefillW: 0.35, defaultMarginMB: 1280 },
  quality: { label: '质量最优', decodeW: 0.60, prefillW: 0.40, defaultMarginMB: 1280 },
  longctx: { label: '长上下文', decodeW: 0.40, prefillW: 0.60, defaultMarginMB: 1536 },
  custom: { label: '当前配置', decodeW: 0.60, prefillW: 0.40, defaultMarginMB: 1280 },
})

export function parseArgs(argv) {
  const opts = {
    config: DEFAULT_CONFIG,
    slotId: 'chat-llamacpp',
    profile: 'balanced',
    useFit: false,
    marginMB: 1280,
    marginExplicit: false,
    apply: false,
    dryRun: false,
    testNgram: false,
    tuneKv: false,
    ctx: 0,
    ngramDir: '',
    maxTokens: 128,
    prefillRepeats: 120,
    exe: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--apply') opts.apply = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--no-fit') opts.useFit = false
    else if (a === '--keep-fit') opts.useFit = true
    else if (a === '--test-ngram') opts.testNgram = true
    else if (a === '--tune-kv') opts.tuneKv = true
    else if (a === '--profile' && argv[i + 1]) {
      const p = String(argv[++i] || '').trim().toLowerCase()
      if (['speed', 'balanced', 'quality', 'longctx', 'custom'].includes(p)) opts.profile = p
    }
    else if (a === '--ctx' && argv[i + 1]) opts.ctx = Math.max(512, Number(argv[++i]) || 0)
    else if (a === '--config' && argv[i + 1]) opts.config = argv[++i]
    else if (a === '--slot' && argv[i + 1]) opts.slotId = argv[++i]
    else if (a === '--exe' && argv[i + 1]) opts.exe = argv[++i]
    else if (a === '--ngram-dir' && argv[i + 1]) opts.ngramDir = argv[++i]
    else if (a === '--margin-mb' && argv[i + 1]) { opts.marginMB = Math.max(256, Number(argv[++i]) || 1280); opts.marginExplicit = true }
    else if (a === '--max-tokens' && argv[i + 1]) opts.maxTokens = Math.max(32, Number(argv[++i]) || 128)
  }
  return opts
}

function queryNvidia() {
  try {
    const out = execFileSync('nvidia-smi', [
      '--query-gpu=memory.total,memory.used,memory.free',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim()
    const line = out.split(/\r?\n/)[0] || ''
    const [totalMB, usedMB, freeMB] = line.split(',').map((s) => Number(s.trim()))
    if (!Number.isFinite(totalMB)) return null
    return { totalMB, usedMB, freeMB }
  } catch { return null }
}

function detectLlamaBuild(exe) {
  try {
    const r = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const txt = `${r.stdout || ''}\n${r.stderr || ''}`
    const m = /build\s+(\d+)/i.exec(txt) || /b(\d{4,6})/i.exec(txt)
    return m ? `b${m[1]}` : 'unknown'
  } catch { return 'unknown' }
}

export function detectLlamaCapabilities(exe) {
  try {
    const r = spawnSync(exe, ['--help'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const txt = `${r.stdout || ''}\n${r.stderr || ''}`
    return {
      fit: /--fit\b/.test(txt),
      fitTarget: /--fit-target\b/.test(txt),
      fitCtx: /--fit-ctx\b/.test(txt),
      moeCacheFit: /--moe-cache-fit\b/.test(txt),
    }
  } catch {
    return { fit: false, fitTarget: false, fitCtx: false, moeCacheFit: false }
  }
}

export function parseFitParamsOutput(stdout) {
  const txt = String(stdout || '').trim()
  const out = { ctx: null, ngl: null, nCpuMoe: null, cpuMoe: false, overrideTensor: '', raw: txt }
  if (!txt) return out
  const lines = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const flagLine = [...lines].reverse().find((l) => /^-/.test(l) && /(?:-c\s|-ngl\s|--n-cpu-moe|-ncmoe|--cpu-moe|-cmoe|-ot\b|--override-tensor)/.test(l)) || ''
  if (!flagLine) return out
  const tokens = flagLine.match(/(?:[^\s"]+|"[^"]*")+/g) || []
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    const next = tokens[i + 1]
    if ((tok === '-c' || tok === '--ctx-size') && next != null) {
      const n = Number(next)
      if (Number.isFinite(n) && n > 0) out.ctx = n
      i += 1
    } else if ((tok === '-ngl' || tok === '--n-gpu-layers' || tok === '--gpu-layers') && next != null) {
      out.ngl = String(next).replace(/^"|"$/g, '')
      i += 1
    } else if ((tok === '--n-cpu-moe' || tok === '-ncmoe') && next != null) {
      const n = Number(next)
      if (Number.isFinite(n) && n >= 0) out.nCpuMoe = Math.floor(n)
      i += 1
    } else if (tok === '--cpu-moe' || tok === '-cmoe') {
      out.cpuMoe = true
    } else if ((tok === '-ot' || tok === '--override-tensor') && next != null) {
      out.overrideTensor = String(next).replace(/^"|"$/g, '')
      i += 1
    }
  }
  return out
}

export function parseFitEstimateOutput(stdout) {
  const estimates = []
  const lines = String(stdout || '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const m = /^([A-Za-z0-9_.:-]+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (!m) continue
    const modelMB = Number(m[2])
    const contextMB = Number(m[3])
    const computeMB = Number(m[4])
    estimates.push({
      device: m[1],
      modelMB,
      contextMB,
      computeMB,
      totalMB: modelMB + contextMB + computeMB,
    })
  }
  return estimates
}

export function probeLlamaFitParams(exe, slot, opts = {}) {
  const dir = path.dirname(String(exe || ''))
  const binName = process.platform === 'win32' ? 'llama-fit-params.exe' : 'llama-fit-params'
  const fitExe = path.join(dir, binName)
  if (!dir || !fs.existsSync(fitExe)) return { available: false, exe: fitExe, params: null, estimates: [], reason: '未找到 llama-fit-params' }
  const preset = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const ctx = opts.effectiveCtx || Number(preset['ctx-size'] || (slot && slot.contextWindow)) || 8192
  const ctk = preset['cache-type-k'] || 'q8_0'
  const ctv = preset['cache-type-v'] || 'q8_0'
  const parallel = Math.max(1, Number(preset.parallel) || 1)
  const baseArgs = [
    '-m', slot.model,
    '-c', String(ctx),
    '-ctk', String(ctk),
    '-ctv', String(ctv),
    '-fa', String(preset['flash-attn'] || 'auto'),
    '--parallel', String(parallel),
  ]
  if (!opts.cpuOnly && opts.device) baseArgs.push('-dev', String(opts.device))
  const effectiveMargin = Math.max(0, Number(opts.marginMB) || 0) + (Number(opts.fitExtraReserveMB) || 0)
  if (effectiveMargin > 0) baseArgs.push('-fitt', String(effectiveMargin))
  if (ctx > 0) baseArgs.push('-fitc', String(ctx))
  // Note: llama-fit-params.exe does not accept --mmproj; mmproj GPU footprint is accounted for via fitExtraReserveMB.
  try {
    const rParams = spawnSync(fitExe, baseArgs, { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    const rEst = spawnSync(fitExe, [...baseArgs, '-fitp', 'on'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    const params = rParams.status === 0 ? parseFitParamsOutput(rParams.stdout) : null
    const estimates = rEst.status === 0 ? parseFitEstimateOutput(rEst.stdout) : []
    return {
      available: Boolean(params || estimates.length),
      exe: fitExe,
      params,
      estimates,
      reason: (params || estimates.length) ? '' : String(rParams.stderr || rEst.stderr || `exit=${rParams.status}`).trim().slice(0, 200),
    }
  } catch (e) {
    return { available: false, exe: fitExe, params: null, estimates: [], reason: String((e && e.message) || e) }
  }
}

export function candidateSignature(params) {
  const p = params && typeof params === 'object' ? params : {}
  return JSON.stringify({
    nCpuMoe: p.moeCacheFit ? null : (p.nCpuMoe ?? null),
    cpuMoe: p.cpuMoe === true,
    moeCacheFit: p.moeCacheFit === true,
    ngl: p.ngl ?? null,
    parallel: p.parallel ?? 1,
    batchSize: p.batchSize ?? null,
    ubatchSize: p.ubatchSize ?? null,
    cacheTypeK: p.cacheTypeK || 'q8_0',
    cacheTypeV: p.cacheTypeV || 'q8_0',
    threads: p.threads ?? null,
    threadsBatch: p.threadsBatch ?? null,
    specMode: p.specMode || 'none',
    specDraftNMax: p.specDraftNMax ?? null,
  })
}

export function scoreLlamaRelative(profile, avgDecode, prefillTps, params, baseline) {
  const meta = LLAMA_PROFILE_META[profile] || LLAMA_PROFILE_META.balanced
  const baseDecode = baseline && Number(baseline.decode) > 0 ? Number(baseline.decode) : 0
  const basePrefill = baseline && Number(baseline.prefill) > 0 ? Number(baseline.prefill) : 0
  const normDecode = baseDecode > 0 ? (Number(avgDecode) || 0) / baseDecode : 0
  const normPrefill = basePrefill > 0 ? (Number(prefillTps) || 0) / basePrefill : 0
  let s = normDecode * meta.decodeW + normPrefill * meta.prefillW
  if (profile === 'quality' && params) {
    if (params.cacheTypeK === 'f16' && params.cacheTypeV === 'f16') s += 0.08
    else if (params.cacheTypeK === 'q8_0' && params.cacheTypeV === 'q8_0') s += 0.03
  }
  return Math.round(s * 1000) / 1000
}

function appendLoadModeArgs(args, loadMode) {
  const lm = String(loadMode || '').trim().toLowerCase()
  if (lm === 'mmap') args.push('--mmap')
  else if (lm === 'mlock') args.push('--mlock')
  else if (lm === 'mmap+mlock') args.push('--mmap', '--mlock')
  else if (lm === 'none') args.push('--no-mmap')
  else if (lm === 'dio') args.push('--direct-io')
}

export function buildCandidateArgs(slot, params, opts, port) {
  const preset = (slot && slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const ctx = opts.effectiveCtx || Number(preset['ctx-size'] || (slot && slot.contextWindow)) || 8192
  const presetNgl = preset['n-gpu-layers'] != null ? String(preset['n-gpu-layers']).trim() : ''
  const ngl = opts.cpuOnly
    ? '0'
    : (params.ngl != null && String(params.ngl).trim() !== ''
      ? String(params.ngl).trim()
      : (/^\d+$/.test(presetNgl) && Number(presetNgl) > 0 ? presetNgl : 'all'))
  const ctk = params.cacheTypeK || preset['cache-type-k'] || 'q8_0'
  const ctv = params.cacheTypeV || preset['cache-type-v'] || 'q8_0'
  const parallel = Math.max(1, Number(params.parallel ?? preset.parallel) || 1)
  const args = [
    '-m', slot.model,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-c', String(ctx),
    '-ngl', ngl,
    '-ctk', String(ctk),
    '-ctv', String(ctv),
    '-fa', String(preset['flash-attn'] || 'auto'),
    '--parallel', String(parallel),
    '--batch-size', String(params.batchSize),
    '--ubatch-size', String(params.ubatchSize),
    '--no-webui',
  ]
  if (preset['kv-unified'] === 'true' || preset['kv-unified'] === true) args.push('--kv-unified')
  if (preset['swa-full'] === 'true' || preset['swa-full'] === true) args.push('--swa-full')
  if (preset['rope-scaling']) args.push('--rope-scaling', String(preset['rope-scaling']))
  if (preset['rope-scale'] != null && preset['rope-scale'] !== '') args.push('--rope-scale', String(preset['rope-scale']))
  if (preset['cache-reuse'] != null && preset['cache-reuse'] !== '') args.push('--cache-reuse', String(preset['cache-reuse']))
  if (preset['load-mode']) appendLoadModeArgs(args, preset['load-mode'])
  if (opts.useMmproj && slot.mmproj) {
    args.push('--mmproj', slot.mmproj)
    if (preset['no-mmproj-offload'] === 'true' || preset['no-mmproj-offload'] === true) {
      args.push('--no-mmproj-offload')
    }
  }
  if (!opts.cpuOnly && opts.device) args.push('-dev', String(opts.device))
  const caps = opts.nativeCaps || opts.nativeFit || {}
  if (!opts.cpuOnly && caps.fit) {
    if (opts.useFit) {
      args.push('--fit', 'on')
      if (caps.fitTarget && opts.marginMB > 0) args.push('--fit-target', String(opts.marginMB))
      if (caps.fitCtx && opts.effectiveCtx > 0) args.push('--fit-ctx', String(opts.effectiveCtx))
    } else {
      args.push('--fit', 'off')
    }
  }
  if (params.moeCacheFit === true) {
    args.push('--moe-cache-fit')
  } else if (params.cpuMoe === true) {
    args.push('--cpu-moe')
  } else if (params.nCpuMoe != null) {
    args.push('--n-cpu-moe', String(params.nCpuMoe))
  }
  if (preset['moe-cache-mib'] != null && preset['moe-cache-mib'] !== '' && Number(preset['moe-cache-mib']) > 0) {
    args.push('--moe-cache-mib', String(preset['moe-cache-mib']))
  }
  if (preset['moe-cache-host-mib'] != null && preset['moe-cache-host-mib'] !== '' && Number(preset['moe-cache-host-mib']) > 0) {
    args.push('--moe-cache-host-mib', String(preset['moe-cache-host-mib']))
  }
  if (preset['moe-cache-cpu-share'] != null && preset['moe-cache-cpu-share'] !== '') {
    args.push('--moe-cache-cpu-share', String(preset['moe-cache-cpu-share']))
  }
  if (params.threads != null) args.push('--threads', String(params.threads))
  if (params.threadsBatch != null) args.push('--threads-batch', String(params.threadsBatch))
  if (params.specMode === 'ngram-cache') {
    const dir = opts.effectiveNgramDir || opts.ngramDir || path.join(opts.configDataRoot || path.dirname(opts.config || '.'), '.cache', 'ngram')
    fs.mkdirSync(dir, { recursive: true })
    args.push('--spec-type', 'ngram-cache')
    args.push('--lookup-cache-static', path.join(dir, `${slot.id}.static.bin`))
    args.push('--lookup-cache-dynamic', path.join(dir, `${slot.id}.dynamic.bin`))
  } else if (opts.useMtp && slot.mtp) {
    args.push('--model-draft', slot.mtp, '--spec-type', 'draft-mtp')
    if (params.specDraftNMax != null) args.push('--spec-draft-n-max', String(params.specDraftNMax))
  }
  return args
}

export function applyWinnerToPreset(prevPreset, winnerParams, opts = {}) {
  const nextPreset = { ...(prevPreset && typeof prevPreset === 'object' ? prevPreset : {}) }
  const wp = winnerParams && typeof winnerParams === 'object' ? winnerParams : {}
  const ctx = opts.ctx || Number(nextPreset['ctx-size']) || 0
  if (ctx > 0) nextPreset['ctx-size'] = String(ctx)
  nextPreset.parallel = String(Math.max(1, Number(wp.parallel ?? nextPreset.parallel) || 1))
  if (wp.batchSize != null) nextPreset['batch-size'] = String(wp.batchSize)
  if (wp.ubatchSize != null) nextPreset['ubatch-size'] = String(wp.ubatchSize)
  if (opts.kvTuned || opts.tuneKv) {
    if (wp.cacheTypeK) nextPreset['cache-type-k'] = String(wp.cacheTypeK)
    if (wp.cacheTypeV) nextPreset['cache-type-v'] = String(wp.cacheTypeV)
  }
  if (opts.threadsTuned) {
    if (wp.threads != null) nextPreset.threads = String(wp.threads)
    if (wp.threadsBatch != null) nextPreset['threads-batch'] = String(wp.threadsBatch)
  }
  if (wp.moeCacheFit === true) {
    nextPreset['moe-cache-fit'] = 'true'
    delete nextPreset['n-cpu-moe']
    delete nextPreset['cpu-moe']
  } else if (wp.cpuMoe === true) {
    nextPreset['cpu-moe'] = 'true'
    delete nextPreset['n-cpu-moe']
    delete nextPreset['moe-cache-fit']
  } else if (wp.nCpuMoe != null) {
    nextPreset['n-cpu-moe'] = String(wp.nCpuMoe)
    delete nextPreset['cpu-moe']
    delete nextPreset['moe-cache-fit']
  } else if (opts.isMoe === false) {
    for (const k of ['n-cpu-moe', 'cpu-moe', 'moe-cache-fit', 'moe-cache-mib', 'moe-cache-host-mib', 'moe-cache-cpu-share']) {
      delete nextPreset[k]
    }
  }
  if (wp.specMode === 'ngram-cache') {
    const dir = opts.effectiveNgramDir || ''
    nextPreset['spec-type'] = 'ngram-cache'
    if (dir && opts.slotId) {
      nextPreset['lookup-cache-static'] = path.join(dir, `${opts.slotId}.static.bin`)
      nextPreset['lookup-cache-dynamic'] = path.join(dir, `${opts.slotId}.dynamic.bin`)
    }
    delete nextPreset['spec-draft-n-max']
  } else if (opts.useMtp && wp.specDraftNMax != null) {
    nextPreset['spec-type'] = 'draft-mtp'
    nextPreset['spec-draft-n-max'] = String(wp.specDraftNMax)
    delete nextPreset['lookup-cache-static']
    delete nextPreset['lookup-cache-dynamic']
  } else if (!opts.useMtp && wp.specMode !== 'ngram-cache') {
    for (const k of ['spec-draft-n-max', 'spec-draft-n-min', 'spec-draft-p-min', 'spec-draft-sampling']) {
      delete nextPreset[k]
    }
    if (nextPreset['spec-type'] && /^draft-/i.test(String(nextPreset['spec-type']).trim())) {
      delete nextPreset['spec-type']
    }
  }
  return nextPreset
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitReady(port, proc, timeoutMs = 120000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`llama-server 提前退出 (code=${proc.exitCode})`)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
      if (r.ok) {
        const j = await r.json().catch(() => null)
        if (!j || j.status === 'ok' || !j.status) return Date.now() - start
      }
    } catch { /* 等待启动 */ }
    await sleep(300)
  }
  throw new Error('llama-server 启动超时')
}

function buildPrefillText(repeats) {
  const unit = 'The quick brown fox jumps over the lazy dog while analyzing MoE routing, KV cache quantization, speculative decoding, and flash attention throughput on hybrid CPU-GPU inference. '
  return 'Summarize the core topic in one short sentence.\n\n' + unit.repeat(repeats)
}

async function runPrompt(port, body) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  })
  if (!r.ok) {
    const txt = await r.text().catch(() => '')
    throw new Error(`HTTP ${r.status}: ${txt.slice(0, 200)}`)
  }
  const j = await r.json()
  const t = j.timings || {}
  const msg = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message : {}
  const draftN = Number(t.draft_n) || 0
  const draftAcc = Number(t.draft_n_accepted) || 0
  return {
    prefillN: Number(t.prompt_n) || 0,
    prefillTps: Number(t.prompt_per_second) || 0,
    decodeN: Number(t.predicted_n) || 0,
    decodeTps: Number(t.predicted_per_second) || 0,
    draftPct: draftN > 0 ? Math.round((draftAcc / draftN) * 1000) / 10 : null,
    hasReasoning: typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0,
  }
}

async function benchCandidate(exe, slot, params, opts, prefillText) {
  const port = await freePort()
  const args = buildCandidateArgs(slot, params, opts, port)

  let stderrTail = ''
  const proc = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  proc.stderr.on('data', (c) => {
    stderrTail += c.toString('utf8')
    if (stderrTail.length > 8192) stderrTail = stderrTail.slice(-4096)
  })
  try {
    const loadMs = await waitReady(port, proc, 120000)
    // 预热一次短请求
    await runPrompt(port, {
      model: slot.alias || 'chat',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 24,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: false },
    })
    const gpuIdle = opts.trackNvidia ? queryNvidia() : null
    const firstIsThink = slot.think !== false
    const p1 = await runPrompt(port, {
      model: slot.alias || 'chat',
      messages: [{
        role: 'user',
        content: firstIsThink
          ? '9.11和9.9哪个大？请逐步推导后回答。'
          : '请用简洁中文解释 TCP 三次握手的过程和目的。',
      }],
      max_tokens: opts.maxTokens,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: firstIsThink },
    })
    const p2 = await runPrompt(port, {
      model: slot.alias || 'chat',
      messages: [{ role: 'user', content: '用简洁中文说明快速排序的时间复杂度与空间复杂度。' }],
      max_tokens: opts.maxTokens,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: false },
    })
    const prefill = await runPrompt(port, {
      model: slot.alias || 'chat',
      messages: [{ role: 'user', content: prefillText }],
      max_tokens: 64,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: false },
    })
    const gpuAfter = opts.trackNvidia ? queryNvidia() : null
    const vramUsedMB = Math.max(gpuIdle ? gpuIdle.usedMB : 0, gpuAfter ? gpuAfter.usedMB : 0)
    const vramFreeMB = Math.min(gpuIdle ? gpuIdle.freeMB : Infinity, gpuAfter ? gpuAfter.freeMB : Infinity)
    const avgDecode = Math.round(((p1.decodeTps + p2.decodeTps) / 2) * 100) / 100
    return {
      ok: true,
      params,
      loadMs,
      vramUsedMB,
      vramFreeMB: Number.isFinite(vramFreeMB) ? vramFreeMB : null,
      thinkDecodeTps: Math.round(p1.decodeTps * 100) / 100,
      directDecodeTps: Math.round(p2.decodeTps * 100) / 100,
      avgDecodeTps: avgDecode,
      prefillTps: Math.round(prefill.prefillTps * 100) / 100,
      prefillN: prefill.prefillN,
      draftPct: p2.draftPct,
      hasReasoning: p1.hasReasoning,
      score: 0,
    }
  } catch (e) {
    return { ok: false, params, error: String((e && e.message) || e), stderr: stderrTail.slice(-400) }
  } finally {
    if (proc.exitCode === null) {
      try { proc.kill() } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          if (process.platform === 'win32') {
            if (proc.pid) {
              try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
            }
          } else {
            try { proc.kill('SIGKILL') } catch { /* ignore */ }
          }
          resolve()
        }, 3000)
        proc.once('exit', () => { clearTimeout(t); resolve() })
      })
    }
    await sleep(600)
  }
}

function fmtRow(r, reused = false) {
  const p = r.params
  const kvTag = `${p.cacheTypeK || 'q8_0'}/${p.cacheTypeV || 'q8_0'}`
  const moeTag = p.moeCacheFit ? 'moe=fit' : (p.cpuMoe ? 'moe=cpu' : `nc=${p.nCpuMoe ?? 'auto'}`)
  const tag = `${moeTag} b=${p.batchSize}/${p.ubatchSize} kv=${kvTag} t=${p.threads ?? 'a'}/${p.threadsBatch ?? 'a'} `
    + (p.specMode === 'ngram-cache' ? 'ngram' : (p.specMode === 'none' ? 'mtp=off' : `mtp=${p.specDraftNMax ?? 'def'}`))
  if (!r.ok) return `| \`${tag}\` | FAIL | - | - | - | - | ${r.error.replace(/\|/g, '/').slice(0, 60)} |`
  const note = reused ? 'ok (复用已测结果)' : 'ok'
  return `| \`${tag}\` | ${r.score} | **${r.avgDecodeTps}** (${r.thinkDecodeTps}/${r.directDecodeTps}) | **${r.prefillTps}** | ${r.draftPct == null ? '-' : r.draftPct + '%'} | ${r.vramUsedMB} / ${r.vramFreeMB} MiB | ${note} |`
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const cfg = JSON.parse(fs.readFileSync(opts.config, 'utf8'))
  const slot = (cfg.slots || []).find((s) => s && s.id === opts.slotId)
  if (!slot) throw new Error(`找不到槽位 ${opts.slotId}`)
  if (slot.embed === true) throw new Error(`槽位 ${opts.slotId} 是嵌入（Embedding）模型，不支持对话自动寻优`)
  const effectiveBackend = (slot.backend && slot.backend !== 'llamacpp')
    ? slot.backend
    : (String(cfg.backendPref || '').startsWith('llamacpp-')
      ? cfg.backendPref
      : (Object.keys(cfg.runtimePaths || {}).find((k) => k.startsWith('llamacpp-') && cfg.runtimePaths[k] && fs.existsSync(cfg.runtimePaths[k])) || 'llamacpp-cuda'))
  const exe = opts.exe || (cfg.runtimePaths && (cfg.runtimePaths[effectiveBackend] || cfg.runtimePaths[slot.backend] || cfg.runtimePaths['llamacpp-cuda'])) || cfg.llamaExe
  if (!exe || !fs.existsSync(exe)) throw new Error(`找不到 llama-server.exe: ${exe}`)
  const sp = (slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const presetNgl = sp['n-gpu-layers'] != null ? String(sp['n-gpu-layers']).trim() : ''
  opts.cpuOnly = presetNgl === '0'
  const isPartialNgl = !opts.cpuOnly && /^\d+$/.test(presetNgl) && Number(presetNgl) > 0
  opts.configDataRoot = cfg.dataRoot || ''
  opts.effectiveNgramDir = opts.ngramDir || path.join(cfg.dataRoot || path.dirname(opts.config), '.cache', 'ngram')
  opts.device = String((cfg.deviceBinding && (cfg.deviceBinding[effectiveBackend] || cfg.deviceBinding[slot.backend])) || '').trim()
  const profileMeta = LLAMA_PROFILE_META[opts.profile] || LLAMA_PROFILE_META.balanced
  if (!opts.marginExplicit) opts.marginMB = profileMeta.defaultMarginMB
  opts.trackNvidia = !opts.cpuOnly && effectiveBackend === 'llamacpp-cuda'
  const build = detectLlamaBuild(exe)
  opts.nativeCaps = detectLlamaCapabilities(exe)
  opts.nativeFit = opts.nativeCaps
  const gpu = opts.trackNvidia ? queryNvidia() : null
  const totalModelSizeBytes = (modelPath) => {
    const base = path.basename(String(modelPath || ''))
    const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(base)
    if (!m) return fs.statSync(modelPath).size
    const prefix = m[1].toLowerCase()
    const dir = path.dirname(modelPath)
    let sum = 0
    for (const name of fs.readdirSync(dir)) {
      const sm = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(name)
      if (sm && sm[1].toLowerCase() === prefix) {
        try { sum += fs.statSync(path.join(dir, name)).size } catch { /* ignore */ }
      }
    }
    return sum || fs.statSync(modelPath).size
  }
  const modelMB = Math.round(totalModelSizeBytes(slot.model) / (1024 * 1024))
  opts.useMtp = !slot.disableMtp && Boolean(slot.mtp && fs.existsSync(slot.mtp))
  opts.useMmproj = !slot.disableMmproj && Boolean(slot.mmproj && fs.existsSync(slot.mmproj))
  const mtpMB = opts.useMtp ? Math.round(fs.statSync(slot.mtp).size / (1024 * 1024)) : 0
  const mmprojOffloadGpu = opts.useMmproj && sp['no-mmproj-offload'] !== 'true' && sp['no-mmproj-offload'] !== true
  const mmprojMB = mmprojOffloadGpu ? Math.round(fs.statSync(slot.mmproj).size / (1024 * 1024)) : 0
  const extraMB = mtpMB + mmprojMB
  const limits = readGgufLimits(slot.model) || {}
  const breakdown = readGgufTensorBreakdown(slot.model)
  let ctx = opts.ctx || Number(sp['ctx-size'] || slot.contextWindow) || 8192
  if (opts.profile === 'longctx' && !opts.ctx) {
    const targetLong = limits.contextLength ? Math.min(limits.contextLength, Math.max(ctx, 65536)) : Math.max(ctx, 65536)
    ctx = targetLong
  }
  opts.effectiveCtx = ctx
  if (limits.contextLength && ctx > limits.contextLength) {
    console.warn(`⚠ 警告：目标 ctx=${ctx} 超过模型原生上限 ${limits.contextLength}（需依赖 RoPE/YaRN 外推）。`)
  }

  opts.fitExtraReserveMB = extraMB
  const fitProbe = probeLlamaFitParams(exe, slot, opts)
  const plan = gpu ? planMoeOffload({
    modelMB,
    blockCount: limits.blockCount,
    expertCount: limits.expertCount,
    freeMB: gpu.freeMB,
    totalMB: gpu.totalMB,
    contextWindow: ctx,
    extraMB,
    ...(breakdown ? { expertMB: breakdown.expertMB, denseMB: breakdown.denseMB, cpuOnlyMB: breakdown.cpuOnlyMB } : {}),
  }) : null

  const logical = os.cpus().length || 8
  const phys = Math.max(4, Math.floor(logical / 2))
  const isCustom = opts.profile === 'custom'
  const userNc = sp['n-cpu-moe'] != null && sp['n-cpu-moe'] !== '' && Number.isFinite(Number(sp['n-cpu-moe'])) ? Number(sp['n-cpu-moe']) : null
  const fitNc = (fitProbe.available && fitProbe.params && fitProbe.params.nCpuMoe != null) ? fitProbe.params.nCpuMoe : null
  const startNc = (isCustom && userNc != null)
    ? userNc
    : (fitNc != null ? fitNc : (plan && plan.nCpuMoe > 0 ? plan.nCpuMoe : (userNc ?? null)))
  const isMoe = Number(limits.expertCount) > 0 || startNc != null
  const moeCandidates = (isMoe && !opts.cpuOnly)
    ? (() => {
      const list = []
      if (startNc != null) {
        const vals = isCustom
          ? [startNc, startNc + 1, startNc + 2]
          : [startNc + 1, startNc, startNc - 1, startNc - 2]
        for (const n of [...new Set(vals.filter((v) => v >= 0 && v <= (limits.blockCount || 999)))]) {
          list.push({ nCpuMoe: n, cpuMoe: false, moeCacheFit: false })
        }
      } else if (fitProbe.available && fitProbe.params && fitProbe.params.cpuMoe) {
        list.push({ nCpuMoe: null, cpuMoe: true, moeCacheFit: false })
      }
      if (opts.nativeCaps.moeCacheFit && !isCustom) {
        list.push({ nCpuMoe: null, cpuMoe: false, moeCacheFit: true })
      }
      return list
    })()
    : []

  const userBatch = Number(sp['batch-size']) || 0
  const userUbatch = Number(sp['ubatch-size']) || 0
  const batchCandidates = (isCustom && userBatch > 0)
    ? [{ batchSize: userBatch, ubatchSize: userUbatch > 0 ? userUbatch : Math.min(userBatch, 1024) }]
    : (opts.profile === 'longctx'
      ? [
        { batchSize: 2048, ubatchSize: 1024 },
        { batchSize: 2048, ubatchSize: 2048 },
      ]
      : [
        { batchSize: 1024, ubatchSize: 512 },
        { batchSize: 2048, ubatchSize: 1024 },
        { batchSize: 2048, ubatchSize: 2048 },
      ])
  const kvCandidates = isCustom
    ? []
    : (opts.profile === 'quality'
      ? [
        { cacheTypeK: 'f16', cacheTypeV: 'f16' },
        { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' },
      ]
      : (opts.profile === 'longctx'
        ? [
          { cacheTypeK: 'q8_0', cacheTypeV: 'q4_0' },
          { cacheTypeK: 'q4_0', cacheTypeV: 'q4_0' },
          { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' },
        ]
        : (opts.profile === 'speed' || opts.tuneKv
          ? [
            { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' },
            { cacheTypeK: 'q8_0', cacheTypeV: 'q4_0' },
            { cacheTypeK: 'q4_0', cacheTypeV: 'q4_0' },
          ]
          : [])))
  const userThreads = Number(sp.threads) || 0
  const userThreadsBatch = Number(sp['threads-batch']) || 0
  const threadCandidates = (isCustom && userThreads > 0)
    ? [{ threads: userThreads, threadsBatch: userThreadsBatch > 0 ? userThreadsBatch : phys }]
    : [...new Set([
      Math.max(4, Math.round(phys * 0.5)),
      Math.max(4, Math.round(phys * 0.75)),
      phys,
    ])].map((t) => ({ threads: t, threadsBatch: phys }))
  const userSpec = sp['spec-draft-n-max'] != null && sp['spec-draft-n-max'] !== '' && Number.isInteger(Number(sp['spec-draft-n-max'])) ? Number(sp['spec-draft-n-max']) : null
  const specCandidates = opts.useMtp
    ? ((isCustom && userSpec != null) ? [userSpec] : (opts.profile === 'quality' ? [1, 2] : (opts.profile === 'speed' ? [2, 3, 4] : [1, 2, 3])))
    : [null]

  console.log(`=== llama.cpp 自动寻优（${profileMeta.label} / ${opts.profile}）===`)
  console.log(`运行时: ${exe} (${build}) | 压测 --fit: ${opts.useFit ? 'on' : 'off（避免暗改参数）'} | --moe-cache-fit: ${opts.nativeCaps.moeCacheFit ? '支持' : '不支持'}`)
  if (fitProbe.available) {
    const estText = fitProbe.estimates.length
      ? fitProbe.estimates.map((e) => `${e.device}: ${e.totalMB}MiB(model=${e.modelMB},ctx=${e.contextMB},compute=${e.computeMB})`).join(' | ')
      : '无估算'
    console.log(`原生 llama-fit-params: ${fitProbe.params && fitProbe.params.raw ? fitProbe.params.raw : '(无推荐行)'} | ${estText}`)
  } else {
    console.log(`原生 llama-fit-params: 不可用（${fitProbe.reason}），回退到 JS 估算`)
  }
  console.log(`槽位:   ${slot.id} -> ${path.basename(slot.model)} (${modelMB} MiB, isMoE=${isMoe}, mmproj=${opts.useMmproj ? (mmprojOffloadGpu ? mmprojMB + ' MiB(GPU)' : 'CPU') : 'none'}, MTP=${opts.useMtp ? mtpMB + ' MiB' : 'disabled/none'}, ctx=${ctx}${limits.contextLength ? '/' + limits.contextLength : ''})`)
  console.log(`硬件:   CPU ${phys}C/${logical}T | ${opts.cpuOnly ? '设备: CPU (-ngl 0)' : `设备: GPU (${opts.device || '自动'})`} | VRAM ${gpu ? `${gpu.usedMB}/${gpu.totalMB} MiB (free ${gpu.freeMB} MiB)` : 'N/A'}`)
  console.log(`起点:   n-cpu-moe=${startNc} | parallel=${Math.max(1, Number(sp.parallel) || 1)} | 安全余量=${opts.marginMB} MiB`)
  const usesCpuComputeInitial = opts.cpuOnly || isPartialNgl || (startNc != null && startNc > 0) || sp['cpu-moe'] === 'true' || sp['moe-cache-fit'] === 'true'
  if (opts.dryRun) {
    console.log('\n[DRY-RUN] 候选阶段：')
    if (moeCandidates.length > 1) {
      console.log('1. MoE 卸载:', moeCandidates.map((m) => m.moeCacheFit ? 'moe-cache-fit' : (m.cpuMoe ? 'cpu-moe' : `n-cpu-moe=${m.nCpuMoe}`)).join(', '))
    } else {
      console.log(`1. MoE 卸载: 跳过（${isMoe ? '单候选' : '稠密模型'}）`)
    }
    if (batchCandidates.length > 1) {
      console.log('2. batch/ubatch:', batchCandidates.map((b) => `${b.batchSize}/${b.ubatchSize}`).join(', '))
    } else {
      console.log('2. batch/ubatch: 跳过（单候选/自定义锁定）')
    }
    if (usesCpuComputeInitial && threadCandidates.length > 1) {
      console.log('3. threads/tb:', threadCandidates.map((t) => `${t.threads}/${t.threadsBatch}`).join(', '))
    } else {
      console.log(`3. threads/tb: 跳过（${usesCpuComputeInitial ? '单候选' : '纯 GPU 全层驻留，跳过 CPU 线程噪声扫描'}）`)
    }
    if (kvCandidates.length > 1) {
      console.log('4. kv-cache:', kvCandidates.map((k) => `${k.cacheTypeK}/${k.cacheTypeV}`).join(', '))
    } else {
      console.log('4. kv-cache: 跳过')
    }
    if (opts.useMtp && (specCandidates.length > 1 || opts.testNgram)) {
      console.log('5. spec-draft-n-max:', specCandidates.join(', '), opts.testNgram ? '+ ngram-cache' : '')
    } else {
      console.log('5. spec-draft-n-max: 跳过（未挂载 MTP）')
    }
    return
  }

  if (gpu && gpu.usedMB > 2048) {
    console.warn(`⚠ 警告：当前 GPU 已占用 ${gpu.usedMB} MiB（建议先停止 DSH 里的本地模型再跑寻优，避免显存干扰）。`)
  }

  const maxPrefillTokens = Math.max(256, Math.floor((ctx - 256) * 0.6))
  const effectiveRepeats = Math.max(8, Math.min(opts.prefillRepeats, Math.floor(maxPrefillTokens / 40)))
  const prefillText = buildPrefillText(effectiveRepeats)
  const results = []
  const seenResults = new Map()
  let baseline = null
  const best = {
    nCpuMoe: startNc,
    cpuMoe: sp['cpu-moe'] === 'true',
    moeCacheFit: sp['moe-cache-fit'] === 'true' && opts.nativeCaps.moeCacheFit && !isCustom,
    ngl: isPartialNgl ? presetNgl : null,
    parallel: Math.max(1, Number(sp.parallel) || 1),
    batchSize: userBatch > 0 ? userBatch : 2048,
    ubatchSize: userUbatch > 0 ? userUbatch : 1024,
    cacheTypeK: sp['cache-type-k'] || 'q8_0',
    cacheTypeV: sp['cache-type-v'] || 'q8_0',
    threads: userThreads > 0 ? userThreads : Math.max(4, Math.round(phys * 0.75)),
    threadsBatch: userThreadsBatch > 0 ? userThreadsBatch : phys,
    specDraftNMax: specCandidates[0],
    specMode: opts.useMtp ? 'draft-mtp' : 'none',
  }

  const recomputeScores = () => {
    if (!baseline) return
    for (const r of results) {
      if (r.ok) r.score = scoreLlamaRelative(opts.profile, r.avgDecodeTps, r.prefillTps, r.params, baseline)
    }
  }

  const runStage = async (title, list, applyBest) => {
    console.log(`\n--- ${title} ---`)
    const stageRes = []
    for (const patch of list) {
      const cand = { ...best, ...patch }
      const sig = candidateSignature(cand)
      if (seenResults.has(sig)) {
        const cached = seenResults.get(sig)
        stageRes.push(cached)
        console.log(fmtRow(cached, true))
        continue
      }
      const r = await benchCandidate(exe, slot, cand, opts, prefillText)
      if (r.ok && !baseline) {
        baseline = { decode: r.avgDecodeTps, prefill: r.prefillTps }
      }
      if (r.ok) {
        r.score = scoreLlamaRelative(opts.profile, r.avgDecodeTps, r.prefillTps, r.params, baseline)
      }
      seenResults.set(sig, r)
      results.push(r)
      stageRes.push(r)
      console.log(fmtRow(r, false))
    }
    const safe = stageRes.filter((r) => r.ok && (r.vramFreeMB == null || r.vramFreeMB >= opts.marginMB))
    safe.sort((a, b) => b.score - a.score)
    if (safe[0]) applyBest(safe[0].params)
  }

  if (moeCandidates.length > 1) {
    await runStage('阶段 1：MoE 专家分布', moeCandidates, (p) => {
      best.nCpuMoe = p.nCpuMoe
      best.cpuMoe = p.cpuMoe === true
      best.moeCacheFit = p.moeCacheFit === true
    })
  }
  if (batchCandidates.length > 1 || results.length === 0) {
    await runStage('阶段 2：batch / ubatch', batchCandidates, (p) => {
      best.batchSize = p.batchSize
      best.ubatchSize = p.ubatchSize
    })
  }
  const usesCpuCompute = opts.cpuOnly || isPartialNgl || (best.nCpuMoe != null && best.nCpuMoe > 0) || best.cpuMoe === true || best.moeCacheFit === true
  let threadsTuned = false
  if (usesCpuCompute && threadCandidates.length > 1) {
    threadsTuned = true
    await runStage('阶段 3：threads / threads-batch', threadCandidates, (p) => {
      best.threads = p.threads
      best.threadsBatch = p.threadsBatch
    })
  }
  let kvTuned = false
  if (kvCandidates.length > 1 || (kvCandidates.length === 1 && results.length === 0)) {
    kvTuned = true
    await runStage('阶段 4：KV 缓存量化', kvCandidates, (p) => {
      best.cacheTypeK = p.cacheTypeK
      best.cacheTypeV = p.cacheTypeV
    })
  }
  if (opts.useMtp) {
    const specList = specCandidates.map((specDraftNMax) => ({ specMode: 'draft-mtp', specDraftNMax }))
    if (opts.testNgram) specList.push({ specMode: 'ngram-cache', specDraftNMax: null })
    if (specList.length > 1) {
      await runStage('阶段 5：投机解码', specList, (p) => {
        best.specMode = p.specMode
        best.specDraftNMax = p.specDraftNMax
      })
    }
  }

  recomputeScores()
  const safeAll = results.filter((r) => r.ok && (r.vramFreeMB == null || r.vramFreeMB >= opts.marginMB)).sort((a, b) => b.score - a.score)
  const winner = safeAll[0]
  const reportDir = path.join(cfg.dataRoot || path.dirname(opts.config), '.cache')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportFile = path.join(reportDir, `tune-${build}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(reportFile, JSON.stringify({ build, slotId: slot.id, opts, baseline, fitProbe, winner, results }, null, 2) + '\n', 'utf8')

  console.log('\n=== 最优安全配置 ===')
  if (!winner) {
    const anyOk = results.some((r) => r.ok)
    if (!anyOk) {
      const firstErr = String((results.find((r) => r.error) || {}).error || '未知错误').replace(/\s+/g, ' ').slice(0, 160)
      console.log(`所有候选配置均执行失败（${firstErr}），请检查报告：`, reportFile)
    } else {
      console.log('未找到满足显存安全余量的有效配置，请检查报告：', reportFile)
    }
    process.exitCode = 1
    return
  }
  console.log(fmtRow(winner, false))
  console.log(`完整报告已写入：${reportFile}`)

  if (opts.apply) {
    const bak = `${opts.config}.bak-autotune-${Date.now()}`
    fs.copyFileSync(opts.config, bak)
    const freshCfg = JSON.parse(fs.readFileSync(opts.config, 'utf8'))
    const freshSlot = (freshCfg.slots || []).find((s) => s && s.id === slot.id)
    if (!freshSlot) throw new Error(`写回配置时未找到槽位 ${slot.id}`)
    if (ctx > 0) freshSlot.contextWindow = Number(ctx)
    freshSlot.preset = applyWinnerToPreset(freshSlot.preset, winner.params, {
      ctx,
      kvTuned,
      threadsTuned,
      tuneKv: opts.tuneKv,
      isMoe,
      useMtp: opts.useMtp,
      effectiveNgramDir: opts.effectiveNgramDir,
      slotId: freshSlot.id,
    })
    const tmpCfg = `${opts.config}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmpCfg, JSON.stringify(freshCfg, null, 2) + '\n', 'utf8')
    fs.renameSync(tmpCfg, opts.config)
    console.log(`已备份至 ${bak} 并更新 ${opts.config}（重启 DSH 或重新加载模型生效）。`)
  }
}

const isDirectExec = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isDirectExec) {
  main().catch((e) => {
    console.error('auto-tune 失败：', (e && e.message) || e)
    process.exit(1)
  })
}
