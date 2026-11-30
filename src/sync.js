// src/sync.js — 记忆跨设备同步（「棱镜」求索骑士团系列）。
//
// 背景（2026-11-11 实测）：陪伴记忆插件与 dsh-sync 之间原本**零连接**——
//   * 插件全仓 grep dshSync/ext./room/peer/sync → 0 命中；
//   * dsh-sync 的 buildSets() 不覆盖 ~/.dsh/companion-memory（现在也不覆盖 DSHQK/LengJing）；
//   * 两端 items.jsonl 各 763 / 446 条、active 72 / 315，从未同步过。
//
// 本模块补上这条通路，但不碰文件级同步：按「id 差集 + updatedAt LWW」做**记录级**合并。
// 为什么：items.jsonl 是 append 日志，但 store.compact() 会整文件重写，前缀性质随时失效，
// 文件级 LWW/追尾都会丢记忆。
//
// 协议（走 dsh-sync 的 broker，配对设备专用，无需新同步集）：
//   ext.memory.info    {}                        → { ok, deviceId, version, items, active, digest, updatedAt }
//   ext.memory.pull    { cursor, limit }         → { ok, items: [...], nextCursor, total, digest }
//   ext.memory.push    { items }                 → { ok, applied, adopted, newer, skipped, conflict, digest }
//
// 设计要点：
//  1. 只传「对端没有或有更新的」记录：先用信息接口换 digest，相同就整轮跳过（零拷贝）。
//  2. 分块：单次 RPC 负载上限 1MB（dsh-sync broker EXT_REQUEST_MAX_BYTES），大库分页拉/推。
//  3. 幂等：同一批重复推送只会命中 LWW 的空操作，不会产生重复条目。
//  4. forget/superseded 也要传（status 跟着 item 走），否则对端会「复活」已删除的记忆。
import { createHash } from 'node:crypto'

export const SYNC_OPS = Object.freeze({
  info: 'ext.memory.info',
  pull: 'ext.memory.pull',
  push: 'ext.memory.push',
})

/**
 * dsh-sync broker 的请求负载上限：broker.js EXT_REQUEST_MAX_BYTES = 1 MiB，
 * 且它量的是整个 {op, payload} 信封，不是单独的 items 数组。
 * 这里留 12% 余量（信封 + 字段名），实测单批最大 972 KB，安全。
 */
export const MAX_PAYLOAD_BYTES = Math.floor(1024 * 1024 * 0.88)

/** 单次同步最多传多少条（分页拉取用）。 */
export const DEFAULT_PAGE = 200

/** 只同步这些字段，不传 embedding（每条约 2KB，会把负载放大 5–10 倍）。 */
const TRANSFER_FIELDS = ['id', 'type', 'content', 'summary', 'entities', 'keywords', 'importance', 'confidence', 'source', 'status', 'createdAt', 'updatedAt', 'meta']

function hashOf(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/**
 * 参与**内容签名**的字段：transferableOf 真正会传出去的可见字段里，与「内容」相关的那批。
 *
 * v3.17 修正（实测踩到）：**createdAt / updatedAt 必须排除**。
 * 原因：两端存的是同一份记忆，但落库时被 normalizeItem 补了不同的默认值 ——
 * 对端发来的轻量视图里没有 source/importance/entities 时，本机 adopt 会填上默认值
 * （source={kind:'user'}, importance=0.5, entities=[]…）。这些补默认值不是「内容差异」，
 * 但旧版签名把它们算进去，于是**同一批数据推第二遍**就被判成「内容冲突」并改写落盘
 * （实测：sync.test 的幂等用例 adopted 从 0 变成 1，contentConflict 从 0 变成 1）。
 * 时间戳本来就是 LWW 的职责，内容签名只该回答「语义是否相同」。
 * 不含 lastAccess / accessCount（本机习惯），也不含 embedding（不传输）。
 */
const SIG_FIELDS = ['type', 'content', 'summary', 'entities', 'keywords', 'importance', 'confidence', 'source', 'status']

/** meta 中不参与内容签名的键（派生/本机态，不是用户内容）。 */
// 修复 10：把「本机遗忘/supersede 的时刻与理由」这类**派生时间戳/本机态**也排除出内容签名。
// 病灶：两台设备各自独立遗忘同一条记录时，tombstone 的 meta.forgottenAt 必然不同，
// 而它此前参与签名 → 两端 contentSignatureOf 不同 → 幂等重推被误判成 destructive →
// 触发 quarantine 把正常删除传播整批拦住，且 digest 永不收敛。
const SIG_EXCLUDED_META = new Set(['embedding', 'contentHmac', 'contentLength', 'scope', 'lastAccess', 'accessCount', 'forgottenAt', 'forgottenReason', 'scrubbedForget', 'validTo', 'supersededBy', 'supersededReason', 'hmacAlgo', 'replacementSummary']);

/**
 * 稳定视图的规范化文本：键序固定 + meta 键排序，保证两端对「同一份内容」得到同一字符串。
 *
 * 为什么不用 JSON.stringify(整个对象)：对象键序依赖构造顺序，两端 normalizeItem 顺序虽一致，
 * 但 meta 是外部写入的（consolidate 的 dueAt/factKey…），键序会随写入历史变化 —— 键序不同的
 * 语义等价内容会算出不同签名，反而把「没变化」判成「有变化」，每轮都全传。
 */
export function stableViewOf(record) {
  const view = transferableOf(record)
  if (!view) return null
  const parts = []
  for (const key of SIG_FIELDS) {
    const value = view[key]
    parts.push(key + '=' + (value === undefined ? '' : JSON.stringify(value)))
  }
  const meta = view.meta && typeof view.meta === 'object' ? view.meta : {}
  // meta 里与「版本/本机习惯」相关的键不进内容签名：
  //   · embedding 不传输（transferableOf 已删，这里再兜一次）；
  //   · 下面几个是 adopt/normalizeItem 在本机补出来的派生字段，两端不一致不代表内容不一致。
  const metaParts = Object.keys(meta)
    .filter((key) => !SIG_EXCLUDED_META.has(key))
    .sort()
    .map((key) => key + '=' + JSON.stringify(meta[key]))
  return parts.join('\u0001') + '\u0002' + metaParts.join('\u0001')
}

/** 单条记录的「内容签名」（16 位 hex）：只由可见字段决定，与 updatedAt 无关地反映内容。 */
export function contentSignatureOf(record) {
  const text = stableViewOf(record)
  return text === null ? '' : hashOf(text).slice(0, 16)
}

/** 同步用的轻量视图：去掉 embedding / 本地访问计数，避免把噪声与体积带过去。 */
export function transferableOf(item) {
  if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) return null
  const out = {}
  for (const key of TRANSFER_FIELDS) {
    if (item[key] !== undefined) out[key] = item[key]
  }
  const meta = item.meta && typeof item.meta === 'object' ? { ...item.meta } : {}
  delete meta.embedding
  // v0.7.4 P1-2：遗忘必须是真遗忘，同步也只传 tombstone（不传正文）。
  // 此前 TRANSFER_FIELDS 含 content，本机遗忘后下一次同步仍会把原文发给对端，
  // 等于「删了又寄了一份」。对端要的是「这条被删了」这个事实，不是它的内容。
  if (out.status === 'forgotten') {
    out.content = '[已遗忘]'
    out.summary = '[已遗忘]'
    out.entities = []
    out.keywords = []
    delete meta.oldValue
    delete meta.replacementSummary
  }
  out.meta = meta
  // lastAccess / accessCount 是「本机使用习惯」，不该跨设备覆盖对端。
  return out
}

/** 新摘要算法标识（随 info 下发；旧版本对端不认识这个字段，会忽略）。 */
export const DIGEST_ALGO = 'v2'

