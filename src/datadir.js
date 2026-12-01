// src/datadir.js — 求索骑士团系列插件的默认数据根：<DSH 安装目录同级>/DSHQK
//
// 目标（2026-11-11 需求）：
//   1. 陪伴记忆（显示名「棱镜」）默认数据目录 = DSHQK\LengJing，不再落 ~/.dsh；
//   2. 首次安装（DSHQK 不存在时）自动在 DSH 安装目录同级创建 DSHQK 文件夹；
//   3. 老用户的 ~/.dsh/companion-memory 数据要能平滑迁到新目录（按 id 合并，不丢记忆）。
//
// 为什么探测安装根而不是写死盘符：DSH 是 Electron 安装版，安装目录可以是任意盘/任意层级。
// 依次尝试 process.resourcesPath、process.execPath 的上级、插件自身所在的 profile 树，
// 取第一个「看起来像 DSH 安装目录」的父目录；全失败才回落到 ~/.dsh 旧位置，绝不抛错。
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { copyManifestAssets } from './assets.js'

/** 系列数据根目录名（求索骑士团系列插件的公共约定）。 */
export const SERIES_DIR_NAME = 'DSHQK'
/** 本标准插件的子目录名（显示名为「棱镜」，目录用拼音）。 */
export const PLUGIN_DIR_NAME = 'LengJing'

function isDir(value) {
  try { return Boolean(value) && statSync(value).isDirectory() } catch { return false }
}

function isFile(value) {
  try { return Boolean(value) && statSync(value).isFile() } catch { return false }
}

/** 目录是否看起来像 DSH 安装目录：有 exe + resources 目录，或 resources/app.asar。 */
function looksLikeDshInstall(dir) {
  if (!dir) return false
  const base = resolve(dir)
  if (!isDir(base)) return false
  const resources = join(base, 'resources')
  if (isFile(join(base, 'DeepSeek Harness.exe')) && isDir(resources)) return true
  if (isFile(join(base, 'DshConsole.exe')) && isDir(resources)) return true
  if (isFile(join(resources, 'app.asar'))) return true
  // resources 目录本身也可能被传进来
  if (parse(base).base.toLowerCase() === 'resources' && isFile(join(base, 'app.asar'))) return true
  return false
}

function normalizeInstallCandidate(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const abs = resolve(raw)
  // 传进来的是 resources 目录：安装根是它的父目录
  if (parse(abs).base.toLowerCase() === 'resources') return dirname(abs)
  return abs
}

/**
 * 探测 DSH 安装目录（不是插件目录，也不是 DSH_HOME）。
 * @param {{ resourcesPath?: string, execPath?: string, pluginDir?: string }} [options]
 * @returns {string} 安装目录绝对路径；探测失败返回空串。
 */
export function detectDshInstallDir({ resourcesPath, execPath, pluginDir } = {}) {
  const candidates = []
  const push = (value) => {
    const dir = normalizeInstallCandidate(value)
    if (dir && !candidates.includes(dir)) candidates.push(dir)
  }
  push(resourcesPath)
  if (execPath) {
    const exeDir = dirname(resolve(String(execPath)))
    push(exeDir)
    push(dirname(exeDir))
  }
  // 插件目录形态：<install>/resources/app.asar.unpacked/dsh/node_modules/<插件> 或
  // <DSH_HOME>/profiles/<profile>/plugins/<插件>（后者探不到安装根，交给上面两条）
  if (pluginDir) {
    let cur = resolve(String(pluginDir))
    for (let i = 0; i < 8; i++) {
      const parent = dirname(cur)
      if (!parent || parent === cur) break
      push(parent)
      cur = parent
    }
  }
  for (const dir of candidates) {
    if (looksLikeDshInstall(dir)) return resolve(dir)
  }
  return ''
}

/**
 * 求索骑士团系列数据根。首装（目录不存在）时在安装目录同级创建 DSHQK。
 * @param {{ resourcesPath?: string, execPath?: string, pluginDir?: string, create?: boolean, logger?: object }} [options]
 * @returns {{ root: string, dir: string, installDir: string, existed: boolean, created: boolean }}
 */
