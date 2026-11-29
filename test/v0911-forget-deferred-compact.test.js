// v0.8.15 forget 的「延迟合并 compact」—— 补 v091 缺口：此前零测试。
//
// 为什么这组测试最该补（HANDOFF §5 P1）：
//   forget() 把「整库重写」从同步改成了 200ms 去抖合并，是为了治批量删除的 O(K×N) 磁盘 IO
//   （实测 5000 条库、100 次 forget：5.4s / RSS +183MB / 100 次整库重写 → 合并后几十毫秒、1 次）。
//   但这个改动的**隐私承诺完全依赖一个断言**：延迟的只是「磁盘上的历史行清理」，
//   读路径从 forget() 返回那一刻起就必须取不到原文。
//   而原有 test/v074-forget-tombstone.test.js 全部走 close() 路径（close 里会 flushCompaction），
//   等于**每条测试都顺手把延迟路径兜掉了** —— 延迟窗口内的状态从来没被断言过。
//
// 本文件补的判据（对应源码里那段「隐私不延迟」的注释）：
//   ① get()/list()/search()/searchClauses() 在 forget() 返回后**立即**取不到原文（磁盘还没重写时）；
//   ② 内存里那条记录已是 tombstone（不含 content/summary/entities/embedding）；
//   ③ 合并：窗口内 N 次 forget 只触发 **1 次**整库重写；
//   ④ 失败不静默：延迟 compact 失败 → _lastCompactError + 告警，下一次 flush 必须抛出来；
//   ⑤ close()/flushCompaction() 是「延迟」不至于变成「不做」的最后一道；
//   ⑥ 去抖语义是「复用定时器、不重置计时」——一直 forget 不会把清理无限推迟。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MemoryStore } from '../src/store.js'

const CREATE_DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-forgetdel-' + tag + '-'))
  CREATE_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of CREATE_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  CREATE_DIRS.length = 0
})

/** 文件里某个字符串出现多少次（判「磁盘上还在不在」的唯一可靠判据）。 */
function countInFile(file, needle) {
  if (!fs.existsSync(file)) return 0
  const raw = fs.readFileSync(file, 'utf8')
  let n = 0
  let at = raw.indexOf(needle)
  while (at >= 0) { n += 1; at = raw.indexOf(needle, at + 1) }
  return n
}

/** 等定时器真的跑过（去抖窗口 + 余量）。用真实计时器，不 mock —— mock 会把「合并」这件事测没。 */
const settle = (store) => delay((store.forgetCompactDelayMs || 200) + 120)

const SECRET = '我家WiFi密码是 QZ8-VN4-LP2'

