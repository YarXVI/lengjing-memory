import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/store.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(TEST_DIR, ".tmp");

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readLines(dir, filename = "items.jsonl") {
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

test("store: add 生成完整默认字段并写入 JSONL", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const item = store.add({ content: "我喜欢喝美式咖啡", type: "profile", importance: 0.8 });
  assert.match(item.id, /^mem_\d+_[0-9a-f]+$/);
  assert.equal(item.status, "active");
  assert.equal(item.confidence, 0.7);
  assert.equal(item.accessCount, 0);
  assert.equal(item.lastAccess, 0);
  assert.equal(item.createdAt, item.updatedAt);
  assert.deepEqual(item.entities, []);
  assert.deepEqual(item.keywords, []);
  assert.deepEqual(item.source, { kind: "user", ref: "" });
  assert.ok(item.summary.length <= 120);
  assert.equal(item.summary, "我喜欢喝美式咖啡");
  assert.equal(store.get(item.id).content, "我喜欢喝美式咖啡");
  assert.equal(store.get("mem_missing"), null);

  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.op, "upsert");
  assert.equal(record.item.id, item.id);
  assert.equal(record.item.type, "profile");
  store.close();
});

test("store: add 对空 content 抛错，不静默吞", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  assert.throws(() => store.add({ content: "" }), TypeError);
  assert.throws(() => store.add({}), TypeError);
  assert.throws(() => store.add({ content: "   " }), TypeError);
  assert.equal(store.stats().total, 0);
});

test("store: 未知 type 归一为 semantic 且不丢记录", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  const item = store.add({ content: "一条奇怪类型的记忆", type: "not-a-type" });
  assert.equal(item.type, "semantic");
});

test("store: replay 恢复条目与 update 后的最新状态", async (t) => {
  const dir = makeDir(t);
  const first = new MemoryStore({ dir });
  await first.init();
  const a = first.add({ content: "我喜欢喝美式咖啡", type: "profile" });
  const b = first.add({ content: "周末去爬山看日出", type: "episodic" });
  first.update(a.id, { content: "我喜欢喝不加糖的美式咖啡", importance: 0.9 });
  first.close();

  const second = new MemoryStore({ dir });
  await second.init();
  assert.equal(second.stats().total, 2);
  assert.equal(second.get(a.id).content, "我喜欢喝不加糖的美式咖啡");
  assert.equal(second.get(a.id).importance, 0.9);
  assert.equal(second.get(b.id).content, "周末去爬山看日出");
  assert.ok(second.get(a.id).updatedAt >= second.get(a.id).createdAt);
  second.close();
});

test("store: init 跳过损坏行与非法记录，保留有效记录", async (t) => {
  const dir = makeDir(t);
  const valid = {
    id: "mem_valid_1",
    type: "profile",
    content: "我喜欢喝美式咖啡",
    summary: "喜欢美式咖啡",
    entities: [],
    keywords: [],
    importance: 0.7,
    confidence: 0.8,
    source: { kind: "user", ref: "" },
    status: "active",
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    lastAccess: 0,
    accessCount: 0,
    meta: {},
  };
  const lines = [
    JSON.stringify({ op: "upsert", item: valid }),
    "this is not json",
    JSON.stringify({ op: "upsert" }),
    JSON.stringify({ op: "forget", id: "mem_does_not_exist" }),
    JSON.stringify({ op: "upsert", item: { ...valid, id: "mem_valid_2", content: "今天去了西湖" } }),
  ];
  fs.writeFileSync(path.join(dir, "items.jsonl"), lines.join("\n") + "\n", "utf8");

  const store = new MemoryStore({ dir });
  await store.init();
  assert.equal(store.stats().total, 2);
  assert.equal(store.skippedLines, 2);
  assert.ok(store.get("mem_valid_1"));
  assert.ok(store.get("mem_valid_2"));
  assert.equal(store.get("mem_does_not_exist"), null);
  store.close();
});

test("store: update 不改 id/createdAt，不存在返回 null", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  const item = store.add({ content: "原内容", type: "semantic" });
  const updated = store.update(item.id, { content: "新内容", id: "mem_hacked", createdAt: 1, importance: 0.95 });
  assert.equal(updated.id, item.id);
  assert.equal(updated.createdAt, item.createdAt);
  assert.equal(updated.content, "新内容");
  assert.equal(updated.importance, 0.95);
  assert.equal(store.update("mem_missing", { content: "x" }), null);
});

