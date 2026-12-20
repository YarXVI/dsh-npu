/**
 * Agent 间通信通道（mailbox）测试
 *
 * 背景：跨设备 agent 协作一直靠 dsh-sync 的 `state.lastText` 取对方消息，
 * 而那条路把正文截到 400 字（现已提到 8000）。一份排查报告几千字，
 * 拿到的是残句，只能反复追问——一次验证被拆成几十轮。
 *
 * mailbox 就是为了绕开这条不该当消息总线用的路。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMailbox, MailboxError, MAX_BODY_BYTES } from '../lib/mailbox.mjs'

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-mbox-'))
}

test('投递 / 取回：正文完整不截断', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    /**
     * 这条是关键：造一段远超 400 字（旧 lastText 上限）的正文，
     * 取回来必须一字不差。
     */
    const body = '这是一份很长的排查报告。'.repeat(500)  // 约 5000 字
    assert.ok(body.length > 400, '正文必须明显超过旧的 400 字上限')

    const posted = mb.post({ box: 'inbox', from: 'a', to: 'b', subject: '报告', body })
    assert.equal(posted.ok, true)
    assert.ok(posted.id)

    const got = mb.take({ box: 'inbox', peek: true })
    assert.equal(got.messages.length, 1)
    assert.equal(got.messages[0].body, body, '正文必须完整，不能被截断')
    assert.equal(got.messages[0].body.length, body.length)
    assert.equal(got.messages[0].subject, '报告')
    assert.equal(got.messages[0].from, 'a')
    assert.equal(got.messages[0].to, 'b')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('取走即删（队列语义），peek 不删', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    mb.post({ box: 'inbox', body: 'one' })
    mb.post({ box: 'inbox', body: 'two' })

    // peek 不消费
    const peeked = mb.take({ box: 'inbox', peek: true })
    assert.equal(peeked.messages.length, 2)
    assert.equal(mb.take({ box: 'inbox', peek: true }).messages.length, 2, 'peek 后消息还在')

    // 真取走
    const taken = mb.take({ box: 'inbox' })
    assert.equal(taken.messages.map((m) => m.body).join(','), 'one,two')
    assert.equal(taken.remaining, 0)

    // 再取就是空的
    assert.equal(mb.take({ box: 'inbox' }).messages.length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('消息有序，且同毫秒不撞 id', () => {
  const root = tmpRoot()
  try {
    // 固定时间：模拟同一毫秒内连发多条
    const fixed = new Date('2026-11-04T10:00:00.000Z')
    const mb = createMailbox({ dataRoot: root, now: () => fixed })
    const ids = []
    for (let i = 0; i < 20; i += 1) ids.push(mb.post({ box: 'inbox', body: `m${i}` }).id)

    assert.equal(new Set(ids).size, 20, 'id 必须唯一（靠 seq，不能只靠时间戳）')

    const got = mb.take({ box: 'inbox', peek: true })
    assert.deepEqual(got.messages.map((m) => m.body), Array.from({ length: 20 }, (_, i) => `m${i}`),
      '必须按投递顺序返回')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('正文超限被拒绝，且提示改用 files', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    const huge = 'x'.repeat(MAX_BODY_BYTES + 100)
    assert.throws(() => mb.post({ box: 'inbox', body: huge }), (e) => {
      assert.equal(e instanceof MailboxError, true)
      assert.equal(e.status, 413)
      assert.match(e.message, /files/, '要告诉用户大文件走 files 字段')
      return true
    })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('空消息（无正文无附件）被拒绝', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    assert.throws(() => mb.post({ box: 'inbox' }), /既没有正文也没有附件/)
    assert.throws(() => mb.post({ box: 'inbox', body: '   ' }), /既没有正文也没有附件/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('收件箱名做字符集校验，防目录穿越', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    for (const bad of ['../escape', 'a/b', 'a\\b', '', 'x'.repeat(65), 'has space']) {
      assert.throws(() => mb.post({ box: bad, body: 'x' }),
        (e) => e instanceof MailboxError,
        `收件箱名 ${JSON.stringify(bad)} 应被拒绝`)
    }
    // 合法的应该能过
    for (const ok of ['inbox', 'agent-a', 'agent_b', 'a.b', 'A1']) {
      assert.equal(mb.post({ box: ok, body: 'x' }).ok, true, `${ok} 应被接受`)
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('附件登记路径，不把内容塞进正文', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    mb.post({
      box: 'inbox',
      body: '报告见附件',
      files: [
        { name: 'report.md', path: 'D:/work/report.md', bytes: 12345 },
        { name: '', path: '' },  // 空的应该被过滤
      ],
    })
    const got = mb.take({ box: 'inbox' })
    assert.equal(got.messages[0].files.length, 1, '空附件项要被过滤')
    assert.equal(got.messages[0].files[0].name, 'report.md')
    assert.equal(got.messages[0].files[0].path, 'D:/work/report.md')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('since 游标：只取指定消息之后的新消息', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    const a = mb.post({ box: 'inbox', body: 'A' })
    mb.post({ box: 'inbox', body: 'B' })
    mb.post({ box: 'inbox', body: 'C' })

    const after = mb.take({ box: 'inbox', peek: true, since: a.id })
    assert.deepEqual(after.messages.map((m) => m.body), ['B', 'C'], '应跳过游标那条及之前')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('不同收件箱互不干扰；clear 只清指定的那个', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    mb.post({ box: 'a', body: 'to-a' })
    mb.post({ box: 'b', body: 'to-b' })

    const cleared = mb.clear({ box: 'a' })
    assert.equal(cleared.removed, 1)
    assert.equal(mb.take({ box: 'a' }).messages.length, 0)
    assert.equal(mb.take({ box: 'b' }).messages.length, 1, 'b 不该被清')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('超上限时淘汰最旧的，不会无限增长', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    // 写 505 条，上限 500
    for (let i = 0; i < 505; i += 1) mb.post({ box: 'inbox', body: `m${i}` })
    const stats = mb.stats()
    const box = stats.boxes.find((x) => x.box === 'inbox')
    assert.ok(box.count <= 500, `不应超过 500 条，实际 ${box.count}`)

    /**
     * 注意：`take({limit})` 是「取前 N 条」，不是「取最后 N 条」。
     * 想验证「最新那条还在」必须自己翻到末尾，不能只看前 200 条——
     * 这条测试第一版就是这么挂的（拿 limit:200 去看 m504，永远看不到）。
     */
    const got = mb.take({ box: 'inbox', peek: true, limit: 200 })  // 上限 200
    const firstBody = got.messages[0].body
    const lastBody = got.messages[got.messages.length - 1].body

    // 最早的 m0 应已被淘汰：第一条不再是 m0
    assert.notEqual(firstBody, 'm0', '最旧的 m0 应被淘汰')
    assert.match(firstBody, /^m\d+$/)
    // 序号连续递增，说明我们拿到的是从淘汰点开始的连续区间
    const firstN = Number(firstBody.slice(1))
    const lastN = Number(lastBody.slice(1))
    assert.equal(lastN - firstN + 1, got.messages.length, '应是连续区间')

    // 直接统计剩余总量，确认最新一条确实保留
    assert.equal(got.remaining, 500 - got.messages.length)
    // 淘汰了 5 条（505-500），所以第一条应该是 m5
    assert.equal(firstN, 5, '应恰好淘汰最旧的 5 条')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('坏文件不会毁掉整个收件箱', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    mb.post({ box: 'inbox', body: 'good-1' })
    // 手动塞一个坏 json
    fs.writeFileSync(path.join(root, 'mailbox', 'boxes', 'inbox', 'bad.json'), '{ not json')
    mb.post({ box: 'inbox', body: 'good-2' })

    const got = mb.take({ box: 'inbox', peek: true })
    assert.deepEqual(got.messages.map((m) => m.body), ['good-1', 'good-2'],
      '坏文件应被跳过，好文件照常返回')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('stats 给出各箱概览', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    mb.post({ box: 'a', body: '12345' })
    mb.post({ box: 'b', body: '123' })
    const s = mb.stats()
    assert.equal(s.boxes.length, 2)
    const a = s.boxes.find((x) => x.box === 'a')
    assert.equal(a.count, 1)
    assert.equal(a.bytes, 5)
    assert.ok(a.newest)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* ============================================================================
 * 1.9.79：收件箱名的路径穿越
 *
 * BOX_RE 允许 `.` 与 `..`，而 path.join(boxesRoot, '..') 会落到 mailbox/ 根：
 * 消息写进根目录、stats() 又只列 boxes 下的子目录，等于绕过 per-box 隔离。
 * ========================================================================== */

test('1.9.79 收件箱名不能是 . 或 ..（否则跳出 boxes 目录）', () => {
  const root = tmpRoot()
  try {
    const mb = createMailbox({ dataRoot: root })
    for (const bad of ['.', '..']) {
      assert.throws(() => mb.post({ box: bad, body: 'x' }), (e) => e instanceof MailboxError && e.status === 400,
        'box=' + bad + ' 必须被拒绝')
      assert.throws(() => mb.take({ box: bad }), MailboxError)
      assert.throws(() => mb.clear({ box: bad }), MailboxError)
    }
    // 正常的名字照常可用
    assert.equal(mb.post({ box: 'inbox', body: 'ok' }).ok, true)
    assert.equal(mb.take({ box: 'inbox' }).messages.length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
