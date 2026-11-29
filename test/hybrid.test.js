import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "../src/store.js";
import { buildMemoryBlock } from "../src/context.js";
import { cosine, createEmbedder, normalizeVector, quantizeVector } from "../src/embed.js";
import { hybridSearch, hybridSearchWithVector, applyIntentRerank } from "../src/hybrid.js";

const V_HOME = [1, 0, 0];
const V_WORK = [0, 1, 0];
const V_OTHER = [0.7, 0.7, 0];

function makeStore(dir) {
  const store = new MemoryStore({ dir, maxLines: 10000 });
  return store;
}

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "cm-hybrid-"));
  try {
    const store = makeStore(dir);
    await store.init();
    await fn(store);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("embed: 归一化、余弦与量化", () => {
  const vector = normalizeVector([3, 4]);
  assert.ok(Math.abs(vector[0] - 0.6) < 1e-9);
  assert.ok(Math.abs(vector[1] - 0.8) < 1e-9);
  assert.equal(normalizeVector([]).length, 0);
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0, "维度不同返回 0");
  assert.deepEqual(quantizeVector([0.123456]), [0.1235]);
});

test("embed: OpenAI-compatible 客户端（本地假服务器）", async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      if (req.url !== "/v1/embeddings") {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [2, 0] }, { index: 1, embedding: [0, 3] }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const embed = createEmbedder({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed", apiKey: "k" });
    const vectors = await embed(["甲", "乙"]);
    assert.equal(vectors.length, 2);
    assert.equal(vectors[0][0], 1);
    assert.equal(vectors[1][1], 1);
    assert.equal(requests[0].url, "/v1/embeddings");
    assert.equal(requests[0].auth, "Bearer k");
    assert.equal(requests[0].body.model, "fake-embed");
    assert.deepEqual(requests[0].body.input, ["甲", "乙"]);

    const bad = createEmbedder({ baseUrl: `http://127.0.0.1:${port}/nope`, model: "fake-embed" });
    await assert.rejects(() => bad(["甲"]), /HTTP 404/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("hybrid: 词面漏掉的换说法，向量能捞回来", async () => {
  await withStore(async (store) => {
    const home = store.add({
      type: "semantic",
      content: "用户租住在成都",
      summary: "用户租住在成都",
      importance: 0.8,
      meta: { scope: "user:local", embedding: V_HOME },
    });
    store.add({
      type: "semantic",
      content: "用户在一所小学当老师",
      summary: "用户在一所小学当老师",
      importance: 0.8,
      meta: { scope: "user:local", embedding: V_WORK },
    });
    store.add({
      type: "semantic",
      content: "用户喜欢周末露营",
      summary: "用户喜欢周末露营",
      importance: 0.6,
      meta: { scope: "user:local", embedding: V_OTHER },
    });

    const query = "我目前的家在哪个城市";
    const lexical = store.search(query, { k: 5, scopes: ["user:local"] });
    assert.equal(lexical.length, 0, "纯词面确实漏检（用例前提）");

    const hybrid = hybridSearchWithVector(store, query, {
      k: 5,
      scopes: ["user:local"],
      queryVector: V_HOME,
      weight: 0.6,
    });
    assert.ok(hybrid.length >= 1);
    assert.equal(hybrid[0].item.id, home.id);
    assert.ok(hybrid[0].reasons.includes("vector"));
  });
});

test("hybrid: 没有查询向量时与纯词面一致", async () => {
  await withStore(async (store) => {
    store.add({ type: "semantic", content: "用户喜欢乌龙茶", summary: "用户喜欢乌龙茶", meta: { scope: "user:local", embedding: V_HOME } });
    const query = "乌龙茶";
    const lexical = store.search(query, { k: 5, scopes: ["user:local"] });
    const hybrid = hybridSearchWithVector(store, query, { k: 5, scopes: ["user:local"] });
    assert.deepEqual(hybrid.map((hit) => hit.item.id), lexical.map((hit) => hit.item.id));
  });
});

test("hybrid: 异步版在 embedding 失败时回退词面", async () => {
  await withStore(async (store) => {
    store.add({ type: "semantic", content: "用户喜欢乌龙茶", summary: "用户喜欢乌龙茶", meta: { scope: "user:local", embedding: V_HOME } });
    const failing = async () => { throw new Error("boom"); };
    const results = await hybridSearch(store, "乌龙茶", { k: 5, scopes: ["user:local"], embed: failing });
    assert.ok(results.length >= 1);
    assert.equal(results[0].item.summary, "用户喜欢乌龙茶");

    const working = async () => [V_HOME];
    const results2 = await hybridSearch(store, "喝的饮料偏好", { k: 5, scopes: ["user:local"], embed: working, weight: 0.7 });
    assert.ok(results2.length >= 1, "有向量时换说法也能召回");
    assert.equal(results2[0].item.summary, "用户喜欢乌龙茶");
  });
});

test("hybrid: 向量命中也能进记忆块且不超预算", async () => {
  await withStore(async (store) => {
    store.add({ type: "semantic", content: "用户租住在成都", summary: "用户租住在成都", importance: 0.8, meta: { scope: "user:local", embedding: V_HOME } });
    const hits = hybridSearchWithVector(store, "家在哪", { k: 3, scopes: ["user:local"], queryVector: V_HOME });
    const block = buildMemoryBlock(hits.map((hit) => hit.item), { maxTokens: 120 });
    assert.ok(block.includes("成都"));
  });
});

test("hybrid: RRF 融合只看名次；两路都命中的排最前，单路命中的都保留", async () => {
  await withStore(async (store) => {
    const lexOnly = store.add({
      type: "semantic",
      content: "用户喜欢乌龙茶",
      summary: "用户喜欢乌龙茶",
      meta: { scope: "user:local" },
    });
    const dual = store.add({
      type: "semantic",
      content: "用户租住在成都",
      summary: "用户租住在成都",
      meta: { scope: "user:local", embedding: V_HOME },
    });
    const vecOnly = store.add({
      type: "semantic",
      content: "用户喜欢周末露营",
      summary: "用户喜欢周末露营",
      meta: { scope: "user:local", embedding: V_OTHER },
    });
    const hits = hybridSearchWithVector(store, "成都 乌龙茶", {
      k: 5,
      scopes: ["user:local"],
      queryVector: V_HOME,
      fusion: "rrf",
    });
    const ids = hits.map((hit) => hit.item.id);
    assert.equal(hits[0].item.id, dual.id, "两路都命中的条目应按 RRF 排最前");
    assert.ok(hits[0].reasons.includes("lexical") && hits[0].reasons.includes("vector"));
    assert.ok(ids.includes(lexOnly.id), "词面单路命中不应被融合丢掉");
    assert.ok(ids.includes(vecOnly.id), "向量单路命中不应被融合丢掉");
  });
});

test("hybrid: 意图重排——'要注意什么'类查询把含条件/建议的记忆提前（确定性规则）", () => {
  const list = [
    { item: { id: "a", summary: "下周要去成都出差三天。" }, score: 0.0328 },
    { item: { id: "b", summary: "成都办公室最近在装修，只有两个工位可用。" }, score: 0.0161 },
  ];
  assert.equal(applyIntentRerank("下周出差要注意什么？", list)[0].item.id, "b", "条件类记忆应被提前");
  assert.equal(applyIntentRerank("我住哪儿？", list)[0].item.id, "a", "非意图查询不改顺序");

  const weak = [
    { item: { id: "a", summary: "下周要去成都出差三天。" }, score: 0.033 },
    { item: { id: "b", summary: "建议早点订票。" }, score: 0.001 },
  ];
  assert.equal(applyIntentRerank("要注意什么？", weak)[0].item.id, "a", "证据太弱的条目不应被提升");

  const both = [
    { item: { id: "a", summary: "只有两个工位可用。" }, score: 0.03 },
    { item: { id: "b", summary: "需要提前预约。" }, score: 0.02 },
  ];
  assert.deepEqual(applyIntentRerank("要注意什么？", both).map((entry) => entry.item.id), ["a", "b"], "都命中标记时保持原顺序");
});

test("hybrid: 弱且密集的向量证据整段弃答（假前提不返回噪声）", async () => {
  await withStore(async (store) => {
    // 两条都在 0.6 左右、彼此密集（top1-top2 < 0.06）：证据弱且不可分 → 弃答
    store.add({
      type: "semantic",
      content: "用户喜欢周末露营",
      summary: "用户喜欢周末露营",
      meta: { scope: "user:local", embedding: [0.6, 0.8, 0] },
    });
    store.add({
      type: "semantic",
      content: "用户喜欢下雨天读书",
      summary: "用户喜欢下雨天读书",
      meta: { scope: "user:local", embedding: [0.62, 0.78, 0] },
    });
    const abstained = hybridSearchWithVector(store, "护照号是多少", {
      k: 5,
      scopes: ["user:local"],
      queryVector: [1, 0, 0],
      minVectorSim: 0.7,
    });
    assert.deepEqual(abstained, [], "弱且密集的向量证据应弃答");

    const kept = hybridSearchWithVector(store, "护照号是多少", {
      k: 5,
      scopes: ["user:local"],
      queryVector: [1, 0, 0],
      minVectorSim: 0.5,
    });
    assert.equal(kept.length, 2, "证据达标时保留命中");
  });
});
