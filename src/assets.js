/**
 * assets.js — 本地嵌入模型 / WASM 运行时的"轻量包"资源管理。
 *
 * 两种发布形态共用同一套代码：
 * - 轻量包：插件目录只有代码 + 运行时 JS（约 300KB），首次使用时自动联网把
 *   「onnxruntime-web 的 wasm」和「bge-small-zh-v1.5 ONNX」下载到 <dataDir>/assets；
 * - 完整包：上述文件已经放进插件目录（assets/models、assets/runtime），零联网即可用。
 *
 * 安全与健壮性：
 * - 每个下载文件都校验 sha256 与大小；先写 .part 再原子 rename，失败不留半成品；
 * - 下载失败/校验失败 → 返回 null，调用方自动退回纯词面，不影响插件其他功能；
 * - 所有 URL 可配置（国内默认 hf-mirror + jsDelivr），也支持完全离线（assetsAutoDownload=false）。
 *
 * 纯 Node ESM，只用 node:fs / node:crypto / node:path / node:os。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** bge-small-zh-v1.5（int8 ONNX，512 维，CLS pooling）*/
export const DEFAULT_MODEL = Object.freeze({
  name: "bge-small-zh-v1.5",
  repo: "Xenova/bge-small-zh-v1.5",
  dim: 512,
  pooling: "cls",
  queryPrefix: "为这个句子生成表示以用于检索相关文章：",
  files: [
    { name: "tokenizer.json", size: 439125, sha256: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26" },
    { name: "config.json", size: 716, sha256: "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f" },
    { name: "onnx/model_int8.onnx", size: 23903394, sha256: "b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5" },
  ],
});

/** onnxruntime-web（裁剪版只用到这一个 wasm；JS 已随插件内置）*/
export const DEFAULT_RUNTIME = Object.freeze({
  name: "onnxruntime-web",
  version: "1.31.1",
  files: [
    { name: "ort-wasm-simd-threaded.wasm", size: 14848852, sha256: "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d" },
  ],
});

export const DEFAULT_MODEL_BASE_URL = "https://hf-mirror.com";
export const DEFAULT_RUNTIME_BASE_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist";

/**
 * 可选 cross-encoder 精排模型（rerankEnabled=true 才会用到；默认不下载）。
 *
 * 选型见 RERANK-REPORT.md：同机 WASM 实测 10 对 ≈230ms / 20 对 ≈645ms，
 * 40 题终验集在「k=10 候选 + 查询侧一跳上下文扩展」下 40/40（原 38/40）。
 * XLM-R base（SentencePiece/Unigram）——分词器是纯 JS 重写的，见 src/rerank-tokenizer.js。
 */
/**
 * 可选精排模型。默认选 **MIT** 许可的 bge-reranker-base（可随插件分发），
 * 而不是效果最好的 jina-reranker-v2（CC-BY-NC-4.0 非商用，不可随产品分发）。
 *
 * 实测（WASM 4 线程，插件内）：20 对 469ms、10 对 226ms、单对 38ms、加载 0.55s、278.8MB。
 * 终验 40 题：38/40（不精排）→ 39/40（+1 跳上下文扩展后）。
 *
 * 想换模型只需改本 manifest（rerank.js 与模型无关）：
 *   - 质量最优 40/40：BAAI/bge-reranker-v2-m3（Apache-2.0，570MB，10 对约 1.1s）
 *   - 效果最好但**非商用**：jinaai/jina-reranker-v2-base-multilingual（CC-BY-NC-4.0，280MB，10 对 230ms）
 */
export const RERANK_MODEL = Object.freeze({
  name: "bge-reranker-base",
  repo: "Xenova/bge-reranker-base",
  license: "MIT",
  onnxPath: "onnx/model_int8.onnx",
  files: [
    { name: "tokenizer.json", size: 17098079, sha256: "48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c" },
    { name: "onnx/model_int8.onnx", size: 278825308, sha256: "2059d8ef0b6e935b4845e11b38c9af9e9e2e7b91f69fc99efe03254e0a7da8d3" },
  ],
});

/** 运行时 JS 文件（随插件包内置，不需要下载）*/
const RUNTIME_JS_FILES = ["ort.node.min.mjs", "ort-wasm-simd-threaded.mjs", "common/package.json"];

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 目录里模型/运行时是否齐全（**只比文件大小**，不做完整性校验）。
 *
 * 修复：删掉形参 `verify` —— 它被声明却从未被读取（死参数），注释写着
 * 「不校验 sha，除非 verify=true」会让调用方误以为传了就校验。
 * 实测：把 3 个模型文件 truncate 成全零但大小不变 → locateAssets.ok === true。
 * 职责分工与 checkRerankModel 一致：本函数只回答「文件在不在、大小对不对」；
 * **完整性校验由 ensureAssets / ensureRerankModel 负责**（它们内部用 sha256File）。
 */
export function checkAssets({ modelDir, runtimeDir } = {}) {
  const missing = [];
  if (!modelDir) return { ok: false, missing: ["modelDir"], modelDir: null, runtimeDir: null };
  for (const file of DEFAULT_MODEL.files) {
    const target = path.join(modelDir, file.name);
    if (statSize(target) !== file.size) missing.push("model:" + file.name);
  }
  for (const file of DEFAULT_RUNTIME.files) {
    const target = path.join(runtimeDir || "", file.name);
    if (statSize(target) !== file.size) missing.push("runtime:" + file.name);
  }
  for (const name of RUNTIME_JS_FILES) {
    const target = path.join(runtimeDir || "", name);
    if (!fs.existsSync(target)) missing.push("runtime-js:" + name);
  }
  return { ok: missing.length === 0, missing, modelDir, runtimeDir };
}

/** 找个可用的已有资产目录（完整包 or 之前下载过的 dataDir）。 */
export function locateAssets({ pluginDir, dataDir } = {}) {
  const candidates = [];
  if (pluginDir) candidates.push({ base: pluginDir, modelDir: path.join(pluginDir, "assets", "models", DEFAULT_MODEL.name), runtimeDir: path.join(pluginDir, "assets", "runtime", "ort") });
  if (dataDir) candidates.push({ base: dataDir, modelDir: path.join(dataDir, "assets", "models", DEFAULT_MODEL.name), runtimeDir: path.join(dataDir, "assets", "runtime", "ort") });
  // 开发期布局：模型/runtime 直接放在插件目录（老布局兼容）
  if (pluginDir) candidates.push({ base: pluginDir, modelDir: path.join(pluginDir, "models", DEFAULT_MODEL.name), runtimeDir: path.join(pluginDir, "runtime", "ort") });
  for (const candidate of candidates) {
    const checked = checkAssets(candidate);
    if (checked.ok) return { ...checked, source: "existing" };
  }
  return { ok: false, missing: ["no-complete-asset-dir"], modelDir: null, runtimeDir: null };
}

/** 把随插件内置的运行时 JS 复制到目标 runtimeDir（wasm 下载目标目录也在这里）。 */
export function seedRuntimeJs({ pluginDir, targetRuntimeDir }) {
  const sourceDir = path.join(pluginDir, "runtime", "ort");
  if (!fs.existsSync(sourceDir)) return false;
  ensureDir(targetRuntimeDir);
  const copyTree = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dest = path.join(to, entry.name);
      if (entry.isDirectory()) {
        copyTree(src, dest);
      } else {
        ensureDir(path.dirname(dest));
        if (!fs.existsSync(dest) || statSize(dest) !== statSize(src)) fs.copyFileSync(src, dest);
      }
    }
  };
  copyTree(sourceDir, targetRuntimeDir);
  return true;
}

