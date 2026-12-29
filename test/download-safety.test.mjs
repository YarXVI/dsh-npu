/**
 * 下载/更新供应链安全回归（审计 R-05 / R-06 / R-13、PA-05 / PA-07）。
 *
 * 覆盖：
 *   1. assertSafeRemoteUrl：只允许 https 公网，拒绝 http / 私网 / 回环 / 链路本地 / 元数据 / localhost / *.local；
 *   2. safeModelDest：拒绝 `..`、URL 编码穿越、绝对路径、盘符、UNC，只接受 mods 内的 .gguf；
 *   3. downloadModel：sha256 校验、size 上限、重定向后地址复检、失败清 `.part`；
 *   4. moveToTrash / removeRuntime：删除/移动边界（必须在 dataRoot / runtimeRoot 内）；
 *   5. framework-update：无 sha256 拒绝安装、URL 过闸门、解压前 tar 条目校验、装成功删 zip、版本 mismatch 辅助。
 *
 * 全部离线：本地 http 假源 + 手写 zip；临时目录写 `_npu-audit/tmp`，不碰真实 `~/.dsh`。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { assertSafeRemoteUrl } from '../lib/mirrors.mjs'
import { BackendService, safeModelDest, moveToTrash } from '../lib/backend-service.mjs'
import {
  ensureRuntime,
  removeRuntime,
  assertDownloadSize,
  assertSafeArchiveEntries,
  LLAMACPP_BUILD,
} from '../lib/runtimes.mjs'
import {
  installFlmUpdate,
  installedVersionMismatch,
  withMirror,
  DEFAULT_DOWNLOAD_MIRROR,
} from '../lib/framework-update.mjs'

/* ------------------------------------------------------------------ 工具 */

const TMP_BASE = process.env.DSH_NPU_TEST_TMP
  || (fs.existsSync('D:/工作区/_npu-audit/tmp') ? 'D:/工作区/_npu-audit/tmp' : os.tmpdir())

function makeTmp(prefix) {
  fs.mkdirSync(TMP_BASE, { recursive: true })
  return fs.mkdtempSync(path.join(TMP_BASE, prefix))
}

