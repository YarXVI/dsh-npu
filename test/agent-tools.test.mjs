/**
 * 角色契约层单测（lib/agent-tools.mjs）。
 *
 * 这些测试钉住用户 2026-11-06 的硬要求：**不写死模型名单**。
 * 所以断言全部建立在「配置里换什么模型，工具就报什么」上，源码里不允许出现具体模型名。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import {
  activeBackendOf, buildChatBody, capabilitySnapshot, extractAnswer, formatAnswer,
  inputBudgetChars, isChatCapable, isEmbedCapable, isMultimodal, modelIdOf, modelLabelOf,
  resolveRoleSlot, roleOf,
} from '../lib/agent-tools.mjs';

const here = path.dirname(url.fileURLToPath(import.meta.url));

function slot(over = {}) {
  return {
    id: over.id || 'slot',
    backend: over.backend || 'llamacpp-cuda',
    role: over.role,
    alias: over.alias,
    name: over.name,
    model: over.model || 'D:\\models\\Some-Model-Q4_K_M.gguf',
    contextWindow: over.contextWindow ?? 4096,
    embed: over.embed === true,
    llm: over.llm !== false,
    enabled: over.enabled !== false,
    stale: over.stale === true,
    mmproj: over.mmproj || '',
  };
}

function config(over = {}) {
  return {
    backendPref: over.backendPref || 'llamacpp-cuda',
    mode: over.mode || 'gpu',
    slots: over.slots || [
      slot({ id: 'chat-cuda', role: 'chat', alias: 'chat', name: 'chat' }),
      slot({ id: 'chat-vulkan', backend: 'llamacpp-vulkan', role: 'chat', alias: 'chat', name: 'chat' }),
      slot({ id: 'memory-cuda', role: 'memory', alias: 'memory', embed: true, llm: false, contextWindow: 2048 }),
      slot({ id: 'vision-cuda', role: 'vision', alias: 'vision', mmproj: 'D:\\models\\mmproj-F16.gguf' }),
      slot({ id: 'translate-cuda', role: 'translate', alias: 'translate' }),
      slot({ id: 'off', role: 'stt', enabled: false }),
    ],
  };
}

function status(ready = ['chat-cuda'], running = ['chat-cuda']) {
  return {
    slots: ['chat-cuda', 'chat-vulkan', 'memory-cuda', 'vision-cuda', 'translate-cuda', 'off'].map((id) => ({
      id,
      ready: ready.includes(id),
      running: running.includes(id),
      starting: false,
      lastError: null,
    })),
  };
}

test('roleOf / modelIdOf / modelLabelOf 从配置推导，不写死', () => {
  const s = slot({ role: 'translate', alias: 'tr', model: 'D:\\x\\Hy-MT2-1.8B-Q4_K_M.gguf' });
  assert.equal(roleOf(s), 'translate');
  assert.equal(modelIdOf(s), 'tr');
  assert.equal(modelLabelOf(s), 'Hy-MT2-1.8B-Q4_K_M');
  // 没有 alias 的槽位退回 role，再退回 name
  assert.equal(modelIdOf(slot({ role: 'chat' })), 'chat');
  assert.equal(roleOf(slot({ role: '', name: 'LocalThinker' })), 'localthinker');
});

test('chat / embed / 多模态判据只看结构字段', () => {
  assert.equal(isChatCapable(slot({ llm: true })), true);
  assert.equal(isChatCapable(slot({ embed: true, llm: false })), false);
  assert.equal(isEmbedCapable(slot({ embed: true, llm: false })), true);
  assert.equal(isMultimodal(slot({ mmproj: 'D:\\m\\p.gguf' })), true);
  assert.equal(isMultimodal(slot()), false);
});

test('capabilitySnapshot 按 role 聚合多后端，反映真实运行态', () => {
  const snap = capabilitySnapshot(config(), status());
  const chat = snap.roles.find((r) => r.role === 'chat');
  assert.ok(chat.chat);
  assert.equal(chat.ready, true);
  assert.deepEqual(chat.backends.sort(), ['llamacpp-cuda', 'llamacpp-vulkan']);
  const memory = snap.roles.find((r) => r.role === 'memory');
  assert.equal(memory.embed, true);
  assert.equal(memory.chat, false);
  const vision = snap.roles.find((r) => r.role === 'vision');
  assert.equal(vision.multimodal, true);
  // 停用槽位不进快照
  assert.equal(snap.roles.some((r) => r.role === 'stt'), false);
});

test('capabilitySnapshot 换模型/换上下文就跟着变（不缓存、不硬编码）', () => {
  const a = capabilitySnapshot(config(), status());
  const b = capabilitySnapshot(config({
    slots: [slot({ id: 'z', role: 'chat', alias: 'whatever', model: 'E:\\new\\Totally-New-7B.gguf', contextWindow: 16384 })],
  }), status(['z'], ['z']));
  assert.equal(a.roles.find((r) => r.role === 'chat').contextWindow, 4096);
  assert.equal(b.roles[0].model, 'Totally-New-7B');
  assert.equal(b.roles[0].contextWindow, 16384);
});

test('resolveRoleSlot：显式 role / 别名 / id 都能命中，优先运行中的', () => {
  const cfg = config();
  const st = status(['chat-vulkan'], ['chat-vulkan']);
  const a = resolveRoleSlot(cfg, st, 'chat');
  assert.equal(a.ok, true);
  assert.equal(a.slot.id, 'chat-vulkan'); // 运行中的优先于 backendPref
  const b = resolveRoleSlot(cfg, status(), 'memory', { mode: 'any' });
  assert.equal(b.ok, true);
  assert.equal(b.slot.id, 'memory-cuda');
  const c = resolveRoleSlot(cfg, status(), 'translate-cuda');
  assert.equal(c.ok, true);
});

test('resolveRoleSlot：未知 role 的报错要给出当前可用清单与下一步', () => {
  const r = resolveRoleSlot(config(), status(), 'llm');
  assert.equal(r.ok, false);
  assert.match(r.message, /没有 role/);
  assert.match(r.message, /npu_roles/);
  assert.match(r.message, /role=chat/);
});

test('resolveRoleSlot：embed 槽不能拿来做生成', () => {
  const r = resolveRoleSlot(config(), status(), 'memory');
  assert.equal(r.ok, false);
  assert.match(r.message, /向量检索|embeddings/);
});

test('resolveRoleSlot：无槽位 / 无生成槽位时提示去面板', () => {
  assert.match(resolveRoleSlot({ slots: [] }, status(), '').message, /没有启用/);
  const onlyEmbed = { slots: [slot({ id: 'e', role: 'memory', embed: true, llm: false })] };
  assert.match(resolveRoleSlot(onlyEmbed, status(), '').message, /没有可用的生成槽位/);
});

test('activeBackendOf 兼容 backendPref=auto 与 mode', () => {
  assert.equal(activeBackendOf({ backendPref: 'llamacpp-cuda' }), 'llamacpp-cuda');
  assert.equal(activeBackendOf({ backendPref: 'auto', mode: 'npu' }), 'flm');
  assert.equal(activeBackendOf({ backendPref: 'auto', mode: 'gpu' }), 'llamacpp-vulkan');
  assert.equal(activeBackendOf({ mode: 'auto' }), '');
});

test('inputBudgetChars 扣除输出预算，并给下限', () => {
  assert.ok(inputBudgetChars(4096, 512) > inputBudgetChars(2048, 512));
  assert.ok(inputBudgetChars(100, 100) >= 200);
  assert.equal(inputBudgetChars(0, 512), 0);
});

test('buildChatBody：alias 当 model、显式关思考、JSON 模式', () => {
  const body = buildChatBody(slot({ alias: 'chat' }), { prompt: '把这句话翻成英文', maxTokens: 128 });
  assert.equal(body.model, 'chat');
  assert.equal(body.stream, false);
  assert.equal(body.max_tokens, 128);
  assert.equal(body.chat_template_kwargs.enable_thinking, false);
  assert.equal(body.response_format, undefined);
  const json = buildChatBody(slot({ alias: 'organize' }), { prompt: 'x', json: true, think: true });
  assert.deepEqual(json.response_format, { type: 'json_object' });
  assert.equal(json.chat_template_kwargs.enable_thinking, true);
  const withSystem = buildChatBody(slot(), { prompt: 'p', system: '只输出译文' });
  assert.deepEqual(withSystem.messages.map((m) => m.role), ['system', 'user']);
});

test('buildChatBody：maxTokens / temperature 夹取到安全范围', () => {
  const body = buildChatBody(slot(), { prompt: 'p', maxTokens: 999999, temperature: 9 });
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.temperature, 2);
  const low = buildChatBody(slot(), { prompt: 'p', maxTokens: 0, temperature: -3 });
  assert.equal(low.max_tokens, 1);
  assert.equal(low.temperature, 0);
});

test('extractAnswer：正常文本 / 数组内容 / 只出思考', () => {
  const ok = extractAnswer({ model: 'chat', choices: [{ finish_reason: 'stop', message: { content: '译文' } }], usage: { total_tokens: 12 } });
  assert.equal(ok.text, '译文');
  assert.equal(ok.reasoningOnly, false);
  assert.equal(ok.usage.total_tokens, 12);
  const parts = extractAnswer({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] });
  assert.equal(parts.text, 'ab');
  const onlyThink = extractAnswer({ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '嗯……让我想想' } }] });
  assert.equal(onlyThink.text, '');
  assert.equal(onlyThink.reasoningOnly, true);
  assert.match(onlyThink.reasoning, /让我想想/);
});

test('formatAnswer：带元信息，只出思考时明确警告而不是当答案', () => {
  const text = formatAnswer({ text: 'hi', reasoningOnly: false, finish: 'stop' }, { role: 'chat', model: 'Ling', ms: 1234 });
  assert.match(text, /role=chat/);
  assert.match(text, /1\.2s/);
  assert.match(text, /^\[.*\]\nhi$/);
  const bad = formatAnswer({ text: '', reasoning: '思考', reasoningOnly: true, finish: 'length' }, { role: 'chat' });
  assert.match(bad, /只输出了思考过程/);
  assert.match(bad, /maxTokens/);
});

test('源码里不出现具体模型名（用户要求：模型随时会换）', () => {
  const banned = ['Ling', 'Qwen', 'WeMM', 'Hy-MT', 'LFM3', 'gemma', 'llama3'];
  for (const file of ['agent-tools.mjs', 'agent-tools-service.mjs']) {
    const src = fs.readFileSync(path.join(here, '..', 'lib', file), 'utf8');
    for (const name of banned) {
      assert.equal(src.includes(name), false, `${file} 里不该出现具体模型名「${name}」`);
    }
  }
});

/**
 * 1.9.61 实测踩到的真 bug：
 *
 * 配置里同时保留 vulkan 和 cuda 两套槽位（切框架时不动另一套），
 * 而 supervisor 的 `status.slots` **只含当前活动框架**那一套。
 * 旧的排序只看「跑着/就绪/backendPref」，vulkan 的 vision 槽排前面 →
 * 选中它 → `ensure()` 抛 `unknown slot` → agent 永远收到「正在加载」。
 * 用户看到的是「npu_vision 一直说在加载」，实际永远不会成功。
 */