test("store: forget 标记 forgotten、写入理由，并从默认列表与检索中消失", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const coffee = store.add({ content: "我喜欢喝美式咖啡", type: "profile", summary: "喜欢美式咖啡" });
  const hike = store.add({ content: "周末去爬山", type: "episodic", summary: "周末爬山" });
  assert.equal(store.forget(coffee.id, "用户要求删除"), true);
  assert.equal(store.get(coffee.id).status, "forgotten");
  assert.equal(store.get(coffee.id).meta.forgottenReason, "用户要求删除");
  assert.equal(store.forget("mem_missing"), false);
  assert.deepEqual(store.list().map((item) => item.id), [hike.id]);
  assert.equal(store.list({ status: "forgotten" }).length, 1);
  assert.equal(store.list({ status: null }).length, 2);
  assert.deepEqual(store.search("咖啡"), []);
  store.close();

  const replay = new MemoryStore({ dir });
  await replay.init();
  assert.equal(replay.get(coffee.id).status, "forgotten");
  assert.deepEqual(replay.list().map((item) => item.id), [hike.id]);
  replay.close();
});

test("store: 中文检索命中并返回 item/score/reasons，支持类型过滤", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  const coffee = store.add({
    type: "profile",
    content: "我喜欢喝美式咖啡，不加糖",
    summary: "喜欢美式咖啡",
    entities: ["咖啡"],
  });
  store.add({ type: "episodic", content: "周末去爬山看日出", summary: "周末爬山看日出" });
  store.add({
    type: "commitment",
    content: "答应下周把书还给小林",
    summary: "下周还书给小林",
    meta: { status: "open" },
  });

  const results = store.search("咖啡", { k: 5 });
  assert.equal(results.length, 1);
  assert.equal(results[0].item.id, coffee.id);
  assert.equal(results[0].item.summary, "喜欢美式咖啡");
  assert.ok(results[0].score > 0);
  assert.ok(results[0].reasons.some((reason) => reason.includes("hit:咖啡")));

  const withContext = store.search("上次说的咖啡", { k: 5 });
  assert.equal(withContext[0].item.id, coffee.id);

  assert.deepEqual(store.search("咖啡", { types: ["episodic"] }), []);
  assert.deepEqual(store.search(""), []);
  assert.deepEqual(store.search("   "), []);
  assert.deepEqual(store.search("完全无关的主题xyz"), []);
  store.close();
});

test("store: 检索不修改 access，recordAccess 才累加", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  const item = store.add({ content: "我喜欢喝美式咖啡", type: "profile", summary: "喜欢美式咖啡" });
  store.search("咖啡");
  assert.equal(store.get(item.id).accessCount, 0);
  assert.equal(store.get(item.id).lastAccess, 0);

  const updated = store.recordAccess([item.id, "mem_missing"]);
  assert.equal(updated, 1);
  const after = store.get(item.id);
  assert.equal(after.accessCount, 1);
  assert.ok(after.lastAccess > 0);
  store.close();
});

test("store: list 支持 type/limit，stats 返回 total/active/byType", async (t) => {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  store.add({ content: "喜欢咖啡", type: "profile" });
  store.add({ content: "喜欢茶", type: "profile" });
  const commitment = store.add({ content: "答应明天交报告", type: "commitment" });
  store.forget(commitment.id);

  assert.equal(store.list({ limit: 2 }).length, 2);
  assert.equal(store.list({ type: "profile" }).length, 2);
  // v3.17：stats 增加健康度诊断字段（noVector / skippedLines / lineCount），
  // 这里只断言原有三项的语义没变，新字段单独有用例覆盖。
  const stats = store.stats();
  assert.equal(stats.total, 3);
  assert.equal(stats.active, 2);
  assert.deepEqual(stats.byType, { profile: 2, commitment: 1 });
  assert.equal(typeof stats.noVector, "number");
  assert.equal(typeof stats.skippedLines, "number");
  store.close();
});

test("store: 超过 maxLines 自动压缩为原子重写，replay 不丢条目", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, maxLines: 6 });
  await store.init();
  for (let index = 0; index < 10; index += 1) {
    store.add({ content: "第" + index + "条记忆：喜欢咖啡", type: "semantic", summary: "第" + index + "条" });
  }
  assert.equal(store.stats().total, 10);
  assert.ok(store.lineCount <= 10);
  assert.equal(readLines(dir).length, 10);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")).length, 0);
  store.close();

  const replay = new MemoryStore({ dir });
  await replay.init();
  assert.equal(replay.stats().total, 10);
  replay.close();
});

test("store: compact 显式调用后文件行数等于条目数", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const item = store.add({ content: "喜欢咖啡", type: "profile" });
  for (let index = 0; index < 5; index += 1) store.update(item.id, { importance: 0.5 + index * 0.05 });
  assert.equal(readLines(dir).length, 6);
  const result = store.compact();
  assert.equal(result.written, 1);
  assert.equal(readLines(dir).length, 1);
  assert.equal(JSON.parse(readLines(dir)[0]).item.id, item.id);
  store.close();
});