/**
 * 按 manifest 白名单把「旧数据目录里的资产」复制到新数据目录。
 *
 * 调用方：src/datadir.js 的 seedAssetsFromLegacy()（启动时把 legacy 的 assets 搬过来，
 * 免得新数据目录重新下载模型）。本函数**只负责复制**；下载逻辑仍归 ensureAssets /
 * ensureRerankModel，本次未改动。
 *
 * 为什么要白名单（v0.8.2 实测）：
 *   旧实现是 copyTree(legacy/assets → dataDir/assets) **整树复制**，完全不看 manifest，
 *   于是**已弃用的 jina-reranker-v2-base-multilingual（≈280MB/run）也被复制过去**；
 *   rb_run/data 下 77 个 run 里 76 个各带一份，单 run 565MB，**实测累计 41.94GB** 无用模型。
 *   这些 jina 目录永远不会被 locateRerankModel 选中（RERANK_MODEL.name 已是 bge-reranker-base），
 *   纯属每 run 白搬 280MB。现在只复制 manifest 声明中真正需要的文件。
 *
 * v0.9.2（用户级共享缓存）：精排模型 bge-reranker-base 不再进 dataDir。
 *   它现在放在 `<legacyDir>/assets/models/<name>`，所有 run 共用一份；由 ensureRerankModel
 *   直接下载到那里、由 locateRerankModel 直接命中。于是 `seedAssetsFromLegacy` 会传
 *   `includeRerank=false`（当 legacy 就是共享缓存本体时），每 run 省掉 282MB 复制。
 *
 * 向后兼容：
 *   - legacy 里缺某个 manifest 文件 → 跳过，不报错（后续由 ensureAssets 走下载路径）；
 *   - 兼容更早的扁平布局（config.json 等直接放在 assets/models/ 下，没有模型名子目录）；
 *   - 目标已存在的文件不覆盖（与原 copyTree 语义一致）。
 *
 * @param {{ sourceAssetsDir: string, targetAssetsDir: string, logger?: object, includeRerank?: boolean }} options
 *   `includeRerank=false` 时不复制精排模型（bge-reranker-base）：它已改为「用户级共享缓存」，
 *   不再需要进每个 dataDir。
 * @returns {number} 实际复制的文件数（0 表示没有可复制的白名单文件）
 */
