// v0.9.5 一次性约定过滤 —— 代码侧兜底，不依赖模型遵守 14 条 prompt 规则。
//
// 病灶（实测，v0.9.4 的模型输出）：「长期约定」那行堆了 13 条，全是
//   「27号前请吃麻辣烫一人三十左右」「下周二替小周值半天」「月底前发咪咪照片」
// 这种带明确截止日的一次性安排。prompt 里写了「只写反复出现的约定」，模型不遵守；
// 加了「已过期」栏之后更糟 —— 模型有了兜底箱，更不愿丢东西。
//
// 修法：取材料时就过滤掉带具体日期的 commitment（确定性），prompt 同步强化（规则 11）。
// 实测：全库 351 条 commitment，其中 115 条带具体日期，过滤后不再进材料。

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from '../src/profile-gen.js'

const { buildMaterial } = pg
const NL = String.fromCharCode(10)
const base = (id, text, extra = {}) => ({
  id, type: 'commitment', content: text, summary: text,
  createdAt: Date.now() - 10 * 86400000, status: 'active', meta: {}, ...extra,
})

test('v0.9.5 一次性约定: 带到期/事件标签的承诺不进材料', () => {
  const items = [
    base('one', '27号前请小周吃麻辣烫，一人三十左右 〔到期 2026-11-27〕'),
    base('two', '下周二替小周值半天 〔→ 11-04 08:00；事件 11-04 周二〕'),
    base('long', '每周日早上和父亲吃饭'),
  ]
  const material = buildMaterial(items)
  assert.ok(!material.includes('麻辣烫'), '带到期标签的一次性请客不得进材料')
  assert.ok(!material.includes('替小周值半天'), '带事件标签的一次性代班不得进材料')
  assert.ok(material.includes('每周日早上和父亲吃饭'), '反复出现的约定要保留')
})

test('v0.9.5 一次性约定: meta.dueAt / eventAt 是数字的也过滤', () => {
  const items = [
    base('a', '月底前把照片发过去', { meta: { dueAt: Date.now() + 86400000 } }),
    base('b', '这周六去古镇赶集', { meta: { eventAt: Date.now() + 3 * 86400000 } }),
    base('c', '每天吃降压药'),
  ]
  const material = buildMaterial(items)
  assert.ok(!material.includes('把照片发过去'), 'meta.dueAt 有值的一次性安排应被过滤')
  assert.ok(!material.includes('去古镇赶集'), 'meta.eventAt 有值的一次性事件应被过滤')
  assert.ok(material.includes('每天吃降压药'), '反复出现的习惯要保留')
})

test('v0.9.5 一次性约定: 正文里出现 YYYY-MM-DD 的也过滤', () => {
  const items = [
    base('a', '2027-01-29 王姐侄子婚礼凑份子一百'),
    base('b', '每月给父母打两千'),
  ]
  const material = buildMaterial(items)
  assert.ok(!material.includes('王姐侄子婚礼'), '带具体年月日的一次性事件应被过滤')
  assert.ok(material.includes('每月给父母打两千'), '反复约定要保留')
})

test('v0.9.5 一次性约定: prompt 必须给出「可写 / 绝对不能写」的具体例子', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../src/profile-gen.js', import.meta.url), 'utf8')
  assert.match(src, /是不是每隔一段时间就会发生/, 'prompt 应给出可操作的判断标准')
  assert.match(src, /❌ 绝对不能写/, 'prompt 应有反例清单')
  assert.match(src, /带「27号\/下周二\/月底前/, 'prompt 应给出具体的时间词判据')
  assert.match(src, /不是垃圾桶/, 'prompt 应明确已过期栏不是垃圾桶')
})
