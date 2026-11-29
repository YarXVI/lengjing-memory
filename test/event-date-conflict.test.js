import test from "node:test";
import assert from "node:assert/strict";

import { buildSectionedBlock } from "../src/context.js";

/*
 * v3.15：块内「同一事件、两个事件日」收敛（该题 系列）。
 *
 * 同一件事被复述两次、各自解析出不同事件日时，两行都进块且各带一个事件日标签，
 * 模型无法消歧（答成较晚的 11-20）。converge 规则：同实体 + 同动作词 + 事件日不同
 * → 保留最早的事件日，其余行标签改写为「另有说法：…」（只改标签，不删行、不改正文）。
 */

const at = (month, day, hour = 20) => new Date(2026, month - 1, day, hour, 0, 0).getTime();

const item = (id, summary, createdAt, meta = {}, entities = [], extra = {}) => ({
  id,
  type: "episodic",
  summary,
  createdAt,
  importance: 0.6,
  status: "active",
  entities,
  meta,
  ...extra,
});

const render = (items, options = {}) => buildSectionedBlock(
  [{ key: "query", items }],
  { maxTokens: 1200, ...options },
).block;

const linesOf = (block) => block.split("\n");

const lineWith = (block, needle) => {
  const hit = linesOf(block).find((line) => line.includes(needle));
  assert.ok(hit, `找不到包含「${needle}」的行：\n${block}`);
  return hit;
};

// 该题 的真实两行：搬家被复述两次，11-13（11-16 说）与 11-20（11-29 说）。
const G067_USER = "上周五搬家，我网购那堆纸箱全用上了，石头搬的，特别结实";
const G067_REPEAT = "上周五搬家那天纸箱立大功，石头哥搬得也顺利";

test("事件日冲突: 同实体+同动作+不同 eventAt → 保留最早，另一行标「另有说法」", () => {
  const block = render([
    item("a", G067_USER, at(11, 16), { eventAt: at(11, 13) }, ["石头"]),
    item("b", G067_REPEAT, at(11, 29), { eventAt: at(11, 20) }, ["石头哥"]),
  ]);
  const lines = linesOf(block);
  assert.equal(lines.length, 2, "收敛不得删行");
  // 最早的事件日（11-13）保留为确定事件日，且不带「另有说法」。
  const kept = lineWith(block, "网购那堆纸箱");
  // v3.19.1 起事件日后面会追加「已过去N天」（确定性运算外置），所以用前缀匹配而非全等。
  assert.ok(kept.includes("事件 11-13 周五"), kept);
  assert.ok(!kept.includes("另有说法"), kept);
  // 较晚的事件日（11-20）改为「另有说法」，仍保留周X，方便定位。
  const alt = lineWith(block, "纸箱立大功");
  assert.ok(alt.includes("另有说法：11-20 周五"), alt);
  assert.ok(!alt.includes("事件 11-20 周五"), alt);
  // 正文一个字都不动。
  assert.ok(block.includes(G067_USER), block);
  assert.ok(block.includes(G067_REPEAT), block);
});

test("事件日冲突: resolvedAt（〔→ MM-DD HH:mm〕）同样收敛", () => {
  const block = render([
    item("a", G067_USER, at(11, 16), { resolvedAt: at(11, 13) }),
    item("b", G067_REPEAT, at(11, 29), { resolvedAt: at(11, 20) }),
  ]);
  assert.ok(lineWith(block, "网购那堆纸箱").includes("〔→ 11-13 20:00〕"), block);
  assert.ok(lineWith(block, "纸箱立大功").includes("另有说法：11-20 20:00"), block);
});

test("事件日冲突: 只改事件日标签，行内其它标签原样保留", () => {
  const block = render([
    item("a", G067_USER, at(11, 16), { resolvedAt: at(11, 13) }),
    item("b", G067_REPEAT, at(11, 29), { resolvedAt: at(11, 20), subject: "assistant" }, [], {
      source: { kind: "assistant", ref: "s-a-1" },
    }),
  ]);
  assert.ok(
    lineWith(block, "纸箱立大功").includes("〔我的话；助手推断·低信任；另有说法：11-20 20:00〕"),
    block,
  );
});

