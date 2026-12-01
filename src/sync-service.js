// src/sync-service.js — 把 sync.js 的协议接到 dsh-sync 的 broker 上（服务端 + 客户端）。
//
// 服务端：registerRpc(ext.memory.info / pull / push, { allow: true })，
//   配对设备即可直接调用（无需在 cordis.patch.yml 里手配 extRpcAllow）；
//   broker 的配对校验、1MB 请求上限、extRpcDisableAll 主开关仍然生效。
// 客户端：sync.rpc(peerId, op, payload)，内部做分页与分块。
//
// 传输模型（重要）：pull 是**全量对账**，没有增量参数。详见 pull handler 的注释 ——
// 历史版本客户端发过一个 `since: 0`，服务端从未读取它，已删除（留着是个假参数）。
//
// 没有 dsh-sync（ctx.get('dshSync') 拿不到）时全部方法安全降级，绝不拖垮插件。
import {
  SYNC_OPS,
  MAX_PAYLOAD_BYTES,
  DEFAULT_PAGE,
  DIGEST_ALGO,
  transferableOf,
  digestOf,
  digestLegacyOf,
  contentSignatureOf,
  diffForPush,
  applyRemote,
  chunkRecords,
  localRecords,
  summariesOf,
} from './sync.js'

/**
 * 服务端：一组 ext.memory.* 处理器。
 * @param {{ store: object, deviceId?: string, version?: string, logger?: object }} options
 */
