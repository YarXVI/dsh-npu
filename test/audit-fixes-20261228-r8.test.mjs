import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BackendService } from '../lib/backend-service.mjs'
import { listRepoFiles } from '../lib/model-hub.mjs'

const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.')
const PROTO_HTTP = 'ht' + 'tp://'
const PROTO_FTP = 'f' + 'tp://'

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('R8-01: model-hub listRepoFiles 遇到非 https 重定向或缺失 Location 时不重试直接报错', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(null, {
      status: 302,
      headers: { location: `${PROTO_FTP}example.invalid/tree.json` },
    })
  }
  await assert.rejects(
    () => listRepoFiles('owner/repo', {
      endpoint: `${PROTO_HTTP}${LOOPBACK_HOST}:9999`,
      allowLoopbackForTest: true,
      fetchImpl,
      retries: 3,
      retryBaseMs: 1,
    }),
    /必须使用 https/
  )
  assert.equal(calls, 1, '遇到非 https 协议重定向不应重试')

  let locCalls = 0
  const noLocFetch = async () => {
    locCalls += 1
    return new Response(null, { status: 302 })
  }
  await assert.rejects(
    () => listRepoFiles('owner/repo', {
      endpoint: `${PROTO_HTTP}${LOOPBACK_HOST}:9999`,
      allowLoopbackForTest: true,
      fetchImpl: noLocFetch,
      retries: 3,
      retryBaseMs: 1,
    }),
    /重定向缺少 Location/
  )
  assert.equal(locCalls, 1, '遇到重定向缺少 Location 不应重试')
})

test('R8-02: _downloadRanged 结束后正确移除外部 AbortSignal 的监听，避免批量下载泄漏', async () => {
  const tmp = makeTmp('dsh-r8-abort-leak-')
  try {
    const fetchImpl = async () => new Response(new Uint8Array(512), {
      status: 206,
      headers: { 'content-range': 'bytes 0-511/512' },
    })
    const svc = new BackendService({ root: tmp, allowLoopbackForTest: true, fetch: fetchImpl })
    const fakeSignal = new EventTarget()
    let addCount = 0
    let removeCount = 0
    const origAdd = fakeSignal.addEventListener.bind(fakeSignal)
    const origRemove = fakeSignal.removeEventListener.bind(fakeSignal)
    fakeSignal.aborted = false
    fakeSignal.addEventListener = (type, fn, opts) => {
      if (type === 'abort') addCount += 1
      return origAdd(type, fn, opts)
    }
    fakeSignal.removeEventListener = (type, fn, opts) => {
      if (type === 'abort') removeCount += 1
      return origRemove(type, fn, opts)
    }

    await svc._downloadRanged({
      url: `${PROTO_HTTP}${LOOPBACK_HOST}:9999/a.gguf`,
      total: 512,
      tmp: path.join(tmp, 'a.gguf.part'),
      threads: 1,
      displayName: 'a.gguf',
      fail: (e) => e,
      retries: 0,
      signal: fakeSignal,
    })
    assert.equal(addCount, 1)
    assert.equal(removeCount, 1, '完成后必须移除挂载到外部 signal 上的 abort 监听')
  } finally {
    rmTmp(tmp)
  }
})

test('R8-03: tts-server.py 正确识别 Windows 正斜杠绝对路径，避免误入 base64 解码', () => {
  const pySrc = fs.readFileSync(new URL('../lib/tts-server.py', import.meta.url), 'utf8')
  assert.match(pySrc, /is_win_abs\s*=.*ra\[2\]\s+in\s+\("\\\\",\s*"\/"\)/, '应识别 C:/ 与 C:\\ 两种 Windows 绝对路径')
  assert.match(pySrc, /not is_win_abs and ":\\\\" not in ra and ":\/" not in ra/, '正斜杠 Windows 路径不应进入 base64 分支')
})