export function copyManifestAssets({ sourceAssetsDir, targetAssetsDir, logger = {}, includeRerank = true } = {}) {
  if (!sourceAssetsDir || !targetAssetsDir) return 0;
  // 源与目标同目录时，精排模型就是共享缓存本体：再「复制」等于自己复制自己，
  // 既无意义又会每 run 白搬 282MB，所以这种情况下强制跳过精排白名单。
  const sameDir = path.resolve(sourceAssetsDir) === path.resolve(targetAssetsDir);
  const copyRerank = includeRerank && !sameDir;
  const allowed = new Set();
  const allow = (relative) => allowed.add(relative.split(path.sep).join("/").toLowerCase());
  for (const file of DEFAULT_MODEL.files) {
    allow(path.join("models", DEFAULT_MODEL.name, file.name));
    // 平板布局兼容：文件名不带子目录的（tokenizer.json / config.json）也接受 assets/models/<name>。
    if (!file.name.includes("/") && !file.name.includes("\\")) allow(path.join("models", file.name));
  }
  if (copyRerank) {
    for (const file of RERANK_MODEL.files) allow(path.join("models", RERANK_MODEL.name, file.name));
  }
  // 运行时 wasm 也走白名单：不复制的话 ensureAssets 会重新下载 ≈14.8MB。
  for (const file of DEFAULT_RUNTIME.files) allow(path.join("runtime", "ort", file.name));

  let copied = 0;
  const walk = (from, to, prefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(from, { withFileTypes: true });
    } catch (error) {
      logger.warn?.("[assets] 读取旧资产目录失败:", String((error && error.message) || error));
      return;
    }
    for (const entry of entries) {
      const src = path.join(from, entry.name);
      const dest = path.join(to, entry.name);
      const relative = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(src, dest, relative);
        continue;
      }
      // 白名单外一律跳过：已弃用的 jina 模型（≈280MB/run）就是在这里被挡掉的。
      if (!allowed.has(relative.toLowerCase())) continue;
      if (fs.existsSync(dest)) continue;
      try {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(src, dest);
        copied += 1;
      } catch (error) {
        // 单个文件失败不中断整体：缺的文件后续由 ensureAssets / ensureRerankModel 下载补齐。
        logger.warn?.("[assets] 复制旧资产失败:", relative, String((error && error.message) || error));
      }
    }
  };
  walk(sourceAssetsDir, targetAssetsDir, "");
  return copied;
}

/** v0.9.9：准备资产的**整体**时间预算（不是单文件超时）。见 ensureAssets 里的说明。 */
const DEFAULT_ASSETS_DEADLINE_MS = 45000

