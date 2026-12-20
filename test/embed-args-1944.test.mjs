/**
 * 1.9.44 修 D-2：embedding 槽位必须传 `--embeddings` / INI `embeddings = true`
 *
 * 实测现场（真机 CUDA b12100 + WeMM-Embedding-2B-Q4_K_M）：
 *   INI 不带 embeddings       → POST /v1/embeddings 返回 **501**
 *   INI 带 embeddings = true  → HTTP 200，dim=2048
 *
 * 根因：llama.cpp 默认不启用 embedding 端点，必须显式开。
 * 插件里 `slot.embed` 这个配置位早就存在（config.mjs 还校验它只能挂非 LLM 槽位），
 * 但**从来没被翻译成启动参数**——router 路径和单进程路径都漏了。
 * 于是所有 embedding 槽位请求时恒 501，而面板显示一切正常。
 * （index.js 里那句注释「memory 走 embeddings 是 501」就是这个症状。）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPresetIni } from '../lib/router-agent.mjs'

const baseSlot = (over = {}) => ({
  id: 'embed-llamacpp-cuda',
  backend: 'llamacpp-cuda',
  alias: 'embed',
  enabled: true,
  model: 'D:\\mods\\WeMM-Embedding-2B-Q4_K_M.gguf',
  contextWindow: 2048,
  args: ['-m', '{model}', '-c', '2048', '-ngl', 'all', '--no-webui'],
  ...over,
})

test('D-2：embed:true 的槽位在 router INI 里必须有 embeddings = true', () => {
  const ini = buildPresetIni([baseSlot({ embed: true })]).text
  assert.match(ini, /^embeddings\s*=\s*true$/m,
    'embed:true 却没写 embeddings=true —— /v1/embeddings 会恒 501')
})

test('D-2：非 embedding 槽位不能带 embeddings（避免无谓开启）', () => {
  const ini = buildPresetIni([baseSlot({ embed: false, model: 'D:\\mods\\Ling-3.0.gguf' })]).text
  assert.doesNotMatch(ini, /embeddings/, 'LLM 槽位不该出现 embeddings')
})

test('D-2：embed 未声明时不能凭空写 embeddings', () => {
  const s = baseSlot()
  delete s.embed
  const ini = buildPresetIni([s]).text
  assert.doesNotMatch(ini, /embeddings/, '未声明 embed 就不该写这个键')
})

test('D-2：embeddings 与其他每模型参数共存且不重复', () => {
  const ini = buildPresetIni([baseSlot({ embed: true })])
  const text = ini.text
  // 同一段里 embeddings 只能出现一次（llama.cpp 取最后一条，重复会掩盖用户意图）
  const hits = text.split(/\r?\n/).filter((l) => /^embeddings\s*=/.test(l.trim()))
  assert.equal(hits.length, 1, 'embeddings 写了多次：' + JSON.stringify(hits))
  // ctx-size / n-gpu-layers 仍在
  assert.match(text, /ctx-size\s*=\s*2048/)
  assert.match(text, /n-gpu-layers\s*=\s*all/)
})

test('D-2：混合场景——embed 段有、chat 段没有', () => {
  const ini = buildPresetIni([
    baseSlot({ id: 'a', alias: 'embed', embed: true }),
    baseSlot({ id: 'b', alias: 'chat', embed: false, model: 'D:\\mods\\Ling-3.0.gguf' }),
  ]).text
  const sections = ini.split(/^\[/m).slice(1)
  const embedSec = sections.find((s) => s.startsWith('embed]'))
  const chatSec = sections.find((s) => s.startsWith('chat]'))
  assert.ok(embedSec, '缺少 embed 段')
  assert.ok(chatSec, '缺少 chat 段')
  assert.match(embedSec, /embeddings\s*=\s*true/, 'embed 段必须开 embeddings')
  assert.doesNotMatch(chatSec, /embeddings/, 'chat 段不该开 embeddings')
})

test('D-2：通过模板透传的 --embeddings 不会与显式键重复', () => {
  // 用户可能在 startup-args 模板里自己写了 --embeddings，
  // 这时 emit() 的去重必须保证 INI 里只有一条。
  const ini = buildPresetIni([baseSlot({
    embed: true,
    args: ['-m', '{model}', '--embeddings', '-c', '2048', '-ngl', 'all'],
  })]).text
  const hits = ini.split(/\r?\n/).filter((l) => /^embeddings\s*=/.test(l.trim()))
  assert.equal(hits.length, 1, '显式键 + 模板透传导致重复：' + JSON.stringify(hits))
})
