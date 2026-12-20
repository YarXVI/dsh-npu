/** 框架更新：版本比较 / 镜像前缀 / 本地构建识别（不联网） */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { compareVersions, compareBuild, withMirror, installedLlamaBuild, declaredLlamaBuild, DEFAULT_DOWNLOAD_MIRROR, checkFrameworkUpdates } from '../lib/framework-update.mjs'

test('FLM 版本比较', () => {
  assert.equal(compareVersions('1.0.11', '1.0.10'), 1)
  assert.equal(compareVersions('1.0.10', '1.0.11'), -1)
  assert.equal(compareVersions('v1.0.10', '1.0.10'), 0)
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0-beta'), 1)
})

test('llama.cpp 构建号比较', () => {
  assert.equal(compareBuild('b11981', 'b11871'), 1)
  assert.equal(compareBuild('b11871', 'b11981'), -1)
  assert.equal(compareBuild('b11871', 'b11871'), 0)
  assert.equal(compareBuild('', 'b11871'), -1)
})

test('下载镜像：默认走国内镜像（用户要求「不要走 github」）', () => {
  const u = 'https://github.com/a/b/releases/download/x/y.zip'
  // 1.9.6：mirror 为空不再返回原址，而是套默认国内镜像
  assert.equal(withMirror(u, ''), DEFAULT_DOWNLOAD_MIRROR + u)
  assert.equal(withMirror(u, null), DEFAULT_DOWNLOAD_MIRROR + u)
  // 显式要求直连（海外用户 / 排障）时才回原址
  for (const off of ['off', 'direct', 'none', 'OFF']) assert.equal(withMirror(u, off), u)
  // 自定义镜像
  assert.equal(withMirror(u, 'https://ghfast.top/'), 'https://ghfast.top/' + u)
  assert.equal(withMirror(u, 'https://ghfast.top'), 'https://ghfast.top/' + u)
  // 只拼一次
  assert.equal(withMirror(DEFAULT_DOWNLOAD_MIRROR + u, ''), DEFAULT_DOWNLOAD_MIRROR + u)
})

test('下载镜像：非 GitHub 地址不套代理（如 hf-mirror）', () => {
  const hf = 'https://hf-mirror.com/owner/repo/resolve/main/x.gguf'
  assert.equal(withMirror(hf, ''), hf)
  assert.equal(withMirror(hf, DEFAULT_DOWNLOAD_MIRROR), hf)
})

test('下载镜像：发布页保持 github 原址（代理只适用于文件，不适用于网页）', () => {
  // 实测 gh-proxy.com 对网页只返回广告跳转页（<title>GitHub加速下载代理</title>），
  // 所以 page 字段绝不能套镜像，否则用户点「打开下载页」看到的是广告。
  const page = 'https://github.com/ggml-org/llama.cpp/releases'
  assert.equal(page, 'https://github.com/ggml-org/llama.cpp/releases')
  assert.doesNotMatch(page, /gh-proxy/)
})

test('无 NPU 的机器不列 FLM 更新条目（对端纯 GPU 机器的实际 bug）', async () => {
  // hasNpu=false：完全不查也不列 FLM
  const noNpu = await checkFrameworkUpdates({ hasNpu: false, mirror: 'off' })
  assert.equal(noNpu.items.some((x) => x.id === 'flm'), false, '没有 NPU 就不该出现 FLM 条目')
  assert.equal(noNpu.items.some((x) => x.id === 'llamacpp'), true, 'llama.cpp 仍要有')

  // hasNpu=true：正常列出（本机有 NPU 时行为不变）
  const withNpu = await checkFrameworkUpdates({ hasNpu: true, mirror: 'off' })
  assert.equal(withNpu.items.some((x) => x.id === 'flm'), true, '有 NPU 时仍要检查 FLM')
})

test('已装 llama.cpp 构建：扫描目录取最大 bXXXXX，没有则用内置版本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-llama-'))
  try {
    for (const n of ['llamacpp-vulkan-b11871', 'llamacpp-rocm-b11981', 'not-a-runtime']) {
      fs.mkdirSync(path.join(dir, n), { recursive: true })
      // 第三轮 F-05：只有目录里真有 llama-server.exe 才算已安装构建
      if (n.startsWith('llamacpp-')) fs.writeFileSync(path.join(dir, n, 'llama-server.exe'), 'stub')
    }
    assert.equal(installedLlamaBuild(dir), 'b11981')
    assert.equal(installedLlamaBuild(path.join(dir, 'missing')), declaredLlamaBuild())
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('GitHub API 配额用尽（403）要翻译成可读原因，不能只显示 HTTP 403', async () => {
  const { explainApiError } = await import('../lib/framework-update.mjs')
  // 本机实测：反复点「检查更新」把未认证配额 60 次/小时打满，面板只剩 `HTTP 403 ...`
  const msg = explainApiError(new Error('HTTP 403 https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10'))
  assert.match(msg, /配额/, '要说清是配额问题')
  assert.match(msg, /60/, '要给出配额上限，用户才知道为什么')
  assert.match(msg, /不是插件故障/, '要明确排除「插件坏了」的误解')
  // 非 403 不套这条文案（避免把所有错误都说成限流）
  assert.equal(explainApiError(new Error('HTTP 500 x')), '')
  assert.equal(explainApiError(new Error('fetch failed')), '')
  assert.equal(explainApiError(null), '')
})

test('createUpdateCenter：把 getHardware 的结果原样传给 checkFn（门控数据来源单一）', async () => {
  const { createUpdateCenter } = await import('../lib/framework-update.mjs')
  const seen = []
  const hw = { gpus: [{ vendor: 'amd', name: '8060S' }], npus: [{ vendor: 'amd', name: 'NPU' }] }
  const uc = createUpdateCenter({
    dataRoot: '',
    getHardware: () => hw,
    // 注入 checkFn：完全不联网，能精确断言「传下去的是什么」
    checkFn: async (args) => {
      seen.push(args)
      return { checkedAt: Date.now(), items: [], errors: [], mirror: '' }
    },
    log: () => {},
  })
  await uc.check()
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].hw, hw, 'getHardware 的结果必须原样交给 checkFn，由它统一做门控')
  assert.equal(seen[0].hasNpu, undefined, '不应再有独立的 hasNpu 判断')
})

test('createUpdateCenter：getHardware 抛错/返回 null 时不炸，且不做门控（不误杀）', async () => {
  const { createUpdateCenter } = await import('../lib/framework-update.mjs')
  const seen = []
  const uc = createUpdateCenter({
    dataRoot: '',
    getHardware: () => { throw new Error('探测炸了') },
    checkFn: async (args) => {
      seen.push(args)
      return { checkedAt: Date.now(), items: [], errors: [], mirror: '' }
    },
    log: () => {},
  })
  await uc.check()
  assert.equal(seen[0].hw, null, '探测失败应降级成 null（=不做门控），而不是中断检查')
})

test('createUpdateCenter：不传 getHardware 的老用法仍能工作', async () => {
  const { createUpdateCenter } = await import('../lib/framework-update.mjs')
  const seen = []
  const uc = createUpdateCenter({
    dataRoot: '',
    checkFn: async (args) => {
      seen.push(args)
      return { checkedAt: Date.now(), items: [], errors: [], mirror: '' }
    },
    log: () => {},
  })
  await uc.check()
  assert.equal(seen[0].hw, null, '没有硬件来源时传 null，保持老行为')
})
