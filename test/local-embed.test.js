import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalEmbedder } from "../src/local-embed.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, "..");
const MODEL_DIR = path.join(PLUGIN_DIR, "models", "bge-small-zh-v1.5");
const RUNTIME_DIR = path.join(PLUGIN_DIR, "runtime", "ort");

const available =
  fs.existsSync(path.join(MODEL_DIR, "onnx", "model_int8.onnx")) &&
  fs.existsSync(path.join(RUNTIME_DIR, "ort-wasm-simd-threaded.wasm"));

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

test("local-embed: 加载模型并输出 512 维归一化向量，语义相近>无关", { skip: !available }, async () => {
  const embedder = await createLocalEmbedder({ runtimeDir: RUNTIME_DIR, modelDir: MODEL_DIR, pooling: "cls" });
  assert.equal(embedder.dim, 512);

  const vectors = await embedder.embed(["用户租住在成都", "用户喜欢乌龙茶", "我目前住在哪个城市？"]);
  assert.equal(vectors.length, 3);
  assert.equal(vectors[0].length, 512);
  for (const vector of vectors) {
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    assert.ok(Math.abs(norm - 1) < 1e-3, "向量应归一化");
  }
  const related = cosine(vectors[0], vectors[2]);
  const unrelated = cosine(vectors[1], vectors[2]);
  assert.ok(related > unrelated, `语义相近应更高: related=${related.toFixed(3)} unrelated=${unrelated.toFixed(3)}`);
});

test("local-embed: 重复调用结果一致（加载幂等 + 推理确定性）", { skip: !available }, async () => {
  const a = await createLocalEmbedder({ runtimeDir: RUNTIME_DIR, modelDir: MODEL_DIR });
  const b = await createLocalEmbedder({ runtimeDir: RUNTIME_DIR, modelDir: MODEL_DIR });
  const va = await a.embed(["我的生日是 7 月 4 日"]);
  const vb = await b.embed(["我的生日是 7 月 4 日"]);
  assert.deepEqual(va, vb);
});

test("local-embed: 8 条批量延迟可观测（不设硬阈值）", { skip: !available }, async () => {
  const embedder = await createLocalEmbedder({ runtimeDir: RUNTIME_DIR, modelDir: MODEL_DIR });
  const texts = Array.from({ length: 8 }, (_, index) => "第 " + index + " 条记忆：用户喜欢在周末去公园散步。");
  await embedder.embed(texts); // warm
  const started = performance.now();
  await embedder.embed(texts);
  const ms = performance.now() - started;
  assert.ok(ms < 3000, "8 条批量应 < 3s，实际 " + Math.round(ms) + "ms");
  console.log("[local-embed] 8 条批量耗时 " + Math.round(ms) + "ms");
});

test("local-embed: 缺资产时给出可降级的错误", { skip: !available }, async () => {
  await assert.rejects(
    () => createLocalEmbedder({ runtimeDir: path.join(PLUGIN_DIR, "runtime", "missing"), modelDir: MODEL_DIR }),
    /runtime|not|ENOENT|missing/i,
  );
});