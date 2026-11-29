// v3.28 时间解析回归测试 —— 覆盖审计出的 13 个实测 bug（每条形一条断言）。
//
// 背景：`resolveRelativeTime` / `resolveEventAt`（src/clauses.js）与 `parseDueAt`
// （src/consolidate.js）三套实现各写一套日期构造，且「构造 Date 后回读校验」只在部分
// 分支做，于是 `Date` 的静默进位（1月31日 + 1个月 = 3月3日；11月31日 = 12月1日）
// 被当成了合法日期。修复策略：clauses.js 导出 `safeLocalDate` 做唯一口径的回读校验，
// consolidate.js 共享它；相对加法（N 个月后 / 明年）钳到月末，显式「某月 N 号」不存在则
// 返回 null；「时段词 + 显式钟点」改为显式钟点优先。
//
// 所有用例都用固定 `now`（本地时间），不依赖当天真实日期。

import test from "node:test";
import assert from "node:assert/strict";

import { resolveRelativeTime, resolveEventAt, safeLocalDate, cnToNumber } from "../src/clauses.js";
import { parseDueAt } from "../src/consolidate.js";

/** 本地时间构造：at(2026, 11, 28, 20) = 2026-11-28 20:00 */
const at = (year, month, day, hour = 20, minute = 0) => new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

const N1128 = at(2026, 11, 28, 20); // 2026-11-28（周六）20:00
const N1125 = at(2026, 11, 25, 20); // 2026-11-25（周三）20:00
const N0410 = at(2026, 4, 10, 20);
const N0115 = at(2026, 1, 15, 20);
const N0131 = at(2026, 1, 31, 20);

test("bug1: 绝对日期的时刻用 resolvedHour（下午/晚上要换算），不是原始 hour", () => {
  // 改前：2026-12-05 03:00（hour=3 未经 pm 换算）
  assert.equal(parseDueAt("2026-12-05下午3点交房租", N1128), at(2026, 12, 5, 15));
  // 同一根因的兄弟分支：resolveRelativeTime 的完整日期分支
  assert.equal(resolveRelativeTime("2026-12-05下午3点交房租", N1128).at, at(2026, 12, 5, 15));
  // 无时段词时仍按原小时
  assert.equal(parseDueAt("2026-12-05 3点交房租", N1128), at(2026, 12, 5, 3));
});

test("bug2: 显式钟点优先于时段默认值（时段词不再抢先 return）", () => {
  assert.equal(resolveRelativeTime("明天下午3点开会", N1128).at, at(2026, 11, 29, 15));
  assert.equal(resolveRelativeTime("明天上午10点", N1128).at, at(2026, 11, 29, 10));
  assert.equal(resolveRelativeTime("明天晚上9点半", N1128).at, at(2026, 11, 29, 21, 30));
  // 中文数字钟点 + 时段词同样换算
  assert.equal(resolveRelativeTime("明天下午三点半开会", N1128).at, at(2026, 11, 29, 15, 30));
  // 没有显式钟点时才用时段默认值
  assert.equal(resolveRelativeTime("明天下午开会", N1128).at, at(2026, 11, 29, 14));
});

test("bug3: 「这个月N号」缺日号要回读校验，不存在返回 null（不进位）", () => {
  // 改前：11 月没有 31 日 → 进位成 12-01
  assert.equal(resolveEventAt("这个月31号", N1128), null);
  // 改前：4 月没有 31 日 → 进位成 05-01
  assert.equal(resolveEventAt("这个月31号", N0410), null);
  // 合法日号仍然正常
  assert.equal(resolveEventAt("这个月27号前请他吃饭", N1128).at, at(2026, 11, 27));
});

test("bug4: 「下个月N号」该月无此日返回 null（不进位到下下个月）", () => {
  // 改前：2026-02-31 → 2026-03-03
  assert.equal(parseDueAt("下个月31号", N0115), null);
  // 改前：2026-02-30 → 2026-03-02
  assert.equal(parseDueAt("下个月30号", N0115), null);
  // 合法日号仍正常
  assert.equal(parseDueAt("下个月10号复查", N1128), at(2026, 12, 10));
});

