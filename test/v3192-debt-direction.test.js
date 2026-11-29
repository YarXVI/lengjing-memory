import test from "node:test";
import assert from "node:assert/strict";
import { buildMemoryBlock } from "../src/context.js";

// ───── v3.19.2：借/欠方向标记（默认关，实测净负；这里只验证判据正确性） ─────
const NOW = Date.parse("2026-11-17T20:00:00+08:00");
function tagsOf(text, opts = {}) {
  const block = buildMemoryBlock([{
    id: "m1", type: "commitment", summary: text, content: text,
    createdAt: NOW, importance: 0.8, confidence: 0.8, entities: [], keywords: [], meta: {},
  }], { now: NOW, maxTokens: 400, ...opts });
  const m = block.match(/〔(.*)〕/);
  return m ? m[1] : "";
}

test("v3.19.2 债务方向: 默认关闭 —— 不开启时不输出任何方向标记", () => {
  for (const text of ["阿雪找我借了一百二交水电", "阿岚欠我二百", "还欠刘叔十八块"]) {
    assert.ok(!/我方/.test(tagsOf(text)), "默认不该标方向：" + text);
  }
});

test("v3.19.2 债务方向: 开启后 钱从我这里出去 → 我方借出", () => {
  for (const text of ["阿雪找我借了一百二交水电", "借给小周五十", "田恬借我一块软木瑜伽砖"]) {
    assert.match(tagsOf(text, { debtDirection: true }), /我方借出/, "应标我方借出：" + text);
  }
});

test("v3.19.2 债务方向: 开启后 钱到我这里 → 我方应收；我欠别人 → 我方欠出", () => {
  assert.match(tagsOf("阿岚欠我二百，二月一号还", { debtDirection: true }), /我方应收/);
  assert.match(tagsOf("还欠刘叔十八块，后天去补上", { debtDirection: true }), /我方欠出/);
});

test("v3.19.2 债务方向: 方向不明 / 非债务 → 不标（宁可不标也不标错）", () => {
  for (const text of ["我借了他五十", "借住她家两天", "今天天气不错"]) {
    assert.ok(!/我方/.test(tagsOf(text, { debtDirection: true })), "不该标方向：" + text);
  }
});