/**
 * v1（历史算法）：只对 id + updatedAt 取摘要。
 *
 * 保留它的唯一用途是**与旧版本对端比对**：旧端 info 里的 `digest` 也是 v1 值，
 * 新端必须能算出一模一样的值，才能在「对方还没升级」时保住「相等就整轮跳过」的快路径。
 * @param {object[]} items
 * @returns {string}
 */
export function digestLegacyOf(items) {
  const lines = []
  for (const item of items || []) {
    if (!item || typeof item.id !== 'string') continue
    lines.push(item.id + ':' + String(Number(item.updatedAt || item.createdAt || 0)))
  }
  lines.sort()
  return hashOf(lines.join('\n')).slice(0, 32)
}

/**
 * 同步摘要（digest，v2）：对**实际传输的可见字段**取摘要，而不是只看 id+updatedAt。
 *
 * 缺陷（本版修复）：v1 只用 id+updatedAt，于是「内容被改、updatedAt 未变」的条目
 * （手工改库、迁移脚本、外部工具直接写 items.jsonl）会被两端判成「无差异」而整轮跳过 ——
 * 内容静默不同步，且不会出现在任何统计里。现在摘要覆盖内容签名，这类改动至少会让
 * 「整轮跳过」失效，进入 LWW/内容签名比对，冲突也会被显式计数（contentConflict）。
 *
 * 为什么用 contentSignatureOf 而不是直接 JSON.stringify 整个 item：
 *   - 键序无关（对象键序取决于写入历史，直接 stringify 会把语义等价内容判成不同）；
 *   - 不含 embedding / lastAccess / accessCount（不传输，也不该影响「两端是否一致」）。
 *
 * 格式仍是 **32 位 hex**（`slice(0, 32)` 保留），与 v1 同格式，info/pull/push 的 schema 不用改。
 * @param {object[]} items
 * @returns {string}
 */
export function digestOf(items) {
  const lines = []
  for (const item of items || []) {
    const record = transferableOf(item)
    if (!record) continue
    lines.push(record.id + '\u0000' + contentSignatureOf(record))
  }
  lines.sort()
  return hashOf(DIGEST_ALGO + '\u0000' + lines.join('\n')).slice(0, 32)
}

/**
 * 计算「本机有但对端没有 / 或本机更新」的记录（要推给对方的那部分）。
 * @param {object[]} mine 本机全部记录（含 forgotten/superseded）
 * @param {object[]} theirs 对端摘要视图 `[{id, updatedAt}]`
 * @returns {{ records: object[], total: number }}
 */
export function diffForPush(mine, theirs) {
  const remote = new Map()
  for (const item of theirs || []) {
    if (!item || typeof item.id !== 'string') continue
    remote.set(item.id, {
      updatedAt: Number(item.updatedAt || item.createdAt || 0),
      // v2 摘要：对端摘要视图可带内容签名。带的时候用「签名不同就推」，不带（旧端）则退回时间戳比较。
      sig: typeof item.sig === 'string' && item.sig ? item.sig : '',
    })
  }
  const records = []
  const ties = []
  for (const item of mine || []) {
    const record = transferableOf(item)
    if (!record) continue
    const peer = remote.get(record.id)
    const localUpdated = Number(record.updatedAt || record.createdAt || 0)
    if (!peer) { records.push(record); continue }
    if (localUpdated > peer.updatedAt) { records.push(record); continue }
    if (localUpdated < peer.updatedAt) continue
    // ---- 时间戳打平（缺陷4 的另一半：推方向）----
    // 旧实现到这里直接 continue，于是「本机内容新、时间戳没变」的记录永远推不出去。
    // 现在：对端摘要带签名就比签名（不同才推）；不带（旧版本对端）只能保守跳过 ——
    // 强行全推会把「几千条打平记录」变成每轮全量重传，直接撞 1MiB 信封上限。
    if (!peer.sig) continue
    const localSig = contentSignatureOf(record)
    if (localSig === peer.sig) continue
    // 推方向也遵守同一条仲裁规则：只在「本机签名更大」时才推，
    // 否则两端会在打平时各推各的，来回覆盖（A 推给 B、B 推给 A），永远收敛不了。
    if (localSig > peer.sig) { records.push(record); continue }
    ties.push({ id: record.id, localSig, remoteSig: peer.sig })
  }
  // ties：本机签名较小（对端胜出），推方向不推 —— 由 pull 方向的 tie-break 把对端版本拉过来。
  return { records, ties, total: (mine || []).length }
}

/**
 * 同步信任默认阈值（KIMI v0.7.5 体检 P1-5 的决策 1 + 2026-11-28 第二轮修复）。
 * @type {{ clockDriftMs: number, forgetDriftMs: number, quarantineCount: number, quarantineRatio: number,
 *          contentTieBreak: boolean, monotonicSlackMs: number, smallLibActive: number,
 *          smallLibChanges: number, smallLibMidChanges: number, newItemFloor: number,
 *          newItemFactor: number, destructiveWindowMs: number, quarantineMemoryTtlMs: number,
 *          destructiveRatePerMin: number, destructiveWindowFloor: number,
 *          releaseRepeatWindowMs: number, releaseOnceMax: number, emptyLibNewItemLimit: number }}
 */