export function createSyncServer({ store, deviceId = '', version = '', logger = {} } = {}) {
  if (!store || typeof store.list !== 'function') throw new Error('createSyncServer: 需要 MemoryStore')
  const records = () => localRecords(store)
  const handlers = {
    // info：不做结果缓存（原有一个 5 秒的 INFO_CACHE_TTL_MS 死常量，已删）。
    // 理由：info 每次同步/探测只调一次，而 digest 必须反映**当前**库状态 ——
    // 缓存只会让「刚写完就同步」拿到过期摘要，误走「无变化」快路径而漏传。
    [SYNC_OPS.info]: async () => {
      const items = records()
      const active = items.filter((item) => item.status === 'active').length
      return {
        ok: true,
        deviceId,
        version,
        items: items.length,
        active,
        // v2：digest 覆盖「实际传输的可见字段」，不再只看 id+updatedAt（缺陷4）。
        digest: digestOf(items),
        // 兼容层：同时下发 v1 摘要。旧版本对端只认 `digest` 且按 v1 算出它，
        // 于是「旧端当 client」时没法用它跟我们的 v2 比；它可以用 legacyDigest 来做
        // 「我这边算出来的 v1」与「对端的 v1」比较，从而保住「相等就整轮跳过」。
        // 反过来「旧端当 server」时它只发 v1 digest，新端用 digestLegacyOf 兜底 —— 见 syncWithPeer。
        digestAlgo: DIGEST_ALGO,
        legacyDigest: digestLegacyOf(items),
        updatedAt: Date.now(),
      }
    },
    // pull：**全量对账**，不是增量拉取。协议里没有 since 参数。
    //
    // 历史版本客户端发过 `{ cursor, limit, since: 0 }`，而服务端只读 limit/cursor ——
    // 那是个只发不收的假参数，已从客户端删除（本修复的第二处）。
    //
    // 为什么不实现「updatedAt > since 的过滤」这种增量（评估过，会破坏一致性）：
    //   1) 客户端把 pull 结果**同时**当作「对端摘要」传给 diffForPush（见 syncWithPeer 第 3 步）。
    //      只回变更时，所有未变更条目在对端摘要里消失 → diff 认为「对端没有」→ 每轮全量推送，
    //      比全量拉取更贵，而且推送侧还受 1MB 分块限制。
    //   2) v2 digest 是**内容签名**摘要（sync.js digestOf），与 updatedAt 无关：
    //      「内容改了、时间戳没变」（手工改库/迁移脚本/外部工具写 items.jsonl）正是缺陷4
    //      要救的场景，而 updatedAt 过滤会把它们挡在增量之外 —— 两端 digest 永远不等、
    //      内容却永远传不过去，收敛保证（签名 tie-break）直接失效。
    //   3) total / digest 的定义会分裂：是「过滤后的总数」还是「全库总数」？
    //      前者改变分页终止语义，后者与 items 长度自相矛盾，两者都会让调用方误判收敛。
    // 真要做增量，需要协议级改动：持久化 watermark（每对端）+ 增量失败时全量回退 +
    // 摘要对账，不是在这里加一个过滤条件。
    [SYNC_OPS.pull]: async (payload = {}) => {
      const all = records()
      const total = all.length

      // ---- 修复7（b）：limit 非法值统一处理，并**显式记录**在返回里 ----
      // 旧实现 `Math.max(1, Math.min(1000, Number(payload.limit) || DEFAULT_PAGE))`：
      //   · limit=0   → Number=0 是 falsy → DEFAULT_PAGE（一次回整库）
      //   · limit=-3  → -3 是 truthy → Math.max(1,-3)=1 → 只回 1 条
      // 两个非法值行为不一致，而且调用方完全看不出「我的 limit 被改写了」。
      // 现在：非数字 / 0 / 负数 → 一律 DEFAULT_PAGE，并用 limitNormalized + requestedLimit 说明。
      const requestedLimit = payload && payload.limit !== undefined ? payload.limit : null
      const rawLimit = Number(requestedLimit)
      const limitInvalid = requestedLimit === null || !Number.isFinite(rawLimit) || rawLimit < 1
      const page = limitInvalid ? DEFAULT_PAGE : Math.max(1, Math.min(1000, Math.floor(rawLimit)))
      const cursorRaw = Number(payload.cursor)
      const offset = Number.isFinite(cursorRaw) && cursorRaw > 0 ? Math.floor(cursorRaw) : 0
      const slice = all.slice(offset, offset + page)

      // 字段裁剪必须和 client 侧的 transferableOf 一致，否则「不传向量/访问计数」就只是口号。
      //
      // 修复（P1）：filter 掉的非法记录必须计入游标消费量。
      // 病灶：transferableOf 对非法记录（缺 id 等）返回 null 被 filter 掉，而 consumed
      // 只统计 view 里的条目 —— 那条坏记录**永远不会被消费**，nextCursor 停在它前面，
      // 客户端每轮重拉同一页直到 200 页 guard 耗尽，且 applyRemote 收到的是截断数据 →
      // push 方向把「没拉到」当成「对端没有」→ 全量重推。
      // 现在：记下被丢弃的条数，结束时补进 consumed。
      const rawSlice = slice
      const view = slice.map((item) => transferableOf(item)).filter(Boolean)
      const droppedInvalid = rawSlice.length - view.length

      // ---- 修复7（c）/ R2-修复3：单条超过 payload 上限时**不能放进正常分页** ----
      // 历史：旧实现先把整页序列化，超限就折半重试；但单条本身超限时折半到只剩它仍超限，
      // 于是这一条连同整页被返回 → 整页超限 → broker 直接拒收 → 这一页**永远拉不下来**。
      // 昨天的修法是「单独成页并标记 oversized」，但那一页本身依然 >1MiB，broker 照样拒收，
      // 客户端只能反复拉同一页（效果上等于一条超限记录卡死整条同步链路）。
      //
      // 现在：超限记录**不进入 items**，而是转到 `oversizedItems`（带 id 与字节数）作为
      // 「明确无法传输」的结果返回；cursor 照常越过它（计入 consumed），
      // 因此后面的记录一定能被拉到，客户端也不会再重复请求同一页。
      // 客户端该做的不是重试，而是提示用户「这条记忆太大，无法同步」（或先精简正文）。
      const recordsOut = []
      const oversizedItems = []
      const oversizedIds = []
      let bytes = 0
      let consumed = 0
      for (const record of view) {
        const size = Buffer.byteLength(JSON.stringify(record)) + 1
        if (size > MAX_PAYLOAD_BYTES) {
          // 单条超限：跳过它但**消费掉游标**，避免「同一页反复拉」。
          oversizedItems.push({
            id: record.id,
            bytes: size,
            maxBytes: MAX_PAYLOAD_BYTES,
            reason: 'single-record-exceeds-payload-limit',
            hint: '该条记录大于 broker 单次请求上限，无法通过同步通道传输；请在源设备精简正文或改走导出/导入',
          })
          oversizedIds.push(record.id)
          consumed += 1
          continue
        }
        if (bytes + size > MAX_PAYLOAD_BYTES && recordsOut.length > 0) break
        recordsOut.push(record)
        bytes += size
        consumed += 1
      }
      // 修复（P1）：把 transferableOf 丢弃的非法记录也计入消费，保证游标**必然前进**。
      // 只在「本页没有因 payload 上限提前 break」时补 —— 若 break 了，剩下的留给下一页。
      if (recordsOut.length + oversizedItems.length === view.length) consumed += droppedInvalid
      return {
        ok: true,
        items: recordsOut,
        // ---- 修复7（a）：nextCursor 必须收敛到 total ----
        // 旧实现 `offset + consumed`：cursor=99、total=5 时返回 nextCursor=99，
        // 客户端 `cursor >= total` 的判断永远不成立，只能靠 200 次 guard 兜底退出。
        // 现在 consumed 含「被跳过的超限条」：它们也算已处理，否则客户端会一直卡在同一页。
        nextCursor: Math.min(offset + consumed, total),
        total,
        digest: digestOf(all),
        // limit 归一化的可见面（修复7b）。
        limit: page,
        requestedLimit,
        limitNormalized: limitInvalid,
        limitNote: limitInvalid
          ? 'limit 非法（非数字/0/负数）→ 使用默认页大小 ' + DEFAULT_PAGE
          : undefined,
        // ---- 超限条目的可见面（修复7c + R2-修复3）----
        // oversizedIds / oversizedCount 是昨天的字段，保留兼容；
        // oversizedItems 是新字段：带 id + bytes + 原因 + 建议，客户端据此跳过而不是重试。
        oversized: oversizedItems.length > 0,
        oversizedIds,
        oversizedCount: oversizedIds.length,
        oversizedItems,
        oversizedSkipped: oversizedItems.length,
      }
    },
    [SYNC_OPS.push]: async (payload = {}) => {
      const incoming = Array.isArray(payload.items) ? payload.items : []
      if (incoming.length === 0) {
        const items = records()
        return { ok: true, applied: 0, adopted: 0, newer: 0, skipped: 0, digest: digestOf(items) }
      }
      // R2 的放行出口就落在这里：applyRemote 的隔离记忆按 **store（WeakMap）** 保存，
      // 同一进程内「同内容批次被隔离 → 60 秒内原样重推」会命中指纹并自动放行一次，
      // 所以 push handler 不需要额外状态；返回值里的 releaseHint / release
      // （见 sync.js 的 four actions）就是要透给对端/面板的可操作提示。
      const outcome = applyRemote(store, incoming)
      const items = records()
      return { ok: true, ...outcome, digest: digestOf(items) }
    },
  }

  return {
    handlers,
    /** 注册到 dshSync 服务；返回 disposer。 */
    register(sync) {
      if (!sync || typeof sync.registerRpc !== 'function') throw new Error('需要 dshSync 服务')
      const disposers = []
      for (const [op, handler] of Object.entries(handlers)) {
        disposers.push(sync.registerRpc(op, async (request) => {
          const payload = request && request.payload && typeof request.payload === 'object' ? request.payload : {}
          try {
            const result = await handler(payload)
            logger.info?.('[mem-sync] ' + op + ' ok (' + (Array.isArray(payload.items) ? payload.items.length : 0) + ' 条)')
            return result
          } catch (error) {
            logger.warn?.('[mem-sync] ' + op + ' failed:', String(error && error.message || error))
            throw Object.assign(new Error(String(error && error.message || error)), { code: 'memory-sync' })
          }
        }, { allow: true }))
      }
      return () => { for (const dispose of disposers.splice(0)) { try { dispose() } catch {} } }
    },
  }
}

