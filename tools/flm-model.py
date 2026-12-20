import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

old = """      if (req.method === 'POST' && suffix === 'model') {
        const svc = backendService()
        const body = await readBody(req)
        const name = body && body.name"""

new = """      if (req.method === 'POST' && suffix === 'model') {
        const svc = backendService()
        const body = await readBody(req)

        // FLM 的模型在它自己的目录里，切换就是改槽位的 model 字段
        if (body && body.backend === 'flm') {
          const name = String(body.name || '')
          if (!name) { json(400, { ok: false, error: '缺模型名' }); return }
          const slots = (cfg.slots || []).slice()
          const idx = slots.findIndex((x) => x.llm !== false)
          if (idx < 0) { json(400, { ok: false, error: '没有可切换的 FLM 槽位' }); return }
          slots[idx].model = name
          saveConfig({ slots })
          if (sup) sup.updateSlots(enabledSlots())
          json(200, { ok: true, backend: 'flm', model: name })
          return
        }

        const name = body && body.name"""

assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('flm model switch route')
