// v0.9.0 P4: query-rewrite —— 多轮指代/省略改写（规则版）
//
// 病灶：真实对话里大量 query 是「那次会议呢？」「它修好了吗？」这类指代/省略，
// 直接拿去检索必然召回为零。这是最大的召回漏项之一。
//
// ✅ 评测环境现在可以生效（2026-11-28 更正）：桥的 deriveMessages() 已返回
//  [...最近 N 轮, 当前这一句]（adapters/bridge.mjs 的 renderBlock），
//  bench22/lengjing.py 每题传 recent（BENCH22_RECENT_N 默认 6）。
//  仅在 recent 为空或宿主不提供 deriveMessages 时退化。
//  本测试验证的是**规则本身**正确，不是评测收益。

import test from 'node:test'
import assert from 'assert/strict'
import { rewriteQuery } from '../src/query-rewrite.js'

test('v0.9.0 rewrite: 无指代时不改写', () => {
  const r = rewriteQuery('18号的会议是几点', ['我下周要去成都出差'])
  assert.equal(r.changed, false)
  assert.equal(r.rewritten, '18号的会议是几点')
  assert.equal(r.reason, 'no-anaphora')
})

test('v0.9.0 rewrite: 「那次会议呢？」用上轮实体改写', () => {
  const r = rewriteQuery('那次会议呢？', ['下周三有个项目会议要开'])
  assert.equal(r.changed, true, '应改写，实际 ' + JSON.stringify(r))
  assert.ok(r.rewritten.includes('项目'), '应带上上轮的实体，实际: ' + r.rewritten)
})

test('v0.9.0 rewrite: 「那个」指代替换为实体', () => {
  const r = rewriteQuery('那个东西修好了吗', ['我的自行车坏了拿去修了'])
  assert.equal(r.changed, true)
  assert.ok(!r.rewritten.includes('那个'), '指代词应被替换，实际: ' + r.rewritten)
})

test('v0.9.0 rewrite: 无历史时原样返回（不猜）', () => {
  const r = rewriteQuery('那次会议呢？', [])
  assert.equal(r.changed, false)
  assert.equal(r.reason, 'no-history')
})

test('v0.9.0 rewrite: 历史里没有实体时原样返回', () => {
  const r = rewriteQuery('那次怎么样', ['哈哈哈', '好吧'])
  assert.equal(r.changed, false)
})

test('v0.9.0 rewrite: 空 query 返回空', () => {
  const r = rewriteQuery('', ['a'])
  assert.equal(r.rewritten, '')
  assert.equal(r.reason, 'empty')
})

test('v0.9.0 rewrite: lookback 限制只看最近 N 条', () => {
  const r = rewriteQuery('那次会议呢', ['很久以前：下周三项目会议', '无关的寒暄', '无关的寒暄2'], { lookback: 1 })
  assert.equal(r.changed, false, 'lookback=1 时不该看到最老那条')
})