async function downloadFile(url, target, { timeoutMs = 60000, fetchImpl = fetch } = {}) {
  ensureDir(path.dirname(target));
  const tmp = target + "." + process.pid + "." + Date.now() + ".part";
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, { signal: controller?.signal });
    if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
    const body = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
    return body.length;
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 确保资产可用；必要时自动下载。
 * @param {{ pluginDir: string, dataDir: string, autoDownload?: boolean, verify?: boolean,
 *   modelBaseUrl?: string, runtimeBaseUrl?: string, logger?: object, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ok: boolean, modelDir: string|null, runtimeDir: string|null,
 *   source: 'existing'|'downloaded'|'unavailable', reason?: string, missing?: string[]}>}
 */export async function ensureAssets(options = {}) {
  const {
    pluginDir,
    dataDir,
    autoDownload = true,
    verify = true,
    modelBaseUrl = DEFAULT_MODEL_BASE_URL,
    runtimeBaseUrl = DEFAULT_RUNTIME_BASE_URL,
    logger = {},
    timeoutMs = 120000,
    fetchImpl = fetch,
  } = options;
  const existing = locateAssets({ pluginDir, dataDir });
  if (existing.ok) {
    if (verify) {
      const bad = [];
      for (const file of DEFAULT_MODEL.files) {
        if ((await sha256File(path.join(existing.modelDir, file.name))) !== file.sha256) bad.push("model:" + file.name);
      }
      for (const file of DEFAULT_RUNTIME.files) {
        if ((await sha256File(path.join(existing.runtimeDir, file.name))) !== file.sha256) bad.push("runtime:" + file.name);
      }
      if (bad.length === 0) return { ...existing, source: "existing" };
      try {
        logger.warn?.("[assets] 已有资产校验失败，将尝试重新下载:", bad);
      } catch {}
      // 注意：**不做「校验失败也返回 ok」的降级**。
      // 曾考虑在 autoDownload=false 时把校验失败的资产当可用（带 verifyFailed 标记），
      // 但这会让「模型被截断/损坏」静默通过，反而比降级到纯词面更危险；
      // 既有测试 test/assets.test.js 也明确钉住了「哈希不匹配 → ok:false」的契约。
    } else {
      return { ...existing, source: "existing" };
    }
  }

  if (!autoDownload) {
    // v0.9.9：带上 code，上层据此区分「用户关了自动下载」与「下载失败」
    return { ok: false, modelDir: null, runtimeDir: null, source: "unavailable", reason: "auto-download disabled", code: "MODEL_MISSING", missing: existing.missing };
  }

  const runtimeDir = path.join(dataDir, "assets", "runtime", "ort");
  const modelDir = path.join(dataDir, "assets", "models", DEFAULT_MODEL.name);
  /**
   * v0.9.9（缺模型要立刻报，不要干等）：给「准备资产」整体加一个上限。
   *
   * 病灶（实测，干净检出 + 无外网）：按文件逐个下载，每个 fetch 自带 timeoutMs
   * （默认 120s）—— 5 个文件里前 2 个挂掉就已经 4 分钟，调用方（启动自举、
   * 每次检索的懒加载）全都在空等。测试里表现为「727 项跑了十几分钟」。
   *
   * 现在：整体预算 DEFAULT_ASSETS_DEADLINE_MS（默认 45s），超了立刻返回失败并带上
   * reason='assets deadline exceeded'，让上层马上能报「模型没准备好」，而不是等到
   * 每个文件都各自超时。
   */
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, DEFAULT_ASSETS_DEADLINE_MS) : DEFAULT_ASSETS_DEADLINE_MS)
  const overDeadline = () => Date.now() > deadline
  try {
    seedRuntimeJs({ pluginDir, targetRuntimeDir: runtimeDir });

    // 运行时 wasm（含校验）
    for (const file of DEFAULT_RUNTIME.files) {
      if (overDeadline()) throw Object.assign(new Error("assets deadline exceeded"), { code: "ASSETS_DEADLINE_EXCEEDED" });
      const target = path.join(runtimeDir, file.name);
      const ok = statSize(target) === file.size && (!verify || (await sha256File(target)) === file.sha256);
      if (ok) continue;
      const url = runtimeBaseUrl.replace(/\/+$/u, "") + "/" + file.name;
      logger.info?.("[assets] 下载", url, file.size);
      // 修复 20：单文件下载用「剩余 deadline」做超时，而不是原始 timeoutMs（120s）——
      // 否则 45s 的整体预算压不住一个卡住的进行中下载。
      const fileTimeoutMs = Math.max(1, deadline - Date.now());
      await downloadFile(url, target, { timeoutMs: fileTimeoutMs, fetchImpl });
      if (statSize(target) !== file.size) throw new Error("size mismatch: " + file.name);
      if ((await sha256File(target)) !== file.sha256) throw new Error("sha256 mismatch: " + file.name);
    }

    // 模型文件（含校验）
    for (const file of DEFAULT_MODEL.files) {
      if (overDeadline()) throw Object.assign(new Error("assets deadline exceeded"), { code: "ASSETS_DEADLINE_EXCEEDED" });
      const target = path.join(modelDir, file.name);
      const ok = statSize(target) === file.size && (!verify || (await sha256File(target)) === file.sha256);
      if (ok) continue;
      const url = modelBaseUrl.replace(/\/+$/u, "") + "/" + DEFAULT_MODEL.repo + "/resolve/main/" + file.name;
      logger.info?.("[assets] 下载", url, file.size);
      // 修复 20：同 runtime 文件，单文件下载超时取「剩余 deadline」。
      const fileTimeoutMs = Math.max(1, deadline - Date.now());
      await downloadFile(url, target, { timeoutMs: fileTimeoutMs, fetchImpl });
      if (statSize(target) !== file.size) throw new Error("size mismatch: " + file.name);
      if ((await sha256File(target)) !== file.sha256) throw new Error("sha256 mismatch: " + file.name);
    }
    return { ok: true, modelDir, runtimeDir, source: "downloaded" };
  } catch (error) {
    return {
      ok: false,
      modelDir: null,
      runtimeDir: null,
      source: "unavailable",
      reason: String(error?.message || error),
      // v0.9.9：把可识别的失败码透出来（上层据此区分「超时」与「下载失败」）
      code: typeof error?.code === "string" ? error.code : "ASSETS_UNAVAILABLE",
      missing: [],
    };
  }
}

