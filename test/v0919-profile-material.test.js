// v0.9.2 画像材料选取 —— 补「最老的永远优先」这个缺陷的回归测试。
//
// 病灶（实测，M01 全库）：profile 338 条 / commitment 351 条，旧写法是
//   profileLike.slice(0, 200) / commitments.slice(0, 100)
// 而 store.list() 的顺序 = Map 插入序 = **最早的在前**，所以永远只喂最老的 200/100 条。
// profile 第 200 条的时间点是 2026-12-10，而全库跨到 2027-02-27 ——
// **最后一个半月的材料一条都进不去画像**。再叠加末尾 slice(0, 12000) 硬截断，
// 结果就是画像永远反映库的前半段，越到后期越失真（与「定期刷新让档案跟上现状」的目的相反）。

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from '../src/profile-gen.js'

const { buildMaterial } = pg

const DAY = 86400000
const item = (id, daysAgo, text, type = 'profile') => ({
  id, type, content: text, summary: text,
  createdAt: Date.now() - daysAgo * DAY, status: 'active', meta: {},
})

test('v0.9.2 画像材料: 超上限时保留**最新**的条目，不是最早的', () => {
  const items = []
  // 400 条旧条目，越靠前越老（模拟 store.list 的插入序）
  for (let i = 0; i < 400; i += 1) items.push(item('old' + i, 400 - i, '旧信息第' + i + '条' + '填'.repeat(20)))
  // 一条最新的、内容独特的事实
  items.push(item('newest', 0, '最新事实：我在街道办上班'))

  const material = buildMaterial(items)
  assert.ok(material.includes('街道办上班'), '超上限时最新事实必须进材料（旧实现会把它砍掉）')
  // 材料里出现的第一条应当是新的
  const firstLine = material.split('\n').find((x) => x.startsWith('- '))
  assert.ok(firstLine && firstLine.includes('街道办上班'), '材料应按新到旧排列，实际第一行：' + firstLine)
})

test('v0.9.2 画像材料: 结果与输入顺序无关（不依赖 store.list 的插入序）', () => {
  const items = []
  for (let i = 0; i < 400; i += 1) items.push(item('old' + i, 400 - i, '旧信息第' + i + '条' + '填'.repeat(20)))
  items.push(item('newest', 0, '最新事实：我在街道办上班'))

  const a = buildMaterial(items)
  const b = buildMaterial(items.slice().reverse())
  assert.equal(a, b, '同一批条目、不同输入顺序，材料必须一致（否则取决于库的内部顺序）')
})

test('v0.9.2 画像材料: 自动画像本身不得作为材料（防自我强化闭环）', () => {
  const items = [
    item('real1', 10, '真实条目：我喜欢喝美式咖啡'),
    { ...item('auto', 1, '职业：蛋糕店学徒'), meta: { autoProfile: true } },
  ]
  const material = buildMaterial(items)
  assert.ok(material.includes('美式咖啡'), '真实条目应在材料里')
  assert.ok(!material.includes('蛋糕店学徒'), '自动画像不得被当材料回喂（会形成自我强化闭环）')
})

test('v0.9.2 画像材料: 纯金额行仍被过滤（既有语义不变）', () => {
  const items = [
    item('money', 5, '五十块'),
    item('real', 10, '真实条目：我养了只猫叫咪咪'),
  ]
  const material = buildMaterial(items)
  assert.ok(material.includes('咪咪'))
  assert.ok(!material.includes('五十块'), '纯金额行应被过滤')
})
