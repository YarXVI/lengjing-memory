// v1.0.8（缺陷 6）：省略主语的我方未来安排 —— 抽取回归
//
// 背景：真实闲聊里最常见的一类事实是「省掉主语的我方安排」——
//   「跟小雅说周日去看展」「给李工回个邮件」「和室友阿凯一起去看电影」「周日去看展」
// 这四句在 v1.0.7 全部 0 命中（既有规则的入口都要求「我」，或要求完成体「了」）。
//
// 本文件同时锁**两侧**边界：
//   A 组：无主语 + 未来安排 → 必须抽出（规则 future_arrangement）；
//   B 组：闲聊/评价/情绪/疑问/别人的事/过去的事/商量口气 → **必须仍然 0 抽**。
//
// 优先级：负例零误抽 > 召回。B 组任何一条变成事实，都是比漏抽 A 组更严重的缺陷。

import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCandidates } from '../src/extract.js'

const NOW = Date.parse('2026-09-28T17:10:01+08:00')
// v3.17.2：future_arrangement 在**生产路径默认关闭**（全量评测实测净负，见 src/extract.js 规则处的长注释）。
// 本文件专门验证这条规则自身的判据是否正确，所以显式开启；其它生产行为不受影响。
const extract = (text) => extractCandidates({
  userText: text,
  sessionId: 's',
  now: NOW,
  maxCandidates: 6,
  enabledFutureArrangement: true,
})
const byRule = (list, rule) => list.filter((c) => c.meta?.rule === rule)
const arr = (list) => list.filter((c) => c.meta?.rule === 'future_arrangement')

// ---------------------------------------------------------------- A 组：该抽的
const SHOULD_EXTRACT = [
  '跟小雅说周日去看展',
  '给李工回个邮件',
  '和室友阿凯一起去看电影',
  '周日去看展',
]

test('v1.0.8 未来安排: 四句无主语安排全部抽出', () => {
  for (const text of SHOULD_EXTRACT) {
    const hits = arr(extract(text))
    assert.equal(hits.length, 1, '应抽出 1 条，实际 ' + hits.length + '：' + text)
    assert.equal(hits[0].type, 'commitment', '未来安排应归 commitment：' + text)
    assert.equal(hits[0].content, text, '内容应为原句：' + text)
  }
})

test('v1.0.8 未来安排: 同句不会被重复抽成两条（type|summary 去重）', () => {
  // 「明天要去参加培训」同时命中既有 commitment 与本规则，去重后只应剩 1 条。
  const list = extract('明天要去参加培训')
  assert.equal(list.length, 1, '同句重复入库：' + JSON.stringify(list.map((c) => c.meta?.rule)))
  assert.equal(list[0].meta.rule, 'commitment', '既有规则优先（本规则排在 commitment 之后）')
})

// ---------------------------------------------------------------- 对照组：行为不能退化
test('v1.0.8 未来安排: 对照组「明天要去参加培训」仍抽 commitment', () => {
  const list = extract('明天要去参加培训')
  assert.ok(list.some((c) => c.type === 'commitment'), '对照组退化：' + JSON.stringify(list.map((c) => c.type))
  )
})

test('v1.0.8 未来安排: 对照组「今天看了电影」仍抽 episodic', () => {
  const list = extract('今天看了电影')
  assert.ok(byRule(list, 'episodic').length > 0, '对照组退化：' + JSON.stringify(list.map((c) => c.meta?.rule)))
})

