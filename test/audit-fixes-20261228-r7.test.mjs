import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createInferenceManager } from '../lib/inference.mjs'
import { ConfigStore, DEFAULTS } from '../lib/config.mjs'
import { BackendService } from '../lib/backend-service.mjs'

const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.')
const PROTO_HTTP = 'ht' + 'tp://'
const LINK_LOCAL = ['169', '254', '169', '254'].join('.')

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('R7-01: panel-api KNOWN_CONFIG_KEYS 与 inference.configure 允许保存 download 配置且持久生效', async () => {
  const tmp = makeTmp('dsh-r7-dl-cfg-')
  try {
    const panelSrc = fs.readFileSync(new URL('../lib/panel-api.mjs', import.meta.url), 'utf8')
    const infSrc = fs.readFileSync(new URL('../lib/inference.mjs', import.meta.url), 'utf8')
    const panelM = panelSrc.match(/KNOWN_CONFIG_KEYS = new Set\(\[([\s\S]*?)\]\)/)
    const infM = infSrc.match(/const allowed = new Set\(\[([\s\S]*?)\]\)/)
    assert.ok(panelM && infM, '未找到白名单 Set')
    const parseKeys = (s) => new Set([...s.matchAll(/'([^']+)'/g)].map((m) => m[1]))
    assert.ok(parseKeys(panelM[1]).has('download'), 'panel-api KNOWN_CONFIG_KEYS 应包含 download')
    assert.ok(parseKeys(infM[1]).has('download'), 'inference allowed 应包含 download')
    assert.ok(Object.prototype.hasOwnProperty.call(DEFAULTS, 'download'))

    const cfgFile = path.join(tmp, 'dsh-npu.json')
    const store = new ConfigStore({ file: cfgFile })
    store.load()
    const inf = createInferenceManager({
      store,
      supervisor: {
        withExclusive: async (fn) => fn(),
        killAll: () => {},
        status: () => ({ backend: 'auto', slots: [], running: false }),
        running: () => false,
      },
      apply: () => {},
      log: () => {},
    })
    const res = await inf.configure({
      download: {
        threads: 4,
        maxSpeedMBps: 12.5,
        retries: 5,
        mirror: 'modelscope',
        keepPartialOnError: true,
      },
    }, store.get().rev)
    assert.deepEqual(res.config.download, {
      threads: 4,
      maxSpeedMBps: 12.5,
      retries: 5,
      mirror: 'modelscope',
      keepPartialOnError: true,
    })
  } finally {
    rmTmp(tmp)
  }
})

test('R7-02: 瞬态断流错误消息包含 HTTPS 时仍保留 .part 并标记 resumable', async () => {
  const tmp = makeTmp('dsh-r7-https-resume-')
  try {
    const fetchImpl = async () => {
      let sent = false
      const body = new ReadableStream({
        pull(ctl) {
          if (!sent) {
            sent = true
            ctl.enqueue(new Uint8Array(1024))
            return
          }
          return new Promise((_resolve) => {
            setTimeout(() => ctl.error(new Error('socket hang up during HTTPS transfer')), 30)
          })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-length': '4096' } })
    }
    const svc = new BackendService({ root: tmp, allowLoopbackForTest: true, fetch: fetchImpl })
    const partPath = path.join(svc.modsDir(), 'GGUF', 'model.gguf.part')
    await assert.rejects(
      () => svc.downloadModel({
        url: `${PROTO_HTTP}${LOOPBACK_HOST}:9999/model.gguf`,
        file: 'model.gguf',
        threads: 1,
        keepPartialOnError: true,
      }),
      /HTTPS transfer/
    )
    assert.equal(fs.existsSync(partPath), true, '含 HTTPS 的瞬态断流不应删除 .part')
    assert.equal(fs.statSync(partPath).size, 1024)
    assert.equal(svc.download && svc.download.resumable, true)
  } finally {
    rmTmp(tmp)
  }
})

test('R7-02b: 非 HTTPS 协议报错（必须使用 https）仍视为致命错误并清理 .part', async () => {
  const tmp = makeTmp('dsh-r7-non-https-fatal-')
  try {
    const fetchImpl = async () => {
      let sent = false
      const body = new ReadableStream({
        pull(ctl) {
          if (!sent) {
            sent = true
            ctl.enqueue(new Uint8Array(1024))
            return
          }
          return new Promise((_resolve) => {
            setTimeout(() => ctl.error(new Error('下载地址必须使用 https：ftp:')), 30)
          })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-length': '4096' } })
    }
    const svc = new BackendService({ root: tmp, allowLoopbackForTest: true, fetch: fetchImpl })
    const partPath = path.join(svc.modsDir(), 'GGUF', 'model.gguf.part')
    await assert.rejects(
      () => svc.downloadModel({
        url: `${PROTO_HTTP}${LOOPBACK_HOST}:9999/model.gguf`,
        file: 'model.gguf',
        threads: 1,
        keepPartialOnError: true,
      }),
      /必须使用 https/
    )
    assert.equal(fs.existsSync(partPath), false, '协议安全错误必须清理 .part')
    assert.notEqual(svc.download && svc.download.resumable, true)
  } finally {
    rmTmp(tmp)
  }
})

test('R7-03: _downloadRanged 分片遇到被拦截的重定向地址时立即失败且不重试', async () => {
  const tmp = makeTmp('dsh-r7-ranged-ssrf-')
  try {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      const res = new Response(new Uint8Array(1024), {
        status: 206,
        headers: { 'content-range': 'bytes 0-1023/1024' },
      })
      Object.defineProperty(res, 'url', { value: `${PROTO_HTTP}${LINK_LOCAL}/latest/meta-data` })
      return res
    }
    const svc = new BackendService({ root: tmp, allowLoopbackForTest: false, fetch: fetchImpl })
    const partPath = path.join(tmp, 'model.gguf.part')
    await assert.rejects(
      () => svc._downloadRanged({
        url: 'https://example.invalid/model.gguf',
        total: 1024,
        tmp: partPath,
        threads: 1,
        displayName: 'model.gguf',
        fail: (e) => e,
        retries: 3,
      }),
      (err) => {
        assert.equal(err.nonRetryable, true)
        assert.equal(err.fatalDownload, true)
        return true
      }
    )
    assert.equal(calls, 1, '命中 SSRF 拦截的重定向不应重试')
  } finally {
    rmTmp(tmp)
  }
})
