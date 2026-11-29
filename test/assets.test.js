import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAssets,
  locateAssets,
  seedRuntimeJs,
  ensureAssets,
  DEFAULT_MODEL,
  DEFAULT_RUNTIME,
  RERANK_MODEL,
  checkRerankModel,
  locateRerankModel,
  ensureRerankModel,
  rerankModelCandidates,
  copyManifestAssets,
} from "../src/assets.js";

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-assets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// v0.9.8：模型与 wasm 不再随仓库分发（见 README「从干净检出运行」），
// 所以这条「插件目录自带模型」的断言只在开发期布局成立。
// 用 skip 而不是删除：保留了「有模型时它能被正确识别」这个判据，
// 同时在干净检出下不会误报红。
const HAS_BUNDLED_ASSETS = (() => {
  try { return locateAssets({ pluginDir: PLUGIN_DIR }).ok } catch { return false }
})()

test("assets: 开发期布局（插件目录自带模型+运行时）能被识别为完整可用", { skip: !HAS_BUNDLED_ASSETS && "干净检出未附带模型（见 README）" }, () => {
  const found = locateAssets({ pluginDir: PLUGIN_DIR });
  assert.equal(found.ok, true, "插件目录应带完整资产，missing=" + JSON.stringify(found.missing));
  assert.ok(found.modelDir.includes(DEFAULT_MODEL.name));
  assert.ok(found.runtimeDir.includes("ort"));
});

test("assets: checkAssets 能指出缺失项（空 dataDir）", (t) => {
  const dataDir = tmpDir(t);
  const checked = checkAssets({ modelDir: path.join(dataDir, "models", DEFAULT_MODEL.name), runtimeDir: path.join(dataDir, "runtime", "ort") });
  assert.equal(checked.ok, false);
  assert.ok(checked.missing.length >= DEFAULT_MODEL.files.length);
});

test("assets: autoDownload=false 且没有资产时返回 unavailable（不联网、不崩）", async (t) => {
  const pluginDir = tmpDir(t);
  const dataDir = tmpDir(t);
  const result = await ensureAssets({ pluginDir, dataDir, autoDownload: false });
  assert.equal(result.ok, false);
  assert.equal(result.source, "unavailable");
  assert.equal(result.modelDir, null);
});

