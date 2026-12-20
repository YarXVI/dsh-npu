import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) api 增加三个调用
rep("""      async save(body) {""",
    """      async backends() {
        const r = await fetch(`${ROUTE}/backends`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.error) throw new Error((j && j.error) || `HTTP ${r.status}`)
        return j
      },
      async mods() {
        const r = await fetch(`${ROUTE}/mods`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.error) throw new Error((j && j.error) || `HTTP ${r.status}`)
        return j
      },
      async useModel(name) {
        const r = await fetch(`${ROUTE}/model`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name })
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.ok === false) throw new Error((j && j.error) || `HTTP ${r.status}`)
        return j
      },
      async download(req) {
        const r = await fetch(`${ROUTE}/mods/download`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req)
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || j.ok === false) throw new Error((j && j.error) || `HTTP ${r.status}`)
        return j
      },
      async save(body) {""",
    'api')

# 2) 面板状态里加硬件/后端/模型
rep("""        const models = (state && state.models) || []""",
    """        const models = (state && state.models) || []
        const hw = (state && state.backends && state.backends.hardware) || null
        const plan = (state && state.backends && state.backends.plan) || []
        const chosen = (state && state.backends && state.backends.chosen) || null
        const skippedBe = (state && state.backends && state.backends.skipped) || []
        const modsList = (state && state.mods && state.mods.models) || []
        const modsDir = (state && state.mods && state.mods.dir) || ''
        const gpuLabel = hw && hw.gpus ? hw.gpus.filter((g) => !g.virtual).map((g) => `${g.name}（${g.vendor || '未知'}）`).join('，') : ''
        const npuLabel = hw && hw.npus ? hw.npus.map((n) => `${n.name}（${n.vendor || '未知'}）`).join('，') : ''""",
    'derived')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client api + derived state')
