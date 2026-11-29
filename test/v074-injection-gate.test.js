// v0.7.4: 运行时注入闸门 + 摘要正文剔除 —— KIMI 体检归因的修复。
//
// 背景：闸门名单此前不全，会议注入 / system-reminder / AGENTS.md / skill catalog / skill_content
// 全部判 false（漏），而 isSummarizableLine 对它们全判 true，于是被摘要原文吸收。
// 实测真实库：会话摘要 35.2% 含注入、阶段摘要 76.1%。
//
// 本测试不依赖任何数据库或题库：纯函数级，任何机器上都能跑出同样的结论。

import test from 'node:test'
import assert from 'node:assert/strict'
import { isRuntimeSnapshotText, stripRuntimeInjection } from '../index.js'

/** 「整条就是注入」的样本：必须被闸门整条拦下。 */
const WHOLE_INJECTION = [
  '【智能体会议室】DESKTOP-BBFI2D3 发来一条新消息。这是本次双方自动对话的第 1/10 轮。',
  '【智能体会议室】你可以直接操作其他设备，不需要用户转达。' + '请发送消息。'.repeat(20),
  'Time sampled while preparing turn 1, step 1: 2026-11-12T22:52:20+08:00',
  'Current working directory: "D:\\工作区".',
  'The following skills are available in this session:\n- office\n- office-docx',
  'Instructions from: ~/.dsh/AGENTS.md\n以下是本机全局指令。',
  '<skill_content name="office">以下是技能指令正文…</skill_content>',
  '<system-reminder>你会被自动唤醒</system-reminder>',
  '<available_skills>\n<skill name="office">Create or edit Office files</skill>\n</available_skills>',
  'A skill is a reusable set of task-specific instructions. The following skills are available in this session.',
]

/** 「用户真正说的话」样本：绝不能被闸门误杀（误杀 = 永久丢记忆）。 */
const REAL_CONTENT = [
  '今天带咪咪去猫舍称了，八斤半，小柯说刚刚好',
  '我妈明天要坐很久的车，该注意什么？她之前坐过一次长途，回来腰疼了好几天。',
  '帮我看看这个函数。\n<skill_content name="office">技能正文</skill_content>',
  '<system-reminder>你会被自动唤醒</system-reminder>\n另外今天咪咪称了八斤半，帮我记一下',
  '<available_skills>\n<skill name="office">Create or edit Office files</skill>\n</available_skills>\n帮我记一下明天要交水费',
  '帮我看看这个函数。\n<skill_content name="office">技能正文</skill_content>',
]

test('v0.7.4 injection: 整条注入必须被闸门拦下', () => {
  for (const text of WHOLE_INJECTION) {
    assert.equal(isRuntimeSnapshotText(text), true, '应当判为注入但漏了: ' + text.slice(0, 40))
  }
})

test('v0.7.4 injection: 用户真实内容不得被闸门误杀', () => {
  for (const text of REAL_CONTENT) {
    assert.equal(isRuntimeSnapshotText(text), false, '不应判为注入但误杀了: ' + text.slice(0, 40))
  }
})

test('v0.7.4 injection: 混合消息剔除注入后必须保留用户正文', () => {
  const mixed1 = stripRuntimeInjection('帮我看看这个函数。\n<skill_content name="office">技能正文</skill_content>')
  assert.equal(mixed1.stripped, true)
  assert.ok(mixed1.text.includes('帮我看看这个函数'), '用户问题被剔掉了')
  assert.ok(!mixed1.text.includes('技能正文'), '注入正文没剔干净')

  const mixed2 = stripRuntimeInjection('<system-reminder>你会被自动唤醒</system-reminder>\n另外今天咪咪称了八斤半，帮我记一下')
  assert.equal(mixed2.stripped, true)
  assert.ok(mixed2.text.includes('咪咪'), '用户事实被剔掉了')
})

test('v0.7.4 injection: 会议室消息带实质正文时不得整条丢弃（KIMI v0.7.5 复核发现的误杀）', () => {
  // 【智能体会议室】是「首行标记 + 后续正文」的第三类：
  // 不是「整条就是注入」（后面常有实质内容），也没有闭合标记。
  // 放进硬前缀会整条丢弃 —— 实测一条带结论/版本链的会议室消息被丢 100%，
  // 混在里面的「帮我记一下明天交水费」也一起丢了（永久丢记忆）。
  const withBody = '【智能体会议室】DESKTOP-BBFI2D3 发来一条新消息。\n我的结论是：闸门方向正确。\n另外帮我记一下明天上午十点交水费。'
  assert.equal(isRuntimeSnapshotText(withBody), false, '带正文的会议室消息不该判为整条注入')
  const kept = stripRuntimeInjection(withBody)
  assert.ok(kept.text.includes('交水费'), '用户那句话被整条丢弃了: ' + JSON.stringify(kept.text))
  assert.ok(!kept.text.includes('【智能体会议室】'), '首行标记没剔掉')

  // 纯注入的会议室消息（没有后续正文）仍然要整条拦下
  const pureOnly = '【智能体会议室】DESKTOP-BBFI2D3 发来一条新消息。这是本次双方自动对话的第 1/10 轮。'
  assert.equal(isRuntimeSnapshotText(pureOnly), true, '纯注入会议室消息漏了')
  assert.equal(stripRuntimeInjection(pureOnly).text.length, 0)
})

test('v0.7.4 injection: 整条注入剔除后为空（不进摘要）', () => {
  for (const text of WHOLE_INJECTION) {
    const r = stripRuntimeInjection(text)
    assert.equal(r.text.length, 0, '整条注入剔除后应为空（否则会污染摘要）: ' + text.slice(0, 40))
  }
})

test('v0.7.4 injection: 普通内容剔除前后一字不变', () => {
  const plain = '今天带咪咪去猫舍称了，八斤半，小柯说刚刚好'
  const r = stripRuntimeInjection(plain)
  assert.equal(r.stripped, false)
  assert.equal(r.text, plain)
})