test("事件日冲突: 同实体+不同动作 → 不动", () => {
  const block = render([
    item("a", "上周五陪阿雪去体检", at(11, 16), { eventAt: at(11, 13) }, ["阿雪"]),
    item("b", "下周三陪阿雪复查", at(11, 20), { eventAt: at(11, 25) }, ["阿雪"]),
  ]);
  assert.ok(!block.includes("另有说法"), block);
  assert.ok(lineWith(block, "体检").includes("事件 11-13"));
  assert.ok(lineWith(block, "复查").includes("事件 11-25"));
});

test("事件日冲突: 无事件日（没有 eventAt/resolvedAt）→ 不动", () => {
  const block = render([
    item("a", G067_USER, at(11, 16)),
    item("b", G067_REPEAT, at(11, 29)),
  ]);
  assert.equal(linesOf(block).length, 2);
  assert.ok(!block.includes("另有说法"), block);
  assert.ok(!block.includes("事件"), block);
});

test("事件日冲突: 只有一行有事件日 → 不动", () => {
  const block = render([
    item("a", G067_USER, at(11, 16), { eventAt: at(11, 13) }, ["石头"]),
    item("b", G067_REPEAT, at(11, 29), {}, ["石头"]),
  ]);
  assert.ok(!block.includes("另有说法"), block);
  assert.ok(lineWith(block, "网购那堆纸箱").includes("事件 11-13"));
});

test("事件日冲突: 同一事件日（标签格式不同也不动）", () => {
  const block = render([
    item("a", G067_USER, at(11, 16), { eventAt: at(11, 13) }, ["石头"]),
    item("b", G067_REPEAT, at(11, 29), { resolvedAt: at(11, 13) }, ["石头"]),
  ]);
  assert.ok(!block.includes("另有说法"), block);
  assert.ok(lineWith(block, "网购那堆纸箱").includes("事件 11-13"));
  assert.ok(lineWith(block, "纸箱立大功").includes("→ 11-13 20:00"));
});

test("事件日冲突: 不同实体 → 不动", () => {
  const block = render([
    item("a", "上周五帮阿雪搬家，纸箱全用上", at(11, 16), { eventAt: at(11, 13) }, ["阿雪"]),
    item("b", "上周五帮石头搬家，纸箱立大功", at(11, 20), { eventAt: at(11, 20) }, ["石头"]),
  ]);
  assert.ok(!block.includes("另有说法"), block);
});

test("事件日冲突: 跨段不收敛（只在段内扫描）", () => {
  const result = buildSectionedBlock([
    { key: "session", title: "会话摘要", items: [item("a", G067_USER, at(11, 16), { eventAt: at(11, 13) }, ["石头"])] },
    { key: "query", title: "相关记忆", items: [item("b", G067_REPEAT, at(11, 29), { eventAt: at(11, 20) }, ["石头"])] },
  ], { maxTokens: 1200 });
  assert.ok(!result.block.includes("另有说法"), result.block);
});

test("事件日冲突: 保留最早的事件日，与行序无关", () => {
  // 较早的 eventAt 挂在较晚创建的条目上：排序后它可能在后，仍必须保留它。
  const block = render([
    item("a", G067_REPEAT, at(11, 29), { eventAt: at(11, 20) }, ["石头"]),
    item("b", G067_USER, at(11, 16), { eventAt: at(11, 13) }, ["石头"]),
  ]);
  assert.ok(!lineWith(block, "网购那堆纸箱").includes("另有说法"), block);
  assert.ok(lineWith(block, "纸箱立大功").includes("另有说法：11-20"), block);
});

