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

function computeVramBudget({ freeMB, totalMB, ctx, extraMB, marginIncluded }) {
  const baseMargin = marginIncluded ? 0 : Math.max(768, Math.round(totalMB * 0.08))
  const ctxReserve = ctx > 0
    ? (ctx <= 32768
      ? Math.min(1024, Math.max(128, Math.ceil(ctx / 1024) * 64))
      : Math.min(3072, 1024 + Math.ceil((ctx - 32768) / 32768) * 512))
    : 0
  return Math.max(0, freeMB - extraMB - baseMargin - ctxReserve)
}

export function planMoeOffload(input = {}) {
  const modelMB = Number(input.modelMB) || 0
  const blocks = Number(input.blockCount) || 0
  const experts = Number(input.expertCount) || 0
  const freeMB = Number(input.freeMB)
  const totalMB = Number(input.totalMB) || 0
  const ctx = Number(input.contextWindow) || 0
  // 2026-12-23：同目录附带的 mmproj / MTP 也要占显存（此前只按主模型大小算，
  // 自动挂上 MTP 后 chat 在 5 个模型同时预热时 500：预算虚高，n-cpu-moe 少了 3 层）。
  const extraMB = Math.max(0, Number(input.extraMB) || 0)
  // 可选：GGUF 真实张量分布（排除 per_layer_token_embd 等 CPU 常驻表），避免用 0.85 经验值大幅误判。
  const hasRealBreakdown = Number(input.expertMB) > 0
    && input.denseMB != null && input.denseMB !== ''
    && Number.isFinite(Number(input.denseMB)) && Number(input.denseMB) >= 0
  const cpuOnlyMB = hasRealBreakdown ? Math.max(0, Number(input.cpuOnlyMB) || 0) : 0
  const marginIncluded = input.marginIncluded === true

  const none = (reason) => ({ cpuMoe: false, nCpuMoe: 0, fit: null, reason })

  if (!(experts > 1)) return none('不是 MoE 模型（expert_count ≤ 1），保持默认')
  if (!(blocks > 0)) return none('GGUF 元数据缺少 block_count，无法按层分配')
  if (!(modelMB > 0)) return none('拿不到模型文件大小')
  if (!(freeMB > 0)) return none('拿不到 GPU 空闲显存（非 NVIDIA 或无 nvidia-smi），保持用户设置')

  // 预留：固定余量（调用方已扣 reserveMB 时不再重复扣）+ 上下文开销（>32K 长上下文按每 32K 额外预留 512MB）+ 附件
  const budget = computeVramBudget({ freeMB, totalMB, ctx, extraMB, marginIncluded })

  const expertMB = hasRealBreakdown ? Number(input.expertMB) : modelMB * EXPERT_SHARE
  const denseMB = hasRealBreakdown ? Number(input.denseMB) : modelMB - expertMB
  const effectiveModelMB = hasRealBreakdown ? (denseMB + expertMB) : modelMB

  // 显存够（留 5% 浮动）：全部放 GPU
  const targetMB = effectiveModelMB * 1.05
  if (budget >= targetMB) {
    return {
      cpuMoe: false, nCpuMoe: 0, fit: true,
      reason: `显存充足（空闲 ${freeMB}MB / 预算 ${budget}MB ≥ 有效权重 ${Math.round(effectiveModelMB)}MB${cpuOnlyMB > 0 ? `，另 CPU 表 ${cpuOnlyMB}MB` : ''}），全部放 GPU`,
    }
  }

  // 连非专家部分都放不下：全部专家留 CPU（dense 仍按 -ngl 尽力上卡）
  if (budget <= denseMB) {
    return {
      cpuMoe: true, nCpuMoe: 0, fit: false,
      reason: `显存不足（预算 ${budget}MB < 非专家 ${Math.round(denseMB)}MB），全部专家留 CPU（--cpu-moe）`,
    }
  }

  const needMB = effectiveModelMB - budget
  const n = needMB > 0
    ? Math.min(blocks, Math.max(1, Math.ceil(blocks * (needMB / expertMB))))
    : 1
  const savedMB = Math.round(expertMB * (n / blocks))
  const reason = needMB > 0
    ? `显存不足（预算 ${budget}MB < 有效权重 ${Math.round(effectiveModelMB)}MB${cpuOnlyMB > 0 ? `，CPU 表 ${cpuOnlyMB}MB 已排除` : ''}），前 ${n}/${blocks} 层专家留 CPU（约省 ${savedMB}MB）`
    : `显存余量不足（预算 ${budget}MB < 目标余量 ${Math.round(targetMB)}MB，有效权重 ${Math.round(effectiveModelMB)}MB${cpuOnlyMB > 0 ? `，CPU 表 ${cpuOnlyMB}MB 已排除` : ''}），前 ${n}/${blocks} 层专家留 CPU（约省 ${savedMB}MB）`
  return { cpuMoe: false, nCpuMoe: n, fit: false, reason }
}

