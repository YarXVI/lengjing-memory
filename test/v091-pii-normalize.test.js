// v0.9.1: PII 归一化回归 —— 8 种绕过写法必须全部命中
//
// 由来（实测缺陷）：改造前 src/pii.js 的 5 条正则**全部要求连续 ASCII 数字**，
// 下面这些写法 100% 绕过脱敏：
//   138 1234 5678（空格） / 138-1234-5678（连字符） / １３８１２３４５６７８（全角）
//   一三八一二三四五六七八（中文数字） / 6222 0202 0000 1111 111（分组银行卡）
//   110101 19900101 1234（分组身份证） / 1101011990\n01011234（跨行身份证）
// 另外密码规则只认「密码是/密码：」，`密码 XJ7K2MQP4`（空格分隔）漏脱敏。
//
// 同时钉住「不要过度匹配」：姓名/地址/金额/日期/正常的中文数字表述必须一个字节都不改。
//
// 新机制：先做**保位置归一化**（全角→半角、数字间分隔符删除、连续中文数字→ASCII，
// 并保留 map 回到原文下标），再在归一化文本上匹配、把区间映射回原文替换。

import test from 'node:test'
import assert from 'assert/strict'
import { redactPII } from '../src/pii.js'

// ---------------------------------------------------------------------------
// 8 种绕过写法
// ---------------------------------------------------------------------------

test('v0.9.1 pii 归一化: 空格分隔的手机号', () => {
  const r = redactPII('我电话是 138 1234 5678')
  assert.equal(r.text, '我电话是 138****5678')
  assert.deepEqual(r.masked, [{ type: 'phone', count: 1 }])
})

test('v0.9.1 pii 归一化: 连字符分隔的手机号', () => {
  const r = redactPII('我电话是 138-1234-5678')
  assert.equal(r.text, '我电话是 138****5678')
  assert.deepEqual(r.masked, [{ type: 'phone', count: 1 }])
})

test('v0.9.1 pii 归一化: 全角数字手机号', () => {
  const r = redactPII('我电话是 １３８１２３４５６７８')
  assert.equal(r.text, '我电话是 138****5678', '全角数字应先归一化成半角再匹配')
  assert.deepEqual(r.masked, [{ type: 'phone', count: 1 }])
})

test('v0.9.1 pii 归一化: 全角数字 + 空格分组', () => {
  const r = redactPII('我电话是 １３８ １２３４ ５６７８')
  assert.equal(r.text, '我电话是 138****5678')
})

test('v0.9.1 pii 归一化: 中文数字手机号', () => {
  const r = redactPII('我电话是 一三八一二三四五六七八')
  assert.equal(r.text, '我电话是 138****5678', '连续中文数字应先转 ASCII 再匹配')
  assert.deepEqual(r.masked, [{ type: 'phone', count: 1 }])
})

test('v0.9.1 pii 归一化: 空格分组的 19 位银行卡', () => {
  const r = redactPII('卡号 6222 0202 0000 1111 111')
  assert.equal(r.text, '卡号 ***')
  assert.deepEqual(r.masked, [{ type: 'bankcard', count: 1 }])
})

test('v0.9.1 pii 归一化: 空格分组的身份证', () => {
  const r = redactPII('身份证 110101 19900101 1234')
  assert.equal(r.text, '身份证 ***')
  assert.deepEqual(r.masked, [{ type: 'idcard', count: 1 }])
})

test('v0.9.1 pii 归一化: 跨行折断的身份证', () => {
  const r = redactPII('身份证 1101011990\n01011234 是这个')
  assert.equal(r.text, '身份证 *** 是这个')
  assert.deepEqual(r.masked, [{ type: 'idcard', count: 1 }])
})

// ---------------------------------------------------------------------------
// 密码：空格分隔形式（此前漏脱敏）
// ---------------------------------------------------------------------------

test('v0.9.1 pii 归一化: 密码与值之间只有空格也要掩', () => {
  const r = redactPII('密码 XJ7K2MQP4')
  assert.equal(r.text, '密码 ***')
  assert.deepEqual(r.masked, [{ type: 'password', count: 1 }])
})

test('v0.9.1 pii 归一化: 同一段里「电话被掩、密码没被掩」的实测反例', () => {
  const r = redactPII('我电话 13812345678，密码 XJ7K2MQP4')
  assert.equal(r.text, '我电话 138****5678，密码 ***')
  assert.deepEqual(r.masked.map((m) => m.type), ['phone', 'password'])
})

test('v0.9.1 pii 归一化: 密码的既有三种写法仍然命中', () => {
  for (const text of ['我的密码是 XJ7K2MQP4', '我的密码：XJ7K2MQP4', '我的密码为 XJ7K2MQP4']) {
    const r = redactPII(text)
    assert.ok(r.text.endsWith('***'), '应被掩码: ' + text + ' -> ' + r.text)
    assert.deepEqual(r.masked, [{ type: 'password', count: 1 }], text)
  }
})

// ---------------------------------------------------------------------------
// 不要过度匹配（v090-pii.test.js 的既有断言在这里也再钉一遍）
// ---------------------------------------------------------------------------