test("bug5: 「1000天后」不再从数字串中间回溯匹配", () => {
  const r = resolveRelativeTime("1000天后", N1128);
  assert.ok(r, "应能解析 1000天后");
  assert.equal(r.at, at(2026, 11, 28) + 1000 * 86400000);
  // phrase 曾被打断成 "000天后"（数字被截断的证据）
  assert.equal(r.phrase, "1000天后");
  assert.equal(parseDueAt("1000天后", N1128), at(2026, 11, 28) + 1000 * 86400000);
});

test("bug6: 中文数字「两百/一百」要算出 200/100，不是 0 也不是认不出", () => {
  assert.equal(resolveRelativeTime("两百天后", N1128).at, at(2026, 11, 28) + 200 * 86400000);
  assert.equal(resolveRelativeTime("一百天后", N1128).at, at(2026, 11, 28) + 100 * 86400000);
  assert.equal(parseDueAt("两百天后", N1128), at(2026, 11, 28) + 200 * 86400000);
  assert.equal(parseDueAt("一百天后", N1128), at(2026, 11, 28) + 100 * 86400000);
  // 对照组：本来就正确的「二十天后」保持
  assert.equal(resolveRelativeTime("二十天后", N1128).at, at(2026, 11, 28) + 20 * 86400000);
  // cnToNumber 的口径（百/千/万）
  assert.equal(cnToNumber("两百"), 200);
  assert.equal(cnToNumber("一百零五"), 105);
  assert.equal(cnToNumber("一千"), 1000);
  assert.equal(cnToNumber("一万两千"), 12000);
  assert.equal(cnToNumber("二十三"), 23);
  assert.equal(cnToNumber("一百2"), null, "中阿混写不猜");
  assert.equal(cnToNumber("天气"), null, "认不出返回 null");
});

test("bug7: 「下个月10号 / 本月10号 / 这个月27号」不再退化成「下个月1日」", () => {
  // 改前：parseEvent → 12-01；parseRelativeTime → 12-01
  assert.equal(resolveEventAt("下个月10号复查", N1128).at, at(2026, 12, 10));
  assert.equal(resolveRelativeTime("下个月10号复查", N1128).at, at(2026, 12, 10));
  // 改前：resolveEventAt 对这两个返回 null
  assert.equal(resolveEventAt("本月10号交房租", N1128).at, at(2026, 11, 10));
  assert.equal(resolveEventAt("这个月27号前请他吃饭", N1128).at, at(2026, 11, 27));
});

test("bug8: 「本周X」是本周内的那个周几（可以已经过去），不顺延到下周", () => {
  // 2026-11-25 是周三；本周一是 11-23。改前返回 11-30（下周一）
  assert.equal(parseDueAt("本周一还钱", N1125), at(2026, 11, 23));
  assert.equal(parseDueAt("这周一还钱", N1125), at(2026, 11, 23));
  // 本周内还没到的周几仍是未来
  assert.equal(parseDueAt("本周五还钱", N1125), at(2026, 11, 27));
});

test("bug9: 裸「周X」取下一次出现，不落在过去", () => {
  // 2026-11-25 周三说「周一」→ 下一次是 11-30。改前返回 11-23（已过去 2 天）
  assert.equal(resolveRelativeTime("周一我出差", N1125).at, at(2026, 11, 30));
  assert.equal(resolveEventAt("周一我出差", N1125).at, at(2026, 11, 30));
  assert.equal(parseDueAt("周一还钱", N1125), at(2026, 11, 30));
  // 对照组：还没到的周几保持本周
  assert.equal(resolveRelativeTime("周五开会", N1125).at, at(2026, 11, 27));
  // 今天就是该周几 → 算下一次（下周）
  assert.equal(resolveRelativeTime("周三开会", N1125).at, at(2026, 12, 2));
});

