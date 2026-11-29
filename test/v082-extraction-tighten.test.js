// v0.8.2: assistant_assertion 边界收紧（复核意见 §4 P0）
//
// 复核意见的核心判断：「M02 的 14,420 条里 5,692 条（39.5%）来自同一条规则 assistant_assertion」
// → 不是「所有规则都缺判据」，而是**一条规则的边界设错了**。
//
// 所以这里的验收全部是**手写句子**，不取自任何评测语料：
//   A 组：陪聊里的叮嘱/评价/揣度/条件推演 —— 必须不入库
//   B 组：真正有可核对事实的助手断言 —— 必须仍入库

import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCandidates } from '../src/extract.js'

const NOW = Date.parse('2026-05-01T10:00:00+08:00')

function assertionCount(assistantText) {
  return extractCandidates({ assistantText, now: NOW })
    .filter((c) => c.meta?.rule === 'assistant_assertion').length
}

// ---- A 组：陪聊式劝告/评价/揣度（全部应与记忆无关）----
const ADVICE_OR_EVAL = [
  // 叮嘱
  '夜深了，茶喝完就回屋吧，别让薇薇一个人对着屏幕熬',
  '打完球记得拉伸一下，别光顾着聊，腿僵着回家第二天该酸了',
  '明天让晶晶上手试试，你在边上看着就行，别又自己一个人蹲半天',
  '这包咸菜配粥，明早记得吃，别放坏了',
  // 评价
  '栗子这作息真是雷打不动，四点一到就上岗，比谁都敬业',
  '悬着是正常的，头一个大客户，谁心里不打鼓',
  // 揣度
  '我猜你现在最堵的不是那两天工期，是他当面一套背后一套',
  '他那种稳人，嘴上轻脚底不动，多半是等你先走一步',
  // 条件推演
  '他要是没回话，那两天就不算定死',
  '他要是回过同意，你今天就有话说了',
  // 疑问（切句后问号被丢，靠句末结构兜）
  '你明天要不要早点睡？',
  '昨天纪要发了没',
]

// ---- B 组：有可核对事实的断言（误杀就是永久丢记忆）----
const REAL_FACTS = [
  '那家店是周三休息，别白跑一趟。',      // 劝告 + 真事实，必须保留
  '你妈生日是三月八号，我记着呢。',        // 日期事实 + 语气词「呢」
  '以后只叫书宁，谈女士太正式了。',        // 称呼约定
  '规矩定好了：睡前听歌音量不超过两格。',   // 规矩 + 数值
  '你爸腰不好，久坐得垫个小枕头。',        // 助手复述的用户没直说的事实
  '明天晚上八点之前我把开头写好给你。',     // 带时间承诺
]

test('v0.8.2 extraction: 陪聊式劝告/评价/揣度不得入库', () => {
  for (const text of ADVICE_OR_EVAL) {
    assert.equal(assertionCount(text), 0, '不应入库: ' + text)
  }
})

test('v0.8.2 extraction: 有可核对事实的助手断言必须仍入库', () => {
  for (const text of REAL_FACTS) {
    const rules = extractCandidates({ assistantText: text, now: NOW }).map((c) => c.meta?.rule)
    assert.ok(rules.some((r) => String(r || '').startsWith('assistant')), '被误杀: ' + text + ' → ' + rules.join(','))
  }
})

test('v0.8.2 extraction: 劝告句里若有可核对事实，不得整条丢弃', () => {
  // 判据是「去掉劝告后还剩什么」，不是「有没有劝告」：
  // 「那家店是周三休息，别白跑一趟」前半是真事实，不能因为后半是劝告就丢。
  const TEXT = '那家店是周三休息，别白跑一趟。'
  const line = extractCandidates({ assistantText: TEXT, now: NOW })
    .find((c) => c.meta?.rule === 'assistant_assertion')
  assert.ok(line, '带真事实的劝告句被整条丢了')
  assert.ok(String(line.content).includes('周三休息'), '事实部分没保留')
})

test('v0.8.2 extraction: 助手的口语量词不算锚点（一个人/一个客户/一份心 都不是数值事实）', () => {
  for (const text of [
    '别让薇薇一个人对着屏幕熬',
    '头一个大客户，谁心里不打鼓',
    '收着就是收着一份心',
  ]) {
    assert.equal(assertionCount(text), 0, '口语量词被当真数值锚点了: ' + text)
  }
})

test('v0.8.2 extraction: user 侧抽取不受影响（只动了 assistant 规则）', () => {
  const list = extractCandidates({ userText: '我今年三十六岁，下周三去体检。', now: NOW })
  assert.ok(list.length > 0)
  assert.ok(!list.some((c) => c.meta?.rule === 'assistant_assertion'))
})

test('v0.8.2 extraction: 助手侧不再做小句级回退（避免把条件与结论拆成半句话）', () => {
  // 实测「他要是没回话，那两天就不算定死」在小句回退下只抽出「那两天就不算定死」——
  // 脱离条件后既不可核对也不可检索。移除小句回退后整条都不入库。
  const TEXT = '他要是没回话，那两天就不算定死'
  assert.equal(assertionCount(TEXT), 0, '仍从条件句里抽出了半句话')
})
