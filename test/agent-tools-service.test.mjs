/**
 * agent 工具服务层单测（lib/agent-tools-service.mjs + lib/image-input.mjs）。
 *
 * 重点钉三件真实会翻车的事：
 *   1. 冷启动**不能阻塞** agent（必须立刻返回 warming，不能等模型加载）；
 *   2. 请求要打到 `/v1/chat/completions`，model 用 alias，且默认关思考；
 *   3. 失败要告诉 agent「下一步做什么」（npu_roles / 分段 / 稍后重试），而不是一句失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentToolDefs, buildSystemSection } from '../lib/agent-tools-service.mjs';
import { readImageAsDataUrl } from '../lib/image-input.mjs';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function baseSlot(over = {}) {
  return {
    id: over.id || 'chat-cuda',
    backend: 'llamacpp-cuda',
    role: over.role || 'chat',
    alias: over.alias || over.role || 'chat',
    model: 'D:\\models\\Any-Model.gguf',
    contextWindow: over.contextWindow ?? 4096,
    embed: over.embed === true,
    llm: over.llm !== false,
    enabled: true,
    stale: false,
    mmproj: over.mmproj || '',
  };
}

function makeHarness(over = {}) {
  const calls = { ensure: [], fetch: [] };
  const cfg = {
    backendPref: 'llamacpp-cuda',
    slots: over.slots || [
      baseSlot({ id: 'chat-cuda', role: 'chat', alias: 'chat' }),
      baseSlot({ id: 'vision-cuda', role: 'vision', alias: 'vision', mmproj: 'D:\\models\\mmproj.gguf' }),
      baseSlot({ id: 'memory-cuda', role: 'memory', alias: 'memory', embed: true, llm: false }),
    ],
  };
  const readyIds = over.ready === undefined ? ['chat-cuda', 'vision-cuda'] : over.ready;
  const status = {
    slots: cfg.slots.map((s) => ({
      id: s.id,
      ready: readyIds.includes(s.id),
      running: readyIds.includes(s.id),
      starting: false,
      lastError: null,
    })),
  };
  const fakeFetch = async (url, options) => {
    calls.fetch.push({ url, options });
    if (typeof over.fetch === 'function') return over.fetch(url, options);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ model: 'chat', choices: [{ finish_reason: 'stop', message: { content: '本地模型的结果' } }] });
      },
    };
  };
  const defs = createAgentToolDefs({
    getConfig: () => cfg,
    getStatus: () => status,
    getFrontUrl: () => 'http://127.0.0.1:47300/v1',
    ensureSlot: async (id) => { calls.ensure.push(id); },
    fetchImpl: fakeFetch,
    readImageFile: (p) => readImageAsDataUrl(p),
    log: () => {},
    now: (() => { let t = 1000; return () => { t += 250; return t; }; })(),
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  return { defs, byName, calls, cfg, status };
}

test('注册三个工具，命名与参数契约固定', () => {
  const { defs } = makeHarness();
  assert.deepEqual(defs.map((d) => d.name), ['npu_roles', 'npu_run', 'npu_vision', 'npu_tts', 'npu_transcribe', 'npu_image', 'npu_workflow']);
  for (const d of defs) {
    assert.equal(d.parameters.type, 'object');
    assert.equal(d.output.schema.type, 'string');
    assert.equal(typeof d.execute, 'function');
  }
  assert.deepEqual(makeHarness().byName.npu_run.parameters.required, ['prompt']);
});

test('槽位没就绪：立刻返回 warming 并在后台点火，绝不阻塞、也不发请求', async () => {
  const h = makeHarness({ ready: [] });
  const out = await h.byName.npu_run.execute({ role: 'chat', prompt: '把「早上好」翻成英文' });
  assert.match(out, /正在加载模型/);
  assert.match(out, /20–30 秒后/);
  assert.deepEqual(h.calls.ensure, ['chat-cuda']);
  assert.equal(h.calls.fetch.length, 0);
});

test('槽位就绪：请求打到 /chat/completions，model=alias，默认关思考，返回结果', async () => {
  const h = makeHarness();
  const out = await h.byName.npu_run.execute({ role: 'chat', prompt: '把「早上好」翻成英文' });
  assert.equal(h.calls.fetch.length, 1);
  const { url, options } = h.calls.fetch[0];
  assert.equal(url, 'http://127.0.0.1:47300/v1/chat/completions');
  const body = JSON.parse(options.body);
  assert.equal(body.model, 'chat');
  assert.equal(body.stream, false);
  assert.equal(body.chat_template_kwargs.enable_thinking, false);
  assert.match(out, /本地模型的结果/);
  assert.match(out, /role=chat/);
});

test('json=true 时请求体带 response_format；maxTokens 被夹取', async () => {
  const h = makeHarness();
  await h.byName.npu_run.execute({ role: 'chat', prompt: '抽取人名', json: true, maxTokens: 999999 });
  const body = JSON.parse(h.calls.fetch[0].options.body);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.max_tokens, 4096);
});

test('未知 role：不发请求，报错里给当前可用清单与 npu_roles', async () => {
  const h = makeHarness();
  const out = await h.byName.npu_run.execute({ role: 'summarize', prompt: 'x' });
  assert.equal(h.calls.fetch.length, 0);
  assert.match(out, /没有 role/);
  assert.match(out, /npu_roles/);
});

test('embed 槽被当成生成 role：明确拒绝并指路', async () => {
  const h = makeHarness({ ready: [] });
  const out = await h.byName.npu_run.execute({ role: 'memory', prompt: 'x' });
  assert.match(out, /向量检索/);
  assert.equal(h.calls.fetch.length, 0);
});

test('输入超预算：拒绝并建议分段，而不是让模型答非所问', async () => {
  const h = makeHarness({ slots: [baseSlot({ role: 'chat', alias: 'chat', contextWindow: 100 })] });
  const out = await h.byName.npu_run.execute({ prompt: '长'.repeat(500) });
  assert.match(out, /超过/);
  assert.match(out, /拆小/);
  assert.equal(h.calls.fetch.length, 0);
});

test('后端 404：提示模型可能被切换，先 npu_roles', async () => {
  const h = makeHarness({
    fetch: async () => ({
      ok: false,
      status: 404,
      async text() { return JSON.stringify({ error: { message: 'model is not enabled in the active runtime（可用：x）' } }); },
    }),
  });
  const out = await h.byName.npu_run.execute({ role: 'chat', prompt: 'x' });
  assert.match(out, /npu_roles/);
  assert.match(out, /not enabled|model/);
});

test('只出思考、content 为空：明确标注这是坑，不当答案返回', async () => {
  const h = makeHarness({
    fetch: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ model: 'chat', choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '想了很久' } }] });
      },
    }),
  });
  const out = await h.byName.npu_run.execute({ role: 'chat', prompt: 'x', maxTokens: 16 });
  assert.match(out, /只输出了思考过程/);
  assert.match(out, /想了很久/);
});

test('npu_roles：输出是紧凑 JSON，只用配置事实，不泄露路径', async () => {
  const h = makeHarness();
  const raw = await h.byName.npu_roles.execute();
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed.roles));
  assert.ok(parsed.roles.find((r) => r.role === 'memory').embed);
  assert.ok(parsed.roles.find((r) => r.role === 'vision').multimodal);
  assert.ok(parsed.hint.includes('npu_run'));
  assert.equal(raw.includes('D:\\\\models'), false, '不要泄露本机绝对路径');
});

test('npu_vision：没配 mmproj 且未指定 role 时拒绝并解释原因', async () => {
  const h = makeHarness({ slots: [baseSlot({ role: 'chat', alias: 'chat' })] });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-vision-'));
  const file = path.join(tmp, 'a.png');
  fs.writeFileSync(file, PNG_BYTES);
  const out = await h.byName.npu_vision.execute({ path: file });
  assert.match(out, /mmproj|多模态/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('npu_vision：把图片放进 messages 的 image_url，走 vision 槽', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-vision-'));
  const file = path.join(tmp, 'shot.png');
  fs.writeFileSync(file, PNG_BYTES);
  const h = makeHarness();
  const out = await h.byName.npu_vision.execute({ path: file, question: '图里写了什么' });
  assert.equal(h.calls.fetch.length, 1);
  const body = JSON.parse(h.calls.fetch[0].options.body);
  assert.equal(body.model, 'vision');
  const parts = body.messages[0].content;
  assert.equal(Array.isArray(parts), true);
  assert.equal(parts[0].type, 'text');
  assert.equal(parts[1].type, 'image_url');
  assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
  assert.match(out, /本地模型的结果/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('image-input：识别真实 PNG，拒绝伪图片与超大文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'npu-img-'));
  const png = path.join(tmp, 'ok.png');
  fs.writeFileSync(png, PNG_BYTES);
  const got = readImageAsDataUrl(png);
  assert.equal(got.mime, 'image/png');
  assert.match(got.dataUrl, /^data:image\/png;base64,/);

  const fake = path.join(tmp, 'fake.png');
  fs.writeFileSync(fake, Buffer.from('这不是图片'));
  assert.throws(() => readImageAsDataUrl(fake), /不像图片/);

  const txt = path.join(tmp, 'a.txt');
  fs.writeFileSync(txt, PNG_BYTES);
  assert.throws(() => readImageAsDataUrl(txt), /不支持的图片格式/);

  const big = path.join(tmp, 'big.png');
  fs.writeFileSync(big, Buffer.concat([PNG_BYTES, Buffer.alloc(64)]));
  assert.throws(() => readImageAsDataUrl(big, { maxBytes: 16 }), /超过上限/);

  assert.throws(() => readImageAsDataUrl(path.join(tmp, 'missing.png')), /不存在/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('系统提示注入：指向 npu_roles，且不含具体模型名', () => {
  const text = buildSystemSection();
  assert.match(text, /npu_roles/);
  assert.match(text, /npu_run/);
  assert.match(text, /npu_vision/);
  assert.match(text, /warming/);
  for (const banned of ['Ling', 'Qwen', 'WeMM', 'Hy-MT', 'LFM3']) {
    assert.equal(text.includes(banned), false, `系统提示里不该出现模型名「${banned}」`);
  }
});