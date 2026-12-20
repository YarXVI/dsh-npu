/**
 * 1.9.82：MoE 自动分层（不改 llama.cpp，只用它原生参数）。
 *
 * 目标（用户要求）：显存冗余够就全放显存，不够就分层加载到内存。
 * llama.cpp 原生的两个旋钮：
 *   --cpu-moe       全部专家权重留 CPU
 *   --n-cpu-moe N   前 N 层的专家权重留 CPU
 * 层内专家大小近似均匀，所以「要挪出多少 MB」可以按层比例换算成 N。
 *
 * 估算口径（保守，宁可变慢也别 OOM）：
 *   - 专家权重占模型文件的比例 EXPERT_SHARE（MoE 通常 80~90%，取 0.85）；
 *   - 预留 = max(768MB, 总显存 8%) + 上下文预留（每 1K ctx 64MB，封顶 1024MB）。
 * 拿不到显存/不是 MoE/元数据不足时一律返回 nCpuMoe=0，交给用户原设置。
 */

/** MoE 专家权重占模型文件大小的经验比例（保守取高值） */
export const EXPERT_SHARE = 0.85

export function planMoeOffload(input = {}) {
  const modelMB = Number(input.modelMB) || 0
  const blocks = Number(input.blockCount) || 0
  const experts = Number(input.expertCount) || 0
  const freeMB = Number(input.freeMB)
  const totalMB = Number(input.totalMB) || 0
  const ctx = Number(input.contextWindow) || 0

  const none = (reason) => ({ cpuMoe: false, nCpuMoe: 0, fit: null, reason })

  if (!(experts > 1)) return none('不是 MoE 模型（expert_count ≤ 1），保持默认')
  if (!(blocks > 0)) return none('GGUF 元数据缺少 block_count，无法按层分配')
  if (!(modelMB > 0)) return none('拿不到模型文件大小')
  if (!(freeMB > 0)) return none('拿不到 GPU 空闲显存（非 NVIDIA 或无 nvidia-smi），保持用户设置')

  // 预留：固定余量 + 上下文开销（KV/计算缓冲）
  const baseMargin = Math.max(768, Math.round(totalMB * 0.08))
  const ctxReserve = ctx > 0 ? Math.min(1024, Math.max(128, Math.ceil(ctx / 1024) * 64)) : 0
  const budget = Math.max(0, freeMB - baseMargin - ctxReserve)

  // 显存够（留 5% 浮动）：全部放 GPU
  if (budget >= modelMB * 1.05) {
    return {
      cpuMoe: false, nCpuMoe: 0, fit: true,
      reason: `显存充足（空闲 ${freeMB}MB / 预算 ${budget}MB ≥ 模型 ${modelMB}MB），全部放 GPU`,
    }
  }

  const expertMB = modelMB * EXPERT_SHARE
  const denseMB = modelMB - expertMB
  // 连非专家部分都放不下：全部专家留 CPU（dense 仍按 -ngl 尽力上卡）
  if (budget <= denseMB) {
    return {
      cpuMoe: true, nCpuMoe: 0, fit: false,
      reason: `显存不足（预算 ${budget}MB < 非专家 ${Math.round(denseMB)}MB），全部专家留 CPU（--cpu-moe）`,
    }
  }

  const needMB = modelMB - budget
  const n = Math.min(blocks, Math.max(1, Math.ceil(blocks * (needMB / expertMB))))
  const savedMB = Math.round(expertMB * (n / blocks))
  return {
    cpuMoe: false, nCpuMoe: n, fit: false,
    reason: `显存不足（预算 ${budget}MB < 模型 ${modelMB}MB），前 ${n}/${blocks} 层专家留 CPU（约省 ${savedMB}MB）`,
  }
}