export const TRUST_DEFAULTS = Object.freeze({
  /** 普通写入允许的未来时钟漂移：±5 分钟（Windows/NTP 正常范围）。 */
  clockDriftMs: 5 * 60 * 1000,
  /** forgotten / 删除类变更额外收紧到 +60 秒。 */
  forgetDriftMs: 60 * 1000,
  /** 单次同步中「覆盖/删除」超过该条数 → 进入 quarantine，不自动应用。 */
  quarantineCount: 20,
  /** 或超过本机 active 条数的该比例 → 同样 quarantine。 */
  quarantineRatio: 0.05,
  /**
   * 同 updatedAt、内容不同时的仲裁开关（缺陷4）。
   * true（默认）：用可见内容签名做 tie-break，签名大者胜 —— 两端对称，保证收敛。
   * false：只计数（contentConflict）不改写，用于「先观察、后启用」的灰度期。
   */
  contentTieBreak: true,

  // ================= 2026-11-28：同步信任边界第二轮（实测踩到的 5 个绕过） =================

  /**
   * 修复4：覆盖本机**已有**记录时，允许的时间戳超前量（相对「本机见过的最新时间」）。
   *
   * 为什么不能用 clockDriftMs（5 分钟）：攻击者每轮发 `updatedAt = now + 4min`，
   * 单条与「当下」比较永远合规（4min < 5min），但本机内容会被逐版篡改。
   * 现在要求覆盖类变更的「超前量」不超过本值：3 分钟足以容纳正常的对端时钟差
   * （NTP 误差是秒级，3 分钟是个很宽松的余量），而 4 分钟就被挡。
   * 新增类（本机没有的 id）不走这条：首次同步时对端的新记录本来就可能带稍未来的时间戳。
   */
  monotonicSlackMs: 3 * 60 * 1000,
  /**
   * 修复1：active 少于此值判定为「小库」。
   * 病灶：5% 比例在小库退化成 1 条（active=3 → floor(0.15)=0 → max(1,0)=1），
   * 于是「对端 3 条更新」= 「覆盖 3 条 > 1」→ 整批隔离，而且没有放行接口 →
   * 每次同步都隔离、applied=0、ok=true，数据永久不同步。
   */
  smallLibActive: 20,
  /** 小库（active < 10）允许的**绝对**覆盖条数（不再是 1 条就隔离）。 */
  smallLibChanges: 2,
  /** 中小库（10 ≤ active < smallLibActive）允许的绝对覆盖条数。 */
  smallLibMidChanges: 3,
  /** 修复2：单批「全新 id」的绝对下限（超过即隔离）。 */
  newItemFloor: 200,
  /** 修复2：单批「全新 id」上限 = max(newItemFloor, activeCount × 本系数)。 */
  newItemFactor: 2,
  /**
   * 修复3：逐条推送绕过的滑动窗口时长。
   * 病灶：阈值只在**单次调用**内算，对 40 条记忆逐条发 forgotten（每轮 1 条）→
   * 40 次全部 applied、quarantined=0，整库被删空。现在统计「最近本时间窗内累计的
   * destructive 变更数」，超过窗口阈值就隔离。
   */
  destructiveWindowMs: 10 * 60 * 1000,
  /**
   * 修复1 的放行路径：同一批内容（同指纹）第二次被推送 → 判定对端是稳定的，
   * 自动放行。为什么可信：重复推送相同内容不是攻击特征（攻击者会不断变内容），
   * 而是「正常同步被阈值误伤后重试」的典型形态。记忆时长内有效。
   */
  quarantineMemoryTtlMs: 30 * 60 * 1000,

  // ================= 2026-11-29：同步「安全 vs 可用」的第二轮权衡（R2 / R3） =================
  //
  // 昨天（2026-11-28）那 9 项修复把攻击面堵住了，但代价是**正常用户被误伤**：
  //   R2：删除类滑动窗口 windowLimit = max(3, …) 在 active=40 时只有 4，
  //       用户在设备上正常清理记忆，第 5 条起被永久挡住（窗口内没有放行入口）；
  //   R3：newItemLimit = max(200, active×2) 在空库时固定 200，
  //       而「换机迁移」正是「空库 + 对端整库」的核心场景 —— 250 条就整批隔离，功能不可用。
  // 本轮把「条数」判据换成「条数 + 速率」双判据，并给空库单独开口子。
  // 原则：**防护不能靠「让正常操作也走不通」实现**，否则用户会绕过/关掉同步，
  //       真实安全收益反而下降。所有放宽都限定在「攻击者必须付出时间成本」或
  //       「本机没有可被破坏的数据」这两种情况下。

  /**
   * R2：删除类滑动窗口内允许的**速率**（条/分钟）。
   *
   * 为什么用速率而不是条数：条数判据的死角是「逐条攻击每条都合规」——
   * 单次删 1 条永远 ≤ 任何单批阈值，40 次就是删空整库，而攻击者的成本是 O(1)/条。
   * 速率把**时间**引进代价函数：
   *   · 实测正常形态：10 分钟内删 10 条 → 约 2.2 条/分钟（远低于阈值）；
   *   · 实测攻击形态：40 次逐条 forget 在几十毫秒内打完 → 数千条/分钟（远超阈值）。
   * 两者差两个数量级，阈值取中间偏松的 12 条/分钟，既挡住「脚本级连删」，
   * 又不会误伤「用户手点 10 分钟」。
   *
   * 残余风险（有意接受）：每 40 秒删 1 条、持续 20 分钟以上的「慢速滴水」仍能通过 ——
   * 但它需要攻击者持续人工节奏操作，且窗口累计上限（destructiveWindowFloor 起）仍会兜底；
   * 想同时堵住它，就必须把正常用户也挡掉，权衡后选可用性。
   */
  destructiveRatePerMin: 12,
  /**
   * R2：删除类滑动窗口**累计条数上限的下限**（原实现是 3）。
   * 4 条就永久隔离等于「删除功能坏了」；10 条给「用户 10 分钟内清理 10 条」留出真实空间，
   * 上限仍受 quarantineCount(20) 与库大小约束（逐条删空 40 条的库依然会被累计量挡住）。
   */
  destructiveWindowFloor: 10,
  /**
   * R2 的放行出口（对应 R2 要求 3）：删除类批次被隔离后，
   * **同一批内容在 60 秒内原样重推** → 放行**一次**（正常的重试就是这个形态）。
   * 为什么限制「一次」：攻击者若可以无限重推，就等于用「重复推送」一键删库；
   * 只放行第二次，第三次起重新计数（releasedOnce 标记），把「重试」与「攻击重放」分开。
   */
  releaseRepeatWindowMs: 60 * 1000,
  /**
   * R2：只有**小批**删除才享有「重推放行一次」的出口。
   * 大批删除（> 3 条）本身就是批量脚本/攻击的形态，没有「用户误点重试」这种解释；
   * 它们必须走面板人工确认（quarantine.release.action = 'manual-review'）。
   */
  releaseOnceMax: 3,
  /**
   * R3：本机**空库**（active === 0）时单批新增的 DoS 兜底上限。
   *
   * 为什么空库可以完全放宽（而不是沿用 200）：新增条目在本机没有副本可覆盖、可删除，
   * 最坏结果只是「库里多了一些脏数据」，不构成覆盖/删除；而换机迁移是核心场景，
   * 整库 300～1000 条一次性灌进来是**正常需求**。
   * 保留一个远高于真实迁移规模（10000 条以内）的兜底值，只为防止「无界灌库」
   * 把磁盘/内存打爆 —— 它是对资源耗尽的保护，**不是**信任阈值。
   */
  emptyLibNewItemLimit: 20000,
})

/**
 * 把对端记录合并进本机 store（LWW + 信任边界）。
 * 只允许三类写入：新增、updatedAt 更大的覆盖、forgotten 传播。
 *
 * 信任边界（v0.7.8 起，2026-11-28 第二轮加固；2026-11-29 修正「误伤正常用户」）：
 *   - 时间戳合法性（修复5）：updatedAt/createdAt 必须是正的有限数字，否则 **skipped**
 *     （不再 `Number(...)||0` 归一化，那等于把坏时间戳改写成 now 来压过本机版本）。
 *   - 未来时间戳：单条超过允许漂移 → **拒绝该条并记录**，不参与 LWW
 *     （不是「截断后接受」——截断会让对端能把未来时间无限下移）。
 *   - 单调性（修复4）：**覆盖本机已有记录**时，超前量超过 monotonicSlackMs → 拒绝；
 *     挡住「每轮 now+4min」的渐进篡改。
 *   - 大规模覆盖/删除：条数 / 比例 任一超过阈值 → 整批进 quarantine，不自动应用；
 *     小库改走绝对条数（修复1），避免 3 条库永久不同步。
 *   - 全新 id 灌注（修复2/R3）：非空库单批新增 > max(200, active×2) → 隔离；
 *     **空库（active=0）** 不受此限（只留 2 万条 DoS 兜底）—— 换机迁移是核心场景。
 *   - 逐条推送（修复3/R2）：最近 10 分钟 destructive 变更超窗口累计上限，
 *     或窗口内**速率** > destructiveRatePerMin → 隔离。
 *   - 放行路径（修复1/R2）：同一批内容重推自动放行；删除类只对 ≤3 条的小批
 *     在 60 秒内原样重推放行**一次**；大批删除走面板人工确认（quarantine.release）。
 *   - forgotten 记录（修复6）：落库前强制压成 tombstone，正文/摘要/oldValue 一律清空。
 *   - 保留 receivedAt 与 remoteUpdatedAt 两个时间，排障时能区分「对端时钟错」与「本地处理延迟」。
 *
 * @param {object} store
 * @param {object[]} records
 * @param {{ now?: number, trust?: object }} [options]
 * @returns {{ applied:number, adopted:number, newer:number, skipped:number, conflict:number,
 *            contentConflict:number, contentResolved:number, vecPending:string[],
 *            rejectedFuture:number, rejectedClockForward:number, rejectedTimestamp:number,
 *            autoReleased:boolean, released:object|null, quarantined:number,
 *            releaseHint:string, release:object|null,
 *            quarantine:object|null, reasons:object[] }}
 */