// ---------------------------------------------------------------- B 组：必须仍然不抽
const MUST_NOT_EXTRACT = [
  // 原始负例（最容易被改坏的两句）
  '今天天气不错',
  '我有点累',
  // 闲聊 / 情绪 / 评价
  '我有点烦',
  '今天好累啊',
  '无聊死了',
  '今天真热',
  '这事儿挺有意思的',
  '这个电影真好看',
  '那家店的东西挺好吃的',
  '太谢谢你了',
  '嗯嗯',
  // 疑问（切句后问号会被丢掉，靠疑问词兜）
  '周末去哪玩',
  '明天几点到',
  '周日下午有空吗',
  '跟谁去吃饭',
  '周末干什么',
  // 别人的事（不能记到用户头上）
  '她要去看电影',
  '他说周日回家',
  // 过去的事（是 episodic，不是未来安排）
  '上周五去看展了',
  '昨天回了李工的邮件',
  '周日去看过展了',
  // 条件/商量口气
  '要是周日不下雨去看展',
  '咱们要不周末去爬山',
  '周末一起去吧',
  // 第三人称叙述者（摘要/归类文本，不是用户口述）
  '用户周末去爬山',
  '主人喜欢在周末去爬山',
  '对方周末要去开会',
  // 过去叙事（是 episodic，不是未来安排）
  '昨天跟客户开会到很晚',
  '前天去银行办事',
  // 习惯/偏好（是 profile/procedural，不是一次性安排）
  '平时喜欢在周末去山里徒步',
  '我习惯周三健身',
  // 意向（另有 plan_state 负责，不该进承诺段）
  '下个月打算去看海',
  '周末想去爬山',
  // 已然/完成叙述
  '12月4日交的',
  '周四快递把修好的耳机送到门卫',
  // 残句/工程文本
  '应解析到 28 号:',
  '重写后仍能找到原文',
  '融合结果要带片段给渲染层',
  // 邀约/征询（整句），以及**小句回退不得切掉征询尾巴**
  '周日去看展，怎么样',
  '周末去爬山，好吗',
]

test('v1.0.8 未来安排: B 组负例一条都不能被抽成安排（零误抽）', () => {
  for (const text of MUST_NOT_EXTRACT) {
    const hits = arr(extract(text))
    assert.equal(hits.length, 0, '误抽成安排：' + text + ' → ' + JSON.stringify(hits.map((c) => c.summary)))
  }
})

test('v1.0.8 未来安排: 负例「今天天气不错」「我有点累」整句仍是 0 候选', () => {
  for (const text of ['今天天气不错', '我有点累']) {
    assert.equal(extract(text).length, 0, '闲聊被记成事实：' + text)
  }
})

test('v1.0.8 未来安排: 别人的安排不会被记到用户头上', () => {
  for (const text of ['她要去看电影', '他说周日回家', '你们快去吃饭吧']) {
    const hits = arr(extract(text))
    assert.equal(hits.length, 0, '把别人的事记到用户头上：' + text)
  }
})


// ───────────── v3.17.1：评测实测 32 条产物暴露的 8 类误抽（逐条回归） ─────────────
//
// 来源：v317fix_on 全量评测（A 分 43.58 vs 基线 49.94，−28 flips）后，
// 从评测库 item.meta.rule === 'future_arrangement' 的 32 条产物里逐条复核。
// 下面这些句子当时全被抽成 commitment，其中「明天还得早起」类重复描述占 8 条。
const PRODUCTION_WRONGLY_EXTRACTED = [
  '周四说手机现在充电一插就进',
  '这周三下班去扛',
  '明天还得早起磨猫抓板',
  '约个饭都得留个后手',
  '周五说家里无线网老掉线',
  '明天上班还得站着跟人说话',
  '周五下午窗口人少得能听见钟走，张姐趴桌上打盹，我盯着屏幕数档案盒',
  '明天还得早起',
  '周五那顿饭我还在回味呢 T_T',
  '周三说那晚看推理剧时咪咪一直趴在阿岚腿上',
  '周日见的那个',
  '周一说单位忙',
  '明天还得自己消灭',
  '找找以前下夜班那感觉',
  '明天还得上班',
  '明天应该还是这堆档案',
  '明天还得接着搬档案，估计又是趴桌的一天',
  '明天还得早起 T_T',
  '约我去面皮店坐坐',
  '明天弄完后天交',
];

