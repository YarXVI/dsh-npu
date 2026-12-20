import io

p = 'D:/工作区/dsh-npu/client.js'
s = io.open(p, encoding='utf-8').read()

anchor = """          h(Row, { label: '访问 token' },"""
assert anchor in s

block = """          /* ---------------- 硬件与后端 ---------------- */
          h(Row, { label: '显卡 / NPU' },
            h('div', { className: 'dnp-hint', style: { marginTop: 0 } },
              gpuLabel || '没探到显卡'),
            h('div', { className: 'dnp-hint' },
              npuLabel ? 'NPU：' + npuLabel : 'NPU：无'),
            h('button', {
              className: 'dnp-btn', style: { padding: '4px 10px', fontSize: 12, marginTop: 6 },
              disabled: busy,
              onClick: async () => {
                setBusy(true); setNote('正在探测后端…'); setError('')
                try {
                  const r = await api.backends()
                  setNote(r.chosen ? '当前后端：' + r.chosen.label : '没有可用后端')
                } catch (e) { setError('探测失败：' + e.message) } finally { setBusy(false) }
              }
            }, '重新探测')),

          h(Row, { label: '后端链' },
            plan.length
              ? h('div', null, plan.map((p, i) => h('div', {
                  key: p.id, className: 'dnp-hint', style: { marginTop: i ? 2 : 0 }
                }, `${i + 1}. ${p.label} — ${p.reason}`)))
              : h('div', { className: 'dnp-hint' }, '还没探测'),
            chosen
              ? h('div', { className: 'dnp-ok', style: { paddingTop: 4 } }, '✓ 正在使用：' + chosen.label)
              : null,
            skippedBe.length
              ? h('div', { style: { paddingTop: 4 } }, skippedBe.map((s) => h('div', {
                  key: s.id, className: 'dnp-hint'
                }, '跳过 ' + s.id + '：' + s.reason)))
              : null),

          /* ---------------- 模型目录（mods） ---------------- */
          h(Row, { label: '模型（mods）' },
            h('div', { className: 'dnp-hint', style: { marginTop: 0 } }, '目录：' + (modsDir || '（未知）')),
            modsList.length
              ? h('div', { style: { marginTop: 6 } }, modsList.map((m) => h('div', {
                  key: m.path, className: 'dnp-hint'
                }, `· ${m.file}　${m.sizeMB} MB${m.quant ? '　' + m.quant : ''}${m.params ? '　' + m.params : ''}`)))
              : h('div', { className: 'dnp-hint', style: { marginTop: 6 } },
                  '还没有模型。把 .gguf 放进上面这个目录，或点下面的按钮从镜像下载。'),
            modsList.length
              ? h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
                  h('select', {
                    className: 'dnp-input', style: { maxWidth: 320 }, defaultValue: modsList[0].file,
                    onChange: (e) => { setNote(''); e.target.dataset.picked = e.target.value }
                  }, modsList.map((m) => h('option', { key: m.file, value: m.file }, m.file))),
                  h('button', {
                    className: 'dnp-btn', disabled: busy,
                    onClick: async (e) => {
                      const sel = e.currentTarget.parentNode.querySelector('select')
                      const name = sel && sel.value
                      setBusy(true); setNote('正在切到该模型…'); setError('')
                      try {
                        const r = await api.useModel(name)
                        setNote('已切换到 ' + r.model + '（后端 ' + r.backend + '）')
                      } catch (err) { setError('切换失败：' + err.message) } finally { setBusy(false) }
                    }
                  }, '用这个模型'))
              : null,
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
              h('input', {
                className: 'dnp-input', style: { maxWidth: 320 }, id: 'dnpDlRepo',
                placeholder: '镜像下载：owner/repo（如 Qwen/Qwen2.5-1.5B-Instruct-GGUF）'
              }),
              h('input', {
                className: 'dnp-input', style: { maxWidth: 260 }, id: 'dnpDlFile',
                placeholder: '文件名.gguf'
              }),
              h('button', {
                className: 'dnp-btn', disabled: busy,
                onClick: async (e) => {
                  const box = e.currentTarget.parentNode
                  const repo = box.querySelector('#dnpDlRepo').value.trim()
                  const file = box.querySelector('#dnpDlFile').value.trim()
                  if (!repo || !file) { setError('要填 owner/repo 和文件名'); return }
                  setBusy(true); setNote('正在从镜像下载 ' + file + ' …'); setError('')
                  try {
                    const r = await api.download({ repo, file })
                    setNote('下载完成：' + (r.skipped ? '文件已存在' : r.sizeMB + ' MB'))
                  } catch (err) { setError('下载失败：' + err.message) } finally { setBusy(false) }
                }
              }, '下载')),
            h('div', { className: 'dnp-hint' }, '只走 hf-mirror / 魔搭，不直连 huggingface.co。'))),

          h(Row, { label: '访问 token' },"""

s = s.replace(anchor, block, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('panel sections added')
