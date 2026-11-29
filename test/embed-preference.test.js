import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { apply } from "../index.js";
import { PANEL_FIELDS } from "../src/panel.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, "..");
const RUNTIME_DIR = path.join(PLUGIN_DIR, "runtime", "ort");
const MODEL_DIR = path.join(PLUGIN_DIR, "models", "bge-small-zh-v1.5");
const hasLocalAssets =
  fs.existsSync(path.join(RUNTIME_DIR, "ort-wasm-simd-threaded.wasm")) &&
  fs.existsSync(path.join(MODEL_DIR, "onnx", "model_int8.onnx"));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 起一个假的 dsh-npu 面板：始终报告有一个 ready 的 memory 检索槽位。 */
function startFakeNpu() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/plugins/dsh-npu/panel/state") {
      hits += 1;
      res.end(JSON.stringify({
        ok: true,
        runningPort: 1,
        config: { frontPort: 47300, bindHost: "127.0.0.1", lanNoAuth: true, slots: [{ id: "memory-llamacpp-cuda", backend: "llamacpp-cuda", name: "memory", embed: true, enabled: true, model: "D:\\mods\\WeMM.gguf" }] },
        status: { front: "http://127.0.0.1:47300/v1", slots: [{ id: "memory-llamacpp-cuda", ready: true }] },
        models: [{ name: "WeMM.gguf" }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      origin: `http://127.0.0.1:${server.address().port}`,
      hits: () => hits,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function bootPlugin({ config, npuOrigin, dataDir }) {
  const handlers = new Map();
  const tools = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {}; } },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {}; },
    effect(fn) { try { return fn(); } catch { return () => {}; } },
    inject(_deps, cb) { return cb(this); },
    get(name) { return npuOrigin && name === "webServer" ? { getOrigin: () => npuOrigin } : undefined; },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args); },
  };
  apply(ctx, {
    dataDir,
    autoIngest: false,
    agentInstructions: false,
    extractor: "rules",
    consolidateOnStart: false,
    assetsAutoDownload: false,
    embedEnabled: true,
    localModelEnabled: true,
    ...config,
  });
  const logPath = path.join(dataDir, "debug", "plugin.log");
  return { tools, log: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "") };
}

function makeDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-pref-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("默认配置：嵌入来源 = local，且完全不探测 NPU（不占用用户 NPU）", { skip: !hasLocalAssets }, async (t) => {
  const npu = await startFakeNpu();
  t.after(() => npu.close());
  const dataDir = makeDataDir(t);
  const plugin = bootPlugin({ config: {}, npuOrigin: npu.origin, dataDir });

  await wait(5000);
  const log = plugin.log();
  // 默认档只用内置小模型做 embedding：不预热、不推理、不把 NPU 当嵌入来源。
  assert.ok(!/npu-warm/.test(log), "默认档不应预热 NPU 模型");
  assert.ok(!/"source":"npu"/.test(log), "默认档不应把 NPU 作为嵌入来源");
  assert.match(log, /local-embedder-ready/, "默认档应加载内置小模型");
  assert.match(log, /"source":"local"/, "默认档应记录生效来源为 local");
  // 允许一次只读探测：用来决定状态页是否显示「NPU 增强检索」卡片。
  assert.match(log, /npu-availability/, "应记录 NPU 可用性探测结果");
});

test("embedPrefer=npu：用户手动开启后才使用 NPU 检索槽位", { skip: !hasLocalAssets }, async (t) => {
  const npu = await startFakeNpu();
  t.after(() => npu.close());
  const dataDir = makeDataDir(t);
  const plugin = bootPlugin({ config: { embedPrefer: "npu" }, npuOrigin: npu.origin, dataDir });

  await wait(5000);
  const log = plugin.log();
  assert.match(log, /embed-npu-detected/, "开启后应识别 NPU 检索槽位");
  assert.ok(npu.hits() > 0, "开启后应请求 dsh-npu 面板");
  assert.match(log, /"source":"npu"/, "开启后应使用 NPU");
});

test("面板字段：嵌入来源是三档枚举，默认 local，且含 NPU 选项", () => {
  const field = PANEL_FIELDS.find((item) => item.key === "embedPrefer");
  assert.ok(field, "embedPrefer 字段必须存在");
  assert.equal(field.hidden, true, "embedPrefer 改由状态页卡片切换，配置页隐藏");
  assert.equal(field.type, "enum");
  const values = (field.options || []).map((option) => option.value);
  assert.deepEqual(values, ["local", "npu", "auto"]);
  assert.match(field.hint.zh, /默认只用内置小模型/);
});