export function resolveSeriesDataRoot({ resourcesPath, execPath, pluginDir, create = true, logger = {} } = {}) {
  const installDir = detectDshInstallDir({ resourcesPath, execPath, pluginDir })
  // DSHQK 与 DSH 安装目录**同级**（安装目录是 D:\DeepSeek Harness 时，数据根是 D:\DSHQK）。
  // 探测失败时退回用户主目录旁的 DSHQK（不会把数据塞回 ~/.dsh）。
  const rootBase = installDir
    ? dirname(installDir)
    : resolve(process.env.USERPROFILE || process.env.HOME || dirname(dirname('.')))
  const root = join(rootBase, SERIES_DIR_NAME)
  const dir = join(root, PLUGIN_DIR_NAME)
  // 修复（P2）：existed 必须是「**实际数据目录**存在」，而不是只看外层系列根。
  // 病灶：DSHQK 存在但 LengJing 不存在时，existed=true → created=false 且**不建** dir，
  // 于是面板「已迁入」那一行显示 created=false，与真实状态（目录是本轮新建的）不符。
  const whatityRoot = isDir(root)
  const existed = whatityRoot && isDir(dir)
  let created = false
  if (create && !existed) {
    try { mkdirSync(dir, { recursive: true }); created = true } catch (error) { logger.warn?.('[datadir] 创建数据目录失败:', String(error?.message || error)) }
  }
  return { root, dir, installDir, existed, created, rootExisted: whatityRoot }
}

/** 旧的默认数据目录（v0.6.x 及以前）：~/.dsh/companion-memory。 */
export function legacyDataDir(homeDir) {
  const home = String(homeDir || '').trim()
  return home ? join(home, '.dsh', 'companion-memory') : ''
}

/** 统计目录体积（递归 files only；出错返回 0）。 */
export function dirSize(dir) {
  let total = 0
  const walk = (current) => {
    let entries = []
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const abs = join(current, entry.name)
      if (entry.isDirectory()) { walk(abs); continue }
      try { total += statSync(abs).size } catch {}
    }
  }
  walk(dir)
  return total
}

/** 读 items.jsonl 的每一行（损坏行计数跳过），返回 { lines, records, bad }。 */
export function readStoreLines(file) {
  const result = { lines: 0, records: [], bad: 0 }
  let raw = ''
  try { raw = readFileSync(file, 'utf8') } catch { return result }
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    result.lines += 1
    try { result.records.push(JSON.parse(trimmed)) } catch { result.bad += 1 }
  }
  return result
}

/**
 * 一段日志里的「每个 id 的最终状态」。
 *
 * 修复8：旧实现只认 `op === "upsert"`，把 `{op:"forget", id}` 行整行丢掉 ——
 * 于是「旧库里写过 SECRET，随后被遗忘」的条目在迁移后**变回 active**，
 * get() 能读回原文，新 items.jsonl 里还会出现两处 SECRET。
 * 隐私影响：遗忘是本插件对用户唯一的「真删」承诺，迁移把它悄悄撤销等于诈欺。
 *
 * 这里按 append 日志的**行顺序**折叠（后出现的行覆盖先出现的），forget 也参与折叠：
 *   · upsert  → { kind:'upsert', record }
 *   · forget  → { kind:'forget', id, at }
 * @param {object[]} records
 * @returns {Map<string, {kind: 'upsert', record: object} | {kind: 'forget', id: string, at: number}>}
 */
function finalStatesOf(records) {
  const states = new Map()
  for (const record of records || []) {
    if (!record || typeof record !== 'object') continue
    if (record.op === 'upsert') {
      const item = record.item
      if (!item || typeof item.id !== 'string' || !item.id) continue
      states.set(item.id, { kind: 'upsert', record })
      continue
    }
    if (record.op === 'forget' && typeof record.id === 'string' && record.id) {
      states.set(record.id, {
        kind: 'forget',
        id: record.id,
        // 老版本 forget 行可能没有 at：用 0 表示「时间未知」，
        // 跨文件比较时它不会赢过任何有时间的 upsert —— 但同 id 的 upsert 也
        // 不允许复活它（见 mergeStoreRecords 的「遗忘优先」分支）。
        at: Number.isFinite(record.at) ? record.at : 0,
      })
    }
  }
  return states
}

