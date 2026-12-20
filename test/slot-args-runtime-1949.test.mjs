/**
 * 1.9.49：模型级启动参数 —— 跑**真实实现**的运行时验证
 *
 * 用户原话：「这个按钮没用了，改成修改模型启动参数吧，现在正好没地方自定义模型的启动参数」
 *
 * 与 `slot-args-1949.test.mjs` 的分工：
 *   - 那个文件测「切分/过滤」这套**逻辑**（内部复制了一份实现，快但可能漂移）；
 *   - 这个文件从 `index.js` 里**抠出 setSlotArgs 的真实源码**丢进 vm 跑，
 *     所以实现一改而这些断言没跟上，这里会真的红。
 *
 * 为什么不能直接 import index.js：它依赖宿主注入的 register/路由上下文，
 * 直接加载会缺一堆全局。抠函数体 + 打桩是唯一能测到真实实现的办法。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SRC = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

/** 从 index.js 里抠出 setSlotArgs 的函数体（含外层花括号） */
function extractSetSlotArgs() {
  const marker = 'setSlotArgs: async (body) => {'
  const start = SRC.indexOf(marker)
  assert.ok(start >= 0, 'index.js 里应有 setSlotArgs 实现')
  const endMark = SRC.indexOf('    removeSlot: async (body) => {', start)
  assert.ok(endMark > start, '应能找到 setSlotArgs 的结束位置')
  const inner = SRC.slice(start + marker.length, endMark)
  // inner 以函数体语句开头、以 "    },\n" 结尾；补回被 marker 吃掉的 "{"
  return '{' + inner.replace(/\}\s*,\s*$/, '}')
}

const FN_BODY = extractSetSlotArgs()

/** 造一个带桩的沙箱，返回可调用的 fn 与可观察的 saved */
function makeRunner(initialSlots) {
  const saved = { slots: JSON.parse(JSON.stringify(initialSlots)) }
  const ctx = {
    ApiError: class ApiError extends Error {
      constructor(code, msg) { super(msg); this.status = code }
    },
    cfg: () => saved,
    saveConfig: (c) => { saved.slots = c.slots; saved._saved = true },
    invalidateRuntimeCache: () => { saved._invalidated = true },
    sup: { slots: new Map() },
    log: () => {},
    structuredClone,
    console,
  }
  const fn = vm.runInNewContext(`(async (body) => ${FN_BODY})`, ctx)
  return { fn, saved }
}

const slot = (id, extra) => ({ id, backend: 'llamacpp-vulkan', model: `D:/m/${id}.gguf`, ...(extra || {}) })

test('1.9.49 真实实现：写入参数并过滤插件自管项，ignored 如实回报', async () => {
  const { fn, saved } = makeRunner([slot('chat-x')])
  const r = await fn({ id: 'chat-x', argsText: '--flash-attn on --ubatch-size 512 --port 9999 --host 0.0.0.0' })
  const arr = saved.slots[0].extraArgs || []

  assert.equal(r.ok, true)
  assert.ok(arr.includes('--flash-attn'), '正常参数要保留')
  assert.ok(arr.includes('on'))
  assert.ok(arr.includes('--ubatch-size'))
  assert.ok(arr.includes('512'))
  assert.ok(!arr.includes('--port'), '--port 由插件托管，必须过滤')
  assert.ok(!arr.includes('9999'), '--port 的值不能变成孤立参数')
  assert.ok(!arr.includes('--host'), '--host 必须过滤（防绕过代理鉴权）')
  assert.ok(!arr.includes('0.0.0.0'))
  // 被忽略的项要如实回报，不能静默丢弃
  assert.ok((r.ignored || []).includes('--port'), 'ignored 应含 --port')
  assert.ok((r.ignored || []).includes('9999'), 'ignored 应含 --port 的值')
  assert.equal(saved._invalidated, true, '改参数后必须让运行时缓存失效')
})

test('1.9.49 真实实现：引号内空格不被切散', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  await fn({ id: 'a', argsText: '--lora "D:\\my models\\l.gguf" -ngl 99' })
  const arr = saved.slots[0].extraArgs || []
  assert.ok(arr.includes('D:\\my models\\l.gguf'), '带空格的路径要完整保留，实际：' + JSON.stringify(arr))
  assert.ok(arr.includes('-ngl') && arr.includes('99'))
})

test('1.9.49 真实实现：清空输入 → 删除字段而非留空数组', async () => {
  const { fn, saved } = makeRunner([slot('a', { extraArgs: ['--x', '1'] })])
  await fn({ id: 'a', argsText: '   ' })
  assert.equal(saved.slots[0].extraArgs, undefined, '空输入应删掉 extraArgs 字段')
})

test('1.9.49 真实实现：缺 id → 400；槽位不存在 → 404', async () => {
  const { fn } = makeRunner([slot('a')])
  await assert.rejects(() => fn({ argsText: '--x 1' }), (e) => e.status === 400, '缺 id 应报 400')
  await assert.rejects(() => fn({ id: 'nope', argsText: '--x 1' }), (e) => e.status === 404, '不存在的槽位应报 404')
})

test('1.9.49 真实实现：只改目标槽位，其它槽位不受影响', async () => {
  const { fn, saved } = makeRunner([slot('a', { extraArgs: ['--keep', '1'] }), slot('b')])
  await fn({ id: 'b', argsText: '--new 2' })
  const a = saved.slots.find((s) => s.id === 'a')
  const b = saved.slots.find((s) => s.id === 'b')
  assert.equal((a.extraArgs || []).join(' '), '--keep 1', '非目标槽位的参数必须原样保留')
  assert.equal((b.extraArgs || []).join(' '), '--new 2')
})

test('1.9.49 真实实现：--port=8080 等号形式同样被挡', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  await fn({ id: 'a', argsText: '--port=8080 --flash-attn on' })
  const arr = saved.slots[0].extraArgs || []
  assert.ok(!arr.some((x) => x.includes('8080')), '--port=8080 必须被过滤，实际：' + JSON.stringify(arr))
  assert.ok(arr.includes('--flash-attn') && arr.includes('on'))
})

test('1.9.49 真实实现：不误伤 --mmproj / -md（-m 必须精确匹配）', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  await fn({ id: 'a', argsText: '--mmproj D:\\v.gguf -md 2 -m ignored.gguf' })
  const arr = saved.slots[0].extraArgs || []
  assert.ok(arr.includes('--mmproj'), '--mmproj 是合法参数，不能被 -m 的前缀规则误杀')
  assert.ok(arr.includes('D:\\v.gguf'), '--mmproj 的值要保留')
  assert.ok(arr.includes('-md'), '-md 是合法短参，不能被当成 -m')
  assert.ok(!arr.includes('-m'), '-m 本身要过滤')
  assert.ok(!arr.includes('ignored.gguf'), '-m 的值也不能混进来')
})

test('1.9.49 真实实现：接受数组形态（为以后结构化编辑器留的口子）', async () => {
  const { fn, saved } = makeRunner([slot('a')])
  await fn({ id: 'a', extraArgs: ['--flash-attn', 'on', '  --ubatch-size  ', '512'] })
  const arr = saved.slots[0].extraArgs || []
  assert.ok(arr.includes('--flash-attn'))
  assert.ok(arr.includes('--ubatch-size'), '数组项要 trim，不能被空格污染')
  assert.ok(arr.includes('512'))
})