test("事件日冲突: 三行同一事件只保留最早，其余两行都标「另有说法」", () => {
  const block = render([
    item("a", "上周五搬家，网购纸箱全用上，石头搬的", at(11, 16), { eventAt: at(11, 13) }, ["石头"]),
    item("b", "上周五搬家，纸箱立大功，石头哥搬得顺利", at(11, 29), { eventAt: at(11, 20) }, ["石头"]),
    item("c", "上周五搬家，纸箱特别结实，石头出力", at(11, 30), { eventAt: at(11, 27) }, ["石头"]),
  ]);
  const lines = linesOf(block);
  assert.equal(lines.length, 3, "三行都要在");
  assert.equal(lines.filter((line) => line.includes("另有说法")).length, 2, block);
  assert.equal(lines.filter((line) => line.includes("事件 11-13")).length, 1, block);
});

test("事件日冲突: 没有显式 entities 时，靠正文内容片段识别同一实体", () => {
  // M01 真实条目的 entities 是空的（实测覆盖率不足），这条保证默认路径也生效。
  const block = render([
    item("a", G067_USER, at(11, 16), { eventAt: at(11, 13) }, []),
    item("b", G067_REPEAT, at(11, 29), { eventAt: at(11, 20) }, []),
  ]);
  assert.ok(lineWith(block, "网购那堆纸箱").includes("事件 11-13"), block);
  assert.ok(lineWith(block, "纸箱立大功").includes("另有说法：11-20"), block);
});

test("事件日冲突: 同动作+同实体但正文没有第二处重合 → 不收敛（保守，避免误伤）", () => {
  // 只有「阿雪」一个重合片段不足以证明是同一件事（重复体检就是这种形态）。
  const block = render([
    item("a", "上个月陪阿雪体检", at(10, 16), { eventAt: at(10, 12) }, []),
    item("b", "这周三陪阿雪体检", at(11, 20), { eventAt: at(11, 18) }, []),
  ]);
  assert.ok(!block.includes("另有说法"), block);
});

// ── (b) 行内自洽：同一行「事件 MM-DD 周X」与〔→ MM-DD HH:mm〕日期/星期不一致 ──────────
//
// 2026-11-28 移除：这一组用例断言的是 `options.eventTagSelfHeal` 打开的「行内自洽」分支。
// 该开关在生产链路上**从未被 index.js 传入**（`buildSectionedBlock` 的实参表里没有它），
// 也就是这段代码永远是死的；本次已把死分支删除，因此依赖它的 3 个用例一并移除。
// 保留下面的用例：它们验证的是**不依赖该开关**的跨行收敛行为（(a) 类），仍然有效。

test("行内自洽: 两个标签本来就一致 → 不动", () => {
  const block = render([
    item("a", "上周五搬家，纸箱全用上", at(11, 16), {
      eventAt: at(11, 13),
      resolvedAt: at(11, 13),
    }),
  ]);
  assert.ok(block.includes("→ 11-13 20:00；事件 11-13 周五"), block);
});

test("行内自洽: 只有事件标签（没有〔→〕）→ 不动，不猜年份、不改星期", () => {
  const block = render([
    item("a", "上周五搬家，纸箱全用上", at(11, 16), { eventAt: at(11, 20) }),
  ]);
  assert.ok(block.includes("事件 11-20 周五"), block);
});

test("事件日冲突: entities 抽取噪声（把时间短语当实体）时，回退正文片段仍能收敛", () => {
  // M01 真实条目：commitment 的 entities 是 "周五每天一罐"（噪声），episodic 的 entities 是空。
  const block = render([
    item(
      "a",
      "今天小周帮我把三箱资料搬上二楼了，我答应请他喝一周冰可乐，周一到周五每天一罐，三块一罐",
      at(11, 17),
      { resolvedAt: at(11, 16) },
      ["周五每天一罐"],
    ),
    item("b", "今天小周帮我把三箱资料搬上二楼了", at(11, 17), { resolvedAt: at(11, 17) }, []),
  ]);
  assert.ok(block.includes("→ 11-16 20:00"), block);
  assert.ok(!lineWith(block, "请他喝一周冰可乐").includes("另有说法"), block);
  assert.ok(lineWith(block, "二楼了 〔").includes("另有说法：11-17 20:00"), block);
});
