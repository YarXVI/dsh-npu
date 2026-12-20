/**
 * 2026-12-20：更新检查、安装与下载全部默认走国内镜像。
 * 验证真实导出的 URL 构造、回退链、Strata feed 环境变量与锁定版回退基址。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { githubMirrorCandidates, llamaRelease, flmRelease } from '../lib/framework-update.mjs'
import { installLatestLlama } from '../lib/latest-install.mjs'
import { fetchStrataLatest, updateStrata, installStrataVariant, installStrata } from '../lib/strata-install.mjs'

const GH = 'https://gh-proxy.com/'
const HK = 'https://hk.gh-proxy.com/'

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
function fakeChild(onClose) {
  const c = new EventEmitter()
  c.pid = 12345
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.kill = () => {}
  setImmediate(() => { if (onClose) onClose(c); else c.emit('close', 0, null) })
  return c
}

test('镜像候选：API 地址默认 gh-proxy → hk.gh-proxy，绝不直连；off 才回原址；自定义镜像优先', () => {
  const api = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10'
  assert.deepEqual(githubMirrorCandidates(api, ''), [GH + api, HK + api])
  assert.deepEqual(githubMirrorCandidates(api, 'https://mirror.example/'), ['https://mirror.example/' + api, GH + api, HK + api])
  assert.deepEqual(githubMirrorCandidates(api, 'off'), [api])
  assert.deepEqual(githubMirrorCandidates('https://hf-mirror.com/x', ''), ['https://hf-mirror.com/x'], '非 GitHub 地址不套镜像')
})

test('框架检查：llama.cpp / FastFlowLM 默认走国内镜像，主镜像 503 时自动回退备用镜像', async () => {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input) => {
    const u = String(input)
    calls.push(u)
    if (u.startsWith(GH + 'https://api.github.com/repos/ggml-org/llama.cpp/releases')) return new Response('temporary', { status: 503 })
    if (u.startsWith(HK + 'https://api.github.com/repos/ggml-org/llama.cpp/releases')) {
      return new Response(JSON.stringify([{ tag_name: 'b19999', assets: [] }]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (u.startsWith(GH + 'https://api.github.com/repos/ROCm/FastFlowLM/releases/latest')) {
      return new Response(JSON.stringify({ tag_name: 'v9.9.9', assets: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('not found', { status: 404 })
  }
  try {
    const ll = await llamaRelease('')
    assert.equal(ll.build, 'b19999')
    assert.deepEqual(calls, [
      GH + 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10',
      HK + 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10',
    ])
    calls.length = 0
    const flm = await flmRelease('')
    assert.equal(flm.version, '9.9.9')
    assert.deepEqual(calls, [GH + 'https://api.github.com/repos/ROCm/FastFlowLM/releases/latest'])
  } finally { globalThis.fetch = orig }
})

test('Strata 版本检查：默认国内镜像且失败回退备用镜像；mirror=off 才直连 API', async () => {
  const raw = 'https://api.github.com/repos/Niko1221/Strata/releases/latest'
  const seen = []
  const r = await fetchStrataLatest({
    fetchImpl: async (url) => {
      seen.push(String(url))
      if (seen.length === 1) return { ok: false, status: 503, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ tag_name: 'v0.2.36' }) }
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.latest, '0.2.36')
  assert.deepEqual(seen, [GH + raw, HK + raw])
  const seenOff = []
  const rOff = await fetchStrataLatest({
    mirror: 'off',
    fetchImpl: async (url) => { seenOff.push(String(url)); return { ok: false, status: 503, json: async () => ({}) } },
  })
  assert.equal(rOff.ok, false)
  assert.deepEqual(seenOff, [raw], '只有显式 off 才直连 GitHub API')
})

test('installStrata：安装脚本只走国内镜像，首次失败后备用镜像成功且 STRATA_FEED 指向同一镜像目录', async () => {
  const dataRoot = tmp('dnp-mirror-install-')
  try {
    const calls = []
    let captured = null
    const scriptBuf = new TextEncoder().encode('# fake install script')
    const fetchImpl = async (url) => {
      calls.push(String(url))
      if (calls.length === 1) return { ok: false, status: 503 }
      return { ok: true, status: 200, arrayBuffer: async () => scriptBuf.buffer }
    }
    const r = await installStrata({
      dataRoot, mirror: '', fetchImpl,
      execImpl: (exe, args, opts, cb) => {
        captured = { exe, args, env: opts.env }
        setImmediate(() => cb({ code: 1 }, '', 'stop-after-capture'))
        return { on() {} }
      },
    })
    assert.equal(r.ok, false)
    assert.match(r.reason, /退出码 1/)
    assert.deepEqual(calls, [
      GH + 'https://github.com/Niko1221/Strata/releases/latest/download/install.ps1',
      HK + 'https://github.com/Niko1221/Strata/releases/latest/download/install.ps1',
    ])
    assert.ok(captured, '应执行已下载的脚本')
    assert.equal(captured.env.STRATA_FEED, HK + 'https://github.com/Niko1221/Strata/releases/latest/download', '脚本内部下载也必须走同一国内镜像')
    assert.equal(captured.env.STRATA_DATA_DIR, path.join(dataRoot, 'runtimes', 'Strata'))
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('Strata 自身更新与变体安装：STRATA_UPDATE_FEED 指向国内镜像的签名源', async () => {
  const dataRoot = tmp('dnp-mirror-strata-update-')
  try {
    const launcher = { root: dataRoot, python: 'python.exe', script: 'strata.py' }
    const feedRaw = 'https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json'
    let up = null
    const r = await updateStrata({
      dataRoot, launcher, probe: async () => ({ available: true, version: '0.2.36' }), timeoutMs: 1000,
      spawn: (exe, args, opts) => { up = { args, env: opts.env }; return fakeChild() },
    })
    assert.equal(r.ok, true)
    assert.equal(up.env.STRATA_UPDATE_FEED, GH + feedRaw)
    assert.deepEqual(up.args.slice(-2), ['update', '--yes'])
    let v = null
    const rv = await installStrataVariant('strata-hip', {
      dataRoot, launcher, mirror: 'https://hk.gh-proxy.com/', timeoutMs: 1000,
      probe: async () => ({ available: true, version: '0.2.36' }),
      execFile: (exe, args, opts, cb) => { v = { args, env: opts.env }; return fakeChild(() => cb(null, 'updated', '')) },
    })
    assert.equal(rv.ok, true)
    assert.equal(v.env.STRATA_UPDATE_FEED, HK + feedRaw)
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})

test('installLatestLlama 回退锁定版：传给 ensureRuntime 的 baseUrl 默认也是国内镜像', async () => {
  const dataRoot = tmp('dnp-mirror-pinned-')
  try {
    let pin = null
    const out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      mirror: '',
      resolve: async () => { throw new Error('mirrors offline') },
      installLatest: async () => assert.fail('解析失败不该尝试最新版'),
      installPinned: async (o) => { pin = o; return { exe: 'stub.exe', version: 'b11871', downloaded: true } },
    })
    assert.equal(out.source, 'pinned')
    assert.equal(pin.baseUrl, GH + 'https://github.com/ggml-org/llama.cpp/releases/download')
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }) }
})
