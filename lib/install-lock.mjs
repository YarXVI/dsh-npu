/**
 * 安装/更新互斥锁（第四轮 R4-UPDATE-04）。
 *
 * 同一目标的两次安装会共享 zip、解压暂存目录与固定运行时目录，并发执行会互相覆盖、
 * 删包、sha256 校验失败。这里给「同一数据根下的同一目标」一个进程内互斥：
 * 后来者立即得到带 code=INSTALL_IN_PROGRESS / status=409 的错误，不进入下载与解压。
 *
 * 仅互斥同一目标；不同目标可并行。锁在 Promise settle 后释放。
 */
const active = new Map()

export const INSTALL_IN_PROGRESS = 'INSTALL_IN_PROGRESS'

export function installInProgressError(label = '该运行时') {
  const e = new Error(`${label} 已有安装/更新正在进行，请等当前任务结束后再试`)
  e.code = INSTALL_IN_PROGRESS
  e.status = 409
  return e
}

export function isInstallInProgress(e) {
  if (!e) return false
  if (e.code === INSTALL_IN_PROGRESS) return true
  if (e.cause && e.cause.code === INSTALL_IN_PROGRESS) return true
  // 有些调用链会把 message 包一层，保留 code 之外再兜底识别原始文本
  return /已有安装\/更新正在进行/.test(String(e.message || ''))
}

const normKey = (key) => {
  const s = String(key || '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export async function withInstallLock(key, fn) {
  const k = normKey(key)
  if (!k) throw new Error('安装锁缺少目标标识')
  if (active.has(k)) throw installInProgressError()
  const token = Symbol(k)
  active.set(k, token)
  try {
    return await fn()
  } finally {
    if (active.get(k) === token) active.delete(k)
  }
}

/** 供测试/诊断：某个目标的安装锁当前是否被持有 */
export function isInstallLocked(key) {
  return active.has(normKey(key))
}