/**
 * 缺陷5 的一半：把「本轮落盘后必然缺向量」的 id 记进 result.vecPending。
 *
 * 为什么在这里记而不是当场补：sync.js 是纯数据层（不 import 嵌入器、不 queueMicrotask），
 * 补向量要么在 index.js 的 backfill 队列里，要么在 sync-service 编排层。
 * 这里只把「谁缺」这件事**带出函数**，让调用方拿到一份精确名单 —— 比再扫一次全库便宜，
 * 也比「扫全库找缺向量的」少一次 O(n)。
 *
 * 判据（缺声音的三种情况都算）：
 *   - 对端根本没给向量（TRANSFER_FIELDS 不含 embedding，这是常态）；
 *   - 给的向量不是数组/空数组；
 *   - 维度与对端当前目标维度不同（切换过嵌入源时会出现，挂上去也用不了）。
 * 只要缺就记，由调用方按自己的维度判断要不要重算 —— 这里不猜维度。
 * @param {object} result applyRemote 的返回对象（就地修改）
 * @param {object} item 对端的原始记录（含 meta.embedding 则视为「可信但可能维度不符」）
 */
function noteVectorPending(result, item) {
  if (!item || typeof item.id !== 'string' || !item.id) return
  if (item.status && item.status !== 'active') return // 遗忘/失效条目不需要向量
  const vector = item?.meta?.embedding
  // 对端带过来的向量一律视为不可信：dim 未知、且可能来自另一套嵌入源。
  // 这里不做「有就用」的乐观判断 —— hybrid.js 对 dim 不符的向量是静默跳过的，
  // 乐观接受只会让这条记忆表面上「有向量」、实际零召回（更难排查）。
  if (Array.isArray(vector) && vector.length > 0) return
  if (!result.vecPending.includes(item.id)) result.vecPending.push(item.id)
}

/** 两条记录（本机 vs 对端）的可见内容是否不同（同一份稳定视图，忽略 updatedAt）。 */
function contentDiffers(local, remote) {
  const left = stableViewOf(local)
  const right = stableViewOf(remote)
  // 任一记录格式损坏（stableViewOf 返回 null）时一律视作「内容不同」：
  // 若判成相同，同步会静默接受坏数据、损坏记录永远得不到重新校验与修复。
  if (left === null || right === null) return true
  // updatedAt 不参与「内容」比较：LWW 已经在用它了，这里关心的是内容层。
  return stripUpdatedAt(left) !== stripUpdatedAt(right)
}

/** 去掉稳定视图里 updatedAt/createdAt 段（它们属于「版本」而非「内容」）。 */
function stripUpdatedAt(text) {
  return String(text).split('\u0002')[0].split('\u0001')
    .filter((part) => !part.startsWith('updatedAt=') && !part.startsWith('createdAt='))
    .join('\u0001')
}

// ==================== 同步信任状态（内存级，进程重启清零） ====================
//
// 为什么是内存级：这些状态只用来「在攻击进行中拦住它」，重启后清零可以接受
// （重启本身不会制造新的攻击面）。持久化反而会让「隔离的记忆」变成攻击者可以长期占用的槽位。
//
// 为什么挂在 store 上（WeakMap）而不是模块级单例：
//   · 同一进程里可能有多个库（多 profile / QQbot 与 DSH 共享索引）；
//   · 测试之间天然隔离，不会因为前一个用例的 25 条删除把后一个用例卡住。

/** @type {WeakMap<object, { destructiveWindow: Array<{at:number, count:number}>, quarantineMemory: Map<string, {at:number, reason:string, changeCount:number, releasedOnce?:boolean, releasedAt?:number}> }>} */
const SYNC_TRUST_STATE = new WeakMap()

/** 滑动窗口最多保留多少个采样点（防止长期运行时被灌爆内存）。 */
const WINDOW_MAX_ENTRIES = 512
/** 「重复推送自动放行」最多记住多少个批次指纹（LRU 式，超了丢最旧）。 */
const QUARANTINE_MEMORY_MAX = 32

/** 取（或初始化）某个 store 的信任状态。 */
function trustStateOf(store) {
  let state = SYNC_TRUST_STATE.get(store)
  if (!state) {
    state = { destructiveWindow: [], quarantineMemory: new Map() }
    SYNC_TRUST_STATE.set(store, state)
  }
  return state
}

/** 按时间窗剪掉过期的窗口采样点（顺便兜底条目数上限）。 */
function pruneDestructiveWindow(state, now, windowMs) {
  const cutoff = now - windowMs
  const window = state.destructiveWindow
  let drop = 0
  while (drop < window.length && window[drop].at < cutoff) drop += 1
  if (drop > 0) window.splice(0, drop)
  if (window.length > WINDOW_MAX_ENTRIES) window.splice(0, window.length - WINDOW_MAX_ENTRIES)
}

/**
 * 把一批 destructive 变更记进滑动窗口（修复3）。
 * 记录的是「尝试过」的条数而不是「应用成功」的条数：被隔离的批次也要留痕，
 * 否则攻击者可以「先撞阈值被隔离、再逐条慢慢推」把累计量洗白。
 */
function recordDestructive(state, now, count) {
  if (!(count > 0)) return
  state.destructiveWindow.push({ at: now, count })
  if (state.destructiveWindow.length > WINDOW_MAX_ENTRIES) {
    state.destructiveWindow.splice(0, state.destructiveWindow.length - WINDOW_MAX_ENTRIES)
  }
}

/** 质量上限：隔离记忆只保留最近 QUARANTINE_MEMORY_MAX 个批次指纹。 */
function trimQuarantineMemory(state) {
  while (state.quarantineMemory.size > QUARANTINE_MEMORY_MAX) {
    let oldestKey = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, value] of state.quarantineMemory) {
      if (value.at < oldestAt) { oldestAt = value.at; oldestKey = key }
    }
    if (!oldestKey) break
    state.quarantineMemory.delete(oldestKey)
  }
}

/**
 * 把一批记录压成「内容指纹」，用于判断「第二次推送的是不是同一批内容」。
 *
 * 必须包含 contentSignatureOf：如果只按 id/条数取指纹，攻击者可以保留 id 换内容，
 * 那样就不是「重复推送」而是一次新的攻击，不能放行。updatedAt 也计入：
 * 「每轮 +4 分钟」的渐进篡改每轮指纹都不同，不会因为「条数一样」被误放行。
 */
function fingerprintAccepted(accepted) {
  const lines = []
  for (const entry of accepted) {
    lines.push(
      entry.item.id + '\u0000' +
      String(entry.item.status || 'active') + '\u0000' +
      contentSignatureOf(entry.item) + '\u0000' +
      String(entry.remoteUpdatedAt),
    )
  }
  lines.sort()
  return hashOf('quarantine\u0000' + lines.join('\n')).slice(0, 32)
}

/**
 * 修复6：对端推来的 forgotten 记录必须当 **tombstone** 处理 —— 正文一律丢弃。
 *
 * 攻击面（实测）：直接构造 `{status:'forgotten', content:'SECRET'}` 推送，
 * 本机 applyRemote 原样 adopt（normalizeItem 不认 status），于是「已遗忘」的正文
 * 通过 store.get() 可读，compact 还会把它写回 items.jsonl —— 等于借同一条通道
 * 往本机灌明文，而条目看起来是「已删除」的。
 *
 * 与 transferableOf 的 tombstone 规则保持一致（本机自己遗忘时正文也是占位的 '[已遗忘]'）。
 * @param {object} item
 * @returns {object}
 */
function sanitizeIncoming(item) {
  if (!item || item.status !== 'forgotten') return item
  const meta = item.meta && typeof item.meta === 'object' ? { ...item.meta } : {}
  delete meta.oldValue
  delete meta.replacementSummary
  delete meta.embedding
  return {
    ...item,
    content: '[已遗忘]',
    summary: '[已遗忘]',
    entities: [],
    keywords: [],
    questions: [],
    indexText: '',
    meta,
  }
}


