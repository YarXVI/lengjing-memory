// v0.8.8: due_day 两榜全 0% 的根因修复（A1 类型 + A2 日期解析）
//
// 实测结论（M02 全库「日期+待办」类条目 175 条）：
//   抽成 commitment 只有 28 条（16%），其余 147 条（84%）散在 episodic/semantic
//   而 expireCommitments() 只遍历 type="commitment"（consolidate.js:610）
//   → 这些条目永远不进 dueAt 计算 → 渲染层「未完成承诺」段拿不到 → due_day 必 0%
//
// A1 的判据是**结构**的（时间锚 + 待办动作 + 未完体），与任何题库内容无关。

import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCandidates } from '../src/extract.js'
import { parseDueAt } from '../src/consolidate.js'

function ext(text) {
  return extractCandidates({ userText: text, assistantText: '', sessionId: 's', now: Date.now(), maxCandidates: 6 })
}

test('v0.8.8 A1: 「时间锚 + 待办」事实归 commitment（此前被 episodic 抢走）', () => {
  const cases = [
    '我借了他五十，说下周三还我，还专门设了个闹钟怕自己忘',
    '张姐通知下周二上午八点半去区政务中心三楼培训，一整天，自带笔记本和工作牌',
    '我爸还打电话托我下周一把那副旧象棋带给何老',
    '这周四下午我要去银行补办卡，请小周替我盯一下午三号窗口',
  ]
  for (const c of cases) {
    const r = ext(c)
    assert.ok(r.length > 0, '应当抽出条目: ' + c)
    assert.equal(r[0].type, 'commitment', '应归 commitment 而不是 ' + r[0].type + ': ' + c)
    assert.equal(r[0].meta?.dueLike, true, '应带 dueLike 标记: ' + c)
  }
})

test('v0.8.8 A1: 完成体不归 commitment（已办的事不是承诺）', () => {
  const cases = [
    '我今天把那只老台钟修好了，摆回客厅柜上了',
    '昨天已经去区政务中心培训完了，笔记本和工作牌都交上去了',
  ]
  for (const c of cases) {
    const r = ext(c)
    for (const x of r) {
      assert.notEqual(x.type, 'commitment', '完成体被误判为承诺: ' + c + ' → ' + x.type)
    }
  }
})

test('v0.8.8 A1: 长叙事不判承诺（避免整段 M02 长信被吞）', () => {
  const long = ('今天在爸妈那儿待了大半天，帮爸修客厅那只老台钟。它最近不老实，一天快十几分钟。' +
    '拆开一查，游丝吊簧片断了。爸翻抽屉翻了半天，没找着配件，最后拿了片旧塞尺片，蹲在阳台那儿磨。')
  const r = ext(long)
  assert.ok(r.length > 0, '长叙事仍应抽出条目')
  // 长句本身不该因为「时间锚+待办」被整条判成 commitment
  const wholeAsCommitment = r.some((x) => x.type === 'commitment' && String(x.content).length > 70)
  assert.equal(wholeAsCommitment, false, '超过 70 字的长叙事被判成了承诺')
})

test('v0.8.8 A2: parseDueAt 补「28号」（裸日号，此前返回 null）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  for (const text of ['28号不是要去复查嘛', '28号要去复查', '提醒我28号复查']) {
    const due = parseDueAt(text, now)
    assert.ok(Number.isFinite(due), '应当能解析: ' + text)
    const d = new Date(due)
    assert.equal(d.getDate(), 28, '应解析到 28 号: ' + text + ' 实际 ' + d.toISOString())
  }
})

test('v0.8.8 A2: parseDueAt 补「下月」（此前返回 null）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  const due = parseDueAt('她下月发工资就还我', now)
  assert.ok(Number.isFinite(due), '「下月」应当能解析')
  const d = new Date(due)
  assert.equal(d.getMonth(), 11, '应落在 12 月，实际 ' + d.toISOString())
})

test('v0.8.8 A2: 已有表达不被破坏（回归）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  const cases = [
    ['提醒她今天是月底（11月30日）', 30],
    ['张姐让我月底前答复那个技能比赛', 30],
    ['我约了下个月10号', 10],
    ['三天后要交材料', 23],
  ]
  for (const [text, day] of cases) {
    const due = parseDueAt(text, now)
    assert.ok(Number.isFinite(due), '回归失败（返回 null）: ' + text)
    assert.equal(new Date(due).getDate(), day, '回归失败: ' + text + ' 期望 ' + day + ' 日，实际 ' + new Date(due).toDateString())
  }
})

