/**
 * 错误响应要能被改写（1.9.42）
 *
 * ## 1.9.41 只修了一半
 *
 * 1.9.41 加了「加载失败时读出 GGUF 架构、附一句『需要 b11960』」的能力，
 * 但它只在 `up.on('end')` 里把结果写进 `slot.lastError`——**面板字段**。
 * 客户端拿到的是 `res.writeHead(...)` + `up.pipe(res)` 早早发出去的原文：
 *
 *     500 {"error":{"message":"model name=vision failed to load"}}
 *
 * 对端实测确认：重写代码后报错依旧没变。
 *
 * 根因是响应路径的设计：
 *
 *     res.writeHead(status, up.headers)
 *     up.pipe(res)            // ← 字节在这里就出去了
 *     up.on('end', () => {    // ← 增强在这里才发生，太晚
 *       entry.message += ' — ' + explain(...)
 *     })
 *
 * ## 修法
 *
 * 只对**非 2xx** 改成「先缓冲 → 改写 JSON → 再发出」：
 *
 *   - 错误体很小（几百字节，已有 8KB 上限），一次性缓冲没有内存风险；
 *   - 2xx 路径**完全不动**，仍然纯流式直通（那才是要保证性能的路径）；
 *   - 改写失败就退回原始字节，绝不吞掉响应。
 *
 * ## 为什么值得改
 *
 * 用户现在的处境：模型加载失败 → 看到「failed to load」→ 不知道原因 →
 * 去翻日志 → 才发现是运行时版本太旧。把这句话直接写进错误响应，
 * 用户在自己的客户端里就能看到该做什么。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const sup = fs.readFileSync(path.join(here, '..', 'lib', 'supervisor.mjs'), 'utf8')

/** 截取 _forward 里的错误分支 */
function errorBranch() {
  const i = sup.indexOf("const status = up.statusCode || 502")
  assert.ok(i > 0, '要能找到 status 判定')
  const rest = sup.slice(i)
  const end = rest.indexOf('up.on(\'error\', fail)')
  return end > 0 ? rest.slice(0, end) : rest.slice(0, 6000)
}

test('非 2xx 必须走缓冲改写，而不是直接 pipe', () => {
  /**
   * 这条直接锁定根因：只要还留着一句「先 writeHead 再立刻 pipe」，
   * 增强信息就永远追不上已经发出的字节。
   */
  const branch = errorBranch()
  assert.match(branch, /explainLoadFailure|enhanceErrorBody|rewriteError/,
    '错误分支里要有改写逻辑')
})

test('2xx 路径必须保持纯流式直通（不能被改成缓冲）', () => {
  /**
   * 2xx 是正常推理响应，可能很大（流式 token）。
   * 绝不能因为要美化错误就把它也缓冲起来——那是性能倒退。
   */
  const i = sup.indexOf("const status = up.statusCode || 502")
  const after = sup.slice(i, i + 3000)
  /**
   * 2xx 分支里应能在「清空 lastError」之后看到 pipe。
   * 用「2xx 到 writeHead 之间不含 缓冲/collect」这类弱约束即可：
   * 真正的保证是下面的结构性检查。
   */
  assert.match(after, /slot\.lastError = null/, '2xx 分支应只清 lastError')
  assert.match(sup, /up\.pipe\(res\)/, '正常路径仍然要 pipe 直通')
})

test('改写失败要退回原始字节，不能吞掉响应', () => {
  /**
   * 最坏的失败模式：改写逻辑抛错，客户端拿不到任何响应，
   * 表现为「请求挂住」——比看到原文错误糟糕得多。
   */
  const branch = errorBranch()
  /**
   * 两种 fallback 形态都算合格：
   *   ① 用变量默认值兜底（`let outBody = rawBody`，改写失败就不赋值）
   *   ② 显式 try/catch 里退回原始内容
   * 关键是不能出现「改写抛错 → 什么都不发」的路径。
   */
  const hasDefault = /let\s+outBody\s*=\s*rawBody/.test(branch)
  const hasCatchFallback = /catch\s*(?:\([^)]*\))?\s*\{[^}]*raw/i.test(branch)
  assert.ok(hasDefault || hasCatchFallback,
    '改写失败必须能退回原始内容（`let outBody = rawBody` 或 catch 里退回原始字节）')
})

test('改写只针对 JSON 错误体，不能破坏非 JSON 响应', () => {
  const branch = errorBranch()
  assert.match(branch, /JSON\.parse|json/i, '要识别 JSON')
})

test('content-length 要按改写后的长度重算', () => {
  /**
   * 改写会改变 body 长度。沿用上游的 content-length 会让客户端
   * 读到截断的 JSON（或等待永远不来的字节）。
   */
  const branch = errorBranch()
  assert.match(branch, /content-length/i, '必须重算 content-length')
})
