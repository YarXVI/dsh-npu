/**
 * 「安装即最新版」（lib/latest-install.mjs）的行为契约。
 *
 * 用户原话：「MPU 插件的后端框架在用户选择安装时就直接安装最新版本，而不是等安装好后
 * 发现还有更新」。所以这里逐条锁死语义：
 *   1. 能解析到最新 Release → 装最新版，source='latest'；
 *   2. 解析不到 / 装不上 → 回退内置锁定版本，source='pinned' 且**必须**带 fallbackReason；
 *   3. 已是最新 → 不重复下载；
 *   4. 两条路都失败才抛错；
 *   5. FLM 没有内置可回退版本 → 沿用已有 flm.exe（source='existing'），都没有才报错。
 *
 * 全部注入 resolve/install，不联网、不下载。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  INSTALLABLE,
  describeInstallResult,
  installLatest,
  installLatestFlm,
  installLatestLlama,
} from '../lib/latest-install.mjs'
import { LLAMACPP_BUILD, fileNameFor, buildOfDirName, installedBuilds, removeRuntime } from '../lib/runtimes.mjs'

function tempDir(prefix = 'latest-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 在给定的 runtimes 根目录里造一个「已安装某个构建」的目录 */
function fakeBuildIn(runtimeRoot, id, build) {
  const dir = path.join(runtimeRoot, `${id}-${build}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'MZ-fake')
  return dir
}

/** 造一个「已安装某个构建」的运行时目录（dataRoot 版，内部走 <dataRoot>/runtimes） */
function fakeInstalled(root, id, build) {
  return fakeBuildIn(path.join(root, 'runtimes'), id, build)
}

const llamaRel = (build, extra = {}) => ({
  build,
  page: 'https://github.com/ggml-org/llama.cpp/releases',
  assets: Object.fromEntries(
    Object.keys(extra.assets || { 'llamacpp-vulkan': 1, 'llamacpp-rocm': 1, 'llamacpp-cuda': 1 })
      .map((id) => [id, { name: fileNameFor(id, build), size: 1024, sha256: 'a'.repeat(64), url: `https://github.com/x/${build}/${id}.zip` }]),
  ),
  ...extra,
})

test('INSTALLABLE：FLM 与三个 llama.cpp 后端都能「安装即最新」', () => {
  assert.deepEqual([...INSTALLABLE].sort(), ['flm', 'llamacpp-cuda', 'llamacpp-rocm', 'llamacpp-vulkan'])
})

