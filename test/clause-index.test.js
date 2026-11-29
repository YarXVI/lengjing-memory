/**
 * clause-index.test.js — 子句切分、子句索引与子句级检索的回归测试。
 * 用例全部是**通用中文表达**（生活叙述、条件句、技术文本样例），不含任何评测语料。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { splitIndexClauses, shouldIndexClauses, clauseEntriesOf } from "../src/clause-index.js";
import { MemoryStore } from "../src/store.js";
import { fuseClauseRoute } from "../src/hybrid.js";

const charLen = (text) => Array.from(text).length;

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-clause-"));
  const store = new MemoryStore({ dir });
  store.__dir = dir;
  return store;
}

function cleanup(store) {
  try { store.close(); } catch {}
  try { fs.rmSync(store.__dir, { recursive: true, force: true }); } catch {}
}

// 一段"长且有多个事实"的普通叙述：超过索引门槛（120 字），同时包含可被分别检索的片段。
const LONG_TEXT =
  "上周我陪妈妈去医院复查腰，医生说要少久坐，最好每小时起来走动一次。"
  + "她最近迷上了做面食，周末在家蒸了两锅花卷，还分给了隔壁的邻居。"
  + "孩子下个月要上幼儿园，报名材料还差一份体检报告，需要提前预约。"
  + "另外家里的洗衣机排水管堵了，找人上门疏通花了一百二。";

// ---------------------------------------------------------------- 切分

test("clause-index: 空串/空白/非字符串返回空数组", () => {
  assert.deepEqual(splitIndexClauses(""), []);
  assert.deepEqual(splitIndexClauses("   "), []);
  assert.deepEqual(splitIndexClauses(null), []);
  assert.deepEqual(splitIndexClauses(undefined), []);
  assert.deepEqual(splitIndexClauses(123), []);
});

test("clause-index: 短句整段返回，不被无意义地切碎", () => {
  assert.deepEqual(splitIndexClauses("今天有点累。"), ["今天有点累"]);
  const short = "外面风挺硬，屋里暖气早停了。";
  assert.equal(splitIndexClauses(short).length, 1, "短句里的逗号不该单独拆段");
});

test("clause-index: 长叙述按句读切成多段，且每段不超过 maxChars", () => {
  const clauses = splitIndexClauses(LONG_TEXT, { maxChars: 40 });
  assert.ok(clauses.length >= 4, "长文本应切成多段：" + JSON.stringify(clauses));
  for (const clause of clauses) {
    assert.ok(charLen(clause) <= 40, "片段超长：" + clause + " (" + charLen(clause) + ")");
  }
});

test("clause-index: 条件句不被切散（前提必须带上结论）", () => {
  const text = "如果明天下雨，我就不去公园了。要是没下雨，我们八点出发。";
  const clauses = splitIndexClauses(text);
  assert.equal(clauses.length, 2);
  assert.ok(clauses[0].startsWith("如果明天下雨"), clauses[0]);
  assert.ok(clauses[0].includes("我就不去公园了"), "条件前提不能脱离结论：" + clauses[0]);
  assert.ok(clauses[1].startsWith("要是没下雨"), clauses[1]);
  assert.ok(clauses[1].includes("八点出发"), clauses[1]);

  // 多前提 + 结论：条件连词开头的小句要连同结论并成一段。
  const chained = splitIndexClauses("除非风太大，否则我们按原计划出发。");
  assert.equal(chained.length, 1, JSON.stringify(chained));
  assert.ok(chained[0].includes("出发"), chained[0]);
});

test("clause-index: 过短片段与相邻段合并", () => {
  const clauses = splitIndexClauses("好。我们去楼下那家新开的面馆吃晚饭，顺便聊聊下周的安排。", { minChars: 8 });
  for (const clause of clauses) {
    assert.ok(charLen(clause) >= 8, "短碎片应被并掉：" + JSON.stringify(clauses));
  }
  assert.equal(clauses.join("").includes("好"), true, "信息不应丢失");
});

test("clause-index: 段数上限生效且尾部被合并而不是丢弃", () => {
  const much = Array.from({ length: 20 }, (_, i) => "第" + (i + 1) + "件事讲的是周末去郊外走了很远的路").join("。") + "。";
  const clauses = splitIndexClauses(much, { maxClauses: 4, maxChars: 40 });
  assert.ok(clauses.length <= 4, "段数应被 cap 到 4：" + clauses.length);
  assert.ok(clauses[clauses.length - 1].includes("20"), "尾部信息不能丢：" + clauses[clauses.length - 1]);
  // 顺序保持：首段一定讲第 1 件事。
  assert.ok(clauses[0].includes("第1件"), clauses[0]);
});

test("clause-index: 没有任何标点的超长文本按字数硬切", () => {
  const blob = "这是一段没有任何标点的超长文本".repeat(10);
  const clauses = splitIndexClauses(blob, { maxChars: 40 });
  assert.ok(clauses.length > 1);
  for (const clause of clauses) assert.ok(charLen(clause) <= 40, String(charLen(clause)));
  assert.equal(clauses.join(""), blob, "硬切不应丢字");
});


test("clause-index: 英文句读可切分，小数/版本号不被切碎", () => {
  const en = "We met at the cafe near the river last Saturday. She said she would bring the photos next time. The weather was cold but sunny.";
  const clauses = splitIndexClauses(en, { maxChars: 40 });
  assert.ok(clauses.length >= 2, JSON.stringify(clauses));
  for (const clause of clauses) assert.ok(charLen(clause) <= 40, clause);
  // 英文单词不能被硬切成半个词。
  assert.ok(clauses.every((clause) => !/^[a-z]/u.test(clause) || /\s/u.test(clause)), "英文片段不应从单词中间开始");
  assert.ok(clauses.join(" ").includes("photos"));

  // 小数和版本号里的点不是句读边界。
  const decimal = splitIndexClauses("版本号是 v1.2.3，价格 3.5 元，这点要记住。");
  assert.ok(decimal.some((clause) => clause.includes("v1.2.3")), JSON.stringify(decimal));
  assert.ok(decimal.some((clause) => clause.includes("3.5")), JSON.stringify(decimal));

  // 英文散文（有词间空格）不该被判成技术文本。
  assert.equal(shouldIndexClauses({ summary: "trip", content: en + " " + en }), true);
});

// ---------------------------------------------------------------- 建索引判定

test("clause-index: 短条目与空条目不建索引", () => {
  assert.equal(shouldIndexClauses(null), false);
  assert.equal(shouldIndexClauses({}), false);
  assert.equal(shouldIndexClauses({ summary: "用户喜欢乌龙茶", content: "用户喜欢乌龙茶" }), false);
  // summary 是 content 前缀时不能重复计数（60 字不能被当成 120 字）。
  const body = "今天在整理旧照片，翻到几张很多年前的合影。".repeat(3);
  assert.equal(shouldIndexClauses({ summary: body, content: body }), false);
});

test("clause-index: 长条目建索引，纯技术/占位文本不建", () => {
  assert.equal(shouldIndexClauses({ summary: LONG_TEXT.slice(0, 60), content: LONG_TEXT }), true);
  const code = "function run(items) { return items.map((x) => x.id) } const out = await fetch(https://example.com/api);";
  assert.equal(shouldIndexClauses({ summary: "代码片段", content: code.repeat(4) }), false, "代码文本不建索引");
  assert.equal(shouldIndexClauses({ summary: "图片（未识别出文字）", content: "图片（未识别出文字）".repeat(20) }), false);
  // minChars 可调：门槛拉高后同一条长条目仍可能不建。
  assert.equal(shouldIndexClauses({ summary: LONG_TEXT.slice(0, 60), content: LONG_TEXT }, { minChars: 1000 }), false);
});

test("clause-index: clauseEntriesOf 返回带序号、顺序不变的片段", () => {
  const entries = clauseEntriesOf({ summary: "摘要", content: LONG_TEXT });
  assert.ok(entries.length >= 4);
  entries.forEach((entry, index) => {
    assert.equal(entry.index, index);
    assert.equal(typeof entry.text, "string");
    assert.ok(entry.text.length > 0);
  });
  const texts = entries.map((entry) => entry.text);
  assert.deepEqual(texts, splitIndexClauses("摘要\n" + LONG_TEXT));
});

// ---------------------------------------------------------------- store 侧

test("store.clauseIndexStats: 只统计长条目，短条目仍可被一级检索到", async () => {
  const store = tempStore();
  try {
    await store.init();
    store.add({ type: "episodic", summary: "长条目", content: LONG_TEXT });
    store.add({ type: "semantic", summary: "用户喜欢乌龙茶", content: "用户喜欢乌龙茶" });
    const stats = store.clauseIndexStats();
    assert.equal(stats.items, 1, "只有长条目进子句索引");
    assert.ok(stats.clauses > 1);
    assert.ok(stats.postings > 0);
    assert.ok(stats.avgClauseLen > 0);
    assert.equal(store.search("乌龙茶", { k: 3 }).length, 1, "一级检索不受影响");
  } finally {
    cleanup(store);
  }
});

test("store.searchClauses: 命中返回最佳片段与匹配片段列表", async () => {
  const store = tempStore();
  try {
    await store.init();
    const long = store.add({ type: "episodic", summary: "长条目", content: LONG_TEXT });
    const hits = store.searchClauses("幼儿园入园材料", { k: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].item.id, long.id);
    assert.ok(hits[0].score > 0);
    assert.ok(hits[0].bestClause.includes("幼儿园"), hits[0].bestClause);
    assert.equal(typeof hits[0].bestIndex, "number");
    assert.ok(hits[0].matchedClauses.includes(hits[0].bestClause));
    assert.ok(hits[0].reasons.some((reason) => reason.startsWith("clause:")));
  } finally {
    cleanup(store);
  }
});

test("store.searchClauses: 无匹配返回空数组（含空查询与 scope 过滤）", async () => {
  const store = tempStore();
  try {
    await store.init();
    store.add({ type: "episodic", summary: "长条目", content: LONG_TEXT, meta: { scope: "user:local" } });
    assert.deepEqual(store.searchClauses("护照号码是多少"), []);
    assert.deepEqual(store.searchClauses(""), []);
    assert.deepEqual(store.searchClauses("   "), []);
    assert.deepEqual(store.searchClauses("幼儿园", { scopes: ["session:other"] }), []);
    assert.equal(store.searchClauses("幼儿园", { scopes: ["user:local"] }).length, 1);
  } finally {
    cleanup(store);
  }
});

test("store.searchClauses: 多片段命中聚合到父条目，并优于单片段条目", async () => {
  const store = tempStore();
  try {
    await store.init();
    // 两条都是长条目：A 有多个片段讲到同一主题，B 只有一个片段沾到。
    const multi = store.add({
      type: "episodic",
      summary: "关于阳台的多件事",
      content: "去年春天我们在阳台种了两盆番茄，后来只活下来一盆，另一盆是浇水浇多了烂根。"
        + "阳台的排水口经常堵，物业来看过两次，说是楼上掉下来的树叶和灰。"
        + "夏天我在阳台支了张折叠桌，晚上在那儿喝茶看星星，风大的时候得把杯子按住。"
        + "今年打算给阳台装一层纱窗，免得蚊子太多，顺便把晾衣杆换成能升降的那种。",
    });
    const single = store.add({
      type: "episodic",
      summary: "关于厨房的一件事",
      content: "厨房的抽油烟机声音很大，做饭的时候基本听不见客厅里说话，接电话都得跑到阳台去。"
        + "上次请人清洗过一次，师傅说油垢积了太久，最好半年清一回，别等风轮转不动才想起。"
        + "另外灶台的火盖有点歪，点火要按两下才行，晚上煮东西时特别不方便。",
    });
    const hits = store.searchClauses("阳台 番茄 纱窗", { k: 5 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].item.id, multi.id, "多片段命中的条目应排前：" + JSON.stringify(hits.map((hit) => [hit.item.id === multi.id ? "multi" : hit.item.id === single.id ? "single" : "?", hit.score])));
    assert.ok(hits[0].matchedClauses.length >= 2, "应记录多个匹配片段");
    assert.ok(hits[0].score > 0);
    // 父条目分数 = 最佳片段分 + 封顶的多片段加分：片段越多加分越高但有上限。
    assert.ok(hits[0].score > 0);
  } finally {
    cleanup(store);
  }
});

test("store.searchClauses: forget 之后不再命中，update 后索引随之更新", async () => {
  const store = tempStore();
  try {
    await store.init();
    const item = store.add({ type: "episodic", summary: "长条目", content: LONG_TEXT });
    assert.equal(store.searchClauses("幼儿园", { k: 5 }).length, 1);
    const before = store.clauseIndexStats();
    store.forget(item.id);
    assert.deepEqual(store.searchClauses("幼儿园", { k: 5 }), []);
    const after = store.clauseIndexStats();
    assert.equal(after.items, 0);
    assert.equal(after.clauses, 0, "df/片段计数必须一起回退，否则 idf 会漂移");
    assert.ok(before.clauses > 0);

    // update：把长文本换成另一段长文本，旧片段不该残留。
    const other = store.add({ type: "episodic", summary: "长条目2", content: LONG_TEXT });
    assert.equal(store.searchClauses("幼儿园", { k: 5 }).length, 1);
    store.update(other.id, { content: LONG_TEXT.replace(/幼儿园/g, "托儿所"), summary: "改过的长条目" });
    assert.deepEqual(store.searchClauses("幼儿园", { k: 5 }), [], "旧片段应被摘掉");
    assert.equal(store.searchClauses("托儿所", { k: 5 }).length, 1, "新片段应可命中");
  } finally {
    cleanup(store);
  }
});

test("store.searchClauses: 重建索引后结果一致（init 重放同一份库）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-clause-reload-"));
  const first = new MemoryStore({ dir });
  try {
    await first.init();
    first.add({ type: "episodic", summary: "长条目", content: LONG_TEXT });
    const before = first.searchClauses("洗衣机排水管", { k: 3 }).map((hit) => hit.item.id);
    first.close();

    const second = new MemoryStore({ dir });
    await second.init();
    const after = second.searchClauses("洗衣机排水管", { k: 3 }).map((hit) => hit.item.id);
    assert.deepEqual(after, before, "init 重放后子句索引必须自洽");
    assert.ok(second.clauseIndexStats().items >= 1);
    second.close();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ---------------------------------------------------------------- hybrid 融合

test("fuseClauseRoute: 两路名次分相加，两路都命中的条目排最前", () => {
  const base = [
    { item: { id: "a" }, score: 0.5, reasons: ["lexical"] },
    { item: { id: "b" }, score: 0.4, reasons: ["lexical"] },
  ];
  const clauseHits = [
    { item: { id: "b" }, score: 9.1, bestClause: "关于 B 的命中片段", matchedClauses: ["关于 B 的命中片段"] },
    { item: { id: "c" }, score: 3.3, bestClause: "关于 C 的命中片段" },
  ];
  const fused = fuseClauseRoute(base, clauseHits, { k: 5, rrfK: 60, clauseWeight: 0.7 });
  assert.equal(fused.length, 3);
  assert.equal(fused[0].item.id, "b", "两路都命中应排最前");
  assert.ok(fused[0].reasons.includes("base") && fused[0].reasons.includes("clause"));
  assert.ok(fused[0].score > fused[1].score);
  const c = fused.find((entry) => entry.item.id === "c");
  assert.ok(c, "只被子句路命中的条目也要保留");
  assert.ok(c.reasons.includes("clause"));
});

test("fuseClauseRoute: clause 字段透传最佳片段，供渲染层使用", () => {
  const fused = fuseClauseRoute(
    [{ item: { id: "a" }, score: 0.2 }],
    [{ item: { id: "a" }, score: 5, bestClause: "最佳片段", matchedClauses: ["最佳片段", "第二片段"] }],
    { k: 3 },
  );
  assert.equal(fused[0].clause, "最佳片段");
  assert.deepEqual(fused[0].clauses, ["最佳片段", "第二片段"]);
  assert.equal(fused[0].reasons.includes("base"), true);
});

test("fuseClauseRoute: 空 base 直接用子句路名次分；空输入返回空数组", () => {
  const only = fuseClauseRoute([], [
    { item: { id: "x" }, score: 7, bestClause: "片段X" },
    { item: { id: "y" }, score: 6, bestClause: "片段Y" },
  ], { k: 5 });
  assert.deepEqual(only.map((entry) => entry.item.id), ["x", "y"]);
  assert.ok(only[0].score > only[1].score);
  assert.deepEqual(fuseClauseRoute([], []), []);
  assert.deepEqual(fuseClauseRoute(null, null), []);
});

test("fuseClauseRoute: 结果按 k 截断，默认权重低于 base 路", () => {
  const base = [{ item: { id: "b1" }, score: 1 }];
  const clauseHits = [{ item: { id: "c1" }, score: 1, bestClause: "片段" }];
  const fused = fuseClauseRoute(base, clauseHits, { k: 1 });
  assert.equal(fused.length, 1);
  // 同一个 rank（1）下，clause 路默认权重 0.7 < base 路 1，所以 base 排前。
  assert.equal(fused[0].item.id, "b1");
});
test("store._rebuildClauseIndex: 可按调用方配置重算门槛（供接线时改 clauseIndexMinChars）", async () => {
  const store = tempStore();
  try {
    await store.init();
    // 默认 120 字门槛：这条 60–110 字的中等条目不会进索引。
    const medium = store.add({
      type: "episodic",
      summary: "中等长度条目",
      content: "周末去了一趟城郊的旧货市场，淘到一只老式台灯，灯罩有点发黄，但灯光很暖。"
        + "摊主说这灯原来是剧场用的，还送了我一个备用灯泡。",
    });
    assert.equal(store.clauseIndexStats().items, 0);
    assert.deepEqual(store.searchClauses("旧货市场台灯"), []);

    // 门槛调到 60：同一份数据重算后应可被子句路命中。
    const rebuilt = store._rebuildClauseIndex({ indexMinChars: 60, maxChars: 40, maxClauses: 8, minChars: 8 });
    assert.ok(rebuilt.items >= 1, JSON.stringify(rebuilt));
    const hits = store.searchClauses("旧货市场台灯", { k: 3 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].item.id, medium.id);
  } finally {
    cleanup(store);
  }
});

test("端到端：一级检索 + 子句检索经 fuseClauseRoute 合并后带片段字段", async () => {
  const store = tempStore();
  try {
    await store.init();
    const long = store.add({ type: "episodic", summary: "长条目", content: LONG_TEXT });
    const base = store.search("洗衣机排水管", { k: 5 });
    const clauseHits = store.searchClauses("洗衣机排水管", { k: 5 });
    assert.ok(clauseHits.length >= 1);
    const fused = fuseClauseRoute(base, clauseHits, { k: 5, clauseWeight: 0.7 });
    assert.ok(fused.length >= 1);
    assert.equal(fused[0].item.id, long.id);
    assert.equal(typeof fused[0].clause, "string", "融合结果要带片段给渲染层");
    assert.ok(fused[0].clause.includes("洗衣机"), fused[0].clause);
    assert.ok(fused[0].reasons.includes("clause"));
  } finally {
    cleanup(store);
  }
});