/**
 * 把一条 legacy 的 `op:"forget"` 状态转成新库能直接 replay 的 **tombstone upsert 行**。
 *
 * 为什么不是原样保留 forget 行：新库的 _replay 其实认识 forget（store.js:513），
 * 但 items.jsonl 的「当前状态」由 upsert 行重建；写回 upsert tombstone 能让
 * 「迁移后新库不含正文」这件事**由记录本身保证**，而不是依赖加载顺序。
 * 正文一律占位 `[已遗忘]`，不携带任何原文片段，也不写可反推的摘要。
 * @param {{ id: string, at: number }} state
 * @returns {{ op: string, item: object }}
 */
function forgetRecordOf(state) {
  const at = Number.isFinite(state.at) && state.at > 0 ? state.at : 0
  return {
    op: 'upsert',
    item: {
      id: state.id,
      type: 'semantic',
      status: 'forgotten',
      content: '[已遗忘]',
      summary: '[已遗忘]',
      entities: [],
      keywords: [],
      createdAt: at,
      updatedAt: at,
      meta: { forgottenReason: 'legacy-forget-record', forgottenAt: at },
    },
  }
}

/** 稳定短哈希（迁移冲突副本的后缀 id 用）。 */
function shortHashOf(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 8)
}

/**
 * 按 id 合并两份 items.jsonl（LWW on updatedAt）。
 * 为什么必须按 id：items.jsonl 是 append 日志且 compact() 会整文件重写，
 * 文件级前缀/追尾在任一端压缩后即失效，只有按 id 合并才不会丢记忆。
 *
 * 2026-11-28 的两处修复：
 *   · 修复8：`op:"forget"` 行不再被丢弃，而是转成「该 id 的最终状态是 forgotten 且清空正文」。
 *   · 修复9：同 id、同 updatedAt 但**内容不同**时不再静默丢旧库版本 ——
 *     旧库版本以确定性后缀 id 保留下来，并把冲突记进 `conflicts`（由 migration.json 落盘）。
 *
 * @returns {{ records: object[], upserts: number, fromLegacy: number, incomingNewer: number,
 *            conflicts: object[], preserved: string[], forgottenFromLegacy: number }}
 */
export function mergeStoreRecords(primary, secondary) {
  const byId = new Map(finalStatesOf(primary))
  const legacyStates = finalStatesOf(secondary)
  const conflicts = []
  const preserved = []
  let fromLegacy = 0
  let incomingNewer = 0
  let forgottenFromLegacy = 0

  const timeOf = (state) => state.kind === 'upsert'
    ? Number(state.record.item.updatedAt || state.record.item.createdAt || 0)
    : state.at
  const textOf = (state) => state.kind === 'upsert'
    ? { content: String(state.record.item.content ?? ''), summary: String(state.record.item.summary ?? '') }
    : { content: '', summary: '' }

  for (const [id, incoming] of legacyStates) {
    const current = byId.get(id)
    if (!current) {
      byId.set(id, incoming)
      fromLegacy += 1
      if (incoming.kind === 'forget') forgottenFromLegacy += 1
      continue
    }
    // 修复8：旧库明确遗忘过 → 合并结果必须是 forgotten。
    // 这是单向的（遗忘不会被旧库的另一行 upsert 撤销），隐私优先：
    // 迁移不能成为「复活已遗忘正文」的通道。
    if (incoming.kind === 'forget') {
      if (current.kind !== 'forget') {
        byId.set(id, incoming)
        fromLegacy += 1
        forgottenFromLegacy += 1
      }
      continue
    }
    // 主库已经是 tombstone：旧库的 upsert 不得复活它。
    if (current.kind === 'forget') continue
    const a = timeOf(current)
    const b = timeOf(incoming)
    if (b > a) {
      byId.set(id, incoming)
      fromLegacy += 1
      incomingNewer += 1
      continue
    }
    if (b < a) continue
    // ---- 修复9：时间戳打平 ----
    // 旧实现只在 b > a 时替换，打平时直接 continue：同 id 同 updatedAt、内容不同时，
    // legacy 版本**静默丢失**且 ok=true、written=false —— 用户永远不知道丢了一条。
    // 现在：内容不同 → 保留两边。旧库版本以 `<id>-<内容哈希8>` 的确定性后缀 id 落地，
    // 并把冲突写进 migration.json 的 conflicts 列表（可见、可回溯、可人工清理）。
    const localText = textOf(current)
    const legacyText = textOf(incoming)
    if (localText.content === legacyText.content && localText.summary === legacyText.summary) continue
    const suffix = '-' + shortHashOf(id + '\u0000' + legacyText.content + '\u0000' + legacyText.summary)
    let newId = id + suffix
    let seq = 1
    while (byId.has(newId)) { newId = id + suffix + '-' + seq; seq += 1 }
    const cloned = {
      kind: 'upsert',
      record: { op: 'upsert', item: { ...incoming.record.item, id: newId } },
    }
    byId.set(newId, cloned)
    preserved.push(newId)
    conflicts.push({
      id,
      updatedAt: a,
      localContentLength: localText.content.length,
      legacyContentLength: legacyText.content.length,
      legacyPreservedAs: newId,
      reason: 'same-updatedAt-different-content',
    })
  }

  const records = []
  for (const state of byId.values()) {
    records.push(state.kind === 'upsert' ? state.record : forgetRecordOf(state))
  }
  return {
    // upserts 的历史语义是「唯一 id 数」（迁移调用方与 migration.json 都依赖它）；
    // 冲突副本是**新增的 id**，所以合并后仍等于 records.length。
    records,
    upserts: records.length,
    fromLegacy,
    incomingNewer,
    conflicts,
    preserved,
    forgottenFromLegacy,
  }
}

