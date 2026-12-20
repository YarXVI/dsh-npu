/**
 * 1.9.84：面板模型搜索 → 选量化 → 下载（用户要求「搜索、选择、下载、刷新、启动」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, response, flush, harness, byTestId, text, writes, button } from './client-harness.mjs'

const slots = { ok: true, slots: [], taskCatalog: [], currentBackend: 'llamacpp-cuda', currentMultiModel: true, currentMaxSlots: null, currentSlotsUsed: 0, capabilities: [] }

/** 1.9.123：模型库已按当前框架切换显示；模型下载卡片只在 llama.cpp 框架下出现 */
function llamaFixture() {
  const f = fixture()
  f.config = { ...f.config, backendPref: 'llamacpp-vulkan' }
  f.inference = { ...f.inference, selected: 'llamacpp-vulkan' }
  return f
}

function hubHarness() {
  const f = llamaFixture()
  return harness((u) => {
    const s = String(u)
    if (s.endsWith('/model/search')) {
      return response({ ok: true, items: [
        { id: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', downloads: 989584, likes: 221, tags: ['gguf'] },
        { id: 'bartowski/Qwen2.5-7B-Instruct-GGUF', downloads: 12000, likes: 55, tags: ['gguf'] },
      ] })
    }
    if (s.endsWith('/model/files')) {
      return response({ ok: true, files: [
        { path: 'qwen2.5-1.5b-instruct-q4_k_m.gguf', size: 1000000000, quant: 'Q4_K_M', mmproj: false },
        { path: 'mmproj-qwen2.5-f16.gguf', size: 600000000, quant: 'F16', mmproj: true },
      ] })
    }
    if (s.endsWith('/model/download')) return response({ ok: true, file: 'qwen2.5-1.5b-instruct-q4_k_m.gguf' })
    if (s.includes('/slots')) return response(slots)
    return response(f)
  })
}

test('1.9.84：搜索模型 → 选量化 → 下载（请求体带 repo + file）', async () => {
  const app = hubHarness()
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()

  const q = byTestId(app, 'dnp-hub-q')
  assert.ok(q, '缺少搜索输入框')
  q.props.onChange({ target: { value: 'qwen2.5 gguf' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()

  const item = byTestId(app, 'dnp-hub-item-Qwen/Qwen2.5-1.5B-Instruct-GGUF')
  assert.ok(item, '搜索结果里应出现仓库')
  button(app, '选量化').props.onClick()
  await flush(6)
  app.render()

  assert.ok(byTestId(app, 'dnp-hub-file-qwen2.5-1.5b-instruct-q4_k_m.gguf'), '应列出 GGUF 文件')
  const dl = app.nodes((n) => n.type === 'button' && text(n).trim() === '下载')[0]
  assert.ok(dl, '缺少下载按钮；现有按钮：' + app.nodes((n) => n.type === 'button').map((n) => text(n).trim()).join(' | '))
  dl.props.onClick()
  await flush(6)

  const post = writes(app).find((c) => String(c.url).endsWith('/model/download'))
  assert.ok(post, '应 POST model/download')
  const body = JSON.parse(post.options.body)
  assert.equal(body.repo, 'Qwen/Qwen2.5-1.5B-Instruct-GGUF')
  assert.deepEqual(body.files, ['qwen2.5-1.5b-instruct-q4_k_m.gguf'], 'GGUF 走 files 数组（分片也用它）')
  app.dispose()
})

test('1.9.84：搜索失败给出可读错误（不白屏）', async () => {
  const f = llamaFixture()
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/model/search')) return response({ ok: false, error: { message: '镜像接口返回 HTTP 502' } }, 502)
    if (s.includes('/slots')) return response(slots)
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-hub-q').props.onChange({ target: { value: 'qwen' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()
  const err = byTestId(app, 'dnp-hub-error')
  assert.ok(err, '应显示错误')
  assert.match(text(err), /502|HTTP/)
  app.dispose()
})

test('1.9.121：关键词回车后直接在弹窗里选仓库/文件，不把下载卡片撑开', async () => {
  const app = hubHarness()
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()

  byTestId(app, 'dnp-hub-q').props.onChange({ target: { value: 'qwen2.5 gguf' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()

  const picker = byTestId(app, 'dnp-hub-picker')
  assert.ok(picker, '搜索后应直接弹出选择弹窗')
  assert.match(text(picker), /Qwen2\.5-1\.5B-Instruct-GGUF/, '仓库结果在弹窗里')
  const cardText = text(byTestId(app, 'dnp-download-card'))
  assert.doesNotMatch(cardText, /Qwen2\.5-1\.5B-Instruct-GGUF/, '结果不能内联在下载卡片里把界面撑开')
  assert.ok(byTestId(app, 'dnp-hub-item-Qwen/Qwen2.5-1.5B-Instruct-GGUF'))

  button(app, '选量化').props.onClick()
  await flush(6)
  app.render()
  assert.ok(byTestId(app, 'dnp-hub-picker'), '选完仓库后仍在同一个弹窗里选文件')
  assert.match(text(byTestId(app, 'dnp-hub-picker')), /qwen2\.5-1\.5b-instruct-q4_k_m\.gguf/)
  assert.doesNotMatch(text(byTestId(app, 'dnp-download-card')), /qwen2\.5-1\.5b-instruct-q4_k_m\.gguf/,
    '文件列表也不内联到下载卡片')

  app.nodes((n) => n.type === 'button' && text(n).trim() === '下载')[0].props.onClick()
  await flush(6)
  app.render()
  assert.equal(byTestId(app, 'dnp-hub-picker'), undefined, '发起下载后弹窗应关闭，进度回到卡片里显示')
  const post = writes(app).find((c) => String(c.url).endsWith('/model/download'))
  assert.ok(post, '应 POST model/download')
  assert.deepEqual(JSON.parse(post.options.body).files, ['qwen2.5-1.5b-instruct-q4_k_m.gguf'])
  app.dispose()
})

test('1.9.121：模型选择弹窗可关闭，搜索失败在弹窗里报错', async () => {
  const f = llamaFixture()
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/model/search')) return response({ ok: false, error: { message: '镜像接口返回 HTTP 502' } }, 502)
    if (s.includes('/slots')) return response(slots)
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-hub-q').props.onChange({ target: { value: 'qwen' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()
  const picker = byTestId(app, 'dnp-hub-picker')
  assert.ok(picker, '失败时弹窗仍应保留并给出原因')
  assert.match(text(picker), /502|HTTP/)
  assert.match(text(byTestId(app, 'dnp-hub-error')), /502|HTTP/)
  byTestId(app, 'dnp-hub-close').props.onClick()
  app.render()
  assert.equal(byTestId(app, 'dnp-hub-picker'), undefined, '关闭按钮应关闭弹窗')
  app.dispose()
})

test('1.9.85：ONNX 文件下载带 subdir（进 Mods/ONNX/<repo>，不混进 GGUF）', async () => {
  const f = llamaFixture()
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/model/search')) return response({ ok: true, items: [{ id: 'Qwen/Qwen2.5-ONNX', downloads: 1, likes: 0, tags: [] }] })
    if (s.endsWith('/model/files')) return response({ ok: true, files: [{ path: 'onnx/model.onnx', size: 1024, format: 'ONNX' }] })
    if (s.endsWith('/model/download')) return response({ ok: true })
    if (s.includes('/slots')) return response(slots)
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-hub-q').props.onChange({ target: { value: 'qwen onnx' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()
  button(app, '选量化').props.onClick()
  await flush(6)
  app.render()
  const dl = app.nodes((n) => n.type === 'button' && text(n).trim() === '下载')[0]
  assert.ok(dl, '缺少下载按钮')
  dl.props.onClick()
  await flush(6)
  const post = writes(app).find((c) => String(c.url).endsWith('/model/download'))
  assert.ok(post)
  const body = JSON.parse(post.options.body)
  assert.equal(body.repo, 'Qwen/Qwen2.5-ONNX')
  assert.equal(body.file, 'onnx/model.onnx')
  assert.equal(body.subdir, 'Qwen/Qwen2.5-ONNX', 'ONNX 要按 repo 分组，多个文件才能凑成一个模型包')
  app.dispose()
})

test('1.9.86：分片组显示为一条，下载请求带 files 全量', async () => {
  const f = llamaFixture()
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/model/search')) return response({ ok: true, items: [{ id: 'unsloth/Qwen4-35B-GGUF', downloads: 1, likes: 0, tags: ['gguf'] }] })
    if (s.endsWith('/model/files')) return response({ ok: true, files: [{
      path: 'UD-IQ1_S/m-00001-of-00002.gguf',
      paths: ['UD-IQ1_S/m-00001-of-00002.gguf', 'UD-IQ1_S/m-00002-of-00002.gguf'],
      label: 'm-Qwen4-UD-IQ1_S（2 个分片）', shards: 2, size: 1000, format: 'GGUF', quant: 'IQ1_S',
    }] })
    if (s.endsWith('/model/download')) return response({ ok: true })
    if (s.includes('/slots')) return response(slots)
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  byTestId(app, 'dnp-hub-q').props.onChange({ target: { value: 'qwen4' } })
  app.render()
  byTestId(app, 'dnp-hub-q').props.onKeyDown({ key: 'Enter' })
  await flush(6)
  app.render()
  button(app, '选量化').props.onClick()
  await flush(6)
  app.render()
  const title = app.nodes((n) => n.props && n.props.className === 'nui-row-title' && text(n).includes('分片'))[0]
  assert.ok(title, '分片组应显示为一条（带片数）')
  app.nodes((n) => n.type === 'button' && text(n).trim() === '下载')[0].props.onClick()
  await flush(6)
  const post = writes(app).find((c) => String(c.url).endsWith('/model/download'))
  assert.ok(post)
  const body = JSON.parse(post.options.body)
  assert.equal(body.files.length, 2, '一次要下全部 2 片')
  assert.equal(body.file, undefined, '分片下载不该只传单片')
  app.dispose()
})

test('1.9.87：下载进度条——进行中显示百分比，重进面板也还在（不依赖组件临时状态）', async () => {
  const f = llamaFixture()
  f.download = {
    state: 'running', repo: 'Qwen/Qwen4-GGUF',
    files: ['UD-IQ1_S/a-00001-of-00002.gguf', 'UD-IQ1_S/a-00002-of-00002.gguf'],
    index: 1, file: 'a-00002-of-00002.gguf', got: 500, total: 1000,
    speed: 12.5 * 1048576,
  }
  // 第一次「打开面板」
  const app = harness(() => response(f))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const prog = byTestId(app, 'dnp-hub-progress')
  assert.ok(prog, '下载中应显示进度条')
  const txt = text(prog)
  assert.match(txt, /正在下载/)
  assert.match(txt, /Qwen\/Qwen4-GGUF/)
  assert.match(txt, /第 2\/2 片/)
  assert.match(txt, /50%/)
  assert.match(txt, /12\.5 MB\/s/, '要显示下载速度')
  const bar = app.nodes((n) => n.props && n.props.style && n.props.style.width === '50%')[0]
  assert.ok(bar, '进度条宽度应为 50%')
  app.dispose()

  // 重新打开面板（新实例、新 state）→ 进度仍然可见
  const again = harness(() => response(f))
  await flush(6)
  again.render()
  byTestId(again, 'dnp-tab-models').props.onClick()
  again.render()
  assert.ok(byTestId(again, 'dnp-hub-progress'), '重进面板后仍应能看到下载进度')
  again.dispose()
})

test('1.9.87：下载中搜索/选量化不禁用（界面不跟着卡死）', async () => {
  const f = llamaFixture()
  f.download = { state: 'running', repo: 'a/b', files: ['x.gguf'], index: 0, file: 'x.gguf', got: 1, total: 10 }
  const app = harness(() => response(f))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const q = byTestId(app, 'dnp-hub-q')
  assert.ok(q, '缺少搜索输入框')
  assert.notEqual(q.props.disabled, true, '下载中输入框不该禁用（回车仍可搜索）')
  assert.equal(typeof q.props.onKeyDown, 'function', '输入框要支持回车搜索')
  app.dispose()
})

test('1.9.95：下载中显示暂停/取消，暂停后显示继续', async () => {
  const f = llamaFixture()
  f.download = { state: 'running', repo: 'a/b', files: ['x.gguf'], index: 0, file: 'x.gguf', got: 1, total: 10 }
  const app = harness(() => response(f))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  assert.ok(byTestId(app, 'dnp-hub-pause'), '下载中应有「暂停」')
  assert.ok(byTestId(app, 'dnp-hub-cancel'), '下载中应有「取消下载」')
  app.dispose()

  const f2 = llamaFixture()
  f2.download = { ...f.download, state: 'paused', got: 1 }
  const app2 = harness(() => response(f2))
  await flush(6)
  app2.render()
  byTestId(app2, 'dnp-tab-models').props.onClick()
  app2.render()
  assert.ok(byTestId(app2, 'dnp-hub-resume'), '暂停后应有「继续」')
  assert.ok(byTestId(app2, 'dnp-hub-cancel'), '暂停后仍可取消')
  app2.dispose()
})

test('1.9.96：下载完成时进度区明确提示「已加入模型清单」', async () => {
  const f = llamaFixture()
  f.download = {
    state: 'done', repo: 'a/b', files: ['x.gguf'], index: 0,
    file: 'D:/data/Mods/GGUF/b/x.gguf', got: 10, total: 10,
  }
  const app = harness(() => response(f))
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const prog = byTestId(app, 'dnp-hub-progress')
  assert.ok(prog, '完成后应显示进度区')
  const txt = text(prog)
  assert.match(txt, /下载完成/)
  assert.match(txt, /已加入模型清单/)
  app.dispose()
})

test('1.9.97：未加入调用表的模型也能点「启动参数」→ 自动 slot/add', async () => {
  const f = llamaFixture()
  const app = harness((u) => {
    const s = String(u)
    if (s.endsWith('/slot/add')) return response({ ok: true, slot: { id: 'chat-llamacpp', backend: 'llamacpp', model: 'saved.gguf', extraArgs: [], preset: {} } })
    if (s.includes('/slots')) return response({ ok: true, slots: [], taskCatalog: [] })
    return response(f)
  })
  await flush(6)
  app.render()
  byTestId(app, 'dnp-tab-models').props.onClick()
  app.render()
  const btn = byTestId(app, 'dnp-model-args-llamacpp-0')
  assert.ok(btn, '应有启动参数按钮')
  assert.notEqual(btn.props.disabled, true, '未加入调用表时也不该禁用（点击会自动加入）')
  btn.props.onClick()
  app.render()
  const confirm = byTestId(app, 'dnp-args-add-confirm-llamacpp-0')
  assert.ok(confirm, '应先把替换影响说清楚（弹确认）')
  confirm.props.onClick()
  await flush(6)
  const post = writes(app).find((c) => String(c.url).endsWith('/slot/add'))
  assert.ok(post, '应 POST slot/add')
  const body = JSON.parse(post.options.body)
  assert.equal(body.role, 'chat')
  assert.equal(body.backend, 'llamacpp', '1.9.99：槽位按模型族共享，存族名 llamacpp（各 llama.cpp 框架共用一份列表）')
  app.dispose()
})
