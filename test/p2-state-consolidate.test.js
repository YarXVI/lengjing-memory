import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/store.js";
import { consolidateStore, resolveFactState, decayEpisodes } from "../src/consolidate.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(TEST_DIR, ".tmp-p2");
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

const DAY = 86400000;
const NOW = new Date(2026, 9, 24, 12, 0, 0).getTime();

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "p2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makeStore(t) {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  t.after(() => store.close());
  return store;
}

test("resolveFactState: 同槽位多值收敛到最新，旧值标 superseded 并写 validTo", async (t) => {
  const store = await makeStore(t);
  const hangzhou = store.add({
    type: "profile", content: "我原来住杭州", summary: "原来住杭州",
    createdAt: NOW - 300 * DAY, meta: { factKey: "居住地", factValue: "杭州" },
  });
  const nanjing = store.add({
    type: "profile", content: "后来住南京", summary: "住南京",
    createdAt: NOW - 200 * DAY, meta: { factKey: "居住地", factValue: "南京" },
  });
  const suzhou = store.add({
    type: "profile", content: "去年搬到苏州了", summary: "搬到苏州",
    createdAt: NOW - 20 * DAY, meta: { factKey: "居住地", factValue: "苏州" },
  });
  const other = store.add({ type: "semantic", content: "用户喜欢乌龙茶", summary: "喜欢乌龙茶", createdAt: NOW - 10 * DAY });

  const report = resolveFactState(store, { now: NOW });
  assert.equal(report.keys, 1);
  assert.equal(report.superseded.length, 2);

  assert.equal(store.get(suzhou.id).status, "active", "最新值应保持 active");
  assert.equal(store.get(hangzhou.id).status, "superseded");
  assert.equal(store.get(nanjing.id).status, "superseded");
  assert.equal(store.get(hangzhou.id).meta.supersededBy, suzhou.id);
  assert.equal(store.get(hangzhou.id).meta.validTo, NOW);
  assert.equal(store.get(other.id).status, "active", "无关记忆不受影响");

  const keeper = store.get(suzhou.id);
  assert.equal(keeper.meta.validFrom, hangzhou.createdAt, "最新值继承最早一条的 validFrom");
  assert.deepEqual(keeper.meta.supersedes.slice().sort(), [hangzhou.id, nanjing.id].sort());

  const again = resolveFactState(store, { now: NOW });
  assert.equal(again.superseded.length, 0, "幂等：第二次运行不再 supersede");
});

test("resolveFactState: 同槽位同值的重复条目不被 supersede（交给 dedupe）", async (t) => {
  const store = await makeStore(t);
  const a = store.add({ type: "profile", content: "我住在苏州", summary: "住在苏州", createdAt: NOW - 10, meta: { factKey: "居住地", factValue: "苏州" } });
  const b = store.add({ type: "profile", content: "我在苏州住", summary: "在苏州住", createdAt: NOW, meta: { factKey: "居住地", factValue: "苏州" } });
  const report = resolveFactState(store, { now: NOW });
  assert.equal(report.keys, 0);
  assert.equal(store.get(a.id).status, "active");
  assert.equal(store.get(b.id).status, "active");
});

test("resolveFactState: 从文本推断槽位（无 meta.factKey 的历史数据也能收敛）", async (t) => {
  const store = await makeStore(t);
  const old = store.add({ type: "profile", content: "我原来住杭州", summary: "我原来住杭州", createdAt: NOW - 300 * DAY });
  const cur = store.add({ type: "profile", content: "去年搬到苏州了", summary: "去年搬到苏州了", createdAt: NOW - 10 * DAY });
  const report = resolveFactState(store, { now: NOW });
  assert.equal(report.superseded.length, 1);
  assert.equal(store.get(old.id).status, "superseded");
  assert.equal(store.get(cur.id).status, "active");
  assert.equal(store.get(cur.id).meta.factKey, "居住地");
});

test("decayEpisodes: 老、没人用、不重要的 episodic 被遗忘；摘要/重要/常用豁免", async (t) => {
  const store = await makeStore(t);
  const stale = store.add({ type: "episodic", content: "今天有点累", summary: "有点累", importance: 0.4, createdAt: NOW - 400 * DAY });
  const summary = store.add({ type: "episodic", content: "会话摘要", summary: "会话摘要", importance: 0.3, createdAt: NOW - 400 * DAY, meta: { kind: "session-summary" } });
  const important = store.add({ type: "episodic", content: "今天去医院复诊了", summary: "去医院复诊", importance: 0.9, createdAt: NOW - 400 * DAY });
  const used = store.add({ type: "episodic", content: "常被访问的事件", summary: "常被访问", importance: 0.3, accessCount: 5, createdAt: NOW - 400 * DAY });
  const recent = store.add({ type: "episodic", content: "昨天去了西湖", summary: "去了西湖", importance: 0.3, createdAt: NOW - 5 * DAY });

  const report = decayEpisodes(store, { now: NOW, maxAgeDays: 180 });
  assert.deepEqual(report.ids, [stale.id]);
  assert.equal(store.get(stale.id).status, "forgotten");
  for (const item of [summary, important, used, recent]) assert.equal(store.get(item.id).status, "active");
});

test("consolidateStore: 默认启用状态收敛与衰减（report 有 state/decay 字段）", async (t) => {
  const store = await makeStore(t);
  store.add({ type: "profile", content: "我原来住杭州", summary: "原来住杭州", createdAt: NOW - 300 * DAY, meta: { factKey: "居住地", factValue: "杭州" } });
  store.add({ type: "profile", content: "去年搬到苏州了", summary: "搬到苏州", createdAt: NOW - 20 * DAY, meta: { factKey: "居住地", factValue: "苏州" } });
  store.add({ type: "episodic", content: "上周三在楼下修了自行车", summary: "在楼下修自行车", importance: 0.4, createdAt: NOW - 400 * DAY });

  const report = consolidateStore(store, { now: NOW, maxItems: 0, cap: false });
  assert.equal(report.state.keys, 1);
  assert.equal(report.state.superseded.length, 1);
  assert.equal(report.decay.decayed, 1);
});

test("store: supersede 标记旧条目、从检索/默认列表消失但可 get 追溯", async (t) => {
  const store = await makeStore(t);
  const oldItem = store.add({ type: "profile", content: "我原来住杭州", summary: "原来住杭州" });
  const curItem = store.add({ type: "profile", content: "去年搬到苏州了", summary: "搬到苏州" });
  assert.equal(store.supersede(oldItem.id, curItem.id, { at: NOW, reason: "test" }), true);
  const marked = store.get(oldItem.id);
  assert.equal(marked.status, "superseded");
  assert.equal(marked.meta.supersededBy, curItem.id);
  assert.equal(marked.meta.validTo, NOW);
  assert.equal(store.list().some((item) => item.id === oldItem.id), false, "superseded 不在默认列表");
  assert.equal(store.search("杭州").some((hit) => hit.item.id === oldItem.id), false, "superseded 不再被检索");
  assert.equal(store.supersede(oldItem.id, curItem.id), false, "非 active 条目不能再次 supersede");
});