/**
 * 把旧库迁到新目录：合并 items.jsonl，复制 debug/models 等附属目录（已存在不覆盖）。
 * 迁移是「复制 + 合并」，不动旧目录（留作回滚），并写一份 migration.json 记录结果。
 * @returns {{ ok: boolean, reason?: string, items?: object, detail?: object }}
 */
export function migrateLegacyStore({ legacyDir, targetDir, logger = {}, now = Date.now, record = true } = {}) {
  if (!legacyDir || !targetDir) return { ok: false, reason: 'missing-path' }
  if (resolve(legacyDir) === resolve(targetDir)) return { ok: false, reason: 'same-dir' }
  if (!isDir(legacyDir)) return { ok: false, reason: 'no-legacy-dir' }
  if (!isDir(targetDir)) {
    try { mkdirSync(targetDir, { recursive: true }) } catch (error) {
      return { ok: false, reason: 'mkdir-failed', detail: { error: String(error?.message || error) } }
    }
  }
  const legacyFile = join(legacyDir, 'items.jsonl')
  const targetFile = join(targetDir, 'items.jsonl')
  const legacy = readStoreLines(legacyFile)
  if (!legacy.records.length) return { ok: false, reason: 'empty-legacy' }
  const target = readStoreLines(targetFile)
  const merged = mergeStoreRecords(target.records, legacy.records)
  let written = false
  // 增量判定：只有当「旧库带来真正的新内容」（**新 id** 或多出更晚的 updatedAt）时才重写整库。
  // 注意不能拿 merged.upserts 和 target.records.length 比：items.jsonl 是 append 日志，
  // 同一个 id 可能有多行（访问计数/补向量），records 行数会大于唯一 id 数，那样比会漏判。
  // 目标库唯一 id 数才是正确基线。这样重复启动不会重写（写放大 = 每次启动几十 MB）。
  const targetIds = new Set()
  for (const record of target.records) {
    if (record && record.op === 'upsert' && record.item && record.item.id) targetIds.add(record.item.id)
  }
  // 修复9：时间戳打平但内容不同时会产生「保留副本」（preserved），这也算真正的增量 ——
  // 旧实现只看 incomingNewer 与新 id 数，冲突副本永远不会落盘。
  // 修复（P0）：**遗忘也必须算增量**。
  // 病灶：目标库已有某 id 的 upsert 正文、旧库对同 id 有 forget 记录时，
  // mergeStoreRecords 只递增 forgottenFromLegacy（不递增 upserts/incomingNewer/conflicts），
  // 于是三个条件全 false → 整块重写被跳过 → 磁盘上旧正文原封不动，get() 仍能读回明文。
  // 这正好推翻了「修复8：迁移不能复活已遗忘正文」的隐私保证。
  const isDelta = merged.upserts > targetIds.size || merged.incomingNewer > 0
    || merged.conflicts.length > 0 || merged.forgottenFromLegacy > 0
  if (isDelta || target.lines === 0) {
    const tmp = targetFile + '.migrate-' + now() + '.tmp'
    try {
      writeFileSync(tmp, merged.records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8')
      renameSync(tmp, targetFile)
      written = true
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch {}
      return { ok: false, reason: 'write-failed', detail: { error: String(error?.message || error) } }
    }
  }
  // 附属目录：debug / assets / 其它用户文件。
  // 目录已存在（预搬运已经建过）时走「逐文件刷新」而不是整目录跳过——否则预搬运之后
  // 旧库又写的日志、又下载的模型永远不会同步过来；文件级取 mtime 较新者，目标更新就不覆盖。
  const copied = []
  const skipped = []
  let entries = []
  try { entries = readdirSync(legacyDir, { withFileTypes: true }) } catch {}
  for (const entry of entries) {
    if (entry.name === 'items.jsonl') continue
    // 修复（P1）：**跳过 assets 目录**，交给 seedAssetsFromLegacy 的 manifest 白名单管。
    //
    // 病灶：这里走 refreshTree（mtime 新者胜），而 seedAssetsFromLegacy 走
    // copyManifestAssets（目标已存在就跳过）—— 两条路径对同一个 assets/models/* 给出
    // **相反的覆盖策略**。只要 legacy 的 mtime 更新，旧模型文件就会覆盖 target 的新模型；
    // 而 ensureAssets 在 index.js 里传的是 verify:false，只比文件大小 →
    // 大小碰巧一样就放行，最后加载出旧的/损坏的 ONNX，静默降级为纯词面检索。
    if (entry.name === 'assets') continue
    const from = join(legacyDir, entry.name)
    const to = join(targetDir, entry.name)
    try {
      if (entry.isDirectory()) {
        const fresh = refreshTree(from, to)
        if (fresh) copied.push(entry.name)
        else skipped.push(entry.name)
      } else {
        if (existsSync(to)) { skipped.push(entry.name); continue }
        writeFileSync(to, readFileSync(from))
        copied.push(entry.name)
      }
    } catch (error) {
      logger.warn?.('[datadir] 迁移附属文件失败:', entry.name, String(error?.message || error))
    }
  }
  const detail = {
    legacyLines: legacy.lines,
    legacyBad: legacy.bad,
    targetLinesBefore: target.lines,
    mergedItems: merged.upserts,
    adoptedFromLegacy: merged.fromLegacy,
    newerFromLegacy: merged.incomingNewer,
    // 修复8：迁移里被「落实为 tombstone」的已遗忘条目数（>0 说明旧库确实有删过的记忆）。
    forgottenFromLegacy: merged.forgottenFromLegacy,
    // 修复9：同 updatedAt、内容不同的冲突列表（每个都保留了一份 legacy 副本，见 legacyPreservedAs）。
    // 有冲突时 ok 仍为 true，但 migration.json 里必须能看见 —— 不能再静默丢弃。
    conflicts: merged.conflicts,
    preservedFromLegacy: merged.preserved,
    written,
    copied,
    skipped,
    at: new Date(now()).toISOString(),
  }
  // record=false 用于「预搬运」：先复制大件与当前日志，但不写 migration.json，
  // 让插件下次启动再做一次权威合并，把停机前最后一小段 append 也追进来。
  if (record) {
    try {
      writeFileSync(join(targetDir, 'migration.json'), JSON.stringify(detail, null, 2) + '\n', 'utf8')
    } catch {}
  }
  return { ok: true, items: detail, detail }
}

/**
 * @deprecated v0.8.2：seedAssetsFromLegacy 已改用 manifest 白名单复制（assets.js 的
 * copyManifestAssets）—— 整树复制会把已弃用的 jina 模型（≈280MB/run）也带上（累计
 * 41.94GB）。此函数暂无调用者，保留仅为回滚参考；确认无需回滚后可删除。
 */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true })
  let entries = []
  try { entries = readdirSync(from, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const src = join(from, entry.name)
    const dest = join(to, entry.name)
    if (entry.isDirectory()) { copyTree(src, dest); continue }
    if (existsSync(dest)) continue
    writeFileSync(dest, readFileSync(src))
  }
}

