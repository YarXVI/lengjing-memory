import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCandidates, probeRules } from '../src/extract.js'
import { prioritizeByRelevance, queryOverlap } from '../src/context.js'

const NOW = 1790000000000

test('v0.6.7 extract: 数值型事实（年龄/金额/数量）不再被整句丢弃', () => {
  for (const text of ['我今年24岁', '房租两千三', '工资一万二', '押金五千', '我上个月花了八千块换了个新手机']) {
    // 「有没有抽到」是真正的契约；具体由哪条规则命中不固定（年龄类句子可能先命中 age_fact）。
    const out = extractCandidates({ userText: text, now: NOW, maxCandidates: 6 })
    assert.ok(out.length >= 1, '应至少产出 1 条候选: ' + text)
  }
  // 这几句原本没有任何规则覆盖，必须由新增的 numeric_fact 兜住。
  for (const text of ['房租两千三', '工资一万二', '押金五千', '我上个月花了八千块换了个新手机']) {
    const rows = probeRules(text)
    assert.ok(rows.some((row) => row.rule === 'numeric_fact'), '应命中 numeric_fact: ' + text)
  }
})

test('v0.6.7 extract: 状态型事实（完成/未完成/仍由谁保管）有明确 planState', () => {
  const done = extractCandidates({ userText: '清单今天交齐了，6月29号夜里发过去', now: NOW, maxCandidates: 6 })
  assert.ok(done.length >= 1, '完成句应入库')
  const pending = extractCandidates({ userText: '清单还没交齐，拖着呢', now: NOW, maxCandidates: 6 })
  const planRow = pending.find((item) => item.meta?.planState)
  assert.equal(planRow?.meta?.planState, 'pending', '未完成句要带 planState=pending')
  const held = extractCandidates({ userText: '钥匙交接清单上写的是还由我保管，可他那边说已经还了', now: NOW, maxCandidates: 6 })
  assert.ok(held.some((item) => item.meta?.planState || item.meta?.progress), '仍由谁保管属于状态')
})

test('v0.6.7 extract: 数值规则不误抽纯时间句与疑问句', () => {
  for (const text of ['今天两点了还没睡', '我今年多大了？', '现在几点？']) {
    const rows = probeRules(text)
    assert.ok(!rows.some((row) => row.rule === 'numeric_fact'), '不应命中 numeric_fact: ' + text)
  }
})

test('v0.6.7 context: queryOverlap 用字符二元组计重合', () => {
  assert.ok(queryOverlap('我爸腰不好，久坐得垫个小枕头', '我爸明天要坐很久') > 0)
  assert.equal(queryOverlap('今晚九点下班', '香菜'), 0)
})

test('v0.6.7 context: 相关性重排只改顺序、不删除任何条目', () => {
  const items = [
    { id: 'noise', content: '今晚九点下班', summary: '' },
    { id: 'hit', content: '我爸腰不好，久坐得垫个小枕头', summary: '' },
    { id: 'other', content: '周末去爬山', summary: '' },
  ]
  const ordered = prioritizeByRelevance(items, '我爸明天要坐很久，注意什么')
  assert.equal(ordered.length, items.length, '条数必须不变（不删除）')
  assert.equal(ordered[0].id, 'hit', '有重合的行排在最前')
})

test('v0.6.7 context: 没有问句时原样返回', () => {
  const items = [{ id: 'a', content: 'x' }, { id: 'b', content: 'y' }]
  assert.deepEqual(prioritizeByRelevance(items, ''), items)
})