import test from "node:test";
import assert from "node:assert/strict";
import { tokenize } from "../src/tokenize.js";
import { scoreItem, mmr } from "../src/retrieve.js";

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();
const DAY = 86400000;
let seq = 0;

function makeItem(overrides = {}) {
  seq += 1;
  const base = {
    id: "mem_retrieve_" + seq,
    type: "semantic",
    content: "",
    summary: "",
    entities: [],
    keywords: [],
    importance: 0.5,
    confidence: 0.7,
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    lastAccess: 0,
    accessCount: 0,
    meta: {},
  };
  return { ...base, ...overrides };
}

test("scoreItem: 中文 token 命中，返回 score 与 hit reasons", () => {
  const item = makeItem({
    type: "profile",
    summary: "喜欢美式咖啡",
    content: "用户喜欢喝美式咖啡，不加糖",
    entities: ["咖啡"],
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
  });
  const result = scoreItem(item, tokenize("咖啡"), { now: NOW });
  assert.ok(result.score > 0);
  assert.ok(Array.isArray(result.reasons));
  assert.ok(result.reasons.some((reason) => reason.includes("hit:咖啡")));
  assert.ok(result.reasons.length <= 8);
  assert.ok(result.reasons[0].startsWith("hit:"));
});

test("scoreItem: summary/entities 命中权重 2x，高于 content 1x", () => {
  const query = tokenize("咖啡");
  const inSummary = makeItem({ summary: "咖啡", content: "与查询无关的内容" });
  const inEntities = makeItem({ summary: "无关摘要", content: "无关内容", entities: ["咖啡"] });
  const inContent = makeItem({ summary: "无关摘要", content: "咖啡" });
  const summaryScore = scoreItem(inSummary, query, { now: NOW }).score;
  const entityScore = scoreItem(inEntities, query, { now: NOW }).score;
  const contentScore = scoreItem(inContent, query, { now: NOW }).score;
  assert.ok(summaryScore > contentScore);
  assert.ok(entityScore > contentScore);
  assert.ok(Math.abs(summaryScore - entityScore) < 1e-12);
});

test("scoreItem: idf 加权（命中高 idf token 得分更高）", () => {
  const item = makeItem({ summary: "咖啡", content: "咖啡" });
  const query = ["咖啡", "茶"];
  const flat = scoreItem(item, query, { now: NOW, idf: new Map([["咖啡", 1], ["茶", 1]]) }).score;
  const weighted = scoreItem(item, query, { now: NOW, idf: new Map([["咖啡", 2], ["茶", 1]]) }).score;
  assert.ok(weighted > flat);
  assert.ok(Math.abs(weighted / flat - 4 / 3) < 1e-9);
});

test("scoreItem: 类型先验 commitment/profile 高于 semantic，未完成承诺再加成", () => {
  const query = tokenize("咖啡");
  const common = { summary: "咖啡", content: "咖啡", importance: 0.5, confidence: 0.7 };
  const semantic = scoreItem(makeItem({ ...common, type: "semantic" }), query, { now: NOW }).score;
  const profile = scoreItem(makeItem({ ...common, type: "profile" }), query, { now: NOW }).score;
  const commitmentOpen = scoreItem(
    makeItem({ ...common, type: "commitment", meta: { status: "open" } }),
    query,
    { now: NOW },
  ).score;
  const commitmentDone = scoreItem(
    makeItem({ ...common, type: "commitment", meta: { status: "done" } }),
    query,
    { now: NOW },
  ).score;
  assert.ok(Math.abs(profile / semantic - 1.15) < 1e-9);
  assert.ok(Math.abs(commitmentOpen / semantic - 1.38) < 1e-9);
  assert.ok(commitmentOpen > commitmentDone);
});

test("scoreItem: 时间衰减 exp(-Δdays/180)，最低 0.3", () => {
  const query = tokenize("咖啡");
  const common = { summary: "咖啡", content: "咖啡" };
  const fresh = scoreItem(makeItem({ ...common, createdAt: NOW, updatedAt: NOW }), query, { now: NOW }).score;
  const old = scoreItem(
    makeItem({ ...common, createdAt: NOW - 180 * DAY, updatedAt: NOW - 180 * DAY }),
    query,
    { now: NOW },
  ).score;
  const ancient = scoreItem(
    makeItem({ ...common, createdAt: NOW - 1000 * DAY, updatedAt: NOW - 1000 * DAY }),
    query,
    { now: NOW },
  ).score;
  assert.ok(fresh > old);
  assert.ok(Math.abs(old / fresh - Math.exp(-1)) < 1e-9);
  assert.ok(Math.abs(ancient / fresh - 0.3) < 1e-9);
});

test("scoreItem: importance/confidence 乘数 0.7+0.3x", () => {
  const query = tokenize("咖啡");
  const common = { summary: "咖啡", content: "咖啡" };
  const low = scoreItem(makeItem({ ...common, importance: 0, confidence: 0 }), query, { now: NOW }).score;
  const high = scoreItem(makeItem({ ...common, importance: 1, confidence: 1 }), query, { now: NOW }).score;
  assert.ok(Math.abs(high / low - 1 / 0.49) < 1e-9);
});

test("scoreItem: 空查询/无命中/空 item 均返回 0 分", () => {
  const item = makeItem({ summary: "咖啡", content: "咖啡" });
  assert.equal(scoreItem(item, [], { now: NOW }).score, 0);
  assert.equal(scoreItem(item, tokenize("完全无关主题xyz"), { now: NOW }).score, 0);
  assert.equal(scoreItem(null, tokenize("咖啡"), { now: NOW }).score, 0);
});

test("mmr: 先去冗余再按相关度，lambda=1 退化为纯相关度排序", () => {
  const similarA = { id: "a", summary: "咖啡 美式 拿铁 饮品", content: "咖啡 美式 拿铁 饮品" };
  const similarB = { id: "b", summary: "咖啡 美式 拿铁 饮品", content: "咖啡 美式 拿铁 饮品" };
  const distinct = { id: "c", summary: "天气 晴朗 徒步", content: "天气 晴朗 徒步" };
  const wrapped = [
    { item: similarA, score: 1.0, reasons: [] },
    { item: similarB, score: 0.95, reasons: [] },
    { item: distinct, score: 0.8, reasons: [] },
  ];
  assert.deepEqual(mmr(wrapped, 0.7).map((entry) => entry.item.id), ["a", "c", "b"]);
  assert.deepEqual(mmr(wrapped, 1).map((entry) => entry.item.id), ["a", "b", "c"]);
  assert.deepEqual(mmr([], 0.7), []);
  assert.deepEqual(mmr([wrapped[0]], 0.7).map((entry) => entry.item.id), ["a"]);
});

test("mmr: 支持裸 item 数组并保持输入类型", () => {
  const items = [{ id: "a", summary: "咖啡" }, { id: "b", summary: "咖啡" }, { id: "c", summary: "天气" }];
  const ordered = mmr(items, 0.7);
  assert.equal(ordered.length, 3);
  assert.equal(typeof ordered[0].summary, "string");
  assert.equal(ordered[0].item, undefined);
});
