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

const DEFAULT_NPU_CFG = path.join(os.homedir(), '.dsh', 'dsh-npu.json')
const DEFAULT_STRATA_CFG = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Strata', 'launch', 'dsh-chat-strata-cuda.json')

function parseArgs(argv) {
  const opts = {
    npuConfig: DEFAULT_NPU_CFG,
    strataConfig: DEFAULT_STRATA_CFG,
    strataConfigExplicit: false,
    slotId: 'chat-strata-cuda',
    marginMB: 1024,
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
    else if (a === '--include-spec0') opts.includeSpec0 = true
    else if (a === '--ctx' && argv[i + 1]) opts.ctx = Math.max(512, Number(argv[++i]) || 0)
    else if (a === '--config' && argv[i + 1]) opts.npuConfig = argv[++i]
    else if (a === '--strata-config' && argv[i + 1]) { opts.strataConfig = argv[++i]; opts.strataConfigExplicit = true }
    else if (a === '--slot' && argv[i + 1]) opts.slotId = argv[++i]
    else if (a === '--margin-mb' && argv[i + 1]) opts.marginMB = Math.max(256, Number(argv[++i]) || 1024)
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

function replaceFlag(args, flag, value) {
  const out = Array.isArray(args) ? args.slice() : []
  const i = out.indexOf(flag)
  if (i >= 0 && i + 1 < out.length) out[i + 1] = String(value)
  else out.push(flag, String(value))
  return out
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

async function benchCase(ctrl, base, dataRoot, c, opts, prefillText, tmpDir) {
  const port = await freePort()
  const cfgPath = path.join(tmpDir, `strata-${c.label}.json`)
  const logPath = path.join(tmpDir, `strata-${c.label}.engine.log`)
  try { fs.rmSync(logPath, { force: true }) } catch { /* ignore */ }
  const cfg = structuredClone(base)
  cfg.port = port
  cfg.log = logPath
  cfg.qwen4_mtp_spec = c.spec
  cfg.args = replaceFlag(replaceFlag(cfg.args, '--kv', c.kv), '--spec', c.spec)
  if (opts.effectiveCtx) cfg.args = replaceFlag(cfg.args, '--ctx', opts.effectiveCtx)
  if (cfg.args_written) cfg.args_written = cfg.args.slice()
  if (cfg.args_derived) cfg.args_derived = cfg.args.slice()
  cfg.env = { ...(cfg.env || {}), STRATA_ADAPT_OVERLAP: c.overlap }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')

  const proc = spawn(ctrl.python, [
    '-m', 'serve.server', '--engine', 'strata',
    '--config', cfgPath, '--host', '127.0.0.1', '--port', String(port),
    '--parallel', String(c.parallel), '--shutdown-timeout', '10.0',
  ], {
    cwd: ctrl.cwd,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      STRATA_DATA_DIR: path.join(dataRoot, 'runtimes', 'Strata'),
      STRATA_COMPONENTS_DIR: path.join(dataRoot, 'runtimes', 'Strata', 'components'),
      ...((cfg.backend === 'hip' || String(opts.slotId || '').includes('hip'))
        ? { HIP_VISIBLE_DEVICES: String(cfg.gpu ?? 0) }
        : { CUDA_VISIBLE_DEVICES: String(cfg.gpu ?? 0) }),
    },
  })
  let errTail = ''
  proc.stderr.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-800) })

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
    const score = Math.round(((avgDecode / 120) * 0.7 + ((sPrefill.prefillTps || 0) / 900) * 0.3) * 1000) / 1000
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
    return { ok: false, label: c.label, params: c, error: String((e && e.message) || e), errTail: errTail.slice(-300) }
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
    const localBase = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const cands = [
      npu.strataDataDir ? path.join(npu.strataDataDir, 'launch', `dsh-${opts.slotId}.json`) : '',
      path.join(dataRoot, 'runtimes', 'Strata', 'launch', `dsh-${opts.slotId}.json`),
      path.join(localBase, 'Strata', 'launch', `dsh-${opts.slotId}.json`),
      npu.strataDataDir ? path.join(npu.strataDataDir, 'launch', 'dsh-chat-strata.json') : '',
      path.join(dataRoot, 'runtimes', 'Strata', 'launch', 'dsh-chat-strata.json'),
      path.join(localBase, 'Strata', 'launch', 'dsh-chat-strata.json'),
    ].filter(Boolean)
    const found = cands.find((p) => { try { return fs.existsSync(p) } catch { return false } })
    opts.strataConfig = found || cands[1] || cands[2] || DEFAULT_STRATA_CFG
  }
  if (!fs.existsSync(opts.strataConfig)) throw new Error(`找不到 Strata run config: ${opts.strataConfig}`)
  const base = JSON.parse(fs.readFileSync(opts.strataConfig, 'utf8'))
  const slot = (npu.slots || []).find((s) => s && s.id === opts.slotId) || null
  const pub = slot ? publicSlot(slot) : null
  const modelCtxMax = (pub && pub.modelLimits && pub.modelLimits.contextLength) || null
  const hasMtp = slot ? (!slot.disableMtp && Boolean(pub && pub.availableMtp)) : true
  const baseCtx = opts.ctx || Number((slot && slot.preset && slot.preset['ctx-size']) || (slot && slot.contextWindow)) || 0
  if (baseCtx) opts.effectiveCtx = baseCtx
  if (modelCtxMax && baseCtx && baseCtx > modelCtxMax) {
    console.warn(`⚠ 警告：目标 ctx=${baseCtx} 超过模型原生上限 ${modelCtxMax}。`)
  }
  const gpu = queryGpu()
  const candidates = hasMtp
    ? [
      ...(opts.includeSpec0 ? [{ label: 'p1_int8_spec0_ov1', parallel: 1, kv: 'int8', spec: 0, overlap: '1' }] : []),
      { label: 'p1_int8_spec2_ov0', parallel: 1, kv: 'int8', spec: 2, overlap: '0' },
      { label: 'p1_int8_spec2_ov1', parallel: 1, kv: 'int8', spec: 2, overlap: '1' },
      { label: 'p1_int8_spec3_ov1', parallel: 1, kv: 'int8', spec: 3, overlap: '1' },
      { label: 'p1_int8_spec4_ov1', parallel: 1, kv: 'int8', spec: 4, overlap: '1' },
      { label: 'p1_k8v4_spec3_ov1', parallel: 1, kv: 'k8v4', spec: 3, overlap: '1' },
    ]
    : [
      { label: 'p1_int8_spec0_ov0', parallel: 1, kv: 'int8', spec: 0, overlap: '0' },
      { label: 'p1_int8_spec0_ov1', parallel: 1, kv: 'int8', spec: 0, overlap: '1' },
      { label: 'p1_k8v4_spec0_ov1', parallel: 1, kv: 'k8v4', spec: 0, overlap: '1' },
    ]

  console.log('=== Strata 参数自动寻优 ===')
  console.log(`Control: ${ctrl.cwd}`)
  console.log(`Config:  ${opts.strataConfig}`)
  console.log(`Model:   ${slot ? path.basename(slot.model || '') : base.model_name || '-'} | ctx=${baseCtx || '默认'}${modelCtxMax ? '/' + modelCtxMax : ''} | MTP=${hasMtp ? 'enabled' : 'disabled/none'}`)
  console.log(`GPU:     ${gpu ? `${gpu.used}/${gpu.total} MiB (free ${gpu.free} MiB)` : 'N/A'} | 安全余量: ${opts.marginMB} MiB`)
  if (opts.dryRun) {
    console.log('\n[DRY-RUN] 候选参数：')
    for (const c of candidates) console.log(`  - ${c.label}: parallel=${c.parallel} kv=${c.kv} spec=${c.spec} STRATA_ADAPT_OVERLAP=${c.overlap}`)
    return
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
      const r = await benchCase(ctrl, base, dataRoot, c, opts, prefillText, tmpDir)
      results.push(r)
      if (!r.ok) console.log(`| \`${r.label}\` | FAIL | - | - | - | ${r.error} |`)
      else console.log(`| \`${r.label}\` | ${r.score} | **${r.avgDecode}** (${r.thinkDecode}/${r.directDecode}) | **${r.prefillTps}** | ${r.expertHit ?? '-'}% | ${r.vramFreeLog ?? '-'} MiB free |`)
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  const safe = results.filter((r) => r.ok && (r.vramFreeLog == null || r.vramFreeLog >= opts.marginMB)).sort((a, b) => b.score - a.score)
  const winner = safe[0]
  const reportDir = path.join(dataRoot, '.cache')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportFile = path.join(reportDir, `tune-strata-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(reportFile, JSON.stringify({ opts, winner, results }, null, 2) + '\n', 'utf8')
  if (!winner) {
    console.log('\n未找到满足显存安全余量的有效配置，报告：', reportFile)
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
      if (opts.effectiveCtx) nextPreset['ctx-size'] = String(opts.effectiveCtx)
      targetSlot.preset = nextPreset
    }
    const tmpNpu = `${opts.npuConfig}.tmp-${process.pid}-${ts}`
    fs.writeFileSync(tmpNpu, JSON.stringify(freshNpu, null, 2) + '\n', 'utf8')
    fs.renameSync(tmpNpu, opts.npuConfig)
    freshBase.qwen4_mtp_spec = winner.params.spec
    freshBase.args = replaceFlag(replaceFlag(freshBase.args, '--kv', winner.params.kv), '--spec', winner.params.spec)
    if (opts.effectiveCtx) freshBase.args = replaceFlag(freshBase.args, '--ctx', opts.effectiveCtx)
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
