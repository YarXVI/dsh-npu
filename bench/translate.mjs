/**
 * 翻译模型对比：同一批句子，跑多个 FLM 模型，记录输出与耗时。
 * 用法：node bench/translate.mjs [model ...]
 * 输出：bench/out/translate.json + 控制台表格
 */
import fs from 'node:fs'
import path from 'node:path'
import { NpuSupervisor } from '../lib/supervisor.mjs'

// 1.9.81：不写死某台机器的路径；FLM_EXE 优先，其次交给 PATH
const EXE = process.env.FLM_EXE || 'flm.exe'
const OUT = path.join(import.meta.dirname, 'out')
fs.mkdirSync(OUT, { recursive: true })

const SEGMENTS = [
  { id: 'ui-1', src: 'Save changes', lang: 'zh' },
  { id: 'ui-2', src: 'The request timed out after 30 seconds. Please try again.', lang: 'zh' },
  { id: 'tech-1', src: 'We use a lightweight ONNX runtime that runs entirely on the NPU, so your data never leaves the device.', lang: 'zh' },
  { id: 'ui-3', src: 'Click the gear icon in the top-right corner to open settings.', lang: 'zh' },
  { id: 'tech-2', src: 'This is a breaking change; existing plugins must be updated before upgrading.', lang: 'zh' },
  { id: 'num-1', src: 'Three out of five users reported that the update made the app slower.', lang: 'zh' },
  { id: 'idiom-1', src: 'He bit off more than he could chew.', lang: 'zh' },
  { id: 'err-1', src: 'Error 403: permission denied.', lang: 'zh' },
  { id: 'date-1', src: '2026-10-25 00:40:33', lang: 'zh' },
  { id: 'long-1', src: 'The quick brown fox jumps over the lazy dog, and then it keeps running until the sun goes down behind the hills.', lang: 'zh' },
  { id: 'code-1', src: 'Run npm install dsh-npu to add the plugin to your profile.', lang: 'zh' },
  { id: 'zh-1', src: '她昨天在会议上提出的方案，被所有人一致通过了。', lang: 'en' }
]

const LANGS = { zh: '简体中文', en: 'English' }

/** 每个模型的 prompt 形态不一样，按家族给 */
function buildBody(model, seg) {
  const target = LANGS[seg.lang]
  if (/hy-?mt/i.test(model)) {
    return {
      model,
      think: false,
      temperature: 0.7,
      top_p: 0.6,
      top_k: 20,
      repetition_penalty: 1.05,
      max_tokens: 512,
      messages: [
        { role: 'system', content: `将以下文本翻译为${target}，注意只需要输出翻译后的结果，不要额外解释。输出必须全部使用${target}。` },
        { role: 'user', content: seg.src }
      ]
    }
  }
  if (/translategemma/i.test(model)) {
    return {
      model,
      think: false,
      temperature: 0.2,
      max_tokens: 512,
      messages: [
        { role: 'user', content: `Translate the following text into ${target}. Output only the translation, without any explanation.\n\n${seg.src}` }
      ]
    }
  }
  return {
    model,
    think: false,
    temperature: 0.2,
    max_tokens: 512,
    messages: [
      { role: 'system', content: `You are a translator. Translate the user's text into ${target}. Output only the translation, no explanation.` },
      { role: 'user', content: seg.src }
    ]
  }
}

async function runModel(model) {
  const sup = new NpuSupervisor({
    exePath: EXE,
    readyTimeoutSec: 300,
    slots: [{ id: 'm', model, idleSec: 0, args: ['serve', '{model}', '--port', '{port}', '--quiet'] }],
    log: () => {}
  })
  const front = await sup.start()
  const rows = []
  try {
    await sup.ensure('m')
    for (const seg of SEGMENTS) {
      const t0 = Date.now()
      let text = ''
      let usage = null
      try {
        const res = await fetch(`${front}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...buildBody(model, seg), stream: false })
        })
        const j = await res.json()
        text = j?.choices?.[0]?.message?.content ?? ''
        usage = j?.usage ?? null
      } catch (e) {
        text = `[ERROR] ${e.message}`
      }
      rows.push({ ...seg, out: text.trim(), ms: Date.now() - t0, usage })
    }
  } finally {
    sup.dispose()
  }
  return rows
}

const models = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['hy-mt2-flash:1.8b', 'translategemma:4b', 'qwen3.5:0.8b', 'qwen3:0.6b']

const report = {}
for (const m of models) {
  process.stdout.write(`\n=== ${m} ===\n`)
  try {
    const rows = await runModel(m)
    report[m] = rows
    for (const r of rows) {
      const preview = r.out.replace(/\s+/g, ' ').slice(0, 60)
      console.log(`${r.id.padEnd(9)} ${String(r.ms).padStart(6)}ms  ${preview}`)
    }
    const avg = Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length)
    console.log(`avg ${avg}ms`)
  } catch (e) {
    console.log('FAILED:', e.message)
    report[m] = { error: e.message }
  }
}

fs.writeFileSync(path.join(OUT, 'translate.json'), JSON.stringify(report, null, 2))
console.log('\nwrote', path.join(OUT, 'translate.json'))
