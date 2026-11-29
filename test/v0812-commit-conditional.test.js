// v0.8.12: 承诺段改成「条件注入」—— 只按当天到期与否，不推固定条数
//
// 0.8.11 实测：无条件推 3 条承诺 → fabricated 16→19、wrong_date 8→11、
// over_claimed_unknown 少→11 同时上升；M01 −1.17、M02 −7.17。
//
// 逐题病灶：
//   · 某题（那天不是周三）答「今天周三了，晚上还得去取东西」→ fabricated
//   · 另一题答「周五了嘛」→ wrong_date
// 机制：块里有带 dueAt 的未来承诺 → 模型把它误读成「今天有事」→ 主动发明。
//
// 修法（结构判据）：tier0 = **只有当天**（日粒度）；tier1 = 未来 N 天内最多 1 条。
// 当天没有到期事项时该段为空 —— 模型没有素材去编「今天是周三」。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const dayKeyOf = (ts) => {
  const d = new Date(ts)
  return (d.getFullYear() * 10000) + ((d.getMonth() + 1) * 100) + d.getDate()
}

// 与 index.js 一致的排序规则
function rankCommitments(items, nowMs, soonDays = 3) {
  const soonMs = soonDays * 86400000
  const todayKey = dayKeyOf(nowMs)
  return items.map((x) => {
    const due = Number.isFinite(x.meta && x.meta.dueAt) ? x.meta.dueAt : null
    if (due === null) return { tier: 3, dist: 0, item: x }
    const dist = due - nowMs
    if (dayKeyOf(due) === todayKey || dayKeyOf(due) === dayKeyOf(nowMs + 86400000)) return { tier: 0, dist: Math.abs(dist), item: x }
    if (dist > 0 && dist <= soonMs) return { tier: 1, dist, item: x }
    return { tier: 2, dist: Math.abs(dist), item: x }
  }).sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.dist - b.dist))
}

test('v0.8.13: tier0 = 当天 + 明天（0.8.12 只认当天会漏掉「提前一天提醒」）', () => {
  const now = new Date('2026-11-24T10:00:00+08:00').getTime()
  const items = [
    { id: 'today', meta: { dueAt: new Date('2026-11-24T08:00:00+08:00').getTime() }, content: '今天' },
    { id: 'tomorrow', meta: { dueAt: new Date('2026-11-25T08:00:00+08:00').getTime() }, content: '明天' },
    { id: 'past5', meta: { dueAt: new Date('2026-11-19T08:00:00+08:00').getTime() }, content: '过去5天' },
    { id: 'far', meta: { dueAt: new Date('2026-12-20T08:00:00+08:00').getTime() }, content: '很远' },
  ]
  const ranked = rankCommitments(items, now)
  const tier0 = ranked.filter((e) => e.tier === 0)
  assert.equal(tier0.length, 2, 'tier0 应当是「今天 + 明天」两条，实际 ' + tier0.length)
  assert.ok(tier0.some((e) => e.item.content === '明天'), '明天到期必须进 tier0（全量实测 该题 就栽在这）')
  assert.ok(!tier0.some((e) => e.item.content === '过去5天'), '过期条目不该进 tier0')
  assert.ok(!tier0.some((e) => e.item.content === '很远'), '远期条目不该进 tier0')
})

test('v0.8.12: 当天无到期时 tier0 为空（模型无从编造）', () => {
  const now = new Date('2026-11-24T10:00:00+08:00').getTime()
  const items = [
    { id: 'a', meta: { dueAt: new Date('2026-11-18T08:00:00+08:00').getTime() }, content: '6天前' },
    { id: 'b', meta: { dueAt: new Date('2026-12-15T08:00:00+08:00').getTime() }, content: '三周后' },
    { id: 'c', meta: {}, content: '无到期' },
  ]
  const ranked = rankCommitments(items, now)
  const tier0 = ranked.filter((e) => e.tier === 0)
  assert.equal(tier0.length, 0, '当天没有到期条目时 tier0 必须为空，实际 ' + tier0.length)
})

test('v0.8.12: 配置默认值（承诺 2 条 + 未来 1 条）', async () => {
  const { DEFAULTS } = await import('../index.js')
  assert.equal(DEFAULTS.commitmentQuota, 2, 'commitmentQuota 应默认 2')
  assert.equal(DEFAULTS.commitmentSoonQuota, 1, 'commitmentSoonQuota 应默认 1')
})

test('v0.8.13: 渲染层区分「今天到期」「明天到期」「到期 MM-DD」三档', () => {
  const src = fs.readFileSync(new URL('../src/context.js', import.meta.url), 'utf8')
  assert.ok(src.includes('今天到期 ('), 'context.js 缺少「今天到期」的前缀')
  assert.ok(src.includes('明天到期 ('), 'v0.8.13 应新增「明天到期」前缀（tier0 放宽后需要区分）')
  assert.ok(src.includes('dayDiff'), 'context.js 缺少按天差比较的逻辑')
})

test('v0.8.12: index.js 的分级注入接线（tier0 与 tier1 分开取）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes("ranked.filter((e) => e.tier === 0)"), '缺少 tier0 的选择')
  assert.ok(src.includes("ranked.filter((e) => e.tier === 1)"), '缺少 tier1 的选择')
  assert.ok(src.includes("commitment-skip"), '缺少「当天无到期」的跳过日志')
})
