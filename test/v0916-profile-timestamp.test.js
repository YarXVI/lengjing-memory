// v0.9.2 画像时间戳锚定（确定性修复）—— 补 2026-11-29 实测缺陷的回归测试。
//
// 病灶：ensureAutoProfile() 的顺序是
//   ① store.list() 取材料 → ② await 网关生成（1–3 秒）→ ③ store.add() 写库
// 而 store.add 的 createdAt 取**写库那一刻**的 Date.now()。
// 评测桥把 Date.now() 换成了随 ingest 一直前推的逻辑时钟，于是**画像的日期 = 网关响应的快慢**。
//
// 实测后果（这段是真正值钱的部分，别当成理论）：
//   · 同一份画像（content sha 完全相同、9 行逐行相同）在三次 run 里分别落到
//     2026-09-21 03:12:41 / 2026-09-21 14:44:42 / 2026-09-26 17:56:36 —— 后两次都晚于取材料的时刻；
//   · 画像段渲染成 "- (profile, YYYY-MM-DD) …" 进 prompt，于是 **380/417 道题**的 prompt 只差这个日期
//     （逐题对比：380 题「仅日期 token 不同」，其中答案也变了的 367 题）；
//   · 11-28 那轮 51.46 vs 11-29 那轮 46.38，判分差 15 题，全部落在这批「仅日期不同」的题上。
// 也就是说：一个纯网络抖动被写进记忆、再复制到 380 道题的上下文里，把 run-to-run 对比彻底污染。
//
// 修法：在 store.list() **之前**捕获 capturedAt，写库时原样传回（store.add 尊重 partial.createdAt）。
//
// 测法说明：不走完整 ingest（抽取器对造出来的短句不稳定，会让测试本身变成噪声源），
// 而是先用 MemoryStore 预置一个「已攒够材料」的库，再 apply ——
// index.js 的 `ready.then(() => ensureAutoProfile())` 是明确存在的断点续跑入口，
// 正是评测里「老库重开」走的那条路。

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { MemoryStore } from '../src/store.js'
import { cleanupDir } from './test-helpers.mjs'

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms))

function mockCtx() {
  const handlers = new Map()
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
    },
    effect(fn) { return fn() },
    inject(_deps, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
  }
}

/** last autoProfile 条目。 */
async function readAutoProfile(dir) {
  let raw
  try { raw = await readFile(join(dir, 'items.jsonl'), 'utf8') } catch { return null }
  let found = null
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record?.item
    if (item && item.type === 'profile' && item.meta && item.meta.autoProfile === true) {
      found = { createdAt: item.createdAt, content: String(item.content || ''), id: item.id }
    }
  }
  return found
}

/** 预置一个已攒够材料的库（阈值会传 3，所以 4 条足够）。 */
async function seedStore(dir) {
  const store = new MemoryStore({ dir })
  await store.init()
  store.add({ type: 'profile', content: '我叫小林，做蛋糕店学徒出身，现在常加班还有夜班。' })
  store.add({ type: 'profile', content: '我独居，家里有阳台，养了只猫叫咪咪。' })
  store.add({ type: 'relationship', content: '姥姥耳背，跟她说话要凑近大声点。' })
  store.add({ type: 'commitment', content: '答应了阿元生日当天第一个送祝福。' })
  store.close()
}

/** 慢网关：收到 chat/completions 后等 delayMs 再回画像。 */
async function startSlowGateway(delayMs, profileText) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: profileText } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }))
      }, delayMs)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) }
}

const PROFILE_TEXT = [
  '职业：蛋糕店学徒出身，现职常加班、有夜班经历',
  '居住：独居，家中有阳台',
  '宠物：猫叫咪咪，只喝流动水',
].join('\n')