/**
 * 统一分层运行池 · Dense GGUF 自动 `-ngl` 层数规划。
 *
 * 当稠密模型体积超出热层可用显存时，按层比例把热层放得下的前 N 层留在 GPU，
 * 其余层自动溢出到温层 RAM 池运行，避免 `-ngl 99` 硬塞显存直接 OOM。
 */
export function planDenseOffload(input = {}) {
  const modelMB = Number(input.modelMB) || 0
  const cpuOnlyMB = Math.max(0, Number(input.cpuOnlyMB) || 0)
  const effectiveModelMB = modelMB > 0 ? Math.max(1, modelMB - cpuOnlyMB) : 0
  const blocks = Number(input.blockCount) || 0
  const freeMB = Number(input.freeMB)
  const totalMB = Number(input.totalMB) || 0
  const ctx = Number(input.contextWindow) || 0
  const extraMB = Math.max(0, Number(input.extraMB) || 0)
  const warmBudgetMB = Math.max(0, Number(input.warmBudgetMB) || 0)
  const marginIncluded = input.marginIncluded === true

  const none = (reason) => ({ gpuLayers: null, spillMB: 0, fit: null, fitsPool: true, reason })

  if (!(blocks > 0)) return none('GGUF 元数据缺少 block_count，无法按层分配')
  if (!(effectiveModelMB > 0)) return none('拿不到模型文件大小')
  if (!(freeMB > 0)) return none('拿不到热层可用显存，保持默认 -ngl')

  const budget = computeVramBudget({ freeMB, totalMB, ctx, extraMB, marginIncluded })

  if (budget >= effectiveModelMB * 1.05) {
    return {
      gpuLayers: null,
      spillMB: 0,
      fit: true,
      fitsPool: true,
      reason: `热层显存充足（可用 ${freeMB}MB / 预算 ${budget}MB ≥ 有效权重 ${Math.round(effectiveModelMB)}MB${cpuOnlyMB > 0 ? `，已排除 CPU 常驻表 ${cpuOnlyMB}MB` : ''}），全层驻留 GPU`,
    }
  }

  const headMB = Math.min(Math.round(effectiveModelMB * 0.12), 1024)
  const layersMB = Math.max(1, effectiveModelMB - headMB)
  const perLayerMB = layersMB / blocks
  const availForLayers = Math.max(0, budget - Math.round(headMB * 0.5))
  const gpuLayers = Math.max(0, Math.min(blocks, Math.floor(availForLayers / perLayerMB)))
  const spillMB = Math.max(0, Math.round(effectiveModelMB - gpuLayers * perLayerMB - (gpuLayers > 0 ? headMB * 0.5 : 0)))
  const fitsPool = !(warmBudgetMB > 0 && spillMB > warmBudgetMB)
  const reason = `热层预算 ${budget}MB < 有效权重 ${Math.round(effectiveModelMB)}MB${cpuOnlyMB > 0 ? `（已排除 CPU 表 ${cpuOnlyMB}MB）` : ''}：前 ${gpuLayers}/${blocks} 层驻留热层 GPU，约 ${spillMB}MB 溢出至温层内存池${fitsPool ? '' : `（超出温层预算 ${warmBudgetMB}MB）`}`
  return { gpuLayers, spillMB, fit: false, fitsPool, reason }
}
