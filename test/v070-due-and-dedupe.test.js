// v070-due-and-dedupe.test.js — 抽题检查报告驱动的两项修复的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDueAt, similarity, dedupeItems } from '../src/consolidate.js'

const NOW = Date.parse('2027-01-25T10:00:00+08:00')

test('v0.7.0 dueAt: 报告给的中文相对时间 10/10 全覆盖', () => {
  // 前 6 条是抽题检查报告实测「返回 null」的表达；后 4 条是原本就支持的对照组。
  for (const text of ['春节前五天', '过年前', '元宵节之前', '三天后', '一周内', '正月十五之前', '下个月初', '月底前', '2月1日', '下周三']) {
    const at = parseDueAt(text, NOW)
    assert.ok(Number.isFinite(at), '应能解析: ' + text)
  }
})

test('v0.7.0 dueAt: 「春节前五天」必须早于春节当天（不是等于节日）', () => {
  const at = parseDueAt('春节前五天', NOW)
  const festival = parseDueAt('春节', NOW)
  // 春节近似 2-01；前五天应是 1-27 左右
  const days = Math.round((festival - at) / 86400000)
  assert.ok(days === 5, '应正好早 5 天，实际 ' + days)
})

test('v0.7.0 dueAt: 「N天后」按天偏移', () => {
  const at = parseDueAt('三天后', NOW)
  const days = Math.round((new Date(at).setHours(0,0,0,0) - new Date(NOW).setHours(0,0,0,0)) / 86400000)
  assert.equal(days, 3)
})

test('v0.7.0 dueAt: 无法解析时仍返回 null（不许猜）', () => {
  for (const text of ['天气不错', '随便', '']) {
    assert.equal(parseDueAt(text, NOW), null, '不应猜测: ' + text)
  }
})

test('v0.7.0 similarity: 缓存不改变结果（同一 item 多次比较一致）', () => {
  const a = { id: 'a', content: '今天带咪咪去猫舍称了，八斤半', summary: '' }
  const b = { id: 'b', content: '今天带咪咪去猫舍称了一下，八斤半', summary: '' }
  const first = similarity(a, b)
  const second = similarity(a, b)
  assert.equal(first, second, '缓存不该改变结果')
  assert.equal(similarity(a, a), 1)
})

test('v0.7.0 dedupe: 输出与未缓存版本一致（同一输入两次调用完全相同）', () => {
  const mk = (id, content) => ({ id, type: 'semantic', content, summary: content, createdAt: 1000, importance: 0.5 })
  const items = [
    mk('1', '我喜欢在雨天听爵士乐'),
    mk('2', '我喜欢在雨天听爵士乐'),
    mk('3', '我住在成都'),
  ]
  const a = dedupeItems(items, { threshold: 0.9 })
  const b = dedupeItems(items, { threshold: 0.9 })
  const sig = (r) => JSON.stringify({ kept: r.kept.map((x) => x.id).sort(), removed: r.removed.map((x) => x.id + '>' + x.into).sort() })
  assert.equal(sig(a), sig(b), '两次调用结果必须相同')
  assert.ok(a.removed.length >= 1, '重复项应被合并')
})