export function applyRemote(store, records, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const trust = { ...TRUST_DEFAULTS, ...(options.trust || {}) }
  const reasons = []
  const state = trustStateOf(store)
  const result = {
    applied: 0, adopted: 0, newer: 0, skipped: 0, conflict: 0,
    // 缺陷4 的可观测面（v2 摘要）：同 id、同 updatedAt，但可见内容签名不同。
    // 这不是「要覆盖」的场景（LWW 仍然跳过），而是「两端自称一致、内容其实不同」——
    // 此前这种状态完全不可见，是「内容改了却没同步」最直接的证据。
    contentConflict: 0,
    // 其中被「内容签名 tie-break」真正改写落盘的条数（contentConflict - contentResolved = 保留本机）。
    contentResolved: 0,
    // 缺陷5 的可观测面：本轮 adopt/覆盖进来、但**必然缺向量**的 id（active）。
    // 调用方（index.js 的 syncNow）拿它去喂向量回填，见文件末尾的接线说明。
    vecPending: [],
    rejectedFuture: 0,
    // 修复4 的可观测面：被「单调性 / 时钟推进」检查拒绝的条数。
    rejectedClockForward: 0,
    // 修复5 的可观测面：时间戳缺失或非数字（直接 skipped，不归一化成 now）。
    rejectedTimestamp: 0,
    // 修复1 的可观测面：本轮是否因「同一批内容重复推送」而被自动放行。
    autoReleased: false,
    released: null,
    // R2（2026-11-29）的可操作出口：被隔离时**顶层**也给出提示与结构化放行方式，
    // 调用方（index.js / 面板 / 客户端）不必再翻 quarantine 子对象。
    releaseHint: '',
    release: null,
    quarantined: 0, quarantine: null, reasons,
  }

  // ---- 0) 本机快照：一次 list 拿到「本地是否有副本 / 本机见过的最新时间 / active 数」----
  // 为什么不逐条 store.get()：大库时那是 O(n²)，同步本身已经是热点路径。
  const localById = new Map()
  let activeCount = 0
  let localMaxUpdatedAt = 0
  try {
    const all = typeof store.list === 'function' ? store.list({ status: null, limit: 1000000 }) : []
    for (const item of all) {
      if (!item || typeof item.id !== 'string') continue
      localById.set(item.id, item)
      if (item.status === 'active') activeCount += 1
      const time = Number(item.updatedAt || item.createdAt || 0)
      if (Number.isFinite(time) && time > localMaxUpdatedAt) localMaxUpdatedAt = time
    }
  } catch {}
  // 「本机见过的最新时间」= 本机记录的最大时间戳 与 当下 取大者（修复4 的单调性基准）。
  const referenceAt = Math.max(localMaxUpdatedAt, now)

  // ---- 1) 信任过滤：时间戳合法性 → 未来漂移 → 单调性（时钟推进）----
  const accepted = []
  for (const raw of records || []) {
    const item = raw && typeof raw === 'object' ? raw : null
    if (!item || typeof item.id !== 'string' || !item.id) { result.skipped += 1; continue }

    // ---- 修复5：时间戳必须是「正的有限数字」，非数字一律 skipped ----
    // 旧实现 `Number(item.updatedAt || item.createdAt || 0)` 把 "not-a-number" 变成 NaN，
    // 而 `Number.isFinite(NaN)` 为假 → 直接放行；落库时 normalizeItem 又把它归一化成 now，
    // 于是「一个坏时间戳」= 「被改写成本机此刻」= 可以压过任意本地版本。
    // 宁可 skipped 也不归一化：这条记录下一个同步周期会带着合法时间戳再来一次。
    const rawTimestamp = item.updatedAt !== undefined ? item.updatedAt : item.createdAt
    const remoteUpdatedAt = typeof rawTimestamp === 'number' ? rawTimestamp : Number.NaN
    if (!Number.isFinite(remoteUpdatedAt) || remoteUpdatedAt <= 0) {
      result.skipped += 1
      result.rejectedTimestamp += 1
      reasons.push({ id: item.id, reason: 'invalid-timestamp', value: rawTimestamp === undefined ? null : String(rawTimestamp) })
      continue
    }

    const drift = remoteUpdatedAt - now
    const limit = item.status === 'forgotten' ? trust.forgetDriftMs : trust.clockDriftMs
    if (drift > limit) {
      // 拒绝而不是截断：截断会让「对端把时间推到很远」变成永久不可覆盖。
      result.rejectedFuture += 1
      reasons.push({ id: item.id, reason: 'future-timestamp', driftMs: drift, limitMs: limit })
      continue
    }

    // 修复6：forgotten 记录在这一步就被压成 tombstone（正文不再进入后面的 adopt）。
    const clean = sanitizeIncoming(item)

    // ---- 修复4：单调性（时钟推进）检查 ----
    // 病灶：旧实现只把单条时间戳与「当下」比较，于是攻击者每轮发 `now + 4min`
    // （< clockDriftMs 5min）永远合规 —— 6 轮全部 applied，本机内容被逐版篡改。
    // 现在：**覆盖本机已有记录**时，超前量不得超过 monotonicSlackMs（默认 3 分钟）。
    // 「本机见过的最新时间」会随每次落盘推进，攻击者每轮把时间戳再往前推 4 分钟
    // 就会甩开 referenceAt，第一轮就被挡。
    // 为什么只对「覆盖」生效：首次同步时对端的新记录本来就可能带稍未来的时间戳
    // （对端时钟略快），把它们全拒掉会让「换机迁移」永远同步不进来。
    // 例外：本机已有**同一份内容**（签名相同）时不算攻击 —— 那只是高时钟差对端的
    // 幂等重推，交给 LWW 跳过即可，不该每轮刷一条 rejectedClockForward 噪声。
    const local = localById.get(item.id) || null
    // 修复 21：单调性判定用 referenceAt（本机见过的最新时间）做基准，而非 now。
    // 否则本机已 adopt 过「略未来时间戳」的记录后，正常的高时钟差对端（快 3~5 分钟）
    // 的后续覆盖仍会被 clock-forward 误拒。referenceAt = max(localMaxUpdatedAt, now)。
    const clockDrift = remoteUpdatedAt - referenceAt
    if (local && clockDrift > trust.monotonicSlackMs) {
      if (contentSignatureOf(local) !== contentSignatureOf(clean)) {
        result.rejectedClockForward += 1
        reasons.push({
          id: item.id,
          reason: 'clock-forward',
          driftMs: clockDrift,
          slackMs: trust.monotonicSlackMs,
          referenceAt,
          note: '对端时间戳持续推进而本机没动：时钟漂移或攻击',
        })
        continue
      }
    }

    accepted.push({ item: clean, remoteUpdatedAt, receivedAt: now })
  }

  // ---- 2) 分类：本地已有副本的「删除 / 覆盖」与「全新 id」分开计数 ----
  // 旧实现只统计 destructive + overwrite，无本地副本的 id 直接 adopt ——
  // 于是对端一次 push 5000 条从未出现过的 id 就 applied=5000、quarantined=0（实测）。
  const destructive = [] // 本地已有副本、被要求 forgotten：真正的破坏面
  const overwrite = []   // 本地已有副本、内容确有不同、被要求覆盖
  const freshNew = []    // 本地完全没有：adopt（灌库通道）
  // R3（2026-11-29）：**幂等重推**必须与「覆盖」分开。
  // 病灶（实测）：换机迁移的第一轮把 300 条拉进来之后，对端只要又记了 1 条，
  // 第二轮就会推 301 条（内容与本地完全一致）—— 旧实现把这 300 条全算成
  // `overwrite`，changeCount=300 > quarantineCount → 整批隔离、applied=0，
  // 换机迁移第二步（也是真实用户天天发生的「对端又记了一条」）永久失败。
  // 判据：可见内容签名（含 status）完全一致 → 对本地是 no-op（落盘阶段也会直接 skipped），
  // 不构成任何覆盖/删除，因此不参与 changeCount / 滑动窗口 / 速率统计。
  // 安全性：签名不同（哪怕只改一个字符或把 status 从 active 改成 forgotten）就照旧计入，
  // 所以「推 5000 条不同内容覆盖」「批量删除」都不会借这条通道绕过。
  const identical = []   // 本地已有副本、签名完全一致：幂等重推，无变更
  for (const entry of accepted) {
    const local = localById.get(entry.item.id)
    if (!local) { freshNew.push(entry); continue }
    if (contentSignatureOf(local) === contentSignatureOf(entry.item)) { identical.push(entry); continue }
    if (entry.item.status === 'forgotten') destructive.push(entry)
    else overwrite.push(entry)
  }
  const changeCount = destructive.length + overwrite.length
  /** 幂等重推的 id 集合：落盘阶段直接 skipped，不做无意义的时间戳推进。 */
  const identicalIds = new Set(identical.map((entry) => entry.item.id))

  // ---- 3) 阈值：条数 / 比例 / 新增条数 / 滑动窗口，命中任一即隔离 ----
  // v0.7.10（验收报告 P1-4）：两个门槛分别判，不能只取 min（见原注释）。
  //
  // 修复1（小库永久 quarantine）：5% 比例在 active=3 时 floor(0.15)=0 → max(1,0)=1，
  // 于是「对端 3 条更新」= 覆盖 3 条 > 1 → 整批隔离，而 quarantine 原先没有任何放行接口，
  // 每次同步都隔离、applied=0、ok=true —— 数据永不同步，用户只看到「同步成功」。
  // 现在：active < smallLibActive(20) 改走**绝对条数**阈值；
  //       并且新增「同内容重复推送自动放行」路径（见下）。
  const ratioLimit = activeCount > 0
    ? (activeCount >= trust.smallLibActive
        ? Math.max(1, Math.floor(activeCount * trust.quarantineRatio))
        : (activeCount < 10 ? trust.smallLibChanges : trust.smallLibMidChanges))
    : trust.quarantineCount
  const overCount = changeCount > trust.quarantineCount
  const overRatio = activeCount > 0 && changeCount > ratioLimit
  const threshold = Math.min(trust.quarantineCount, ratioLimit)

  // 修复2（R3，2026-11-29）：全新 id 也要有上限，但**空库单独开口子**。
  //
  // 为什么空库可以放宽到底：新增条目在本机没有副本可覆盖、可删除，最坏结果只是
  // 「库里多了一些脏数据」，不构成覆盖/删除；而「换机/新装后首次同步」正是
  // active=0 + 对端整库 300～1000 条的**核心场景**，固定 200 阈值等于把功能判死。
  // 所以：active === 0 → 直接用 DoS 兜底上限（emptyLibNewItemLimit，2 万条，
  // 只为防资源耗尽）；非空库仍走 max(newItemFloor, active×2) —— 实测 active=5 时
  // 推 1000 条新 id 依然被隔离（1000 > 200），攻击面没有放开。
  const isEmptyLib = activeCount === 0
  const newItemLimit = isEmptyLib
    ? trust.emptyLibNewItemLimit
    : Math.max(trust.newItemFloor, activeCount * trust.newItemFactor)
  const overNew = freshNew.length > newItemLimit

  // 修复3（R2，2026-11-29 重做）：滑动窗口——**累计条数 + 速率**双判据。
  // 病灶（实测 2026-11-28）：阈值只在**单次调用**内计算，对 40 条本地记忆逐条发
  // status:'forgotten'（每轮 1 条）→ 40 次全部 applied=1、quarantined=0，整库被删空。
  // 昨天的修法是「窗口累计条数 > windowLimit」，但 windowLimit 只有 4（active=40 时），
  // 于是**正常用户也被永久挡住**：第 5 条起全部隔离，窗口期内没有任何放行入口。
  //
  // 现在的判据（任一超阈值即隔离）：
  //   (a) 窗口累计条数 > windowLimit —— 兜底上限，下限抬到 destructiveWindowFloor(10)；
  //   (b) 窗口内速率 > destructiveRatePerMin(12 条/分钟) —— 把「时间」变成攻击成本。
  // 为什么不再用「单次 ≤3 条就永不累计」：那等于把修复3 拆掉 ——
  // 逐条攻击者每次只发 1 条就永久畅通，攻击成本仍是 O(1)/条。
  // 速率判据下「逐条 40 次在几十毫秒内打完」是数千条/分钟，必被挡；
  // 「用户 10 分钟删 10 条」是 2.2 条/分钟，正常通过。
  pruneDestructiveWindow(state, now, trust.destructiveWindowMs)
  const windowBefore = state.destructiveWindow.reduce((sum, entry) => sum + entry.count, 0)
  // 窗口内最早采样点 → 时间跨度（速率的分母）。窗口为空时跨度为 0 → 速率判据跳过。
  // 注意分母下限取 1ms：同一毫秒内的连续批次（now 恰好等于窗口起点，实测会出现 ——
  // Node 单进程里 40 次 applyRemote 很多都落在同一毫秒）如果按 0 处理，
  // 速率判据就被跳过，脚本可以靠「同一毫秒内连推」把窗口内的 12 条额度全用掉。
  // 取 1ms 等价于「瞬时速率无穷大」→ 判定为可疑，这正是攻击的形态。
  const windowStartedAt = state.destructiveWindow.length > 0 ? state.destructiveWindow[0].at : 0
  const windowSpanMs = windowStartedAt > 0 ? Math.max(1, now - windowStartedAt) : 0
  const windowProjected = windowBefore + destructive.length
  const ratePerMin = windowSpanMs > 0 ? (windowProjected * 60000) / windowSpanMs : 0
  const windowLimit = Math.max(
    trust.destructiveWindowFloor,
    Math.min(trust.quarantineCount, Math.max(ratioLimit * 2, Math.ceil(activeCount * 0.3))),
  )
  const overWindowCount = destructive.length > 0 && windowProjected > windowLimit
  const overRate = destructive.length > 0 && windowSpanMs > 0 && ratePerMin > trust.destructiveRatePerMin
  const overWindow = overWindowCount || overRate

  const triggered = overCount || overRatio || overNew || overWindow
  if (!triggered) {
    // 未被隔离：把本批 destructive 记进滑动窗口（这是修复3 的累计来源）。
    recordDestructive(state, now, destructive.length)
  } else {
    // ---- 放行路径（R2 要求 3）：同一批内容重推 → 自动放行 ----
    // 为什么可信：攻击者会不断变化内容/时间戳（每轮指纹都不同）；而正常同步被阈值
    // 误伤后，下一轮推过来的仍是**完全同一批**内容。重复推送说明对端是稳定的。
    //
    // 删除类**不能无限制放行**：攻击者完全可以把同一批 40 条 tombstone 推两遍 ——
    // 第一轮被隔离、第二轮指纹命中就放行，等于用「重复推送」一键删空整库。
    // 所以删除类只留一个「窄出口」：
    //   · 只放行**小批**（≤ releaseOnceMax=3 条）—— 大批删除没有「用户误点重试」这种解释；
    //   · 只在 **60 秒内**（releaseRepeatWindowMs）原样重推时放行；
    //   · 每次隔离只放行**一次**（releasedOnce），第三次起重新计数。
    // 覆盖/新增批次没这个限制：最坏情况只是覆盖成本机内容，仍在 LWW + 单调性 +
    // 单批阈值的约束下（30 分钟 TTL 内重复推送即放行，保持原行为）。
    const fingerprint = fingerprintAccepted(accepted)
    const remembered = state.quarantineMemory.get(fingerprint)
    const repeatSameContent = Boolean(remembered)
      && destructive.length === 0
      && (now - remembered.at) <= trust.quarantineMemoryTtlMs
    // 删除类的窄出口还必须服从**窗口硬上限**：否则「隔离 → 一分钟内重推 → 放行」
    // 可以无限循环，等于把滑动窗口（累计 + 速率）整条绕过 —— 攻击者每分钟删 3 条、
    // 13 分钟删空 40 条的库，速率看起来「正常」。硬上限取 quarantineCount(20)：
    // 一个 10 分钟窗口内的删除总量不会因为放行出口而超过 20 条。
    const releaseWithinWindowCap = windowProjected <= trust.quarantineCount
    const repeatSmallDestructive = Boolean(remembered)
      && destructive.length > 0
      && destructive.length <= trust.releaseOnceMax
      && !remembered.releasedOnce
      && releaseWithinWindowCap
      && (now - remembered.at) <= Math.min(trust.quarantineMemoryTtlMs, trust.releaseRepeatWindowMs)
    if (repeatSameContent) {
      result.autoReleased = true
      result.released = {
        fingerprint,
        kind: 'same-content-repeat',
        reason: remembered.reason,
        changeCount,
        lastQuarantinedAt: remembered.at,
        note: '同一批内容第二次推送：判定对端稳定，自动放行',
      }
      remembered.at = now // 刷新，避免长会话里第三次又被隔离
      reasons.push({ reason: 'quarantine-auto-release', fingerprint, changeCount, kind: 'same-content-repeat' })
      recordDestructive(state, now, destructive.length)
    } else if (repeatSmallDestructive) {
      result.autoReleased = true
      result.released = {
        fingerprint,
        kind: 'destructive-repeat-once',
        reason: remembered.reason,
        changeCount,
        destructiveCount: destructive.length,
        lastQuarantinedAt: remembered.at,
        note: '小批删除在 ' + Math.round(trust.releaseRepeatWindowMs / 1000) + ' 秒内原样重推：放行一次（第三次起重新计数）',
      }
      remembered.at = now
      remembered.releasedOnce = true
      remembered.releasedAt = now
      reasons.push({ reason: 'quarantine-auto-release', fingerprint, changeCount, kind: 'destructive-repeat-once' })
      recordDestructive(state, now, destructive.length)
    } else {
      // ---- 隔离：整批不应用，返回可观测的摘要（quarantinedItems）----
      const reason = overRate && !overCount && !overRatio && !overNew && !overWindowCount
        ? 'destructive-rate'
        : (overNew && !overCount && !overRatio && !overWindow
          ? 'bulk-new-items'
          : (overWindow && !overCount && !overRatio && !overNew ? 'cumulative-destructive' : 'bulk-change'))
      result.quarantined = accepted.length
      // ---- R2 要求 3：可操作的放行出口 ----
      // 四类可操作提示（面板/客户端按 release.action 分支处理）：
      //   · same-content-repeat：覆盖/新增批次被隔离 → 原样再推一次即自动放行；
      //   · destructive-repeat-once：小批删除被隔离 → 60 秒内原样再推一次，放行一次；
      //   · wait-window：小批删除但本时间窗的删除量已达硬上限 → 等窗口滑过再重试；
      //   · manual-review：大批删除/大批灌注 → 没有自动出口，需人工在面板确认。
      // retryAfterMs / waitWindowMs 直接告诉用户「还要等多久」，而不是只给一个数字。
      const windowExpiresInMs = windowStartedAt > 0
        ? Math.max(0, trust.destructiveWindowMs - (now - windowStartedAt))
        : 0
      const release = destructive.length > 0
        ? (destructive.length <= trust.releaseOnceMax
          ? (releaseWithinWindowCap
            ? {
              action: 'destructive-repeat-once',
              windowMs: trust.releaseRepeatWindowMs,
              maxItems: trust.releaseOnceMax,
              detail: '同一批 ' + destructive.length + ' 条删除在 ' + Math.round(trust.releaseRepeatWindowMs / 1000) + ' 秒内原样重推一次即放行（正常的重试就是这个形态）',
            }
            : {
              action: 'wait-window',
              retryAfterMs: windowExpiresInMs,
              waitWindowMs: trust.destructiveWindowMs,
              windowCount: windowProjected,
              windowCap: trust.quarantineCount,
              detail: '本时间窗（' + Math.round(trust.destructiveWindowMs / 60000) + ' 分钟）内的删除量已达硬上限（' + trust.quarantineCount + ' 条），自动放行出口关闭；等待约 ' + Math.max(1, Math.ceil(windowExpiresInMs / 60000)) + ' 分钟后重试',
            })
          : {
            action: 'manual-review',
            retryAfterMs: windowExpiresInMs,
            waitWindowMs: trust.destructiveWindowMs,
            detail: '批量删除 ' + destructive.length + ' 条超过自动放行上限（' + trust.releaseOnceMax + ' 条），需在面板人工确认'
              + '（也可拆成每次不超过 ' + trust.releaseOnceMax + ' 条的小批重试：小批在 ' + Math.round(trust.releaseRepeatWindowMs / 1000) + ' 秒内原样重推一次即放行）'
              + (windowExpiresInMs > 0
                ? '；或等待约 ' + Math.ceil(windowExpiresInMs / 60000) + ' 分钟（滑动窗口过期）后重试'
                : '；本次是本时间窗内的第一批删除尝试，原样重推同样的批次不会改变结果'),
          })
        : {
          action: 'same-content-repeat',
          windowMs: trust.quarantineMemoryTtlMs,
          detail: '对端原样重推同一批内容（' + Math.round(trust.quarantineMemoryTtlMs / 60000) + ' 分钟内）即自动放行',
        }
      const releaseHint = release.action
      result.releaseHint = releaseHint
      result.release = release
      result.quarantine = {
        reason,
        changeCount,
        destructiveCount: destructive.length,
        overwriteCount: overwrite.length,
        // R3：幂等重推（内容签名一致）的条数 —— 它们不参与任何阈值，只是如实呈现。
        identicalCount: identical.length,
        newItemCount: freshNew.length,
        activeCount,
        threshold,
        limits: { count: trust.quarantineCount, ratio: trust.quarantineRatio, smallLibActive: trust.smallLibActive, newItemLimit, emptyLib: isEmptyLib, ratePerMin: trust.destructiveRatePerMin, windowFloor: trust.destructiveWindowFloor },
        ratioLimit,
        overCount,
        overRatio,
        overNew,
        windowCount: windowProjected,
        windowBefore,
        windowLimit,
        overWindow,
        overWindowCount,
        // R2 的速率可见面：把「为什么被挡」量化出来（条/分钟 + 阈值），
        // 面板可以直接显示「本轮速率 3000 条/分钟 > 阈值 12 条/分钟」。
        ratePerMin: Math.round(ratePerMin * 10) / 10,
        rateLimitPerMin: trust.destructiveRatePerMin,
        overRate,
        windowSpanMs,
        windowExpiresInMs,
        // 修复1：隔离项的**摘要**（面板/人工确认需要能看到「隔离了哪些」，
        // 而不是只有一个数字；旧实现只给 pendingIds 一个全量数组）。
        quarantinedItems: accepted.slice(0, 20).map((entry) => ({
          id: entry.item.id,
          status: entry.item.status || 'active',
          updatedAt: entry.remoteUpdatedAt,
          sig: contentSignatureOf(entry.item),
        })),
        quarantinedItemCount: accepted.length,
        pendingIds: accepted.map((entry) => entry.item.id).slice(0, 64),
        releaseHint,
        release,
        fingerprint,
      }
      reasons.push({ reason, changeCount, destructiveCount: destructive.length, newItemCount: freshNew.length, activeCount, ratePerMin: Math.round(ratePerMin * 10) / 10, overRate })
      // 记住指纹 + 记入窗口：这次尝试虽然没应用，但「攻击已经发生过」这件事要留下。
      // releasedOnce 必须跨 set 保留：否则「放行一次」的约束会在下一次隔离时被重置，
      // 攻击者就能靠无限重推把自己洗白。
      state.quarantineMemory.set(fingerprint, {
        at: now,
        reason,
        changeCount,
        releasedOnce: Boolean(remembered && remembered.releasedOnce),
        releasedAt: remembered && remembered.releasedAt ? remembered.releasedAt : 0,
      })
      trimQuarantineMemory(state)
      recordDestructive(state, now, destructive.length)
      return result
    }
  }

  for (const entry of accepted) {
    const item = entry.item
    const local = store.get(item.id)
    // R3：幂等重推直接跳过（不改写、不推进时间戳）。
    // 为什么不能在落盘阶段「走一遍 adopt」：内容相同但 updatedAt 更大的幂等重推会把本机
    // 记录的 updatedAt 推到对端的时钟上（单调性检查对「内容相同」是放行的），
    // 于是攻击者能用无害的重复推送把本机 referenceAt 逐步推高，反过来卡住正常覆盖。
    // 落盘前再判一次签名（而不是只信分类阶段的快照），避免同批重复 id 改变内容后误跳过。
    if (local && identicalIds.has(item.id) && contentSignatureOf(local) === contentSignatureOf(item)) {
      result.skipped += 1
      continue
    }
    if (!local) {
      try {
        // adopt()：保留对端给的 updatedAt，否则「刚同步来的老条目」在本机变成最新，
        // 下一次同步会反过来推给对端，形成两端互推。
        const adopted = store.adopt(item)
        if (adopted) {
          result.applied += 1; result.adopted += 1
          noteVectorPending(result, item)
        } else result.skipped += 1
      } catch { result.skipped += 1 }
      continue
    }
    const localUpdated = Number(local.updatedAt || local.createdAt || 0)
    const remoteUpdated = Number(item.updatedAt || item.createdAt || 0)
    if (remoteUpdated < localUpdated) { result.skipped += 1; continue }
    if (remoteUpdated === localUpdated) {
      // 缺陷4 的核心：**时间戳相同不代表内容相同**。
      //   - 内容一致 → 真·无差异，跳过（这是绝大多数情况，零成本，因为只有 LWW 相等时才比）。
      //   - 内容不一致 → 需要一个**确定性且对称**的仲裁，否则两端会永久各持一份、互不收敛。
      //     用「可见内容签名」做 tie-break：签名大者胜。它是两端用同一份数据算出来的，
      //     因此 A→B 与 B→A 推出的胜者是同一个，且胜方写入后再比一次仍相同 → 必然收敛。
      //     注意：**不改 updatedAt**（adopt 原样保留），否则胜方会变成「更新时间更新」，
      //     下一轮又反向覆盖，形成两端互推（这正是 adopt() 存在的理由）。
      //   - 关闭 tie-break（trust.contentTieBreak === false）时退化为只计数不写。
      // v3.17：**幂等优先**。同一批数据重复推过来必须是无操作，
      // 所以先用「内容签名（不含时间戳/派生 meta）」判等。
      const localSig = contentSignatureOf(local)
      const remoteSig = contentSignatureOf(item)
      if (localSig === remoteSig) { result.skipped += 1; continue }
      if (!contentDiffers(local, item)) { result.skipped += 1; continue }
      result.contentConflict += 1
      reasons.push({ id: item.id, reason: 'content-conflict', localUpdatedAt: localUpdated, remoteUpdatedAt: remoteUpdated, localSig, remoteSig })
      if (trust.contentTieBreak === false || remoteSig <= localSig) { result.skipped += 1; continue }
      try {
        const adopted = store.adopt({ ...item, id: item.id, createdAt: local.createdAt })
        if (adopted) {
          result.applied += 1; result.newer += 1; result.contentResolved += 1
          noteVectorPending(result, item)
        } else result.skipped += 1
      } catch { result.skipped += 1 }
      continue
    }
    if (local.status === 'forgotten' && item.status !== 'forgotten') {
      // 本机已明确遗忘：对端更晚的普通写入不能复活它（除非对端也更晚地被遗忘过）。
      result.conflict += 1
      result.skipped += 1
      continue
    }
    if (local.status === 'forgotten' && item.status === 'forgotten') {
      // 两边都是 forgotten：语义已收敛，不需要为了 updatedAt 差异反复写盘。
      result.skipped += 1
      continue
    }
    try {
      // 同一条 id 的覆盖也走 adopt()：整条按对端版本落盘，时间戳原样保留。
      const adopted = store.adopt({ ...item, id: item.id, createdAt: local.createdAt })
      if (adopted) {
        result.applied += 1; result.newer += 1
        noteVectorPending(result, item)
      } else result.skipped += 1
    } catch { result.skipped += 1 }
  }
  return result
}

