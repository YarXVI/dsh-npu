/**
 * 1.9.103：代理层的输入校验。
 *
 * 事故现场（2026-12-08 16:01 真机）：POST /v1/chat/completions
 *   {"model":"chat","messages":[]}
 * 返回 200，模型自行编了一篇英文长文（15.6 秒、几百 token）——
 * 空对话没有语义，llama-server 不报错，只会从 BOS 之后自由续写。
 * 调用方拿到一段看似正常、实际与请求无关的内容，还白烧算力。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-flm.mjs')

function mkSup() {
  return new NpuSupervisor({
    exePath: process.execPath,
    frontPort: 0,
    readyTimeoutSec: 20,
    slots: [{ id: 'chat', model: 'qwen3.5:0.8b', idleSec: 0, args: [fake, '--model', '{model}', '--port', '{port}'] }],
  })
}

const post = (front, body) => fetch(front + '/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('1.9.103：空 messages 直接 400，不去拉引擎', async () => {
  const sup = mkSup()
  const front = await sup.start()
  try {
    const r = await post(front, { model: 'qwen3.5:0.8b', messages: [] })
    assert.equal(r.status, 400, '空对话必须被拒绝')
    const text = await r.text()
    assert.match(text, /messages/, '错误信息要指出是 messages 的问题')
    assert.equal(sup.status().slots[0].starts, 0, '被拒绝的请求不该顺手把模型拉起来')
  } finally { sup.dispose() }
})

test('1.9.103：正常一条消息照常转发（校验不能误伤）', async () => {
  const sup = mkSup()
  const front = await sup.start()
  try {
    const r = await post(front, { model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: '你好' }] })
    assert.equal(r.status, 200)
    const json = await r.json()
    assert.ok(json && json.choices && json.choices.length, '应该拿到正常的 chat 响应')
  } finally { sup.dispose() }
})

test('1.9.103：非 JSON 请求体仍原样转发（校验不能把 raw body 拦下来）', async () => {
  const sup = mkSup()
  const front = await sup.start()
  try {
    const r = await fetch(front + '/completions', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'raw prompt text',
    })
    assert.notEqual(r.status, 400, '非 JSON body 不该被判成 messages 为空')
  } finally { sup.dispose() }
})
