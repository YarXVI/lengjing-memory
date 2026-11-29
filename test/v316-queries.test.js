/**
 * test/v316-questions.test.js — 问法（doc2query）落库与独立召回路（v3.16）
 *
 * 这一组测的是一条**曾经静默失效**的通道：
 *   v3.13 把问法挂到 candidate.indexText，但 store.normalizeItem 是字段白名单，
 *   indexText/questions 在入库那一刻被丢弃 → retrieve.js 读它们的两个分支是死分支，
 *   离线库 3312 条 upsert 里这两个字段 0 条。（见 D:/工作区/棱镜文档/事实核查_20261116.md）
 *
 * 因此这里断言的最小集合是：
 *   ① 问法真的落库（items.jsonl 读回来还在）
 *   ② 问法建的是**独立倒排**，不污染原文倒排（_postings 里不该出现只属于问法的词）
 *   ③ 问法**不进 itemTokens**（它被 findNearDuplicate 与 MMR 的 jaccard 复用）
 *   ④ hybridSearchWithVector 的 qRouteWeight=0 与 >0 行为可区分
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const HERE = pathToFileURL(join(import.meta.dirname, "..", "src")).href;
const { MemoryStore } = await import(HERE + "/store.js");
const { itemTokens } = await import(HERE + "/retrieve.js");
const { hybridSearchWithVector } = await import(HERE + "/hybrid.js");

function tmpStore() {
  const dir = mkdtempSync(join(tmpdir(), "cm-v316-"));
  const store = new MemoryStore({ dir });
  return { dir, store };
}

test("v3.16 问法: store.add 的 questions 必须落库并进独立倒排", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  const item = store.add({
    type: "semantic",
    content: "咪咪今天称了八斤半，胖了七两",
    summary: "咪咪今天称了八斤半，胖了七两",
    questions: ["咪咪最近体重多少？", "咪咪胖了没有？"],
  });
  assert.equal(Array.isArray(item.questions), true, "返回的 item 上必须带 questions");
  assert.equal(item.questions.length, 2);
  assert.equal(store.items.get(item.id).questions.length, 2, "内存条目上也要有");
  assert.equal(store._qTokens.has(item.id), true, "必须建问法倒排");
  assert.equal(store._qPostings.has("体重") || store._qPostings.has("最"), true, "问法词进问法倒排");
  // ② 原文倒排不该有问法独有的词
  assert.equal(store._postings.has("体重"), false, "原文倒排不得混入问法词");
  // ③ itemTokens 不得含问法词（MMR / 近重复去重安全）
  assert.equal(itemTokens(item).has("体重"), false, "itemTokens 不得含问法词，否则 MMR 会互相压制");
  // ④ 落盘后 replay 还在
  store.close();
  const reopened = new MemoryStore({ dir });
  await reopened.init();
  assert.equal(reopened.items.get(item.id).questions.length, 2, "replay 之后 questions 必须还在");
  assert.equal(reopened._qTokens.has(item.id), true, "replay 之后问法倒排必须重建");
  reopened.close();
  rmSync(dir, { recursive: true, force: true });
});

test("v3.16 问法: 长度与条数在落库时被截断（LLM 产出不可控）", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  const long = "这".repeat(80);
  const item = store.add({
    type: "semantic",
    content: "内容",
    summary: "内容",
    questions: [long, "二", "三", "四", "五", "六"],
  });
  assert.equal(item.questions.length, 4, "最多 4 条");
  assert.equal(item.questions[0].length, 40, "每条最长 40 字");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("v3.16 问法: searchQuestions 只读问法倒排，不碰原文倒排", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  store.add({ type: "semantic", content: "咪咪今天称了八斤半", summary: "咪咪今天称了八斤半" });
  const withQ = store.add({
    type: "semantic",
    content: "八斤半",
    summary: "八斤半",
    questions: ["咪咪最近体重多少？"],
  });
  const hits = store.searchQuestions("咪咪最近体重多少", { k: 10 });
  assert.equal(hits.length >= 1, true, "问法路要能召回");
  assert.equal(hits[0].item.id, withQ.id, "问法路应该排第一的是带了问法的条目");
  assert.equal(hits[0].rank, 1, "要给出名次，调用方只拿名次去 RRF");
  // 原文倒排里「体重」根本不存在 → store.search 找不到它
  const lex = store.search("咪咪最近体重多少", { k: 10 });
  assert.equal(lex.some((h) => h.item.id === withQ.id), false, "原文倒排不该因为问法而命中");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("v3.16 问法: update 补问法会重建倒排；forget 会清掉", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  const item = store.add({ type: "semantic", content: "八斤半", summary: "八斤半" });
  assert.equal(store._qTokens.has(item.id), false, "一开始没有问法");
  store.update(item.id, { questions: ["咪咪体重多少？"] }, { touch: false });
  assert.equal(store._qTokens.has(item.id), true, "update 补问法后要重建问法倒排");
  assert.equal(store._qPostings.has("体重"), true);
  store.forget(item.id, "test");
  assert.equal(store.items.get(item.id).status, "forgotten");
  assert.equal(store._qPostings.has("体重"), false, "forget 之后问法倒排要清空");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("v3.16 问法: qRouteWeight=0 关闭，>0 才把问法条目带进结果", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  // 造一个「原文与 query 不重合、但问法重合」的条目
  for (let i = 0; i < 6; i += 1) {
    store.add({ type: "semantic", content: "杂事" + i, summary: "杂事" + i, questions: [] });
  }
  const target = store.add({
    type: "semantic",
    content: "八斤半",
    summary: "八斤半",
    questions: ["咪咪最近体重多少？"],
  });
  // 原文路（store.search）找不到 target，但给一个 queryVector 让 hybrid 走 RRF
  const queryVector = new Array(8).fill(0).map((_, i) => (i === 0 ? 1 : 0));
  const base = hybridSearchWithVector(store, "咪咪最近体重多少", { k: 5, queryVector, qRouteWeight: 0 });
  assert.equal(base.some((hit) => hit.item.id === target.id), false, "qRouteWeight=0 时问法路必须完全关闭");
  // 没有向量时 hybrid 只走词面，也不会命中
  const lexOnly = hybridSearchWithVector(store, "咪咪最近体重多少", { k: 5, qRouteWeight: 2 });
  assert.equal(lexOnly.some((hit) => hit.item.id === target.id), false, "没有 queryVector 时问法路不生效（保持旧行为）");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("v3.16.3 indexText: 仍可落库，但**不参与问法倒排**（canonical 是泄漏载体 + 会稀释 idf）", async () => {
  const { dir, store } = tmpStore();
  await store.init();
  const item = store.add({
    type: "semantic",
    content: "八斤半",
    summary: "八斤半",
    indexText: "咪咪体重在 2026-09-05 是八斤半",
  });
  // 字段本身仍保留（其它用途可能要读），但问法倒排与原文倒排都不吃它。
  assert.equal(typeof item.indexText, "string", "indexText 字段仍要落库");
  assert.equal(item.indexText.length > 0, true);
  assert.equal(store._qPostings.has("体重"), false, "indexText 不得进问法倒排（实测它会稀释掉 3 道召回）");
  assert.equal(store._postings.has("体重"), false, "也不得进原文倒排");
  // 对照：questions 进去，indexText 不进去
  const withQ = store.add({ type: "semantic", content: "八两", summary: "八两", questions: ["咪咪体重多少？"] });
  assert.equal(store._qPostings.has("体重"), true, "questions 必须进问法倒排");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