/**
 * 把记录切成不超过 payload 上限的批次（按条目大小装箱，不按条数）。
 *
 * 修复7（c）：旧实现对「单条就超限」的记录直接 `continue` —— **静默丢弃**，
 * 既不返回被丢的 id 也不报错，用户只会看到「同步成功但那条记忆没过去」。
 * 现在保持返回值仍是「批次数组」（既有调用方与测试不变），但：
 *   · 被丢弃的记录挂在 `chunks.skipped`（`[{id, bytes, maxBytes}]`）；
 *   · 调用方可以传 `options.warn(info)`，一丢弃就收到回调，用来记日志/上报。
 * @param {object[]} records
 * @param {number} [maxBytes]
 * @param {{ warn?: (info: { id?: string, bytes: number, maxBytes: number }) => void }} [options]
 * @returns {object[][]} 批次数组；附加属性 `skipped` 见上
 */
export function chunkRecords(records, maxBytes = MAX_PAYLOAD_BYTES, options = {}) {
  const chunks = []
  const skipped = []
  const warn = typeof options?.warn === 'function' ? options.warn : null
  let current = []
  let bytes = 0
  for (const item of records || []) {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1
    if (size > maxBytes) {
      const info = {
        id: item && typeof item === 'object' && typeof item.id === 'string' ? item.id : undefined,
        bytes: size,
        maxBytes,
      }
      skipped.push(info)
      if (warn) {
        try { warn(info) } catch {}
      }
      continue
    }
    if (bytes + size > maxBytes && current.length) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length) chunks.push(current)
  chunks.skipped = skipped
  return chunks
}