test("bug10: 「上周X」要回到上周的那个周几，不是简单减 7 天", () => {
  // 2026-11-28 是周六；上周三是 11-18。改前返回 11-21（上周六）
  assert.equal(parseDueAt("上周三还钱", N1128), at(2026, 11, 18));
  assert.equal(resolveRelativeTime("上周三还钱", N1128).at, at(2026, 11, 18));
  // 只写「上周」没有周几时保持 −7 天
  assert.equal(parseDueAt("上周还钱", N1128), at(2026, 11, 21));
});

test("bug11: 「N个月后」月末溢出时钳到目标月最后一天", () => {
  // 改前：2026-01-31 + 1 个月 = 2026-03-03
  assert.equal(resolveRelativeTime("1个月后", N0131).at, at(2026, 2, 28));
  // 改前：2026-01-31 + 3 个月 = 2026-05-01
  assert.equal(resolveRelativeTime("3个月后", N0131).at, at(2026, 4, 30));
  // 目标月有该日时不变
  assert.equal(resolveRelativeTime("1个月后", at(2026, 1, 15)).at, at(2026, 2, 15));
});

test("bug12: 「明年」在闰日当天不回退成 03-01", () => {
  // 2028-02-29 的明年 = 2029-02-28（平年没有 29 日）。改前返回 2029-03-01
  assert.equal(resolveRelativeTime("明年", at(2028, 2, 29)).at, at(2029, 2, 28));
  // 普通日期不变
  assert.equal(resolveRelativeTime("明年", at(2026, 6, 15)).at, at(2027, 6, 15));
});

test("bug13: 「下下个月」不被当成「下个月」", () => {
  // 改前：从第二个「下」开始匹配成「下个月3号」→ 2026-12-03
  const r = resolveEventAt("下下个月3号", N1128);
  assert.ok(r, "应能解析下下个月3号");
  assert.equal(r.at, at(2027, 1, 3));
  assert.equal(resolveRelativeTime("下下个月3号", N1128).at, at(2027, 1, 3));
  // 对照：「下个月3号」仍是 12-03
  assert.equal(resolveEventAt("下个月3号", N1128).at, at(2026, 12, 3));
});

test("safeLocalDate: 不存在的日期返回 null，存在的返回 Date（含跨年归一化）", () => {
  assert.equal(safeLocalDate(2026, 10, 31), null, "11 月没有 31 日");
  assert.equal(safeLocalDate(2026, 1, 29), null, "2026 平年没有 2 月 29 日");
  assert.ok(safeLocalDate(2028, 1, 29), "2028 闰年有 2 月 29 日");
  assert.ok(safeLocalDate(2026, 11, 31), "12 月 31 日存在");
  const d = safeLocalDate(2026, 10, 28);
  assert.equal(d.getMonth(), 10);
  assert.equal(d.getDate(), 28);
});

test("不变量: 「明天/后天/大后天/今晚/明晚」行为与修复前一致（20:00 默认）", () => {
  assert.equal(resolveRelativeTime("明天开会", N1128).at, at(2026, 11, 29));
  assert.equal(resolveRelativeTime("后天开会", N1128).at, at(2026, 11, 30));
  assert.equal(resolveRelativeTime("大后天开会", N1128).at, at(2026, 12, 1));
  assert.equal(resolveRelativeTime("今晚开会", N1128).at, at(2026, 11, 28));
  assert.equal(resolveRelativeTime("明晚提醒我买香蕉", N1128).at, at(2026, 11, 29, 20));
  assert.equal(resolveRelativeTime("今天开会", N1128).at, at(2026, 11, 28));
  // parseDueAt 的同类
  assert.equal(parseDueAt("明天开会", N1128), at(2026, 11, 29));
  assert.equal(parseDueAt("后天开会", N1128), at(2026, 11, 30));
  assert.equal(parseDueAt("大后天开会", N1128), at(2026, 12, 1));
});

test("不变量: 不存在的日期整体返回 null，不静默进位（各入口一致）", () => {
  assert.equal(resolveRelativeTime("2026-02-30开会", N1128), null);
  assert.equal(resolveEventAt("2026-02-30开会", N1128), null);
  assert.equal(parseDueAt("2026-02-30开会", N1128), null);
  assert.equal(parseDueAt("2月30日交材料", N1128), null);
});