test('llama.cpp：有最新版就装最新版，不再写死内置构建号', async () => {
  const dataRoot = tempDir()
  const calls = []
  try {
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async (o) => {
        calls.push(o)
        return { exe: 'D:\\x\\llamacpp-vulkan-b12069\\llama-server.exe', version: o.build, sha256: 'b'.repeat(64), downloaded: true }
      },
      installPinned: async () => assert.fail('有最新版时不该走回退'),
    })
    assert.equal(out.source, 'latest')
    assert.equal(out.version, 'b12069')
    assert.equal(out.latest.version, 'b12069')
    assert.equal(out.fallbackReason, undefined)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].build, 'b12069', '必须把最新构建号传给安装器')
    assert.equal(calls[0].backendId, 'llamacpp-vulkan')
    assert.ok(calls[0].asset.url, '必须带上最新版的资产地址')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('llama.cpp：解析不到最新版 → 回退内置锁定版本，并给出回退原因', async () => {
  const dataRoot = tempDir()
  try {
    const out = await installLatestLlama('llamacpp-rocm', {
      dataRoot,
      resolve: async () => { throw new Error('fetch failed（离线）') },
      installLatest: async () => assert.fail('解析失败时不该尝试最新版'),
      installPinned: async (o) => {
        assert.equal(o.root, path.join(dataRoot, 'runtimes'), '回退下载要落在 runtimes 根内')
        fakeInstalled(dataRoot, 'llamacpp-rocm', LLAMACPP_BUILD)
        return { exe: path.join(o.root, `llamacpp-rocm-${LLAMACPP_BUILD}`, 'llama-server.exe'), downloaded: true }
      },
    })
    assert.equal(out.source, 'pinned')
    assert.equal(out.version, LLAMACPP_BUILD)
    assert.match(out.fallbackReason, /离线/, '回退原因要原样带给面板')
    assert.ok(out.notes.length >= 1)
    assert.match(describeInstallResult(out), /内置锁定版本/, '日志/提示必须写明装的是内置版本')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('llama.cpp：最新版装失败（如 sha256 不匹配）→ 也回退，不把用户卡在安装失败', async () => {
  const dataRoot = tempDir()
  try {
    const out = await installLatestLlama('llamacpp-cuda', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async () => { throw new Error('llama.cpp 更新包 sha256 不匹配：期望 aaaa…，拿到 bbbb…') },
      installPinned: async (o) => ({ exe: path.join(o.root, `llamacpp-cuda-${LLAMACPP_BUILD}`, 'llama-server.exe'), downloaded: true }),
    })
    assert.equal(out.source, 'pinned')
    assert.match(out.fallbackReason, /sha256 不匹配/)
    assert.equal(out.latest.version, 'b12069', '仍要把「本来能装到的最新版」告诉面板，方便它提示可更新')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('llama.cpp：两条路都失败 → 抛错（不能再静默假装成功）', async () => {
  const dataRoot = tempDir()
  try {
    await assert.rejects(
      () => installLatestLlama('llamacpp-vulkan', {
        dataRoot,
        resolve: async () => { throw new Error('HTTP 403') },
        installPinned: async () => { throw new Error('缺少校验和（sha256），拒绝安装') },
      }),
      /缺少校验和/,
    )
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('llama.cpp：已装构建不低于最新版 → 不重复下载（already）', async () => {
  const dataRoot = tempDir()
  try {
    fakeInstalled(dataRoot, 'llamacpp-vulkan', 'b12069')
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12052'),
      installLatest: async () => assert.fail('已是最新不该再下载 37 MB'),
      installPinned: async () => assert.fail('不该回退'),
    })
    assert.equal(out.source, 'latest')
    assert.equal(out.already, true)
    assert.equal(out.downloaded, false)
    assert.equal(out.version, 'b12069', '报告「本机装着的构建」而不是远端那个更旧的')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('llama.cpp：未知 id → 明确拒绝', async () => {
  await assert.rejects(() => installLatestLlama('llamacpp-metal', { dataRoot: tempDir() }), /没有这个附加包/)
  await assert.rejects(() => installLatest('llamacpp-metal', { dataRoot: tempDir() }), /没有这个附加包/)
})

test('llama.cpp：缺数据根 → 拒绝（不往 cwd 里装）', async () => {
  await assert.rejects(() => installLatestLlama('llamacpp-vulkan', {}), /缺数据根/)
})

test('FLM：能解析到最新版 → 装最新版，版本取 Release 的 tag', async () => {
  const dataRoot = tempDir()
  const calls = []
  try {
    const out = await installLatestFlm({
      dataRoot,
      currentExe: '',
      resolve: async () => ({
        id: 'flm', label: 'FastFlowLM (AMD NPU)', version: '1.0.11',
        page: 'https://github.com/ROCm/FastFlowLM/releases',
        asset: { name: 'fastflowlm_1.0.11_windows_amd64.zip', size: 33165900, sha256: 'c'.repeat(64), url: 'https://github.com/ROCm/FastFlowLM/releases/download/v1.0.11/fastflowlm_1.0.11_windows_amd64.zip' },
      }),
      installLatest: async (o) => {
        calls.push(o)
        return { exe: path.join(dataRoot, 'frameworks', 'flm-1.0.11', 'flm.exe'), version: o.version, sha256: o.asset.sha256, downloaded: true }
      },
    })
    assert.equal(out.source, 'latest')
    assert.equal(out.version, '1.0.11')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].asset.url.includes('fastflowlm_1.0.11_windows_amd64.zip'))
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('FLM：离线且本机已有 flm.exe → 沿用已有版本（不假装装了个不存在的内置版本）', async () => {
  const dataRoot = tempDir()
  const exe = path.join(dataRoot, 'my-flm', 'flm.exe')
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(exe, 'MZ-fake')
  try {
    const out = await installLatestFlm({
      dataRoot,
      currentExe: exe,
      localVersion: async () => '1.0.10',
      resolve: async () => { throw new Error('fetch failed（离线）') },
      installLatest: async () => assert.fail('离线时不该尝试下载'),
    })
    assert.equal(out.source, 'existing')
    assert.equal(out.exe, exe)
    assert.equal(out.version, '1.0.10')
    assert.match(out.fallbackReason, /离线/)
    assert.match(describeInstallResult(out), /继续使用已有版本/)
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('FLM：离线且本机没有 flm.exe → 报错并给出手动下载页', async () => {
  const dataRoot = tempDir()
  try {
    await assert.rejects(
      () => installLatestFlm({
        dataRoot,
        currentExe: '',
        resolve: async () => { throw new Error('fetch failed（离线）') },
        installLatest: async () => assert.fail('不该尝试下载'),
      }),
      /ROCm\/FastFlowLM\/releases/,
    )
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('FLM：本机版本已不低于最新版 → 不重复下载', async () => {
  const dataRoot = tempDir()
  const exe = path.join(dataRoot, 'flm', 'flm.exe')
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(exe, 'MZ-fake')
  try {
    const out = await installLatestFlm({
      dataRoot,
      currentExe: exe,
      localVersion: async () => '1.0.11',
      resolve: async () => ({
        version: '1.0.11',
        page: 'https://github.com/ROCm/FastFlowLM/releases',
        asset: { name: 'flm.zip', size: 1, sha256: 'd'.repeat(64), url: 'https://github.com/x/y.zip' },
      }),
      installLatest: async () => assert.fail('已是最新不该再下载'),
    })
    assert.equal(out.source, 'latest')
    assert.equal(out.already, true)
    assert.equal(out.version, '1.0.11')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('installLatest 分发：flm 走 FLM 分支，llamacpp-* 走 llama 分支', async () => {
  const dataRoot = tempDir()
  try {
    const flm = await installLatest('flm', {
      dataRoot,
      currentExe: '',
      resolve: async () => { throw new Error('offline') },
      installLatest: async () => assert.fail('不该下载'),
    }).catch((e) => ({ error: e.message }))
    assert.match(flm.error, /FastFlowLM/, 'flm 必须走 FLM 的错误文案')

    const llama = await installLatest('llamacpp-vulkan', {
      dataRoot,
      resolve: async () => llamaRel('b12069'),
      installLatest: async (o) => ({ exe: 'x', version: o.build, downloaded: true }),
    })
    assert.equal(llama.source, 'latest')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

/* ---------------------------------------------- 目录命名 / 卸载（配套不变量） */

test('fileNameFor / buildOfDirName：文件名与目录名跟构建号一一对应', () => {
  assert.equal(fileNameFor('llamacpp-vulkan', 'b12069'), 'llama-b12069-bin-win-vulkan-x64.zip')
  assert.equal(fileNameFor('llamacpp-rocm', 'b12069'), 'llama-b12069-bin-win-rocm-10.0-x64.zip')
  assert.equal(fileNameFor('llamacpp-cuda', 'b12069'), 'llama-b12069-bin-win-cuda-12.4-x64.zip')
  assert.throws(() => fileNameFor('llamacpp-metal'), /未知运行时/)
  assert.equal(buildOfDirName('llamacpp-vulkan', 'llamacpp-vulkan-b12069'), 'b12069')
  assert.equal(buildOfDirName('llamacpp-vulkan', 'llamacpp-vulkan-b11871.staging-1'), '')
  assert.equal(buildOfDirName('llamacpp-vulkan', 'llamacpp-rocm-b12069'), '', '别的后端的构建目录不算')
})

test('removeRuntime：卸载会清掉该后端的全部构建目录（不只锁定版本）', async () => {
  const root = tempDir('rt-remove-')
  try {
    for (const build of ['b11871', 'b12029', 'b12069']) fakeBuildIn(root, 'llamacpp-vulkan', build)
    fakeBuildIn(root, 'llamacpp-rocm', 'b12069')
    assert.deepEqual(installedBuilds(root, 'llamacpp-vulkan'), [
      'llamacpp-vulkan-b12069', 'llamacpp-vulkan-b12029', 'llamacpp-vulkan-b11871',
    ])
    const removed = await removeRuntime('llamacpp-vulkan', { root })
    assert.equal(removed.length, 3)
    assert.deepEqual(installedBuilds(root, 'llamacpp-vulkan'), [])
    assert.deepEqual(installedBuilds(root, 'llamacpp-rocm'), ['llamacpp-rocm-b12069'], '别的后端不能被连坐')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
