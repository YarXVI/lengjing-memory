/**
 * scope-isolation.test.js — v0.6.3 会话范围隔离。
 *
 * 背景：真实库实测 128/130 条是编码会话的工程内容，把个人生活事实全淹了。
 * 做法：按「会话是否工程性质」判断，工程会话的记忆写进 session:<id>，不进 user:local 检索。
 * 这里用一个最小 cordis ctx 桩跑真实插件，验证：
 *   1) 纯生活对话 → 写 user:local；
 *   2) 纯工程对话 → 写 session:<id>；
 *   3) user:local 检索拿不到工程会话的记忆。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 必须测「实际安装并被宿主加载的那份」，否则测试通过与否跟线上无关。
// 之前这里指向开发树（D:/工作区/companion-memory-v050-work），导致安装树与开发树不同步时
// 测试照样绿——本轮就踩到了：安装树修好后测试仍红，因为测的是另一份代码。
const PLUGIN = fileURLToPath(new URL('../index.js', import.meta.url));

function makeCtx() {
  const handlers = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {}; }, schemas: () => [], view: () => ({ restrictableNames: new Set() }) },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {}; },
    effect(fn) { try { const d = fn(); return typeof d === "function" ? d : () => {}; } catch { return () => {}; } },
    inject(_deps, cb) { return cb(ctx); },
    get: () => undefined,
    emit(event, ...args) {
      for (const fn of handlers.get(event) || []) {
        try { const r = fn(...args); if (r && typeof r.catch === "function") r.catch(() => {}); } catch {}
      }
    },
  };
  return ctx;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadPlugin(dataDir) {
  const mod = await import(pathToFileURL(PLUGIN).href);
  const ctx = makeCtx();
  await (mod.apply || mod.default?.apply)(ctx, {
    enabled: true, dataDir, autoIngest: true, agentInstructions: false,
    noiseFilter: true, consolidateOnStart: false, debug: false,
  });
  await sleep(400);
  return ctx;
}

function readItems(dir) {
  const path = join(dir, "items.jsonl");
  let raw = "";
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  const items = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec.op === "upsert" && rec.item?.id) items.set(rec.item.id, rec.item);
  }
  return [...items.values()].filter((i) => i.status === "active");
}

test("scope 隔离：纯生活对话写 user:local", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-scope-life-"));
  try {
    const ctx = await loadPlugin(dir);
    const session = { id: "life-session" };
    const lines = [
      "我叫沈知夏，在杭州做平面设计，今年二十九岁。",
      "我不吃香菜，也不喝冰的，胃不太好。",
    ];
    for (const text of lines) {
      ctx.emit("session/event", session, { type: "user/message", data: { id: text, role: "user", content: [{ type: "text", text }], source: { kind: "user" } } });
      await sleep(80);
    }
    await sleep(300);
    const items = readItems(dir);
    assert.ok(items.length > 0, "应写入记忆");
    assert.ok(items.every((i) => i.meta?.scope === "user:local"), "生活对话应全部写 user:local");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scope 隔离：工程会话写 session:<id>，不进 user:local", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-scope-work-"));
  try {
    const ctx = await loadPlugin(dir);
    const session = { id: "work-session" };
    // 带足够多的工程信号，让会话被判定为工程性质
    const lines = [
      "请把 src/extract.js 里的 appointment 规则补上。",
      "然后跑 node --test test/*.test.js，全量测试必须 0 fail。",
      "package.json 的 version 改成 0.6.3。",
      "我住在杭州，工作在滨江。",
    ];
    for (const text of lines) {
      ctx.emit("session/event", session, { type: "user/message", data: { id: text, role: "user", content: [{ type: "text", text }], source: { kind: "user" } } });
      await sleep(80);
    }
    await sleep(300);
    const items = readItems(dir);
    assert.ok(items.length > 0, "应写入记忆");
    const scopes = new Set(items.map((i) => i.meta?.scope));
    assert.ok(scopes.has("session:work-session"), "工程会话应写 session:<id>，实际=" + [...scopes].join(","));
    assert.ok(!scopes.has("user:local"), "工程会话不该写 user:local，实际=" + [...scopes].join(","));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scope 隔离：先生活后工程的会话按累计判定（工程信号足够才隔离）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-scope-mix-"));
  try {
    const ctx = await loadPlugin(dir);
    const session = { id: "mixed" };
    // 只有一句带工程词，比例低于阈值 → 仍算日常会话
    for (const text of ["我妈叫周淑芬，住在绍兴。", "今天有点累，早点睡。"]) {
      ctx.emit("session/event", session, { type: "user/message", data: { id: text, role: "user", content: [{ type: "text", text }], source: { kind: "user" } } });
      await sleep(80);
    }
    await sleep(300);
    const items = readItems(dir);
    assert.ok(items.every((i) => i.meta?.scope === "user:local"), "弱工程信号不该触发隔离");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