// ---------------------------------------------------------------------------
// 可选 cross-encoder 精排模型（rerankEnabled=true 才走这条路径；默认不下载）
// ---------------------------------------------------------------------------

/**
 * 精排模型文件是否齐全（**只比大小**，不做完整性校验）。
 *
 * 修复：删掉此前的 `verify` 参数 —— 它被声明却从未被读取（死参数），
 * 而注释写着「verify=true 再校验 sha256」，会让调用方误以为拿到了校验结果。
 * 职责分工：本函数只回答「文件在不在、大小对不对」（快、同步）；
 * **完整性校验由 ensureRerankModel 负责**（它在 existing.ok 后用 sha256File 逐个比对，
 * 默认 verify=true）。若将来需要本函数也校验，必须改成 async 并同步更新两个调用点。
 */
/**
 * 分片文件的命名：`<原文件名>.part1` / `.part2` / ...
 *
 * 为什么要分片：精排模型 onnx 是 **265.91 MiB**，而 GitHub 单文件硬限制是 100 MiB
 * （超过直接拒绝 push）。所以入库时切成 95 MiB 一片，运行时在这里自动拼回来。
 * 实测：3 片合并后 sha256 与原文件**逐字节一致**
 * （2059d8ef0b6e935b4845e11b38c9af9e9e2e7b91f69fc99efe03254e0a7da8d3）。
 */
export function rerankShardPaths(modelDir, fileName) {
  const out = [];
  for (let i = 1; i <= 64; i += 1) {
    const p = path.join(modelDir, fileName + ".part" + i);
    let size = -1;
    try { size = fs.statSync(p).size; } catch { break }
    if (size <= 0) break;
    out.push(p);
  }
  return out;
}

/**
 * 把分片拼回原文件（仅在原文件缺失/大小不符时执行）。
 *
 * 设计取舍：
 * - **幂等**：原文件已存在且大小正确 → 直接返回，不做任何 IO；
 * - **原子**：先写 `<file>.reassembling`，校验通过才 rename，避免断电留下半截文件；
 * - **只认大小、不认 sha256**：与 checkRerankModel 的职责划分一致
 *   （完整性校验由 ensureRerankModel 负责，它会调 sha256File）。
 *   这里多算一次 265 MB 的哈希会让冷启动慢 ~1s，不值得。
 *
 * @returns {{ok: boolean, written: boolean, reason?: string}}
 */
