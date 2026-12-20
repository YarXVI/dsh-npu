/**
 * 真机验证「后端回退链」：
 *   探测硬件 → 排链 → 逐个查设备 → 选出真正能用显卡的那个 → 起服务 → 跑一次翻译
 *
 *   node tools/live-fallback.mjs
 *
 * 两个运行时都已经下好了（Vulkan 35MB / ROCm 252MB），所以这一步不联网。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { detectHardware } from '../lib/detect.mjs'
import { planBackends, describePlan } from '../lib/policy.mjs'
import { pickBackend } from '../lib/select.mjs'
import { scanMods, findModel } from '../lib/mods.mjs'

const ROOT = process.env.DSH_NPU_DATA || 'D:\\dsh-npu-data'
const PORT = Number(process.env.LIVE_PORT || 18099)
const MODS = path.join(ROOT, 'mods')

const t0 = Date.now()
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

async function main() {
  const hw = await detectHardware()
  say('显卡:', hw.gpus.filter((g) => !g.virtual).map((g) => `${g.name}(${g.vendor})`).join(', ') || '无')
  say('NPU :', hw.npus.map((n) => `${n.name}(${n.vendor})`).join(', ') || '无')

  // 模型：不预装，全部来自用户放进去的 mods 目录
  const models = scanMods(MODS)
  say(`mods 目录: ${MODS}  找到 ${models.length} 个模型`)
  for (const m of models) {
    say(`  - ${m.file}  ${m.sizeMB} MB${m.quant ? '  ' + m.quant : ''}${m.params ? '  ' + m.params : ''}`)
  }
  const want = process.env.LIVE_MODEL
  const picked = want ? findModel(models, want) : models[0]
  if (!picked) {
    say('✗ mods 里没有可用的 .gguf，请先放一个进去')
    process.exit(2)
  }
  const MODEL = picked.path
  say('选用模型:', picked.file)

  const plan = planBackends(hw)
  say('后端链:', describePlan(plan))

  const { chosen, exe, skipped, devices } = await pickBackend(plan, {
    root: path.join(ROOT, 'runtimes'),
    log: (m) => say(m),
  })

  for (const s of skipped) say('  跳过', s.id, '—', s.reason)
  if (!chosen) { say('✗ 没有可用后端'); process.exit(2) }
  say(`✓ 选中 ${chosen.label}（${chosen.reason}）`)
  say('  设备:', devices.join(' / ') || '(不适用)')

  // 用它真跑一次
  const logFile = path.join(ROOT, 'logs', `fallback-${Date.now()}.log`)
  const fd = fs.openSync(logFile, 'a')
  const proc = spawn(exe, ['-m', MODEL, '--host', '127.0.0.1', '--port', String(PORT),
    '-c', '4096', '-ngl', 'all', '--no-webui'], {
    cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', fd, fd],
  })
  say('启动 pid =', proc.pid)

  const ok = await waitHealth(120000)
  if (!ok) { say('✗ 健康探测失败，日志：', logFile); try { proc.kill() } catch { /* ignore */ } ; process.exit(3) }
  say('✓ 服务就绪')

  const text = 'Uploaded: 13 hours, 14 minutes ago (2026-10-24 00:40:33). Please try again in 30 seconds.'
  const started = Date.now()
  let first = 0
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: path.basename(MODEL),
      messages: [
        { role: 'system', content: '把用户输入翻译成简体中文，只输出译文。' },
        { role: 'user', content: text },
      ],
      stream: true, max_tokens: 200, temperature: 0.1,
    }),
  })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = '', out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!first) { first = Date.now(); say('首字', first - started, 'ms') }
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line.startsWith('data:')) continue
      const p = line.slice(5).trim()
      if (p === '[DONE]') continue
      try {
        const j = JSON.parse(p)
        const d = j.choices && j.choices[0] && j.choices[0].delta
        if (d && d.content) out += d.content
      } catch { /* ignore */ }
    }
  }
  say('译文:', out.trim())
  say(`总耗时 ${Date.now() - started} ms`)

  try { proc.kill() } catch { /* ignore */ }
  say('完成')
  process.exit(0)
}

async function waitHealth(ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return true
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 800))
  }
  return false
}

main().catch((e) => { say('异常:', e && e.stack || e); process.exit(9) })
