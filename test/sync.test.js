import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.js'
import {
  SYNC_OPS,
  digestOf,
  transferableOf,
  diffForPush,
  applyRemote,
  chunkRecords,
  summariesOf,
  localRecords,
  MAX_PAYLOAD_BYTES,
} from '../src/sync.js'
import { createSyncServer, syncWithPeer, probePeer } from '../src/sync-service.js'

const tmp = () => mkdtemp(join(tmpdir(), 'cm-sync-'))

async function makeStore(dir) {
  const store = new MemoryStore({ dir })
  await store.init()
  return store
}

function addItem(store, id, content, updatedAt, status = 'active') {
  return store.adopt({ id, type: 'semantic', content, summary: content.slice(0, 40), status, createdAt: updatedAt, updatedAt, importance: 0.5, confidence: 0.8 })
}

test('sync: transferableOf 去掉 embedding 与本地访问计数', () => {
  const view = transferableOf({ id: 'a', type: 'semantic', content: 'x', summary: 'x', meta: { embedding: [1, 2, 3], scope: 'user:local' }, lastAccess: 5, accessCount: 9, updatedAt: 1 })
  assert.equal(view.id, 'a')
  assert.equal(view.meta.embedding, undefined, '向量不能进传输（体积 ×5–10）')
  assert.equal(view.meta.scope, 'user:local', '其它 meta 要保留')
  assert.equal(view.lastAccess, undefined, '本机访问习惯不同步')
  assert.equal(view.accessCount, undefined)
})

// v3.17（缺陷4）：摘要的判等口径从「id+updatedAt」改为「id+内容签名」。
// 旧断言「时间戳变化必须变」正是缺陷本身 —— 内容没变、只有时间戳变时，
// 两端会因此判成「有差异」并整轮传输；而真正该影响摘要的是**内容**。
test('sync: digestOf 稳定、顺序无关、且对内容敏感（对纯时间戳不敏感）', () => {
  const a = [{ id: 'x', updatedAt: 1, content: 'A' }, { id: 'y', updatedAt: 2, content: 'B' }]
  const b = [{ id: 'y', updatedAt: 2, content: 'B' }, { id: 'x', updatedAt: 1, content: 'A' }]
  assert.equal(digestOf(a), digestOf(b), '顺序无关')
  // 内容变 → 必须变（缺陷4 的核心诉求）
  assert.notEqual(
    digestOf(a),
    digestOf([{ id: 'x', updatedAt: 1, content: 'A2' }, { id: 'y', updatedAt: 2, content: 'B' }]),
    '内容变化必须让 digest 变化',
  )
  // 只有时间戳变、内容没变 → 不该变（否则每轮都在无意义地在两端互传）
  assert.equal(
    digestOf(a),
    digestOf([{ id: 'x', updatedAt: 99, content: 'A' }, { id: 'y', updatedAt: 100, content: 'B' }]),
    '纯时间戳变化不该影响 digest（内容相同即收敛）',
  )
})

test('sync: diffForPush 只取新增或本机更新的记录', () => {
  const mine = [{ id: 'a', updatedAt: 10, content: 'A' }, { id: 'b', updatedAt: 20, content: 'B' }, { id: 'c', updatedAt: 30, content: 'C' }]
  const theirs = [{ id: 'a', updatedAt: 10 }, { id: 'b', updatedAt: 5 }]
  const diff = diffForPush(mine, theirs)
  const ids = diff.records.map((item) => item.id).sort()
  assert.deepEqual(ids, ['b', 'c'], 'a 相同跳过；b 本机更新；c 对端没有')
})

