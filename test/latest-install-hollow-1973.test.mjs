/**
 * P1-9 回归：**没有 exe 的残留目录**不能被当成「已安装」。
 *
 * 真机症状：解压中途失败/用户手动塞了个 readme 目录，留下
 * runtimes/llamacpp-vulkan-b19999/（里面没有 llama-server.exe）。
 * 旧实现 installedLlamaBuildOf() 只按目录名取最大构建号，于是：
 *   1. 面板认为「已装 b19999」→ 点「安装/重新安装最新版」走 already 分支，什么都不做；
 *   2. 后端永远起不来，用户也修不好（重装没反应）。
 *
 * 这里全部走**真实调用链**：installLatestLlama（生产入口，backend-service 直接调它）
 * + 真实目录 + 真实的 runtimes.installed() 判据，不用注入的假「已安装」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { installLatestLlama, hasInstalled } from '../lib/latest-install.mjs'
import { installed, LLAMACPP_BUILD } from '../lib/runtimes.mjs'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hollow-1973-'))
}

/** 造一个「只有残留文件、没有 exe」的空壳构建目录 */
function hollowBuild(runtimeRoot, id, build, files = { 'README.txt': '解压失败留下的残留' }) {
  const dir = path.join(runtimeRoot, id + '-' + build)
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data)
  return dir
}

/** 造一个**真正装好**的构建目录（有 llama-server.exe） */
function realBuild(runtimeRoot, id, build) {
  const dir = path.join(runtimeRoot, id + '-' + build)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'MZ-fake')
  return dir
}

const llamaRel = (build) => ({
  build,
  page: 'https://github.com/ggml-org/llama.cpp/releases',
  assets: {
    'llamacpp-vulkan': {
      name: 'llama-' + build + '-bin-win-vulkan-x64.zip',
      size: 1024,
      sha256: 'a'.repeat(64),
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/' + build + '/x.zip',
    },
  },
})

test('P1-9：只有 readme 的 llamacpp-vulkan-b19999 不算已安装，必须继续安装', async () => {
  const dataRoot = tempDir()
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  try {
    hollowBuild(runtimeRoot, 'llamacpp-vulkan', 'b19999')
    // 真实判据：没有 exe 就是没装
    assert.equal(installed(runtimeRoot, 'llamacpp-vulkan'), null, '空壳目录不能算已安装')
    assert.equal(hasInstalled(dataRoot, 'llamacpp-vulkan'), false)

    const calls = []
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async (o) => {
        calls.push(o.build)
        // 真实安装器会落地目录；这里就地模拟（下载/解压本身由 archive-slip 测试覆盖）
        realBuild(path.join(dataRoot, 'runtimes'), 'llamacpp-vulkan', o.build)
        return { exe: path.join(dataRoot, 'runtimes', 'llamacpp-vulkan-' + o.build, 'llama-server.exe'), version: o.build, downloaded: true }
      },
      installPinned: async () => assert.fail('能装最新版就不该回退'),
    })

    assert.deepEqual(calls, ['b12069'], '空壳目录存在时必须真的去装，而不是 already')
    assert.notEqual(out.already, true, '不能返回 already=true')
    assert.equal(out.downloaded, true)
    assert.equal(out.source, 'latest')
    assert.ok(fs.existsSync(out.exe), '装完必须真的有 exe：' + out.exe)
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P1-9：空壳目录号更大时，真的已安装的旧构建仍然算「装过」（不能反过来把好的判成没装）', async () => {
  const dataRoot = tempDir()
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  try {
    realBuild(runtimeRoot, 'llamacpp-vulkan', 'b12069')
    hollowBuild(runtimeRoot, 'llamacpp-vulkan', 'b19999')

    // 远端最新版就是 b12069：本机真的装好了，应该 already，不再下载 37MB
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async () => assert.fail('已装好同版本时不该重复下载'),
      installPinned: async () => assert.fail('不该回退'),
    })
    assert.equal(out.already, true)
    assert.equal(out.downloaded, false)
    assert.equal(out.version, 'b12069', '要报真实可用的构建号，不是空壳目录的 b19999')
    assert.match(out.exe, /b12069/, 'exe 必须指向真的有 llama-server.exe 的那个目录')
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P1-9：空壳目录号更大且远端更新时，装的是远端版本而不是被空壳挡住', async () => {
  const dataRoot = tempDir()
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  try {
    realBuild(runtimeRoot, 'llamacpp-vulkan', 'b12069')
    hollowBuild(runtimeRoot, 'llamacpp-vulkan', 'b19999')
    const calls = []
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b19999'),
      installLatest: async (o) => {
        calls.push(o.build)
        realBuild(runtimeRoot, 'llamacpp-vulkan', o.build)
        return { exe: path.join(runtimeRoot, 'llamacpp-vulkan-' + o.build, 'llama-server.exe'), version: o.build, downloaded: true }
      },
      installPinned: async () => assert.fail('不该回退'),
    })
    assert.deepEqual(calls, ['b19999'], '空壳目录不能冒充「已装 b19999」，必须真的重装')
    assert.notEqual(out.already, true)
    assert.equal(out.downloaded, true)
    assert.ok(fs.existsSync(out.exe), '重装后必须有真 exe：' + out.exe)
    assert.equal(installed(runtimeRoot, 'llamacpp-vulkan'), out.exe)
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P1-9：别的后端的空壳目录不影响本后端判断', async () => {
  const dataRoot = tempDir()
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  try {
    hollowBuild(runtimeRoot, 'llamacpp-cuda', 'b19999')   // 别的后端的空壳
    realBuild(runtimeRoot, 'llamacpp-vulkan', 'b12069')
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async () => assert.fail('本后端已装好，不该重装'),
      installPinned: async () => assert.fail('不该回退'),
    })
    assert.equal(out.already, true)
    assert.match(out.exe, /llamacpp-vulkan-b12069/)
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P1-9：内置锁定版本的目录是空的，installed() 也不认（同一判据）', async () => {
  const dataRoot = tempDir()
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  try {
    hollowBuild(runtimeRoot, 'llamacpp-vulkan', LLAMACPP_BUILD)
    assert.equal(installed(runtimeRoot, 'llamacpp-vulkan'), null, '没有 exe 的锁定版本目录不能算已安装')
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})