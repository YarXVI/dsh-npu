/**
 * 端到端：BackendService 选好后端 → NpuSupervisor 用它起进程 → 通过代理发一次翻译请求。
 * 这一步验证「面板点『用这个模型』」之后真正会发生什么。
 */
import { BackendService } from '../lib/backend-service.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const ROOT = process.env.DSH_NPU_DATA || 'D:/dsh-npu-data'

const svc = new BackendService({ root: ROOT, log: (m) => console.log('[svc]', m) })
await svc.inspect()
const r = await svc.resolve()
if (!r.chosen) {
  console.error('没有可用后端:', r.skipped)
  process.exit(2)
}
const models = svc.listModels()
if (!models.length) { console.error('mods 里没有模型'); process.exit(2) }

const slot = svc.slotFor(r.chosen.id, models[0].path)
console.log('后端:', r.chosen.id, '| 模型:', models[0].file)

const sup = new NpuSupervisor({
  exePath: r.exe,
  frontPort: 0,
  bindHost: '127.0.0.1',
  readyTimeoutSec: 120,
  slots: [slot],
  log: (m) => console.log('[sup]', m),
})

const front = await sup.start()
console.log('代理:', front)

try {
  const t0 = Date.now()
  const res = await fetch(`${front}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: models[0].path,
      messages: [
        { role: 'system', content: '把用户输入翻译成简体中文，只输出译文。' },
        { role: 'user', content: 'The tag list has 12 entries and was updated 13 hours ago.' },
      ],
      stream: false,
      max_tokens: 120,
      temperature: 0.1,
    }),
  })
  const text = await res.text()
  console.log('HTTP', res.status, `(${Date.now() - t0} ms)`)
  try {
    const j = JSON.parse(text)
    console.log('译文:', (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || text.slice(0, 200))
    console.log('usage:', JSON.stringify(j.usage))
  } catch {
    console.log('原始返回:', text.slice(0, 300))
  }

  const st = await (await fetch(front.replace(/\/v1$/, '') + '/npu/status')).json()
  console.log('状态:', JSON.stringify(st.slots))
} finally {
  sup.dispose()
}
