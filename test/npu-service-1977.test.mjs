import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/*
 * 1.9.77 修 G1：ctx.provide('npu')。
 *
 * 事故背景：全仓 ctx.provide 命中 0 条，同进程插件只能「读面板 state 猜端口 +
 * 猜模型名」。棱镜就是活证据——它读 /plugins/dsh-npu/panel/state、
 * 写死 DEFAULT_FRONT_PORT = 47300，端口一改就失联。
 *
 * 这些测试不启动 DSH 宿主，只用源码级证据，因为宿主 ctx 契约在这里拿不到。
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')

/** 去掉注释与行注释，避免「注释里写了就算过」的假阳性 */
function codeOnly() {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

test('index.js 必须真的调用了 ctx.provide（不能只是注释里提）', () => {
  const code = codeOnly()
  const calls = code.match(/ctx\.provide\s*\(/g) || []
  assert.ok(calls.length >= 1, '必须存在真正的 ctx.provide(...) 调用')
  assert.match(code, /ctx\.provide\s*\(\s*'npu'/, "服务名必须是 'npu'")
})

test('服务对象必须覆盖文档承诺的字段（少一个消费者就要绕回去猜）', () => {
  const code = codeOnly()
  for (const key of ['baseURL', 'lanBaseURL', 'roles', 'ready', 'ensure', 'capabilities', 'dualStack']) {
    assert.ok(code.includes(key), '服务对象缺少 ' + key)
  }
  assert.match(code, /capabilitySnapshot\s*\(/, 'roles() 必须复用 capabilitySnapshot，不能另写一套判定')
  assert.match(code, /resolveRoleSlot\s*\(/, 'ensure() 必须复用 resolveRoleSlot')
})

test('服务对象不得泄漏 supervisor 本体', () => {
  const code = codeOnly()
  // 只看**服务对象本身**这一段，不能扫全文——index.js 别处本来就会调 sup.dispose
  const start = code.indexOf('const npuServiceSnapshot = () => (')
  assert.ok(start > 0, '必须存在服务对象快照工厂')
  const end = code.indexOf('const provideNpuService =')
  assert.ok(end > start, '服务对象段与 provide 段的顺序不符')
  const serviceBlock = code.slice(start, end)
  const forbidden = ['sup.dispose', 'sup.rebind', 'sup.updateSlots', 'sup.killAll', 'sup: sup', 'supervisor: sup', 'sup.opts']
  for (const f of forbidden) assert.ok(!serviceBlock.includes(f), '服务对象不得泄漏 ' + f)
})

test('provide 是幂等的（重复调用不重复注册）', () => {
  assert.match(codeOnly(), /if \(npuService\) return npuService/, 'provide 必须幂等')
})

test('ctx.provide 不可用时只降级，不抛错（代理与工具必须继续可用）', () => {
  const code = codeOnly()
  assert.match(code, /typeof ctx\.provide !== 'function'/, '必须探测 ctx.provide 是否存在')
  assert.match(code, /try {[\s\S]*ctx\.provide[\s\S]*} catch/, 'provide 失败必须被 catch')
})

test('服务对象字段必须是惰性的（sup 晚于 provide 就绪）', () => {
  const code = codeOnly()
  assert.match(code, /baseURL: \(\(\) => {/, 'baseURL 必须是惰性取值')
  assert.match(code, /lanBaseURL: \(\(\) => {/, 'lanBaseURL 必须是惰性取值')
})

test('provider adapter 必须走 loopback，不跟着 bindHost 走（G0 的配套修复）', () => {
  const code = codeOnly()
  const at = code.indexOf('getBaseURL:')
  assert.ok(at > 0, '必须存在 getBaseURL')
  const block = code.slice(at, at + 400)
  assert.ok(block.includes('urls.loopback'), 'provider 的 getBaseURL 应优先取 loopback')
  assert.ok(block.includes('frontURLs'), 'provider 的 getBaseURL 应使用 frontURLs')
})
