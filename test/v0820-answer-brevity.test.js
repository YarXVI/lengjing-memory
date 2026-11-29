// v0.9.1: 回退 v0.8.20 的「回答粒度」—— 它实测掉 5.76/9.14 分
//
// 0.8.19 → 0.8.21 只加了这条指令：M01 34.89 → 29.13（−5.76）、M02 30.12 → 20.98（−9.14）。
// 答案中位 120 字 → 29 字，mean_points 0.5690/0.5065 → 0.4549/0.4010，
// 而 missing_fact 仍是 FAIL 的 91.7% —— **短答案把要点也砍掉了**。
//
// 我当初的依据「同一题型内短答案通过率更高」是相关性不是因果性。
// 现在锁住的是「不得再出现强制长度上限」与「防编造条款必须保留」。

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSystemSection } from '../src/context.js'

test('v0.9.1: system 段不得再含强制简短指令（0.8.20 的回归）', () => {
  const s = buildSystemSection({ memoryBudgetTokens: 1200 })
  assert.ok(!s.includes('回答粒度'), 'system 段仍含「回答粒度」小节')
  assert.ok(!/一两个字到一句话答完/u.test(s), 'system 段仍含强制长度上限')
  assert.ok(!/问「吃了吗」就答/u.test(s), 'system 段仍含强制简短范例')
})

test('v0.9.1: 防编造/防扩写条款必须保留', () => {
  const s = buildSystemSection({ memoryBudgetTokens: 1200 })
  assert.ok(/只回答用户问到的内容/u.test(s), '缺少「只答问到的」')
  assert.ok(/不要主动扩写/u.test(s), '缺少「不要主动扩写」')
  assert.ok(/记忆里没有的细节不要补全/u.test(s), '缺少「不要补全」')
})

test('v0.9.1: 块头必须恢复「先给已知再点缺口」（源码级）', async () => {
  const fsmod = await import('node:fs')
  const src = fsmod.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const codePart = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.ok(codePart.includes('先写记得的部分，再单独说缺哪一项'), '块头未恢复 0.8.19 表述')
  assert.ok(!codePart.includes('按问句的粒度回答'), '块头仍含强制简短指令')
})
