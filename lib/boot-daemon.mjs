#!/usr/bin/env node
/**
 * 开机自启动守护进程（无头宿主）。
 *
 * 由当前用户 Windows 登录启动项运行：
 *   node.exe <plugin>/lib/boot-daemon.mjs --config <dsh-npu.json> [--koffi <koffi 路径>]
 *
 * 它复用 index.js 的完整插件装配（supervisor / provider / panel API）：
 *   - 不需要 DSH 进程；supervisor 自己创建 Job Object（koffi 可用时），所以退出时仍会回收引擎；
 *   - 有 DSH 时由 DSH 插件检查 /npu/boot/info 并改用面板代理与模型入口，不重复拉引擎；
 *   - 读到配置 bootAutostart !== true 时什么都不做，直接退出（关闭后即使计划任务被手工触发也不启动）。
 */
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config' || a === '-c') { out.config = argv[++i]; continue }
    if (a === '--koffi' || a === '-k') { out.koffi = argv[++i]; continue }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const configFile = path.resolve(args.config || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'dsh-npu.json'))
let logFile = path.join(path.dirname(configFile), 'dsh-npu-boot.log')
const MAX_BOOT_LOG_BYTES = 2 * 1024 * 1024
let writtenBootBytes = 0
try {
  if (fs.existsSync(logFile)) {
    const st = fs.statSync(logFile)
    if (st.size > MAX_BOOT_LOG_BYTES) {
      try {
        fs.renameSync(logFile, logFile + '.1')
      } catch {
        try { fs.copyFileSync(logFile, logFile + '.1'); fs.truncateSync(logFile, 0) } catch { /* ignore */ }
      }
    } else {
      writtenBootBytes = st.size
    }
  }
} catch { /* ignore */ }
function logLine(level, values) {
  const line = '[' + new Date().toISOString() + '] [' + level + '] ' + values.map((v) => {
    if (v instanceof Error) return v.stack || v.message
    if (typeof v === 'string') return v
    try { return JSON.stringify(v) } catch { return String(v) }
  }).join(' ') + '\n'
  const byteLen = Buffer.byteLength(line, 'utf8')
  if (writtenBootBytes + byteLen > MAX_BOOT_LOG_BYTES) {
    try {
      fs.renameSync(logFile, logFile + '.1')
      writtenBootBytes = 0
    } catch {
      try {
        fs.copyFileSync(logFile, logFile + '.1')
        fs.truncateSync(logFile, 0)
        writtenBootBytes = 0
      } catch { /* ignore */ }
    }
  }
  writtenBootBytes += byteLen
  try { fs.appendFileSync(logFile, line) } catch { /* ignore */ }
}

let raw
try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')) } catch (e) {
  logLine('error', ['无法读取配置 ' + configFile + '：' + (e && e.message)])
  process.exit(2)
}
if (raw.bootAutostart !== true) {
  logLine('info', ['bootAutostart 未开启，不启动；配置：' + configFile])
  process.exit(0)
}
const port = Number(raw.frontPort)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  logLine('error', ['开机自启动需要固定端口（frontPort 1–65535）；当前为 ' + String(raw.frontPort)])
  process.exit(2)
}

