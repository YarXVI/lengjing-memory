/**
 * local-embed.js — zero-dependency local text embeddings via an ONNX int8 BGE model
 * running on onnxruntime-web (WASM backend).
 *
 * This module is the "no NPU" fallback for companion memory: it loads a bundled
 * bge-small-zh-v1.5 int8 ONNX model plus a private copy of onnxruntime-web, runs
 * CLS-pooled + L2-normalised inference in-process, and never phones home.
 *
 * Usage:
 *
 *   import { createLocalEmbedder } from './local-embed.js';
 *   const embedder = await createLocalEmbedder({
 *     runtimeDir: '/abs/plugin/runtime/ort',
 *     modelDir: '/abs/plugin/models/bge-small-zh-v1.5',
 *   });
 *   const vectors = await embedder.embed(['用户租住在成都']);
 *
 * The returned embedder is intentionally small: `{ embed(texts), dim, info, dispose() }`.
 * Failures (missing assets, broken runtime, bad model) are thrown with an explicit
 * `[local-embed] ...` message so the caller can degrade gracefully.
 *
 * Loading is idempotent: repeated `createLocalEmbedder()` calls in one process reuse
 * the already-loaded runtime + ONNX session (see `info.reusedSession`).
 */

import { accessSync, constants as fsConstants, readFileSync } from 'node:fs';
import os from 'node:os'
import { threadsFor } from './cpu-budget.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadBertTokenizer } from './bert-tokenizer.js';

const DEFAULT_BATCH_SIZE = 16;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_LENGTH = 512;
const ONNX_MODEL_RELATIVE_PATH = path.join('onnx', 'model_int8.onnx');

/** @type {Map<string, Promise<object>>} runtimeDir -> Promise<ort> */
const runtimeCache = new Map();
/** @type {Map<string, Promise<{ort: object, session: object, tokenizer: object, dim: number}>>} */
const bundleCache = new Map();

function mustBeString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`[local-embed] ${name} must be a non-empty string`);
  }
}

