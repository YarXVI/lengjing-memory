
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();

/** 临时目录（每个用例一个，结束即删）。 */
function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v317-noise-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ───────────────── v3.17：噪声四方向（三个默认关闭的开关 + 一个核实） ─────────────────

test('v3.17 方向1: minCoverage 门槛默认不生效，开启后短查询仍走并集', async (t) => {
  const { MemoryStore } = await import("../src/store.js");
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  store.add({ content: "咪咪今天刚称过是八斤半", type: "semantic", summary: "咪咪体重八斤半" });
  store.add({ content: "小柯说咪咪刚刚好不算胖", type: "semantic", summary: "小柯评价" });
  store.add({ content: "周末去看展", type: "commitment", summary: "周末看展" });

  // 默认（minCoverage=0）：查询任意一个词都能进候选
  const base = store.search("咪咪 小柯 看展", { k: 10 });
  assert.ok(base.length >= 2, "默认应走并集，至少命中两条");

  // 开启 minCoverage=2：实词 ≥3 时要求共现 2 词
  const strict = store.search("咪咪 小柯 看展", { k: 10, minCoverage: 2 });
  assert.ok(strict.length <= base.length, "门槛只能减少候选，不能增加");
  for (const hit of strict) {
    const text = String(hit.item.summary || "") + String(hit.item.content || "");
    const words = ["咪咪", "小柯", "看展"].filter((w) => text.includes(w));
    assert.ok(words.length >= 2, "进入候选的条目必须命中 ≥2 个实词：" + hit.item.summary);
  }

  // 短查询（≤2 实词）：门槛不生效，行为与默认一致
  const shortBase = store.search("咪咪 小柯", { k: 10 });
  const shortStrict = store.search("咪咪 小柯", { k: 10, minCoverage: 2 });
  assert.equal(shortStrict.length, shortBase.length, "短查询不该被门槛影响");
  store.close();
});

test('v3.17 方向2: coverageWeight 默认 0.4，提高后单词命中相对变弱', async (t) => {
  const { scoreItem } = await import("../src/retrieve.js");
  // 两条候选：A 命中 1/3 词，B 命中 2/3 词
  const a = { id: "a", type: "semantic", summary: "咪咪", content: "咪咪" };
  const b = { id: "b", type: "semantic", summary: "咪咪 小柯", content: "咪咪 小柯" };
  const toks = ["咪咪", "小柯", "八斤半"];
  const idf = new Map(toks.map((x) => [x, 1.5]));
  const sA1 = scoreItem(a, toks, { now: NOW, idf, total: 10 }).score;
  const sB1 = scoreItem(b, toks, { now: NOW, idf, total: 10 }).score;
  const sA2 = scoreItem(a, toks, { now: NOW, idf, total: 10, coverageWeight: 0.7 }).score;
  const sB2 = scoreItem(b, toks, { now: NOW, idf, total: 10, coverageWeight: 0.7 }).score;
  // 提高 coverage 权重后，单词命中的 A 相对 B 的比例应当下降
  assert.ok(sA2 / sB2 <= sA1 / sB1 + 1e-9, "coverageWeight 提高后单词命中的相对分不该上升");
});

test('v3.17 方向3: 零重合组第二道门槛（dropZeroOverlapBelowMedian）已移除，传不传都不删条目', async () => {
  // 2026-11-28 变更：该门槛原本由 `options.dropZeroOverlapBelowMedian` 打开，
  // 但生产链路（index.js 的 prioritizeByRelevance 调用）**从不传这个键**，
  // 所以它等于恒关闭。本次删除了这段死分支，行为与「恒 false」逐字符一致：
  // 只按 nonLexicalKeep 保底、不丢弃任何条目。本用例随之改为断言这一点。
  const { prioritizeByRelevance } = await import("../src/context.js");
  const items = [
    { id: "rel1", content: "咪咪八斤半", summary: "咪咪体重", score: 9 },
    { id: "rel2", content: "小柯说刚好", summary: "小柯", score: 5 },
    { id: "zero-hi", content: "猫粮快没了", summary: "猫粮", score: 20 },
    { id: "zero-lo", content: "明天下雨", summary: "天气", score: 1 },
  ];
  const q = "咪咪 小柯";
  const off = prioritizeByRelevance(items, q, { nonLexicalKeep: 0.33 });
  assert.equal(off.length, 4, "默认不删条目（只重排）");
  // 键已不存在：显式传入也不应改变行为（回归保护，防止有人把手写成"有效"）
  const on = prioritizeByRelevance(items, q, { nonLexicalKeep: 0.33, dropZeroOverlapBelowMedian: true });
  assert.equal(on.length, 4, "该门槛已移除，传了也不删条目");
  assert.deepEqual(on.map((x) => x.id), off.map((x) => x.id), "传与不传，输出顺序必须完全一致");
});
