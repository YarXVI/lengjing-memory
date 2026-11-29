import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { cleanupDir } from "./test-helpers.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mockCtx() {
  const handlers = new Map();
  const tools = [];
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {}; } },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {}; },
    effect(fn) { return fn(); },
    inject(_deps, cb) { return cb(this); },
    get() { return undefined; },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args); },
    registeredTools: tools,
  };
}

function latestStates(dir) {
  const file = join(dir, "items.jsonl");
  const map = new Map();
  if (!fs.existsSync(file)) return map;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const op = JSON.parse(line);
    if (op.op === "upsert" && op.item) map.set(op.item.id, op.item);
  }
  return map;
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "cm-p2-"));
  const ctx = mockCtx();
  apply(ctx, {
    dataDir: dir,
    autoIngest: false,
    agentInstructions: false,
    extractor: "rules",
    consolidateOnStart: false,
    debug: false,
  });
  await wait(80);
  const toolOf = (name) => ctx.registeredTools.find((tool) => tool.name === name);
  t.after(async () => {
    for (const dispose of ctx.effects || []) { try { dispose(); } catch {} }
    await cleanupDir(dir);
  });
  return { dir, remember: toolOf("memory_remember"), search: toolOf("memory_search"), forget: toolOf("memory_forget") };
}

test("P2: 同一事实槽位的新值 supersede 旧值，检索只回当前值", async (t) => {
  const { dir, remember, search } = await setup(t);

  const first = await remember.execute({ content: "我原来住杭州。", type: "profile" });
  assert.equal(first.status, "saved");
  const second = await remember.execute({ content: "去年搬到苏州了。", type: "profile" });
  assert.equal(second.status, "saved");

  const states = latestStates(dir);
  const oldItem = states.get(first.id);
  const newItem = states.get(second.id);
  assert.equal(oldItem.status, "superseded", "旧值应标 superseded 而不是删除");
  assert.equal(oldItem.meta.supersededBy, newItem.id);
  assert.ok(oldItem.meta.validTo > 0, "旧值应有 validTo");
  assert.equal(newItem.meta.factKey, "居住地");
  assert.equal(newItem.meta.factValue, "苏州");
  assert.equal(newItem.meta.validFrom, oldItem.createdAt, "新值继承旧值的 validFrom");
  assert.deepEqual(newItem.meta.supersedes, [oldItem.id]);

  const hits = await search.execute({ query: "苏州", k: 5 });
  const texts = hits.results.map((hit) => hit.summary).join(" ");
  assert.ok(texts.includes("苏州"), "检索应返回当前值");
  assert.ok(!texts.includes("杭州"), "检索不应再返回被取代的旧值");
  assert.ok(!hits.results.some((hit) => hit.id === first.id), "superseded 条目不应出现在检索结果里");
});

test("P2: 同槽位同值重复写入 → NOOP，不产生新条目", async (t) => {
  const { dir, remember } = await setup(t);
  const first = await remember.execute({ content: "我目前租房在成都。", type: "profile" });
  assert.equal(first.status, "saved");
  const again = await remember.execute({ content: "我现在住在成都。", type: "profile" });
  assert.equal(again.status, "noop");
  assert.equal(again.id, first.id, "NOOP 应返回已有条目 id");

  const states = latestStates(dir);
  const actives = [...states.values()].filter((item) => item.status === "active");
  assert.equal(actives.length, 1, "同值重复写入不应新增 active 条目");
});

test("P2: 家人事实与用户事实分属不同槽位，互不 supersede", async (t) => {
  const { dir, remember } = await setup(t);
  const me = await remember.execute({ content: "我住在成都。", type: "profile" });
  const mom = await remember.execute({ content: "我妈住在南京。", type: "profile" });
  assert.equal(me.status, "saved");
  assert.equal(mom.status, "saved");
  const states = latestStates(dir);
  assert.equal(states.get(me.id).status, "active", "用户自己的居住地不应被妈妈的事实取代");
  assert.equal(states.get(mom.id).status, "active");
  assert.equal(states.get(mom.id).meta.factKey, "妈|居住地");
});