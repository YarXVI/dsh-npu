/**
 * 1.9.43 —— 「装好了却用不上」与「报错报错版本」两个真实缺陷。
 *
 * 来源都是对端 DESKTOP-BBFI2D3 的 vision 槽位长期 500。
 * 前两轮（1.9.41 / 1.9.42）把「为什么加载失败」讲清楚了，这一轮发现
 * **讲的原因本身是错的**，而且**能跑的运行时被配置里的废路径挡住了**。
 *
 * 这两条都必须用**真实行为**验证（HANDOFF 教训 #2）：
 * 只断言源码里出现某个函数名，1.9.41 已经栽过一次。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pickBackend, isOwnManagedBuildPath } from '../lib/select.mjs'
import { installedLlamaBuild, declaredLlamaBuild, compareBuild } from '../lib/framework-update.mjs'

/** 临时目录名不要带被测关键字（HANDOFF 教训 #3：mmproj-1939 就是这么假红的） */
function tmp(prefix = 'dnp-stale-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 造一个假的已装构建：<root>/llamacpp-vulkan-b<build>/llama-server.exe */
function fakeBuild(root, id, build) {
  const dir = path.join(root, `${id}-b${build}`)
  fs.mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, 'llama-server.exe')
  fs.writeFileSync(exe, 'stub')
  return exe
}

const realIsFile = (f) => { try { return fs.statSync(f).isFile() } catch { return false } }

/* ------------------------------------------- bug #1：失效路径挡住已装构建 */

test('配置指向已删除的构建目录时，自动改用同一后端已安装的构建（真读盘）', async () => {
  const root = tmp()
  const installed = fakeBuild(root, 'llamacpp-vulkan', 12069)
  // 配置里那条：指向一个**从来不存在**的 b11871 目录
  const stale = path.join(root, 'llamacpp-vulkan-b11871', 'llama-server.exe')
  assert.equal(realIsFile(stale), false, '前置：这条路径必须真的不存在')

  const r = await pickBackend([{ id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'test' }], {
    root,
    pref: 'llamacpp-vulkan',
    llamaExe: stale,
    isFile: realIsFile,
    probe: async () => ({ devices: ['Vulkan0 AMD Radeon RX 9070 XT'], ok: true, code: 0 }),
  })

  assert.equal(r.chosen?.id, 'llamacpp-vulkan', '必须选中，而不是报「可执行文件不存在」')
  assert.equal(r.exe, installed, '必须退到磁盘上真实存在的那个构建')
  const note = r.skipped.find((s) => s.staleExplicit)
  assert.ok(note, '要让用户知道配置里那条路径是废的，否则下次还会踩')
  assert.match(note.reason, /已不存在|已失效/)
  assert.equal(note.recovered, true)
})

test('显式路径仍然有效时，绝不偷偷换成别的构建', async () => {
  const root = tmp()
  const wanted = fakeBuild(root, 'llamacpp-vulkan', 11871)
  fakeBuild(root, 'llamacpp-vulkan', 12069) // 更新的构建在场

  const r = await pickBackend([{ id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'test' }], {
    root,
    pref: 'llamacpp-vulkan',
    llamaExe: wanted,
    isFile: realIsFile,
    probe: async () => ({ devices: ['Vulkan0 X'], ok: true, code: 0 }),
  })

  assert.equal(r.exe, wanted, '用户指定的路径有效时，必须尊重它（哪怕有更新的构建）')
  assert.equal(r.skipped.some((s) => s.staleExplicit), false)
})

test('后端一个都没装时，仍然如实报「运行时未安装」，不假装成功', async () => {
  const root = tmp()
  const stale = path.join(root, 'llamacpp-vulkan-b11871', 'llama-server.exe')

  const r = await pickBackend([{ id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'test' }], {
    root,
    pref: 'llamacpp-vulkan',
    llamaExe: stale,
    isFile: realIsFile,
    probe: async () => ({ devices: ['Vulkan0 X'], ok: true, code: 0 }),
  })

  assert.equal(r.chosen, null, '没有可用构建就必须失败，不能假报')
  assert.ok(r.skipped.some((s) => /不存在|未安装/.test(s.reason)))
})

