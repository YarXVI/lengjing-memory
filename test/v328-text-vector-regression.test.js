import test from "node:test";
import assert from "node:assert/strict";

import { buildMemoryBlock, buildSectionedBlock } from "../src/context.js";
import { normalizeVector } from "../src/embed.js";

/*
 * v3.28 三项回归（文本渲染 + 向量）：
 *
 * 1. normalizeVector 用 filter 删掉非有限分量 → 向量维度变小 → cosine 维度不符恒 0
 *    → 该条记忆静默失去向量召回（无日志、面板也看不出来）。
 * 2. shrinkLine 按 UTF-16 码元截断 → 切出孤立代理（半个 emoji）→ prompt 里是乱码。
 * 3. eventDayValue 只算 month*100+date、丢弃年份 → 跨年时 01-02 < 12-31
 *    → 「保留较早、降级较晚」判反，较晚的事件反而成了权威。
 */

// 孤立代理对检测：高代理后面不跟低代理，或低代理前面没有高代理。
const ORPHAN_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const hasOrphanSurrogate = (text) => ORPHAN_SURROGATE.test(String(text || ""));

// ── 1. 向量归一化不得改变维度 ────────────────────────────────────────────────

test("v3.28 normalizeVector: 非有限分量置 0，维度保持不变（不再 filter 删掉）", () => {
  const vector = normalizeVector([1, NaN, 3]);
  assert.equal(vector.length, 3, "维度必须与原向量一致，filter 会把它压成 2 维");
  // 非法分量写成 0，与 quantizeVector 的写法一致。
  assert.equal(vector[1], 0);
  // 合法分量照常归一化（1/√10 与 3/√10）。
  assert.ok(Math.abs(vector[0] - 1 / Math.sqrt(10)) < 1e-12, String(vector[0]));
  assert.ok(Math.abs(vector[2] - 3 / Math.sqrt(10)) < 1e-12, String(vector[2]));

  // 维度没变，cosine 才不会因维度不符恒 0（这是本条修复的真正目的）。
  assert.equal(vector.length, 3);

  // 非有限值不止 NaN：Infinity/-Infinity/undefined 同样置 0，长度不变。
  const mixed = normalizeVector([Infinity, -Infinity, 0, 4]);
  assert.equal(mixed.length, 4);
  assert.deepEqual(mixed.slice(0, 3), [0, 0, 0]);
  assert.equal(mixed[3], 1);

  // 全 0（零向量）依旧返回同维度的全 0，且不能出现 NaN。
  const zero = normalizeVector([0, 0, 0]);
  assert.deepEqual(zero, [0, 0, 0]);
  assert.ok(zero.every((value) => Number.isFinite(value)), "零向量分支不得引入 NaN");

  // 非数组 / 空数组行为不变。
  assert.deepEqual(normalizeVector([]), []);
  assert.deepEqual(normalizeVector(null), []);
});

// ── 2. 单行截断不得切出孤立代理 ──────────────────────────────────────────────

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();

test("v3.28 buildMemoryBlock: 含 emoji 的长行按码点截断，不出现孤立代理", () => {
  const item = {
    id: "m1",
    type: "episodic",
    summary: "abc\u{1F600}def",
    importance: 0.5,
    createdAt: NOW,
    updatedAt: NOW,
  };
  // 修复前：lineMaxTokens=9 → `abc\ud83d`（孤立高代理）；=8 → 整行被丢成 ""。
  for (const lineMaxTokens of [5, 8, 9, 10, 11, 12, 20]) {
    const line = buildMemoryBlock([item], { now: NOW, maxTokens: 200, lineMaxTokens });
    assert.equal(hasOrphanSurrogate(line), false, `lineMaxTokens=${lineMaxTokens} 切出了孤立代理：${JSON.stringify(line)}`);
  }
  // 有余量时必须整行保留完整 emoji（截断只该发生在放不下的时候）。
  const full = buildMemoryBlock([item], { now: NOW, maxTokens: 200, lineMaxTokens: 10 });
  assert.ok(full.includes("abc\u{1F600}def"), JSON.stringify(full));
});

