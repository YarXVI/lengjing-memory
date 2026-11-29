// v0.9.2 画像增量刷新（方案 B：按日期隔离，旧画像覆盖）—— 补 2026-11-29 的覆盖率 bug 回归。
//
// 病灶（实测）：delta=0 时画像只在库攒到 300 条（约前 700 轮，占全库 8%）生成一次，此后永久冻结。
//   M01 有 249/417 题（59.7%）的 cutoff ≥ 4000，它们看到的仍是「前 700 轮」的过时档案。
//   现在默认 delta=800：每涨 800 条重新生成一份，只读当时的库（天然满足评测方要求的「按日期隔离」），
//   旧画像 supersede 掉，库里始终只有一份最新档案。
//
// 本文件锁的是刷新链上三个必须成立的点：
//   ① 涨够 delta 会重新生成，且**旧画像被覆盖**（不能两份并存）；
//   ② 刷新材料**不含上一版自动画像**（否则是自我强化闭环：模型拿自己的输出再生成）；
//   ③ 计数口径一致（判定与写库都用「不含自动画像」的真实条目数）。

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
const NL = String.fromCharCode(10)   // 真正的换行符（不是反斜杠+n 两个字符）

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

/** 所有 autoProfile 条目（active + superseded 都算，用来查「旧的是不是被覆盖了」）。 */
async function readProfiles(dir) {
  let raw
  try { raw = await readFile(join(dir, 'items.jsonl'), 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split(NL)) {
    if (!line.trim()) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record?.item
    if (item && item.type === 'profile' && item.meta && item.meta.autoProfile === true) out.push(item)
  }
  // 同 id 去重，保留最后一次写入的状态
  const byId = new Map()
  for (const it of out) byId.set(it.id, it)
  return [...byId.values()]
}

/** 慢网关：记录每次收到的材料，用来验证「材料里不含上一版画像」。 */
async function startGateway(replyText, seen) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}')
        const content = String((((parsed.messages || [])[0] || {}).content) || '')
        if (seen) seen.push(content)
      } catch {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: replyText } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) }
}

const PROFILE_TEXT = '职业：蛋糕店学徒；现职常加班' + NL + '居住：独居，有阳台'

async function seed(dir, n) {
  const store = new MemoryStore({ dir })
  await store.init()
  for (let i = 0; i < n; i += 1) {
    store.add({ type: 'profile', content: '第 ' + i + ' 条长期信息：我喜欢喝美式咖啡。' })
  }
  store.close()
}

test('v0.9.2 画像刷新: 涨够 delta 会重新生成，且旧画像被覆盖（库里只有一份 active）', async () => {
  const gw = await startGateway(PROFILE_TEXT)
  const dir = await mkdtemp(join(tmpdir(), 'cm-proffresh-'))
  try {
    await seed(dir, 5)
    const ctx = mockCtx()
    apply(ctx, {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 3,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    })
    await wait(2000)
    const first = await readProfiles(dir)
    assert.equal(first.length, 1, '第一次应生成一份画像')
    const firstId = first[0].id

    // 再涨 4 条（> delta=3）→ 应触发刷新
    const store = new MemoryStore({ dir })
    await store.init()
    for (let i = 0; i < 4; i += 1) store.add({ type: 'profile', content: '新增第 ' + i + ' 条：我搬到了新家。' })
    store.close()

    const ctx2 = mockCtx()
    apply(ctx2, {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 3,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    })
    await wait(1500)

    const all = await readProfiles(dir)
    const active = all.filter((x) => x.status === 'active')
    assert.equal(active.length, 1, '库里必须只有一份 active 画像（旧的被覆盖），实际 ' + active.length)
    assert.notEqual(active[0].id, firstId, '应生成新的一份，而不是沿用旧的')
    // 旧的那份必须变成 superseded
    const old = all.find((x) => x.id === firstId)
    assert.ok(old, '旧画像条目仍应在库里可追溯')
    assert.equal(old.status, 'superseded', '旧画像必须被 superseded，实际 ' + old.status)
  } finally {
    await gw.close()
    await cleanupDir(dir)
  }
})