function reassembleShards({ modelDir, fileName, expectedSize, logger = {} }) {
  const target = path.join(modelDir, fileName);
  if (statSize(target) === expectedSize) return { ok: true, written: false };
  const shards = rerankShardPaths(modelDir, fileName);
  if (shards.length === 0) return { ok: true, written: false, reason: "no-shards" };
  const total = shards.reduce((sum, p) => sum + (statSize(p) || 0), 0);
  if (total !== expectedSize) {
    // 分片不全（可能正在被别的进程写）→ 不拼，交给上层按「缺失」处理
    return { ok: true, written: false, reason: "shards-incomplete(" + total + "/" + expectedSize + ")" };
  }
  const tmp = target + ".reassembling";
  try {
    const fd = fs.openSync(tmp, "w");
    try {
      for (const shard of shards) {
        // 用固定 8 MiB 缓冲流式追加，避免一次性把 265 MB 读进内存
        const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
        const src = fs.openSync(shard, "r");
        try {
          for (;;) {
            const n = fs.readSync(src, buf, 0, buf.length, null);
            if (n <= 0) break;
            fs.writeSync(fd, buf, 0, n);
          }
        } finally { fs.closeSync(src) }
      }
    } finally { fs.closeSync(fd) }
    if (statSize(tmp) !== expectedSize) {
      try { fs.unlinkSync(tmp) } catch {}
      return { ok: false, written: false, reason: "reassembled-size-mismatch" };
    }
    fs.renameSync(tmp, target);
    logger.info?.("[assets] 已从分片重组精排模型:", fileName);
    return { ok: true, written: true };
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    logger.warn?.("[assets] 分片重组失败:", String(error?.message || error));
    return { ok: false, written: false, reason: "reassemble-error" };
  }
}

export function checkRerankModel({ modelDir, logger } = {}) {
  if (!modelDir) return { ok: false, missing: ["modelDir"], modelDir: null };
  const missing = [];
  for (const file of RERANK_MODEL.files) {
    const size = statSize(path.join(modelDir, file.name));
    if (size === file.size) continue;
    // 修复（v0.9.15）：精排 onnx 太大（265.91 MiB）无法整文件入库，
    // 库里放的是 .partN 分片 → 这里自动拼回。只在“大小不符”时尝试，
    // 命中分片且拼成功就算 ok（完整性仍由 ensureRerankModel 的 sha256 把关）。
    if (size === -1 || size === undefined) {
      const done = reassembleShards({ modelDir, fileName: file.name, expectedSize: file.size, logger });
      if (done.ok && statSize(path.join(modelDir, file.name)) === file.size) continue;
    }
    missing.push(file.name);
  }
  return { ok: missing.length === 0, missing, modelDir };
}

/**
 * 精排模型候选目录（按优先级从高到低），locateRerankModel 与单测共用。
 *
 * @param {{ pluginDir?: string, dataDir?: string, sharedDir?: string }} options
 *   `sharedDir` 是**用户级共享缓存的 assets 目录**（<legacyDir>/assets），不是 dataDir，
 *   所以这里拼的是 `models/<name>` 而不是 `assets/models/<name>`。
 * @returns {string[]}
 */
export function rerankModelCandidates({ pluginDir, dataDir, sharedDir } = {}) {
  const candidates = [];
  // ① 兼容：老 run 自己的副本继续可用（不回退已有部署，也不强删用户目录）。
  if (dataDir) candidates.push(path.join(dataDir, "assets", "models", RERANK_MODEL.name));
  // ② 用户级共享缓存：所有 run 共用一份 279MB 模型，新 run 零复制、零下载。
  //    背景：seedAssetsFromLegacy 之前每个新 dataDir 都从 legacy 复制一份 282MB，
  //    rb_run/data 下 95 个 run 实测累计 26.8 GB。
  if (sharedDir) candidates.push(path.join(sharedDir, "models", RERANK_MODEL.name));
  if (pluginDir) candidates.push(path.join(pluginDir, "assets", "models", RERANK_MODEL.name));
  // v0.8.14 修复（Temp 爆盘根因）：补开发期布局候选，与 locateAssets 对齐。
  //
  // 病灶：这里此前只有「dataDir/assets/models」与「pluginDir/assets/models」两条候选，
  // 而 locateAssets（嵌入模型）有第三条「pluginDir/models/<name>」（开发期布局）。
  // 于是：
  //   · 本仓的开发期布局把模型放在 <plugin>/models/ 下；
  //   · locateRerankModel 看不到它；
  //   · 每个新建的临时 dataDir 都判定「没有精排模型」→ **联网下载 532 MB**。
  // 实测后果：%TEMP% 下积累 2,275 个 cm-* 测试目录、86 GB（其中 304 个含
  // bge-reranker-base 265.9 MB + jina-reranker 266.6 MB），C 盘只剩 12 GB。
  if (pluginDir) candidates.push(path.join(pluginDir, "models", RERANK_MODEL.name));
  return candidates;
}