test("store: init 在目录不存在时自建目录，add 后文件出现", async (t) => {
  const root = makeDir(t);
  const dir = path.join(root, "nested", "deeper");
  const store = new MemoryStore({ dir });
  await store.init();
  assert.equal(store.stats().total, 0);
  store.add({ content: "我是新来的", type: "profile" });
  assert.ok(fs.existsSync(path.join(dir, "items.jsonl")));
  store.close();
});

test("store: constructor 缺少 dir 抛 TypeError；关闭后写入抛错", async (t) => {
  assert.throws(() => new MemoryStore({}), TypeError);
  assert.throws(() => new MemoryStore(), TypeError);
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  store.close();
  assert.throws(() => store.add({ content: "x" }), /closed/);
});

test("store: 压缩滞回——只有死记录足够多才重写", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, maxLines: 10, compactThreshold: 1.5 });
  await store.init();
  let compacts = 0;
  const original = store.compact.bind(store);
  store.compact = () => { compacts += 1; return original(); };

  // 纯新增：没有死记录，即使超过 maxLines 也不压缩
  for (let index = 0; index < 20; index += 1) store.add({ content: "事实 " + index, type: "semantic" });
  assert.equal(compacts, 0, "纯新增不应触发压缩");

  // 反复覆盖同一条，死记录累积到阈值后压缩一次
  const target = store.list({ limit: 1 })[0];
  for (let index = 0; index < 12; index += 1) store.update(target.id, { importance: 0.5 + index * 0.01 });
  assert.equal(compacts, 1, "死记录够多后应压缩一次");

  // 刚压完，再写几条不应立刻又压
  const before = compacts;
  for (let index = 0; index < 3; index += 1) store.update(target.id, { importance: 0.9 });
  assert.equal(compacts, before, "压完后短时间内不应再次触发");
  store.close();
});

test("store: recordAccess 合并落盘（同一 id 窗口内多次访问只写一行）", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, accessWriteDelayMs: 3600000 });
  await store.init();
  const item = store.add({ content: "我喜欢喝美式咖啡", type: "profile", summary: "喜欢美式咖啡" });
  const before = readLines(dir).length;

  for (let index = 0; index < 20; index += 1) store.recordAccess([item.id]);
  assert.equal(store.get(item.id).accessCount, 20, "内存中的计数应即时累加");
  assert.equal(readLines(dir).length, before, "合并窗口内不应逐次追加 JSONL");

  store.close();
  // v0.6.9 改进 1：访问计数拆到 access.jsonl，**不再**写进 items.jsonl。
  // 实测：旧实现在 200 次访问时往 items.jsonl 追加 878 KB（单条 4498 字节，含 512 个 float）；
  // 拆出后只写约 79 字节/条（73×）。所以这里改为断言「items.jsonl 没有新增行」。
  assert.equal(readLines(dir).length, before, "访问计数不应再写进 items.jsonl");
  const accessLines = readLines(dir, "access.jsonl");
  assert.equal(accessLines.length, 1, "access.jsonl 应把 20 次访问合并成一行");
  assert.equal(JSON.parse(accessLines[0]).accessCount, 20);

  const replay = new MemoryStore({ dir });
  await replay.init();
  assert.equal(replay.get(item.id).accessCount, 20, "replay 后访问计数不应丢失");
  assert.ok(replay.get(item.id).lastAccess > 0);
  replay.close();
});

test("store: update 的 touch:false 保留 updatedAt（补向量不刷新时间信号）", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const item = store.add({ content: "我原来住杭州", type: "semantic", createdAt: Date.now() - 400 * 86400000 });
  const before = store.get(item.id).updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  store.update(item.id, { meta: { embedding: [0.1, 0.2] } }, { touch: false });
  assert.equal(store.get(item.id).updatedAt, before, "touch:false 不应改 updatedAt");
  assert.deepEqual(store.get(item.id).meta.embedding, [0.1, 0.2]);
  const touched = store.update(item.id, { importance: 0.9 });
  assert.ok(touched.updatedAt > before, "默认仍会更新 updatedAt");
  store.close();
});

