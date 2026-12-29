/**
 * image-input.mjs — 读本机图片成 data URL（给 `npu_vision` 用）。
 *
 * 边界：
 *   - 只收常见位图格式（扩展名判定 + 文件头嗅探双保险）；
 *   - 有大小上限（默认 12 MB，base64 后约 16 MB，llama.cpp 能收）；
 *   - 只读普通文件，拒绝目录/符号链接目标不存在的情况；
 *   - 不做压缩（不引依赖），超限就把错误说明白，让调用方先压。
 */
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_MAX_IMAGE_BYTES = 12 * 1024 * 1024

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
})

/** 文件头嗅探：扩展名可以骗人，头骗不了 */
function sniffMime(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (buf.toString('ascii', 0, 2) === 'BM') return 'image/bmp'
  return ''
}

/**
 * @param {string} filePath 本机绝对路径（相对路径按当前工作目录解析）
 * @param {{ maxBytes?: number }} [opts]
 * @returns {{ dataUrl: string, bytes: number, mime: string, name: string }}
 */
export function readImageAsDataUrl(filePath, opts = {}) {
  const raw = String(filePath || '').trim()
  if (!raw) throw new Error('图片路径为空')
  if (/^[\\/]{2}/.test(raw)) throw new Error('拒绝 UNC 或设备路径')
  const abs = path.resolve(raw)
  if (/^[\\/]{2}/.test(abs)) throw new Error('拒绝 UNC 或设备路径')
  let stat
  try {
    stat = fs.statSync(abs)
  } catch {
    throw new Error(`图片不存在或不可读：${abs}`)
  }
  if (!stat.isFile()) throw new Error(`不是普通文件：${abs}`)
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_IMAGE_BYTES
  if (stat.size <= 0) throw new Error(`图片是空文件：${abs}`)
  if (stat.size > maxBytes) {
    throw new Error(`图片 ${(stat.size / 1048576).toFixed(1)} MB，超过上限 ${(maxBytes / 1048576).toFixed(1)} MB；请先压缩或截取局部`)
  }
  const ext = path.extname(abs).toLowerCase()
  const declared = MIME_BY_EXT[ext]
  if (!declared) {
    throw new Error(`不支持的图片格式「${ext || '(无扩展名)'}」；支持 ${Object.keys(MIME_BY_EXT).join(' / ')}`)
  }
  const buf = fs.readFileSync(abs)
  const sniffed = sniffMime(buf)
  if (!sniffed) throw new Error(`文件内容不像图片（${path.basename(abs)}）；请确认路径指向的是图片而不是改名的其它文件`)
  // 扩展名与文件头冲突时以**文件头**为准（用户把 png 改名成 .jpg 很常见，能读就该读）
  return {
    dataUrl: `data:${sniffed};base64,${buf.toString('base64')}`,
    bytes: buf.length,
    mime: sniffed,
    name: path.basename(abs),
  }
}