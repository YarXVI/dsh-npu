#!/usr/bin/env node
/**
 * llama.cpp 参数自动寻优脚本（升级运行时/更换模型后一键复测）。
 *
 * 用法：
 *   node scripts/auto-tune.mjs                    # 只测速出报告，不改配置
 *   node scripts/auto-tune.mjs --apply            # 测速后备份 dsh-npu.json 并写入最优 preset
 *   node scripts/auto-tune.mjs --slot chat-llamacpp --margin-mb 1280
 *   node scripts/auto-tune.mjs --test-ngram       # 额外对比 draft-mtp 与 ngram-cache（SSD 查找表）
 *   node scripts/auto-tune.mjs --dry-run          # 只打印将要测试的候选参数，不启进程
 *
 * 策略（分阶段坐标下降，比全网格快很多）：
 *   1. n-cpu-moe：从 GGUF 真实张量估算值附近起步，向下探测至显存安全余量（默认 1280 MiB）
 *   2. batch-size / ubatch-size：对比 512 / 1024 / 2048（保留显存安全余量）
 *   3. threads / threads-batch：对比物理核数的 50% / 75% / 100%
 *   4. spec-draft-n-max（挂有 MTP 时）：对比 1 / 2 / 3（可选额外对比 ngram-cache）
 */
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { readGgufLimits, readGgufTensorBreakdown } from '../lib/gguf-meta.mjs'
import { planMoeOffload } from '../lib/moe-plan.mjs'

const DEFAULT_CONFIG = path.join(os.homedir(), '.dsh', 'dsh-npu.json')

const LLAMA_PROFILE_META = Object.freeze({
  speed: { label: '速度最快', decodeW: 0.80, prefillW: 0.20, defaultMarginMB: 768 },
  balanced: { label: '能力均衡', decodeW: 0.65, prefillW: 0.35, defaultMarginMB: 1280 },
  quality: { label: '质量最优', decodeW: 0.60, prefillW: 0.40, defaultMarginMB: 1280 },
  longctx: { label: '长上下文', decodeW: 0.40, prefillW: 0.60, defaultMarginMB: 1536 },
  custom: { label: '当前配置', decodeW: 0.60, prefillW: 0.40, defaultMarginMB: 1280 },
})