test('v0.9.1 pii 归一化: 姓名/地址不脱敏', () => {
  const r = redactPII('林老师和张姐在区政务中心三楼')
  assert.equal(r.text, '林老师和张姐在区政务中心三楼')
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 金额/日期不被误掩', () => {
  const r = redactPII('花了 120 块，12月4日交的')
  assert.equal(r.text, '花了 120 块，12月4日交的')
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 「一二三四五六七八九十」这类正常表述不被当成号码', () => {
  // 含位值字「十」→ 整段不转换；即使转了（1234567890）也不匹配任何 PII 规则。
  const r = redactPII('他数着一二三四五六七八九十')
  assert.equal(r.text, '他数着一二三四五六七八九十')
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 「密码 忘了」这类口语不误掩', () => {
  const r = redactPII('密码 忘了，明天再说')
  assert.equal(r.text, '密码 忘了，明天再说')
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 汉字隔断的短数字不会被拼接', () => {
  const r = redactPII('买了 12 个苹果，又买了 34 个梨')
  assert.equal(r.text, '买了 12 个苹果，又买了 34 个梨')
  assert.deepEqual(r.masked, [])
})

// v3.x2 加固：上面这条用汉字隔断（「个苹果」），**永远测不出拼接问题** ——
// 数字之间只要有汉字就不会被归一化合并。真正会踩到的是「分隔符两侧都是数字」：
// `1 2 3 4 …` 逐位空格、`2026-11-28 13812345678` 日期后直接跟电话。
// 实测（修之前）：前者整体变 `***`，后者连日期一起被吞成 `她 *** 来的`。
test('v0.9.1 pii 归一化: 逐位空格写出来的数字不会被拼成银行卡', () => {
  const src = '成绩是 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 分'
  const r = redactPII(src)
  assert.equal(r.text, src, '16 个独立的 1 位数字组不构成银行卡，实际: ' + r.text)
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 日期组不会被拼进后面的手机号（过度脱敏回归）', () => {
  const r = redactPII('她 2026-11-28 13812345678 来的')
  // 修之前：`2026`+`11`+`28`+11 位电话 = 19 位 → 命中银行卡规则 → 整段 *** 连日期一起吞掉
  assert.equal(r.text, '她 2026-11-28 138****5678 来的', '日期必须保留，电话照掩，实际: ' + r.text)
  assert.deepEqual(r.masked, [{ type: 'phone', count: 1 }])
})

test('v0.9.1 pii 归一化: 日期后面的 11 位编号不会被拼成身份证/银行卡', () => {
  const src = '- 2026-11-28 20261128001 这两条不是号码'
  const r = redactPII(src)
  assert.equal(r.text, src, '实际: ' + r.text)
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 像银行卡的分组数字仍要掩（结构判据没放宽过头）', () => {
  const r = redactPII('订单号 1234 5678 9012 3456 7890')
  assert.equal(r.text, '订单号 ***', '5 个 4 位组就是卡号形状，应掩，实际: ' + r.text)
  assert.deepEqual(r.masked, [{ type: 'bankcard', count: 1 }])
})

// ---------------------------------------------------------------------------
// 只替换命中区间：原文其余字节（标点、空格、非 PII 文字）不动
// ---------------------------------------------------------------------------

test('v0.9.1 pii 归一化: 只替换号码本身，其余原文原样保留', () => {
  const src = '记一下：快递在 3 号楼驿站，电话 138 1234 5678 ，别忘了取。'
  const r = redactPII(src)
  assert.equal(r.text, '记一下：快递在 3 号楼驿站，电话 138****5678 ，别忘了取。')
})

// ---------------------------------------------------------------------------
// 白名单语义不变
// ---------------------------------------------------------------------------

test('v0.9.1 pii 归一化: query 求电话时归一化后的号码也放行', () => {
  const r = redactPII('她电话是 138 1234 5678', { query: '我老婆电话是多少' })
  assert.ok(r.text.includes('138 1234 5678'), '白名单应原样返回（不做归一化替换），实际: ' + r.text)
  assert.deepEqual(r.masked, [])
})

test('v0.9.1 pii 归一化: 白名单只放行被求的那一类', () => {
  const r = redactPII('电话 138 1234 5678，邮箱 a@b.com', { query: '她电话是多少' })
  assert.ok(r.text.includes('138 1234 5678'), '电话应放行')
  assert.ok(r.text.includes('***@b.com'), '邮箱仍应掩码，实际: ' + r.text)
})

test('v0.9.1 pii 归一化: enabled=false 时完全不脱敏', () => {
  const r = redactPII('电话 138 1234 5678', { enabled: false })
  assert.equal(r.text, '电话 138 1234 5678')
  assert.deepEqual(r.masked, [])
})

// v3.x2 加固：白名单此前是「整条规则跳过」，于是问一个人的号码会把块内**所有人**的号码放行。
// 实测（修之前）：文本见下，query「我的手机号是多少？」→ 三个号码全部明文（masked === []）。
test('v0.9.1 pii 归一化: 问一个人的号码不连带放行别人的号码', () => {
  const text = '张三的手机 13812345678，李四的手机 13998887777，我的手机 13700001111。'
  const r = redactPII(text, { query: '我的手机号是多少？' })
  assert.ok(!r.text.includes('13812345678'), '张三的号码不该被放行，实际: ' + r.text)
  assert.ok(!r.text.includes('13998887777'), '李四的号码不该被放行，实际: ' + r.text)
  assert.ok(r.text.includes('13700001111'), '「我的」那一条应放行，实际: ' + r.text)
  assert.deepEqual(r.masked, [{ type: 'phone', count: 2 }])
})