test('v0.9.2 画像时间戳: 网关慢 2 秒，createdAt 仍锚在「取材料那一刻」而不是「网关回完那一刻」', async () => {
  const REAL_NOW = Date.now
  let logical = Date.parse('2026-09-21T03:00:00+08:00')
  Date.now = () => logical

  const gw = await startSlowGateway(2000, PROFILE_TEXT)
  const dir = await mkdtemp(join(tmpdir(), 'cm-profstamp-'))
  try {
    await seedStore(dir)

    const ctx = mockCtx()
    const appliedAt = logical
    apply(ctx, {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    })

    // 让 ensureAutoProfile 跑到「await 网关」那一步（取材料已完成），
    // 然后把逻辑时钟往前推 3 秒 —— 评测桥里 ingest 一直在推，正是这样把日期推偏的。
    await wait(300)
    logical += 3000
    // 等网关回完（2 秒）并写库
    await wait(2600)

    const prof = await readAutoProfile(dir)
    assert.ok(prof, '应生成画像（假网关已就绪、材料已够阈值）')
    assert.ok(prof.content.includes('蛋糕店学徒'), '画像内容应原样写入')

    // 关键判据：createdAt 必须停在「取材料那一刻」，不能跟着 await 期间的时钟跑
    const drift = prof.createdAt - appliedAt
    assert.ok(drift >= 0, 'createdAt 不应早于 apply 时刻')
    assert.ok(drift < 1000,
      '画像 createdAt 漂了 ' + drift + 'ms —— 说明用的是写库那一刻而不是取材料那一刻'
      + '（网关耗时 2000ms，期间逻辑时钟推了 3000ms）')
  } finally {
    Date.now = REAL_NOW
    await gw.close()
    await cleanupDir(dir)
  }
})

test('v0.9.2 画像时间戳: 两次独立加载各自锚在自己的取材料时刻（不沿用旧的、也不串到下一次）', async () => {
  const REAL_NOW = Date.now
  let logical = Date.parse('2026-09-21T03:00:00+08:00')
  Date.now = () => logical
  const gw = await startSlowGateway(300, PROFILE_TEXT)
  const dir = await mkdtemp(join(tmpdir(), 'cm-profstamp2-'))
  try {
    await seedStore(dir)

    // 第一次加载
    const ctxA = mockCtx()
    const firstAt = logical
    apply(ctxA, {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 1,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    })
    await wait(1800)
    const first = await readAutoProfile(dir)
    assert.ok(first, '第一次加载应生成画像')
    assert.ok(first.createdAt - firstAt < 1000,
      '第一次的 createdAt 应锚在第一次取材料时刻，实际漂移 ' + (first.createdAt - firstAt) + 'ms')

    // 推进逻辑时间（模拟后续对话），并把库再加几条，触发刷新
    const store = new MemoryStore({ dir })
    await store.init()
    store.add({ type: 'profile', content: '我常去楼下那家面馆，老板认得我。' })
    store.add({ type: 'profile', content: '我不吃香菜，爱吃辣。' })
    store.close()

    logical += 86400000
    await wait(50)

    // 第二次加载
    const ctxB = mockCtx()
    const secondAt = logical
    apply(ctxB, {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 1,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    })
    await wait(1800)

    const listed = []
    const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const item = record?.item
      if (item && item.type === 'profile' && item.meta && item.meta.autoProfile === true) listed.push(item)
    }
    assert.ok(listed.length >= 1, '应至少有一条画像')
    // 只要有新的（不是第一次那条）就得锚在第二次的时刻
    const fresh = listed.filter((x) => x.id !== first.id)
    if (fresh.length > 0) {
      const c = fresh[fresh.length - 1].createdAt
      assert.ok(c - secondAt < 1000,
        '刷新后的 createdAt 应锚在第二次取材料时刻，实际漂移 ' + (c - secondAt) + 'ms')
      assert.ok(c > first.createdAt, '刷新后的时间戳应晚于第一次（不该沿用旧值）')
    }
  } finally {
    Date.now = REAL_NOW
    await gw.close()
    await cleanupDir(dir)
  }
})