/** 找个已有的精排模型目录（共享缓存 / 之前下载过的 dataDir / 完整包）。 */
export function locateRerankModel({ pluginDir, dataDir, sharedDir } = {}) {
  for (const candidate of rerankModelCandidates({ pluginDir, dataDir, sharedDir })) {
    const checked = checkRerankModel({ modelDir: candidate });
    if (checked.ok) return { ...checked, source: "existing" };
  }
  return { ok: false, missing: ["no-rerank-model-dir"], modelDir: null };
}

/**
 * 目录**已存在**且可写？
 *
 * 为什么不主动创建：共享缓存目录是 `<legacyDir>/assets`（用户主目录下的老库）。
 * 它不存在 = 这台机器没有老库（全新安装），此时**不该**在主目录里凭空建出整棵树，
 * 而是回退到 dataDir。需求也是这么定的：「sharedDir 未传或不可写 → 回退」，
 * 不存在（无法在不创建的前提下写入）同样归入不可用。
 *
 * @param {string} dir
 * @returns {boolean}
 */
function existingWritableDir(dir) {
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const probe = path.join(dir, ".dsh-write-probe-" + process.pid + "-" + Date.now());
  try {
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    try {
      fs.rmSync(probe, { force: true });
    } catch {}
    return false;
  }
}

/**
 * 取第一个「真能写进去」的目录，用来决定下载落点。
 *
 * 为什么不能只看 mkdirSync 是否成功：
 *   · 共享缓存目录（~/.dsh/companion-memory/assets）通常是别的进程建的，权限不保证；
 *   · Windows 上目录的「只读」属性不阻止写入，而 ACL 拒绝时 mkdir 也可能因目录已存在而成功。
 * 所以 mkdir 之后再写一个零字节探针文件（写完立刻删），失败就回退到下一个候选。
 * 任何失败都只是「换一个落点」，绝不让精排功能整体挂掉。
 *
 * @param {Array<string|null|undefined>} dirs
 * @returns {string|null} 可写目录；全都不行返回 null
 */
function firstWritableDir(dirs) {
  for (const dir of dirs) {
    if (!dir) continue;
    const probe = path.join(dir, ".dsh-write-probe-" + process.pid + "-" + Date.now());
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(probe, "");
      fs.rmSync(probe, { force: true });
      return dir;
    } catch {
      try {
        fs.rmSync(probe, { force: true });
      } catch {}
    }
  }
  return null;
}

/**
 * 确保精排模型可用；需要时自动下载（≈280MB，所以默认只在 rerankEnabled=true 时调用）。
 * 任何失败都返回 {ok:false}，调用方退回原排序。
 *
 * 落点策略（v0.9.2，用户级共享缓存）：
 *   ① 显式 `modelDir`（用户配置了 rerankModelDir）——原样尊重，不换位置；
 *   ② `sharedDir`（=<legacyDir>/assets）下的 `models/<name>` ——所有 run 共用一份，
 *      新 run 零复制、零下载（此前每个 run 都被复制一份 282MB，95 个 run 累计 26.8GB）；
 *      前提是**共享缓存目录已存在且可写**（不主动创建：没老库的机器不该在主目录建树）；
 *   ③ 共享目录不存在 / 不可写 → 回退到老的 `dataDir/assets/models/<name>`。
 *
 * @param {{ dataDir?: string, pluginDir?: string, sharedDir?: string, modelDir?: string,
 *   autoDownload?: boolean, verify?: boolean, modelBaseUrl?: string, logger?: object,
 *   timeoutMs?: number, fetchImpl?: typeof fetch }} options
 *   `sharedDir` 是共享缓存的 **assets 目录**（不是 dataDir）。
 * @returns {Promise<{ok: boolean, modelDir: string|null, source: 'existing'|'downloaded'|'unavailable',
 *   reason?: string, missing?: string[]}>}
 */
