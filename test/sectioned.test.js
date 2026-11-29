import test from "node:test";
import assert from "node:assert/strict";

import { buildSectionedBlock, estimateTokens, resolveMemoryBudget } from "../src/context.js";

const item = (id, summary, importance = 0.7, type = "semantic", createdAt = Date.now()) => ({
  id,
  type,
  summary,
  importance,
  createdAt,
  status: "active",
});

test("sectioned: 总 token 不超过预算，且按顺序分段", () => {
  const sections = [
    { key: "session", title: "会话摘要", items: [item("s1", "会话：用户准备日语 N2", 0.6, "episodic")], maxTokens: 80 },
    { key: "query", title: "相关记忆", items: [item("q1", "用户喜欢乌龙茶"), item("q2", "用户周末去爬山")], maxTokens: 120 },
    { key: "pin", title: "固定档案", items: [item("p1", "用户叫小林", 0.9, "profile")], maxTokens: 80 },
  ];
  const result = buildSectionedBlock(sections, { maxTokens: 200 });
  assert.ok(result.tokens <= 200, "block tokens " + result.tokens + " 超预算");
  assert.ok(result.block.includes("[会话摘要]"));
  assert.ok(result.block.indexOf("[会话摘要]") < result.block.indexOf("[相关记忆]"));
  assert.ok(result.used.session > 0 && result.used.query > 0);
});

test("sectioned: 单段时不加标题，空段被跳过", () => {
  const single = buildSectionedBlock([{ key: "query", title: "相关记忆", items: [item("a", "用户喜欢乌龙茶")] }], { maxTokens: 100 });
  assert.ok(!single.block.includes("[相关记忆]"));
  const empty = buildSectionedBlock([
    { key: "session", title: "会话摘要", items: [] },
    { key: "query", title: "相关记忆", items: [item("a", "用户喜欢乌龙茶")] },
  ], { maxTokens: 100 });
  assert.equal(Object.keys(empty.used).length, 1);
});

test("sectioned: 预算 0 或全空返回空块", () => {
  assert.equal(buildSectionedBlock([{ key: "a", items: [item("x", "内容")] }], { maxTokens: 0 }).block, "");
  assert.equal(buildSectionedBlock([], { maxTokens: 100 }).block, "");
  assert.equal(buildSectionedBlock([{ key: "a", items: [] }], { maxTokens: 100 }).block, "");
});

test("sectioned: 前一段用不完的预算留给后一段", () => {
  const sections = [
    { key: "pin", title: "固定档案", items: [item("p1", "短", 0.9, "profile")], maxTokens: 100 },
    { key: "query", title: "相关记忆", items: [item("q1", "用户喜欢乌龙茶并且周末常去爬山和露营"), item("q2", "用户最近在准备日语 N2 考试")], maxTokens: 80 },
  ];
  const result = buildSectionedBlock(sections, { maxTokens: 200 });
  assert.ok(result.tokens <= 200);
  assert.ok(result.block.includes("乌龙茶"), "后一段应拿到剩余预算");
});

test("sectioned: 单行超预算时被截断而不是整段丢弃", () => {
  const long = "我".repeat(500);
  const result = buildSectionedBlock([{ key: "query", items: [item("x", long)] }], { maxTokens: 60 });
  assert.ok(result.tokens <= 60);
  assert.ok(result.block.length > 0);
});

test("budget: 配置值受窗口约束，0 表示关闭", () => {
  assert.equal(resolveMemoryBudget({ configured: 400, contextWindow: 32000 }), 400);
  assert.equal(resolveMemoryBudget({ configured: 400, contextWindow: 1000 }), 250);
  assert.equal(resolveMemoryBudget({ configured: 400, contextWindow: 200 }), 80);
  assert.equal(resolveMemoryBudget({ configured: 0, contextWindow: 32000 }), 0);
  assert.equal(resolveMemoryBudget({ configured: 400, contextWindow: 32000, memoryMaxRatio: 0.01 }), 320);
});
