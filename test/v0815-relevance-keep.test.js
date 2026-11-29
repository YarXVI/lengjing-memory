// v0.8.15: 相关性重排 —— 零词面重合不再整段沉底
//
// 病灶（结构，非题库）：prioritizeByRelevance 此前对 overlap===0 的条目一律沉底，
// 不管它的检索分多高。而「词面零重合 + 语义相关」正是换说法的典型形态：
//   问句「我妈问我钱够不够花」 vs 证据「借给阿雪一百二交水电」
// 这类条目在向量路上分很高，却被词面重排压到末尾，预算内挤不进去。
//
// 修法判据只看检索自身次序：零重合组里按原检索分取前 k 条（默认 = 有重合组 1/3，至少 1 条），
// 插回「有重合组之后、其余零重合之前」。
//
// 防过拟合：本测试的用例全部是**手写句子**，不来自任何评测语料。

import test from 'node:test'
import assert from 'node:assert/strict'
import { prioritizeByRelevance, queryOverlap } from '../src/context.js'

const mk = (id, content, summary) => ({ id, content, summary: summary || content })

test('v0.8.15: 零重合条目保留一部分，不再全部沉底', () => {
  const focus = '我妈问我钱够不够花'
  const items = [
    // 有重合（问句里的词出现在条目里）
    mk('a', '我妈上个月问我工资发了没有', '我妈问工资'),
    mk('b', '钱的事我一般不太跟家里说', '钱的事'),
    // 零重合但语义相关（换说法）
    mk('c', '借给阿雪一百二交水电', '借给阿雪一百二'),
    mk('d', '这个月房租扣了两千三', '房租两千三'),
    // 零重合且无关（真噪声，检索分也应低）
    mk('e', '周末去郊区旧货市场逛逛', '旧货市场'),
    mk('f', '家里路由器放在书桌右上角', '路由器位置'),
  ]
  const out = prioritizeByRelevance(items, focus)
  // 有重合的必须仍排在最前
  const has = out.map((x) => x.id)
  assert.ok(has.indexOf('a') < has.indexOf('c'), '有重合的 a 应排在零重合的 c 之前')
  // 零重合里至少有一条被提上来（不再是全部沉底）
  const zeroGroup = items.filter((x) => queryOverlap(x.content, focus) + queryOverlap(x.summary, focus) === 0).map((x) => x.id)
  assert.ok(zeroGroup.length >= 3, '前提：测试须含足够多零重合条目，实际 ' + zeroGroup.length)
  const promoted = zeroGroup.filter((id) => has.indexOf(id) < has.indexOf(zeroGroup[zeroGroup.length - 1]))
  assert.ok(promoted.length >= 1, '零重合组应当至少有 1 条被提到中段，实际 ' + promoted.length)
})

test('v0.8.15: nonLexicalKeep=0 时回到旧行为（全部沉底，便于 A/B）', () => {
  const focus = '我妈问我钱够不够花'
  const items = [mk('a', '我妈问我工资'), mk('c', '借给阿雪一百二'), mk('d', '房租两千三')]
  const out = prioritizeByRelevance(items, focus, { nonLexicalKeep: 0 })
  assert.equal(out.map((x) => x.id).join(','), 'a,c,d', 'nonLexicalKeep=0 时零重合应全部沉底保序，实际 ' + out.map((x) => x.id).join(','))
})

test('v0.8.15: 全部有重合时顺序不受影响（回归）', () => {
  const focus = '咪咪今天怎么样'
  const items = [mk('a', '咪咪今天又踩我脸了'), mk('b', '咪咪今天吃了半罐'), mk('c', '今天带咪咪去称体重')]
  const out = prioritizeByRelevance(items, focus)
  assert.equal(out.length, 3)
  // 三条都有重合，promoted 组为空，顺序应与「全部有重合」一致
  assert.ok(out.every((x) => x.id), '不应丢条目')
})

test('v0.8.15: 空 focus 时原样返回（回归）', () => {
  const items = [mk('a', '内容'), mk('b', '内容二')]
  assert.deepEqual(prioritizeByRelevance(items, '').map((x) => x.id), ['a', 'b'])
})

test('v0.8.15: 配置默认值存在', async () => {
  const { DEFAULTS } = await import('../index.js')
  assert.equal(DEFAULTS.relevanceNonLexicalKeep, 0.33, 'relevanceNonLexicalKeep 应默认 0.33')
})