test('v091 延迟合并: forget 返回后，读路径立刻取不到原文（磁盘还没重写）', async () => {
  const dir = tmpDir('readpath')
  // 给一个足够长的窗口，保证下面所有断言都发生在「去抖还没到期」的时间段内。
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 5000 })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET, summary: SECRET, entities: ['WiFi'], keywords: ['密码'] })
  store.attachVector(item.id, [0.11, 0.22, 0.33])
  assert.ok(item && item.id)
  // 前置条件：写进去之后磁盘上确实有原文（否则后面的 0 命中不能说明任何事）
  assert.ok(countInFile(store.filePath, 'QZ8-VN4-LP2') >= 1, '前置条件：写入后磁盘应有原文')
  assert.ok(countInFile(store.vectorsPath, item.id) >= 1, '前置条件：向量应已落盘')

  store.forget(item.id, 'tool')

  // ① 此刻磁盘**还没**被重写（延迟路径生效的证据）
  assert.equal(store.stats().compactPending, true, 'forget 之后应有挂起的清理任务')
  assert.ok(countInFile(store.filePath, 'QZ8-VN4-LP2') >= 1, '本断言成立说明「磁盘确实还没清理」——延迟是真实的')

  // ② 但读路径必须已经看不到原文（这是隐私承诺的落点）
  const back = store.get(item.id)
  assert.ok(back, 'tombstone 应当还在（可追溯）')
  assert.equal(back.status, 'forgotten')
  // tombstone 的正文是固定占位符（normalizeItem 要求 content 非空），关键是**不含原文片段**
  assert.equal(back.content, '[已遗忘]', '内存正文必须已换成占位符')
  assert.equal(back.summary, '[已遗忘]', '内存摘要必须已换成占位符')
  assert.ok(!String(back.content).includes('QZ8'), '正文里不得残留原文片段')
  assert.ok(!String(back.summary).includes('QZ8'), '摘要里不得残留原文片段')
  assert.deepEqual(back.entities, [], '实体必须已清空')
  assert.deepEqual(back.keywords, [], '关键词必须已清空')
  assert.equal(back.meta.embedding, undefined, '向量不得残留在内存条目里')

  // ③ 检索三条路都必须取不到
  const hits = store.search('WIFI密码', { k: 10 })
  assert.equal(hits.filter((h) => h.item.id === item.id).length, 0, 'search 仍能命中被遗忘的条目')
  const listed = store.list({ status: null, limit: 1000 })
  const inList = listed.find((x) => x.id === item.id)
  assert.ok(inList, 'list 里应当还能看到 tombstone（可追溯）')
  assert.ok(!String(inList.content || '').includes('QZ8'), 'list 返回的正文不得含原文片段')
  const clauses = store.searchClauses('WIFI密码', { k: 10 })
  assert.equal(clauses.filter((c) => c.item && c.item.id === item.id).length, 0, 'searchClauses 仍能命中被遗忘的原文')

  // ④ 兜底：别把定时器留给下一个测试
  store.flushCompaction()
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0, 'flushCompaction 之后磁盘必须干净')
  store.close()
})

test('v091 延迟合并: 窗口内 N 次 forget 只触发 1 次整库重写（这就是「合并」的定义）', async () => {
  const dir = tmpDir('merged')
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 120 })
  await store.init()
  const ids = []
  for (let i = 0; i < 8; i += 1) ids.push(store.add({ type: 'episodic', content: '待遗忘的第 ' + i + ' 条记录' }).id)

  const before = store.stats().compactCount
  for (const id of ids) store.forget(id, 'tool')
  // 窗口内连续 forget 只应排 1 次期：定时器没有重复创建
  assert.equal(store.stats().compactPending, true, '应有一个挂起的合并清理')
  assert.equal(store.stats().compactCount, before, 'forget 返回时不应该已经写过盘（延迟语义）')

  await settle(store) // 让去抖定时器真的跑一次
  const after = store.stats()
  assert.equal(after.compactCount - before, 1, '8 次 forget 应合并成 1 次 compact，实际 ' + (after.compactCount - before) + ' 次')
  assert.equal(after.compactPending, false, '定时器跑完后不应再有挂起任务')
  assert.equal(after.lastCompactError, null, '成功的清理不应留下错误状态')
  // 内容层面：8 条原文都不该在磁盘上
  for (let i = 0; i < 8; i += 1) {
    assert.equal(countInFile(store.filePath, '待遗忘的第 ' + i + ' 条记录'), 0, '第 ' + i + ' 条原文仍在磁盘上')
  }
  store.close()
})

test('v091 延迟合并: 窗口被复用而不是重置 —— 持续 forget 不会把清理无限推迟', async () => {
  // 判据必须是**结构性**的，不能靠计时：全量测试并发跑 90+ 个文件时事件循环很忙，
  // 定时器的实际触发时刻会漂移几百毫秒，用「跨度 < 窗口」这类断言会变成偶然红。
  // 这里直接看源码语义：窗口内已有定时器时 _scheduleForgetCompaction 必须**复用**它（不重置计时），
  // 复用与否体现在 _compactTimer 句柄前后是否同一个对象 —— 这是确定性的。
  const dir = tmpDir('reuse')
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 150 })
  await store.init()
  const ids = []
  for (let i = 0; i < 6; i += 1) ids.push(store.add({ type: 'episodic', content: '持续遗忘 ' + i }).id)

  store.forget(ids[0], 'tool')
  const firstTimer = store._compactTimer
  assert.ok(firstTimer, '第一次 forget 后应排一个去抖定时器')

  // 窗口内继续 forget：必须复用同一个定时器句柄（重置计时会让「一直在 forget」永远等不到窗口结束）
  for (const id of ids.slice(1)) {
    store.forget(id, 'tool')
    assert.equal(store._compactTimer, firstTimer, '窗口内的 forget 必须复用同一个去抖定时器，不得重置计时')
  }

  // 并且这一次排期确实把所有条目都清掉了（合并的语义：一次 compact 覆盖全部挂起遗忘）
  store.flushCompaction()
  for (let i = 0; i < 6; i += 1) {
    assert.equal(countInFile(store.filePath, '持续遗忘 ' + i), 0, '第 ' + i + ' 条原文仍留在磁盘上')
  }
  assert.equal(store.stats().compactCount, 1, '这 6 次 forget 应只产生 1 次整库重写')
  store.close()
})

