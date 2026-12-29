#!/usr/bin/env node
/**
 * 后台断点续传下载 yunfengwang/IndexTTS-2.5-onnx 到 <DSH_DATA_ROOT>/Mods/TTS/IndexTTS-2.5-ONNX
 * 使用 hf-mirror.com 镜像，单文件 .part 原子落盘，已存在且大小一致自动跳过。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const REPO = 'yunfengwang/IndexTTS-2.5-onnx'
const MIRROR = 'https://hf-mirror.com'
const DATA_ROOT = process.env.DSH_DATA_ROOT || process.cwd()
const DEST_DIR = process.argv[2] || path.join(DATA_ROOT, 'Mods', 'TTS', 'IndexTTS-2.5-ONNX')
const LOG_FILE = process.argv[3] || path.join(DATA_ROOT, '.cache', 'indextts2-download.log')

fs.mkdirSync(DEST_DIR, { recursive: true })
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  console.log(line)
  try { fs.appendFileSync(LOG_FILE, line + '\n', 'utf8') } catch { /* ignore */ }
}

function writeManifest() {
  const manifestPath = path.join(DEST_DIR, 'manifest.json')
  const data = {
    name: 'IndexTTS-2.5 ONNX',
    family: 'indextts2',
    repo: REPO,
    cloneSupported: true,
    languages: ['zh', 'en', 'ja'],
    sampleRate: 22050,
    updatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(manifestPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

async function listFiles() {
  const url = `${MIRROR}/api/models/${REPO}/tree/main?recursive=true`
  const r = await fetch(url, { headers: { 'user-agent': 'dsh-npu-downloader/1.0' }, signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error(`HTTP ${r.status} fetching tree: ${url}`)
  const text = (await r.text()).replace(/^\uFEFF/, '')
  const items = JSON.parse(text)
  return items.filter((it) => it && it.type === 'file' && it.path)
}

async function downloadFile(item, idx, total) {
  const rel = item.path.replace(/\\/g, '/')
  const destRoot = path.resolve(DEST_DIR)
  const outPath = path.resolve(destRoot, ...rel.split('/'))
  if (!outPath.startsWith(destRoot + path.sep)) {
    throw new Error(`非法路径越界: ${rel}`)
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const expected = Number(item.size) || 0

  if (fs.existsSync(outPath)) {
    const st = fs.statSync(outPath)
    if (expected > 0 && st.size === expected) {
      log(`[${idx}/${total}] 跳过（已存在）: ${rel} (${(st.size / 1048576).toFixed(1)} MB)`)
      return
    }
    if (expected === 0 && st.size > 0) {
      log(`[${idx}/${total}] 跳过（已存在）: ${rel}`)
      return
    }
  }

  const partPath = outPath + '.part'
  const encodedPath = rel.split('/').map(encodeURIComponent).join('/')
  const url = `${MIRROR}/${REPO}/resolve/main/${encodedPath}?download=true`

  for (let attempt = 1; attempt <= 3; attempt++) {
    let start = 0
    if (fs.existsSync(partPath)) {
      start = fs.statSync(partPath).size
      if (expected > 0 && start === expected) {
        fs.renameSync(partPath, outPath)
        log(`[${idx}/${total}] 恢复完成: ${rel}`)
        return
      }
      if (expected > 0 && start > expected) {
        try { fs.unlinkSync(partPath) } catch { /* ignore */ }
        start = 0
        log(`[${idx}/${total}] 发现超长损坏分片，已清理重下: ${rel}`)
      }
    }
    const headers = { 'user-agent': 'dsh-npu-downloader/1.0' }
    if (start > 0) headers.range = `bytes=${start}-`

    try {
      const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(600000) })
      if (r.status === 416 && expected > 0 && start === expected) {
        fs.renameSync(partPath, outPath)
        log(`[${idx}/${total}] 已完成（416）: ${rel}`)
        return
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const contentRange = String(r.headers.get('content-range') || '').toLowerCase()
      const append = start > 0 && r.status === 206 && contentRange.startsWith(`bytes ${start}-`)
      const ws = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' })
      let written = append ? start : 0
      let lastLog = Date.now()
      const nodeReadable = Readable.fromWeb(r.body)
      nodeReadable.on('data', (chunk) => {
        written += chunk.length
        const now = Date.now()
        if (now - lastLog > 10000) {
          lastLog = now
          const pct = expected > 0 ? ((written / expected) * 100).toFixed(1) + '%' : ''
          log(`[${idx}/${total}] 下载中: ${rel} ${(written / 1048576).toFixed(1)} MB ${pct}`)
        }
      })
      await pipeline(nodeReadable, ws)
      if (expected > 0 && written !== expected) {
        throw new Error(`下载不完整：期望 ${expected}，实际 ${written}`)
      }
      fs.renameSync(partPath, outPath)
      log(`[${idx}/${total}] 完成: ${rel} (${(written / 1048576).toFixed(1)} MB)`)
      return
    } catch (e) {
      log(`[${idx}/${total}] 重试 ${attempt}/3: ${rel} -> ${e.message || e}`)
      if (attempt === 3) throw e
      await new Promise((res) => setTimeout(res, 2000 * attempt))
    }
  }
}

async function main() {
  log(`开始下载 ${REPO} -> ${DEST_DIR}`)
  writeManifest()
  const files = await listFiles()
  const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0)
  log(`共发现 ${files.length} 个文件，总大小 ${(totalBytes / 1073741824).toFixed(2)} GB`)
  // 先下小文件，再下大权重文件
  files.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0))
  for (let i = 0; i < files.length; i++) {
    await downloadFile(files[i], i + 1, files.length)
  }
  writeManifest()
  log(`全部下载完成！${DEST_DIR}`)
}

main().catch((e) => {
  log(`下载失败: ${e.stack || e.message || e}`)
  process.exit(1)
})
