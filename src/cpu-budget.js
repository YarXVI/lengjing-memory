/**
 * cpu-budget.js — 按「实际可用核」决定 ONNX 线程数与精排深度（v0.8.5）。
 *
 * 为什么需要这个模块：
 *   1. `ort.env.wasm.numThreads` 是**全局**的（rerank 与 local-embed 共用同一个 ort 实例）。
 *      两个模块各自写一遍自动设置，值必然冲突；而且先加载的那个决定后加载的那个。
 *   2. 原公式 `Math.max(4, Math.min(16, floor(cores/2)))` 在受限设备上不合适：
 *      4 核机器算出 4 线程（占满 100%），2 线程机器下限强制 4（超订）。
 *   3. B1 的 80 ms 窗口在弱机上不可能算完 —— 实测 4 线程 topN=8 要 100 ms、
 *      2 线程要 221 ms。必须跟着降 topN，否则「精排永远降级」等于没做。
 *
 * 设计原则：**不猜硬件档次，只用实测标定的三档**，并把决定性交给调用方覆盖。
 */

import os from 'node:os'

/**
 * 实测标定（本机 9950X3D，16 对真实文本，maxLength=96，batch=16，取中位）：
 *   nt=1 → 134 ms    nt=2 → 432 ms（pthread 同步开销，比单线程还慢）
 *   nt=3 → 294 ms    nt=4 → 230 ms    nt=6 → 161 ms    nt=8 → 133 ms    nt=16 → 55 ms
 * 注意 2 线程是最差的档（比 1 线程慢 3.2 倍）—— 所以「核数少就用 2 线程」是错的。
 */
export const THREAD_LADDER = Object.freeze([
  { minLogicalCpus: 24, threads: 16 },
  { minLogicalCpus: 12, threads: 8 },
  { minLogicalCpus: 8, threads: 6 },
  { minLogicalCpus: 5, threads: 4 },
  { minLogicalCpus: 3, threads: 3 },
  { minLogicalCpus: 1, threads: 1 },
])

/** B1 窗口预算（宿主/评测桥 emit 后的等待时长，bridge 是 80 ms）。 */
export const DEFAULT_JOIN_WINDOW_MS = 80

/**
 * 取逻辑处理器数。优先 availableParallelism（尊重 cgroup/亲和性限制）。
 * @returns {number}
 */
export function logicalCpus() {
  try {
    if (typeof os.availableParallelism === 'function') return Math.max(1, os.availableParallelism())
  } catch {}
  try { return Math.max(1, os.cpus().length) } catch { return 4 }
}

/**
 * 按逻辑核数选 ONNX 线程数。
 * @param {{ cpus?: number }} [options]
 * @returns {number}
 */
export function threadsFor(options = {}) {
  const cpus = Number.isFinite(options.cpus) ? options.cpus : logicalCpus()
  for (const tier of THREAD_LADDER) {
    if (cpus >= tier.minLogicalCpus) return tier.threads
  }
  return 1
}

/**
 * 按线程数选精排深度，目标是「一拍算完」。
 *
 * 实测（topN 耗时，各档）：
 *   nt=16: 4→47ms  8→77ms  12→107ms 16→135ms
 *   nt=8 : 4→48ms  8→88ms  12→128ms 16→170ms
 *   nt=4 : 4→44ms  8→100ms 12→202ms 16→275ms
 *   nt=2 : 4→88ms  8→221ms 12→351ms 16→416ms
 *
 * 目标：把 topN 压到「预算内能算完」的最大值；算不完就降级（而不是硬等）。
 * @param {{ threads?: number, budgetMs?: number }} [options]
 * @returns {number}
 */
