import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NpuSupervisor } from '../lib/supervisor.mjs'

function sup(slots) {
  const root = path.join(os.tmpdir(), 'dnp-adv-' + Date.now() + '-' + Math.random().toString(36).slice(2))
  fs.mkdirSync(root, { recursive: true })
  return { s: new NpuSupervisor({ dataRoot: root, log: () => {}, slots }), root }
}

test('_advertisedModels：同一个 gguf 模型只出现一次，且不暴露绝对路径', () => {
  const gguf = 'D:\\LM_Studio_Models\\mods\\Hy-MT2-1.8B-Q8_0.gguf'
  const { s, root } = sup([{ id: 'main', backend: 'llamacpp-vulkan', model: gguf, name: 'Hy-MT2-1.8B-Q8_0', enabled: true }])
  const ids = s._advertisedModels()
  assert.equal(ids.length, 1, '同一个模型只能列一次，实际: ' + JSON.stringify(ids))
  assert.doesNotMatch(ids[0], /[\\/]/, '不能把本机绝对路径暴露给 API 客户端')
  fs.rmSync(root, { recursive: true, force: true })
})

test('_advertisedModels：alsoServes 的额外模型仍要保留', () => {
  const { s, root } = sup([{ id: 'chat', backend: 'flm', model: 'qwen3.5:0.8b', name: 'Qwen3.5 0.8B', enabled: true, alsoServes: ['embed-gemma:300m'] }])
  const ids = s._advertisedModels()
  assert.ok(ids.includes('embed-gemma:300m'), 'alsoServes 里的模型必须保留，实际: ' + JSON.stringify(ids))
  fs.rmSync(root, { recursive: true, force: true })
})

test('_advertisedModels：两个不同槽位用同一模型时不重复', () => {
  const gguf = 'D:\\m\\Same-Model.gguf'
  const { s, root } = sup([
    { id: 'a', backend: 'llamacpp-vulkan', model: gguf, name: 'Same-Model', enabled: true },
    { id: 'b', backend: 'llamacpp-cuda', model: gguf, name: 'Same-Model', enabled: true },
  ])
  const ids = s._advertisedModels()
  assert.equal(ids.filter((x) => /same-model/i.test(x)).length, 1, '同一模型不因多槽位重复，实际: ' + JSON.stringify(ids))
  fs.rmSync(root, { recursive: true, force: true })
})

test('_advertisedModels：禁用的槽位不列出', () => {
  const { s, root } = sup([{ id: 'off', backend: 'flm', model: 'x:1b', name: 'X', enabled: false }])
  assert.deepEqual(s._advertisedModels(), [])
  fs.rmSync(root, { recursive: true, force: true })
})
