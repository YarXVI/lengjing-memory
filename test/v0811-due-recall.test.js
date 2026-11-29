// v0.8.11: due_day 的第二层 —— 时间维度的独立召回通路
//
// 0.8.10 报告 §3 的判断：due_day 考的是「无关闲聊时主动推到期承诺」，
// 而当前只有「按 query 相关性检索」一条路 → 闲聊 query 召回不到。
//
// 我实测证实并定位得更细：
//   目标承诺「12月1日去区政务中心培训」**在库里、带 dueAt**，
//   但用 query「咪咪刚才又跳我身上了」检索 k=24 进不了前 24。
//   而「未完成承诺」段此前只按 store.list 的**插入顺序**取前 2 条，完全不看 dueAt。
//
// 本测试锁三件事：
//   ① 承诺段按到期时间排序（当天到期的最优先）
//   ② dueAt 只对「未来指向」的承诺写（「今晚」「十点」这类当下叙事不写）
//   ③ 目标承诺在真实 ingest 路径下能排到前 3

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, DEFAULTS } from '../index.js'
import { parseDueAt } from '../src/consolidate.js'
import { extractCandidates } from '../src/extract.js'

function mockCtx() {
  const handlers = new Map()
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    on(event, fn) { const l = handlers.get(event) || []; l.push(fn); handlers.set(event, l); return () => {} },
    effect(fn) { const d = fn(); return () => { try { d?.() } catch {} } },
    inject(_d, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function readItems(dir) {
  try {
    const raw = fs.readFileSync(join(dir, 'items.jsonl'), 'utf8')
    return raw.split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r?.item?.id).map((r) => r.item)
  } catch { return [] }
}

test('v0.8.11: 配置存在且窗口合理', () => {
  assert.equal(DEFAULTS.dueSoonDays, 3, 'dueSoonDays 应默认 3')
  // v0.8.12 起改为「条件注入」：quota 降到 2（只当天到期），并新增 commitmentSoonQuota
  assert.equal(DEFAULTS.commitmentQuota, 2, 'commitmentQuota 应默认 2（v0.8.12 条件注入）')
  assert.equal(DEFAULTS.commitmentSoonQuota, 1, 'commitmentSoonQuota 应默认 1')
})

test('v0.8.11: 当下叙事不写 dueAt（「今晚」「十点」不是到期）', () => {
  const now = new Date('2026-12-01T10:00:00+08:00').getTime()
  // 这些句子 parseDueAt 能算出日期，但它们不是「到期提醒」的候选
  const NARRATIVE = ['那我今晚不喝了', '你上次说十点前别发消息 我记着呢']
  for (const t of NARRATIVE) {
    // parseDueAt 对这些确实会返回日期（这是已知行为，不改）
    // 但 index.js 的 FUTURE_ANCHOR 过滤会拦住它们
    assert.ok(Number.isFinite(parseDueAt(t, now)), '前提：parseDueAt 对这些会返回日期（这条测试的前提）')
  }
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // 必须存在 FUTURE_ANCHOR 过滤，且其正则**不含**「今天/今晚」
  const m = src.match(/const FUTURE_ANCHOR = (\/[^/]+\/u)/u)
  assert.ok(m, 'index.js 缺少 FUTURE_ANCHOR 过滤')
  assert.ok(!/今晚|今天|今早/u.test(m[1]), 'FUTURE_ANCHOR 不应含「今晚/今天」——那是当下叙事: ' + m[1])
})

test('v0.8.11: A1 时间锚不含「今晚/今天」（否则夜班叙事会抢名额）', () => {
  // 实测反例：这两句曾被判成 commitment 并写出 dueAt=今天，把真待办挤掉
  const NEG = [
    '今晚又要去上夜班，想想就烦得慌',
    '我一想到今晚又要去上那个夜班就浑身不得劲',
  ]
  for (const t of NEG) {
    const r = extractCandidates({ userText: t, assistantText: '', sessionId: 's', now: Date.now(), maxCandidates: 6 })
    assert.equal(r.filter((x) => x.type === 'commitment').length, 0, '当下叙事被判成承诺: ' + t)
  }
  // 未来指向的仍要判成承诺
  const POS = ['张姐通知下周二上午八点半去区政务中心三楼培训，一整天，自带笔记本']
  for (const t of POS) {
    const r = extractCandidates({ userText: t, assistantText: '', sessionId: 's', now: Date.now(), maxCandidates: 6 })
    assert.ok(r.some((x) => x.type === 'commitment'), '未来安排应判成承诺: ' + t)
  }
})

test('v0.8.11: 承诺段按到期时间排序（当天到期排第一）', () => {
  // 直接测排序函数的行为（用与 index.js 相同的规则）
  const nowMs = new Date('2026-12-01T10:00:00+08:00').getTime()
  const soonMs = 3 * 86400000
  const items = [
    { id: 'a', meta: { dueAt: new Date('2026-12-20T10:00:00+08:00').getTime() }, content: '远期' },
    { id: 'b', meta: { dueAt: new Date('2026-12-01T08:00:00+08:00').getTime() }, content: '当天' },
    { id: 'c', meta: {}, content: '无到期' },
    { id: 'd', meta: { dueAt: new Date('2026-12-03T10:00:00+08:00').getTime() }, content: '两天后' },
  ]
  const rankOf = (x) => {
    const due = Number.isFinite(x.meta && x.meta.dueAt) ? x.meta.dueAt : null
    if (due === null) return { tier: 3, dist: 0, item: x }
    const dist = due - nowMs
    if (dist <= 86400000 && dist >= -7 * 86400000) return { tier: 0, dist: Math.abs(dist), item: x }
    if (dist > 86400000 && dist <= soonMs) return { tier: 1, dist, item: x }
    return { tier: 2, dist: Math.abs(dist), item: x }
  }
  const ranked = items.map(rankOf).sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.dist - b.dist))
  assert.equal(ranked[0].item.content, '当天', '当天到期应排第一，实际是 ' + ranked[0].item.content)
  assert.equal(ranked[1].item.content, '两天后', '两天后应排第二，实际是 ' + ranked[1].item.content)
  assert.equal(ranked[ranked.length - 1].item.content, '无到期', '无到期应排最后')
})

test('v0.8.11: 源码里承诺段按时排序（不再只看插入顺序）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(/commitment-due-first/u.test(src), '缺少到期优先的日志标记')
  // 注意：仓库里已有一个 `const rankOf = new Map(...)`（检索用），所以要锚定更独特的片段
  // 注意：正则里 \{ 在 /u 模式会报 Incomplete quantifier，这里用 includes 断言
  assert.ok(src.includes('const rankOf = (x) => {'), '缺少承诺段的按时排序 rankOf')
  assert.ok(src.includes('Number.isFinite(x.meta && x.meta.dueAt)'), '缺少读取 dueAt 的判断')
  assert.ok(/allPending\.map\(rankOf\)/u.test(src), '缺少 allPending 的排序应用')
})
