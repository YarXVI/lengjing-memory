// v0.9.0 P5: PII 脱敏（类型规则 + query 白名单）
//
// 分寸原则：**不因出现「密码/身份证」这类词就丢记忆**，只做类型化脱敏。
// 事实本身可能正当；要做的是「进 LLM 前掩码，检索内部仍用原文」。
//
// 白名单动机：「我老婆电话是多少」需要原样返回，一刀切会让这类问题永远答不出。

import test from 'node:test'
import assert from 'assert/strict'
import { redactPII, requestedPIIType, PII_DEFAULTS } from '../src/pii.js'

test('v0.9.0 pii: 手机号中间四位掩码', () => {
  const r = redactPII('我电话是 13812345678')
  assert.equal(r.text, '我电话是 138****5678')
  assert.equal(r.masked[0].type, 'phone')
})

test('v0.9.0 pii: 18 位身份证全掩', () => {
  const r = redactPII('身份证 110101199001011234 是这个')
  assert.ok(r.text.includes('***'), '应被掩码，实际: ' + r.text)
  assert.equal(r.masked[0].type, 'idcard')
})

test('v0.9.0 pii: 邮箱本地部分掩码，域名保留', () => {
  const r = redactPII('邮箱是 zhangsan@example.com')
  assert.equal(r.text, '邮箱是 z***@example.com')
  assert.equal(r.masked[0].type, 'email')
})

test('v0.9.0 pii: 密码值被掩，标签保留', () => {
  const r = redactPII('我的密码是 XJ7K2MQP4')
  assert.ok(r.text.includes('密码是 ***'), '实际: ' + r.text)
  assert.equal(r.masked[0].type, 'password')
})

test('v0.9.0 pii: query 求电话时电话类放行（白名单）', () => {
  const r = redactPII('她电话是 13812345678', { query: '我老婆电话是多少' })
  assert.ok(r.text.includes('13812345678'), '白名单应放行，实际: ' + r.text)
})

test('v0.9.0 pii: 白名单只放行**被求的那一类**，其他类仍掩', () => {
  const r = redactPII('电话 13812345678，邮箱 a@b.com', { query: '她电话是多少' })
  assert.ok(r.text.includes('13812345678'), '电话应放行')
  assert.ok(r.text.includes('***@b.com'), '邮箱仍应掩码，实际: ' + r.text)
})

test('v0.9.0 pii: 普通数字（金额/日期）不被误掩', () => {
  const r = redactPII('花了 120 块，12月4日交的')
  assert.equal(r.text, '花了 120 块，12月4日交的', '短数字不该被当银行卡/身份证')
  assert.equal(r.masked.length, 0)
})

test('v0.9.0 pii: 姓名/地址/普通日期不脱敏', () => {
  const r = redactPII('林老师和张姐在区政务中心三楼')
  assert.equal(r.text, '林老师和张姐在区政务中心三楼')
})

test('v0.9.0 pii: enabled=false 时完全不脱敏（A/B 用）', () => {
  const r = redactPII('电话 13812345678', { enabled: false })
  assert.equal(r.text, '电话 13812345678')
  assert.equal(r.masked.length, 0)
})

test('v0.9.0 pii: requestedPIIType 能识别 query 所求类型', () => {
  assert.equal(requestedPIIType('我老婆电话多少'), 'phone')
  assert.equal(requestedPIIType('把邮箱发我'), 'email')
  assert.equal(requestedPIIType('今天天气怎么样'), null)
})

test('v0.9.0 pii: 默认开启', () => {
  assert.equal(PII_DEFAULTS.enabled, true)
  assert.equal(PII_DEFAULTS.allowRequested, true)
})