test('sync: applyRemote 保留对端 updatedAt（不把老条目打成最新）', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    const result = applyRemote(store, [{ id: 'm1', type: 'semantic', content: '来自对端', summary: 's', status: 'active', createdAt: 100, updatedAt: 100 }])
    assert.equal(result.adopted, 1)
    const item = store.get('m1')
    assert.equal(item.updatedAt, 100, '必须原样保留对端时间戳，否则会两端互推')
    assert.equal(item.content, '来自对端')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: applyRemote 幂等 —— 同一批重复合并不产生重复条目', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    const batch = [{ id: 'm1', type: 'semantic', content: 'x', summary: 'x', status: 'active', createdAt: 1, updatedAt: 1 }]
    applyRemote(store, batch)
    const second = applyRemote(store, batch)
    assert.equal(second.adopted, 0, '第二次不应新增')
    assert.equal(second.skipped, 1, '相同时间戳按 LWW 跳过')
    assert.equal(store.stats().total, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: applyRemote 不复活本机已遗忘的条目（除非对端也更晚遗忘）', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    addItem(store, 'm1', '旧事实', 10)
    store.forget('m1', 'user')
    const forgotAt = store.get('m1').updatedAt
    const result = applyRemote(store, [{ id: 'm1', type: 'semantic', content: '旧事实', summary: '旧事实', status: 'active', createdAt: 10, updatedAt: forgotAt + 100 }])
    assert.equal(result.conflict, 1, '应先判定冲突')
    assert.equal(store.get('m1').status, 'forgotten', '本机遗忘不能被对端普通写入复活')
    const allow = applyRemote(store, [{ id: 'm1', type: 'semantic', content: '旧事实', summary: '旧事实', status: 'forgotten', createdAt: 10, updatedAt: forgotAt + 200 }])
    assert.equal(allow.skipped, 1, '两边都是 forgotten 时无需写入')
    assert.equal(store.get('m1').status, 'forgotten')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: forget 状态会随记录传播（对端也跟着消失）', async () => {
  const dirA = await tmp()
  const dirB = await tmp()
  try {
    const a = await makeStore(dirA)
    const b = await makeStore(dirB)
    addItem(a, 'm1', '要被遗忘的记忆', 10)
    applyRemote(b, localRecords(a).map(transferableOf).filter(Boolean))
    assert.equal(b.get('m1').status, 'active')
    a.forget('m1', 'test')
    applyRemote(b, localRecords(a).map(transferableOf).filter(Boolean))
    assert.equal(b.get('m1').status, 'forgotten', '遗忘必须跟着同步')
  } finally { await rm(dirA, { recursive: true, force: true }); await rm(dirB, { recursive: true, force: true }) }
})

test('sync: chunkRecords 按字节装箱，单批不超过上限', () => {
  const records = Array.from({ length: 300 }, (_, i) => ({ id: 'm' + i, content: 'x'.repeat(2000) }))
  const chunks = chunkRecords(records, 64 * 1024)
  assert.ok(chunks.length > 1, '应切成多批')
  for (const chunk of chunks) {
    const bytes = Buffer.byteLength(JSON.stringify({ items: chunk }))
    assert.ok(bytes <= 64 * 1024, '超过上限的批次会导致 broker 拒收')
  }
  assert.equal(chunks.reduce((sum, chunk) => sum + chunk.length, 0), 300, '不能丢记录')
})