/** 本机全部记录（含 forgotten / superseded，保证「删除」也能传播）。 */
export function localRecords(store) {
  try { return store.list({ status: null, limit: 1000000 }) } catch { return [] }
}

/**
 * 对端摘要视图（id + updatedAt + 内容签名）。
 *
 * 体积：一条 `{"id":"…","updatedAt":1.79e12,"sig":"0123456789abcdef"}` 约 80 字节，
 * 1 万条 ≈ 800 KB —— 仍然在 1MiB 信封内，但已经很接近。
 * 所以**签名不是无条件加的**：只对「时间戳打平」的那部分补算（见 summariesOf 的 sigOf 参数），
 * 普通条目保持 v1 形状 {id, updatedAt}。这样旧端读到的仍是它认识的字段，新端也不多付体积。
 * @param {object[]} items
 * @param {{ sigOf?: (item: object) => string, tieIds?: Set<string> }} [options]
 * @returns {Array<{id: string, updatedAt: number, sig?: string}>}
 */
export function summariesOf(items, options = {}) {
  const sigOf = typeof options.sigOf === 'function' ? options.sigOf : null
  const tieIds = options.tieIds instanceof Set ? options.tieIds : null
  const out = []
  for (const item of items || []) {
    if (!item || typeof item.id !== 'string') continue
    const entry = { id: item.id, updatedAt: Number(item.updatedAt || item.createdAt || 0) }
    if (sigOf && (!tieIds || tieIds.has(item.id))) {
      const sig = sigOf(item)
      if (sig) entry.sig = sig
    }
    out.push(entry)
  }
  return out
}