export async function ensureRerankModel(options = {}) {
  const {
    dataDir,
    pluginDir,
    // 共享缓存目录：<legacyDir>/assets。传进来的是 assets，所以下面拼 models/<name>。
    sharedDir,
    modelDir: explicitDir,
    autoDownload = true,
    // 修复 19：与 ensureAssets 对齐，默认校验 sha256。此前只比文件大小，大小匹配但内容
    // 损坏的精排模型（279MB）会被当成可用，直到 InferenceSession.create 失败才降级。
    verify = true,
    modelBaseUrl = DEFAULT_MODEL_BASE_URL,
    logger = {},
    timeoutMs = 300000,
    fetchImpl = fetch,
  } = options;
  const fallbackDir = dataDir ? path.join(dataDir, "assets", "models", RERANK_MODEL.name) : null;
  const sharedModelDir = sharedDir ? path.join(sharedDir, "models", RERANK_MODEL.name) : "";

  const existing = explicitDir
    ? checkRerankModel({ modelDir: path.resolve(explicitDir) })
    : locateRerankModel({ pluginDir, dataDir, sharedDir });
  if (existing.ok) {
    const targetDir = existing.modelDir || (explicitDir ? path.resolve(explicitDir) : fallbackDir);
    if (!verify) return { ok: true, modelDir: targetDir, source: "existing" };
    const bad = [];
    for (const file of RERANK_MODEL.files) {
      if ((await sha256File(path.join(targetDir, file.name))) !== file.sha256) bad.push(file.name);
    }
    if (bad.length === 0) return { ok: true, modelDir: targetDir, source: "existing" };
    logger.warn?.("[assets] 精排模型校验失败，将尝试重新下载:", bad);
  }

  if (!autoDownload) {
    return { ok: false, modelDir: null, source: "unavailable", reason: "auto-download disabled", missing: existing.missing || [] };
  }

  // 下载落点：显式目录 → 原地修复（verify 失败时）→ 共享缓存（存在且可写才用）→ dataDir 回退。
  // 「原地修复」放在共享缓存之前：共享缓存命中但 sha 校验失败时，若缓存目录不可写，
  // 不该回退到 dataDir 再下一份 282MB，而是先尝试覆盖坏文件。
  const repairDir = existing.ok ? existing.modelDir : "";
  // 共享缓存必须**已存在**才会被采用：不存在时按需求回退 dataDir（不主动创建共享缓存树）。
  const sharedCandidate = sharedDir && existingWritableDir(sharedDir) ? sharedModelDir : "";
  // 修复（P2）：显式 rerankModelDir 不可写时也要回退，不能因此永久关掉精排。
  // 病灶：explicitDir 存在时只试这一个目录，指向只读位置就返回
  // {ok:false, reason:'no writable model dir'}，而 sharedCandidate / fallbackDir 明明可写。
  const modelDir = firstWritableDir(
    explicitDir
      ? [path.resolve(explicitDir), repairDir, sharedCandidate, fallbackDir]
      : [repairDir, sharedCandidate, fallbackDir],
  );
  if (!modelDir) {
    return { ok: false, modelDir: null, source: "unavailable", reason: "no writable model dir", missing: existing.missing || [] };
  }

  try {
    for (const file of RERANK_MODEL.files) {
      const target = path.join(modelDir, file.name);
      const ok = statSize(target) === file.size && (!verify || (await sha256File(target)) === file.sha256);
      if (ok) continue;
      const url = modelBaseUrl.replace(/\/+$/u, "") + "/" + RERANK_MODEL.repo + "/resolve/main/" + file.name;
      logger.info?.("[assets] 下载精排模型", url, file.size);
      await downloadFile(url, target, { timeoutMs, fetchImpl });
      if (statSize(target) !== file.size) throw new Error("size mismatch: " + file.name);
      if ((await sha256File(target)) !== file.sha256) throw new Error("sha256 mismatch: " + file.name);
    }
    return { ok: true, modelDir, source: "downloaded" };
  } catch (error) {
    return {
      ok: false,
      modelDir: null,
      source: "unavailable",
      reason: String(error?.message || error),
      // v0.9.9：把可识别的失败码透出来（上层据此区分「超时」与「下载失败」）
      code: typeof error?.code === "string" ? error.code : "ASSETS_UNAVAILABLE",
      missing: [],
    };
  }
}