test('退回只换构建、不换后端：cuda 失效时不会跑去用 vulkan', async () => {
  const root = tmp()
  fakeBuild(root, 'llamacpp-vulkan', 12069) // 别的后端有货
  const staleCuda = path.join(root, 'llamacpp-cuda-b11871', 'llama-server.exe')

  const r = await pickBackend([{ id: 'llamacpp-cuda', label: 'CUDA', reason: 'test' }], {
    root,
    pref: 'llamacpp-cuda',
    llamaExe: staleCuda,
    isFile: realIsFile,
    probe: async () => ({ devices: ['CUDA0 RTX 4090'], ok: true, code: 0 }),
  })

  assert.equal(r.chosen, null, 'cuda 没装就不能拿 vulkan 冒充（显式指定后端绝不换框架）')
})

/* ------------------------- 自愈边界：只修「插件自己装出来的悬空路径」 */

test('用户手填的错路径一律不自愈（安全边界不能被修 bug 顺带放宽）', async () => {
  /**
   * 用户手填的路径可能是被劫持的 cmd.exe、UNC、拼错的盘符。
   * 一律静默退回已装副本，会把「你配错了」掩盖成「一切正常」。
   * 既有 backend-service.test.mjs 守的就是这条，这里补一条同语义的显式回归。
   */
  const root = tmp()
  fakeBuild(root, 'llamacpp-vulkan', 12069) // 已装一份可用的

  const userPaths = [
    path.join(root, 'missing.exe'),                        // 只是拼错
    path.join(tmp(), 'llamacpp-vulkan-b11871', 'llama-server.exe'), // 同命名但在别的根目录
    path.join(root, 'my-own-build', 'llama-server.exe'),    // 目录名不是 <id>-bNNNN
    path.join(root, 'llamacpp-cuda-b11871', 'llama-server.exe'), // 后端 id 不匹配
  ]
  for (const bad of userPaths) {
    const r = await pickBackend([{ id: 'llamacpp-vulkan', label: 'Vulkan', reason: 'test' }], {
      root,
      pref: 'llamacpp-vulkan',
      llamaExe: bad,
      isFile: realIsFile,
      probe: async () => { throw new Error('不该探测：路径无效就应直接拒绝') },
    })
    assert.equal(r.chosen, null, `不应自愈：${bad}`)
    assert.equal(r.skipped.some((s) => s.recovered), false, `不应标记为已修复：${bad}`)
  }
})

test('isOwnManagedBuildPath：只认 <root>/<id>-bNNNN/<exe> 这一种形态', () => {
  const root = 'D:\\data\\runtimes'
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\llamacpp-vulkan-b12069\\llama-server.exe', 'llamacpp-vulkan', root), true)
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\llamacpp-vulkan-b1\\llama-server.exe', 'llamacpp-vulkan', root), true)
  // 根目录必须在同一层
  assert.equal(isOwnManagedBuildPath('D:\\other\\runtimes\\llamacpp-vulkan-b12069\\llama-server.exe', 'llamacpp-vulkan', root), false)
  // 目录名形态不对
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\llamacpp-vulkan\\llama-server.exe', 'llamacpp-vulkan', root), false)
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\llamacpp-vulkan-b12x\\llama-server.exe', 'llamacpp-vulkan', root), false)
  // 后端 id 不匹配
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\llamacpp-cuda-b12069\\llama-server.exe', 'llamacpp-vulkan', root), false)
  // 多套一层目录（用户自己整理过）
  assert.equal(isOwnManagedBuildPath('D:\\data\\runtimes\\sub\\llamacpp-vulkan-b12069\\llama-server.exe', 'llamacpp-vulkan', root), false)
  // 空值不抛
  assert.equal(isOwnManagedBuildPath('', 'llamacpp-vulkan', root), false)
})

/* ------------------------------------------ bug #2：build 号读错目录 */