function portFree(host) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', (err) => {
      try { s.close() } catch { /* ignore */ }
      if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) return resolve(false)
      if (err && err.code === 'EADDRNOTAVAIL') return resolve(true)
      resolve(false)
    })
    s.once('listening', () => s.close(() => resolve(true)))
    try { s.listen(port, host) } catch { resolve(false) }
  })
}
const bindHost = String(raw.bindHost || '127.0.0.1')
const bareBind = bindHost.replace(/^\[|\]$/g, '').toLowerCase()
const probeHost = (bareBind === '::1' || bareBind === '0:0:0:0:0:0:0:1') ? '[::1]' : '127.0.0.1'
const apiToken = String(raw.apiToken || '')
const authHeaders = apiToken ? { authorization: 'Bearer ' + apiToken } : undefined
// 已有 boot-daemon 在配置端口运行时不再启动第二份（例如登录项与 DSH 退出交接重叠）。
try {
  const resp = await fetch(`http://${probeHost}:${port}/npu/boot/info`, {
    ...(authHeaders ? { headers: authHeaders } : {}),
    signal: AbortSignal.timeout(400),
  })
  if (resp.ok) {
    const info = await resp.json()
    if (info && info.bootHost === true) {
      logLine('info', ['已有 boot-daemon 在端口 ' + port + ' 运行（pid ' + (info.pid || '?') + '），本次不重复启动。'])
      process.exit(0)
    }
  }
} catch { /* 尚未有服务 */ }
// 刚由 DSH 退出交接过来时端口可能还在释放中；等最多 10 秒再判定占用。
const freeCheckHost = probeHost.replace(/^\[|\]$/g, '')
let free = false
for (let i = 0; i < 40; i++) {
  free = await portFree(freeCheckHost)
  if (free) break
  await new Promise((r) => setTimeout(r, 250))
}
if (!free) {
  logLine('error', ['端口 ' + port + ' 在等待 10 秒后仍被占用（可能 DSH 或另一个服务在跑），本次不启动。'])
  process.exit(1)
}

// 日志文件在配置目录下（带固定名字，开机后可以查看）；同步 append 避免 Windows 下轮转 EBUSY。

const disposers = []
async function cleanup(timeoutMs = 3000) {
  const tasks = []
  while (disposers.length) {
    const fn = disposers.pop()
    tasks.push(Promise.resolve().then(() => fn()).catch((e) => {
      logLine('warn', ['清理失败：' + ((e && e.message) || e)])
    }))
  }
  if (!tasks.length) return
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs)
      if (typeof t.unref === 'function') t.unref()
    }),
  ])
}

let closing = false
async function shutdown(reason) {
  if (closing) return
  closing = true
  logLine('info', ['收到退出信号：' + reason + '；正在停止引擎与监听。'])
  await cleanup(3000)
  process.exit(0)
}

process.on('SIGINT', () => { shutdown('SIGINT') })
process.on('SIGTERM', () => { shutdown('SIGTERM') })
process.on('SIGBREAK', () => { shutdown('SIGBREAK') })

const logger = {
  info: (...v) => logLine('info', v),
  warn: (...v) => logLine('warn', v),
  error: (...v) => logLine('error', v),
}
const ctx = {
  logger,
  effect(fn) {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    return d
  },
  inject() { /* 无 DSH 服务可注入：webServer / tools / agent 均不启用 */ },
  provide() {},
  on() { return () => {} },
  get() { return null },
  llm: { registerAdapter() { return () => {} } },
}

try {
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
  mod.apply(ctx, { configFile, bootHost: true, ...(args.koffi ? { koffiPath: args.koffi } : {}) })
  // 等监听就绪（startAll 内的 sup.start 是异步的）；就绪后用内网 /npu/boot/info 确认端口没被回退。
  let info = null
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 250))
    try {
      const resp = await fetch(`http://${probeHost}:${port}/npu/boot/info`, {
        ...(authHeaders ? { headers: authHeaders } : {}),
        signal: AbortSignal.timeout(500),
      })
      if (resp.ok) { info = await resp.json(); break }
    } catch { /* 尚未监听 */ }
  }
  if (!info || info.bootHost !== true || Number(info.port) !== port || Number(info.pid) !== process.pid) {
    // 必须是我们自己的 pid：端口被另一个 boot-daemon 占了时，/npu/boot/info 会回别人的信息，
    // 只看 bootHost/port 会把重复实例误判为“就绪”。
    logLine('error', ['开机自启动服务未由本进程在配置端口 ' + port + ' 就绪，退出。' + (info ? ' 实际 pid=' + info.pid + ' port=' + info.port : '')])
    await cleanup(3000)
    process.exit(1)
  }
  logLine('info', ['开机自启动服务已就绪：' + info.url + ' pid=' + process.pid])
} catch (e) {
  logLine('error', ['开机自启动服务启动失败：' + ((e && e.stack) || e)])
  await cleanup(3000)
  try { logStream && logStream.end() } catch { /* ignore */ }
  process.exit(1)
}
