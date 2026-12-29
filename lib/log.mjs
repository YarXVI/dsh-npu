/**
 * 统一日志：`<dataRoot>/logs/dsh-npu.log`
 *
 *   - 磁盘：环形上限（默认 2 MB），超过后只保留最新的一半，避免长期运行把盘写满；
 *   - 内存：保留最近 200 行，面板 `GET logs` 直接读内存，不用每次扫文件；
 *   - 任何写盘失败都只降级为内存日志，绝不因为日志把插件弄崩。
 *
 * 用法：`const log = createLogger({ dataRoot }); log('msg'); log.warn('msg')`
 */
import fs from 'node:fs'
import path from 'node:path'
import { logFile } from './paths.mjs'

export const MAX_BYTES = 2 * 1024 * 1024
export const MAX_LINES = 200

const stamp = (d = new Date()) => d.toISOString()

function safeStatSize(file) {
  try { return fs.statSync(file).size } catch { return 0 }
}

export function createLogger(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim()
  const file = opts.file !== undefined
    ? String(opts.file || '')
    : (dataRoot ? logFile(dataRoot) : '')
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_BYTES
  const maxLines = Number(opts.maxLines) > 0 ? Number(opts.maxLines) : MAX_LINES
  const hostLogger = opts.logger || null   // ctx.logger：DSH 控制台
  const now = typeof opts.now === 'function' ? opts.now : () => new Date()

  const memory = []
  let bytes = file ? safeStatSize(file) : 0
  let broken = false
  let consecutiveErrors = 0

  function pushMemory(line) {
    memory.push(line)
    while (memory.length > maxLines) memory.shift()
  }

  function rotateIfNeeded() {
    if (!file || bytes <= maxBytes) return
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    try {
      // 只保留最新的一半；**按字节**切而不是按字符（第三轮 storage：中文日志 1 字符≈3 字节，
      // 旧实现 text.length/keep 以字符计，2.16MB 的日志轮转后仍有 2.15MB，每次写入都再轮转一次）。
      // 切点对齐到 UTF-8 字符边界 + 行边界；写 tmp 再 rename，避免留下半截文件。
      const keep = Math.min(maxBytes, Math.max(1024, Math.floor(maxBytes / 2)))
      const raw = fs.readFileSync(file)
      if (raw.length <= maxBytes) { bytes = raw.length; return }
      let start = Math.max(0, raw.length - keep)
      while (start < raw.length && (raw[start] & 0xc0) === 0x80) start += 1
      const nl = raw.indexOf(0x0a, start)
      const cut = nl >= 0 ? nl + 1 : start
      const body = raw.subarray(cut)
      fs.writeFileSync(tmp, body)
      fs.renameSync(tmp, file)
      bytes = body.length
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
      if (!(e && (e.code === 'EBUSY' || e.code === 'EPERM'))) broken = true
    }
  }

  function write(level, msg) {
    const line = `${stamp(now())} [${level}] ${msg}`
    pushMemory(line)
    if (hostLogger) {
      try {
        const fn = typeof hostLogger[level] === 'function' ? hostLogger[level]
          : (typeof hostLogger.info === 'function' ? hostLogger.info : null)
        if (fn) fn.call(hostLogger, `[npu] ${msg}`)
      } catch { /* 宿主 logger 不可用 */ }
    }
    if (!file || broken) return line
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, line + '\n')
      bytes += Buffer.byteLength(line) + 1
      consecutiveErrors = 0
      rotateIfNeeded()
    } catch (e) {
      if (e && (e.code === 'EBUSY' || e.code === 'EPERM')) {
        consecutiveErrors += 1
        if (consecutiveErrors >= 5) broken = true
      } else {
        broken = true   // 目录只读之类：之后只走内存
      }
    }
    return line
  }

  /** 最近 n 行（默认 200）。内存不够时回读文件尾部。 */
  function lines(n) {
    const want = Math.max(1, Math.min(10000, Number(n) || maxLines))
    if (want <= memory.length) return memory.slice(-want)
    if (!file) return memory.slice(-want)
    try {
      const text = fs.readFileSync(file, 'utf8').trimEnd()
      if (!text) return memory.slice(-want)
      return text.split(/\r?\n/).slice(-want)
    } catch {
      return memory.slice(-want)
    }
  }

  const info = (msg) => { write('info', String(msg)); }
  info.info = info
  info.warn = (msg) => { write('warn', String(msg)); }
  info.error = (msg) => { write('error', String(msg)); }
  info.debug = (msg) => { if (opts.debug) write('debug', String(msg)); }
  info.log = (msg) => info(msg)
  info.lines = lines
  info.file = () => file
  info.size = () => bytes
  info.ring = () => maxBytes
  info.memoryLines = () => memory.length
  info.isBroken = () => broken
  info.close = () => { memory.length = 0 }
  return info
}