/**
 * 客户端：一次完整同步（拉 + 推），返回统计。
 * @param {{ sync: object, store: object, deviceId: string, timeoutMs?: number }} options
 * @returns {Promise<object>}
 */
export async function syncWithPeer({ sync, store, deviceId, page = DEFAULT_PAGE, timeoutMs = 10000, logger = {} } = {}) {
  if (!sync || typeof sync.rpc !== 'function') return { ok: false, reason: 'no-sync-service' }
  if (!store || typeof store.list !== 'function') return { ok: false, reason: 'no-store' }
  const target = String(deviceId || '')
  if (!target) return { ok: false, reason: 'no-peer' }

  const startedAt = Date.now()
  const mine = localRecords(store)
  const myDigest = digestOf(mine)
  // v0.7.8：信任边界的统计也要透出，否则「被拒绝/被隔离」在面板和日志里看不见。
  // contentConflict / contentResolved / vecPending：缺陷4/5 的可见面。
  // 2026-11-28：新增 rejectedClockForward（单调性）、rejectedTimestamp（坏时间戳）、
  //   autoReleased/released（重复推送自动放行）、pulledOversized/pushSkipped（超限单条）。
  // 2026-11-29（R2/R3）：新增 pulledOversizedItems（被跳过的超限单条的 id+字节数）、
  //   releaseHint/release（被隔离时的可操作放行出口，见 applyRemote 的 release 语义）。
  const stats = { ok: true, deviceId: target, myItems: mine.length, myDigest, pulled: 0, pushed: 0, adopted: 0, newer: 0, skipped: 0, conflict: 0, contentConflict: 0, contentResolved: 0, vecPending: 0, rejectedFuture: 0, rejectedClockForward: 0, rejectedTimestamp: 0, autoReleased: false, released: null, pulledOversized: 0, pulledOversizedItems: [], pushSkipped: 0, quarantined: 0, quarantine: null, releaseHint: '', release: null, reasons: [], pages: 0, chunks: 0, pullTruncated: false }

  // ---- 1. info：先换 digest，相同就整轮跳过 ----
  let info = null
  try { info = await sync.rpc(target, SYNC_OPS.info, null, { timeoutMs }) } catch (error) {
    return { ...stats, ok: false, reason: 'peer-unreachable', error: String(error?.message || error) }
  }
  stats.peerItems = Number(info?.items) || 0
  stats.peerActive = Number(info?.active) || 0

  // ---- 1b. 「整轮跳过」的判定必须**按对端自己的能力**选算法（v2 兼容策略的核心）----
  //
  // 三个情况，必须分开处理，否则「不兼容」会静默变成「每轮全量重传」：
  //  a) 对端也升级了（info.digestAlgo === 'v2'）：直接比 v2 digest，快路径照旧。
  //  b) 对端是旧版本（无 digestAlgo，只发 v1 值）：新端用 digestLegacyOf 算一份 v1 再比 ——
  //     相等同样能整轮跳过，而不是「算法不同 → 判为不同 → 立刻拉全库」。
  //  c) 对端连 digest 都没有（异常实现）：不下结论，照常走 pull/push（保守但不致命）。
  //
  // 注意：情况 b 的「相等」只说明**连内容都没有 v1 摘要差异**，它跟 v1 一样看不见
  // 「时间戳没变、内容变了」——这是旧端的固有限制，新端无法单方面弥补；
  // 但只要有一端升级，情况 a 就会生效，缺陷4 的修复随之生效（见测试里的兼容矩阵）。
  const peerAlgo = info && typeof info.digestAlgo === 'string' ? info.digestAlgo : ''
  const peerDigest = info && typeof info.digest === 'string' ? info.digest : ''
  const myLegacyDigest = digestLegacyOf(mine)
  let peerMatches = false
  let digestMode = 'unknown'
  if (peerDigest && peerAlgo === DIGEST_ALGO) {
    digestMode = 'v2'
    peerMatches = peerDigest === myDigest
  } else if (peerDigest && !peerAlgo) {
    digestMode = 'legacy'
    peerMatches = peerDigest === myLegacyDigest
  }
  stats.digestMode = digestMode
  if (peerMatches) {
    return { ...stats, unchanged: true, peerItems: Number(info.items) || 0, elapsedMs: Date.now() - startedAt }
  }

  // ---- 2. 拉：分页取对端全部记录，按 LWW 合并 ----
  // remote 提到外层：第 3 步「推」要用它当对端摘要，避免再发一次全量 pull。
  //
  // 注意：pull 是**全量对账**，payload 只有 { cursor, limit }。旧代码这里发过 `since: 0`，
  // 服务端从未读取 —— 已删除；不要以为这是增量拉取（原因见服务端 pull handler 的注释：
  // 增量会同时破坏「push 需要完整对端摘要」与「v2 内容签名摘要的收敛保证」）。
  const remote = []
  let lastTotal = 0
  try {
    let cursor = 0
    for (let guard = 0; guard < 200; guard += 1) {
      const response = await sync.rpc(target, SYNC_OPS.pull, { cursor, limit: page }, { timeoutMs })
      if (!response || typeof response !== 'object') break
      const respTotal = Number(response.total)
      if (Number.isFinite(respTotal) && respTotal > lastTotal) lastTotal = respTotal
      const pageItems = Array.isArray(response.items) ? response.items : []
      const pageOversized = Array.isArray(response.oversizedItems) ? response.oversizedItems : []
      // R2-修复3：一页可能**只含被跳过的超限条**（items 为空）。这种情况下不能当成
      // 「对端已拉完」——否则超限条后面的记录永远拉不到。终止条件改为「这一页既没有
      // 可传输记录、也没有被跳过的记录」，并且游标必须真正前进（见下面的 next <= cursor）。
      if (pageItems.length === 0 && pageOversized.length === 0) break
      remote.push(...pageItems)
      stats.pages += 1
      // 修复7（c）+ R2-修复3 的客户端可见面：服务端明确告知「这条无法传输」，
      // 客户端据此跳过（不是反复拉同一页），并把 id + 字节数透出给面板/日志。
      if (pageOversized.length > 0) {
        stats.pulledOversized += pageOversized.length
        for (const entry of pageOversized) {
          stats.pulledOversizedItems.push({
            id: entry && entry.id ? String(entry.id) : '',
            bytes: Number(entry && entry.bytes) || 0,
            maxBytes: Number(entry && entry.maxBytes) || MAX_PAYLOAD_BYTES,
            reason: (entry && entry.reason) || 'single-record-exceeds-payload-limit',
          })
        }
        logger.warn?.('[mem-sync] pull 跳过无法传输的超限单条: ' + JSON.stringify(pageOversized.map((entry) => ({ id: entry && entry.id, bytes: entry && entry.bytes }))))
      } else if (response.oversized) {
        // 兼容只下发 oversizedIds 的旧服务端（没有 bytes，只有 id 列表）。
        stats.pulledOversized += Array.isArray(response.oversizedIds) ? response.oversizedIds.length : 1
        logger.warn?.('[mem-sync] pull 返回超限单条（标记 oversized）: ' + JSON.stringify(response.oversizedIds || []))
      }
      const nextCursor = Number(response.nextCursor) || 0
      // 游标不前进 → 立即退出，绝不允许「同一页反复拉」把一次同步拖死。
      if (nextCursor <= cursor) break
      cursor = nextCursor
      if (cursor >= (Number(response.total) || 0)) break
    }
    // 修复 22：guard 上限（200 页）退出后校验「是否真的拉完」。超大库（>200×page）
    // 会被静默漏拉，且 push 侧会把未拉到的 id 误判为「对端没有」而全量重推。
    // 记录服务端声称的 total（每页都带），供下面与已消费游标比对。
    stats.pullTruncated = false
    if (lastTotal > 0 && cursor < lastTotal) {
      stats.pullTruncated = true
      logger.warn?.('[mem-sync] pull 未拉完：已消费 ' + cursor + ' / 服务端 ' + lastTotal + ' 条（分页上限或游标提前终止）')
    }
    stats.pulled = remote.length
    const outcome = applyRemote(store, remote)
    stats.adopted = outcome.adopted
    stats.newer = outcome.newer
    stats.skipped = outcome.skipped
    stats.conflict = outcome.conflict
    stats.applied = outcome.applied
    // 缺陷4/5 的可见面：内容冲突被记录、冲突被仲裁改写、以及「落盘后缺向量」的名单。
    stats.contentConflict = outcome.contentConflict || 0
    stats.contentResolved = outcome.contentResolved || 0
    stats.rejectedFuture = outcome.rejectedFuture || 0
    // 2026-11-28 新增的信任边界可见面。
    stats.rejectedClockForward = outcome.rejectedClockForward || 0
    stats.rejectedTimestamp = outcome.rejectedTimestamp || 0
    stats.quarantined = outcome.quarantined || 0
    stats.quarantine = outcome.quarantine || null
    // 修复1 的放行路径：同一批内容第二次推送 → 自动放行，必须让调用方知道。
    stats.autoReleased = Boolean(outcome.autoReleased)
    stats.released = outcome.released || null
    // R2（2026-11-29）：被隔离时的**可操作出口**要一路透出到 stats，
    // 否则面板/日志只能看到「隔离了 N 条」，用户不知道该等多久、该怎么重试。
    stats.releaseHint = String(outcome.releaseHint || (outcome.quarantine && outcome.quarantine.releaseHint) || '')
    stats.release = outcome.release || (outcome.quarantine && outcome.quarantine.release) || null
    stats.reasons = outcome.reasons || []
    // 缺陷5：把「本轮刚落盘、必然没有向量」的 id 带出去，由调用方喂给回填队列。
    // 只在**真的落盘了**（adopted/newer）时才出现 —— 被 LWW 跳过的条目不重算。
    stats.vecPending = (outcome.vecPending || []).slice()
    stats.vecPendingCount = stats.vecPending.length
  } catch (error) {
    return { ...stats, ok: false, reason: 'pull-failed', error: String(error?.message || error) }
  }

  // ---- 3. 推：只推「对端没有 / 本机更新」的记录，按 payload 上限分块 ----
  try {
    const afterPull = localRecords(store)
    // 对端「时间戳视图」：推方向要判断哪些条目与对端打平，需要 O(1) 查。
    const remoteUpdatedById = new Map()
    for (const item of remote) {
      if (item && typeof item.id === 'string') remoteUpdatedById.set(item.id, Number(item.updatedAt || item.createdAt || 0))
    }
    // 对端摘要用第 2 步拉到的 remote 记录（已经拿到了，不必再发一次 RPC）。
    //
    // 缺陷4 的推方向：只对「时间戳与对端打平」的条目附带内容签名（sig）。
    // 为什么不全带：sig 每条多 16 字节 + 字段名，1 万条会 +约 200 KB，
    // 而 1MiB 是 broker 的**整个信封**上限，pull 响应还要塞 items 正文 —— 全带会挤压正文额度。
    // 打平集合通常极小（只有「内容改过但时间戳没变」的那几条），带 sig 成本可忽略。
    const tieIds = new Set()
    for (const record of afterPull) {
      if (!record || typeof record.id !== 'string') continue
      const peerUpdated = Number(remoteUpdatedById.get(record.id) ?? NaN)
      if (!Number.isFinite(peerUpdated)) continue
      if (Number(record.updatedAt || record.createdAt || 0) === peerUpdated) tieIds.add(record.id)
    }
    const peerSummaries = summariesOf(remote, tieIds.size > 0 ? { sigOf: contentSignatureOf, tieIds } : {})
    const diff = diffForPush(afterPull, peerSummaries)
    stats.pushTies = (diff.ties || []).length
    // 修复7（c）：单条超限不再静默丢弃 —— 回调里记日志，并把条数透出到 stats。
    const chunks = chunkRecords(diff.records, MAX_PAYLOAD_BYTES, {
      warn: (info) => {
        stats.pushSkipped += 1
        logger.warn?.('[mem-sync] push 跳过单条超限记录（不会静默丢弃）: id=' + String(info.id) + ' bytes=' + info.bytes + ' max=' + info.maxBytes)
      },
    })
    for (const chunk of chunks) {
      const response = await sync.rpc(target, SYNC_OPS.push, { items: chunk }, { timeoutMs })
      stats.pushed += Number(response?.applied) || 0
      stats.chunks += 1
    }
  } catch (error) {
    return { ...stats, ok: false, reason: 'push-failed', error: String(error?.message || error) }
  }

  stats.finalDigest = digestOf(localRecords(store))
  stats.elapsedMs = Date.now() - startedAt
  return stats
}

/** 只用 info 探测（不做任何传输），用于面板「对端在线/条数」显示。 */
export async function probePeer({ sync, deviceId, timeoutMs = 6000 } = {}) {
  if (!sync || typeof sync.rpc !== 'function') return { ok: false, reason: 'no-sync-service' }
  const target = String(deviceId || '')
  if (!target) return { ok: false, reason: 'no-peer' }
  try {
    const info = await sync.rpc(target, SYNC_OPS.info, null, { timeoutMs })
    return { ok: true, info }
  } catch (error) {
    return { ok: false, reason: 'peer-unreachable', error: String(error?.message || error) }
  }
}