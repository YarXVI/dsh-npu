import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) api 增加 setBackend
rep("      async useModel(name) {",
    """      async setBackend(id) {
        const r = await fetch(`${ROUTE}/backend`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id })
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
        return j
      },
      async useModel(name) {""",
    'api setBackend')

# 2) 后端链每行加「用这个」按钮；顶部加「自动选择」
rep("""              ? h('div', { className: 'dnp-list' }, plan.map((p, i) => h('div', {
                  key: p.id, className: 'dnp-item'
                },
                  h('div', { className: 'dnp-item-main' },
                    h('div', { className: 'dnp-item-title' },
                      (chosen && chosen.id === p.id ? '● ' : (i + 1) + '. ') + p.label),
                    h('div', { className: 'dnp-item-meta' }, p.reason)),
                  chosen && chosen.id === p.id
                    ? h('span', { className: 'dnp-pill on' }, h('i'), '使用中')
                    : null)))""",
    """              ? h('div', { className: 'dnp-list' }, plan.map((p, i) => h('div', {
                  key: p.id, className: 'dnp-item'
                },
                  h('div', { className: 'dnp-item-main' },
                    h('div', { className: 'dnp-item-title' },
                      (chosen && chosen.id === p.id ? '● ' : (i + 1) + '. ') + p.label),
                    h('div', { className: 'dnp-item-meta' }, p.reason)),
                  chosen && chosen.id === p.id
                    ? h('span', { className: 'dnp-pill on' }, h('i'), '使用中')
                    : h('button', {
                        className: 'dnp-btn', style: { padding: '3px 10px', fontSize: 12 },
                        disabled: busy,
                        title: '固定使用这个后端',
                        onClick: async () => {
                          setBusy(true); setNote('正在切换后端…'); setError('')
                          try {
                            const r = await api.setBackend(p.id)
                            setNote(r.ok ? ('已切换到 ' + r.chosen.label) : '切换失败：' + (r.skipped[0] && r.skipped[0].reason))
                            await load(false)
                          } catch (e) { setError('切换失败：' + e.message) } finally { setBusy(false) }
                        }
                      }, '用这个')))""",
    'per-row button')

# 3) 列表下面补一行：自动选择 / 当前偏好
rep("""              : h('div', { className: 'dnp-hint' }, '还没探测'),""",
    """              : h('div', { className: 'dnp-hint' }, '还没探测'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dnp-hint', style: { margin: 0 } },
                '当前偏好：' + ((state.config.backendPref && state.config.backendPref !== 'auto') ? state.config.backendPref : '自动跟着硬件走')),
              h('button', {
                className: 'dnp-btn', style: { padding: '3px 10px', fontSize: 12 },
                disabled: busy,
                onClick: async () => {
                  setBusy(true); setNote('正在恢复自动选择…'); setError('')
                  try { await api.setBackend('auto'); await load(false); setNote('已恢复自动选择') }
                  catch (e) { setError('失败：' + e.message) } finally { setBusy(false) }
                }
              }, '改回自动')),""",
    'auto row')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('client: backend picker + auto reset')
