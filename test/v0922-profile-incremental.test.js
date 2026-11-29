// v0.9.3 画像增量修订 —— 「以旧画像为基线做增删改」而不是每次从零重写。
//
// 病灶（实测 60 题抽测，11 次刷新）：从零重写每一轮都会重新做一次取舍，结论漂移：
//   居住：独居 → 与阿雪同住 → 与阿雪合租 → 独居
//   职业：蛋糕店学徒 → 街道办上班 → 文员
//   家人：姥姥耳背 → 父亲腰不好/母亲爱夸人 → 姐姐是护士
// 同一份库，只是每次材料取舍不同。早期事实（职业起点、家人、长期关系）被近期琐事挤掉。
//
// 修法：把上一版画像作为【已有画像】基线 + 只喂 since 之后的新增条目，让模型做增删改。
// 注意它与「把旧画像当材料回喂」的区别：
//   · 当材料 → 自我强化闭环（模型复述自己的输出）——已由 buildMaterial 排除 autoProfile 修掉；
//   · 当基线 → 待修订的草稿，prompt 里明确标注，材料只含新证据。

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from '../src/profile-gen.js'

const { buildMaterial } = pg
const DAY = 86400000
const item = (id, daysAgo, text, type = 'profile') => ({
  id, type, content: text, summary: text,
  createdAt: Date.now() - daysAgo * DAY, status: 'active', meta: {},
})

test('v0.9.3 增量修订: 给了 since 就只喂新增条目，不再喂全库', () => {
  const now = Date.now()
  const items = [
    item('old1', 30, '旧条目：我在蛋糕店当学徒'),
    item('old2', 20, '旧条目：我独居'),
    item('new1', 2, '新条目：我换到街道办上班了'),
  ]
  const since = now - 7 * DAY
  const material = buildMaterial(items, { since })
  assert.ok(material.includes('街道办上班'), '新增条目必须在材料里')
  assert.ok(!material.includes('蛋糕店当学徒'), '旧条目不得再进材料（它们已在基线画像里）')
  assert.ok(!material.includes('我独居'), '旧条目不得再进材料')
})

test('v0.9.3 增量修订: 增量模式按时间正序（修订需要因果顺序）', () => {
  const now = Date.now()
  const items = [
    item('a', 5, '先发生的：我辞职了'),
    item('b', 3, '后发生的：我入职街道办'),
  ]
  const material = buildMaterial(items, { since: now - 10 * DAY })
  const iResign = material.indexOf('我辞职了')
  const iJoin = material.indexOf('我入职街道办')
  assert.ok(iResign >= 0 && iJoin >= 0)
  assert.ok(iResign < iJoin, '增量模式应按时间正序（先辞职后入职），实际顺序反了')
})

test('v0.9.3 增量修订: 全量模式（首次生成）仍是新的优先', () => {
  const now = Date.now()
  const items = []
  for (let i = 0; i < 400; i += 1) items.push(item('o' + i, 400 - i, '旧信息' + i + '填'.repeat(20)))
  const material = buildMaterial(items)
  const firstLine = material.split('\n').find((x) => x.startsWith('- '))
  assert.ok(firstLine && firstLine.includes('旧信息399'), '首次生成时应新的优先，实际第一行：' + firstLine)
})

test('v0.9.3 增量修订: 基线不进材料，只在 prompt 的【已有画像】段', async () => {
  // 结构性判据：baseline 必须落在「【已有画像】」与「【新增条目】」两个标题**之间**，
  // 而不是把 baseline 塞进 items 交给 buildMaterial，也不是拼到【新增条目】之后。
  //
  // 这里踩过一个真 bug：最初写成 REVISE_PROMPT（末尾含两个标题）+ baseline + material，
  // 结果基线被塞进「【新增条目】」标题之后 —— 段义反了，且第一条断言（材料里不得含旧画像）变红。
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../src/profile-gen.js', import.meta.url), 'utf8')
  assert.match(src, /'【已有画像】\\n\\n' \+ baseline\.join/, '基线必须紧跟在【已有画像】标题之后')
  assert.match(src, /'\\n\\n【新增条目】\\n\\n' \+ material/, '材料必须紧跟在【新增条目】标题之后')
  assert.match(src, /const revising = baseline\.length > 0/, '有基线才走修订模式')
  assert.ok(!/buildMaterial\(.*baseline/.test(src), '基线不得作为材料交给 buildMaterial（那会变成自我强化闭环）')
})

test('v0.9.3 增量修订: 材料里仍然不得含自动画像条目', () => {
  const now = Date.now()
  const items = [
    { ...item('auto', 1, '职业：旧的自动画像'), meta: { autoProfile: true } },
    item('real', 2, '真实新条目：我搬到新家了'),
  ]
  const material = buildMaterial(items, { since: now - 10 * DAY })
  assert.ok(material.includes('搬到新家'))
  assert.ok(!material.includes('旧的自动画像'), '自动画像不得混进材料')
})
