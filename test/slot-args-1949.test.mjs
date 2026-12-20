/**
 * 1.9.49：模型级启动参数（用户要求）
 *
 * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」
 *
 * 这一版把模型库每行的「用于启动」换成「启动参数」，并新增 POST slot/args。
 *
 * 后端要验的核心契约：
 *   ① 参数按 shell 风格切分（含引号内空格）；
 *   ② 插件自管参数（-m/--port/--host/--alias/--models-*）被过滤且**如实回报**；
 *   ③ 空输入 → 删掉 extraArgs 字段（不留空数组噪音）；
 *   ④ 落盘后启动路径真的会用上（router 的 buildPresetIni / 单进程的 _spawn）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/* ---- 直接测 tokenize/过滤逻辑（与 index.js setSlotArgs 内联实现同构） ---- */
function tokenize(text) {
  const s = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ')
  const out = []
  let cur = ''
  let quote = ''
  let has = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) { quote = ''; continue }
      cur += ch; has = true; continue
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue }
    if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ''; has = false }
      continue
    }
    cur += ch; has = true
  }
  if (has) out.push(cur)
  return out
}

const SELF_MANAGED = new Set(['-m', '-c', '--model', '--port', '--host', '--alias'])
const SELF_MANAGED_PREFIX = /^--models-/

function filterSelfManaged(flat) {
  const ignored = []
  const clean = []
  for (let i = 0; i < flat.length; i += 1) {
    const tok = flat[i]
    const lower = tok.toLowerCase()
    const isSelf = SELF_MANAGED.has(lower) || SELF_MANAGED_PREFIX.test(lower)
      || /^--(model|port|host|alias)=/.test(lower)
    if (isSelf) {
      ignored.push(tok)
      const next = flat[i + 1]
      if (tok.indexOf('=') < 0 && next !== undefined && !next.startsWith('-')) {
        ignored.push(next)
        i += 1
      }
      continue
    }
    clean.push(tok)
  }
  return { clean, ignored }
}

test('1.9.49 参数切分：空格分隔', () => {
  assert.deepEqual(tokenize('--flash-attn on --ubatch-size 512'),
    ['--flash-attn', 'on', '--ubatch-size', '512'])
})

test('1.9.49 参数切分：引号内的空格不被切散', () => {
  assert.deepEqual(tokenize('--lora "D:\\my models\\a.gguf" -ngl 99'),
    ['--lora', 'D:\\my models\\a.gguf', '-ngl', '99'])
  assert.deepEqual(tokenize("--lora 'D:\\x y\\a.gguf'"), ['--lora', 'D:\\x y\\a.gguf'])
})

test('1.9.49 参数切分：多余空白与换行被归一，不产生空参数', () => {
  assert.deepEqual(tokenize('  --a   1 \n --b   2  '), ['--a', '1', '--b', '2'])
  // 连续空格绝不能变成空 token（否则会变成孤立参数让 llama-server 报错）
  assert.ok(!tokenize('--a   1').includes(''))
})

test('1.9.49 参数切分：等号写法原样保留', () => {
  assert.deepEqual(tokenize('--flash-attn=on --n-gpu-layers=99'),
    ['--flash-attn=on', '--n-gpu-layers=99'])
})

test('1.9.49 过滤插件自管参数，且如实回报 ignored', () => {
  const r = filterSelfManaged(tokenize('--port 8080 --flash-attn on -m D:\\x.gguf --ubatch-size 512'))
  assert.deepEqual(r.clean, ['--flash-attn', 'on', '--ubatch-size', '512'])
  // --port 和它的值都要进 ignored，不能只记 --port 留下一个孤立 8080
  assert.ok(r.ignored.includes('--port'), 'ignored 应含 --port')
  assert.ok(r.ignored.includes('8080'), 'ignored 应含 --port 的值')
  assert.ok(r.ignored.includes('-m'), 'ignored 应含 -m')
  assert.ok(!r.clean.includes('8080'), '被过滤参数的值不能留在 clean 里')
})

test('1.9.49 过滤：--models-preset 等 router 自管项被挡', () => {
  const r = filterSelfManaged(tokenize('--models-preset x.ini --models-max 4 --flash-attn on'))
  assert.deepEqual(r.clean, ['--flash-attn', 'on'])
  assert.ok(r.ignored.some((x) => x.startsWith('--models-')))
})

test('1.9.49 过滤不能误伤 --mmproj / -md 这类合法参数', () => {
  // 用 ^-m 前缀匹配会误杀 --mmproj；必须精确匹配 -m
  const r = filterSelfManaged(tokenize('-m 5 --mmproj D:\\v.gguf -md 2'))
  assert.ok(r.clean.includes('--mmproj'), '--mmproj 是合法参数，不该被过滤')
  assert.ok(r.clean.includes('D:\\v.gguf'), '--mmproj 的值要保留')
  assert.ok(r.clean.includes('-md'), '-md 是合法短参，不该被当成 -m')
  assert.ok(!r.clean.includes('-m'), '-m 本身要被过滤')
})

