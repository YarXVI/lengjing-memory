// v0.9.0 P4: retrieval-cache —— 检索结果缓存
//
// 为什么 key 必须含 identity：
//   若只按 query 缓存，A 用户的检索结果会被 B 用户命中 —— 这是**跨用户泄露通道**。
//   评测是单用户看看不出问题，但这是设计红线。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRetrievalCache, CACHE_DEFAULTS } from '../src/retrieval-cache.js'

test('v0.9.0 cache: 同 query + 同身份命中，返回同一对象', () => {
  const c = createRetrievalCache()
  c.set('q1', 's1', { items: ['a'] })
  assert.deepEqual(c.get('q1', 's1'), { items: ['a'] })
  assert.deepEqual(c.stats().hits, 1)
})

test('v0.9.0 cache: 同 query + **不同身份**不命中（跨用户隔离）', () => {
  const c = createRetrievalCache()
  c.set('q1', 'userA', { items: ['A 的私有记忆'] })
  assert.equal(c.get('q1', 'userB'), undefined, '不同身份绝不能命中同一 query 的缓存')
})

test('v0.9.0 cache: 空白归一化（多个空格视作一个）', () => {
  const c = createRetrievalCache()
  c.set('a   b', 's1', 'v')
  assert.equal(c.get('a b', 's1'), 'v')
})

test('v0.9.0 cache: TTL 到期后不命中', () => {
  let t = 1000
  const c = createRetrievalCache({ ttlMs: 500, now: () => t })
  c.set('q', 's1', 'v')
  t = 1400
  assert.equal(c.get('q', 's1'), 'v', '未到期应命中')
  t = 1600
  assert.equal(c.get('q', 's1'), undefined, '到期后不应命中')
})

test('v0.9.0 cache: LRU 超容量淘汰最旧', () => {
  const c = createRetrievalCache({ maxEntries: 2 })
  c.set('a', 's1', 1)
  c.set('b', 's1', 2)
  c.set('c', 's1', 3)
  assert.equal(c.size(), 2, '应保持 maxEntries=2')
  assert.equal(c.get('a', 's1'), undefined, 'a 应被淘汰')
  assert.equal(c.get('c', 's1'), 3, 'c 应在')
})

test('v0.9.0 cache: 命中会把条目搬到队尾（LRU 语义）', () => {
  const c = createRetrievalCache({ maxEntries: 2 })
  c.set('a', 's1', 1)
  c.set('b', 's1', 2)
  c.get('a', 's1')      // a 变成最近使用
  c.set('c', 's1', 3)   // 应淘汰 b 而不是 a
  assert.equal(c.get('a', 's1'), 1, 'a 刚被访问，不该被淘汰')
  assert.equal(c.get('b', 's1'), undefined, 'b 应被淘汰')
})

test('v0.9.0 cache: invalidate(身份) 只清该身份的条目', () => {
  const c = createRetrievalCache()
  c.set('q1', 'userA', 1)
  c.set('q1', 'userB', 2)
  c.invalidate('userA')
  assert.equal(c.get('q1', 'userA'), undefined, 'A 的应被清')
  assert.equal(c.get('q1', 'userB'), 2, 'B 的不受影响')
})

test('v0.9.0 cache: 默认参数（1000 条 / 10 分钟）', () => {
  assert.equal(CACHE_DEFAULTS.maxEntries, 1000)
  assert.equal(CACHE_DEFAULTS.ttlMs, 10 * 60 * 1000)
})
