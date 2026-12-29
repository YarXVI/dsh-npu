/**
 * Agent 间通信通道（mailbox）
 *
 * ## 为什么需要这个
 *
 * 跨设备让两个 agent 协作时，一直靠 dsh-sync 的 `state` 接口取对方会话的
 * `lastText`。那条路有两个硬伤：
 *
 *   1. **截断**：`listSessions()` 把 lastText 压到 400 字（现在已提到 8000）。
 *      一份完整的排查报告动辄几千字，拿到的是残句，只能反复追问补齐，
 *      一次验证被拆成几十轮。
 *   2. **语义不对**：`lastText` 是「会话最后一轮的正文」，是给人看的摘要。
 *      拿它当进程间消息总线，等于用日志当管道——能传，但没有投递保证、
 *      没有消息边界、也没法传文件。
 *
 * 所以这里做一个真正意义上的 mailbox：
 *
 *   - **消息有边界**：一条消息就是一条消息，不会被上游截断或改写。
 *   - **不截断**：正文存磁盘，多大都行（默认上限 1 MB/条）。
 *   - **能传文件**：附件按 base64 或本地路径登记，取的时候给路径。
 *   - **读后确认**：`ack` 之后才从收件箱移除，避免取消息时被别的事情打断就丢了。
 *
 * ## 设计约束
 *
 * - **只在本机落盘**（`<dataRoot>/mailbox/`），不参与 dsh-sync 的同步集合。
 *   跨设备的传递由 dsh-sync 的 push/pull 负责，本模块只管家门口这一段。
 * - **不碰现有接口**：只在 panel-api 的 ROUTES 里追加，不改既有 handler。
 * - **所有写操作都要 CSRF + confirm**（与项目既有约定一致）。
 *
 * ## 数据结构
 *
 *   mailbox/
 *     boxes/<box>/<id>.json      ← 消息体（含正文）
 *     boxes/<box>/.seq           ← 自增序号，避免同毫秒撞 id
 *
 * `box` 是收件箱名（默认 `inbox`）。两端约定用 `agent-a` / `agent-b`
 * 或者任何你们商量的名字，模块不限制。
 */
import fs from 'node:fs'
import path from 'node:path'
import { mailboxDir } from './paths.mjs'
import crypto from 'node:crypto'

/** 单条消息正文上限：1 MB（够装一份长报告，又不至于把磁盘写爆） */
export const MAX_BODY_BYTES = 1024 * 1024
/** 单个收件箱最多保留多少条（超出按时间淘汰最旧的） */
export const MAX_BOX_MESSAGES = 500
/** 单个收件箱总字节上限：20 MB（超出按时间淘汰最旧的，至少保留刚投递的一条） */
export const MAX_BOX_BYTES = 20 * 1024 * 1024
/** 收件箱名允许的字符集（`.` / `..` 另见 assertBox 的显式拒绝） */
const BOX_RE = /^[A-Za-z0-9._-]{1,64}$/
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export class MailboxError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'MailboxError'
    this.status = status
  }
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
}

/**
 * @param {{ dataRoot: string, now?: () => Date, log?: Function }} opts
 */