test("assets: sha256 校验能识别被篡改的模型文件", async (t) => {
  const pluginDir = tmpDir(t);
  const assets = path.join(pluginDir, "assets", "models", DEFAULT_MODEL.name);
  const runtimeDir = path.join(pluginDir, "assets", "runtime", "ort");
  fs.mkdirSync(path.join(assets, "onnx"), { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  // 用正确大小但错误内容的文件（校验大小通过、sha256 失败）
  for (const file of DEFAULT_MODEL.files) {
    fs.writeFileSync(path.join(assets, file.name), Buffer.alloc(file.size, 0));
  }
  for (const file of DEFAULT_RUNTIME.files) {
    fs.writeFileSync(path.join(runtimeDir, file.name), Buffer.alloc(file.size, 0));
  }
  for (const name of ["ort.node.min.mjs", "ort-wasm-simd-threaded.mjs", "common/package.json"]) {
    fs.mkdirSync(path.dirname(path.join(runtimeDir, name)), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, name), "// stub");
  }
  const dataDir = tmpDir(t);
  const result = await ensureAssets({ pluginDir, dataDir, autoDownload: false, verify: true });
  assert.equal(result.ok, false, "哈希不匹配时不应返回 ok（autoDownload=false 时直接 unavailable）");
});

test("assets: seedRuntimeJs 把插件内置的运行时 JS 复制到目标目录", (t) => {
  const target = path.join(tmpDir(t), "runtime", "ort");
  const ok = seedRuntimeJs({ pluginDir: PLUGIN_DIR, targetRuntimeDir: target });
  assert.equal(ok, true);
  assert.ok(fs.existsSync(path.join(target, "ort.node.min.mjs")));
  assert.ok(fs.existsSync(path.join(target, "common", "dist", "esm", "index.js")));
});

// ---------------------------------------------------------------------------
// v0.9.2：精排模型改为「用户级共享缓存」（<legacyDir>/assets/models/<name>）
// ---------------------------------------------------------------------------

test("assets: 精排候选顺序 = dataDir → 共享缓存 → 插件目录（sharedDir 是 assets，不再拼一层 assets）", (t) => {
  const root = tmpDir(t);
  const pluginDir = path.join(root, "plugin");
  const dataDir = path.join(root, "data");
  const sharedDir = path.join(root, "legacy", "assets");
  assert.deepEqual(rerankModelCandidates({ pluginDir, dataDir, sharedDir }), [
    path.join(dataDir, "assets", "models", RERANK_MODEL.name),
    // 关键：sharedDir 已经是 assets 目录，所以是 models/<name>
    path.join(sharedDir, "models", RERANK_MODEL.name),
    path.join(pluginDir, "assets", "models", RERANK_MODEL.name),
    path.join(pluginDir, "models", RERANK_MODEL.name),
  ]);
  assert.deepEqual(rerankModelCandidates({}), [], "空参数不应产生候选");
  assert.deepEqual(rerankModelCandidates({ sharedDir }), [path.join(sharedDir, "models", RERANK_MODEL.name)]);
});

test("assets: locateRerankModel 能命中共享缓存（真实共享缓存存在时）", (t) => {
  const sharedDir = path.join(os.homedir(), ".dsh", "companion-memory", "assets");
  const sharedModel = path.join(sharedDir, "models", RERANK_MODEL.name);
  if (!checkRerankModel({ modelDir: sharedModel }).ok) {
    t.skip("本机没有共享缓存 " + sharedModel);
    return;
  }
  const dataDir = tmpDir(t);
  const found = locateRerankModel({ dataDir, sharedDir });
  assert.equal(found.ok, true, "共享缓存应被 locateRerankModel 命中");
  assert.equal(found.modelDir, sharedModel);
  assert.equal(found.source, "existing");
});

test("assets: ensureRerankModel 落点优先共享缓存（sharedDir 已存在且可写时不在 dataDir 建副本）", async (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, "data");
  const sharedDir = path.join(root, "legacy", "assets");
  fs.mkdirSync(dataDir, { recursive: true });
  // 共享缓存目录必须已存在才会被采用（不存在时按需求回退 dataDir）
  fs.mkdirSync(sharedDir, { recursive: true });
  const result = await ensureRerankModel({
    dataDir,
    sharedDir,
    autoDownload: true,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(result.ok, false);
  assert.match(String(result.reason), /network down/i);
  // downloadFile 会先建目标目录：目录建在共享缓存下 = 落点选对了
  assert.ok(
    fs.existsSync(path.join(sharedDir, "models", RERANK_MODEL.name)),
    "下载落点应是共享缓存 <sharedDir>/models/<name>",
  );
  assert.equal(
    fs.existsSync(path.join(dataDir, "assets", "models", RERANK_MODEL.name)),
    false,
    "共享缓存可写时不应在 dataDir 下建模型副本",
  );
});

test("assets: sharedDir 不存在时不主动创建，回退 dataDir", async (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, "data");
  const sharedDir = path.join(root, "no-such-legacy", "assets"); // 父目录都没有
  fs.mkdirSync(dataDir, { recursive: true });
  const result = await ensureRerankModel({
    dataDir,
    sharedDir,
    autoDownload: true,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(result.ok, false);
  assert.match(String(result.reason), /network down/i);
  assert.ok(
    fs.existsSync(path.join(dataDir, "assets", "models", RERANK_MODEL.name)),
    "回退落点应是 dataDir/assets/models/<name>",
  );
  assert.equal(fs.existsSync(sharedDir), false, "不该在用户主目录里凭空建共享缓存树");
});

test("assets: sharedDir 不可写（同名文件挡住）时回退 dataDir，不抛错", async (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, "data");
  const blocked = path.join(root, "legacy-file"); // 用「文件」占住 sharedDir，mkdir 必失败
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(blocked, "not a dir", "utf8");
  const result = await ensureRerankModel({
    dataDir,
    sharedDir: blocked,
    autoDownload: true,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(result.ok, false);
  assert.match(String(result.reason), /network down/i, "应回退后走到下载，而不是因权限/路径问题挂掉");
  assert.ok(
    fs.existsSync(path.join(dataDir, "assets", "models", RERANK_MODEL.name)),
    "回退落点应是 dataDir/assets/models/<name>",
  );
  assert.equal(fs.statSync(blocked).isFile(), true, "不该把占位的文件换成目录");
});

test("assets: copyManifestAssets 默认复制精排模型，includeRerank=false 时跳过", (t) => {
  const root = tmpDir(t);
  const source = path.join(root, "src", "assets");
  const rerankDir = path.join(source, "models", RERANK_MODEL.name);
  fs.mkdirSync(path.join(rerankDir, "onnx"), { recursive: true });
  fs.writeFileSync(path.join(rerankDir, "tokenizer.json"), "t");
  fs.writeFileSync(path.join(rerankDir, "onnx", "model_int8.onnx"), "o");

  const withRerank = path.join(root, "dst1", "assets");
  assert.equal(copyManifestAssets({ sourceAssetsDir: source, targetAssetsDir: withRerank }), 2);
  assert.ok(fs.existsSync(path.join(withRerank, "models", RERANK_MODEL.name, "onnx", "model_int8.onnx")));

  const withoutRerank = path.join(root, "dst2", "assets");
  assert.equal(copyManifestAssets({ sourceAssetsDir: source, targetAssetsDir: withoutRerank, includeRerank: false }), 0);
  assert.equal(fs.existsSync(path.join(withoutRerank, "models", RERANK_MODEL.name)), false);

  // 源与目标同一目录（共享缓存本体）时，默认参数也不会自己复制自己
  assert.equal(copyManifestAssets({ sourceAssetsDir: source, targetAssetsDir: source }), 0);
});
