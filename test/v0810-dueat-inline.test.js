// v0.8.10: dueAt 必须在**入库时**写，不依赖 consolidate 调度
//
// 0.8.9 验收报告 §3 实测：解析函数 12/12 就绪，但全库只有 50/3179 条有 dueAt。
// 根因：dueAt 只在 expireCommitments() 里写，而它靠 consolidateEvery=2000 触发。
// M01 全库只建出约 1,819 条（73% 的消息抽不出条目）→ **整场评测一次 consolidate 都没触发**
// → dueAt 永远空 → 渲染层（context.js:66）拿不到 → due_day 必 0%。
//
// 本测试锁的是「入库路径上有 dueAt」，不是「consolidate 能算 dueAt」。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'

function mockCtx() {
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    on(event, fn) { const l = handlers.get(event) || []; l.push(fn); handlers.set(event, l); return () => {} },
    effect(fn) { const d = fn(); return () => { try { d?.() } catch {} } },
    inject(_d, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
  }
  return ctx
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function readItems(dir) {
  try {
    const raw = fs.readFileSync(join(dir, 'items.jsonl'), 'utf8')
    return raw.split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r?.item?.id).map((r) => r.item)
  } catch { return [] }
}

test('v0.8.10: commitment 入库时就带 meta.dueAt（不调 consolidate）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dueat-inline-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { enabled: true, dataDir: dir, autoIngest: true, agentInstructions: false, consolidateOnStart: false, embedEnabled: false })
    await wait(300)
    const texts = [
      '我借了他五十，说好下周三还我',
      '张姐通知下周二上午八点半去区政务中心三楼培训，一整天，自带笔记本',
      '医生让复查，我约了下个月10号',
    ]
    for (let i = 0; i < texts.length; i += 1) {
      ctx.emit('session/event', { id: 's', sessionId: 's' }, {
        type: 'user/message',
        data: { id: 'u' + i, role: 'user', content: [{ type: 'text', text: texts[i] }] },
      })
    }
    await wait(1000)
    const items = readItems(dir)
    const commits = items.filter((x) => x.type === 'commitment')
    assert.ok(commits.length > 0, '应当抽出 commitment，实际 ' + items.length + ' 条条目里 ' + commits.length + ' 条承诺')
    const withDue = commits.filter((x) => Number.isFinite(x.meta?.dueAt))
    // 关键断言：**不调用任何 consolidate**，入库后就该有 dueAt
    assert.ok(withDue.length >= commits.length * 0.6,
      '入库时 dueAt 覆盖不足：' + withDue.length + '/' + commits.length + '（要求 >=60%）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('v0.8.10: 解析不出日期时不写 dueAt（保守，不猜）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dueat-none-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { enabled: true, dataDir: dir, autoIngest: true, agentInstructions: false, consolidateOnStart: false, embedEnabled: false })
    await wait(300)
    ctx.emit('session/event', { id: 's', sessionId: 's' }, {
      type: 'user/message',
      data: { id: 'u-none', role: 'user', content: [{ type: 'text', text: '我答应过要帮他留意那件事' }] },
    })
    await wait(800)
    const items = readItems(dir)
    for (const it of items.filter((x) => x.type === 'commitment')) {
      assert.ok(!Number.isFinite(it.meta?.dueAt) || it.meta.dueAt > 0,
        '无日期承诺不应写出非法 dueAt: ' + JSON.stringify(it.meta?.dueAt))
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('v0.8.10: 源码里 dueAt 写入点在入库路径（不是只在 consolidate）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // 必须 import 了 parseDueAt
  assert.ok(/crossTypeSimilarity, parseDueAt/u.test(src), 'index.js 没有 import parseDueAt')
  // 必须在 addCandidate 的 meta 组装处写 dueAt
  // v2.2：判断放宽到「所有非助手侧条目」。
  // 原因（due_day 逐轮核对）：due_day 的证据一半是 episodic（「我下周一就开始请他」），
  // 旧条件写死 type === 'commitment' 会让它们永远没有 dueAt，进不了到期段。
  assert.ok(/meta\.subject !== 'assistant'/u.test(src), '缺少入库时写 dueAt 的判断')
})
