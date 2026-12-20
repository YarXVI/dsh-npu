/**
 * 第六轮审查回归（lead 自审）：启动参数替换、embedding 路径误判、Agent 任务/预算、INI 别名去重。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { substituteArgs } from '../lib/startup-args.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { createAgentToolDefs } from '../lib/agent-tools-service.mjs'

test('R6-LEAD-01：启动参数替换不解释 String.replace 特殊序列，且不二次展开路径里的占位符', () => {
  const models = [
    'D:/models/qwen$&4b.gguf',
    'D:/models/qwen$' + String.fromCharCode(96) + 'x.gguf',
    "D:/models/qwen$'x.gguf",
    'D:/models/qwen$$x.gguf',
    'D:/models/qwen{port}4b.gguf',
  ]
  for (const model of models) {
    const got = substituteArgs(['-m', '{model}', '--alias', '{serveModel}', '--port', '{port}'], { model, port: 8123 })
    assert.equal(got[0], '-m')
    assert.equal(got[1], model, '模型路径必须原样保留：' + model)
    assert.equal(got[2], '--alias')
    assert.equal(got[3], model, 'serveModel 缺省回退 model 也必须原样')
    assert.equal(got[4], '--port')
    assert.equal(got[5], '8123', '路径里字面 {port} 不能再被当占位符替换')
  }
  assert.deepEqual(substituteArgs(['{model}', '{mmproj}', '{ctx}'], { model: 'm', mmproj: 'p', ctx: 4096 }), ['m', 'p', '4096'])
  assert.deepEqual(substituteArgs(['{unknown}'], { model: 'm' }), ['{unknown}'])
})

test('R6-LEAD-02：父目录名含 embed 的普通对话模型不得被误改成向量槽位', () => {
  const out = normalizeConfig({
    schema: 2, dataRoot: 'D:/r6', backendPref: 'llamacpp-cuda',
    slots: [{
      id: 'chat', backend: 'llamacpp-cuda', model: 'D:/embedded-models/qwen3-4b.gguf',
      role: 'chat', alias: 'chat', enabled: true, llm: true, embed: false,
      mmproj: 'D:/m/mmproj.gguf', contextWindow: 4096,
    }],
  })
  const s = out.config.slots[0]
  assert.equal(s.llm, true)
  assert.equal(s.embed, false)
  assert.equal(s.mmproj, 'D:/m/mmproj.gguf')
  assert.ok(!out.warnings.some((w) => /是 embedding 模型/.test(w)), '父目录名不能触发 embedding 模型自动改配')
  // 对照：模型文件名本身是 embedding 模型仍按原行为改成向量槽位
  const ctl = normalizeConfig({
    schema: 2, dataRoot: 'D:/r6', backendPref: 'llamacpp-cuda',
    slots: [{ id: 'm', backend: 'llamacpp-cuda', model: 'D:/models/embed-gemma-300m.gguf', role: 'memory', alias: 'memory', enabled: true, llm: true, embed: false }],
  })
  assert.equal(ctl.config.slots[0].llm, false)
  assert.equal(ctl.config.slots[0].embed, true)
})

test('R6-LEAD-03/04：未知 task 拒绝，system 与看图提问计入输入预算', async () => {
  const mk = (extra = {}) => ({ id: 'chat', backend: 'llamacpp-cuda', role: 'chat', alias: 'chat', name: 'chat', model: 'D:/m/chat.gguf', enabled: true, llm: true, embed: false, contextWindow: 1024, ...extra })
  const chat = mk({ tasks: ['translate', 'chat'] })
  const vision = mk({ id: 'vision', role: 'vision', alias: 'vision', name: 'vision', model: 'D:/m/vision.gguf', tasks: ['caption'], mmproj: 'D:/m/mmproj.gguf' })
  const config = { slots: [chat, vision], backendPref: 'llamacpp-cuda' }
  const status = { slots: [{ id: 'chat', ready: true, running: true }, { id: 'vision', ready: true, running: true }] }
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }) }
  }
  const defs = createAgentToolDefs({
    getConfig: () => config, getStatus: () => status, getFrontUrl: () => 'http://127.0.0.1:1/v1',
    fetchImpl, log: () => {}, readImageFile: () => ({ dataUrl: 'data:image/png;base64,AA==', bytes: 4, mime: 'image/png' }),
  })
  const run = defs.find((d) => d.name === 'npu_run')
  const see = defs.find((d) => d.name === 'npu_vision')
  const badTask = await run.execute({ task: 'embeddings', prompt: 'hi' })
  assert.match(String(badTask), /未知 task/)
  assert.match(String(badTask), /translate/)
  assert.equal(calls.length, 0, '未知 task 不能静默回退成 chat 请求')
  const typo = await run.execute({ role: 'chat', task: 'tranlate', prompt: 'hi' })
  assert.match(String(typo), /未知 task/)
  assert.equal(calls.length, 0)

  const hugeSystem = await run.execute({ task: 'translate', prompt: 'hi', system: 'x'.repeat(5000) })
  assert.match(String(hugeSystem), /超过 role=chat 的预算/)
  assert.equal(calls.length, 0, 'system 超预算不得发出请求')
  const ok = await run.execute({ task: 'translate', prompt: 'hi', system: '简短系统提示' })
  assert.match(String(ok), /ok/)
  assert.equal(calls.length, 1, 'control 请求应已发出；实际返回：' + String(ok))
  assert.equal(calls[0].body.messages[0].role, 'system')
  assert.equal(calls[0].body.messages[0].content, '简短系统提示')

  const hugeQuestion = await see.execute({ path: 'D:/tmp/a.png', question: 'x'.repeat(5000) })
  assert.match(String(hugeQuestion), /超过 role=vision 的预算/)
  assert.equal(calls.length, 1, '看图提问超预算不得发出请求')
})

test('R6-LEAD-05：别名去重后缀不能与另一个槽位已占用的 alias 撞段名', () => {
  const slots = [
    { id: 'a', alias: 'same', model: 'D:/m/a.gguf' },
    { id: 'b', alias: 'same#2', model: 'D:/m/b.gguf' },
    { id: 'c', alias: 'same', model: 'D:/m/c.gguf' },
  ]
  const r = buildPresetIni(slots)
  assert.deepEqual(r.sections.map((x) => x.section), ['same', 'same#2', 'same#3'])
  for (const model of ['D:/m/a.gguf', 'D:/m/b.gguf', 'D:/m/c.gguf']) assert.ok(r.text.includes('model = ' + model))
})