function mtimeOf(file) {
  try { return statSync(file).mtimeMs } catch { return -1 }
}

/**
 * 逐文件刷新（旧 -> 新）：只在「旧库文件更新」或「新目录没有」时复制。
 * @returns {number} 实际刷新的文件数
 */
function refreshTree(from, to) {
  mkdirSync(to, { recursive: true })
  let entries = []
  try { entries = readdirSync(from, { withFileTypes: true }) } catch { return 0 }
  let changed = 0
  for (const entry of entries) {
    const src = join(from, entry.name)
    const dest = join(to, entry.name)
    if (entry.isDirectory()) { changed += refreshTree(src, dest); continue }
    if (existsSync(dest) && mtimeOf(dest) >= mtimeOf(src)) continue
    try { copyFileSync(src, dest); changed += 1 } catch {}
  }
  return changed
}

/**
 * 只从旧目录复制「重型附属资产」（assets 模型/wasm），跳过日志等可再生成内容。
 * 用途：启动时 target 已存在但 assets 还没搬过来 —— 不复制的话会重新下载 ~40MB。
 *
 * v0.8.2 修复（配额爆炸）：旧实现是 copyTree **整树复制** `legacy/assets`，不看 manifest，
 * 于是把**已弃用的 jina-reranker-v2-base-multilingual（≈280MB/run）** 也复制了过来。
 * 实测 rb_run/data 下 77 个 run 里 76 个各带一份（单 run 565MB），累计 **41.94GB** 无用模型。
 * 现在改为按 manifest 白名单复制（见 assets.js 的 copyManifestAssets）：
 * 只搬 bge-small-zh-v1.5 / bge-reranker-base / onnxruntime wasm 声明中真正需要的文件。
 *
 * @returns {number} 复制的顶层条目数（1 = 搬过东西，0 = 没搬 / 目标已有）
 */
