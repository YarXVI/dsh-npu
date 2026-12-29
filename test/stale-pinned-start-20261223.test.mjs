/** 2026-12-22：已删的 pinned Ling-3.0 不应被“启动推理”当成 model 发给 /backend（否则 422）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, boot, byTestId, writes } from './client-harness.mjs'

test('多槽位启动不带 stale pinned（Ling-3.0）model；有槽位就交给槽位列表启动', async () => {
  const data = fixture()
  data.config.backendPref = 'llamacpp-cuda'
  data.config.runtimeEnabled = true
  data.config.pinned = { ...data.config.pinned, 'llamacpp-cuda': 'D:/old/Ling-3.0-tiny-deleted.gguf' }
  data.config.slots = [
    { id: 'vision-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/models/vision.gguf', enabled: true, llm: true },
    { id: 'translate-llamacpp-cuda', backend: 'llamacpp-cuda', model: 'D:/models/translate.gguf', enabled: true, llm: true },
  ]
  data.inference = { ...data.inference, selected: 'llamacpp-cuda' }
  const app = await boot((url, options) => {
    if (options.method === 'POST') return response({ ...data, config: data.config })
    return response(data)
  })
  byTestId(app, 'dnp-start-btn').props.onClick(); await flush(); app.render()
  const start = writes(app).find((w) => w.url.endsWith('/backend'))
  assert.ok(start, '应有启动 /backend 请求')
  const body = JSON.parse(start.options.body)
  assert.equal(body.id, 'llamacpp-cuda')
  assert.equal(body.load, true)
  assert.equal(body.model, undefined, '已有 llama.cpp 槽位时不能把 stale pinned 当 model 发走：' + JSON.stringify(body))
  app.dispose()
})