test('sync: 服务端三个 op 都能跑通（info/pull/push）', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    addItem(store, 'm1', '本机记忆一', 10)
    addItem(store, 'm2', '本机记忆二', 20)
    const server = createSyncServer({ store, deviceId: 'dev-a', version: '0.6.6' })
    const info = await server.handlers[SYNC_OPS.info]({})
    assert.equal(info.ok, true)
    assert.equal(info.items, 2)
    assert.equal(info.active, 2)
    assert.equal(info.digest, digestOf(localRecords(store)))
    const pull = await server.handlers[SYNC_OPS.pull]({ cursor: 0, limit: 1 })
    assert.equal(pull.items.length, 1, 'limit=1 只回一条')
    assert.equal(pull.total, 2)
    assert.equal(pull.nextCursor, 1)
    const pushed = await server.handlers[SYNC_OPS.push]({ items: [{ id: 'peer1', type: 'semantic', content: '对端记忆', summary: '对端', status: 'active', createdAt: 5, updatedAt: 5 }] })
    assert.equal(pushed.ok, true)
    assert.equal(pushed.adopted, 1)
    assert.equal(store.get('peer1').updatedAt, 5)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: 两端真实同步一次后 digest 一致、条数相同', async () => {
  const dirA = await tmp()
  const dirB = await tmp()
  try {
    const a = await makeStore(dirA)
    const b = await makeStore(dirB)
    addItem(a, 'a1', 'A 的记忆一', 10)
    addItem(a, 'a2', 'A 的记忆二', 20)
    addItem(b, 'b1', 'B 的记忆一', 15)
    const serverA = createSyncServer({ store: a, deviceId: 'dev-a' })
    const serverB = createSyncServer({ store: b, deviceId: 'dev-b' })
    // 用一个内存 transport 把两端接起来（等价于 dshSync.rpc 的双向调用）
    const rpcFor = (server) => async (_peer, op, payload) => server.handlers[op](payload || {})
    const aToB = await syncWithPeer({ sync: { rpc: rpcFor(serverB) }, store: a, deviceId: 'dev-b' })
    assert.equal(aToB.ok, true)
    const bToA = await syncWithPeer({ sync: { rpc: rpcFor(serverA) }, store: b, deviceId: 'dev-a' })
    assert.equal(bToA.ok, true)
    const idsA = localRecords(a).map((item) => item.id).sort()
    const idsB = localRecords(b).map((item) => item.id).sort()
    assert.deepEqual(idsA, idsB, '一次双向同步后 id 集合必须一致')
    assert.deepEqual(idsA, ['a1', 'a2', 'b1'])
    assert.equal(digestOf(localRecords(a)), digestOf(localRecords(b)), 'digest 一致才算真正收敛')
    // 再跑一次必须是「无变化」快路径
    const again = await syncWithPeer({ sync: { rpc: rpcFor(serverB) }, store: a, deviceId: 'dev-b' })
    assert.equal(again.unchanged, true, '第二次应走 digest 快路径（不传数据）')
  } finally { await rm(dirA, { recursive: true, force: true }); await rm(dirB, { recursive: true, force: true }) }
})

test('sync: 没有 dsh-sync 时安全降级', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    const result = await syncWithPeer({ sync: undefined, store, deviceId: 'dev-b' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no-sync-service')
    const probe = await probePeer({ sync: undefined, deviceId: 'x' })
    assert.equal(probe.ok, false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: pull 分页不会因为 1MB 上限被 broker 拒收', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    for (let i = 0; i < 40; i += 1) addItem(store, 'big' + i, 'x'.repeat(30000) + i, i + 1)
    const server = createSyncServer({ store, deviceId: 'dev-a' })
    const pull = await server.handlers[SYNC_OPS.pull]({ cursor: 0, limit: 40 })
    const bytes = Buffer.byteLength(JSON.stringify(pull))
    assert.ok(bytes <= MAX_PAYLOAD_BYTES, '一页必须小于 broker 的 1MB 请求上限')
    assert.ok(pull.items.length >= 1)
    assert.ok(pull.items.length < 40, '超限时应自动收缩这一页')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('sync: pull 服务端也做字段裁剪（不把向量/访问计数送出门口）', async () => {
  const dir = await tmp()
  try {
    const store = await makeStore(dir)
    // 带向量与访问计数的真实形状
    store.adopt({
      id: 'with-vector',
      type: 'semantic',
      content: '带向量的记忆',
      summary: '带向量',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      lastAccess: 12345,
      accessCount: 42,
      meta: { embedding: [0.1, 0.2, 0.3], scope: 'user:local' },
    })
    const server = createSyncServer({ store, deviceId: 'dev-a' })
    const pull = await server.handlers[SYNC_OPS.pull]({ cursor: 0, limit: 10 })
    const item = pull.items[0]
    assert.equal(item.meta.embedding, undefined, '向量不能出门（体积 ×5–10）')
    assert.equal(item.meta.scope, 'user:local', '其它 meta 保留')
    assert.equal(item.lastAccess, undefined, '访问计数是本机习惯，不能覆盖对端')
    assert.equal(item.accessCount, undefined)
    // 客户端 applyRemote 也不该写回这些字段
    const other = await makeStore(await tmp())
    applyRemote(other, pull.items)
    const stored = other.get('with-vector')
    assert.equal(stored.meta.embedding, undefined)
    assert.equal(stored.accessCount, 0, '采纳后访问计数归零（不是对端的 42）')
  } finally { await rm(dir, { recursive: true, force: true }) }
})