export function seedAssetsFromLegacy({ legacyDir, targetDir, logger = {} } = {}) {
  if (!legacyDir || !targetDir) return 0
  if (resolve(legacyDir) === resolve(targetDir)) return 0
  const from = join(legacyDir, 'assets')
  const to = join(targetDir, 'assets')
  if (!isDir(from) || isDir(to)) return 0
  // v0.9.2（用户级共享缓存）：精排模型 bge-reranker-base 不再进 dataDir。
  //
  // 新方案把精排模型放在**用户级共享缓存** `<legacyDir>/assets/models/<name>`，
  // 所有 run 共用这一份。当 legacyDir 就是默认的 ~/.dsh/companion-memory 时，
  // 源目录 `from` 正是共享缓存本体（sourceAssetsDir === 共享缓存目录），
  // 此时再把 bge-reranker-base 复制到 target 等于**自己复制自己**，而且每个新 run
  // 白搬 282MB —— 实测 rb_run/data 下 95 个 run 各带一份，累计 26.8 GB。
  // 所以这种情形下关掉精排白名单；嵌入模型（bge-small-zh-v1.5）与 wasm 照旧复制
  // （它们本来就不在 legacy 里，白名单会自然跳过，行为不变）。
  const sharedRoot = legacyDataDir(homedir())
  const sourceIsSharedCache = Boolean(sharedRoot) && resolve(from) === resolve(join(sharedRoot, 'assets'))
  try {
    // 返回值保持原语义：只表达「有没有复制过东西」，上层（index.js）仅用它记录 assetsSeeded。
    // 复制 0 个文件（legacy 里只有已弃用模型）时返回 0，让上层知道"等于没种"，后续照常下载。
    return copyManifestAssets({ sourceAssetsDir: from, targetAssetsDir: to, logger, includeRerank: !sourceIsSharedCache }) > 0 ? 1 : 0
  } catch (error) {
    logger.warn?.('[datadir] 复制 assets 失败:', String(error?.message || error))
    return 0
  }
}

/** 是否已迁移过（存在 migration.json）。 */
export function migrationRecord(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'migration.json'), 'utf8')) } catch { return null }
}

/** 路径是否在 DSHQK 根下（供面板/诊断显示）。 */
export function insideSeriesRoot(root, path) {
  const r = resolve(String(root || ''))
  const p = resolve(String(path || ''))
  if (!r || !p) return false
  return p === r || p.startsWith(r.endsWith('\\') ? r : r + (process.platform === 'win32' ? '\\' : '/'))
}