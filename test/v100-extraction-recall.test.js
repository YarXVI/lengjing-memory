// v1.0：抽取召回 —— 三类「事实没入库」的确定性缺陷
//
// 全部用**真实语料原句**做断言（M01 的 evidence_turns 原文），判据是
// 「这句话该不该被抽成记忆候选」，不看任何题库短语。
//
// 背景数字（M01 建库到 cutoff 4000）：215 道题里 376 个 evidence 轮次，
// 只有 295 个（78.5%）在库里有对应条目 —— **31 道题（14%）的证据整条没入库**，
// 检索再准也救不回来。本文件锁住修复的三类。

import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCandidates } from '../src/extract.js'
import { isLowValueChatter, shouldStoreEpisodic } from '../src/consolidate.js'

const NOW = Date.parse('2026-09-28T17:10:01+08:00')
const extract = (text) => extractCandidates({ userText: text, sessionId: 's', now: NOW, maxCandidates: 6 })
const hasContent = (list, kw) => list.some((c) => String(c.content || c.summary || '').includes(kw))

// ---------------------------------------------------------------- ① 疑问过滤的修辞豁免
test('v1.0 疑问豁免: 「谁劝我都不喝」不是疑问句，应能被抽取', () => {
  const text = '困是困，就是这两天照镜子觉得又胖了，这周戒冰奶茶，这周日之前谁劝我都不喝'
  const out = extract(text)
  assert.ok(out.length > 0, '含「谁」但语义是让步，不该被疑问过滤整条拒掉')
})

test('v1.0 疑问豁免: 真疑问句仍被拒（问句不该变成事实）', () => {
  // 「我生日是几号」是提问，不能抽成「我生日是几号」这条事实
  const out = extract('我生日是几号来着？')
  assert.equal(out.length, 0, '带问号的提问句必须仍被拒，实际抽出 ' + JSON.stringify(out.map((c) => c.summary)))
})

test('v1.0 疑问豁免: 「不管谁来都行」这类周遍结构不判疑问', () => {
  const out = extract('搬家的事不管谁来都行，反正这周六上午搬')
  assert.ok(out.length > 0, '周遍结构（不管谁来都）不该被当疑问')
})

// ---------------------------------------------------------------- ② 承诺规格补缺口
test('v1.0 承诺: 「还她」这类代词债主应被抽成 commitment', () => {
  const out = extract('算了不折腾了，小雅那六十我发工资就还她 [doge]')
  assert.ok(hasContent(out, '小雅'), '应抽出含「小雅」的候选，实际 ' + JSON.stringify(out.map((c) => c.summary)))
})

test('v1.0 承诺: 「跑一趟」这类跑腿应被抽成 commitment', () => {
  const out = extract('行，这周日我自己跑一趟，看到底开不开')
  assert.ok(out.length > 0, '「时间锚 + 跑一趟」是承诺的结构，不该 0 命中')
})

test('v1.0 承诺: 自我约束（戒/停）应被抽成 commitment', () => {
  const out = extract('这周戒冰奶茶，这周日之前谁劝我都不喝')
  assert.ok(out.some((c) => c.type === 'commitment'), '到期类自我约束应收成 commitment，实际 ' + JSON.stringify(out.map((c) => c.type + ':' + c.summary)))
})

// ---------------------------------------------------------------- ③ 数值度量事实
const MEASURED = '哦对，今天又称了一次，九斤二，胖了七两，小柯让我控制零食'
test('v1.0 数值事实: 「九斤二 / 胖了七两」不再被判成低价值闲聊', () => {
  assert.equal(isLowValueChatter(MEASURED), false, '带重量数值的陈述不是闲聊')
  assert.equal(shouldStoreEpisodic(MEASURED), true, '带数值 + 时间锚应可入 episodic')
})

test('v1.0 数值事实: 同类句子（房租/度数/体重）都能入库', () => {
  for (const text of ['这月房租两千三百块，已经给了', '左眼三百五右眼三百二十五度，今天去验的', '今天又称了，六斤八两']) {
    assert.equal(isLowValueChatter(text), false, '不该判闲聊：' + text)
  }
})

test('v1.0 数值事实: 纯情绪句（没有数量单位）仍被拦', () => {
  for (const text of ['今天好累啊', '我有点烦', '无聊死了']) {
    assert.equal(shouldStoreEpisodic(text), false, '纯情绪不该入库：' + text)
  }
})

test('v1.0 数值事实: 通用量词不算度量事实（「开了三个会」不是要记的事实）', () => {
  for (const text of ['今天开了三个会，感觉还行', '今天看了两集剧', '今天路上堵了半个钟头']) {
    assert.equal(isLowValueChatter(text), true, '通用量词不该触发数值事实放行：' + text)
  }
})

test('v1.0 数值事实: 时间单位不算度量事实（「等三天」不是要记的事实）', () => {
  // 「等了三天」不含 MEASURED_FACT_RE（天被刻意排除），且无动作动词/完成体 → 不入
  assert.equal(shouldStoreEpisodic('今天等了三天'), false)
})