function requireReadableFile(filePath, what) {
  try {
    accessSync(filePath, fsConstants.R_OK);
  } catch (error) {
    throw new Error(`[local-embed] ${what} not found or unreadable: ${filePath}`, { cause: error });
  }
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[local-embed] ${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Load (and memoise) the ONNX runtime ESM entry point shipped in `runtimeDir`. */
async function loadRuntime(runtimeDir) {
  const dir = path.resolve(runtimeDir);
  const ortPath = path.join(dir, 'ort.node.min.mjs');
  const cached = runtimeCache.get(dir);
  if (cached) return cached;

  const loading = (async () => {
    requireReadableFile(ortPath, 'ONNX runtime entry (ort.node.min.mjs)');
    let module;
    try {
      module = await import(pathToFileURL(ortPath).href);
    } catch (error) {
      throw new Error(`[local-embed] failed to load ONNX runtime from "${ortPath}": ${error.message}`, { cause: error });
    }
    const ort = module.default ?? module;
    if (!ort || typeof ort.InferenceSession?.create !== 'function' || typeof ort.Tensor !== 'function') {
      throw new Error(`[local-embed] "${ortPath}" did not expose ort.InferenceSession/Tensor (unexpected runtime build)`);
    }
    // onnxruntime-web needs WASM assets resolved through a file:// URL ending in a slash.
    if (ort.env?.wasm) {
      ort.env.wasm.wasmPaths = pathToFileURL(`${path.resolve(dir)}${path.sep}`).href;
      // 线程数：嵌入与精排共用同一个 ort 实例，env 是全局的。若这里不设，
      // ORT 在 Node 下默认单线程 —— 实测 4 线程 3060ms vs 16 线程 1007ms（3.04×）。
      // 之前只有 rerank.js 设，而嵌入模型在启动时就先加载（预热），所以这条更容易被漏掉。
      // v0.8.5：线程数交给统一预算模块（与 local-embed 共用同一个 ort 实例，
      // 各写一遍公式必然冲突；而且原公式下限 4 在 2 核机器上会超订）。
      if (!Number.isFinite(ort.env.wasm.numThreads) || ort.env.wasm.numThreads < 1) {
        ort.env.wasm.numThreads = threadsFor()
      }
    }
    return ort;
  })();

  runtimeCache.set(dir, loading);
  loading.catch(() => {
    if (runtimeCache.get(dir) === loading) runtimeCache.delete(dir);
  });
  return loading;
}

function readHiddenSizeFromConfig(modelDir) {
  try {
    const config = JSON.parse(readFileSync(path.join(modelDir, 'config.json'), 'utf8'));
    return Number.isFinite(config.hidden_size) ? config.hidden_size : null;
  } catch {
    return null;
  }
}

function createInt64Tensor(ort, rows) {
  const batch = rows.length;
  const sequence = rows[0].length;
  const data = new BigInt64Array(batch * sequence);
  for (let b = 0; b < batch; b += 1) {
    const row = rows[b];
    for (let s = 0; s < sequence; s += 1) data[b * sequence + s] = BigInt(row[s]);
  }
  return new ort.Tensor('int64', data, [batch, sequence]);
}

/**
 * Pool `last_hidden_state` ([batch, seq, hidden]) into a [batch, hidden] matrix,
 * then L2-normalise each row.
 */
function poolAndNormalize(data, dims, pooling, attentionMask) {
  const [batch, sequence, hidden] = dims;
  if (hidden !== data.length / (batch * sequence)) {
    throw new Error(`[local-embed] unexpected model output shape [${dims.join(', ')}]`);
  }
  const vectors = [];
  for (let b = 0; b < batch; b += 1) {
    const vector = new Float32Array(hidden);
    const base = b * sequence * hidden;
    if (pooling === 'mean') {
      let count = 0;
      for (let s = 0; s < sequence; s += 1) {
        const weight = attentionMask[b][s];
        if (!weight) continue;
        count += weight;
        const offset = base + s * hidden;
        for (let d = 0; d < hidden; d += 1) vector[d] += data[offset + d] * weight;
      }
      if (count > 0) {
        for (let d = 0; d < hidden; d += 1) vector[d] /= count;
      }
    } else {
      // CLS pooling: the first token of the sequence.
      const offset = base;
      for (let d = 0; d < hidden; d += 1) vector[d] = data[offset + d];
    }
    let normSquared = 0;
    for (let d = 0; d < hidden; d += 1) normSquared += vector[d] * vector[d];
    const norm = Math.sqrt(normSquared);
    const out = new Array(hidden);
    if (norm > 0) {
      for (let d = 0; d < hidden; d += 1) out[d] = vector[d] / norm;
    } else {
      out.fill(0);
    }
    vectors.push(out);
  }
  return vectors;
}

async function loadBundle({ runtimeDir, modelDir, modelFile, maxLength }) {
  const ort = await loadRuntime(runtimeDir);

  const tokenizerPath = path.join(modelDir, 'tokenizer.json');
  requireReadableFile(tokenizerPath, 'tokenizer.json');
  requireReadableFile(modelFile, 'ONNX model');
  let tokenizer;
  try {
    tokenizer = loadBertTokenizer(tokenizerPath, { maxLength });
  } catch (error) {
    throw new Error(`[local-embed] failed to load tokenizer: ${error.message}`, { cause: error });
  }

  let session;
  try {
    session = await ort.InferenceSession.create(modelFile, { executionProviders: ['wasm'] });
  } catch (error) {
    throw new Error(`[local-embed] failed to create ONNX session for "${modelFile}": ${error.message}`, { cause: error });
  }

  const expectedDim = readHiddenSizeFromConfig(modelDir);
  const warmup = await runInference(ort, session, tokenizer, ['local-embed warmup'], 'cls');
  const dim = warmup.dim;
  if (expectedDim !== null && expectedDim !== dim) {
    throw new Error(`[local-embed] model hidden size ${dim} does not match config.json hidden_size ${expectedDim}`);
  }

  return { ort, session, tokenizer, dim };
}

async function runInference(ort, session, tokenizer, texts, pooling) {
  const { inputIds, attentionMask, typeIds } = tokenizer.encode(texts);
  const feeds = {
    input_ids: createInt64Tensor(ort, inputIds),
    attention_mask: createInt64Tensor(ort, attentionMask),
    token_type_ids: createInt64Tensor(ort, typeIds),
  };
  let output;
  try {
    output = await session.run(feeds);
  } catch (error) {
    throw new Error(`[local-embed] ONNX inference failed: ${error.message}`, { cause: error });
  }
  const outputName = session.outputNames?.[0] ?? Object.keys(output)[0];
  const tensor = output[outputName] ?? output[Object.keys(output)[0]];
  if (!tensor?.data || !tensor?.dims) {
    throw new Error(`[local-embed] ONNX session returned no "${outputName}" tensor`);
  }
  const vectors = poolAndNormalize(tensor.data, tensor.dims, pooling, attentionMask);
  return { vectors, dim: tensor.dims[tensor.dims.length - 1] };
}

/**
 * Create (or reuse) a local embedder.
 *
 * @param {object} options
 * @param {string} options.runtimeDir directory holding `ort.node.min.mjs` + wasm assets
 * @param {string} options.modelDir   directory holding `tokenizer.json`, `config.json`, `onnx/model_int8.onnx`
 * @param {'cls'|'mean'} [options.pooling='cls'] pooling strategy over the last hidden state
 * @param {number} [options.timeoutMs=60000] per-call timeout for load/embed (<= 0 disables)
 * @param {number} [options.batchSize=16] texts per inference batch
 * @param {string} [options.modelFile] override the default `onnx/model_int8.onnx`
 * @param {number} [options.maxLength] tokenizer truncation length (default 512 from tokenizer.json)
 * @returns {Promise<{embed(texts: string[]): Promise<number[][]>, dim: number, info: object, dispose(): void}>}
 */
export async function createLocalEmbedder(options = {}) {
  const {
    runtimeDir,
    modelDir,
    pooling = 'cls',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    batchSize = DEFAULT_BATCH_SIZE,
    modelFile,
    maxLength,
  } = options;
  mustBeString(runtimeDir, 'runtimeDir');
  mustBeString(modelDir, 'modelDir');
  if (pooling !== 'cls' && pooling !== 'mean') {
    throw new TypeError(`[local-embed] pooling must be "cls" or "mean" (got ${String(pooling)})`);
  }
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new TypeError(`[local-embed] batchSize must be a positive integer (got ${String(batchSize)})`);
  }

  const resolvedModelDir = path.resolve(modelDir);
  const resolvedModelFile = modelFile ? path.resolve(modelFile) : path.join(resolvedModelDir, ONNX_MODEL_RELATIVE_PATH);
  const resolvedMaxLength = maxLength ?? undefined;
  const cacheKey = [path.resolve(runtimeDir), resolvedModelFile, resolvedMaxLength ?? DEFAULT_MAX_LENGTH].join('\u0000');

  let reusedSession = true;
  if (!bundleCache.has(cacheKey)) {
    reusedSession = false;
    const loading = loadBundle({
      runtimeDir: path.resolve(runtimeDir),
      modelDir: resolvedModelDir,
      modelFile: resolvedModelFile,
      maxLength: resolvedMaxLength,
    });
    bundleCache.set(cacheKey, loading);
    loading.catch(() => {
      if (bundleCache.get(cacheKey) === loading) bundleCache.delete(cacheKey);
    });
  }

  // 记下本条缓存的身份（base 这里缓存的是加载 Promise），dispose() 时用它判断「条目还是不是自己的」。
  const cacheEntry = bundleCache.get(cacheKey);
  const bundle = await withTimeout(cacheEntry, timeoutMs, 'loading local embedding model');
  const { ort, session, tokenizer, dim } = bundle;
  const maxSequenceLength = tokenizer.maxLength;
  // 修复 9：引用计数。bundleCache 是模块级共享的（同一 cacheKey 的所有 embedder
  // 共用同一个 session），每次成功返回一个 embedder 就多一个使用者。dispose() 只归还
  // 自己的那一份引用，归零才 release session —— 否则一个实例释放会把别人的 session 一起带走。
  bundle.refCount = (Number(bundle.refCount) || 0) + 1;

  async function embed(texts) {
    if (!Array.isArray(texts)) throw new TypeError('[local-embed] embed(texts) expects an array of strings');
    for (let i = 0; i < texts.length; i += 1) {
      if (typeof texts[i] !== 'string') {
        throw new TypeError(`[local-embed] embed(texts): element ${i} is not a string (got ${typeof texts[i]})`);
      }
    }
    if (texts.length === 0) return [];
    const result = [];
    try {
      for (let start = 0; start < texts.length; start += batchSize) {
        const chunk = texts.slice(start, start + batchSize);
        const { vectors } = await withTimeout(
          runInference(ort, session, tokenizer, chunk, pooling),
          timeoutMs,
          `embedding ${chunk.length} text(s)`,
        );
        for (const vector of vectors) {
          if (vector.length !== dim) {
            throw new Error(`embedding dimension ${vector.length} != expected ${dim}`);
          }
          result.push(vector);
        }
      }
    } catch (error) {
      throw new Error(`[local-embed] embed failed: ${error.message}`, { cause: error });
    }
    return result;
  }

  const info = Object.freeze({
    runtimeDir: path.resolve(runtimeDir),
    modelDir: resolvedModelDir,
    modelFile: resolvedModelFile,
    model: 'bge-small-zh-v1.5-int8',
    dim,
    pooling,
    batchSize,
    maxLength: maxSequenceLength,
    reusedSession,
    runtimeVersion: ort.env?.versions?.web ?? null,
    executionProviders: ['wasm'],
  });

  /**
   * 释放 ONNX session。session 是 WASM 堆外对象，不主动 release 会一直被占用。
   * 必须**同时**清掉 bundleCache 里对应的条目：只 release 不删缓存的话，下一次
   * createLocalEmbedder() 会命中这条缓存（reusedSession=true），却拿着已释放的
   * session 去跑推理，必然报错。幂等 + 只删「仍是自己」的条目。
   */
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    bundle.refCount = Math.max(0, (Number(bundle.refCount) || 0) - 1);
    // 还有别的实例在用 → 只减计数，绝不碰 session。
    if (bundle.refCount > 0) return;
    // 归零：只有缓存项仍是「本次加载的那一份」才删（缓存可能已被重建）。
    if (cacheEntry && bundleCache.get(cacheKey) === cacheEntry) bundleCache.delete(cacheKey);
    bundle.released = true;
    try {
      if (typeof session.release === 'function') session.release();
    } catch {}
  }

  return { embed, dim, info, dispose };
}

export default { createLocalEmbedder };