test('1.9.49 过滤：--host 必须被挡（防止绕过代理鉴权）', () => {
  const r = filterSelfManaged(tokenize('--host 0.0.0.0 --flash-attn on'))
  assert.ok(!r.clean.includes('--host'))
  assert.ok(r.ignored.includes('--host'))
  assert.ok(r.ignored.includes('0.0.0.0'))
})

test('1.9.49 底层消费：extraArgs 会被 router 的 INI 生成器翻译成 key = value', async () => {
  const { buildPresetIni } = await import('../lib/router-agent.mjs')
  const ini = buildPresetIni([{
    id: 'chat-vulkan', model: 'D:\\m\\x.gguf', alias: 'chat',
    extraArgs: ['--flash-attn', 'on', '--ubatch-size', '512'],
  }])
  const text = ini.text
  assert.match(text, /flash-attn = on/, 'extraArgs 应翻译进 INI')
  assert.match(text, /ubatch-size = 512/, 'extraArgs 的值也要翻译')
})

test('1.9.49 底层消费：router 路径下插件自管参数本来就会被过滤', async () => {
  const { buildPresetIni } = await import('../lib/router-agent.mjs')
  const ini = buildPresetIni([{
    id: 'chat-vulkan', model: 'D:\\m\\x.gguf', alias: 'chat',
    extraArgs: ['--port', '9999', '--model', 'other.gguf', '--flash-attn', 'on'],
  }])
  assert.doesNotMatch(ini.text, /port = 9999/, '--port 不能进 INI（router 自己管端口）')
  assert.match(ini.text, /flash-attn = on/, '正常参数仍要生效')
})

test('1.9.49 源码契约：模型库按钮已从「用于启动」改为「启动参数」', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 新按钮存在
  assert.match(src, /'data-testid': 'dnp-model-args-' \+ rowId/, '应有启动参数按钮')
  assert.match(src, /label: '启动参数'/, '按钮文案应为「启动参数」')
  // 老的「用于启动」按钮（带 dnp-use-model testid）应已移除
  assert.doesNotMatch(src, /'data-testid': 'dnp-use-model-'/, '旧的「用于启动」按钮应已删除')
  // 弹窗结构
  assert.match(src, /'data-testid': 'dnp-args-dialog'/, '应有参数弹窗')
  assert.match(src, /'data-testid': 'dnp-args-input'/, '应有参数输入框')
  assert.match(src, /'data-testid': 'dnp-args-save'/, '应有保存按钮')
})

test('1.9.49 源码契约：弹窗复用 DSH 原生外壳，不另造样式', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 必须复用 dnp-modal 那套类名（与切换框架弹窗视觉统一）。
  // 1.9.52 把弹窗改成宽卡（is-wide）+ 表单，外壳仍是同一套。
  const argsBlock = src.slice(src.indexOf('function renderArgsDialog'))
  // 1.9.54 起函数变长（滑杆分支），窗口放宽
  const seg = argsBlock.slice(0, 20000)
  assert.match(seg, /className: 'dnp-modal-mask'/, '应复用 modal-mask')
  assert.match(seg, /className: 'dnp-modal is-wide'/, '应复用 modal 外壳（参数表单用宽卡）')
  assert.match(seg, /dnp-modal-head/, '应有头部')
  assert.match(seg, /dnp-modal-actions/, '应有底栏')
  // 不许引入 !important 或用不存在的 token
  const cssSeg = src.slice(src.indexOf('.dnp-modal-field'), src.indexOf('.dnp-modal-field') + 1600)
  assert.doesNotMatch(cssSeg, /!important/, '不许用 !important')
  assert.doesNotMatch(cssSeg, /--dnp-/, '不许定义面板私有变量')
})

test('1.9.49 路由已注册：POST slot/args → setSlotArgs', async () => {
  const { ROUTES } = await import('../lib/panel-api.mjs')
  const hit = ROUTES.find((e) => e.suffix === 'slot/args')
  assert.ok(hit, '路由表里应有 slot/args')
  assert.equal(hit.method, 'POST')
  assert.equal(hit.key, 'setSlotArgs')
})

test('1.9.79 --model-draft / --model-url 不能被当成插件自管参数吞掉', () => {
  const src = filterSelfManaged(tokenize('--model-draft D:\\draft.gguf --model-url http://x/y.gguf --flash-attn on'))
  assert.deepEqual(src.clean, ['--model-draft', 'D:\\draft.gguf', '--model-url', 'http://x/y.gguf', '--flash-attn', 'on'])
  assert.deepEqual(src.ignored, [], '这两个是合法用户参数，不该进 ignored')
  // 真正的自管项仍然要挡
  const keep = filterSelfManaged(tokenize('--models-max 8 --model x.gguf --port 8080'))
  assert.deepEqual(keep.clean, [])
  assert.ok(keep.ignored.includes('--models-max'))
  assert.ok(keep.ignored.includes('--model'))
  assert.ok(keep.ignored.includes('--port'))
})