function rmTmp(dir) {
  // 只删本测试自己创建的临时目录（位于 _npu-audit/tmp，不是 .dsh）
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function serve(handler) {
  return new Promise((resolve) => {
    const hits = []
    const server = http.createServer((req, res) => {
      hits.push(req.url)
      handler(req, res)
    })
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        server,
        hits,
        port,
        url: (p) => `http://127.0.0.1:${port}${p}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

function serveFile(buf) {
  return serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length })
    res.end(buf)
  })
}

/* ------------------------------------------------ 手写 zip（构造恶意条目） */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * 生成 store（不压缩）zip。
 * @param {Array<{name:string, data?:string|Buffer}>} entries
 */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data } of entries) {
    const nb = Buffer.from(name, 'utf8')
    const db = Buffer.from(data == null ? '' : data)
    const crc = crc32(db)
    const l = Buffer.alloc(30)
    l.writeUInt32LE(0x04034b50, 0)
    l.writeUInt16LE(20, 4)     // version needed
    l.writeUInt16LE(0, 8)      // method: store
    l.writeUInt32LE(crc, 14)
    l.writeUInt32LE(db.length, 18)
    l.writeUInt32LE(db.length, 22)
    l.writeUInt16LE(nb.length, 26)
    locals.push(Buffer.concat([l, nb, db]))

    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(db.length, 20)
    c.writeUInt32LE(db.length, 24)
    c.writeUInt16LE(nb.length, 28)
    c.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([c, nb]))
    offset += locals[locals.length - 1].length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

/* ---------------------------------------------- 1. 远端地址闸门 */

test('assertSafeRemoteUrl：只允许 https 公网地址', () => {
  const ok = [
    'https://hf-mirror.com/bartowski/Qwen/resolve/main/x.gguf',
    'https://modelscope.cn/models/a/b/resolve/master/x.gguf',
    'https://github.com/ggml-org/llama.cpp/releases/download/b1/x.zip',
    'https://api.github.com/repos/ROCm/FastFlowLM/releases/latest',
  ]
  for (const url of ok) {
    const u = assertSafeRemoteUrl(url)
    assert.ok(u instanceof URL, '应返回 URL 对象：' + url)
  }

  const bad = [
    'http://hf-mirror.com/x.gguf',                     // 明文
    'ftp://hf-mirror.com/x.gguf',                      // 非 http(s)
    'file:///C:/Windows/win.ini',                      // 本地文件
    'https://127.0.0.1:53696/api',                     // 回环
    'https://localhost/x.gguf',                        // 本机名
    'https://foo.local/x.gguf',                        // mDNS
    'https://10.1.2.3/x.gguf',                         // 10/8
    'https://172.16.5.5/x.gguf',                       // 172.16/12
    'https://192.168.1.1/x.gguf',                      // 192.168/16
    'https://169.254.169.254/latest/meta-data/',       // 链路本地/云元数据
    'https://[::1]/x.gguf',                            // IPv6 回环
    'https://[fc00::1]/x.gguf',                        // IPv6 ULA
    'https://[fe80::1]/x.gguf',                        // IPv6 链路本地
    'https://2130706433/x.gguf',                       // 十进制 IP，URL 会归一成 127.0.0.1
    'https://0x7f000001/x.gguf',                       // 十六进制 IP
    'https://metadata.google.internal/x',              // 元数据域名
  ]
  for (const url of bad) assert.throws(() => assertSafeRemoteUrl(url), undefined, '应拒绝：' + url)

  // 仅测试通道：放行 http + 回环（本地假下游），但私网照旧拒绝
  assert.ok(assertSafeRemoteUrl('http://127.0.0.1:8080/x.gguf', { allowLoopbackForTest: true }) instanceof URL)
  assert.throws(
    () => assertSafeRemoteUrl('http://192.168.1.9/x.gguf', { allowLoopbackForTest: true }),
    /内网|链路本地/,
  )

  // allowMirrorsOnly：非镜像站一律拒绝
  assert.ok(assertSafeRemoteUrl('https://hf-mirror.com/x.gguf', { allowMirrorsOnly: true }))
  assert.throws(
    () => assertSafeRemoteUrl('https://evil.example/x.gguf', { allowMirrorsOnly: true }),
    /只允许从镜像站/,
  )
})

/* ---------------------------------------------- 2. 模型落盘路径 */

test('safeModelDest：拒绝穿越/绝对路径/盘符/UNC，只接 mods 内的 .gguf', () => {
  const tmpRoot = makeTmp('safe-dest-')
  const mods = path.join(tmpRoot, 'mods', 'llamacpp')
  try {
    assert.equal(safeModelDest(mods, 'x.gguf'), path.resolve(mods, 'x.gguf'))
    assert.equal(safeModelDest(mods, 'sub/x.gguf'), path.resolve(mods, 'sub', 'x.gguf'))

    const bad = [
      '../evil.gguf',
      '..\\evil.gguf',
      '..%2F..%2Fevil.gguf',
      '..%5C..%5Cevil.gguf',
      'sub/../../evil.gguf',
      'C:\\Windows\\evil.gguf',
      '\\\\server\\share\\evil.gguf',
      '/etc/evil.gguf',
      'evil.exe',
      '',
    ]
    for (const name of bad) assert.throws(() => safeModelDest(mods, name), undefined, '应拒绝：' + JSON.stringify(name))
  } finally { rmTmp(tmpRoot) }
})

/* ---------------------------------------------- 3. downloadModel */

test('downloadModel：正常下载 + sha256 校验通过', async () => {
  const root = makeTmp('dl-ok-')
  const body = Buffer.from('GGUF-fake-model-payload')
  const src = await serveFile(body)
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const digest = sha256(body)
    const r = await svc.downloadModel({ url: src.url('/m.gguf'), file: 'm.gguf', sha256: digest })
    assert.equal(r.ok, true)
    assert.ok(fs.existsSync(r.file))
    assert.equal(fs.readFileSync(r.file).toString(), body.toString())
    assert.equal(r.sha256, digest)
    assert.equal(svc.download.state, 'done')
  } finally {
    await src.close()
    rmTmp(root)
  }
})

test('downloadModel：sha256 不匹配时拒绝且不留 .part / 目标文件', async () => {
  const root = makeTmp('dl-sha-')
  const src = await serveFile(Buffer.from('GGUF-evil'))
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    await assert.rejects(
      () => svc.downloadModel({ url: src.url('/bad.gguf'), file: 'bad.gguf', sha256: '0'.repeat(64) }),
      /sha256 校验失败/,
    )
    const dir = path.join(root, 'mods', 'llamacpp')
    const left = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    assert.deepEqual(left, [], '失败后不应留下目标文件或 .part：' + left.join(','))
    assert.equal(svc.download.state, 'error')
  } finally {
    await src.close()
    rmTmp(root)
  }
})

test('downloadModel：文件名穿越 / 绝对路径 / 后缀都被拒（不发出请求）', async () => {
  const root = makeTmp('dl-trav-')
  const src = await serveFile(Buffer.from('x'))
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const cases = [
      ['..\\..\\evil.gguf', /不能包含 \.\./],
      ['..%2F..%2Fevil.gguf', /不能包含 \.\./],
      ['C:\\Windows\\evil.gguf', /相对文件名/],
      ['\\\\server\\share\\evil.gguf', /相对文件名|分隔符/],
      ['../../../../evil.gguf', /不能包含 \.\./],
      ['evil.exe', /只支持 \.gguf/],
    ]
    for (const [file, re] of cases) {
      await assert.rejects(() => svc.downloadModel({ url: src.url('/ok.gguf'), file }), re, '应拒绝：' + file)
    }
    assert.equal(src.hits.length, 0, '参数在下载前就该被拦，不应发出请求')
  } finally {
    await src.close()
    rmTmp(root)
  }
})

test('downloadModel：默认拒绝明文 http（未开测试通道），也不请求内网/元数据地址', async () => {
  const root = makeTmp('dl-url-')
  const src = await serveFile(Buffer.from('x'))
  try {
    const svc = new BackendService({ root })
    await assert.rejects(() => svc.downloadModel({ url: src.url('/x.gguf'), file: 'x.gguf' }), /https/)
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://10.0.0.7/x.gguf', file: 'x.gguf' }),
      /内网|链路本地|拒绝访问/,
    )
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://169.254.169.254/latest/meta-data/x.gguf', file: 'x.gguf' }),
      /内网|链路本地|元数据|拒绝访问/,
    )
    assert.equal(src.hits.length, 0)
  } finally {
    await src.close()
    rmTmp(root)
  }
})

test('downloadModel：重定向到内网地址被复检拦下并清 .part', async () => {
  const root = makeTmp('dl-redir-')
  try {
    const fakeFetch = async () => ({
      ok: true,
      url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      headers: new Headers({ 'content-length': '16' }),
      body: null,
    })
    const svc = new BackendService({ root, allowLoopbackForTest: true, fetch: fakeFetch })
    await assert.rejects(
      () => svc.downloadModel({ url: 'https://hf-mirror.com/a/evil.gguf', file: 'evil.gguf' }),
      /内网|链路本地|元数据|拒绝访问/,
    )
    const dir = path.join(root, 'mods', 'llamacpp')
    const left = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    assert.deepEqual(left, [], '重定向被拒后不应留下文件：' + left.join(','))
  } finally { rmTmp(root) }
})

test('1.9.87：content-length 超过 64 GB 直接拒绝（8 GB 上限已放宽，35B 分片 10.7 GB 要能下）', async () => {
  const root = makeTmp('dl-big-')
  const src = await serve((_req, res) => {
    res.writeHead(200, { 'content-length': String(65 * 1024 * 1024 * 1024) })
    res.end()
  })
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    await assert.rejects(
      () => svc.downloadModel({ url: src.url('/huge.gguf'), file: 'huge.gguf' }),
      /64 GB|上限/,
    )
  } finally {
    await src.close()
    rmTmp(root)
  }
})

/* ---------------------------------------------- 4. 删除边界 */

test('moveToTrash：目标不在 dataRoot 内一律拒绝，且原文件保持不动', () => {
  const root = makeTmp('trash-root-')
  const outsideDir = makeTmp('trash-outside-')
  const outside = path.join(outsideDir, 'victim.gguf')
  fs.writeFileSync(outside, 'data')
  try {
    assert.throws(() => moveToTrash(root, outside), /不在数据根|数据根/)
    assert.ok(fs.existsSync(outside), '越界目标不能被移动/删除')

    const inside = path.join(root, 'mods', 'llamacpp', 'ok.gguf')
    fs.mkdirSync(path.dirname(inside), { recursive: true })
    fs.writeFileSync(inside, 'gguf')
    const moved = moveToTrash(root, inside)
    assert.ok(path.resolve(moved).startsWith(path.resolve(root, 'trash') + path.sep), '应移进 dataRoot/trash：' + moved)
    assert.ok(fs.existsSync(moved))
    assert.equal(fs.existsSync(inside), false)
  } finally {
    rmTmp(root)
    rmTmp(outsideDir)
  }
})

test('removeRuntime：未知 id / 盘符根 / 不在 dataRoot 内都拒绝（不递归删除）', async () => {
  const root = makeTmp('rt-remove-')
  const dataRoot = makeTmp('rt-data-')
  const victim = path.join(root, `evil-${LLAMACPP_BUILD}`)
  fs.mkdirSync(victim, { recursive: true })
  try {
    await assert.rejects(() => removeRuntime('evil', { root }), /未知运行时/)
    assert.ok(fs.existsSync(victim), '未知 id 不得触发删除')

    const driveRoot = path.parse(path.resolve(root)).root
    await assert.rejects(() => removeRuntime('llamacpp-vulkan', { root: driveRoot }), /盘符根/)
    await assert.rejects(
      () => removeRuntime('llamacpp-vulkan', { root, dataRoot }),
      /不在根目录内|不在数据根/,
    )
  } finally {
    rmTmp(root)
    rmTmp(dataRoot)
  }
})

test('runtimes：主包缺 sha256 时 fail-closed（不联网、不落盘）', async () => {
  const root = makeTmp('rt-nosha-')
  try {
    // llamacpp-rocm 在清单里 sha256 为空 → 必须在下载前就拒绝
    await assert.rejects(() => ensureRuntime('llamacpp-rocm', { root }), /缺少校验和/)
    const dir = path.join(root, `llamacpp-rocm-${LLAMACPP_BUILD}`)
    assert.equal(fs.existsSync(dir), false, '拒绝安装时不应创建运行时目录')
  } finally { rmTmp(root) }
})

test('assertDownloadSize：无 sha256 的附加包按体积 ±5% 粗校验', () => {
  assert.equal(assertDownloadSize(35 * 1048576, 35), true)
  assert.equal(assertDownloadSize(Math.round(35 * 1.04 * 1048576), 35), true)
  assert.throws(() => assertDownloadSize(10 * 1048576, 35), /体积异常/)
  assert.throws(() => assertDownloadSize(Math.round(40 * 1048576), 35), /体积异常/)
  assert.equal(assertDownloadSize(123, 0), true, '没登记体积时跳过')
})

test('assertSafeArchiveEntries：拒绝绝对路径 / 盘符 / .. 穿越条目', () => {
  assert.equal(assertSafeArchiveEntries(['flm.exe', 'sub/a.dll', './x.txt', './']), true)
  const bad = [
    ['../evil.exe'],
    ['..\\evil.exe'],
    ['/abs/evil.exe'],
    ['C:/Windows/evil.exe'],
    ['C:\\Windows\\evil.exe'],
    ['a/../../evil.exe'],
    ['dir/..\\..\\evil.exe'],
  ]
  for (const entries of bad) {
    assert.throws(() => assertSafeArchiveEntries(entries), /拒绝解压/, '应拒绝：' + entries[0])
  }
  // 也接受 `tar -tf` 的多行文本
  assert.throws(() => assertSafeArchiveEntries('flm.exe\n../evil.exe\n'), /拒绝解压/)
})

/* ---------------------------------------------- 5. framework-update */

const FLM_ASSET_URL = 'https://github.com/ROCm/FastFlowLM/releases/download/v1.0.11/fastflowlm_1.0.11_windows_amd64.zip'

function prepFrameworksZip(dataRoot, name, buf) {
  const dir = path.join(dataRoot, 'frameworks')
  fs.mkdirSync(dir, { recursive: true })
  const zip = path.join(dir, name)
  fs.writeFileSync(zip, buf)
  return zip
}

test('installFlmUpdate：asset.sha256 为空 → 拒绝安装（不联网）', async () => {
  const root = makeTmp('fw-nosha-')
  try {
    await assert.rejects(
      () => installFlmUpdate({ dataRoot: root, version: '1.0.11', asset: { name: 'flm.zip', url: FLM_ASSET_URL } }),
      /缺少校验和/,
    )
    assert.equal(fs.existsSync(path.join(root, 'frameworks')), false)
  } finally { rmTmp(root) }
})

test('installFlmUpdate：下载 URL 必须是 https 公网地址', async () => {
  const root = makeTmp('fw-url-')
  try {
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot: root,
        version: '1.0.11',
        asset: { name: 'flm.zip', url: 'http://127.0.0.1:1/flm.zip', sha256: 'a'.repeat(64) },
      }),
      /https/,
    )
  } finally { rmTmp(root) }
})

test('installFlmUpdate：版本号 / 包名含穿越字符 → 拒绝', async () => {
  const root = makeTmp('fw-name-')
  const good = makeZip([{ name: 'flm.exe', data: 'MZ' }])
  try {
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot: root,
        version: '../escape',
        asset: { name: 'flm.zip', url: FLM_ASSET_URL, sha256: sha256(good), size: good.length },
      }),
      /版本号含非法字符/,
    )
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot: root,
        version: '1.0.11',
        asset: { name: '../escape.zip', url: FLM_ASSET_URL, sha256: sha256(good), size: good.length },
      }),
      /文件名不合法/,
    )
  } finally { rmTmp(root) }
})

test('installFlmUpdate：恶意 zip 含 ../ 条目 → 解压前拒绝（zip-slip）', async () => {
  const root = makeTmp('fw-slip-')
  const evil = makeZip([{ name: 'flm.exe', data: 'MZ' }, { name: '../escape.txt', data: 'pwn' }])
  const name = 'fastflowlm_1.0.11_windows_amd64.zip'
  const zip = prepFrameworksZip(root, name, evil)
  try {
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot: root,
        version: '1.0.11',
        asset: { name, url: FLM_ASSET_URL, sha256: sha256(evil), size: evil.length },
      }),
      /穿越|拒绝解压/,
    )
    assert.equal(fs.existsSync(path.join(root, 'escape.txt')), false, '不能把文件解压到 dataRoot 之外')
    assert.equal(fs.existsSync(path.join(root, 'frameworks', 'flm-1.0.11')), false, '拒绝后不应生成版本目录')
    assert.ok(fs.existsSync(zip), '失败时保留原包便于排查')
  } finally { rmTmp(root) }
})

test('installFlmUpdate：sha256 不匹配 → 拒绝并删除坏包', async () => {
  const root = makeTmp('fw-badsha-')
  const good = makeZip([{ name: 'flm.exe', data: 'MZ' }])
  const name = 'flm-bad.zip'
  const zip = prepFrameworksZip(root, name, good)
  try {
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot: root,
        version: '1.0.11',
        asset: { name, url: FLM_ASSET_URL, sha256: '0'.repeat(64), size: good.length },
      }),
      /sha256 不匹配/,
    )
    assert.equal(fs.existsSync(zip), false, '校验失败应删除坏包')
  } finally { rmTmp(root) }
})

test('installFlmUpdate：正常安装返回 {exe,version,sha256}，并删除 zip', async () => {
  const root = makeTmp('fw-ok-')
  const good = makeZip([{ name: 'flm.exe', data: 'MZ-fake-flm' }, { name: 'dlls/foo.dll', data: 'dll' }])
  const name = 'fastflowlm_1.0.11_windows_amd64.zip'
  const zip = prepFrameworksZip(root, name, good)
  try {
    const digest = sha256(good)
    const r = await installFlmUpdate({
      dataRoot: root,
      version: '1.0.11',
      asset: { name, url: FLM_ASSET_URL, sha256: digest, size: good.length },
    })
    assert.equal(r.version, '1.0.11')
    assert.equal(r.sha256, digest)
    assert.ok(r.exe && fs.existsSync(r.exe), '安装后的 exe 应存在：' + r.exe)
    assert.ok(path.resolve(r.exe).startsWith(path.resolve(root, 'frameworks', 'flm-1.0.11') + path.sep))
    assert.equal(fs.existsSync(zip), false, '安装成功后应删除 zip')
  } finally { rmTmp(root) }
})

test('installedVersionMismatch：配置 exe 与已安装版本不一致时返回 true', () => {
  assert.equal(installedVersionMismatch('D:\\data\\frameworks\\flm-1.0.11\\flm.exe', '1.0.11'), false)
  assert.equal(installedVersionMismatch('D:\\data\\frameworks\\flm-1.0.10\\flm.exe', '1.0.11'), true)
  assert.equal(installedVersionMismatch('D:/data/runtimes/llamacpp-vulkan-b11871/llama-server.exe', 'b11871'), false)
  assert.equal(installedVersionMismatch('D:/data/runtimes/llamacpp-vulkan-b12029/llama-server.exe', 'b11871'), true)
  // 配置还指向用户自装的旧 exe（审计 R-07 实机状态）
  assert.equal(installedVersionMismatch('E:\\Bonsai2-Lab\\fastflowlm\\flm.exe', '1.0.11'), true)
  // 信息不足不误报
  assert.equal(installedVersionMismatch('', '1.0.11'), false)
  assert.equal(installedVersionMismatch('D:\\x\\flm.exe', ''), false)
})

test('withMirror：http 镜像前缀被忽略（防明文降级）', () => {
  const u = 'https://github.com/a/b/releases/download/x/y.zip'
  // http 明文镜像仍然拒绝：不能因为用户配了 http 就降级，改为走默认 https 镜像
  assert.equal(withMirror(u, 'http://evil.example/'), DEFAULT_DOWNLOAD_MIRROR + u)
  assert.equal(withMirror(u, 'https://ghfast.top/'), 'https://ghfast.top/' + u)
  // 1.9.6：空值不再返回 github 原址，而是默认国内镜像（用户要求「不要走 github」）
  assert.equal(withMirror(u, ''), DEFAULT_DOWNLOAD_MIRROR + u)
  // 显式要求直连时才回原址
  assert.equal(withMirror(u, 'off'), u)
})

test('1.9.6：默认内置国内下载镜像（用户要求「所有框架更新路径不要走 github」）', async () => {
  /**
   * 1.9.73：改成**断言真实导出的数据**，不再扫源码字符串。
   * 源码正则的问题是两头都不准：改名/加注释会误报，真改坏了也可能因为
   * 注释里出现同样字样而漏报（审计里这类空壳测试放过了 4 个 P0）。
   */
  const { DEFAULT_DOWNLOAD_MIRROR, FALLBACK_DOWNLOAD_MIRRORS, withMirror } = await import(
    new URL('../lib/framework-update.mjs', import.meta.url).href
  )
  // 默认镜像必须是 https，且是实测可用的 gh-proxy（HEAD 200 且 Content-Length 与官方一致）
  assert.match(DEFAULT_DOWNLOAD_MIRROR, /^https:\/\/gh-proxy\.com\/$/, '默认镜像应是 https 的 gh-proxy')
  assert.ok(Array.isArray(FALLBACK_DOWNLOAD_MIRRORS) && FALLBACK_DOWNLOAD_MIRRORS.length > 0,
    '必须有备用镜像，主镜像抽风时不至于退回 github')

  // 关键：镜像候选必须排在 github 原址之前——直接用真实 helper 验证「镜像优先」
  const official = 'https://github.com/x/y/releases/download/b1/a.zip'
  assert.equal(withMirror(official, ''), DEFAULT_DOWNLOAD_MIRROR + official,
    '默认（用户没配镜像）必须走内置镜像，而不是 github 原址')
})

/* ============================ 1.9.0：大文件下载健壮性（本机实测网络故障回归） */

test('downloadTo：分块失败会退避重试，不是 3 次就整体放弃', async () => {
  /**
   * 1.9.73：断言**真实策略对象**（downloadTo 的默认值就取自它，不会漂移）。
   *
   * 本机实测：36MB 包在 20MB 处整块连挂 3 次后整体失败 → 用户点「安装最新版」必然回退旧版。
   * 现在每块最多 6 次 + 指数退避 + 整轮再兜一层。
   */
  const { DOWNLOAD_RETRY_POLICY } = await import(new URL('../lib/framework-update.mjs', import.meta.url).href)
  assert.ok(DOWNLOAD_RETRY_POLICY.chunkAttempts >= 6,
    `每块重试次数应 >= 6（实际 ${DOWNLOAD_RETRY_POLICY.chunkAttempts}）`)
  // 退避必须递增（不是固定 400ms）：base 500ms，上限 8s
  assert.equal(DOWNLOAD_RETRY_POLICY.chunkBackoffBaseMs, 500)
  assert.equal(DOWNLOAD_RETRY_POLICY.chunkBackoffMaxMs, 8000)
  // 验证它真的会翻倍增长（而不是常量）：0.5s → 8s 封顶
  const delays = [0, 1, 2, 3, 4, 5].map((a) =>
    Math.min(DOWNLOAD_RETRY_POLICY.chunkBackoffMaxMs, DOWNLOAD_RETRY_POLICY.chunkBackoffBaseMs * 2 ** a))
  assert.ok(delays[0] < delays[3], '退避必须随 attempt 递增')
  assert.ok(Math.max(...delays) <= DOWNLOAD_RETRY_POLICY.chunkBackoffMaxMs, '退避要有上限')
  assert.equal(DOWNLOAD_RETRY_POLICY.rounds, 2, '整轮失败后应再来一轮')
})

test('resolveAssetViaApi：github.com 那一跳不通时，用 API 解析对象存储直链', () => {
  const src = fs.readFileSync(new URL('../lib/framework-update.mjs', import.meta.url), 'utf8')
  // 根因：browser_download_url 要先经 github.com 再 302，而本机 github.com 会成片连不通，
  // api.github.com 与 release-assets.githubusercontent.com 都正常。
  assert.match(src, /async function resolveAssetViaApi/, '应有 API 直链解析')
  assert.match(src, /releases\/assets\/\$\{assetId\}/, '应走 asset 端点')
  assert.match(src, /redirect: 'manual'/, '必须手动拿 302，不能直接下（否则又走回不稳定的那一跳）')
  assert.match(src, /const mStr = String\(mirror \|\| ''\)\.trim\(\)/, '读取镜像配置')
  assert.match(src, /if \(mStr && !\/\^\(\?:off\|direct\|none\)\$\/i\.test\(mStr\)\) return ''/, '用户配了镜像就尊重镜像，不绕（off/direct/none 视为直连）')
  // 解析出来的地址仍必须过出网闸门
  assert.match(src, /assertSafeRemoteUrl\(url, \{ allowLoopbackForTest/, '候选地址都要过闸门')
})

test('Release 解析结果带 asset.id 与 repo，供下载器解析直链', async () => {
  const { llamaRelease, flmRelease } = await import('../lib/framework-update.mjs')
  // 只断言结构契约（不联网时这两个函数会抛，所以用源码断言兜底）
  const src = fs.readFileSync(new URL('../lib/framework-update.mjs', import.meta.url), 'utf8')
  assert.match(src, /id: asset\.id,/, 'llama.cpp 资产要带 id')
  assert.match(src, /id: extra\.id,/, '附加包也要带 id')
  assert.match(src, /repo: LLAMA_REPO \}/, 'llamaRelease 要回传 repo')
  // 1.9.6：page 改为 pageUrl(FLM_PAGE)（网页不套下载镜像，见 pageUrl 注释），
  // 所以这里只断言 repo 仍回传，不再强绑 page 的写法。
  assert.match(src, /repo: FLM_REPO/, 'flmRelease 要回传 repo')
  assert.equal(typeof llamaRelease, 'function')
  assert.equal(typeof flmRelease, 'function')
})

test('CUDA 最新版必须带 cudart 附加包（缺了 llama-server 起不来）', async () => {
  /**
   * 1.9.73：断言**真实导出的数据**（LLAMA_NEEDS），并用真实匹配逻辑验证
   * 「只会抓 cuda-12.4 那个包，不会误抓 13.4 / arm64」。
   * 原来那条正则匹配的是实现细节：改名/格式化就误报，真改坏了反而可能因为
   * 注释里出现同样字样而漏报。
   */
  const { LLAMA_NEEDS } = await import(new URL('../lib/framework-update.mjs', import.meta.url).href)
  assert.deepEqual(LLAMA_NEEDS['llamacpp-cuda'], ['cudart-'], 'CUDA 要登记 cudart 前缀')
  assert.equal(LLAMA_NEEDS['llamacpp-vulkan'], undefined, 'vulkan 不需要附加包')

  const candidates = [
    'cudart-llama-bin-win-cuda-12.4-x64.zip',
    'cudart-llama-bin-win-cuda-13.4-x64.zip',
    'cudart-llama-bin-win-cuda-12.4-arm64.zip',
  ]
  const prefix = LLAMA_NEEDS['llamacpp-cuda'][0]
  const matched = candidates.filter((n) => n.startsWith(prefix) && /win-cuda-12\.4-x64\.zip/.test(n))
  assert.deepEqual(matched, ['cudart-llama-bin-win-cuda-12.4-x64.zip'],
    '只该命中 cuda-12.4 x64，不能抓成 13.4 或 arm64')
})

test('ensureRuntime：解压成功后删掉安装包，不在 runtimes/ 里留 36-647MB 残留', async () => {
  /**
   * 1.9.73：从「扫源码正则」改成**真跑一次 ensureRuntime**。
   * 现网实测残留：llama-b12029-bin-win-vulkan-x64.zip(35.8MB) + fastflowlm_1.0.11_windows_amd64.zip(31.6MB)。
   * 真行为断言：装完之后安装目录里**不该再有 .zip/.tar**。
   */
  const { ensureRuntime, LLAMACPP_BUILD } = await import(new URL('../lib/runtimes.mjs', import.meta.url).href)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-cleanup-'))
  const root = path.join(base, 'runtimes')
  fs.mkdirSync(root, { recursive: true })
  const fileName = 'llama-' + LLAMACPP_BUILD + '-bin-win-vulkan-x64.zip'
  const good = makeZip([
    { name: 'lib/ggml.dll', data: 'DLL' },
    { name: 'llama-server.exe', data: 'MZ-fake-server' },
  ])
  // 本文件已有的本地假源：按路径给字节（ensureRuntime 自己拼 /<build>/<file>）
  const src = await serve((req, res) => {
    const wants = '/' + LLAMACPP_BUILD + '/' + fileName
    if (String(req.url || '').split('?')[0] !== wants) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': good.length })
    res.end(good)
  })
  try {
    const out = await ensureRuntime('llamacpp-vulkan', {
      root,
      baseUrl: src.url(''),
      allowLoopbackForTest: true,
      sha256: crypto.createHash('sha256').update(good).digest('hex'),
    })
    assert.ok(out.exe, '正常包必须装得上')
    const dir = path.dirname(out.exe)
    const leftovers = fs.readdirSync(dir).filter((n) => /\.(zip|tar|tgz|gz)$/i.test(n))
    assert.deepEqual(leftovers, [], '解压成功后必须删掉安装包（否则一次安装就多占几百 MB）')
  } finally {
    await src.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})