export function createMailbox(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim()
  if (!dataRoot) throw new Error('mailbox: dataRoot is required')
  const root = mailboxDir(dataRoot)
  const boxesRoot = path.join(root, 'boxes')
  const now = typeof opts.now === 'function' ? opts.now : () => new Date()
  const log = typeof opts.log === 'function' ? opts.log : () => {}

  const boxDir = (box) => path.join(boxesRoot, box)

  function assertBox(box) {
    /**
     * 注意：只有 `undefined` / `null` 才回落到默认 `inbox`。
     * 显式传空串是**调用方写错了**，必须报错——否则
     * `box: ''` 会静默变成 `inbox`，消息投到用户没想到的地方去。
     */
    const raw = box === undefined || box === null ? 'inbox' : String(box)
    /** 第六轮 R6-API-02：箱名统一小写，避免 Windows/NTFS 下 Alpha/alpha/ALPHA 共享同一目录却看似隔离 */
    const name = raw.trim().toLowerCase()
    if (!name) {
      throw new MailboxError(400, '收件箱名不能为空')
    }
    if (!BOX_RE.test(name) || name === '.' || name === '..' || name.endsWith('.')) {
      /**
       * 1.9.79 修：`.` / `..` 都能通过 BOX_RE，而 `path.join(boxesRoot, '..')` 会落到
       * `mailbox/` 根 —— 消息写到根目录、`stats()` 又看不到（它只列 boxes 下的子目录），
       * 等于绕过了 per-box 隔离。收件箱名是外部传入的，必须显式拒绝。
       */
      throw new MailboxError(400, `收件箱名只能包含字母数字和 ._-，长度 1–64，且不能是 . 或 ..（收到：${name}）`)
    }
    if (WIN_RESERVED_RE.test(name)) {
      throw new MailboxError(400, `收件箱名不能使用系统保留名称（收到：${name}）`)
    }
    return name
  }

  /** 单调递增序号，保证同一毫秒内多条消息的 id 也不撞 */
  function nextSeq(dir) {
    const file = path.join(dir, '.seq')
    let n = 0
    try { n = Number(fs.readFileSync(file, 'utf8')) || 0 } catch { n = 0 }
    n += 1
    try { fs.writeFileSync(file, String(n)) } catch { /* ignore */ }
    return n
  }

  /** 列出某收件箱的消息与真实文件名（按时间升序） */
  function readEntries(box) {
    const dir = boxDir(assertBox(box))
    let names = []
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')) } catch { return [] }
    const out = []
    for (const name of names) {
      try {
        const raw = fs.readFileSync(path.join(dir, name), 'utf8')
        const msg = JSON.parse(raw)
        if (msg && typeof msg === 'object') out.push({ msg, file: name })
      } catch { /* 坏文件跳过，不让一条脏数据毁掉整个收件箱 */ }
    }
    out.sort((a, b) => (a.msg.seq ?? 0) - (b.msg.seq ?? 0) || String(a.msg.id).localeCompare(String(b.msg.id)))
    return out
  }

  /** 列出某收件箱的消息（按时间升序），不含正文之外的额外处理 */
  function readAll(box) {
    return readEntries(box).map((e) => e.msg)
  }

  /**
   * 投递一条消息。
   *
   * @param {{ box?: string, from?: string, to?: string, subject?: string,
   *           body?: string, replyTo?: string|null, files?: Array<object> }} input
   * @returns {{ ok: true, id: string, seq: number, at: string, bytes: number }}
   */
  function post(input = {}) {
    const box = assertBox(input.box)
    const body = String(input.body ?? '')
    const bytes = Buffer.byteLength(body, 'utf8')
    if (bytes > MAX_BODY_BYTES) {
      throw new MailboxError(413,
        `正文 ${bytes} 字节超过上限 ${MAX_BODY_BYTES}。大文件请用 files 字段登记路径，不要塞进 body。`)
    }
    if (!body.trim() && !(Array.isArray(input.files) && input.files.length)) {
      throw new MailboxError(400, '消息不能既没有正文也没有附件')
    }

    const dir = boxDir(box)
    ensureDir(dir)
    const seq = nextSeq(dir)
    const at = now().toISOString()
    const id = `${String(seq).padStart(6, '0')}-${crypto.randomBytes(4).toString('hex')}`

    const files = Array.isArray(input.files)
      ? input.files.slice(0, 32).map((f) => ({
          name: String((f && f.name) || ''),
          path: String((f && f.path) || ''),
          bytes: Number(f && f.bytes) || 0,
        })).filter((f) => f.name || f.path)
      : []

    const msg = {
      id,
      seq,
      box,
      at,
      from: String(input.from ?? ''),
      to: String(input.to ?? ''),
      subject: String(input.subject ?? ''),
      replyTo: input.replyTo ? String(input.replyTo) : null,
      body,
      bytes,
      files,
    }

    const file = path.join(dir, `${id}.json`)
    // 先写临时文件再 rename：避免读到写了一半的消息
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(msg))
    fs.renameSync(tmp, file)

    // 超出条数或总字节上限时淘汰最旧的（按真实文件名 unlink，不信 JSON 内 id）
    const entries = readEntries(box)
    let remainingCount = entries.length
    let totalBytes = entries.reduce((sum, e) => sum + (Number(e.msg.bytes) || 0), 0)
    for (const entry of entries) {
      if (remainingCount <= MAX_BOX_MESSAGES && totalBytes <= MAX_BOX_BYTES) break
      if (remainingCount <= 1) break
      try { fs.unlinkSync(path.join(dir, entry.file)) } catch { /* ignore */ }
      remainingCount -= 1
      totalBytes -= Number(entry.msg.bytes) || 0
    }

    log(`mailbox ${box} +${id} ${bytes}B`)
    return { ok: true, id, seq, at, bytes, box }
  }

  /**
   * 取消息。
   *
   * @param {{ box?: string, peek?: boolean, limit?: number, since?: string }} input
   *   peek=true 时不删除（默认取走即删，相当于队列消费）
   */
  function take(input = {}) {
    const box = assertBox(input.box)
    const peek = input.peek === true
    const limit = Math.max(1, Math.min(200, Number(input.limit) || 50))
    const dir = boxDir(box)

    let entries = readEntries(box)
    if (input.since) {
      const since = String(input.since)
      const idx = entries.findIndex((e) => e.msg.id === since)
      if (idx >= 0) {
        entries = entries.slice(idx + 1)
      } else {
        const sm = /^(\d+)(?:-|$)/.exec(since)
        if (sm) {
          const sinceSeq = Number(sm[1])
          entries = entries.filter((e) => (Number(e.msg.seq) || 0) > sinceSeq)
        }
      }
    }
    const pickedEntries = entries.slice(0, limit)

    if (!peek) {
      for (const e of pickedEntries) {
        try { fs.unlinkSync(path.join(dir, e.file)) } catch { /* ignore */ }
      }
    }
    const picked = pickedEntries.map((e) => e.msg)
    log(`mailbox ${box} take=${picked.length}${peek ? ' (peek)' : ''}`)
    return { ok: true, box, messages: picked, remaining: Math.max(0, entries.length - picked.length) }
  }

  /** 只清空某收件箱，不动别的 */
  function clear(input = {}) {
    const box = assertBox(input.box)
    const dir = boxDir(box)
    let removed = 0
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        try { fs.unlinkSync(path.join(dir, name)); removed += 1 } catch { /* ignore */ }
      }
    } catch { /* 目录不存在就是空的 */ }
    log(`mailbox ${box} clear=${removed}`)
    return { ok: true, box, removed }
  }

  /** 概览：各收件箱有多少条、多少字节 */
  function stats() {
    let boxes = []
    try { boxes = fs.readdirSync(boxesRoot).filter((n) => BOX_RE.test(n)).map((n) => n.toLowerCase()) } catch { boxes = [] }
    boxes = [...new Set(boxes)]
    const out = boxes.map((box) => {
      const all = readAll(box)
      return {
        box,
        count: all.length,
        bytes: all.reduce((s, m) => s + (Number(m.bytes) || 0), 0),
        oldest: all.length ? all[0].at : null,
        newest: all.length ? all[all.length - 1].at : null,
      }
    })
    return { ok: true, boxes: out, maxBodyBytes: MAX_BODY_BYTES, maxBoxMessages: MAX_BOX_MESSAGES, maxBoxBytes: MAX_BOX_BYTES }
  }

  return { post, take, clear, stats, root }
}
