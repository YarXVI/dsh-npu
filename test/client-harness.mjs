/**
 * 1.6.0 面板测试工装（从 1.5.0 的 client.test.mjs 抽出，供 client.test.mjs 与快照脚本共用）。
 *
 * client.js 是浏览器侧单文件脚本（`window.__ModuleLoader__.load`），不在 node 里 import。
 * 这里用 vm + 极简 React/DOM 替身把面板真实渲染成树，然后按 text / data-testid / role 查询。
 */
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
export { source }
export const ids = ['flm', 'llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda', 'amd-hybrid']

export function fixture(overrides = {}) {
  return {
    ok: true,
    version: '1.6.0',
    csrfToken: 'test-csrf',
    rev: 'rev-1',
    health: { ok: true, at: '2026-11-03T00:00:00.000Z', items: [{ id: 'npu', label: 'NPU', state: 'ok', detail: 'AMD Ryzen AI' }, { id: 'port', label: '代理端口', state: 'ok' }] },
    backends: { chosen: { id: 'flm', label: 'NPU · FastFlowLM' }, devices: [{ kind: 'npu', name: 'AMD NPU' }, { kind: 'gpu', name: 'AMD Radeon' }], list: ids.map((id) => ({ id, installed: true, exe: id + '.exe' })) },
    config: {
      backendPref: 'flm', pinned: { flm: 'saved-flm', 'llamacpp-vulkan': 'saved.gguf' },
      runtimeEnabled: false, runtimePaths: {}, oga: { pythonExe: '', modelDir: '', sdkRoot: '' },
      frontPort: 0, actualPort: 52630, apiUrl: 'http://127.0.0.1:52630/v1',
      hasApiToken: true, lanAccess: false, lanNoAuth: false, displayName: '燧心 · 本地推理', dataRoot: 'D:\\dsh-npu-data',
    },
    runtime: { slots: [], switching: false, busyGlobal: false },
    inference: { selected: 'flm', enabled: false, switching: false, lastError: '', options: ids.map((id) => ({ id, installed: true, available: true, reason: '' })), oga: { ready: false, reason: '尚未配置测试环境' } },
    models: [
      { backend: 'flm', id: 'saved-flm', name: 'FLM 示例模型', installed: true },
      { backend: 'llamacpp', file: 'saved.gguf', name: 'GGUF 示例模型', installed: true },
    ],
    updates: { available: [], checkedAt: '', errors: [] },
    startupArgs: { file: '', args: [] },
    ...overrides,
  }
}

export const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
export const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
export async function flush(count = 3) { for (let i = 0; i < count; i++) await new Promise((r) => setImmediate(r)) }

export function harness(fetcher = () => response(fixture())) {
  const values = [], deps = [], effects = [], cleanups = [], calls = [], registrations = [], styles = new Map()
  const listeners = new Map(), unregistered = []
  let cursor = 0, Panel, exported, tree, interval, disposed = false, lateUpdates = 0, clearedTimers = 0
  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      // React 语义：显式 children 属性优先；只有传了子参数时才覆盖（1.6.0 面板用 children: 传子节点）
      const hasArgChildren = children.length > 0
      props = hasArgChildren ? { ...(props || {}), children: children.flat(Infinity) } : { ...(props || {}) }
      return typeof type === 'function' ? type(props) : { type, props, children: props.children }
    },
    useState(initial) {
      const i = cursor++
      if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial
      return [values[i], (value) => { if (disposed) lateUpdates++; values[i] = typeof value === 'function' ? value(values[i]) : value }]
    },
    useRef(initial) { const i = cursor++; if (!(i in values)) values[i] = { current: initial }; return values[i] },
    useEffect(effect, next) { const i = cursor++; if (!deps[i]) { deps[i] = next; effects.push(effect) } },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
  }
  const context = {
    window: { __ModuleLoader__: { load(mod) { exported = mod.factory((id) => { if (id !== 'react') throw new Error('unexpected require: ' + id); return React }) } } },
    document: {
      hidden: false,
      head: { appendChild(style) { styles.set(style.id, style) } },
      getElementById(id) { return styles.get(id) || (String(id).startsWith('dnp-tab-') ? { focus() {} } : null) },
      createElement() { return {} },
      addEventListener(name, listener) { listeners.set(name, listener) },
      removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name) },
      querySelector() { return null },
    },
    AbortController,
    setInterval(fn) { interval = fn; return 1 },
    clearInterval() { clearedTimers++ },
    navigator: { clipboard: { writeText: async () => {} } },
    fetch(url, options) { calls.push({ url, options: options || {} }); return Promise.resolve(fetcher(url, options || {}, calls.length)) },
    setTimeout(fn, ms) { return setTimeout(fn, ms) },
    clearTimeout(t) { clearTimeout(t) },
    console,
  }
  vm.runInNewContext(source, context)
  let remove
  exported.apply({
    effect(fn) { remove = fn() },
    slots: {
      register(options, component) { registrations.push(options); if (options.name === 'main') Panel = component; return () => unregistered.push(options.name) },
      inject(name, fn) { return fn() },
    },
  })
  function render() { cursor = 0; tree = Panel(); for (const effect of effects.splice(0)) cleanups.push(effect()); return tree }
  render()
  return {
    render, calls, registrations, styles, listeners, unregistered,
    get tree() { return tree }, get lateUpdates() { return lateUpdates }, get clearedTimers() { return clearedTimers },
    nodes(predicate) { const found = []; const visit = (n) => { if (!n || typeof n !== 'object') return; if (predicate(n)) found.push(n); for (const c of n.children || []) visit(c) }; visit(tree); return found },
    poll() { interval() },
    visibility(hidden) { context.document.hidden = hidden; listeners.get('visibilitychange')?.() },
    dispose() { disposed = true; cleanups.forEach((fn) => fn && fn()); remove() },
  }
}

export function text(node) { return !node ? '' : typeof node === 'object' ? (node.children || []).map(text).join(' ') : String(node) }
export function byTestId(app, id) { return app.nodes((n) => n.props && n.props['data-testid'] === id)[0] }
export function button(app, name) {
  const node = app.nodes((n) => (n.type === 'button' || (n.props && n.props.type === 'button')) && text(n).trim() === name)[0]
    || app.nodes((n) => (n.type === 'button' || (n.props && n.props.type === 'button')) && text(n).includes(name))[0]
  if (!node) throw new Error('缺少按钮：' + name + '；现有按钮：' + app.nodes((n) => n.type === 'button').map((n) => text(n).trim()).join(' | '))
  return node
}
export function byInputId(app, id) { return app.nodes((n) => n.props && n.props.id === id)[0] }
export const writes = (app) => app.calls.filter((c) => c.options.method === 'POST')
export async function boot(fetcher) { const app = harness(fetcher); await flush(); app.render(); return app }