function parseArgs(argv) {
  const opts = {
    config: DEFAULT_CONFIG,
    slotId: 'chat-llamacpp',
    profile: 'balanced',
    useFit: true,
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

function detectLlamaFitSupport(exe) {
  try {
    const r = spawnSync(exe, ['--help'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const txt = `${r.stdout || ''}\n${r.stderr || ''}`
    return { fit: /--fit\b/.test(txt), fitTarget: /--fit-target\b/.test(txt), fitCtx: /--fit-ctx\b/.test(txt) }
  } catch { return { fit: false, fitTarget: false, fitCtx: false } }
}

function scoreLlamaResult(profile, avgDecode, prefillTps, params) {
  const meta = LLAMA_PROFILE_META[profile] || LLAMA_PROFILE_META.balanced
  let s = (avgDecode / 50) * meta.decodeW + ((prefillTps || 0) / 400) * meta.prefillW
  if (profile === 'quality') {
    if (params.cacheTypeK === 'f16' && params.cacheTypeV === 'f16') s += 0.35
    else if (params.cacheTypeK === 'q8_0' && params.cacheTypeV === 'q8_0') s += 0.12
  }
  return Math.round(s * 1000) / 1000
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
  const preset = slot.preset || {}
  const ctx = opts.effectiveCtx || Number(preset['ctx-size'] || slot.contextWindow) || 8192
  const ngl = opts.cpuOnly ? '0' : 'all'
  const ctk = params.cacheTypeK || preset['cache-type-k'] || 'q8_0'
  const ctv = params.cacheTypeV || preset['cache-type-v'] || 'q8_0'
  const args = [
    '-m', slot.model,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-c', String(ctx),
    '-ngl', ngl,
    '-ctk', String(ctk),
    '-ctv', String(ctv),
    '-fa', String(preset['flash-attn'] || 'on'),
    '--parallel', String(params.parallel ?? 1),
    '--batch-size', String(params.batchSize),
    '--ubatch-size', String(params.ubatchSize),
    '--no-webui',
  ]
  if (preset['kv-unified'] === 'true') args.push('--kv-unified')
  if (preset['swa-full'] === 'true') args.push('--swa-full')
  if (preset['rope-scaling']) args.push('--rope-scaling', String(preset['rope-scaling']))
  if (!opts.cpuOnly && opts.device) args.push('-dev', opts.device)
  if (!opts.cpuOnly && opts.nativeFit && opts.nativeFit.fit) {
    args.push('--fit', 'on')
    if (opts.nativeFit.fitTarget && opts.marginMB > 0) args.push('--fit-target', String(opts.marginMB))
    if (opts.nativeFit.fitCtx && opts.effectiveCtx > 0) args.push('--fit-ctx', String(opts.effectiveCtx))
  }
  if (params.nCpuMoe != null) args.push('--n-cpu-moe', String(params.nCpuMoe))
  if (params.threads != null) args.push('--threads', String(params.threads))
  if (params.threadsBatch != null) args.push('--threads-batch', String(params.threadsBatch))
  if (params.specMode === 'ngram-cache') {
    const dir = opts.effectiveNgramDir || opts.ngramDir || path.join(opts.configDataRoot || path.dirname(opts.config), '.cache', 'ngram')
    fs.mkdirSync(dir, { recursive: true })
    args.push('--spec-type', 'ngram-cache')
    args.push('--lookup-cache-static', path.join(dir, `${slot.id}.static.bin`))
    args.push('--lookup-cache-dynamic', path.join(dir, `${slot.id}.dynamic.bin`))
  } else if (opts.useMtp && slot.mtp && fs.existsSync(slot.mtp)) {
    args.push('--model-draft', slot.mtp, '--spec-type', 'draft-mtp')
    if (params.specDraftNMax != null) args.push('--spec-draft-n-max', String(params.specDraftNMax))
  }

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
      max_tokens: 16,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: false },
    })
    const gpuIdle = opts.trackNvidia ? queryNvidia() : null
    const think = await runPrompt(port, {
      model: slot.alias || 'chat',
      messages: [{ role: 'user', content: '9.11和9.9哪个大？请逐步推导后回答。' }],
      max_tokens: opts.maxTokens,
      temperature: 0,
      seed: 42,
      chat_template_kwargs: { enable_thinking: true },
    })
    const direct = await runPrompt(port, {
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
    const avgDecode = Math.round(((think.decodeTps + direct.decodeTps) / 2) * 100) / 100
    const score = scoreLlamaResult(opts.profile, avgDecode, prefill.prefillTps || 0, params)
    return {
      ok: true,
      params,
      loadMs,
      vramUsedMB,
      vramFreeMB: Number.isFinite(vramFreeMB) ? vramFreeMB : null,
      thinkDecodeTps: Math.round(think.decodeTps * 100) / 100,
      directDecodeTps: Math.round(direct.decodeTps * 100) / 100,
      avgDecodeTps: avgDecode,
      prefillTps: Math.round(prefill.prefillTps * 100) / 100,
      prefillN: prefill.prefillN,
      draftPct: direct.draftPct,
      hasReasoning: think.hasReasoning,
      score,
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

function fmtRow(r) {
  const p = r.params
  const kvTag = `${p.cacheTypeK || 'q8_0'}/${p.cacheTypeV || 'q8_0'}`
  const tag = `nc=${p.nCpuMoe ?? 'auto'} b=${p.batchSize}/${p.ubatchSize} kv=${kvTag} t=${p.threads ?? 'a'}/${p.threadsBatch ?? 'a'} `
    + (p.specMode === 'ngram-cache' ? 'ngram' : (p.specMode === 'none' ? 'mtp=off' : `mtp=${p.specDraftNMax ?? 'def'}`))
  if (!r.ok) return `| \`${tag}\` | FAIL | - | - | - | - | ${r.error.replace(/\|/g, '/').slice(0, 60)} |`
  return `| \`${tag}\` | ${r.score} | **${r.avgDecodeTps}** (${r.thinkDecodeTps}/${r.directDecodeTps}) | **${r.prefillTps}** | ${r.draftPct == null ? '-' : r.draftPct + '%'} | ${r.vramUsedMB} / ${r.vramFreeMB} MiB | ok |`
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const cfg = JSON.parse(fs.readFileSync(opts.config, 'utf8'))
  const slot = (cfg.slots || []).find((s) => s && s.id === opts.slotId)
  if (!slot) throw new Error(`找不到槽位 ${opts.slotId}`)
  const effectiveBackend = (slot.backend && slot.backend !== 'llamacpp')
    ? slot.backend
    : (String(cfg.backendPref || '').startsWith('llamacpp-')
      ? cfg.backendPref
      : (Object.keys(cfg.runtimePaths || {}).find((k) => k.startsWith('llamacpp-') && cfg.runtimePaths[k] && fs.existsSync(cfg.runtimePaths[k])) || 'llamacpp-cuda'))
  const exe = opts.exe || (cfg.runtimePaths && (cfg.runtimePaths[effectiveBackend] || cfg.runtimePaths[slot.backend] || cfg.runtimePaths['llamacpp-cuda'])) || cfg.llamaExe
  if (!exe || !fs.existsSync(exe)) throw new Error(`找不到 llama-server.exe: ${exe}`)
  const presetNgl = slot.preset && slot.preset['n-gpu-layers'] != null ? String(slot.preset['n-gpu-layers']).trim() : ''
  opts.cpuOnly = presetNgl === '0'
  opts.configDataRoot = cfg.dataRoot || ''
  opts.effectiveNgramDir = opts.ngramDir || path.join(cfg.dataRoot || path.dirname(opts.config), '.cache', 'ngram')
  opts.device = String((cfg.deviceBinding && (cfg.deviceBinding[effectiveBackend] || cfg.deviceBinding[slot.backend])) || '').trim()
  const profileMeta = LLAMA_PROFILE_META[opts.profile] || LLAMA_PROFILE_META.balanced
  if (!opts.marginExplicit) opts.marginMB = profileMeta.defaultMarginMB
  opts.trackNvidia = !opts.cpuOnly && effectiveBackend === 'llamacpp-cuda'
  const build = detectLlamaBuild(exe)
  opts.nativeFit = opts.useFit && !opts.cpuOnly ? detectLlamaFitSupport(exe) : { fit: false, fitTarget: false, fitCtx: false }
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
  const extraMB = opts.useMtp ? Math.round(fs.statSync(slot.mtp).size / (1024 * 1024)) : 0
  const limits = readGgufLimits(slot.model) || {}
  const breakdown = readGgufTensorBreakdown(slot.model)
  let ctx = opts.ctx || Number((slot.preset && slot.preset['ctx-size']) || slot.contextWindow) || 8192
  if (opts.profile === 'longctx' && !opts.ctx) {
    const targetLong = limits.contextLength ? Math.min(limits.contextLength, Math.max(ctx, 65536)) : Math.max(ctx, 65536)
    ctx = targetLong
  }
  opts.effectiveCtx = ctx
  if (limits.contextLength && ctx > limits.contextLength) {
    console.warn(`⚠ 警告：目标 ctx=${ctx} 超过模型原生上限 ${limits.contextLength}（需依赖 RoPE/YaRN 外推）。`)
  }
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
  const sp = (slot.preset && typeof slot.preset === 'object') ? slot.preset : {}
  const isCustom = opts.profile === 'custom'
  const userNc = sp['n-cpu-moe'] != null && sp['n-cpu-moe'] !== '' && Number.isFinite(Number(sp['n-cpu-moe'])) ? Number(sp['n-cpu-moe']) : null
  const startNc = (isCustom && userNc != null) ? userNc : (plan && plan.nCpuMoe > 0 ? plan.nCpuMoe : (userNc || null))
  const ncCandidates = startNc != null
    ? (isCustom
      ? [...new Set([startNc, startNc + 1, startNc + 2].filter((n) => n >= 0 && n <= (limits.blockCount || 999)))]
      : [...new Set([startNc + 1, startNc, startNc - 1, startNc - 2].filter((n) => n >= 0 && n <= (limits.blockCount || 999)))])
    : [null]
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
  console.log(`运行时: ${exe} (${build}) | 原生 --fit: ${opts.nativeFit.fit ? '已启用' : '不可用/关闭'}`)
  console.log(`槽位:   ${slot.id} -> ${path.basename(slot.model)} (${modelMB} MiB, MTP=${opts.useMtp ? extraMB + ' MiB' : 'disabled/none'}, ctx=${ctx}${limits.contextLength ? '/' + limits.contextLength : ''})`)
  console.log(`硬件:   CPU ${phys}C/${logical}T | ${opts.cpuOnly ? '设备: CPU (-ngl 0)' : `设备: GPU (${opts.device || '自动'})`} | VRAM ${gpu ? `${gpu.usedMB}/${gpu.totalMB} MiB (free ${gpu.freeMB} MiB)` : 'N/A'}`)
  console.log(`起点:   n-cpu-moe=${startNc} | 安全余量=${opts.marginMB} MiB`)
  if (opts.dryRun) {
    console.log('\n[DRY-RUN] 候选阶段：')
    console.log('1. n-cpu-moe:', ncCandidates.join(', '))
    console.log('2. batch/ubatch:', batchCandidates.map((b) => `${b.batchSize}/${b.ubatchSize}`).join(', '))
    console.log('3. threads/tb:', threadCandidates.map((t) => `${t.threads}/${t.threadsBatch}`).join(', '))
    if (kvCandidates.length) console.log('4. kv-cache:', kvCandidates.map((k) => `${k.cacheTypeK}/${k.cacheTypeV}`).join(', '))
    console.log(`${kvCandidates.length ? '5' : '4'}. spec-draft-n-max:`, specCandidates.join(', '), opts.testNgram ? '+ ngram-cache' : '')
    return
  }

  if (gpu && gpu.usedMB > 2048) {
    console.warn(`⚠ 警告：当前 GPU 已占用 ${gpu.usedMB} MiB（建议先停止 DSH 里的本地模型再跑寻优，避免显存干扰）。`)
  }

  const maxPrefillTokens = Math.max(256, Math.floor((ctx - 256) * 0.6))
  const effectiveRepeats = Math.max(8, Math.min(opts.prefillRepeats, Math.floor(maxPrefillTokens / 40)))
  const prefillText = buildPrefillText(effectiveRepeats)
  const results = []
  let best = {
    nCpuMoe: startNc,
    parallel: 1,
    batchSize: 2048,
    ubatchSize: 1024,
    cacheTypeK: (slot.preset && slot.preset['cache-type-k']) || 'q8_0',
    cacheTypeV: (slot.preset && slot.preset['cache-type-v']) || 'q8_0',
    threads: Math.max(4, Math.round(phys * 0.75)),
    threadsBatch: phys,
    specDraftNMax: specCandidates[0],
    specMode: opts.useMtp ? 'draft-mtp' : 'none',
  }

  const runStage = async (title, list, applyBest) => {
    console.log(`\n--- ${title} ---`)
    const stageRes = []
    for (const patch of list) {
      const cand = { ...best, ...patch }
      const r = await benchCandidate(exe, slot, cand, opts, prefillText)
      results.push(r)
      stageRes.push(r)
      console.log(fmtRow(r))
    }
    const safe = stageRes.filter((r) => r.ok && (r.vramFreeMB == null || r.vramFreeMB >= opts.marginMB))
    safe.sort((a, b) => b.score - a.score)
    if (safe[0]) applyBest(safe[0].params)
  }

  await runStage('阶段 1：n-cpu-moe', ncCandidates.map((nCpuMoe) => ({ nCpuMoe })), (p) => { best.nCpuMoe = p.nCpuMoe })
  await runStage('阶段 2：batch / ubatch', batchCandidates, (p) => { best.batchSize = p.batchSize; best.ubatchSize = p.ubatchSize })
  await runStage('阶段 3：threads / threads-batch', threadCandidates, (p) => { best.threads = p.threads; best.threadsBatch = p.threadsBatch })
  if (kvCandidates.length) {
    await runStage('阶段 4：KV 缓存量化', kvCandidates, (p) => { best.cacheTypeK = p.cacheTypeK; best.cacheTypeV = p.cacheTypeV })
  }
  if (opts.useMtp) {
    const specList = specCandidates.map((specDraftNMax) => ({ specMode: 'draft-mtp', specDraftNMax }))
    if (opts.testNgram) specList.push({ specMode: 'ngram-cache', specDraftNMax: null })
    await runStage(`阶段 ${kvCandidates.length ? 5 : 4}：投机解码`, specList, (p) => { best.specMode = p.specMode; best.specDraftNMax = p.specDraftNMax })
  }

  const safeAll = results.filter((r) => r.ok && (r.vramFreeMB == null || r.vramFreeMB >= opts.marginMB)).sort((a, b) => b.score - a.score)
  const winner = safeAll[0]
  const reportDir = path.join(cfg.dataRoot || path.dirname(opts.config), '.cache')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportFile = path.join(reportDir, `tune-${build}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(reportFile, JSON.stringify({ build, slotId: slot.id, opts, winner, results }, null, 2) + '\n', 'utf8')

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
  console.log(fmtRow(winner))
  console.log(`完整报告已写入：${reportFile}`)

  if (opts.apply) {
    const bak = `${opts.config}.bak-autotune-${Date.now()}`
    fs.copyFileSync(opts.config, bak)
    const freshCfg = JSON.parse(fs.readFileSync(opts.config, 'utf8'))
    const freshSlot = (freshCfg.slots || []).find((s) => s && s.id === slot.id)
    if (!freshSlot) throw new Error(`写回配置时未找到槽位 ${slot.id}`)
    const nextPreset = { ...(freshSlot.preset || {}) }
    nextPreset['ctx-size'] = String(ctx)
    nextPreset.parallel = String(winner.params.parallel ?? 1)
    nextPreset['batch-size'] = String(winner.params.batchSize)
    nextPreset['ubatch-size'] = String(winner.params.ubatchSize)
    if (opts.tuneKv || winner.params.cacheTypeK) nextPreset['cache-type-k'] = String(winner.params.cacheTypeK || 'q8_0')
    if (opts.tuneKv || winner.params.cacheTypeV) nextPreset['cache-type-v'] = String(winner.params.cacheTypeV || 'q8_0')
    if (winner.params.nCpuMoe != null) nextPreset['n-cpu-moe'] = String(winner.params.nCpuMoe)
    if (winner.params.threads != null) nextPreset.threads = String(winner.params.threads)
    if (winner.params.threadsBatch != null) nextPreset['threads-batch'] = String(winner.params.threadsBatch)
    if (winner.params.specMode === 'ngram-cache') {
      const dir = opts.effectiveNgramDir
      nextPreset['spec-type'] = 'ngram-cache'
      nextPreset['lookup-cache-static'] = path.join(dir, `${freshSlot.id}.static.bin`)
      nextPreset['lookup-cache-dynamic'] = path.join(dir, `${freshSlot.id}.dynamic.bin`)
      delete nextPreset['spec-draft-n-max']
    } else if (winner.params.specDraftNMax != null) {
      nextPreset['spec-type'] = 'draft-mtp'
      nextPreset['spec-draft-n-max'] = String(winner.params.specDraftNMax)
      delete nextPreset['lookup-cache-static']
      delete nextPreset['lookup-cache-dynamic']
    }
    freshSlot.preset = nextPreset
    const tmpCfg = `${opts.config}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmpCfg, JSON.stringify(freshCfg, null, 2) + '\n', 'utf8')
    fs.renameSync(tmpCfg, opts.config)
    console.log(`已备份至 ${bak} 并更新 ${opts.config}（重启 DSH 或重新加载模型生效）。`)
  }
}

main().catch((e) => {
  console.error('auto-tune 失败：', (e && e.message) || e)
  process.exit(1)
})
