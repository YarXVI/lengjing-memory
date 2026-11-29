// 2026-11-28：同步信任边界第二轮修复的回归测试。
//
// 每一项都对应一个**实测可复现**的绕过/缺陷（括号里是修复所在文件）：
//   1) 小库 3 条更新永久 quarantine（sync.js 修复1）
//   2) 5000 条全新 id 直接灌库（sync.js 修复2）
//   3) 40 条逐条 forgotten 把整库删空（sync.js 修复3）
//   4) updatedAt 每轮 now+4min 逐版篡改（sync.js 修复4）
//   5) updatedAt 非数字被归一化成 now 后压过本机（sync.js 修复5）
//   6) forgotten 记录携带明文仍可被 get() 读回（sync.js 修复6）
//   7) pull 游标不收敛 / 非法 limit 不一致 / 超限单条静默丢（sync-service.js 修复7）
//   8) 迁移丢弃 op:"forget" 让已遗忘条目复活（datadir.js 修复8）
//   9) 同 updatedAt 内容不同时静默丢旧库版本（datadir.js 修复9）
//
// 另加一条安全边界：删除类批次**不能**靠「重复推送」自动放行（否则修复3 可被绕过）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'
import { applyRemote, chunkRecords, SYNC_OPS } from '../src/sync.js'
import { createSyncServer } from '../src/sync-service.js'
import { migrateLegacyStore, readStoreLines, migrationRecord } from '../src/datadir.js'

const DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-v1128-' + tag + '-'))
  DIRS.push(dir)
  return dir
}
async function newStore(tag, count = 0) {
  const dir = tmpDir(tag)
  const store = new MemoryStore({ dir })
  await store.init()
  const ids = []
  for (let i = 0; i < count; i += 1) ids.push(store.add({ type: 'semantic', content: '本机记录 ' + i }).id)
  return { dir, store, ids }
}
process.on('exit', () => {
  for (const dir of DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
})

test('v1128 修复1: 小库 3 条覆盖第一次隔离、第二次同内容自动放行（不能永久 quarantine）', async () => {
  const { store, ids } = await newStore('small', 3)
  try {
    const base = ids.map((id) => store.get(id))
    const incoming = base.map((item, i) => ({ ...item, content: '对端更新版 ' + i, updatedAt: Number(item.updatedAt) + 1000 }))
    const first = applyRemote(store, incoming, { now: Date.now() })
    assert.equal(first.applied, 0)
    assert.equal(first.quarantined, 3)
    assert.ok(Array.isArray(first.quarantine.quarantinedItems) && first.quarantine.quarantinedItems.length === 3, '必须给出隔离项摘要')
    assert.ok(first.quarantine.ratioLimit >= 2, '小库的绝对下限：不能 1 条就隔离')
    const second = applyRemote(store, incoming.map((item) => ({ ...item })), { now: Date.now() + 50 })
    assert.equal(second.autoReleased, true, '同一批内容第二次推送必须自动放行')
    assert.equal(second.applied, 3)
    for (const id of ids) assert.ok(String(store.get(id).content).startsWith('对端更新版'))
  } finally { store.close() }
})

test('v1128 修复2: 5000 条全新 id 必须被隔离（不能无限灌库）', async () => {
  const { store } = await newStore('flood', 3)
  try {
    const now = Date.now()
    const items = Array.from({ length: 5000 }, (_, i) => ({ id: 'evil-' + i, type: 'semantic', content: '灌注 ' + i, updatedAt: now - 5000, createdAt: now - 5000 }))
    const out = applyRemote(store, items, { now })
    assert.equal(out.applied, 0)
    assert.equal(out.quarantined, 5000)
    assert.equal(out.quarantine.reason, 'bulk-new-items')
    assert.equal(store.stats().total, 3)
  } finally { store.close() }
})

test('v1128 修复3: 40 条逐条 forgotten 必须被滑动窗口累计挡住（不能删空整库）', async () => {
  const { store, ids } = await newStore('drip', 40)
  try {
    let applied = 0
    for (let i = 0; i < 40; i += 1) {
      const now = Date.now()
      const out = applyRemote(store, [{ id: ids[i], type: 'semantic', content: '[已遗忘]', summary: '[已遗忘]', status: 'forgotten', updatedAt: now, createdAt: now }], { now })
      applied += out.applied
    }
    assert.ok(applied < 40, '逐条推送不能全部生效（窗口未起作用）')
    assert.ok(store.list({ status: 'active', limit: 100 }).length > 0, '整库被逐条删空了')
  } finally { store.close() }
})

test('v1128 修复3 边界: 删除类批次不能靠「重复推送同一批」自动放行', async () => {
  const { store, ids } = await newStore('drip2', 40)
  try {
    const now = Date.now()
    const batch = ids.map((id) => ({ id, type: 'semantic', content: '[已遗忘]', summary: '[已遗忘]', status: 'forgotten', updatedAt: now, createdAt: now }))
    const first = applyRemote(store, batch, { now })
    const second = applyRemote(store, batch.map((item) => ({ ...item })), { now: now + 1000 })
    assert.equal(first.quarantined, 40)
    assert.equal(second.quarantined, 40, '删除类批次不该被自动放行（否则两轮删库）')
    assert.equal(store.list({ status: 'active', limit: 100 }).length, 40)
  } finally { store.close() }
})

test('v1128 修复4: updatedAt 每轮 now+4min 必须被单调性检查挡住', async () => {
  const { store, ids } = await newStore('mono', 3)
  try {
    const id = ids[0]
    for (let n = 1; n <= 6; n += 1) {
      const now = Date.now()
      const out = applyRemote(store, [{ id, type: 'semantic', content: '篡改版 ' + n, updatedAt: now + 4 * 60 * 1000, createdAt: Number(store.get(id).createdAt) }], { now })
      assert.equal(out.applied, 0, '第 ' + n + ' 轮被篡改')
      assert.equal(out.rejectedClockForward, 1)
    }
    assert.ok(!String(store.get(id).content).includes('篡改版'), '本机内容被逐版篡改')
  } finally { store.close() }
})

test('v1128 修复5: updatedAt 非数字必须 skipped（不能归一化成 now 后覆盖本机）', async () => {
  const { store, ids } = await newStore('nan', 1)
  try {
    const id = ids[0]
    const out = applyRemote(store, [{ id, type: 'semantic', content: '恶意覆盖', updatedAt: 'not-a-number', createdAt: 1 }], { now: Date.now() })
    assert.equal(out.applied, 0)
    assert.equal(out.rejectedTimestamp, 1)
    assert.equal(store.get(id).content, '本机记录 0')
  } finally { store.close() }
})

test('v1128 修复6: 推 {status:"forgotten", content:明文} 后本机不得残留明文', async () => {
  const { dir, store, ids } = await newStore('tomb', 1)
  try {
    const SECRET = '我的银行卡密码是 SECRET-QP4'
    const now = Date.now()
    applyRemote(store, [{ id: ids[0], type: 'semantic', status: 'forgotten', content: SECRET, summary: SECRET, updatedAt: now + 1000, createdAt: now + 1000 }], { now })
    const got = store.get(ids[0])
    assert.equal(got.status, 'forgotten')
    assert.equal(got.content, '[已遗忘]')
    assert.ok(!JSON.stringify(got).includes('SECRET-QP4'), 'get() 仍能读到被遗忘的明文')
    const disk = fs.readFileSync(path.join(dir, 'items.jsonl'), 'utf8')
    assert.ok(!disk.includes('SECRET-QP4'), 'items.jsonl 里仍有明文')
  } finally { store.close() }
})

test('v1128 修复7: pull 游标收敛、非法 limit 统一、超限单条标记 oversized', async () => {
  const { store } = await newStore('pull', 5)
  try {
    const server = createSyncServer({ store, deviceId: 'probe' })
    const pull = (payload) => server.handlers[SYNC_OPS.pull](payload)
    const cursor99 = await pull({ cursor: 99, limit: 10 })
    assert.equal(cursor99.nextCursor, 5, 'cursor 必须收敛到 total')
    const zero = await pull({ cursor: 0, limit: 0 })
    const negative = await pull({ cursor: 0, limit: -3 })
    assert.equal(zero.limitNormalized, true)
    assert.equal(negative.limitNormalized, true)
    assert.equal(zero.items.length, negative.items.length, '非法 limit 的行为必须一致')
    // 2MB 单条：必须被单独返回并标记 oversized（不是静默缺失/整页拒收）
    const big = store.add({ type: 'semantic', content: 'x'.repeat(2 * 1024 * 1024) })
    const bigPull = await pull({ cursor: 5, limit: 10 })
    assert.equal(bigPull.oversized, true)
    assert.deepEqual(bigPull.oversizedIds, [big.id])
    // chunkRecords 侧：超限记录不能静默丢弃
    const chunks = chunkRecords([{ id: big.id, content: 'x'.repeat(2 * 1024 * 1024) }, { id: 'small', content: 'ok' }], 100 * 1024)
    assert.equal(chunks.length, 1)
    assert.equal(chunks.skipped.length, 1)
    assert.equal(chunks.skipped[0].id, big.id)
  } finally { store.close() }
})

test('v1128 修复8: 迁移必须把 op:"forget" 落实成 tombstone（新库不得含被遗忘明文）', async () => {
  const SECRET = '遗留密码是 LEGACY-7K2'
  const legacy = tmpDir('mig-legacy')
  const target = tmpDir('mig-target')
  fs.writeFileSync(path.join(legacy, 'items.jsonl'), [
    JSON.stringify({ op: 'upsert', item: { id: 'sec-1', type: 'semantic', status: 'active', content: SECRET, summary: SECRET, updatedAt: 111, createdAt: 111 } }),
    JSON.stringify({ op: 'forget', id: 'sec-1', at: 222 }),
  ].join('\n') + '\n', 'utf8')
  const result = migrateLegacyStore({ legacyDir: legacy, targetDir: target })
  assert.equal(result.ok, true)
  const store = new MemoryStore({ dir: target })
  await store.init()
  try {
    const got = store.get('sec-1')
    assert.ok(got, 'tombstone 应当保留（可追溯）')
    assert.equal(got.status, 'forgotten')
    assert.ok(!JSON.stringify(got).includes('LEGACY-7K2'), '已遗忘条目复活了')
    const disk = fs.readFileSync(path.join(target, 'items.jsonl'), 'utf8')
    assert.equal((disk.match(/LEGACY-7K2/g) || []).length, 0, '新库磁盘里仍有被遗忘的明文')
    assert.equal(migrationRecord(target).forgottenFromLegacy, 1)
  } finally { store.close() }
})

test('v1128 修复9: 同 updatedAt 但内容不同 → 保留两边并记录冲突（不能静默丢）', async () => {
  const legacy = tmpDir('conf-legacy')
  const target = tmpDir('conf-target')
  fs.writeFileSync(path.join(legacy, 'items.jsonl'), JSON.stringify({ op: 'upsert', item: { id: 'same-id', type: 'semantic', status: 'active', content: 'legacy 版本内容', updatedAt: 500, createdAt: 500 } }) + '\n', 'utf8')
  fs.writeFileSync(path.join(target, 'items.jsonl'), JSON.stringify({ op: 'upsert', item: { id: 'same-id', type: 'semantic', status: 'active', content: 'target 版本内容', updatedAt: 500, createdAt: 500 } }) + '\n', 'utf8')
  const result = migrateLegacyStore({ legacyDir: legacy, targetDir: target })
  assert.equal(result.items.written, true, '有冲突时必须落盘（旧实现 written=false）')
  const parsed = readStoreLines(path.join(target, 'items.jsonl'))
  assert.equal(parsed.records.length, 2, '两个版本都必须保留')
  const record = migrationRecord(target)
  assert.equal(record.conflicts.length, 1)
  assert.equal(record.conflicts[0].id, 'same-id')
  assert.ok(record.conflicts[0].legacyPreservedAs, '冲突副本必须留下可追溯的 id')
})