test('v3.17.1: 实测 20 条误抽句一条都不能再被抽成安排', () => {
  for (const text of PRODUCTION_WRONGLY_EXTRACTED) {
    assert.equal(arr(extract(text)).length, 0, '仍在误抽：' + text);
  }
});

// 同批产物里**确实该抽**的 16 条（对照组，防止收紧过头）
const PRODUCTION_RIGHTLY_EXTRACTED = [
  '下周末去鑫源农贸市场买条鱼，学做酸菜鱼 T_T',
  '周末去猫舍买粮',
  '这周六跟小雅去野餐',
  '约这周日见面',
  '这周四科室年终聚餐',
  '月底前每人交一份述职小结',
  '春节前三天办',
  '周日跟阿青拼车去年货集',
  '这周四春节后第一次聚餐',
  '跟姥姥说带咪咪去宠物医院复诊',
  '明天去转转小火锅',
  '下周一让我去大厅值早班',
];

test('v3.17.1: 实测该抽的 12 条仍然抽出来（收紧没有过头）', () => {
  for (const text of PRODUCTION_RIGHTLY_EXTRACTED) {
    assert.equal(arr(extract(text)).length, 1, '收紧过头，漏抽了：' + text);
  }
});

test('v1.0.8 未来安排: 工程/工具语境的短句不误抽', () => {
  for (const text of ['跑一下单测看看', '看一下日志', '跑一下 npm test']) {
    assert.equal(arr(extract(text)).length, 0, '工程语境误抽：' + text)
  }
})
// ---------------------------------------------------------------- 同类句式召回（结构泛化，不是语料背诵）
const SAME_SHAPE = [
  '周三去体检',
  '月底交房租',
  '五号去医院复查',   // 中文日号
  '十号交水电费',
  '月底还花呗',       // 「花呗」的「呗」不能被当成句末语气词
  '找房东确认下租期',
  '给客户发个报价',
]

test('v1.0.8 未来安排: 同结构句式一并覆盖（时间锚 + 动作 / 对象 + 动作）', () => {
  for (const text of SAME_SHAPE) {
    assert.equal(arr(extract(text)).length, 1, '同结构漏抽：' + text)
  }
})
// ---------------------------------------------------------------- 边界细节（回归用的最小断言）
test('v1.0.8 未来安排: 「月底还花呗」的「呗」是名词不是句末语气词', () => {
  assert.equal(arr(extract('月底还花呗')).length, 1, '「花呗」被句末语气词守卫误杀')
})

test('v1.0.8 未来安排: 非法日号（32号）不算时间锚', () => {
  for (const text of ['32号要交材料', '0号去体检']) {
    assert.equal(arr(extract(text)).length, 0, '非法日号被当成时间锚：' + text)
  }
})
// ---------------------------------------------------------------- 小句回退边界（reviewer 实测的真漏洞）
test('v1.0.8 未来安排: 整句含征询词时整句 0 候选（小句回退不得切掉尾巴）', () => {
  // 病灶：整句「周日去看展，怎么样」被 future_arrangement 正确拒掉，
  // 但 extractCandidates 的小句回退把「，怎么样」切走，剩下「周日去看展」又被抽了回来。
  for (const text of ['周日去看展，怎么样', '周末去爬山，好吗']) {
    assert.equal(extract(text).length, 0, '征询句被小句回退切成了既定安排：' + text)
  }
})

test('v1.0.8 未来安排: 去掉征询词的同一句仍应抽出 1 条', () => {
  assert.equal(arr(extract('周日去看展')).length, 1, '正常的无主语安排不该被这条守卫波及')
})

test('v1.0.8 未来安排: 普通小句回退行为不变（不因新守卫退化）', () => {
  // 「交房租」「拿快递」这类小句本身不是完整事实，回退后仍应 0 抽（与改动前一致）。
  for (const text of ['交房租', '拿快递']) {
    assert.equal(extract(text).length, 0, '短小句行为漂移：' + text)
  }
})