test('v091 延迟合并: 延迟 compact 失败不静默 —— 记状态、告警，并由下一次 flush 抛出', async () => {
  const dir = tmpDir('failure')
  const warnings = []
  const store = new MemoryStore({
    dir,
    forgetCompactDelayMs: 60,
    logger: { warn: (msg, extra) => warnings.push([msg, extra]), info: () => {}, debug: () => {} },
  })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })

  // 让延迟窗口末尾那次 compact 必然失败（模拟文件锁 / 磁盘满）
  const original = store._replaceFile.bind(store)
  store._replaceFile = () => { throw Object.assign(new Error('simulated lock'), { code: 'EBUSY' }) }
  store.forget(item.id, 'tool')
  assert.equal(store.stats().compactPending, true)

  await settle(store)
  // 定时器里不能抛（没有调用方接得住），必须落成可观测状态
  const state = store.stats()
  assert.equal(state.compactPending, true, '失败的清理必须保留待办标记（下次重试）')
  assert.ok(state.lastCompactError, '失败必须能在 stats 里看到')
  assert.match(String(state.lastCompactError), /simulated lock/, 'stats 里应带上失败原因')
  assert.ok(warnings.some(([msg]) => /deferred compact after forget failed/.test(msg)), '延迟清理失败必须告警，不能静默')
  assert.ok(countInFile(store.filePath, 'QZ8-VN4-LP2') >= 1, '前置条件：失败时磁盘上确实还留着原文')

  // 调用方来要同步语义时必须拿到错误（这里是隐私承诺唯一的同步出口）。
  // 注意顺序：必须在 _replaceFile 仍然会失败时 flush，否则测的是「成功路径」。
  assert.throws(() => store.flushCompaction(), (error) => {
    assert.equal(error.code, 'COMPACT_FAILED_AFTER_FORGET')
    assert.equal(error.reason, 'compact')
    assert.match(String(error.message), /plaintext may remain on disk/)
    return true
  }, 'flushCompaction 必须把延迟期间的失败抛出来')
  assert.equal(store.stats().compactPending, true, 'flush 失败后待办标记仍要在（否则失败会被忘掉）')
  // 恢复后重试应当真的清干净（失败不能变成永久卡死）
  store._replaceFile = original
  assert.equal(store.flushCompaction(), true, '修好之后 flush 应能完成清理')
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0, '清理成功后磁盘必须干净')
  assert.equal(store.stats().lastCompactError, null, '清理成功后错误状态应清空')
  store.close()
})

test('v091 延迟合并: close() 是最后一道 —— 挂起的清理不能变成「不做」', async () => {
  const dir = tmpDir('close')
  // 窗口故意给得很长（30s），保证下面只有 close() 能救场
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 30000 })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET, summary: SECRET })
  store.forget(item.id, 'tool')
  assert.equal(store.stats().compactPending, true)
  assert.ok(countInFile(store.filePath, 'QZ8-VN4-LP2') >= 1, '前置条件：此时磁盘上还有原文')

  store.close() // 不等定时器
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0, 'close() 必须把挂起的清理做完，磁盘不能留着原文')
})