test('v0.9.2 画像刷新: 刷新材料里不得含上一版自动画像（防自我强化闭环）', async () => {
  const seen = []
  const gw = await startGateway(PROFILE_TEXT, seen)
  const dir = await mkdtemp(join(tmpdir(), 'cm-profmat-'))
  try {
    await seed(dir, 5)
    const cfgBase = {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 2,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    }
    apply(mockCtx(), cfgBase)
    await wait(1200)
    assert.ok(seen.length >= 1, '应至少调用一次网关')

    const store = new MemoryStore({ dir })
    await store.init()
    for (let i = 0; i < 3; i += 1) store.add({ type: 'profile', content: '后续新增第 ' + i + ' 条：我换工作了。' })
    store.close()

    apply(mockCtx(), cfgBase)
    await wait(1500)
    assert.ok(seen.length >= 2, '涨够 delta 应再调用一次网关（刷新），实际 ' + seen.length)

    // v0.9.6 起刷新回到「从零重写」：prompt 里既没有【已有画像】段、也不该出现上一版产出。
    // 判据最简单也最硬：第二次的 prompt 里不得出现第一次产出的任何一行。
    const second = seen[seen.length - 1]
    for (const line of PROFILE_TEXT.split(NL)) {
      assert.ok(!second.includes(line), '刷新材料里出现了上一版画像的内容（自我强化闭环）：' + line)
    }
    assert.ok(second.includes('我换工作了'), '刷新材料里应当有新条目')
    assert.ok(second.includes('整理成【结构化用户画像】'), '从零重写应走原始整理 prompt')
    assert.ok(!second.includes('【已有画像】'), '从零重写不应有【已有画像】段')
  } finally {
    await gw.close()
    await cleanupDir(dir)
  }
})

// 注意：这条必须跑在「库里**已经有一份旧画像**」的前提下。
// 首次生成时库里还没有画像，`all` 里本来就不含它 —— 那时候排除与不排除结果完全一样，
// 断言恒为真、零区分力（我第一版就写错了，变异验证时 MUT-4 没变红才发现）。
test('v0.9.2 画像刷新: 刷新时 profileItemCount 不含旧画像本身（计数口径一致）', async () => {
  const gw = await startGateway(PROFILE_TEXT)
  const dir = await mkdtemp(join(tmpdir(), 'cm-profcount-'))
  try {
    await seed(dir, 6)   // 6 条真实条目
    const cfgBase = {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 800,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    }
    apply(mockCtx(), cfgBase)
    await wait(1800)
    const first = (await readProfiles(dir)).filter((x) => x.status === 'active')
    assert.equal(first.length, 1, '第一次应生成一份画像')
    assert.equal(first[0].meta.profileItemCount, 6, '首次：应等于真实条目数 6')

    // ★ 关键：再涨 2 条真实条目（库里此时已有 1 份旧画像 + 6 条真实 = 7 条）
    // 若计数口径把旧画像也算进去，下一次读到的会是 8（6+2 真实 + 1 画像），而不是 8 - 1 = 7。
    const store = new MemoryStore({ dir })
    await store.init()
    store.add({ type: 'profile', content: '第 7 条：我最近在学吉他。' })
    store.add({ type: 'profile', content: '第 8 条：常去楼下那家面馆。' })
    store.close()

    // delta 设小一点，确保这次刷新一定会发生
    apply(mockCtx(), { ...cfgBase, profileAutoRefreshDelta: 1 })
    await wait(1800)

    const list = await readProfiles(dir)
    const active = list.filter((x) => x.status === 'active')
    assert.equal(active.length, 1, '库里应只有一份 active 画像')
    assert.equal(active[0].meta.profileItemCount, 8,
      '刷新时档里应记 8 条真实条目（6+2），不能把旧画像自己算成第 9 条；实际 '
      + active[0].meta.profileItemCount)
  } finally {
    await gw.close()
    await cleanupDir(dir)
  }
})
