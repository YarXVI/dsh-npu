/**
 * 1.9.0「安装即最新版」在**服务层**的契约（BackendService.downloadRuntime / inspect）。
 *
 * 与 test/latest-install.test.mjs 的分工：那边锁 lib 层的回退语义，这边只验证
 * 服务层怎么把它接进去 —— 特别是「装完必须能被 installed() 选中」这条，
 * 否则就是「装了最新版却还跑旧的」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BackendService } from '../lib/backend-service.mjs'
import { installLatestLlama } from '../lib/latest-install.mjs'
import { installed } from '../lib/runtimes.mjs'

const hardware = { gpus: [{ vendor: 'nvidia', name: '测试 GPU' }], npus: [], available: true }

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-latest-svc-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

const injection = (overrides = {}) => ({
  detectHardware: async () => hardware,
  installed: () => null,
  isFile: () => false,
  probeDevices: async () => ({ devices: [] }),
  install: async () => assert.fail('服务层测试不该触发下载'),
  ...overrides,
})

const llamaRel = (build) => ({
  build,
  page: 'https://github.com/ggml-org/llama.cpp/releases',
  assets: {
    'llamacpp-vulkan': {
      name: `llama-${build}-bin-win-vulkan-x64.zip`,
      size: 1,
      sha256: 'a'.repeat(64),
      url: `https://github.com/ggml-org/llama.cpp/releases/download/${build}/x.zip`,
    },
  },
})

test('安装最新版后 installed() 必须选中这份新构建（否则装了也白装）', async (t) => {
  const root = temp(t)
  const seen = []
  const out = await installLatestLlama('llamacpp-vulkan', {
    dataRoot: root,
    resolve: async () => llamaRel('b99999'),
    installLatest: async (o) => {
      seen.push(o.build)
      const dir = path.join(root, 'runtimes', 'llamacpp-vulkan-' + o.build)
      fs.mkdirSync(dir, { recursive: true })
      const exe = path.join(dir, 'llama-server.exe')
      fs.writeFileSync(exe, 'MZ')
      return { exe, version: o.build, sha256: o.asset.sha256, downloaded: true }
    },
    installPinned: async () => assert.fail('有最新版时不该回退'),
  })
  assert.deepEqual(seen, ['b99999'])
  assert.equal(out.source, 'latest')
  assert.equal(installed(path.join(root, 'runtimes'), 'llamacpp-vulkan'), out.exe)
})

test('最新版目录比锁定版本目录新时，installed() 优先取新构建', async (t) => {
  const root = temp(t)
  const runtimeRoot = path.join(root, 'runtimes')
  // 先有锁定版本目录，再「装」一个更新的构建
  const pinnedDir = path.join(runtimeRoot, 'llamacpp-vulkan-b11871')
  fs.mkdirSync(pinnedDir, { recursive: true })
  fs.writeFileSync(path.join(pinnedDir, 'llama-server.exe'), 'MZ-old')
  const out = await installLatestLlama('llamacpp-vulkan', {
    dataRoot: root,
    resolve: async () => llamaRel('b12069'),
    installLatest: async (o) => {
      const dir = path.join(runtimeRoot, 'llamacpp-vulkan-' + o.build)
      fs.mkdirSync(dir, { recursive: true })
      const exe = path.join(dir, 'llama-server.exe')
      fs.writeFileSync(exe, 'MZ-new')
      return { exe, version: o.build, downloaded: true }
    },
    installPinned: async () => assert.fail('不该回退'),
  })
  assert.match(out.exe, /b12069/)
  assert.match(installed(runtimeRoot, 'llamacpp-vulkan'), /b12069/)
})

test('downloadRuntime：未知 id 直接拒绝（FLM 与三个 llama.cpp 之外的都不认）', async (t) => {
  const svc = new BackendService({ root: temp(t), inject: injection() })
  await assert.rejects(() => svc.downloadRuntime('llamacpp-metal'), /没有这个附加包/)
  await assert.rejects(() => svc.downloadRuntime('ollama'), /没有这个附加包/)
  assert.notEqual(svc.download && svc.download.state, 'running', '被拒绝的请求不该留下 running 状态')
})

test('inspect：把结构化硬件清单带出来，供面板判断有无 NPU', async (t) => {
  const noNpu = { gpus: [{ vendor: 'amd', name: 'Radeon' }], npus: [], available: true }
  const svc = new BackendService({ root: temp(t), inject: injection({ detectHardware: async () => noNpu }) })
  const report = await svc.inspect()
  assert.deepEqual(report.hardware.npus, [])
  assert.equal(report.hardware.gpus[0].vendor, 'amd')

  const withNpu = { gpus: [{ vendor: 'amd', name: 'Radeon' }], npus: [{ vendor: 'amd', name: 'AMD Ryzen AI NPU' }], available: true }
  const svc2 = new BackendService({ root: temp(t), inject: injection({ detectHardware: async () => withNpu }) })
  const report2 = await svc2.inspect()
  assert.equal(report2.hardware.npus.length, 1)
  assert.equal(report2.plan[0].id, 'flm', '有 AMD NPU 时 FLM 排在链首')
})

test('backendStates：三个 llama.cpp 后端 + FLM 都标为可安装（1.9.0 起 FLM 也能一键装最新版）', async (t) => {
  const svc = new BackendService({ root: temp(t), inject: injection() })
  const list = svc.backendStates()
  assert.deepEqual(list.map((b) => b.id).sort(), ['flm', 'llamacpp-cuda', 'llamacpp-rocm', 'llamacpp-vulkan'])
  assert.equal(list.find((b) => b.id === 'flm').canDownload, true, 'FLM 不在 RUNTIMES 清单里，但走的是同一条「装最新版」路径')
  for (const id of ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']) {
    assert.equal(list.find((b) => b.id === id).canDownload, true)
  }
})

test('安装进度：download 必须带 runtime 字段，面板才认得出是哪个后端在下', async (t) => {
  // 回归测试。历史 bug：index.js 的进度回调只写了 `file: id`，而 backendStates() /
  // 面板都读 `download.runtime === id` → 进度条永远不出现，用户只能看着卡住。
  const svc = new BackendService({ root: temp(t), inject: injection() })
  svc.download = { runtime: 'llamacpp-cuda', file: 'llamacpp-cuda', got: 100, total: 647 * 1048576, state: 'running' }
  const list = svc.backendStates()
  const cuda = list.find((b) => b.id === 'llamacpp-cuda')
  assert.equal(cuda.downloading, true, '正在下载的后端要标 downloading')
  assert.equal(cuda.progress.total, 647 * 1048576, '进度要能透出总字节数（CUDA 现在含 cudart）')
  assert.equal(list.find((b) => b.id === 'llamacpp-vulkan').downloading, false, '别的后端不受影响')
  assert.equal(list.find((b) => b.id === 'flm').downloading, false)
})
