// v0.9.4 已过期栏 —— 「删掉」改成「移入已过期」，正文精简但历史可追溯。
//
// 病灶（实测）：v0.9.3 的增量修订写成「不要因为内容久远而删」，结果模型只增不减：
//   画像段字符数 471 → 953（+102%），「其他人物」涨到 14 个（上限 6）、「长期约定」9 条。
//   prompt 里明明写了上限，但「保留旧行」的指令压过了「控制长度」，模型完全没做压缩。
//   后果：M01 A 从 46.38 掉到 46.15，D_daily 63.64 → 53.03。
//
// 现在：正文严格压缩（超限必须删），被删的内容移入「已过期」栏；
// 已过期栏只落库不渲染（否则等于没删），但会作为下一轮修订的基线一起给模型。

import test from 'node:test'
import assert from 'node:assert/strict'
import pg from '../src/profile-gen.js'

const { parseProfile } = pg
const NL = String.fromCharCode(10)

test('v0.9.4 已过期栏: parseProfile 把正文与「已过期：」行分开', () => {
  const text = [
    '职业：街道办上班',
    '居住：独居',
    '已过期：职业 = 蛋糕店学徒（已被街道办取代）',
    '已过期：其他人物 = 老同事小王（已调走）',
  ].join(NL)
  const r = parseProfile(text)
  assert.deepEqual(r.lines, ['职业：街道办上班', '居住：独居'], '正文只含未过期行')
  assert.equal(r.expired.length, 2, '已过期行应被单独收集')
  assert.ok(r.expired[0].startsWith('已过期：'), '已过期行保留原前缀')
})

test('v0.9.4 已过期栏: 正文里不得混入已过期内容（否则等于没删）', () => {
  const text = '职业：街道办上班' + NL + '已过期：职业 = 蛋糕店学徒'
  const r = parseProfile(text)
  assert.ok(!r.lines.some((x) => x.includes('蛋糕店学徒')), '已过期内容不得出现在正文')
  assert.ok(r.expired.some((x) => x.includes('蛋糕店学徒')), '但它必须被保留在已过期栏')
})

test('v0.9.4 已过期栏: 模型写成半角冒号或带列表符也要认', () => {
  const text = [
    '- 职业：街道办上班',
    '- 已过期: 居住 = 老房子（已搬走）',
  ].join(NL)
  const r = parseProfile(text)
  assert.deepEqual(r.lines, ['职业：街道办上班'], '列表符应被剥掉')
  assert.equal(r.expired.length, 1, '半角冒号的已过期行也要认出')
})

test('v0.9.4 已过期栏: 修订 prompt 必须要求「移入已过期」而不是「直接删除」', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../src/profile-gen.js', import.meta.url), 'utf8')
  assert.match(src, /移入「已过期」/, 'prompt 必须写明移入已过期栏')
  assert.match(src, /已过期：<原槽位> = <内容>/, 'prompt 必须给出已过期栏的格式')
  assert.match(src, /只增不减/, '已过期栏只增不减（可追溯）')
})

test('v0.9.4 已过期栏: 已过期内容只落库、不进 prompt', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // 渲染只读 content（正文），已过期在 meta.profileExpired 里不渲染
  assert.match(src, /const rows = String\(auto\.content \|\| auto\.summary \|\| ''\)/, '渲染只读 content')
  assert.match(src, /profileExpired: expired/, '已过期栏应写进 meta（供追溯与下一次修订）')
  // v0.9.6：刷新回到从零重写后，不再把上一版（含已过期栏）当基线传给模型，
  // 所以这里只校验「已过期栏被写入 meta」，不校验「是否作为基线传出」。
})
