/**
 * rerank.js — 可选的 cross-encoder 精排（onnxruntime-web / WASM，零 npm 依赖）。
 *
 * 作用：hybrid 检索（词面 + 向量 RRF）之后、记忆块组装/截断之前，对候选做一次
 * 句对打分（query × memory），把"语义对得上但字面不像"的条目提上来。
 * 典型收益：多跳题（「下周出差要注意什么？」→「成都办公室在装修，只有两个工位」）
 * 这类在 RRF 里被无关背景挤出 top-5 的第二条事实。
 *
 * 关键设计：
 * - 默认模型 bge-reranker-base（XLM-R base，int8 ≈ 279MB，MIT 许可），
 *   tokenizer 是 SentencePiece/Unigram —— 见 src/rerank-tokenizer.js（纯 JS，与
 *   Python `tokenizers` 在测试样本上 token id 100% 一致）。
 * - **查询侧上下文扩展**：多跳场景单看 (query, 候选) 一对，reranker 无法把"成都"
 *   和"出差"连起来；因此把第一跳命中的文本拼进查询再打分（rerankHits 内部实现）。
 *   40 题终验集实测：只用原查询 39/40（M01 回退），加一跳上下文 40/40。
 * - 失败必须可降级：缺资产 / 加载失败 / 超时一律 throw，由 index.js 静默退回原排序。
 *
 * 用法：
 *   const reranker = await createReranker({ runtimeDir, modelDir })
 *   const scores = await reranker.scorePairs('查询', ['文档1', '文档2'])   // 越大越相关
 *   const hits = await rerankHits(reranker, '查询', hits, { topN: 10, keepK: 5 })
 */

import { accessSync, constants as fsConstants, readFileSync } from 'node:fs'
import os from 'node:os'
import { threadsFor } from './cpu-budget.js'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadRerankTokenizer } from './rerank-tokenizer.js'

/** 默认模型目录名（assets.js 的 RERANK_MODEL.name 与此一致）。 */
export const DEFAULT_RERANK_MODEL = 'bge-reranker-base'
export const RERANK_MODEL_RELATIVE_PATH = path.join('onnx', 'model_int8.onnx')
const DEFAULT_MAX_LENGTH = 128
const DEFAULT_BATCH_SIZE = 10
const DEFAULT_TIMEOUT_MS = 800

/** @type {Map<string, Promise<object>>} runtimeDir -> Promise<ort> */
const runtimeCache = new Map()
/**
 * cacheKey -> Promise<bundle>。
 *
 * ⚠️ 这是**模块级共享缓存**（跨 createReranker 实例、跨插件实例），和 local-embed.js
 * 的 bundleCache 一样：同一个 (runtimeDir, modelFile, maxLength) 只会加载一个 ONNX
 * session，多个 reranker 共用它。因此 dispose() **不能**简单 delete + release
 * —— 那会把别人的 session 一起释放掉，别人下一次 scorePairs 直接炸。
 * 处理方式见下面 createReranker 返回的 dispose()：引用计数，归零才释放。
 * @type {Map<string, Promise<object>>}
 */
const bundleCache = new Map()

function mustBeString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`[rerank] ${name} must be a non-empty string`)
  }
}