test("v3.28 buildMemoryBlock: 片段（clause）截断同样不切出孤立代理", () => {
  // 片段路径是 shrinkLine 里另一处 `text.slice(0, text.length - 4)`。
  // 用 "x😀" 重复：按 code unit 每次减 4 会停在 len=26，正好切在高代理后面 → 旧实现必出孤立代理。
  const long = "这是一段很长很长的正文用来满足片段渲染门槛，".repeat(12);
  const item = {
    id: "m2",
    type: "episodic",
    summary: long,
    content: long,
    importance: 0.6,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const clauseFocus = { m2: { text: "x\u{1F600}".repeat(10) } };
  for (const lineMaxTokens of [8, 10, 12, 14, 16]) {
    const line = buildMemoryBlock([item], { now: NOW, maxTokens: 400, lineMaxTokens, clauseFocus });
    assert.equal(hasOrphanSurrogate(line), false, `lineMaxTokens=${lineMaxTokens} 切出了孤立代理：${JSON.stringify(line)}`);
  }
  // 这条路径确实走的是片段渲染（正文里没有整段长摘要）。
  const line = buildMemoryBlock([item], { now: NOW, maxTokens: 400, lineMaxTokens: 12, clauseFocus });
  assert.ok(line.includes("x\u{1F600}"), JSON.stringify(line));
  assert.ok(!line.includes(long), "片段渲染不应回落到整条摘要");
});

// ── 3. 跨年同事件收敛：保留较早的、降级较晚的 ────────────────────────────────

const at = (year, month, day, hour = 20) => new Date(year, month - 1, day, hour, 0, 0).getTime();
const item = (id, summary, createdAt, meta, entities) => ({
  id,
  type: "episodic",
  summary,
  createdAt,
  importance: 0.6,
  status: "active",
  entities,
  meta,
});

// 同事件（都含「搬家」+ entities:['小周']），事件日跨年：2026-12-31 与 2027-01-02。
const EARLY = item(
  "a",
  "小周帮我搬家，三箱资料搬上二楼，忙了一整天",
  at(2027, 1, 5, 10),
  { eventAt: at(2026, 12, 31) },
  ["小周"],
);
const LATE = item(
  "b",
  "小周帮我搬家那天特别顺利，三箱资料全搬上二楼",
  at(2027, 1, 6, 10),
  { eventAt: at(2027, 1, 2) },
  ["小周"],
);

const renderLines = (items) => buildSectionedBlock(
  [{ key: "query", items }],
  { maxTokens: 1200, now: at(2027, 1, 7, 10) },
).block.split("\n");

const lineOf = (lines, id) => {
  const hit = lines.find((line) => line.includes(`[${id}]`));
  assert.ok(hit, `找不到 id=${id} 的行：\n${lines.join("\n")}`);
  return hit;
};

for (const [label, items] of [["a,b", [EARLY, LATE]], ["b,a", [LATE, EARLY]]]) {
  test(`v3.28 跨年事件日: 输入顺序 ${label} 都保留 12-31、降级 01-02`, () => {
    const lines = renderLines(items);
    assert.equal(lines.length, 2, "收敛只改标签，不删行");
    // 较早的 2026-12-31 保留为权威事件日。
    const kept = lineOf(lines, "a");
    assert.ok(kept.includes("事件 12-31 周四"), kept);
    assert.ok(!kept.includes("另有说法"), "较早的 12-31 不该被降级：" + kept);
    // 较晚的 2027-01-02 降级为「另有说法」。
    const alt = lineOf(lines, "b");
    assert.ok(alt.includes("另有说法：01-02"), alt);
    assert.ok(!alt.includes("事件 01-02"), "较晚的 01-02 不该当权威：" + alt);
  });
}
