import test from 'node:test'
import assert from 'node:assert/strict'

/* ===== 1.9.18：多模型「未找到已安装的 GGUF 模型」三处根因 ===== */

test('findModel 支持绝对路径（后端 svc.find 的调用来源）', async () => {
  const { findModel } = await import('../lib/mods.mjs')
  const list = [
    { file: 'Hy-MT2-1.8B-Q8_0.gguf', name: 'Hy-MT2-1.8B-Q8_0', path: 'D:\\LM_Studio_Models\\mods\\Hy-MT2-1.8B-Q8_0.gguf' },
    { file: 'other.gguf', name: 'other', path: 'D:\\LM_Studio_Models\\mods\\other.gguf' },
  ]
  // 用户报错原文里的那个路径必须命中
  const hit = findModel(list, 'D:\\LM_Studio_Models\\mods\\Hy-MT2-1.8B-Q8_0.gguf')
  assert.ok(hit, '绝对路径必须能找到模型（这正是报"未找到"的那条路径）')
  assert.equal(hit.file, 'Hy-MT2-1.8B-Q8_0.gguf')
  // 正斜杠写法也认
  assert.ok(findModel(list, 'd:/lm_studio_models/mods/hy-mt2-1.8b-q8_0.gguf'), '大小写/分隔符不敏感')
  // 目录不同但同名（配置从别的机器拷过来）也认
  assert.ok(findModel(list, 'E:\\other\\dir\\Hy-MT2-1.8B-Q8_0.gguf'), '按文件名兜底')
  // 短名照旧
  assert.ok(findModel(list, 'Hy-MT2-1.8B-Q8_0.gguf'))
  assert.ok(findModel(list, 'Hy-MT2-1.8B-Q8_0'))
  assert.equal(findModel(list, 'NoSuchModel'), null, '不存在的名字不能误命中')
})

test('modelsOf 给扁平数组补 backend（否则下拉框为空、提交空 model）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  // 关键：数组分支必须做 map 补 backend，不能再是裸 return raw
  assert.doesNotMatch(src, /if \(Array\.isArray\(raw\)\) return raw/,
    '扁平数组不能原样返回——后端的 GGUF 项没有 backend 字段，下游会全部过滤掉')
  assert.match(src, /Array\.isArray\(raw\)/, '要有数组分支')
  assert.match(src, /backend: 'llamacpp'/, '要给缺 backend 的项补上 llamacpp')
})

/**
 * 1.9.18 的历史 bug：多模型卡把主槽位（`chat-llamacpp-cuda`）当成用户添加的模型
 * 显示出来。当时的修法是「/slots 过滤掉 main / main-*」。
 *
 * 1.9.21 设计变更把这个修法**换掉了**：单模型和多模型不再是两种模式，而是
 * 同一张调用表里 1 行和 N 行的区别。主槽位必须出现在表里（它就是单模型那一行，
 * 也是唯一能服务的模型），否则用户看不到「当前实际在服务的模型叫什么」。
 *
 * 所以新的契约不是「过滤掉主槽位」，而是「**标出**它是主槽位」——
 * 前端用 `isMain` 决定不给它移除按钮，用 `onCurrentBackend` 弱化非当前框架的行。
 * 这样既不会再让用户以为主槽位是自己加的，又保留了它作为第一行的必要信息。
 */
test('调用表包含主槽位但标注 isMain（不再靠过滤隐藏它）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')
  // 必须有主槽位判定，且是**标注**而不是过滤
  assert.match(src, /isMainSlot/, '要有主槽位判定')
  /**
   * 1.9.45 修 D-8：原来这里断言的是 `isMain: isMainSlot(s)`——只判 id 前缀。
   * 那会把「其他后端残留的 main-* 槽位」也标成主槽位，而此时它根本不在
   * 当前后端上、永远不会被服务（切 Vulkan→ROCm→Vulkan 即可复现）。
   * 现在的契约：主槽位必须**同时**属于当前后端。
   */
  assert.match(src, /isMain:\s*isMainSlot\(s\)\s*&&\s*\(String\(s\.backend \|\| ''\) === currentBackend\s*\|\|\s*String\(s\.backend \|\| ''\) === 'llamacpp'\)/,
    '主槽位必须同时属于当前后端，不能只按 id 前缀判')
  assert.doesNotMatch(src, /isMain:\s*isMainSlot\(s\)\s*,/,
    '不能退回只按 id 前缀判主槽位（会把别的后端残留槽位标成主槽位）')
  assert.doesNotMatch(src, /filter\(isMultiSlot\)/,
    '1.9.21 起不再过滤主槽位——调用表要包含它作为「单模型」那一行')
  // 非当前框架的槽位要弱化而不是消失（用户需要看到它存在、以及为什么没生效）
  assert.match(src, /onCurrentBackend/, '要标出哪些槽位不属于当前框架')
  assert.match(src, /callAs:/, '要给出 API 的 model 字段该填什么')
})
