/**
 * 给 HTML 文件拍截图（无头 Edge，不依赖 CDP 会话）。
 *   node tools/shoot.mjs docs/ui-demo.html docs/ui-demo.png 760 1500
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const [file, out, w = '760', h = '1400'] = process.argv.slice(2)

if (!file || !out) { console.error('用法: node tools/shoot.mjs <html> <png> [w] [h]'); process.exit(1) }

const abs = path.resolve(file)
const outAbs = path.resolve(out)
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-'))

const args = [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--force-device-scale-factor=2',      // 2x 截图，字更清楚
  `--window-size=${w},${h}`,
  `--user-data-dir=${profile}`,
  `--screenshot=${outAbs}`,
  'file:///' + abs.replace(/\\/g, '/'),
]

const p = spawn(EDGE, args, { stdio: 'ignore' })
p.on('exit', () => {
  setTimeout(() => {
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
  }, 400)
  if (fs.existsSync(outAbs)) {
    const kb = Math.round(fs.statSync(outAbs).size / 1024)
    console.log(`✓ ${outAbs}  (${kb} KB)`)
  } else {
    console.error('✗ 没生成截图')
    process.exit(2)
  }
})