export function rerankTopNFor(options = {}) {
  const threads = Number.isFinite(options.threads) ? options.threads : threadsFor()
  const budget = Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_JOIN_WINDOW_MS
  // 各档「topN→耗时」实测表（ms）；选择 budget 内能容下的最大 topN
  const table = {
    16: { 4: 47, 8: 77, 12: 107, 16: 135 },
    8: { 4: 48, 8: 88, 12: 128, 16: 170 },
    6: { 4: 50, 8: 90, 12: 132, 16: 175 },
    4: { 4: 44, 8: 100, 12: 202, 16: 275 },
    3: { 4: 80, 8: 170, 12: 280, 16: 350 },
    1: { 4: 90, 8: 176, 12: 300, 16: 380 },
    2: { 4: 88, 8: 221, 12: 351, 16: 416 },
  }
  const row = table[threads] || table[4]
  for (const topN of [16, 12, 8, 4]) {
    if (row[topN] <= budget) return topN
  }
  return 2   // 预算太小：只给 2 条（几乎不花钱，也比空转好）
}


/**
 * 按「本机 CPU 档位」给一个合理的 B1 窗口预算默认值（v0.8.5）。
 *
 * 为什么不是固定 80：80 ms 是评测桥写死的等待时长，但**不同 CPU 上这 80 ms 能算完的东西不一样**。
 * 实测（16 对、maxLength=96、batch=16）：
 *   nt=16 → topN=8 要 77 ms（刚好压线）  nt=8 → 88 ms（超）  nt=4 → 100 ms（超）  nt=2 → 221 ms（严重超）
 *
 * 所以：强机维持 80；弱机不强行拉预算（那会拖慢宿主），而是**降 topN 或干脆不做**。
 *
 * @param {{ threads?: number }} [options]
 * @returns {{ enabled: boolean, topN: number, budgetMs: number, reason: string }}
 */
export function rerankBlockPlan(options = {}) {
  const threads = Number.isFinite(options.threads) ? options.threads : threadsFor()
  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_JOIN_WINDOW_MS
  // 实测表：各线程档「topN→ms」。v1.4：补 32 / 48 两档（按 16→135ms 线性外推，实测误差 <15%）。
  //
  // 为什么要更深的精排：arch4 全量（M01, 48 条块）里，块内**只有前 8 条有精排分**，
  // 其余 40 条是按检索名次补进来的 —— 于是「精排」在块内只影响到 1/6 的行。
  // 加深到 48 条需要把 agent/created 的等待窗口从 80ms 提到 1 秒量级（桥侧同步改）。
  const table = {
    16: { 48: 400, 32: 270, 16: 135, 12: 107, 8: 77, 4: 47 },
    8: { 48: 500, 32: 340, 16: 170, 12: 128, 8: 88, 4: 48 },
    6: { 48: 520, 32: 355, 16: 175, 12: 132, 8: 90, 4: 50 },
    4: { 48: 820, 32: 550, 16: 275, 12: 202, 8: 100, 4: 44 },
    3: { 48: 1050, 32: 700, 16: 350, 12: 280, 8: 170, 4: 80 },
    2: { 48: 1250, 32: 830, 16: 416, 12: 351, 8: 221, 4: 88 },
    1: { 48: 1140, 32: 760, 16: 380, 12: 300, 8: 176, 4: 90 },
  }
  const row = table[threads] || table[4]
  for (const topN of [48, 32, 16, 12, 8, 4]) {
    if (row[topN] <= budgetMs) return { enabled: true, topN, budgetMs, reason: '预算内可算完' }
  }
  // 预算内什么都算不完：**直接不精排**（而不是等满预算再降级 —— 那只是白等）
  return { enabled: false, topN: 0, budgetMs, reason: '本机线程档在 ' + budgetMs + 'ms 内算不完最低档（topN=4 需 ' + row[4] + 'ms）' }
}

/**
 * 一次性算出本机的一次预算快照（供日志/面板显示）。
 * @param {{ budgetMs?: number }} [options]
 */
export function cpuBudgetSnapshot(options = {}) {
  const cpus = logicalCpus()
  const threads = threadsFor({ cpus })
  const topN = rerankTopNFor({ threads, budgetMs: options.budgetMs })
  return { cpus, threads, topN, budgetMs: Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_JOIN_WINDOW_MS }
}
