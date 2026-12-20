/**
 * mailbox 路由级测试（真实 HTTP 打进去）
 *
 * ## 为什么需要这一层
 *
 * `lib/mailbox.mjs` 本身有 12 条单测，全绿。但接进面板 API 后**整个功能全废**：
 * 投递一律报「消息不能既没有正文也没有附件」。
 *
 * 根因是 handler 的参数顺序：
 *
 *     // panel-api 的调用方式
 *     const result = await fn(body, req || {}, meta)     ← body 在前
 *
 *     // 我写成了
 *     mailboxPost: async (req, body) => ...              ← 反了，body 恒 undefined
 *
 * 单元测试测不到这个：它们直接调 `mb.post({...})`，绕过了 HTTP 层和参数绑定。
 * 只有真正从「HTTP 请求 → 路由 → handler → 模块」走一遍才能发现。
 *
 * 教训：**被测模块有单测，不等于它接进系统后能用。**
 * 接线错误（参数顺序、字段名、注册遗漏）只能靠集成层测试暴露。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelApi, PANEL_PREFIX } from '../lib/panel-api.mjs'
import { createMailbox } from '../lib/mailbox.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-mbox-route-'))
const mb = createMailbox({ dataRoot: root })

/** 和 index.js 里的接线方式保持一致：handler 第一个参数是 body */
const handlers = {
  state: async () => ({ ok: true }),
  mailboxPost: async (body) => mb.post(body || {}),
  mailboxTake: async (body) => mb.take(body || {}),
  mailboxStats: async () => mb.stats(),
  mailboxClear: async (body) => mb.clear(body || {}),
}

const api = createPanelApi({
  ...handlers,
  // 不装 policy：这些用例关心的是**参数绑定**，不是鉴权。
  // 鉴权/CSRF 由 panel-auth 那套测试覆盖，两件事分开测。
  securityHeaders: false,
})

let server
let port
await new Promise((resolve) => {
  server = http.createServer((req, res) => {
    api.handler(req, res).catch(() => { try { res.destroy() } catch {} })
  })
  server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve() })
})

after(() => {
  try { server.close() } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
})

function request({ method = 'GET', suffix, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const headers = { 'x-shadow-client': '1', host: `127.0.0.1:${port}` }
  if (payload) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(payload)
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method,
      path: `${PANEL_PREFIX}/${suffix}`,
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, json, text })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('POST mailbox/post：body 能真正进到模块（参数顺序回归）', async () => {
  /**
   * 这条就是上面注释里那个 bug 的回归测试。
   *
   * 如果 handler 写成 `(req, body)`，这里会拿到 400
   * 「消息不能既没有正文也没有附件」——因为 body 是 undefined。
   */
  const r = await request({
    method: 'POST',
    suffix: 'mailbox/post',
    body: { box: 'route-a', from: 'x', subject: '回归', body: '正文能进来吗' },
  })
  assert.equal(r.status, 200, `期望 200，实际 ${r.status}：${r.text}`)
  assert.equal(r.json.ok, true)
  assert.ok(r.json.id, '应返回消息 id')
  assert.ok(r.json.bytes > 0, '应报告正文字节数（说明 body 真的到了模块）')
})

test('POST mailbox/take：取回上面的消息，正文完整', async () => {
  const r = await request({
    method: 'POST',
    suffix: 'mailbox/take',
    body: { box: 'route-a', peek: true },
  })
  assert.equal(r.status, 200)
  assert.equal(r.json.messages.length, 1)
  assert.equal(r.json.messages[0].body, '正文能进来吗')
  assert.equal(r.json.messages[0].subject, '回归')
})

test('GET mailbox/stats：返回概览', async () => {
  const r = await request({ method: 'GET', suffix: 'mailbox/stats' })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.ok(Array.isArray(r.json.boxes))
  assert.ok(r.json.maxBodyBytes > 0)
})

test('POST mailbox/clear：清空指定箱', async () => {
  const r = await request({ method: 'POST', suffix: 'mailbox/clear', body: { box: 'route-a' } })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.ok(r.json.removed >= 1)
})

test('长文经 HTTP 往返不被截断（这才是 mailbox 存在的理由）', async () => {
  /**
   * 造一段明显超过旧 lastText 上限（400 字）的正文，
   * 从 HTTP 送进去再取回来，必须一字不差。
   */
  const long = '排查报告正文。'.repeat(600)   // 约 4200 字
  assert.ok(long.length > 400)

  const posted = await request({
    method: 'POST', suffix: 'mailbox/post',
    body: { box: 'route-long', body: long },
  })
  assert.equal(posted.status, 200)

  const got = await request({
    method: 'POST', suffix: 'mailbox/take',
    body: { box: 'route-long', peek: true },
  })
  assert.equal(got.json.messages.length, 1)
  assert.equal(got.json.messages[0].body.length, long.length, '长度必须一致')
  assert.equal(got.json.messages[0].body, long, '内容必须一字不差')
})

test('错误输入经 HTTP 返回 4xx + 可读信息', async () => {
  // 空消息
  const empty = await request({ method: 'POST', suffix: 'mailbox/post', body: { box: 'route-x' } })
  assert.equal(empty.status, 400)
  assert.match(empty.json.error.message, /正文|附件/)

  // 非法箱名
  const badBox = await request({
    method: 'POST', suffix: 'mailbox/post',
    body: { box: '../etc', body: 'x' },
  })
  assert.equal(badBox.status, 400)
  assert.match(badBox.json.error.message, /收件箱名/)
})

test('路由表里四个 mailbox 端点都注册了', async () => {
  const { ROUTES } = await import('../lib/panel-api.mjs')
  const suffixes = ROUTES.map((r) => r.suffix)
  for (const s of ['mailbox/post', 'mailbox/take', 'mailbox/stats', 'mailbox/clear']) {
    assert.ok(suffixes.includes(s), `ROUTES 里要有 ${s}`)
  }
})