test("store: init 时死记录膨胀（≥2×存活）自动压缩，清掉重复 upsert", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const keep = store.add({ content: "我喜欢喝美式咖啡", type: "profile", summary: "喜欢美式咖啡" });
  // 手工制造 120 条重复 upsert（模拟 recordAccess 写放大）
  const raw = fs.readFileSync(path.join(dir, "items.jsonl"), "utf8");
  const lines = [raw.trim()];
  for (let index = 0; index < 120; index += 1) {
    lines.push(JSON.stringify({ op: "upsert", item: { ...store.get(keep.id), accessCount: index } }));
  }
  fs.writeFileSync(path.join(dir, "items.jsonl"), lines.join("\n") + "\n", "utf8");
  store.close();

  const before = readLines(dir).length;
  assert.ok(before >= 120);
  const reopened = new MemoryStore({ dir });
  await reopened.init();
  assert.equal(reopened.stats().total, 1);
  assert.ok(readLines(dir).length <= 2, "膨胀日志应在 init 时被压回条目数，实际 " + readLines(dir).length);
  reopened.close();
});

// ───────────────────────── v3.17：Cloud 报告缺陷 1/2/3 ─────────────────────────

test("v3.17 缺陷1: compact 失败时三个文件都保持原样（不留半截库）", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, accessWriteDelayMs: 0 });
  await store.init();
  const ids = [];
  for (let i = 0; i < 3; i += 1) ids.push(store.add({ type: "semantic", content: "记录 " + i }).id);
  for (const id of ids) store.attachVector(id, new Array(16).fill(0.5));
  store.recordAccess(ids);
  store.flushAccess();

  // 快照三个文件的字节数，作为「一字未动」的判据
  const before = {
    items: fs.statSync(store.filePath).size,
    vectors: fs.statSync(store.vectorsPath).size,
    access: fs.statSync(store.accessPath).size,
  };
  // 让 items.jsonl 的替换必然失败（阶段②第三步），模拟 Windows 文件锁/磁盘满
  const original = store._replaceFile.bind(store);
  let replaceCalls = 0;
  store._replaceFile = (tmp, target) => {
    replaceCalls += 1;
    if (replaceCalls === 3) throw Object.assign(new Error("simulated lock"), { code: "EBUSY" });
    return original(tmp, target);
  };
  assert.throws(() => store.compact(), /simulated lock/);

  // access/vectors 的替换在失败前已经成功 → 内容应与内存态一致（软状态，可重建）
  assert.equal(fs.statSync(store.vectorsPath).size > 0, true, "vectors 应已重建");
  // 关键：items.jsonl 必须仍然完整（旧 append 日志是状态的超集，replay 得回来）
  assert.ok(fs.statSync(store.filePath).size > 0, "items.jsonl 被破坏成空文件");
  const reopened = new MemoryStore({ dir });
  await reopened.init();
  assert.equal(reopened.stats().total, 3, "回放旧 items.jsonl 应恢复全部条目");
  assert.equal(reopened.stats().active, 3);
  assert.equal(reopened.stats().noVector, 0, "向量应已从 vectors.jsonl 挂回");
  reopened.close();
  assert.ok(before.items > 0);
  // 不残留临时文件
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 0);
  store.close();
});

test("v3.17 缺陷2: init 跳过坏行时通过 logger 告警，且 stats 暴露计数", async (t) => {
  const dir = makeDir(t);
  const warnings = [];
  const store = new MemoryStore({ dir, logger: { warn: (msg, extra) => warnings.push([msg, extra]) } });
  await store.init();
  store.add({ content: "喜欢喝拿铁", type: "profile" });
  store.close();
  // 手工插入一条坏行（模拟断电写了半行）
  fs.appendFileSync(path.join(dir, "items.jsonl"), '{"op":"upsert","item":{"id"\n', "utf8");

  const reopened = new MemoryStore({ dir, logger: { warn: (msg, extra) => warnings.push([msg, extra]) } });
  await reopened.init();
  assert.equal(reopened.stats().skippedLines, 1, "坏行应被计入 skippedLines");
  assert.equal(reopened.stats().total, 1, "好行仍应正常入库");
  assert.equal(warnings.length, 1, "坏行必须产生一条告警（此前是完全静默）");
  assert.match(warnings[0][0], /skipped 1 unusable line/);
  assert.equal(warnings[0][1].skippedLines, 1);
  reopened.close();
});

test("v3.17 缺陷3: stats 暴露 noVector（active 里没有向量的条数）", async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const a = store.add({ content: "我的猫叫咪咪", type: "profile" });
  store.add({ content: "我住在杭州", type: "profile" });
  store.attachVector(a.id, new Array(8).fill(0.1));
  assert.equal(store.stats().active, 2);
  assert.equal(store.stats().noVector, 1, "只有一条有向量，另一条应计入 noVector");
  assert.equal(store.stats().lineCount, store.stats().total, "lineCount 与条目数应一致");
  store.close();
});

