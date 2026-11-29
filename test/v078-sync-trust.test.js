// v0.7.8: 同步信任边界（KIMI v0.7.5 体检 P1-5 的决策 1）
//
// 三条规则，全部可复现、不依赖网络：
//   1) 未来时间戳：超过允许漂移 → 拒绝该条（不是截断后接受）
//   2) forgotten 类变更额外收紧到 +60s
//   3) 大规模覆盖/删除 → 整批 quarantine，不自动应用

import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../src/store.js'
import { applyRemote, TRUST_DEFAULTS } from '../src/sync.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const NOW = 1_790_000_000_000

async function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-trust-'))
  const store = new MemoryStore({ dir })
  await store.init()
  return { dir, store }
}

test('v0.7.8 trust: 未来时间戳超过 +5 分钟的记录必须被拒绝（不是截断后接受）', async () => {
  const { dir, store } = await freshStore()
  try {
    const future = NOW + TRUST_DEFAULTS.clockDriftMs + 60_000
    const out = applyRemote(store, [
      { id: 'm-future', type: 'semantic', content: '伪造记录', updatedAt: future, createdAt: future },
    ], { now: NOW })
    assert.equal(out.applied, 0, '未来时间戳不该被应用')
    assert.equal(out.rejectedFuture, 1)
    assert.equal(store.get('m-future'), null, '记录不该落库')

    // 关键：不是截断后接受 —— 被拒的记录不能用「被截断的 updatedAt」覆盖本机
    const local = store.add({ type: 'semantic', content: '本机真实记录' })
    const out2 = applyRemote(store, [
      { id: local.id, type: 'semantic', content: '恶意覆盖', updatedAt: future, createdAt: future },
    ], { now: NOW })
    assert.equal(out2.applied, 0)
    assert.equal(store.get(local.id).content, '本机真实记录', '本机记录被伪造时间戳覆盖了')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.8 trust: 5 分钟内的漂移正常接受（不能卡死正常同步）', async () => {
  const { dir, store } = await freshStore()
  try {
    const ok = NOW + TRUST_DEFAULTS.clockDriftMs - 10_000
    const out = applyRemote(store, [
      { id: 'm-ok', type: 'semantic', content: '正常记录', updatedAt: ok, createdAt: ok },
    ], { now: NOW })
    assert.equal(out.applied, 1, '漂移在阈值内应当接受')
    assert.equal(out.rejectedFuture, 0)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.8 trust: forgotten 类变更的漂移阈值收紧到 +60s', async () => {
  const { dir, store } = await freshStore()
  try {
    const item = store.add({ type: 'semantic', content: '要被删的记录' })
    // LWW 基准必须取自本机条目的真实时间，而不是写死的 NOW：
    // store.add 用的是 Date.now()，写死 NOW 会让对端时间永远小于本机 → 恒被 LWW 跳过，
    // 那样测的就不是「漂移拒绝」而是「LWW 跳过」，会得出假绿。（这是测试装置坑，记档。）
    const base0 = Number(item.updatedAt || item.createdAt)
    const now = base0 + 1000
    const t3min = base0 + 3 * 60_000
    const asWrite = applyRemote(store, [
      { id: item.id, type: 'semantic', content: '普通写入', updatedAt: t3min, createdAt: item.createdAt },
    ], { now })
    assert.equal(asWrite.applied, 1, '普通写入 3 分钟漂移应接受')

    const asDelete = applyRemote(store, [
      { id: item.id, type: 'semantic', content: '删除请求', status: 'forgotten', updatedAt: t3min, createdAt: item.createdAt },
    ], { now })
    assert.equal(asDelete.rejectedFuture, 1, 'forgotten 的 +3 分钟漂移应被拒（阈值是 60s）')
    assert.equal(store.get(item.id).status, 'active', '不该被远程删除')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.8 trust: 一次超过 20 条的覆盖/删除 → 整批 quarantine，不自动应用', async () => {
  const { dir, store } = await freshStore()
  try {
    // 先建 25 条本机记录
    const ids = []
    for (let i = 0; i < 25; i += 1) {
      ids.push(store.add({ type: 'semantic', content: '本机记录 ' + i }).id)
    }
    // 对端一次要把这 25 条全删掉
    const incoming = ids.map((id) => ({ id, type: 'semantic', content: '远程删除', status: 'forgotten', updatedAt: NOW - 1000 }))
    const out = applyRemote(store, incoming, { now: NOW })
    assert.equal(out.quarantined, incoming.length, '大批量删除没有被隔离')
    assert.ok(out.quarantine, '缺少 quarantine 详情')
    assert.equal(out.quarantine.destructiveCount, 25)
    assert.equal(out.applied, 0, '隔离后不该有任何应用')
    // 本机全部仍是 active
    const stillActive = store.list({ status: 'active', limit: 100 })
    assert.equal(stillActive.length, 25, '本机记录被远程批量删除了')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.8 trust: 少量变更正常应用（不误触 quarantine）', async () => {
  const { dir, store } = await freshStore()
  try {
    const item = store.add({ type: 'semantic', content: '本机记录' })
    const base0 = Number(item.updatedAt || item.createdAt)
    const out = applyRemote(store, [
      { id: item.id, type: 'semantic', content: '对端更新', updatedAt: base0 + 1000 },
    ], { now: base0 + 2000 })
    assert.equal(out.quarantined, 0)
    assert.equal(out.applied, 1)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
