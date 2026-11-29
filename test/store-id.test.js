import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/store.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(TEST_DIR, ".tmp-store-id");
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

const FIXED_TS = 1788588060000;

async function freshStore(t) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "s-"));
  const store = new MemoryStore({ dir });
  await store.init();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return store;
}

/** 固定逻辑时钟（与评测桥一致：Date.now 被替换为逻辑时间）。 */
function withFixedClock(t, ts = FIXED_TS) {
  const real = Date.now;
  Date.now = () => ts;
  t.after(() => { Date.now = real; });
}

const SEQUENCE = [
  { content: "咪咪今天在家吹空调", source: { kind: "user", ref: "S1-u-1" } },
  { content: "咪咪体重八斤半", source: { kind: "user", ref: "S1-u-2" } },
  { content: "我喜欢喝美式咖啡", type: "profile", summary: "喜欢美式", source: { kind: "user", ref: "S1-u-3" } },
  { content: "周末要去爬山", source: { kind: "assistant", ref: "S1-a-4" } },
];

async function ingest(t, seq) {
  const store = await freshStore(t);
  return seq.map((p) => store.add(p).id);
}

test("store id: 同输入序列两次入库，id 序列完全相同", async (t) => {
  withFixedClock(t);
  const a = await ingest(t, SEQUENCE);
  const b = await ingest(t, SEQUENCE);
  assert.deepEqual(a, b);
  for (const id of a) assert.match(id, new RegExp("^mem_" + FIXED_TS + "_[0-9a-f]{8}$"));
  assert.equal(new Set(a).size, a.length, "不同内容 id 互不相同");
});

test("store id: 时间戳部分保持 Date.now()，hash 只由内容与 source.ref 决定", async (t) => {
  withFixedClock(t);
  const store = await freshStore(t);
  const x = store.add({ content: "内容一", source: { kind: "user", ref: "r1" } });
  const y = store.add({ content: "内容一", source: { kind: "user", ref: "r2" } });
  assert.ok(x.id.startsWith("mem_" + FIXED_TS + "_"));
  assert.notEqual(x.id, y.id, "ref 不同则 hash 不同（无需序号消解）");
  // 空白/全角标点等规范化差异不改变 id
  const s2 = await freshStore(t);
  const x2 = s2.add({ content: "内 容 一。", source: { kind: "user", ref: "r1" } });
  assert.equal(x2.id, x.id);
});

test("store id: 同 ts 同内容重复入库碰撞时，用稳定序号消解且仍唯一、可复现", async (t) => {
  withFixedClock(t);
  const dup = { content: "一模一样的内容", source: { kind: "user", ref: "same" } };
  const run = async () => {
    const store = await freshStore(t);
    const ids = [store.add(dup).id, store.add(dup).id, store.add(dup).id, store.add({ content: "另一条", source: { kind: "user", ref: "x" } }).id];
    return { ids, size: store.items.size };
  };
  const r1 = await run();
  const r2 = await run();
  assert.equal(new Set(r1.ids).size, 4, "id 必须唯一");
  assert.equal(r1.size, 4, "三次重复入库不得互相覆盖");
  assert.deepEqual(r1.ids, r2.ids, "碰撞消解后 id 序列仍可复现");
});

test("store id: 显式传入 id 时原样使用；forgotten 的 tombstone id 不会被复用", async (t) => {
  withFixedClock(t);
  const store = await freshStore(t);
  const explicit = store.add({ id: "mem_custom_1", content: "显式 id" });
  assert.equal(explicit.id, "mem_custom_1");
  const first = store.add({ content: "要被遗忘的话", source: { kind: "user", ref: "f" } });
  assert.equal(store.forget(first.id, "test"), true);
  const again = store.add({ content: "要被遗忘的话", source: { kind: "user", ref: "f" } });
  assert.notEqual(again.id, first.id, "tombstone 仍占用 id，新条目不得复用");
  assert.equal(store.get(first.id).status, "forgotten");
  assert.equal(store.get(again.id).status, "active");
});

test("store id: 碰撞条目的 supersede / update / forget 互不串扰", async (t) => {
  withFixedClock(t);
  const store = await freshStore(t);
  const dup = { content: "我体重八斤半", source: { kind: "user", ref: "same" } };
  const a = store.add(dup);
  const b = store.add(dup);
  assert.notEqual(a.id, b.id);
  store.supersede(a.id, b.id, { at: FIXED_TS, reason: "test" });
  assert.equal(store.get(a.id).status, "superseded");
  assert.equal(store.get(b.id).status, "active");
  assert.equal(store.update(b.id, { importance: 0.9 }).id, b.id);
  assert.equal(store.forget(b.id), true);
  assert.equal(store.get(a.id).status, "superseded", "遗忘 b 不影响 a");
});

test("store id: 重启 replay 后 id 不变，再入库同内容继续避让", async (t) => {
  withFixedClock(t);
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "r-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s1 = new MemoryStore({ dir });
  await s1.init();
  const a = s1.add({ content: "重启前的内容", source: { kind: "user", ref: "k" } });
  s1.close();
  const s2 = new MemoryStore({ dir });
  await s2.init();
  assert.equal(s2.get(a.id).content, "重启前的内容");
  const b = s2.add({ content: "重启前的内容", source: { kind: "user", ref: "k" } });
  assert.notEqual(b.id, a.id);
  s2.close();
});