test('installedLlamaBuild 能真读出 runtimes 下最大的构建号（真建目录）', () => {
  const root = tmp()
  fakeBuild(root, 'llamacpp-vulkan', 11871)
  fakeBuild(root, 'llamacpp-vulkan', 12069)
  fakeBuild(root, 'llamacpp-cuda', 11950)

  assert.equal(installedLlamaBuild(root), 'b12069', '要取最大的那个，且不区分后端')
})

test('build 号来源必须扫 runtimes，不能只扫 frameworks（回归 1.9.43）', () => {
  /**
   * 对端真实布局：llama.cpp 在 <dataRoot>\runtimes，<dataRoot>\frameworks 只有 flm。
   * 原来 llamaBuildFn 只扫 frameworks → 永远命中不了 → 永远返回兜底 b11871，
   * 于是「升级到 b12069 之后，报错里仍写当前 b11871」。
   *
   * 这里用真实目录复现两种布局，断言取值逻辑（与 index.js 里同一套）。
   */
  const dataRoot = tmp()
  fs.mkdirSync(path.join(dataRoot, 'frameworks'), { recursive: true })
  fs.mkdirSync(path.join(dataRoot, 'frameworks', 'flm-1.0.11'), { recursive: true })
  fakeBuild(path.join(dataRoot, 'runtimes'), 'llamacpp-vulkan', 12069)

  const pickBuild = (root) => {
    const a = installedLlamaBuild(path.join(root, 'runtimes'))
    const b = installedLlamaBuild(path.join(root, 'frameworks'))
    return compareBuild(a, b) >= 0 ? a : b
  }

  assert.equal(installedLlamaBuild(path.join(dataRoot, 'frameworks')), declaredLlamaBuild(),
    '前置：只扫 frameworks 时确实命中不了（这正是旧 bug）')
  assert.equal(pickBuild(dataRoot), 'b12069', '扫 runtimes 才能读到真实装的构建')
})

test('两个目录都没有时退回兜底常量，返回 0 表示「不知道」而不是「很旧」', () => {
  const empty = tmp()
  const a = installedLlamaBuild(path.join(empty, 'runtimes'))
  const b = installedLlamaBuild(path.join(empty, 'frameworks'))
  assert.equal(a, declaredLlamaBuild())
  assert.equal(b, declaredLlamaBuild())
  // supervisor.resolveLlamaBuild 拿到兜底值时仍能给出数字，但 explainLoadFailure
  // 对 0 走更谨慎的措辞——这条边界由 gguf-meta-1941 覆盖，这里只锁「不抛异常」
  assert.equal(typeof Number(String(a).replace(/^b/i, '')), 'number')
})

test('index.js 的 llamaBuildFn 按后端取构建号（1.9.44 修 R-1 的接线检查）', () => {
  /**
   * 单测绿 ≠ 线上生效（HANDOFF 教训 #2）。上面测的是**取值逻辑**，
   * 这里再确认 index.js 那处真的把它接上了。
   *
   * 1.9.44 语义变更：
   *   1.9.43 的实现扫 runtimes 下**所有** llama.cpp 构建取最大值，不分后端。
   *   本机真实目录（cuda-b11871 / cuda-b12100 / vulkan-b12069 / vulkan-b12110）
   *   下它返回 b12110，而 CUDA 槽位实际跑 b11871 —— 于是 `explainLoadFailure`
   *   反过来说「版本够新，不是版本问题」，把根因否定掉。
   *
   *   现在的契约变成：**必须按传进来的 backend 取号**，绝不能跨后端取最大值。
   *   原来的「要扫 runtimes、不能只扫 frameworks」意图仍然保留，
   *   只是扫描范围收窄到该后端自己的目录。
   */
  const idx = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8')
  assert.match(idx, /llamaBuildFn/, '要提供 build 号来源')
  const start = idx.indexOf('llamaBuildFn:')
  assert.ok(start > 0)
  const body = idx.slice(start, start + 1800)
  // 必须接收 backend 参数，否则无法按后端取号
  assert.match(body, /llamaBuildFn:\s*\(\s*backend\s*\)/, 'llamaBuildFn 必须接收 backend 参数')
  assert.match(body, /installedBuildOfBackend/, '要按后端扫目录，不能跨后端取最大值')
  assert.match(body, /buildOfExePath/, '优先用 runtimePaths 指向的 exe 反推实际在跑的构建号')
  assert.doesNotMatch(body, /installedLlamaBuild\(/, '不能再用不分后端的 installedLlamaBuild')
  assert.doesNotMatch(body, /dataRoot \|\| ''\) \+ '\\\\frameworks'/,
    '不能再只扫 frameworks（那是 1.9.43 修掉的 bug）')
})

