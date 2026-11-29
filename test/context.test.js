import test from "node:test";
import assert from "node:assert/strict";
import { estimateTokens as tokenizeEstimate } from "../src/tokenize.js";
import {
  estimateTokens,
  buildMemoryBlock,
  buildSectionedBlock,
  buildSystemSection,
  allocateBudget,
} from "../src/context.js";

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();
const DAY = 86400000;

test("context: estimateTokens 与 tokenize.js 一致（CJK 1.5/字）", () => {
  assert.equal(estimateTokens, tokenizeEstimate);
  assert.equal(estimateTokens("你好世界"), 6);
  assert.equal(estimateTokens(""), 1);
});

test("buildMemoryBlock: 每行 - [id] (type, YYYY-MM-DD) summary，按 importance/时间排序", () => {
  const items = [
    {
      id: "mem_low",
      type: "episodic",
      summary: "周末去爬山",
      importance: 0.4,
      createdAt: NOW - 30 * DAY,
      updatedAt: NOW - 30 * DAY,
    },
    {
      id: "mem_high",
      type: "profile",
      summary: "喜欢美式咖啡",
      importance: 0.9,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  const block = buildMemoryBlock(items, { now: NOW });
  const lines = block.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "- [mem_high] (profile, 2026-10-23) 喜欢美式咖啡");
  assert.equal(lines[1], "- [mem_low] (episodic, 2026-09-23) 周末去爬山");
});

test("buildMemoryBlock: 空输入返回空字符串", () => {
  assert.equal(buildMemoryBlock([], { now: NOW }), "");
  assert.equal(buildMemoryBlock(null, { now: NOW }), "");
  assert.equal(buildMemoryBlock([null, undefined, {}], { now: NOW }), "");
});

test("buildMemoryBlock: 超预算截断条数，极小预算截断首行", () => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    id: "mem_" + index,
    type: "semantic",
    summary: "这是一条用于测试预算截断的记忆摘要内容" + index,
    importance: 0.5,
    createdAt: NOW,
    updatedAt: NOW,
  }));
  const full = buildMemoryBlock(many, { now: NOW, maxTokens: 100000 });
  assert.equal(full.split("\n").length, 20);

  const small = buildMemoryBlock(many, { now: NOW, maxTokens: 60 });
  assert.ok(small.split("\n").length < 20);
  assert.ok(small.split("\n").length >= 1);
  assert.ok(estimateTokens(small) <= 60);

  const tiny = buildMemoryBlock(many, { now: NOW, maxTokens: 20 });
  assert.ok(tiny.startsWith("- [mem_0]"));
  assert.ok(estimateTokens(tiny) <= 20);

  assert.equal(buildMemoryBlock(many, { now: NOW, maxTokens: 0 }), "");
});

test("buildSystemSection: 约 120 字静态说明，提示 memory_get/memory_search", () => {
  const section = buildSystemSection({});
  assert.equal(typeof section, "string");
  assert.ok(section.length > 50);
  assert.ok(section.includes("memory_get"));
  assert.ok(section.includes("memory_search"));
  assert.ok(section.includes("以用户为准"));
});

test("allocateBudget: 扣除 pin/output 后按 memoryMaxRatio 切分", () => {
  const budget = allocateBudget({ contextWindow: 32000, outputReserve: 4000, pinTokens: 2000 });
  assert.equal(budget.memoryTokens, 6500);
  assert.equal(budget.recentTokens, 19500);
  assert.equal(budget.available, 26000);

  const defaults = allocateBudget({});
  assert.equal(defaults.memoryTokens, 8000);
  assert.equal(defaults.recentTokens, 24000);

  const negative = allocateBudget({ contextWindow: 1000, outputReserve: 2000, pinTokens: 500 });
  assert.equal(negative.memoryTokens, 0);
  assert.equal(negative.recentTokens, 0);
});






// ---- P0：query 命中优先 / 单行截断 / 预算回流 ----

test("buildMemoryBlock: priorityIds（query 命中顺序）优先于 importance/时间", () => {
  const items = [
    {
      id: "mem_high",
      type: "profile",
      summary: "喜欢美式咖啡",
      importance: 0.95,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "mem_hit",
      type: "episodic",
      summary: "周末去爬山",
      importance: 0.3,
      createdAt: NOW - 90 * DAY,
      updatedAt: NOW - 90 * DAY,
    },
  ];
  const block = buildMemoryBlock(items, { now: NOW, priorityIds: ["mem_hit"] });
  assert.ok(block.startsWith("- [mem_hit]"), "query 命中应排第一，实际：\n" + block);
  assert.ok(block.includes("mem_high"), "其余记忆仍应保留");

  // 没有 priorityIds 时退回 importance/时间排序（旧行为）
  assert.ok(buildMemoryBlock(items, { now: NOW }).startsWith("- [mem_high]"));
});

test("buildMemoryBlock: lineMaxTokens 截断单行但保留 id/type 前缀", () => {
  const items = [
    {
      id: "mem_long",
      type: "episodic",
      summary: "这是一条很长的记忆内容用于验证单行截断不会吃光预算".repeat(10),
      importance: 0.5,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  const block = buildMemoryBlock(items, { now: NOW, maxTokens: 400, lineMaxTokens: 40 });
  assert.equal(block.split("\n").length, 1);
  assert.ok(block.startsWith("- [mem_long] (episodic, 2026-10-23) "), "前缀应保留，实际：" + block);
  assert.ok(estimateTokens(block) <= 40, "单行应被压到 40 token 内，实际 " + estimateTokens(block));
});

test("buildSectionedBlock: reflowKey 段吃掉其他段没用完的预算", () => {
  const queries = Array.from({ length: 6 }, (_, index) => ({
    id: "mem_q" + index,
    type: "semantic",
    summary: "用户喜欢乌龙茶并且周末常去爬山" + index,
    importance: 0.4,
    createdAt: NOW,
    updatedAt: NOW,
  }));
  const result = buildSectionedBlock(
    [
      {
        key: "pin",
        title: "固定档案",
        items: [{ id: "mem_pin", type: "profile", summary: "用户叫小林", importance: 0.9, createdAt: NOW }],
        maxTokens: 100,
      },
      { key: "query", title: "相关记忆", items: queries, maxTokens: 20 },
    ],
    { maxTokens: 200, now: NOW, reflowKey: "query" },
  );
  assert.ok(result.used.pin > 0);
  assert.ok(result.used.query > 20, "query 段应拿到 pin 段剩余预算，实际 " + result.used.query);
  assert.ok(result.kept.query > 1);
});