test('同 role 多后端并存：只选当前活动框架里真实存在的槽位', () => {
  const cfg = config({
    slots: [
      slot({ id: 'vision-vulkan', backend: 'llamacpp-vulkan', role: 'vision', alias: 'vision', mmproj: 'D:\\m\\p-vk.gguf' }),
      slot({ id: 'vision-cuda', backend: 'llamacpp-cuda', role: 'vision', alias: 'vision', mmproj: 'D:\\m\\p-cu.gguf' }),
    ],
  });
  // supervisor 只投影了 cuda 那一套
  const st = { slots: [{ id: 'vision-cuda', ready: false, running: false }] };
  const picked = resolveRoleSlot(cfg, st, 'vision', { mode: 'vision' });
  assert.equal(picked.ok, true);
  assert.equal(picked.slot.id, 'vision-cuda');
  // 自动挑选（不带 role）同样要选活动框架里的
  const auto = resolveRoleSlot(cfg, st, '', { mode: 'vision' });
  assert.equal(auto.ok, true);
  assert.equal(auto.slot.id, 'vision-cuda');
});

test('活动框架里没有该 role 的槽位：明确报错，不返回 warming 让人无限重试', () => {
  const cfg = config({
    slots: [slot({ id: 'vision-vulkan', backend: 'llamacpp-vulkan', role: 'vision', alias: 'vision', mmproj: 'D:\\m\\p.gguf' })],
  });
  const st = { slots: [{ id: 'chat-cuda', ready: true, running: true }] };
  const r = resolveRoleSlot(cfg, st, 'vision', { mode: 'vision' });
  assert.equal(r.ok, false);
  assert.match(r.message, /不在当前活动框架/);
  assert.match(r.message, /别反复重试/);
});

test('status 为空（supervisor 未投影）时按理论可用处理，不误判', () => {
  const cfg = config();
  const r = resolveRoleSlot(cfg, { slots: [] }, 'vision', { mode: 'vision' });
  assert.equal(r.ok, true);
  assert.equal(r.role, 'vision');
});