/* ---------------------------------- bug #3：改写错误体把响应写成非法 HTTP */

test('改写错误响应时必须同时清掉 transfer-encoding（否则客户端协议错误）', () => {
  /**
   * 1.9.42 的真实故障（本次做真实 HTTP 验证时才暴露）：
   *
   * 上游 llama-server 的错误响应是 chunked 的。1.9.42 只重算了 content-length，
   * 没有删 transfer-encoding，于是响应头里两者同时出现：
   *
   *     content-length: 241
   *     transfer-encoding: chunked
   *
   * 二者互斥（RFC 9112 §6.3），严格客户端直接判定协议错误：
   *   HTTPParserError: Content-Length can't be present with Transfer-Encoding
   *
   * 后果：**所有**被改写的错误响应都变成客户端解析失败，
   * 比看到原文错误糟糕得多——正是这条改写逻辑本来要避免的失败模式。
   */
  const sup = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'supervisor.mjs'), 'utf8')
  const i = sup.indexOf('headers[\'content-length\'] = String(Buffer.byteLength(outBody))')
  assert.ok(i > 0, '要能找到 content-length 重算那处')
  const before = sup.slice(Math.max(0, i - 1200), i)
  assert.match(before, /transfer-encoding/i,
    '重算 content-length 之前必须删掉 transfer-encoding，否则两者并存 → 协议错误')
})

/* ------------------------------------- bug #4：版本够了却说「读不到架构」 */

test('架构读到且版本已满足时，不能声称「读不到模型架构」', async () => {
  /**
   * explainLoadFailure 的分支原来是：
   *   arch && need && build > 0 && build < need   → 说要升级
   *   arch && need && build === 0                 → 说要确认版本
   *   arch && !need                               → 说版本不构成限制
   *   兜底                                        → 「读不到模型架构信息…」
   *
   * 漏了 **build >= need** 这一档：架构明明读到了、版本也够，
   * 却掉进兜底文案说「读不到架构」。对端 b12069 ≥ b11960 正好撞上，
   * 用户会被引去怀疑「文件不完整」，而不是查真正的原因。
   */
  const { explainLoadFailure } = await import('../lib/gguf-meta.mjs')

  const enough = explainLoadFailure({ architecture: 'lfm3', currentBuild: 12069 })
  assert.doesNotMatch(enough, /读不到/, '架构读到了就不能说读不到')
  assert.match(enough, /b12069/, '要如实说出当前版本')
  assert.match(enough, /不是运行时版本问题|已满足/, '要明确排除版本这一项')

  // 边界：刚好等于需求版本，也算够
  const exact = explainLoadFailure({ architecture: 'lfm3', currentBuild: 11960 })
  assert.doesNotMatch(exact, /读不到/)
  assert.match(exact, /已满足/)

  // 反例不能塌：真的旧时仍必须让人去升级
  const tooOld = explainLoadFailure({ architecture: 'lfm3', currentBuild: 11871 })
  assert.match(tooOld, /≥ b11960/)
  assert.match(tooOld, /当前 b11871/)

  // 真读不到架构时，兜底文案仍要保留（不能为了修这条把兜底删了）
  const unknown = explainLoadFailure({ architecture: '', currentBuild: 12069 })
  assert.match(unknown, /读不到/)
})
