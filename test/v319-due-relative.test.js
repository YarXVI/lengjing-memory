import test from "node:test";
import assert from "node:assert/strict";
import { buildMemoryBlock } from "../src/context.js";

// ───────── v3.19：到期标记补相对天数（「证据在块里却没用对」专题的方向 C） ─────────
const NOW = new Date(2026, 8, 18, 20, 0, 0).getTime(); // 2026-09-18 20:00
const DUE_IN = (days) => NOW + days * 86400000;

function lineOf(dueAt) {
  const block = buildMemoryBlock([{
    id: "m1", type: "commitment", summary: "借了一百二交水电，说月底前还",
    content: "借了一百二交水电，说月底前还", createdAt: NOW, importance: 0.8, confidence: 0.8,
    entities: [], keywords: [], meta: { dueAt },
  }], { now: NOW, maxTokens: 400 });
  return block;
}

test("v3.19 到期标记: 未来日期带相对天数（模型不该自己做日期减法）", () => {
  const line = lineOf(DUE_IN(12));
  assert.match(line, /还有 12 天/, "未来到期必须写「还有 N 天」：" + line);
});

test("v3.19 到期标记: 今天/明天保持原样（不重复说「还有 0/1 天」）", () => {
  assert.match(lineOf(DUE_IN(0)), /今天到期/);
  assert.match(lineOf(DUE_IN(1)), /明天到期/);
  assert.ok(!/还有 0 天|还有 1 天/.test(lineOf(DUE_IN(1))), "明天不该再写相对天数");
});

test("v3.19 到期标记: 过去日期不写负数天数", () => {
  const line = lineOf(DUE_IN(-5));
  assert.ok(!/还有 -/.test(line), "过去日期不该写负数：" + line);
  assert.match(line, /到期/);
});