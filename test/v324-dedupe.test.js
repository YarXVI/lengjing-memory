import test from 'node:test'
import assert from 'node:assert/strict'
import { dedupeBySemantic, DEDUPE_DEFAULTS } from '../src/dedupe.js'

const mk = (id, vec) => ({ id, content: 'c' + id, meta: { embedding: vec } })
// 三个向量：A 与 B 几乎同向，C 与之正交
const A = [1, 0, 0, 0]
const B = [0.99, 0.05, 0, 0]
const C = [0, 1, 0, 0]

test('dedupe: 阈值内的近重复被去掉，保留首个', () => {
  const items = [mk('a', A), mk('b', B), mk('c', C)]
  const r = dedupeBySemantic(items, { threshold: 0.9 })
  assert.equal(r.kept.length, 2, 'A 与 B 相似度 >0.9，B 应被丢')
  assert.deepEqual(r.kept.map((x) => x.id), ['a', 'c'])
  assert.deepEqual(r.dropped.map((x) => x.id), ['b'])
})

test('dedupe: 阈值高时不丢', () => {
  const items = [mk('a', A), mk('b', B), mk('c', C)]
  const r = dedupeBySemantic(items, { threshold: 0.999 })
  assert.equal(r.kept.length, 3)
  assert.equal(r.stats.dropped, 0)
})

test('dedupe: 阈值被钳在 [0.5, 0.999]', () => {
  const items = [mk('a', A), mk('b', C)]
  const low = dedupeBySemantic(items, { threshold: 0.1 })
  assert.equal(low.stats.threshold, 0.5, '阈值下限 0.5')
  const high = dedupeBySemantic(items, { threshold: 5 })
  assert.equal(high.stats.threshold, 0.999, '阈值上限 0.999')
})

test('dedupe: 无向量的条目默认保留（不参与比较）', () => {
  const items = [mk('a', A), { id: 'nv', content: 'no vector' }, mk('b', B)]
  const r = dedupeBySemantic(items, { threshold: 0.9 })
  assert.equal(r.kept.length, 2, 'a 与 nv 保留，b 被去重')
  assert.ok(r.kept.some((x) => x.id === 'nv'))
})

test('dedupe: requireVector=true 时无向量的被丢', () => {
  const items = [mk('a', A), { id: 'nv', content: 'no vector' }]
  const r = dedupeBySemantic(items, { threshold: 0.9, requireVector: true })
  assert.equal(r.kept.length, 1)
  assert.ok(r.dropped.some((x) => x.id === 'nv'))
})

test('dedupe: 保持输入顺序（相关性降序）', () => {
  const items = [mk('z', [1, 0, 0]), mk('y', [0, 1, 0]), mk('x', [0, 0, 1])]
  const r = dedupeBySemantic(items, { threshold: 0.9 })
  assert.deepEqual(r.kept.map((x) => x.id), ['z', 'y', 'x'])
})

test('dedupe: maxKeep 生效', () => {
  const items = [mk('z', [1, 0, 0]), mk('y', [0, 1, 0]), mk('x', [0, 0, 1])]
  const r = dedupeBySemantic(items, { threshold: 0.9, maxKeep: 2 })
  assert.equal(r.kept.length, 2)
})

test('dedupe: 空输入与单条不出错', () => {
  assert.equal(dedupeBySemantic([]).kept.length, 0)
  assert.equal(dedupeBySemantic([mk('a', A)]).kept.length, 1)
  assert.equal(dedupeBySemantic(null).kept.length, 0)
})

test('dedupe: 默认阈值是 0.75（按 bge-small 实测校准）', () => {
  assert.equal(DEDUPE_DEFAULTS.threshold, 0.75)
})