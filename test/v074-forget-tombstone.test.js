// v0.7.4 P1-2: forget 必须是真遗忘 —— 判据是「全文 grep 0 命中」，不是「检索查不到」。
//
// 由来（KIMI 体检 P1-2 + 我的补充）：
//   - forget() 此前只改 status 并追加完整 item → 正文仍在 items.jsonl
//   - compact() 重写时仍写 forgotten 条目 → 正文仍在
//   - sync 的 TRANSFER_FIELDS 含 content → 遗忘后仍把原文发给对端
//   - supersede 把旧值正文截 60 字塞进**新条目**的 meta.oldValue → 第二个出口
//
// 判据选取的理由：用户/agent 的直觉是「我说忘掉，就不在了」。
// 「检索查不到」只能证明检索层过滤了，证明不了数据不在磁盘上。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'
import { transferableOf } from '../src/sync.js'

/**
 * 临时目录工厂（v0.8.14 加了登记与统一清理）。
 *
 * 病灶：此前每个 test 都调 tmpDir()，但**没有任何一处清理** ——
 * 每次 npm test 都在 %TEMP% 留下若干目录，长期累积。
 * 现在登记到 CREATE_DIRS，由文件末尾的 after 钩子统一删。
 */
const CREATE_DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-forget-' + tag + '-'))
  CREATE_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of CREATE_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  CREATE_DIRS.length = 0
})

/** 明文出现在 items.jsonl 里多少次（含历史行，这是真正的「数据在不在」判据）。 */
function grepFile(file, needle) {
  if (!fs.existsSync(file)) return 0
  const raw = fs.readFileSync(file, 'utf8')
  let n = 0
  let at = raw.indexOf(needle)
  while (at >= 0) { n += 1; at = raw.indexOf(needle, at + 1) }
  return n
}

const SECRET = '我的银行卡密码是 XJ7-K2M-QP4'

test('v0.7.4 forget: 遗忘后 items.jsonl 全文 grep 必须 0 命中', async () => {
  const dir = tmpDir('basic')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET, summary: SECRET })
  assert.ok(item && item.id, '写入失败')
  assert.ok(grepFile(store.filePath, 'XJ7-K2M-QP4') >= 1, '写入后应当能在文件里找到（前置条件）')

  store.forget(item.id, 'tool')
  store.close()

  // 关键断言：磁盘上原文命中的次数必须是 0
  const hits = grepFile(path.join(dir, 'items.jsonl'), 'XJ7-K2M-QP4')
  assert.equal(hits, 0, '遗忘后 items.jsonl 里仍能找到原文 ' + hits + ' 次')
})

test('v0.7.4 forget: 重新打开后正文也取不到', async () => {
  const dir = tmpDir('reopen')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  store.forget(item.id, 'tool')
  store.close()

  const again = new MemoryStore({ dir })
  await again.init()
  const back = again.get(item.id)
  assert.ok(back, 'tombstone 应当还在（可追溯）')
  assert.equal(back.status, 'forgotten')
  assert.ok(!String(back.content || '').includes('XJ7'), '正文还能取到')
  assert.ok(!String(back.summary || '').includes('XJ7'), '摘要还能取到')
  assert.equal(back.entities.length, 0)
  assert.equal(back.keywords.length, 0)
  again.close()
})

test('v0.7.4 forget: tombstone 保留可追溯元信息', async () => {
  const dir = tmpDir('tomb')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  const createdAt = item.createdAt
  store.forget(item.id, 'tool')
  const back = store.get(item.id)
  assert.equal(back.id, item.id)
  assert.equal(back.createdAt, createdAt, 'createdAt 必须保留')
  assert.equal(back.meta.forgottenReason, 'tool')
  assert.ok(Number.isFinite(back.meta.forgottenAt))
  assert.equal(back.meta.contentLength, SECRET.length)
  // v0.7.7：改用 HMAC —— 低熵内容用裸 sha256 等于明文（6 位数字密码 1 秒可全表还原）
  assert.match(String(back.meta.contentHmac), /^[0-9a-f]{64}$/, '要能校验原文（不可反推）')
  assert.equal(back.meta.hmacAlgo, 'hmac-sha256')
  assert.ok(!Object.hasOwn(back.meta, 'contentSha256'), '不应再写裸 sha256 字段')
  store.close()
})