test('v091 延迟合并: forgetCompactDelayMs=0 回到「遗忘即重写」的同步语义', async () => {
  const dir = tmpDir('sync')
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 0 })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  const before = store.stats().compactCount
  store.forget(item.id, 'tool')
  // 同步语义：forget 返回时磁盘就已干净，且没有挂起任务
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0, 'delay=0 时 forget 返回即应清理完磁盘')
  assert.equal(store.stats().compactPending, false, 'delay=0 不应留下挂起任务')
  assert.equal(store.stats().compactCount - before, 1, '应同步执行一次 compact')
  store.close()
})

test('v091 延迟合并: forget(…, { flush: true }) 等价于旧版（工具入口用这条）', async () => {
  const dir = tmpDir('optsflush')
  const store = new MemoryStore({ dir, forgetCompactDelayMs: 30000 })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  const before = store.stats().compactCount
  store.forget(item.id, 'tool', { flush: true })
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0, 'flush:true 时返回即应磁盘干净')
  assert.equal(store.stats().compactPending, false)
  assert.equal(store.stats().compactCount - before, 1)
  store.close()
})

test('v091 延迟合并: 上一次清理失败后，下一次 forget 立刻同步重试（错误送到调用方）', async () => {
  // 这条覆盖 forget() 里那个 if (this._lastCompactError || delay === 0) 分支：
  // 挂起失败时继续延迟只会把窗口拉长，而且那个错误没有调用方接得住 —— 必须当场重试并抛出。
  const dir = tmpDir('retry')
  const warnings = []
  const store = new MemoryStore({
    dir,
    forgetCompactDelayMs: 60,
    logger: { warn: (msg, extra) => warnings.push([msg, extra]), info: () => {}, debug: () => {} },
  })
  await store.init()
  const first = store.add({ type: 'semantic', content: SECRET })
  const second = store.add({ type: 'semantic', content: '第二条待遗忘 WQ3-TR8-NB5' })

  const original = store._replaceFile.bind(store)
  store._replaceFile = () => { throw Object.assign(new Error('simulated lock'), { code: 'EBUSY' }) }
  store.forget(first.id, 'tool')
  await settle(store)
  assert.ok(store.stats().lastCompactError, '前置条件：应有失败的清理记录')

  // 第二次 forget：_lastCompactError 非空 → 走同步重试分支，失败必须当场抛给调用方
  assert.throws(() => store.forget(second.id, 'tool'), (error) => {
    assert.equal(error.code, 'COMPACT_FAILED_AFTER_FORGET')
    assert.equal(error.id, second.id)
    assert.match(String(error.message), /plaintext may remain on disk/)
    return true
  }, '挂起失败后的下一次 forget 必须同步重试并把失败抛给调用方')

  // 修好之后，清理必须真的做完（两批原文一起清掉）。
  // 注意：这里不能再 forget(second) —— 它已是 tombstone，forget 会直接返回 true 而不重写磁盘。
  store._replaceFile = original
  assert.equal(store.flushCompaction(), true)
  assert.equal(countInFile(store.filePath, 'QZ8-VN4-LP2'), 0)
  assert.equal(countInFile(store.filePath, 'WQ3-TR8-NB5'), 0)
  assert.equal(store.stats().lastCompactError, null, '重试成功后错误状态应清空')
  store.close()
})

test('v091 延迟合并: compactOnForget=false 保持旧语义（不排期、不写盘）', async () => {
  const dir = tmpDir('noauto')
  const store = new MemoryStore({ dir, compactOnForget: false })
  await store.init()
  const item = store.add({ type: 'semantic', content: SECRET })
  const before = store.stats().compactCount
  store.forget(item.id, 'tool')
  assert.equal(store.stats().compactPending, false, '调用方自己管清理时不应排期')
  assert.ok(countInFile(store.filePath, 'QZ8-VN4-LP2') >= 1, '调用方自己管清理时磁盘应保持原样')
  assert.equal(store.stats().compactCount, before)
  // 但读路径仍然立刻看不到（隐私不依赖 compact）
  assert.ok(!String(store.get(item.id).content || '').includes('QZ8'), '读路径仍不得看到原文')
  store.close()
})
