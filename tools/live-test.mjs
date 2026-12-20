/**
 * 真机联调：用插件自己的运行时管理器拉起 llama.cpp，跑一次真翻译。
 *
 *   node tools/live-test.mjs vulkan
 *   node tools/live-test.mjs rocm
 *
 * 做的事：
 *   1. ensureRuntime() 下载 + 校验 + 解压（只用插件自己的代码，不装外部东西）
 *   2. 以子进程启动 llama-server，让 -hf 自己把 GGUF 拉下来（模拟插件内的模型供给）
 *   3. 等 /health，发一条真翻译请求，量首字与总耗时
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureRuntime } from '../lib/runtimes.mjs'

const ROOT = process.env.DSH_NPU_DATA || 'D:\\dsh-npu-data'
const RT_ROOT = path.join(ROOT, 'runtimes')
const LOG_DIR = path.join(ROOT, 'logs')
const PORT = Number(process.env.LIVE_PORT || 18099)
const MODEL = process.env.LIVE_MODEL || 'D:\\dsh-npu-data\\models\\Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'
const which = (process.argv[2] || 'vulkan').toLowerCase()
const id = which === 'rocm' ? 'llamacpp-rocm' : which === 'cuda' ? 'llamacpp-cuda' : 'llamacpp-vulkan'

const t0 = Date.now()
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.mkdirSync(LOG_DIR, { recursive: true })

async function main() {
  say('运行时根目录:', RT_ROOT)
  let exe
  try {
    const r = await ensureRuntime(id, {
      root: RT_ROOT,
      log: (m) => say(m),
      onProgress: (() => {
        let last = -1
        return (got, total) => {
          const bucket = Math.floor(got / (10 * 1048576))
          if (bucket === last) return
          last = bucket
          say(`下载 ${(got / 1048576).toFixed(0)}/${total ? (total / 1048576).toFixed(0) : '?'} MB`)
        }
      })(),
    })
    exe = r.exe
    say('可执行文件:', exe, r.downloaded ? '(刚下载)' : '(已存在)')
  } catch (e) {
    say('✗ 运行时准备失败：', e.message)
    process.exit(2)
  }

  // 先看这个构建能不能认到设备
  await runOnce(exe, ['--list-devices'], 30000).then((out) => say('设备列表:\n' + out.trim()))

  const logFile = path.join(LOG_DIR, `${id}-${Date.now()}.log`)
  const fd = fs.openSync(logFile, 'a')
  say('启动 llama-server，日志:', logFile)
  // 本地 gguf 用 -m；给的是 repo 名就用 -hf（需要能连上 HF，国内一般要走镜像自己下）
  const isPath = /\.gguf$/i.test(MODEL) || fs.existsSync(MODEL)
  const modelArgs = isPath ? ['-m', MODEL] : ['-hf', MODEL]
  const args = [
    ...modelArgs,
    '--host', '127.0.0.1',
    '--port', String(PORT),
    '-c', '4096',
    '-ngl', 'all',
    '--no-webui',
  ]
  say('参数:', args.join(' '))

  const proc = spawn(exe, args, {
    cwd: path.dirname(exe),
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  })
  say('pid =', proc.pid)

  let exited = null
  proc.on('exit', (code) => { exited = code; say('进程退出 code=', code) })

  const healthy = await waitHealth(600000, () => exited)
  if (!healthy) {
    say('✗ 健康探测失败')
    dumpTail(logFile)
    try { proc.kill() } catch { /* ignore */ }
    process.exit(3)
  }
  say('✓ 服务就绪')

  const models = await fetch(`http://127.0.0.1:${PORT}/v1/models`).then((r) => r.json()).catch((e) => ({ error: String(e) }))
  say('模型:', JSON.stringify(models).slice(0, 300))

  // 真翻译
  const text = 'Uploaded: 13 hours, 14 minutes ago (2026-10-24 00:40:33). Please try again in 30 seconds.'
  say('原文:', text)
  const tStart = Date.now()
  let firstByte = 0
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: (models.data && models.data[0] && models.data[0].id) || MODEL,
      messages: [
        { role: 'system', content: '你是翻译引擎。把用户给的内容翻译成简体中文，只输出译文，不要解释。' },
        { role: 'user', content: text },
      ],
      stream: true,
      max_tokens: 200,
      temperature: 0.1,
    }),
  })
  if (!res.ok) {
    say('✗ 请求失败 HTTP', res.status, (await res.text()).slice(0, 200))
    proc.kill(); process.exit(4)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let outText = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!firstByte) { firstByte = Date.now(); say('首字延迟', firstByte - tStart, 'ms') }
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      try {
        const j = JSON.parse(payload)
        const d = j.choices && j.choices[0] && j.choices[0].delta
        if (d && d.content) outText += d.content
      } catch { /* ignore */ }
    }
  }
  const total = Date.now() - tStart
  say('译文:', outText.trim())
  say(`总耗时 ${total} ms（首字 ${firstByte ? firstByte - tStart : '?'} ms）`)

  // 数字/日期保真检查
  const checks = [
    ['日期 2026-10-24', /2026-10-24/.test(outText)],
    ['时间 00:40:33', /00:40:33/.test(outText)],
    ['13 小时', /13\s*小时/.test(outText)],
    ['30 秒', /30\s*秒/.test(outText)],
  ]
  for (const [name, ok] of checks) say(ok ? '✓' : '✗', name)

  try { proc.kill() } catch { /* ignore */ }
  say('完成')
  process.exit(0)
}

function runOnce(exe, args, ms) {
  return new Promise((resolve) => {
    let out = ''
    const p = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true })
    const timer = setTimeout(() => { try { p.kill() } catch { /* ignore */ } resolve(out) }, ms)
    p.stdout.on('data', (c) => { out += c })
    p.stderr.on('data', (c) => { out += c })
    p.on('exit', () => { clearTimeout(timer); resolve(out) })
    p.on('error', () => { clearTimeout(timer); resolve(out) })
  })
}

async function waitHealth(ms, isDead) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (isDead()) return false
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

function dumpTail(file) {
  try {
    const all = fs.readFileSync(file, 'utf8').split('\n')
    say('日志尾部:\n' + all.slice(-25).join('\n'))
  } catch { /* ignore */ }
}

main().catch((e) => { say('异常:', e && e.stack || e); process.exit(9) })
