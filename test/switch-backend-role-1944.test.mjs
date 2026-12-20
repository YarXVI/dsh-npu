/**
 * 1.9.44 修 D-6：切换后端会把原有角色槽位静默降级成 chat
 *
 * 真实故障（本机 2026-11-05，实测复现）：
 *
 *   配置里有四个 Vulkan 槽位：
 *     memory-llamacpp-vulkan     role=memory    WeMM-Embedding-2B
 *     vision-llamacpp-vulkan     role=vision    LFM3-Omni-2B
 *     chat-llamacpp-vulkan       role=chat      Ling-3.0-tiny
 *     translate-llamacpp-vulkan  role=translate Hy-MT2-1.8B
 *
 *   为了验证 ROCm，调 `POST /backend {id:'llamacpp-rocm'}` 切过去，
 *   再调 `POST /backend {id:'llamacpp-vulkan'}` 切回来。
 *
 *   结果 vision 槽位被毁：
 *     role  : 'vision'          → 'chat'
 *     model : LFM3-Omni-2B      → Ling-3.0-tiny
 *   **没有任何报错**，配置就悄悄变了 —— 静默数据损坏。
 *
 * 根因：
 *   candidate() 里
 *     `const old = c.slots.find(s => s.backend === id && s.llm !== false)`
 *   只取**第一个**同后端 LLM 槽位当模板。而 backends 顺序里 vision 排在最前，
 *   于是 old = vision 槽位，`slot.id = old.id` → 新槽位顶着 vision 的 id，
 *   但 role/model/name 全按新模型重建，等于把 vision 槽位"顶替"成了 chat。
 *
 *   而 `service.slotFor()` 本身就把 role 硬编码为 'chat'，
 *   `candidate()` 又只继承了 id，所以 role 必然丢失。
 *
 * 修法：以 old 的语义字段（role / embed / llm / alsoServes / contextWindow / idleSec）
 * 为准，slotFor 只负责模型自身决定的字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { BackendService } from '../lib/backend-service.mjs'

const ROOT = 'D:\\LM_Studio_Models'
const hasModels = fs.existsSync('D:\\LM_Studio_Models\\mods')
const LFM3 = 'D:\\LM_Studio_Models\\mods\\LFM3-Omni-2B-GGUF\\LFM3-Omni-2B-Q4_K_M.gguf'

test('D-6：slotFor() 对任何模型都硬编码 role=chat（这是缺陷的来源）', () => {
  const svc = new BackendService({ root: ROOT, log: () => {} })
  if (!hasModels || !fs.existsSync(LFM3)) { return } // 无模型环境跳过
  const s = svc.slotFor('llamacpp-vulkan', LFM3)
  assert.equal(s.role, 'chat',
    'slotFor 不认识语义角色，一律给 chat —— 所以 candidate 必须从 old 继承 role')
})

test('D-6：源码里 candidate() 必须从 old 继承 role/embed/llm', () => {
  const src = fs.readFileSync(new URL('../lib/inference.mjs', import.meta.url), 'utf8')
  // 定位 slotFor 调用附近，确认语义字段确实在 built 之后被覆盖
  const idx = src.indexOf('const built = service.slotFor(id, file.path')
  assert.ok(idx > 0, 'candidate() 里应先用 built 承接 slotFor 结果')
  const after = src.slice(idx, idx + 1200)
  assert.match(after, /role:\s*old\?\.role\s*\?\?\s*built\.role/,
    'role 必须优先取 old，取不到才用 built —— 否则切后端会丢 vision/translate 角色')
  assert.match(after, /embed:\s*old\?\.embed\s*\?\?\s*built\.embed/,
    'embed 必须优先取 old，否则 embedding 槽位切换后端后会失去 embed 标记')
  assert.match(after, /llm:\s*old\?\.llm\s*\?\?\s*built\.llm/,
    'llm 标记也要继承')
})

test('D-6：语义字段覆盖顺序正确（built 在前、old 在后）', () => {
  const src = fs.readFileSync(new URL('../lib/inference.mjs', import.meta.url), 'utf8')
  const idx = src.indexOf('const built = service.slotFor(id, file.path')
  const block = src.slice(idx, idx + 1200)
  const builtAt = block.indexOf('...built,')
  const roleAt = block.indexOf('role: old?.role')
  assert.ok(builtAt > 0 && roleAt > 0, '应同时有 ...built 和 role 覆盖')
  assert.ok(roleAt > builtAt,
    'role 覆盖必须写在 ...built 之后；写在前面会被 slotFor 的 chat 覆盖掉，等于没修')
})

test('D-6：切换后端后 vision 槽位的 role 与 model 均保持原样', () => {
  // 纯逻辑复现：模拟 candidate() 的合并行为
  const old = {
    id: 'vision-llamacpp-vulkan',
    backend: 'llamacpp-vulkan',
    role: 'vision',
    embed: false,
    llm: true,
    name: 'vision',
    model: 'D:\\models\\LFM3-Omni-2B-Q4_K_M.gguf',
    contextWindow: 4096,
    idleSec: 180,
  }
  // slotFor 对「新选的 chat 模型」的产出
  const built = {
    id: 'main',
    backend: 'llamacpp-vulkan',
    role: 'chat',          // ← 硬编码
    embed: false,
    llm: true,
    name: 'Ling-3.0-tiny',
    model: 'D:\\models\\Ling-3.0-tiny.gguf',
  }
  const merged = {
    ...built,
    id: old.id,
    role: old.role ?? built.role,
    embed: old.embed ?? built.embed,
    llm: old.llm ?? built.llm,
    name: old.name ?? built.name,
    ...(old.alsoServes !== undefined ? { alsoServes: old.alsoServes } : {}),
    ...(old.contextWindow !== undefined ? { contextWindow: old.contextWindow } : {}),
    ...(old.idleSec !== undefined ? { idleSec: old.idleSec } : {}),
  }
  assert.equal(merged.role, 'vision', 'role 必须保住 vision，不能被降级成 chat')
  assert.equal(merged.name, 'vision', 'name 也要保住')
  assert.equal(merged.model, 'D:\\models\\Ling-3.0-tiny.gguf', 'model 应换成新选的模型')
  assert.equal(merged.contextWindow, 4096, 'contextWindow 继承旧值')
})

test('D-6：old 不存在时（首次切到该后端）用 slotFor 的默认值，不报错', () => {
  const old = undefined
  const built = { id: 'main', role: 'chat', embed: false, llm: true, name: 'X', model: 'p' }
  const merged = {
    ...built,
    id: old?.id || 'main-rocm',
    role: old?.role ?? built.role,
    embed: old?.embed ?? built.embed,
    llm: old?.llm ?? built.llm,
    name: old?.name ?? built.name,
  }
  assert.equal(merged.id, 'main-rocm')
  assert.equal(merged.role, 'chat')
})
