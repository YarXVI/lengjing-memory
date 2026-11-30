/**
 * embed.js — 可选的向量化层（P4）。
 *
 * 原则：没有 embedding 服务时，整套记忆照样能用（降级到词面检索）。
 * 这里只提供两件事：
 *   1. 一个 OpenAI-compatible /embeddings 客户端（fetch，无依赖）；
 *   2. 余弦相似度 / 向量归一化 / 量化存储所需的纯函数。
 */

/**
 * 归一化到单位向量（零向量返回全 0）。
 *
 * v3.28 修复：非法分量必须**置 0**，不能删除。
 * 旧实现是 `vector.map(Number).filter(Number.isFinite)` —— `filter` 把 NaN/Infinity 直接**删掉**，
 * 于是 `normalizeVector([1, NaN, 3])` 返回长度 2，而原向量是 3 维。维度一变，下游 `cosine`
 * 因 `left.length !== right.length` 恒返回 0：该条记忆静默失去向量召回，没有日志、面板也看不出来。
 * 现在改为「非法分量写成 0」，与 `quantizeVector` 的写法保持一致，维度永远不变。
 */
export function normalizeVector(vector) {
  const list = Array.isArray(vector)
    ? vector.map((value) => (Number.isFinite(Number(value)) ? Number(value) : 0))
    : [];
  if (list.length === 0) return [];
  let norm = 0;
  for (const value of list) norm += value * value;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return list.map(() => 0);
  return list.map((value) => value / norm);
}

/** 余弦相似度；维度不一致或空向量返回 0。 */
export function cosine(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length === 0 || right.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < left.length; index += 1) {
    // 修复 17：非有限分量（NaN/±Infinity）显式置 0。旧写法 Number(Infinity)||0 保留 Infinity，
    // 会让 dot/na/nb 变 Infinity，最终 Infinity/Infinity = NaN → 该条静默失去向量召回。
    const x = Number.isFinite(Number(left[index])) ? Number(left[index]) : 0;
    const y = Number.isFinite(Number(right[index])) ? Number(right[index]) : 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** 存 JSONL 前压到 4 位小数，控制体积（1024 维约 8KB → 5KB）。 */
export function quantizeVector(vector) {
  const list = Array.isArray(vector) ? vector : [];
  return list.map((value) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 10000) / 10000 : 0;
  });
}

/**
 * 创建 OpenAI-compatible embedding 客户端。
 * @param {{ baseUrl: string, model: string, apiKey?: string, timeoutMs?: number, dim?: number }} options
 * @returns {(texts: string[]) => Promise<number[][]>}
 */
export function createEmbedder(options = {}) {
  const baseUrl = String(options.baseUrl || "").replace(/\/+$/u, "");
  const model = String(options.model || "");
  const apiKey = String(options.apiKey || "");
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, Math.floor(options.timeoutMs)) : 20000;
  if (!baseUrl || !model) {
    throw new Error("createEmbedder requires baseUrl and model");
  }
  return async function embed(texts) {
    const input = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text ?? ""));
    if (input.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, input }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`embedding HTTP ${response.status}: ${body.slice(0, 200)}`);
      }
      const payload = await response.json();
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      const vectors = rows
        .slice()
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        .map((row) => normalizeVector(row.embedding));
      if (vectors.length !== input.length) {
        throw new Error(`embedding count mismatch: ${vectors.length} != ${input.length}`);
      }
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  };
}