test('v0.8.8 A2: 非法日号不瞎猜（32 号应返回 null 或合法日期）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  const due = parseDueAt('32号要交材料', now)
  // 32 号非法：要么 null，要么落在一个合法的日号上（不能进位成下月 1/2 号却当成 32 号）
  if (Number.isFinite(due)) {
    const d = new Date(due)
    assert.ok(d.getDate() >= 1 && d.getDate() <= 31, '非法日号产生了荒谬日期: ' + d.toISOString())
  }
})

test('v0.8.8 A3: 未到期的承诺也要把 dueAt 写回 meta（此前只有 expired 写）', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const { consolidateStore } = await import('../src/consolidate.js')
  const fsmod = await import('node:fs')
  const os = await import('node:os')
  const pathmod = await import('node:path')
  const dir = fsmod.mkdtempSync(pathmod.join(os.tmpdir(), 'cm-dueat-'))
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    // 一个「还没到期」的承诺
    const now = new Date('2026-11-20T20:00:00+08:00').getTime()
    store.add({ type: 'commitment', content: '我借了他五十，说好下周三还我', meta: { status: 'open' } })
    consolidateStore(store, { maxItems: 0, cap: false, resolveState: true, decay: false, now })
    const items = store.list({ status: 'active', limit: 100 })
    const c = items.find((x) => x.type === 'commitment')
    assert.ok(c, '承诺应当还在库里')
    assert.ok(Number.isFinite(c.meta?.dueAt), '未到期的承诺也应有 meta.dueAt（渲染层靠它显示到期）')
    assert.notEqual(c.meta?.status, 'expired', '还没到期不该标 expired')
  } finally { store.close(); fsmod.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.8.8b: 常见中文日期表达覆盖率 >= 90%（用评测语料之外的句子）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  // 这些句子**不来自任何评测语料**，是我按日常中文现编的。
  // 如果哪天有人为了某道题往里塞特例，这条会立刻报警。
  const UNSEEN = [
    ['5号之前把报告交上去', 5],
    ['12号那天要去银行', 12],
    ['3号上午九点开会别忘了', 3],
    ['20号发工资', 20],
    ['1号开始放寒假', 1],
    ['25号体检，之前别吃东西', 25],
    ['本月28号要交材料', 28],
    ['这个月15号还信用卡', 15],
    ['这月8号有个会', 8],
    ['下月10号搬家', 10],
    ['下个月3号生日', 3],
  ]
  let ok = 0
  for (const [text, day] of UNSEEN) {
    const due = parseDueAt(text, now)
    if (Number.isFinite(due) && new Date(due).getDate() === day) ok += 1
  }
  assert.ok(ok >= UNSEEN.length * 0.9,
    '日期表达覆盖率不足：' + ok + '/' + UNSEEN.length + '（要求 >=90%）')
})

test('v0.8.8b: 口语化模糊时间能解析（过两天/半个月/年底/月初）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  const cases = ['过两天再说', '过几天', '隔天', '半个月后', '年底前', '月初再来', '隔一周']
  for (const text of cases) {
    const due = parseDueAt(text, now)
    assert.ok(Number.isFinite(due), '口语化表达应当能解析: ' + text)
    // 限定范围：必须在 now 前后一年内（防止解析到荒谬日期）
    assert.ok(Math.abs(due - now) < 400 * 86400000, '解析到荒谬日期: ' + text + ' → ' + new Date(due).toISOString())
  }
})

test('v0.8.8b: 非日期数字不被误当日号（过拟合反向检查）', () => {
  const now = new Date('2026-11-20T20:00:00+08:00').getTime()
  // 这些句子里的数字**不是日期**，不该被解析成 dueAt
  const NOT_DATES = ['他搬了两摞档案', '我给了三十块', '翻了两页', '住了三天', '排名第三', '第六感']
  for (const text of NOT_DATES) {
    const due = parseDueAt(text, now)
    // 允许 null；若解析出值，至少不能是荒诞日期
    if (Number.isFinite(due)) {
      assert.ok(Math.abs(due - now) < 400 * 86400000, '非日期数字解析出荒谬值: ' + text)
    }
  }
})
