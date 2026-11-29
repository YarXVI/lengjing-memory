// v0.8.12: dedupeItems 倒排剪枝（解决 consolidate 的 O(n²)）
//
// 病灶（实测）：库 1000 → 0.8 秒；2000 → 3.6 秒；4000 → 12.4 秒（接近平方增长）。
// 库 16,000 时单次约 6 分钟 —— 这就是报告里「连续 5 个版本同位置」的 5 分钟长尾。
// 源码自述：dedupeItems 占 consolidateStore 全部耗时的 99.9%。
//
// 数学依据（无损）：
//   J(A,B) ≥ t  ⟹  |A∩B| ≥ t·min(|A|,|B|)
// 只要先按共享 token 数筛出候选簇，剪掉的一定不可能是重复。
//
// 踩过的两个坑（都在这里留成断言）：
//   ① 剪枝必须用 similarity 内部同一个 token 来源（simPartsOf），不能用 tokensOf
//   ② similarity 有「规范化文本相同 → 直接返回 1」这条不看 token 的通路，必须显式纳入候选
//   ③ 候选簇必须按簇下标升序遍历（旧版是「按建簇顺序先到先得」）

import test from 'node:test'
import assert from 'node:assert/strict'
import { dedupeItems, similarity, canonicalText } from '../src/consolidate.js'

// 每条正文必须是**互不相干**的主题，否则会互相判重复（实测第一版就踩了这个坑：
// 「第i条…编号i」之间 token 高度重叠，阈值 0.9 下也被合并，导致 removed 数远超预期）
const TOPICS = ['买菜', '修车', '开会', '打疫苗', '晾衣架', '台虎钳', '桂花树', '浓茶', '旧图纸', '定额']
function items(n, dupPairs) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    out.push({ id: 'm' + i, type: 'semantic', content: TOPICS[i % TOPICS.length] + '这件事是第' + i + '个不同的话题记录', importance: 0.5, confidence: 0.7 })
  }
  for (let k = 0; k < dupPairs; k += 1) {
    const src = out[k]
    out.push({ id: 'dup' + k, type: 'semantic', content: src.content, importance: 0.6, confidence: 0.7 })
  }
  return out
}

test('v0.8.12 dedupe: 完全重复的对必须被合并', () => {
  const list = items(50, 10)
  const r = dedupeItems(list, { threshold: 0.9 })
  assert.equal(r.removed.length, 10, '应合并 10 对完全重复，实际 ' + r.removed.length)
  assert.equal(r.kept.length, 50, '保留 50 条，实际 ' + r.kept.length)
})

test('v0.8.12 dedupe: 「记着呢」vs「我记着了」归一后相同 —— 不能被 token 门槛剪掉', () => {
  // 这一对是剪枝的第一批 bug：两者 canonicalText 都是「记着」，
  // similarity 走「文本相同 → 1」，但 token 集可能不同源。
  const a = { id: 'a', type: 'commitment', content: '记着呢', importance: 0.5, confidence: 0.7 }
  const b = { id: 'b', type: 'commitment', content: '我记着了', importance: 0.6, confidence: 0.7 }
  assert.equal(canonicalText(a.content), canonicalText(b.content), '前提：归一后文本相同')
  assert.equal(similarity(a, b), 1, '前提：similarity 返回 1')
  const r = dedupeItems([a, b], { threshold: 0.9 })
  assert.equal(r.removed.length, 1, '这对必须被合并，实际 removed=' + r.removed.length)
})

test('v0.8.12 dedupe: 不重复的条目不该被误合并', () => {
  const list = [
    { id: 'a', type: 'semantic', content: '用户今天带咪咪去猫舍称体重', importance: 0.5, confidence: 0.7 },
    { id: 'b', type: 'semantic', content: '周末想去郊区的旧货市场逛逛', importance: 0.5, confidence: 0.7 },
    { id: 'c', type: 'semantic', content: '家里路由器放在书桌右上角', importance: 0.5, confidence: 0.7 },
  ]
  const r = dedupeItems(list, { threshold: 0.9 })
  assert.equal(r.removed.length, 0, '不相关条目被误合并了: ' + JSON.stringify(r.removed))
})

test('v0.8.12 dedupe: 大规模下仍有合并能力（不是把相似度也剪没了）', () => {
  const list = items(500, 30)
  const r = dedupeItems(list, { threshold: 0.9 })
  assert.equal(r.removed.length, 30, '500 条规模下应合并 30 对，实际 ' + r.removed.length)
})

test('v0.8.12 dedupe: 源码里有剪枝且带升序遍历（防回退）', async () => {
  const fsmod = await import('node:fs')
  const src = fsmod.readFileSync(new URL('../src/consolidate.js', import.meta.url), 'utf8')
  assert.ok(src.includes('tokenIndex'), '缺少 token 倒排')
  assert.ok(src.includes('textIndex'), '缺少文本相等通路的索引')
  assert.ok(src.includes('orderedIdx'), '缺少候选簇的升序遍历')
  assert.ok(src.includes('simPartsOf(item)'), '剪枝必须用与 similarity 同源的 simPartsOf')
})