function requireReadableFile(filePath, what) {
  try {
    accessSync(filePath, fsConstants.R_OK)
  } catch (error) {
    throw new Error(`[rerank] ${what} not found or unreadable: ${filePath}`, { cause: error })
  }
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[rerank] ${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 载入（并缓存）runtime 目录里的 onnxruntime-web ESM 入口。 */
async function loadRuntime(runtimeDir) {
  const dir = path.resolve(runtimeDir)
  const ortPath = path.join(dir, 'ort.node.min.mjs')
  const cached = runtimeCache.get(dir)
  if (cached) return cached
  const loading = (async () => {
    requireReadableFile(ortPath, 'ONNX runtime entry (ort.node.min.mjs)')
    let module
    try {
      module = await import(pathToFileURL(ortPath).href)
    } catch (error) {
      throw new Error(`[rerank] failed to load ONNX runtime from "${ortPath}": ${error.message}`, { cause: error })
    }
    const ort = module.default ?? module
    if (!ort || typeof ort.InferenceSession?.create !== 'function' || typeof ort.Tensor !== 'function') {
      throw new Error(`[rerank] "${ortPath}" did not expose ort.InferenceSession/Tensor (unexpected runtime build)`)
    }
    if (ort.env?.wasm) {
      // onnxruntime-web 需要 file:///…/ 结尾的 wasmPaths
      ort.env.wasm.wasmPaths = pathToFileURL(`${path.resolve(dir)}${path.sep}`).href
      // 线程数交给统一预算模块（v0.8.5）。
      // 原公式 Math.max(4, Math.min(16, floor(cores/2))) 有两处错：
      //   ① 4 核机器算出 4 线程（占满 100%，主线程与嵌入没有余量）；
      //   ② 2 核机器下限强制 4（超过可用核，超订后比 1 线程还慢 —— 实测 2 线程 432ms vs 1 线程 134ms）。
      // 现在按 THREAD_LADDER 分档，2 核走 1 线程而不是 4。
      if (!Number.isFinite(ort.env.wasm.numThreads) || ort.env.wasm.numThreads < 1) {
        ort.env.wasm.numThreads = threadsFor()
      }
    }
    return ort
  })()
  runtimeCache.set(dir, loading)
  loading.catch(() => {
    if (runtimeCache.get(dir) === loading) runtimeCache.delete(dir)
  })
  return loading
}

function createInt64Tensor(ort, rows) {
  const batch = rows.length
  const sequence = rows[0].length
  const data = new BigInt64Array(batch * sequence)
  for (let b = 0; b < batch; b += 1) {
    const row = rows[b]
    for (let s = 0; s < sequence; s += 1) data[b * sequence + s] = BigInt(row[s])
  }
  return new ort.Tensor('int64', data, [batch, sequence])
}

/** 把 cross-encoder 输出（[b,1] logits / [b,2] 二分类 / [b]）统一成 number[]。 */
function logitsToScores(tensor) {
  const data = tensor?.data
  const dims = tensor?.dims
  if (!data || !dims) throw new Error('[rerank] ONNX session returned no logits tensor')
  const batch = dims.length >= 2 ? dims[0] : 1
  const classes = dims.length >= 2 ? dims[1] : 1
  const out = new Array(batch)
  if (classes === 1) {
    for (let b = 0; b < batch; b += 1) out[b] = Number(data[b])
    return out
  }
  // 二分类头：取正类 softmax 概率
  for (let b = 0; b < batch; b += 1) {
    const base = b * classes
    let max = -Infinity
    for (let c = 0; c < classes; c += 1) max = Math.max(max, Number(data[base + c]))
    let sum = 0
    for (let c = 0; c < classes; c += 1) sum += Math.exp(Number(data[base + c]) - max)
    out[b] = Math.exp(Number(data[base + classes - 1]) - max) / (sum || 1)
  }
  return out
}

function readModelInfo(modelDir) {
  try {
    const raw = readFileSync(path.join(modelDir, 'rerank-model.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function loadBundle({ runtimeDir, modelDir, modelFile, maxLength }) {
  const ort = await loadRuntime(runtimeDir)
  const tokenizerPath = path.join(modelDir, 'tokenizer.json')
  requireReadableFile(tokenizerPath, 'rerank tokenizer.json')
  requireReadableFile(modelFile, 'rerank ONNX model')
  let tokenizer
  try {
    tokenizer = loadRerankTokenizer(tokenizerPath, { maxLength })
  } catch (error) {
    throw new Error(`[rerank] failed to load tokenizer: ${error.message}`, { cause: error })
  }
  let session
  try {
    session = await ort.InferenceSession.create(modelFile, { executionProviders: ['wasm'] })
  } catch (error) {
    throw new Error(`[rerank] failed to create ONNX session for "${modelFile}": ${error.message}`, { cause: error })
  }
  const bundle = { ort, session, tokenizer, inputNames: new Set(session.inputNames || []) }
  // 预热一次：把 WASM 编译/线程池启动的开销放在创建阶段，而不是第一次查询。
  await runInference(bundle, ['warmup'], ['warmup'])
  return bundle
}

async function runInference(bundle, queries, docs) {
  const { ort, session, tokenizer, inputNames } = bundle
  const pairs = queries.map((query, index) => [String(query ?? ''), String(docs[index] ?? '')])
  const { inputIds, attentionMask, typeIds } = tokenizer.encodePairs(pairs)
  const feeds = { input_ids: createInt64Tensor(ort, inputIds) }
  if (inputNames.has('attention_mask')) feeds.attention_mask = createInt64Tensor(ort, attentionMask)
  if (inputNames.has('token_type_ids')) feeds.token_type_ids = createInt64Tensor(ort, typeIds)
  let output
  try {
    output = await session.run(feeds)
  } catch (error) {
    throw new Error(`[rerank] ONNX inference failed: ${error.message}`, { cause: error })
  }
  const name = session.outputNames?.[0] ?? Object.keys(output)[0]
  const tensor = output[name] ?? output[Object.keys(output)[0]]
  const scores = logitsToScores(tensor)
  if (scores.length !== docs.length) {
    throw new Error(`[rerank] expected ${docs.length} scores, got ${scores.length}`)
  }
  return scores
}

/**
 * 创建（或复用）cross-encoder 精排器。
 *
 * @param {object} options
 * @param {string} options.runtimeDir 含 ort.node.min.mjs + wasm 的目录（复用 local-embed 那份）
 * @param {string} options.modelDir   含 tokenizer.json（+ onnx）的模型目录
 * @param {string} [options.modelFile] 覆盖默认 onnx/model_int8.onnx
 * @param {number} [options.maxLength=128] 句对截断长度（query+doc 之和）
 * @param {number} [options.batchSize=10] 单次推理的句对数
 * @param {number} [options.timeoutMs=800] 单次 scorePairs 超时（<=0 关闭）
 * @returns {Promise<{scorePairs(query: string, docs: string[], opts?: object): Promise<number[]>,
 *   info: object}>}
 */
export async function createReranker(options = {}) {
  const {
    runtimeDir,
    modelDir,
    modelFile,
    maxLength = DEFAULT_MAX_LENGTH,
    batchSize = DEFAULT_BATCH_SIZE,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options
  mustBeString(runtimeDir, 'runtimeDir')
  mustBeString(modelDir, 'modelDir')
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new TypeError(`[rerank] batchSize must be a positive integer (got ${String(batchSize)})`)
  }
  if (!Number.isInteger(maxLength) || maxLength < 8) {
    throw new TypeError(`[rerank] maxLength must be an integer >= 8 (got ${String(maxLength)})`)
  }
  const resolvedModelDir = path.resolve(modelDir)
  const resolvedModelFile = modelFile ? path.resolve(modelFile) : path.join(resolvedModelDir, RERANK_MODEL_RELATIVE_PATH)
  const cacheKey = [path.resolve(runtimeDir), resolvedModelFile, maxLength].join('\u0000')

  let reusedSession = true
  if (!bundleCache.has(cacheKey)) {
    reusedSession = false
    const loading = loadBundle({
      runtimeDir: path.resolve(runtimeDir),
      modelDir: resolvedModelDir,
      modelFile: resolvedModelFile,
      maxLength,
    })
    bundleCache.set(cacheKey, loading)
    loading.catch(() => {
      if (bundleCache.get(cacheKey) === loading) bundleCache.delete(cacheKey)
    })
  }
  // 修复 N1：**在 await 之前**记下缓存项身份。bundleCache 里存的是加载 Promise，
  // dispose() 用它判断「缓存项还是不是自己那一份」（缓存可能已被重建）。
  const cacheEntry = bundleCache.get(cacheKey)
  const bundle = await withTimeout(cacheEntry, Math.max(timeoutMs, 60000), 'loading rerank model')
  // ------------------------------------------------------------------
  // 修复 N1：引用计数。
  // bundleCache 是模块级共享的（同一 cacheKey 的所有 reranker 共用同一个 session），
  // 所以每次成功返回一个 reranker，就代表 bundle 上多了一个使用者。
  // ------------------------------------------------------------------
  bundle.refCount = (Number(bundle.refCount) || 0) + 1
  const modelInfo = readModelInfo(resolvedModelDir)

  /**
   * 给 (query, docs[i]) 句对打分。返回与 docs 等长的数组，越大越相关（原始 logit）。
   * 失败/超时 throw，调用方自行降级。
   */
  /**
   * 给 (query, docs[i]) 句对打分。返回与 docs 等长的数组，越大越相关（原始 logit）。
   *
   * v0.9.0（P2 降级 D3）：**支持「超时保留已完成部分」**。
   *  - 默认（partialOnTimeout=false）行为不变：超时整体 throw，调用方全部降级。
   *  - partialOnTimeout=true 时：分批推理，每批结束检查是否已超时；
   *    超时则返回 `{scores, completed}` 形式的部分结果（未完成位置为 NaN）。
   *
   * 为什么需要：实测 24 候选 p97 约 900ms，但弱机上会超过 T。旧行为是「全有或全无」——
   * 一超时整轮零分数，下游只能退回 RRF 序（而 RRF 序实测无区分力）。
   * 保留已完成的前 N 个分数，哪怕只有一半，也比全丢好得多。
   *
   * @returns {Promise<number[]|{scores: number[], completed: number, timedOut: boolean}>}
   */
  async function scorePairs(query, docs, opts = {}) {
    // 修复 N1：已释放的实例必须**明确失败**。若继续用一个已 release 的 session，
    // 拿到的是 ONNX 内部难以定位的报错，调用方会把它当成「模型坏了」而不是「我用了已释放的实例」。
    if (disposed) throw new Error('[rerank] reranker has been disposed')
    const list = Array.isArray(docs) ? docs : [docs]
    if (typeof query !== 'string') throw new TypeError('[rerank] scorePairs(query, docs): query must be a string')
    if (list.length === 0) return opts.partialOnTimeout ? { scores: [], completed: 0, timedOut: false } : []
    for (let i = 0; i < list.length; i += 1) {
      if (typeof list[i] !== 'string') {
        throw new TypeError(`[rerank] scorePairs: docs[${i}] is not a string (got ${typeof list[i]})`)
      }
    }
    const perCallTimeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : timeoutMs

    if (!opts.partialOnTimeout) {
      const work = (async () => {
        const scores = []
        for (let start = 0; start < list.length; start += batchSize) {
          const chunk = list.slice(start, start + batchSize)
          const chunkScores = await runInference(bundle, new Array(chunk.length).fill(query), chunk)
          for (const value of chunkScores) scores.push(value)
        }
        return scores
      })()
      return withTimeout(work, perCallTimeout, `reranking ${list.length} pair(s)`)
    }

    // 部分结果模式：逐批跑，用截止时间控制
    const deadline = Number.isFinite(perCallTimeout) && perCallTimeout > 0
      ? Date.now() + perCallTimeout
      : Infinity
    const scores = new Array(list.length).fill(NaN)
    let completed = 0
    let timedOut = false
    for (let start = 0; start < list.length; start += batchSize) {
      if (Date.now() >= deadline) { timedOut = true; break }
      const chunk = list.slice(start, start + batchSize)
      try {
        // 修复 18：单批 runInference 也要受剩余 deadline 约束。旧实现只查「批次之间」，
        // 单批 session.run 卡住时整个 scorePairs 会一直挂起，超时承诺失效。
        const remainMs = Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : 0
        const chunkPromise = runInference(bundle, new Array(chunk.length).fill(query), chunk)
        const chunkScores = remainMs > 0 ? await withTimeout(chunkPromise, remainMs, 'reranking one batch') : await chunkPromise
        for (let k = 0; k < chunkScores.length; k += 1) {
          const idx = start + k
          if (idx < scores.length) scores[idx] = Number(chunkScores[k]) || 0
        }
        completed = start + chunkScores.length
      } catch (error) {
        // 推理本身失败或单批超时 → 保留已完成的，标记超时/未完成
        if (Number.isFinite(deadline) && Date.now() >= deadline) timedOut = true
        break
      }
      if (Date.now() >= deadline && completed < list.length) { timedOut = true; break }
    }
    return { scores, completed, timedOut }
  }

  /**
   * 修复 N1：释放本实例持有的精排资源。
   *
   * 为什么**不能**照抄 local-embed 的「delete 缓存 + session.release()」：
   * bundleCache 是**模块级共享**的（见文件顶部注释），同一 cacheKey 的所有
   * createReranker 共用同一个 ONNX session。直接 release 会让其他实例拿到
   * 已释放的 session，下一次推理必然失败 —— 那等于修了一个泄漏、造了一个崩溃。
   *
   * 所以做**引用计数**：
   *   · 每次 createReranker 成功返回时 `bundle.refCount += 1`（见上）；
   *   · dispose() 只归还自己的那一份引用；
   *   · 只有计数归零（确实是最后一个使用者）才删缓存项 + release session。
   *
   * 幂等：重复调用无副作用。dispose 之后再用 scorePairs 会明确抛错（见上）。
   */
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    bundle.refCount = Math.max(0, (Number(bundle.refCount) || 0) - 1)
    // 还有别的实例在用 → 只减计数，绝不碰 session。
    if (bundle.refCount > 0) return
    // 归零：只有缓存项仍是「本次加载的那一份」才删 —— 缓存可能已被重建
    // （上次归零释放后重新加载过），删错会把新 session 留成无人引用的孤儿。
    if (bundleCache.get(cacheKey) === cacheEntry) bundleCache.delete(cacheKey)
    bundle.released = true
    try {
      if (typeof bundle.session.release === 'function') bundle.session.release()
    } catch {}
  }

  const info = Object.freeze({
    runtimeDir: path.resolve(runtimeDir),
    modelDir: resolvedModelDir,
    modelFile: resolvedModelFile,
    model: modelInfo?.name || path.basename(resolvedModelDir),
    maxLength,
    batchSize,
    timeoutMs,
    reusedSession,
    runtimeVersion: bundle.ort.env?.versions?.web ?? null,
    tokenizer: bundle.tokenizer.info,
    executionProviders: ['wasm'],
  })

  // 修复 N1：返回 dispose，让上层（index.js 的清理链）能归还 ONNX session。
  // 签名保持向后兼容（原来只有 { scorePairs, info }），旧调用方忽略新字段即可。
  return { scorePairs, info, dispose }
}

/**
 * 把第一跳命中的文本拼进查询（多跳桥接）。
 * 例：query「下周出差要注意什么？」+ 第一跳「我下周去成都出差三天。」
 *     → reranker 能看到「成都」，第二条事实「成都办公室在装修…」才能被救回来。
 *
 * @param {string} query
 * @param {Array<{item?: {summary?: string, content?: string}}|string>} hits 已排序的命中
 * @param {{maxDocs?: number, maxChars?: number}} [opts]
 */
export function buildRerankQuery(query, hits, opts = {}) {
  const maxDocs = Number.isInteger(opts.maxDocs) ? opts.maxDocs : 1
  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : 160
  const base = String(query ?? '')
  const parts = []
  const list = Array.isArray(hits) ? hits : []
  for (let i = 0; i < Math.min(maxDocs, list.length); i += 1) {
    const hit = list[i]
    const text = typeof hit === 'string'
      ? hit
      : String(hit?.item?.summary || hit?.item?.content || '')
    const trimmed = text.slice(0, maxChars).trim()
    if (trimmed) parts.push(trimmed)
  }
  // 第一跳文本本身就在候选里，重复拼进去没有信息量；只在真有内容时扩展。
  return parts.length === 0 ? base : `${base} ${parts.join(' ')}`.trim()
}

/**
 * 对 hybrid 检索结果做一次精排，返回重排后的命中数组。
 * - 只对前 topN 条打分，其余保持原相对顺序排在后面；
 * - 分数相同（或全部失败）时保持原 RRF 顺序（稳定排序）；
 * - 不修改入参，返回新数组。
 *
 * @param {{scorePairs: Function}} reranker createReranker() 的返回值
 * @param {string} query
 * @param {Array<{item: object, score: number}>} hits
 * @param {{topN?: number, keepK?: number, timeoutMs?: number, contextDocs?: number}} [opts]
 * @returns {Promise<Array<{item: object, score: number}>>}
 */
export async function rerankHits(reranker, query, hits, opts = {}) {
  const list = Array.isArray(hits) ? hits : []
  if (list.length < 2) return list.slice()
  const topN = Number.isFinite(opts.topN) ? Math.max(2, Math.floor(opts.topN)) : 10
  const head = list.slice(0, Math.min(topN, list.length))
  const tail = list.slice(head.length)
  const expanded = buildRerankQuery(query, head, { maxDocs: opts.contextDocs ?? 1 })
  const docs = head.map((hit) => String(hit?.item?.summary || hit?.item?.content || ''))
  // v0.9.0（P2 D3）：请求「超时保留部分结果」。
  // 返回 { scores, completed, timedOut } 时，NaN 位置 = 未算完 → 该条不挂 rerankScore，
  // 下游 dynamicCut 会把它当作「无分数条目」排在最后（不参与阈值截断），而不是静默当成 0 分。
  let scores = null
  let completed = 0
  let timedOut = false
  try {
    const result = await reranker.scorePairs(expanded, docs, { timeoutMs: opts.timeoutMs, partialOnTimeout: true })
    if (Array.isArray(result)) {
      scores = result
      completed = result.length
    } else if (result && Array.isArray(result.scores)) {
      scores = result.scores
      completed = Number.isFinite(result.completed) ? result.completed : 0
      timedOut = result.timedOut === true
    } else {
      throw new Error('[rerank] scorePairs returned unexpected shape')
    }
  } catch (error) {
    // 不支持 partialOnTimeout 的实现（如测试替身）→ 回退到一次性调用，失败则向上抛
    scores = await reranker.scorePairs(expanded, docs, { timeoutMs: opts.timeoutMs })
    completed = Array.isArray(scores) ? scores.length : 0
  }
  const ranked = head
    .map((hit, index) => ({ hit, index, score: Number.isFinite(scores?.[index]) ? Number(scores[index]) : NaN }))
    .sort((left, right) => {
      // NaN（未算完）一律沉底：它们是「没被打分」，不是「0 分」
      const ls = Number.isFinite(left.score) ? left.score : -Infinity
      const rs = Number.isFinite(right.score) ? right.score : -Infinity
      if (rs !== ls) return rs - ls
      return left.index - right.index
    })
    // v0.9.0（P0）：**把精排分数挂回 hit**。
    //
    // 病灶：此前只返回重排后的 hit 数组，分数算完即丢（index.js 的 rememberRerankOrder
    // 只存 id 顺序）。于是下游只能「按名次重排」，无法「按分数截断」——
    // 实测块内精度因此只有 1.1%（707 行里只有 8 行是证据）。
    //
    // 实测精排分是唯一有区分力的信号：evidence p50 = +3.32，噪声 p50 = −2.27。
    // 保留它，下游才能按 TH_ABS 做动态截断。
    //
    // 兼容性：只加字段、不改顺序、不增删候选。tail（超出 topN 的部分）**不挂分数**
    // （它们没被打分），下游应把它们视为「无分数」排在最后、不参与阈值截断。
    // 只有真正算完的才挂分数；未算完的不挂，交给 dynamicCut 当「无分数条目」处理
    .map((entry) => (Number.isFinite(entry.score)
      ? { ...entry.hit, rerankScore: entry.score }
      : entry.hit))
  return [...ranked, ...tail]
}

export default { createReranker, rerankHits, buildRerankQuery, DEFAULT_RERANK_MODEL }