test('v0.7.4 forget: compact 之后正文仍然不在（不是靠旧行没被重写）', async () => {
  const dir = tmpDir('compact')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  store.forget(item.id, 'tool')
  store.compact()
  store.close()
  const hits = grepFile(path.join(dir, 'items.jsonl'), 'XJ7-K2M-QP4')
  assert.equal(hits, 0, 'compact 重写后仍能找到原文 ' + hits + ' 次')
})

test('v0.7.4 forget: supersede 写进新条目的 oldValue 也要被清掉（第二个出口）', async () => {
  const dir = tmpDir('oldvalue')
  const store = new MemoryStore({ dir })
  await store.init()
  const oldItem = store.add({ type: 'semantic', content: '我的密码是 XJ7-K2M-QP4' })
  // 模拟 index.js 的 supersede 写入：新条目 meta 里带旧值正文
  const newItem = store.add({
    type: 'semantic',
    content: '密码已更换（新值不提',
    meta: { supersedes: [oldItem.id], oldValue: '我的密码是 XJ7-K2M-QP4' },
  })
  assert.ok(grepFile(store.filePath, 'XJ7-K2M-QP4') >= 1)

  store.forget(oldItem.id, 'tool')
  store.close()

  const hits = grepFile(path.join(dir, 'items.jsonl'), 'XJ7-K2M-QP4')
  assert.equal(hits, 0, '遗忘旧条目后，新条目 meta.oldValue 里仍能找到原文 ' + hits + ' 次')
})

test('v0.7.7 forget: 低熵秘密的校验标记不可爆破（裸 sha256 会，HMAC 不会）', async () => {
  // 判据不是「跑一次爆破看要多久」（那是计时，不稳定），而是**结构判据**：
  // ① tombstone 里不能出现 contentsha256 字段（旧实现）——出现即等于明文可爆破；
  // ② 校验标记必须随密钥变化：同一个原文，换一个数据目录（换密钥）就得到不同的标记。
  //    裸哈希不随密钥变，所以这条能直接把「裸哈希」与「HMAC」区分开。
  const dirA = tmpDir('hmac-a')
  const dirB = tmpDir('hmac-b')
  const SECRET = '我的密码是 123456'
  const marks = []
  for (const dir of [dirA, dirB]) {
    const store = new MemoryStore({ dir })
    await store.init()
    const item = store.add({ type: 'semantic', content: SECRET })
    store.forget(item.id, 'tool')
    const tomb = store.get(item.id)
    marks.push(String(tomb.meta.contentHmac || ''))
    assert.ok(!Object.hasOwn(tomb.meta, 'contentSha256'), '不应存在裸 sha256 字段（可被字典攻击还原）')
    assert.equal(tomb.meta.hmacAlgo, 'hmac-sha256')
    store.close()
  }
  assert.match(marks[0], /^[0-9a-f]{64}$/)
  assert.match(marks[1], /^[0-9a-f]{64}$/)
  assert.notEqual(marks[0], marks[1], '同一原文在不同密钥下必须得到不同标记；相等说明用的是裸哈希')
})

test('v0.7.4 forget: 同步的 transferableOf 对遗忘条目只给 tombstone', async () => {
  const dir = tmpDir('sync')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET, entities: ['密码'] })
  store.forget(item.id, 'tool')
  const payload = transferableOf(store.get(item.id))
  assert.ok(payload, 'tombstone 应当可同步（否则对端不知道这条被删了）')
  assert.equal(payload.status, 'forgotten')
  assert.ok(!String(payload.content).includes('XJ7'), '同步仍带正文')
  assert.ok(!String(payload.summary).includes('XJ7'), '同步仍带摘要')
  assert.deepEqual(payload.entities, [])
  store.close()
})
