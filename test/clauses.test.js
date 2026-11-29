/**
 * clauses.test.js — 通用切分/主体/时间模块的回归测试。
 * 这些用例是**通用中文表达**，与任何具体评测语料无关。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { splitClauses, subjectOf, resolveRelativeTime, formatTime, isConditional } from "../src/clauses.js";

const NOW = new Date(2026, 3, 15, 14, 30, 0).getTime(); // 2026-04-15 14:30 本地时间（周三）

test("clauses: 长叙述句被切成小句，条件句不拆散", () => {
  const text = "外面风挺硬，屋里暖气早停了，坐着有点凉。只有休息日我才吃辣，工作日不碰。";
  const clauses = splitClauses(text);
  assert.ok(clauses.some((clause) => clause.includes("暖气早停了")), "逗号级小句应被切出");
  assert.ok(clauses.some((clause) => clause.startsWith("只有休息日")), "条件句应保持完整：" + clauses.join(" | "));
});

test("clauses: 话语标记切出新的语义单元", () => {
  const clauses = splitClauses("今天先这样吧，对了，我还欠你三件夜班见闻，另外明晚提醒我买香蕉");
  // 逗号已先行切开，"对了/另外"是独立小句（被最短长度过滤），关键是两件事实都还在。
  assert.ok(clauses.some((clause) => clause.includes("欠你三件夜班见闻")), clauses.join(" | "));
  assert.ok(clauses.some((clause) => clause.includes("提醒我买香蕉")), clauses.join(" | "));
  // 没有逗号时，话语标记仍能把「超长句」切开。
  // v0.6.8 起 maxChars 生效（以前是死参数）：短句整体保留，只有超过 maxChars 才按话语标记切。
  // 所以这里显式把阈值调小，验证「话语标记切分」这个机制本身仍然有效。
  const long = splitClauses("今天先这样吧对了我还欠你三件夜班见闻", { maxChars: 12 });
  assert.ok(long.length >= 2, long.join(" | "));
});

test("clauses: 短句不被切碎，空输入返回空数组", () => {
  assert.deepEqual(splitClauses("今天有点累。"), ["今天有点累"]);
  // v0.6.8：没有逗号、也不算长的句子不该被话语标记切碎（maxChars 现在是真参数）。
  assert.deepEqual(splitClauses("今天先这样吧对了我还欠你三件夜班见闻"), ["今天先这样吧对了我还欠你三件夜班见闻"]);
  assert.deepEqual(splitClauses(""), []);
  assert.deepEqual(splitClauses(null), []);
});

test("clauses: 主体归属——用户/助手/第三方/亲属", () => {
  assert.equal(subjectOf("我叫林阿元").kind, "user");
  assert.equal(subjectOf("你明天几点来").kind, "assistant");
  assert.equal(subjectOf("她离异，带一只橘猫").kind, "third_party");
  const mom = subjectOf("我妈腰不好，久坐得垫个小枕头");
  assert.equal(mom.kind, "third_party");
  assert.equal(mom.label, "妈");
  assert.equal(subjectOf("明天下午三点开会").kind, "unknown", "时间词开头不能当人名");
});

test("clauses: 第三方亲属不被认成用户自己", () => {
  assert.equal(subjectOf("我爸不吃芹菜").kind, "third_party");
  assert.notEqual(subjectOf("我不吃芹菜").kind, "third_party");
});

test("clauses: 相对时间按当前时间换算（明天/明晚/后天）", () => {
  const dd = resolveRelativeTime("明晚提醒我买香蕉", NOW);
  assert.ok(dd, "应能解析明晚");
  const date = new Date(dd.at);
  assert.equal(date.getDate(), 16, "明晚应是次日");
  assert.equal(date.getHours(), 20, "明晚应是 20 点");
});

test("clauses: 相对时间换算（下周三 / 三天后 / 月底）", () => {
  const nextWed = resolveRelativeTime("下周三交稿", NOW);
  assert.ok(nextWed);
  const wed = new Date(nextWed.at);
  assert.equal(wed.getDay(), 3, "应是周三");
  assert.ok(wed.getTime() > NOW + 3 * 86400000, "下周三至少在一周内");

  const threeDays = resolveRelativeTime("三天后复诊", NOW);
  assert.ok(threeDays);
  assert.equal(new Date(threeDays.at).getDate(), 18);

  const monthEnd = resolveRelativeTime("月底结账", NOW);
  assert.ok(monthEnd);
  assert.equal(new Date(monthEnd.at).getMonth(), 3, "月底仍在本月");
  assert.equal(new Date(monthEnd.at).getDate(), 30, "4 月有 30 天");
});

test("clauses: 明确日期优先于相对词", () => {
  const explicit = resolveRelativeTime("2026年5月1日之前写完", NOW);
  assert.ok(explicit);
  const date = new Date(explicit.at);
  assert.equal(date.getMonth(), 4);
  assert.equal(date.getDate(), 1);
});

test("clauses: 认不出的时间返回 null（不猜）", () => {
  assert.equal(resolveRelativeTime("今天天气不错", NOW).phrase, "今天");
  assert.equal(resolveRelativeTime("随便聊聊", NOW), null);
  assert.equal(resolveRelativeTime("", NOW), null);
});

test("clauses: formatTime 输出本地 YYYY-MM-DD HH:mm", () => {
  assert.equal(formatTime(NOW), "2026-04-15 14:30");
});

test("clauses: 条件识别", () => {
  assert.equal(isConditional("只有休息日我才吃辣"), true);
  assert.equal(isConditional("如果下雨就改期"), true);
  assert.equal(isConditional("今天我吃了面"), false);
});