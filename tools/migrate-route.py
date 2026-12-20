import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

anchor = "      if (req.method === 'POST' && suffix === 'mods/open') {"
assert anchor in s

block = """      if (req.method === 'POST' && suffix === 'flm/migrate') {
        try {
          const r = await backendService().migrateFlmDir()
          json(200, { ok: true, ...r })
        } catch (e) {
          json(500, { ok: false, error: String((e && e.message) || e) })
        }
        return
      }

"""
s = s.replace(anchor, block + anchor, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('migrate route added')
