import test from "node:test";
import assert from "node:assert/strict";

import {
  buildPhaseSummary,
  buildSessionSummary,
  isSummarizableLine,
  pickSummaryLines,
  shouldFlushSummary,
  summarizeLines,
  summaryKindOf,
} from "../src/summary.js";

test("summary: 疑问句/元问题/技术自述不进摘要", () => {
  assert.equal(isSummarizableLine("还有哪些没开始吗"), false);
  assert.equal(isSummarizableLine("你记得我上次说的吗？"), false);
  assert.equal(isSummarizableLine("继续"), false);
  assert.equal(isSummarizableLine("D:\\工作区\\companion-memory\\index.js"), false);
  assert.equal(isSummarizableLine("跑一下 npm test"), false);
  assert.equal(isSummarizableLine("我最近在准备日语 N2"), true);
});

test("summary: 去重、保序、裁剪", () => {
  const lines = [
    "我最近在准备日语 N2",
    "我最近在准备日语 N2",
    "周末想去爬山",
    "我喜欢喝乌龙茶",
  ];
  const picked = pickSummaryLines(lines, { maxLines: 5 });
  assert.deepEqual(picked, ["我最近在准备日语 N2", "周末想去爬山", "我喜欢喝乌龙茶"]);
  const text = summarizeLines(lines, { maxChars: 200 });
  assert.ok(text.includes("日语 N2"));
  assert.ok(!text.includes("N2；我最近在准备日语 N2"), "重复句不应出现两次");
});

test("summary: 超长行被裁剪到 maxChars", () => {
  const long = "我".repeat(300);
  const text = summarizeLines([long], { maxChars: 80 });
  assert.ok(text.length <= 80);
  assert.ok(text.endsWith("…"));
});

test("summary: 空输入与全噪声返回空串", () => {
  assert.equal(summarizeLines([]), "");
  assert.equal(summarizeLines(["吗？", "继续", "然后呢"]), "");
});

test("summary: flush 阈值（条数或空闲）", () => {
  const now = Date.now();
  assert.equal(shouldFlushSummary({ count: 0 }, { now }), false);
  assert.equal(shouldFlushSummary({ count: 8, lastAt: now }, { minMessages: 8, now }), true);
  assert.equal(shouldFlushSummary({ count: 3, lastAt: now }, { minMessages: 8, idleMs: 10000, now }), false);
  assert.equal(shouldFlushSummary({ count: 3, lastAt: now - 20000 }, { minMessages: 8, idleMs: 10000, now }), true);
  assert.equal(shouldFlushSummary({ count: 1, lastAt: now - 20000 }, { minMessages: 8, idleMs: 10000, now }), false);
});

test("summary: buildSessionSummary 产出 episodic + 来源指针", () => {
  const startedAt = Date.now() - 60_000;
  const item = buildSessionSummary({
    sessionId: "session-abc",
    lines: ["我最近在准备日语 N2", "周末想去爬山"],
    facts: ["用户喜欢乌龙茶"],
    startedAt,
    endedAt: Date.now(),
    messageCount: 2,
  });
  assert.ok(item);
  assert.equal(item.type, "episodic");
  assert.equal(item.meta.kind, "session-summary");
  assert.equal(item.meta.scope, "session:session-abc");
  assert.equal(item.meta.sessionId, "session-abc");
  assert.ok(item.summary.length <= 200);
  assert.ok(item.summary.includes("日语 N2"));
  assert.ok(item.content.includes("会话摘要"));
  assert.equal(item.source.kind, "companion-memory");
  assert.equal(summaryKindOf(item), "session-summary");
});

test("summary: 只有噪声时不产出会话摘要", () => {
  const item = buildSessionSummary({ sessionId: "s1", lines: ["还有哪些没开始吗", "继续"] });
  assert.equal(item, null);
});

test("summary: buildPhaseSummary 折叠多段会话", () => {
  const now = Date.now();
  const a = buildSessionSummary({ sessionId: "s1", lines: ["我最近在准备日语 N2"], startedAt: now - 3000, endedAt: now - 2000 });
  const b = buildSessionSummary({ sessionId: "s1", lines: ["周末想去爬山"], startedAt: now - 1000, endedAt: now });
  for (const item of [a, b]) {
    item.id = "mem_" + Math.random().toString(36).slice(2);
    item.createdAt = now;
  }
  const phase = buildPhaseSummary({ summaries: [a, b], scope: "session:s1", now });
  assert.ok(phase);
  assert.equal(phase.meta.kind, "phase-summary");
  assert.deepEqual(phase.meta.coveredIds, [a.id, b.id]);
  assert.ok(phase.summary.includes("日语 N2"));
  assert.equal(buildPhaseSummary({ summaries: [a] }), null);
});

test("summary: 面板重置后 summaryKindOf 对普通记忆返回空", () => {
  assert.equal(summaryKindOf({ meta: { kind: "other" } }), "");
  assert.equal(summaryKindOf({}), "");
});

test("summary: 事实与消息重复时摘要里只出现一次", () => {
  const item = buildSessionSummary({
    sessionId: "s-dup",
    lines: ["我最近在准备日语 N2", "我对花生过敏"],
    facts: ["我最近在准备日语 N2", "我对花生过敏", "用户喜欢乌龙茶"],
  });
  const n2 = (item.summary.match(/N2/gu) || []).length;
  assert.equal(n2, 1, "重复的事实不应再次拼接: " + item.summary);
  assert.ok(item.summary.includes("乌龙茶"), "新事实仍应保留");
});
