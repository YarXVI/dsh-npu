import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

anchor = "      json(404, { ok: false, error: { message: 'GET state, POST config' } })"
assert anchor in s, 'anchor not found'

warm = """      if (req.method === 'POST' && suffix === 'warm') {
        const body = await readBody(req)
        const id = body && body.id
        if (!sup) { json(503, { ok: false, error: { message: '代理未启动' } }); return }
        const slot = sup.slots.get(id)
        if (!slot) { json(404, { ok: false, error: { message: '未知槽位 ' + id } }); return }
        try {
          await sup.ensure(id)
          json(200, { ok: true, status: sup.status() })
        } catch (e) {
          json(500, { ok: false, error: { message: String((e && e.message) || e) } })
        }
        return
      }
"""

s = s.replace(anchor, warm + anchor)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('warm endpoint added')
