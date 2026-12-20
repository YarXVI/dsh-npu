/**
 * 1.9.20 修：槽位 id 曾被重复拼 backend 后缀
 *
 * 现象（live 实测）：面板「添加模型」传入 slotId=`chat-llamacpp-vulkan`，
 * `slotFor` 内部又拼一次 `-${backendId}`，得到
 * `chat-llamacpp-vulkan-llamacpp-vulkan`。
 *
 * 后果：
 *   - `sup.slots` 里对不上（warm 直接 404 unknown slot）；
 *   - 用户看到「加了模型但用不了」；
 *   - 反复添加会堆出多个畸形 id。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-slotid-'))

/** 直接调 slotFor（不启任何进程） */
const mk = () => new BackendService({ dataRoot: tmp(), log: () => {} })

test('slotFor：slotId 已带 -backend 后缀时不再重复拼', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\m\\a.gguf', { slotId: 'chat-llamacpp-vulkan' })
  assert.equal(s.id, 'chat-llamacpp-vulkan', '不应变成 chat-llamacpp-vulkan-llamacpp-vulkan')
  assert.equal(s.backend, 'llamacpp-vulkan')
})

test('slotFor：slotId 不带后缀时正常补上（保持旧行为）', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\m\\a.gguf', { slotId: 'chat' })
  assert.equal(s.id, 'chat-llamacpp-vulkan')
})

test('slotFor：不给 slotId 时保持 main（历史契约）', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\m\\a.gguf', {})
  assert.equal(s.id, 'main')
})

test('slotFor：不同 backend 各自的 id 正确（cuda 不会被 vulkan 后缀误导）', () => {
  const svc = mk()
  assert.equal(svc.slotFor('llamacpp-cuda', 'D:\\m\\a.gguf', { slotId: 'chat-llamacpp-vulkan' }).id,
    'chat-llamacpp-vulkan-llamacpp-cuda')
  assert.equal(svc.slotFor('llamacpp-cuda', 'D:\\m\\a.gguf', { slotId: 'chat-llamacpp-cuda' }).id,
    'chat-llamacpp-cuda')
})

test('slotFor：新槽位默认 enabled=true（否则 activeSlots 会把它过滤掉，加完就消失）', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\m\\a.gguf', { slotId: 'chat-llamacpp-vulkan', alias: 'x', role: 'chat' })
  assert.equal(s.enabled, true)
})

test('slotFor：alias 与 role 都保留（多模型分流的依据）', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\m\\a.gguf', { slotId: 'translate-llamacpp-vulkan', alias: 'translator', role: 'translate', contextWindow: 2048 })
  assert.equal(s.alias, 'translator')
  assert.equal(s.role, 'translate')
  assert.equal(s.name, 'translator')
  assert.equal(s.contextWindow, 2048)
  // alias 必须能当 API 的 model id：不含路径分隔符
  assert.ok(!/[\\/]/.test(s.alias), 'alias 不能含路径分隔符')
})

test('slotFor：没给 alias 时回落文件名主干（可读、可当 model id）', () => {
  const svc = mk()
  const s = svc.slotFor('llamacpp-vulkan', 'D:\\models\\Qwen2.5-1.5B-Q4_K_M.gguf', { slotId: 'chat-llamacpp-vulkan' })
  assert.equal(s.alias, 'Qwen2.5-1.5B-Q4_K_M')
  assert.ok(!/[\\/]/.test(s.alias))
  assert.doesNotMatch(s.alias, /\.gguf$/i)
})
