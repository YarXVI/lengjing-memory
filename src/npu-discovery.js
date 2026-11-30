/**
 * npu-discovery.js — 从 dsh-npu 插件"读设置"来发现嵌入端点（不写死 IP/端口/模型名）。
 *
 * 为什么需要它：嵌入模型跑在 dsh-npu 的 `memory` 槽位后面，端点由插件配置
 *   （bindHost / frontPort / lanAccess / 槽位 alias）决定。用户一改局域网 IP，
 *   写死的 `http://192.168.1.3:47300/v1` 就失效，向量检索会静默退化成纯词面。
 *
 * 发现顺序（前一步失败才走下一步）：
 *   1. 同进程的 dsh-npu 面板 API：`GET {webServer.getOrigin()}/plugins/dsh-npu/panel/state`
 *      —— 这是运行中插件的实时设置（status.front / config.apiUrl / config.slots /
 *      status.slots.ready），config 变更后下一次刷新就生效；
 *   2. 直接读 dsh-npu 的配置文件（`$DSH_HOME/dsh-npu.json`，默认 `~/.dsh/dsh-npu.json`），
 *      从 frontPort / bindHost / slots(embed=true) / backendPref 派生；
 *   3. 候选地址探测：对第 1/2 步得到的 URL 用 `GET {base}/models` 校验，主地址不通时
 *      依次尝试 127.0.0.1 / localhost / 配置里的 lanAddresses（应对 bindHost 变更）。
 *
 * 结果缓存 `ttlMs`（默认 30s）；调用方可随时 invalidate() 强制重查。
 * 全部依赖可注入（fetchImpl / getWebServer / env），便于离线单测。
 */

const PANEL_STATE_PATH = "/plugins/dsh-npu/panel/state";
const PROBE_TIMEOUT_MS = 1500;
const DEFAULT_TTL_MS = 30000;
const DEFAULT_FRONT_PORT = 47300;
/** 槽位名/模型名里出现这些词，视为「检索/向量」用途的候选（用户要求：memory/retrieve/vector 这类）。 */
const EMBED_ROLE_HINT = /(memory|mem\b|retriev|vector|embed|检索|记忆|向量|嵌入)/iu;

/**
 * 选出用于 embedding 的槽位：
 * 1) 显式 embed=true 的槽位优先；
 * 2) 其次角色名/槽位 id/模型名命中 memory|retrieve|vector|embed 的槽位；
 * 3) 同组内优先 ready。
 */
function pickEmbedRole(roles) {
  const list = Array.isArray(roles) ? roles.filter((role) => role && role.model) : [];
  const explicit = list.filter((role) => role.embed === true);
  const hinted = list.filter((role) => EMBED_ROLE_HINT.test(String(role.role || "") + " " + String(role.id || "") + " " + String(role.model || "")));
  const pool = explicit.length > 0 ? explicit : hinted;
  if (pool.length === 0) return null;
  return pool.find((role) => role.ready) || pool[0];
}

function trimBase(url) {
  return String(url || "").trim().replace(/\/+$/u, "");
}

function isHttpUrl(url) {
  return /^https?:\/\//iu.test(String(url || ""));
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]" || /^127\./u.test(host);
}

function baseNameOf(modelPath) {
  const name = String(modelPath || "").split(/[\\/]/u).pop() || "";
  return name.replace(/\.gguf$/iu, "");
}

async function getJson(fetchImpl, url, timeoutMs, headers) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: headers || {},
      signal: controller?.signal,
    });
    if (!response || !response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 从 config.slots + status.slots 归纳角色表（role/name/模型/是否就绪）。 */
function rolesFrom(config, state) {
  const slots = Array.isArray(config?.slots) ? config.slots : [];
  const statusSlots = Array.isArray(state?.status?.slots) ? state.status.slots : [];
  return slots
    .filter((slot) => slot && slot.enabled !== false)
    .map((slot) => {
      const statusSlot = statusSlots.find((item) => item && item.id === slot.id);
      const model = baseNameOf(slot.model) || String(slot.name || "");
      return {
        id: String(slot.id || ""),
        role: String(slot.name || slot.role || ""),
        model,
        embed: slot.embed === true,
        ready: Boolean(statusSlot?.ready),
      };
    });
}

/** 把 panel state 归一成 {front, host, port, token, apiToken, ready, slot, model, source, roles}。 */
function fromPanelState(state) {
  const config = state?.config && typeof state.config === "object" ? state.config : {};
  const front = trimBase(state?.status?.front || state?.runtime?.front || config.apiUrl || "");
  const slots = Array.isArray(config.slots) ? config.slots : [];
  const embedSlots = slots.filter((slot) => slot && slot.embed === true && slot.enabled !== false);
  const preferBackend = String(config.backendPref || "");
  const slot = embedSlots.find((item) => item.backend === preferBackend) || embedSlots[0] || null;
  const statusSlots = Array.isArray(state?.status?.slots) ? state.status.slots : [];
  const statusSlot = slot ? statusSlots.find((item) => item && item.id === slot.id) : null;
  const roles = rolesFrom(config, state);
  const preferredRole = pickEmbedRole(roles);
  const modelName = slot ? baseNameOf(slot.model) : "";
  const advertised = Array.isArray(state?.models) ? state.models.map((item) => String(item?.name || "")).filter(Boolean) : [];
  // 修复：原写法 `advertised.includes(modelName) || modelName ? A : B` 因 || 优先级高于 ?:
  // 实际等价于 `modelName ? modelName : B` —— advertised 校验是死代码，
  // 槽位指向未被 supervisor 广告的模型名时仍会返回它（后续 embeddings 404 或静默降级）。
  const model = (modelName && advertised.includes(modelName))
    ? modelName
    : (slot?.name || preferredRole?.model || modelName || "");
  return {
    front: isHttpUrl(front) ? front : "",
    port: Number(config.frontPort) || Number(state?.runningPort) || 0,
    bindHost: String(config.bindHost || ""),
    lanAddresses: Array.isArray(config.lanAddresses) ? config.lanAddresses.map(String) : [],
    apiToken: config.hasApiToken ? String(config.apiToken || "") : "",
    lanNoAuth: config.lanNoAuth !== false,
    ready: slot ? Boolean(statusSlot?.ready) : Boolean(preferredRole?.ready),
    slotId: slot?.id || preferredRole?.id || "",
    model,
    source: "panel",
    roles,
    embedRole: preferredRole,
  };
}

/** 读 dsh-npu.json 的兜底路径（面板 API 不可用时）。 */
function fromConfigFile(raw) {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const port = Number(data.frontPort) || DEFAULT_FRONT_PORT;
  const bindHost = String(data.bindHost || "127.0.0.1");
  const slots = Array.isArray(data.slots) ? data.slots : [];
  const embedSlots = slots.filter((slot) => slot && slot.embed === true && slot.enabled !== false);
  const preferBackend = String(data.backendPref || "");
  const slot = embedSlots.find((item) => item.backend === preferBackend) || embedSlots[0] || null;
  if (!slot) {
    const roles = rolesFrom(data, null);
    const preferred = pickEmbedRole(roles);
    if (!preferred || !preferred.model) return null;
    return {
      front: `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${port}/v1`,
      port,
      bindHost,
      lanAddresses: [],
      apiToken: "",
      lanNoAuth: true,
      ready: true,
      slotId: preferred.id,
      model: preferred.model,
      source: "config-file",
      roles,
      embedRole: preferred,
    };
  }
  return {
    front: `http://${bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost}:${port}/v1`,
    port,
    bindHost,
    lanAddresses: [],
    apiToken: "",
    lanNoAuth: true,
    // 配置文件里没有"运行时就绪"信息：乐观认为可用（真正调用失败会 invalidate 重查），
    // 否则 source=config-file 时查询路径会永远当成冷启动、永远退回词面。
    ready: true,
    slotId: slot.id || "",
    model: baseNameOf(slot.model) || String(slot.name || ""),
    source: "config-file",
    roles: rolesFrom(data, null),
  };
}

function candidateBases(info) {
  const list = [];
  const push = (url) => {
    const base = trimBase(url);
    if (base && !list.includes(base)) list.push(base);
  };
  push(info.front);
  if (info.port > 0) {
    push(`http://127.0.0.1:${info.port}/v1`);
    push(`http://localhost:${info.port}/v1`);
    const host = info.front ? hostOf(info.front) : "";
    if (host && !isLoopbackHost(host)) push(`http://${host}:${info.port}/v1`);
  }
  for (const address of info.lanAddresses) push(`http://${address}:${info.port}/v1`);
  return list;
}

/**
 * @param {{
 *   getWebServer?: () => { getOrigin?: () => string, port?: number } | null,
 *   fetchImpl?: typeof fetch,
 *   env?: Record<string, string|undefined>,
 *   fsImpl?: { readFile?: (path: string, encoding: string) => Promise<string> },
 *   pathJoin?: (...parts: string[]) => string,
 *   homeDir?: string,
 *   ttlMs?: number,
 *   logger?: { warn?: (...args: any[]) => void, debug?: (...args: any[]) => void },
 * }} [options]
 */
export function createNpuEndpointResolver(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const getWebServer = typeof options.getWebServer === "function" ? options.getWebServer : () => null;
  const env = options.env || (typeof process !== "undefined" ? process.env : {});
  const logger = options.logger || {};
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(1000, Math.floor(options.ttlMs)) : DEFAULT_TTL_MS;
  const homeDir = options.homeDir || env.USERPROFILE || env.HOME || "";
  let cache = null; // { at, value }
  let inflight = null;
  let lastError = "";

  const debug = (...args) => {
    try { logger.debug?.(...args); } catch {}
  };

  function webOrigin() {
    try {
      const server = getWebServer();
      if (!server) return "";
      if (typeof server.getOrigin === "function") {
        const origin = String(server.getOrigin() || "");
        if (isHttpUrl(origin)) return trimBase(origin);
      }
      if (Number(server.port) > 0) return `http://127.0.0.1:${Number(server.port)}`;
    } catch {}
    return "";
  }

  async function readConfigFile() {
    const fsImpl = options.fsImpl || (await import("node:fs/promises")).default;
    const join = options.pathJoin || (await import("node:path")).join;
    const home = env.DSH_HOME || "";
    const candidates = [];
    if (home) candidates.push(join(home, "dsh-npu.json"));
    if (homeDir) candidates.push(join(homeDir, ".dsh", "dsh-npu.json"));
    for (const file of candidates) {
      try {
        const raw = await fsImpl.readFile(file, "utf8");
        const info = fromConfigFile(raw);
        if (info) return info;
      } catch {}
    }
    return null;
  }

  async function probe(info, token) {
    const bases = candidateBases(info);
    for (const base of bases) {
      const headers = token ? { authorization: `Bearer ${token}` } : {};
      const models = await getJson(fetchImpl, `${base}/models`, PROBE_TIMEOUT_MS, headers);
      if (models) return { ...info, front: base };
    }
    return null;
  }

  async function discover() {
    const token = "";
    let info = null;

    // 1) 运行中插件的面板 API（最权威：status.front 是 supervisor 实时值）
    const origin = webOrigin();
    if (origin) {
      const state = await getJson(fetchImpl, origin + PANEL_STATE_PATH, PROBE_TIMEOUT_MS);
      if (state) info = fromPanelState(state);
    }

    // 2) 配置文件兜底
    if (!info) info = await readConfigFile();
    if (!info) {
      lastError = "npu-not-found";
      return null;
    }

    // 3) 地址校验：主地址不通时换 loopback / LAN 候选
    const apiToken = info.apiToken || token;
    const probed = await probe(info, apiToken);
    const resolved = probed || (info.front ? info : null);
    if (!resolved) {
      lastError = "npu-endpoint-unreachable";
      return null;
    }
    const value = {
      baseUrl: trimBase(resolved.front),
      model: resolved.model,
      ready: Boolean(resolved.ready),
      slotId: resolved.slotId || "",
      source: resolved.source || "unknown",
      lanNoAuth: resolved.lanNoAuth !== false,
      apiToken: apiToken || "",
      roles: Array.isArray(resolved.roles) ? resolved.roles : [],
      embedRole: pickEmbedRole(resolved.roles),
    };
    if (!value.baseUrl || !value.model) {
      lastError = "npu-model-missing";
      return null;
    }
    debug("npu-resolved", value);
    return value;
  }

  async function resolveOnce() {
    if (cache && Date.now() - cache.at < ttlMs) return cache.value;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const value = await discover();
        cache = { at: Date.now(), value };
        return value;
      } catch (error) {
        lastError = String(error?.message || error);
        cache = { at: Date.now(), value: null };
        return null;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /**
   * 按 role（chat/memory/translate/vision…）取同一前端端点下的模型名。
   * 不写死模型：role 来自 dsh-npu 槽位配置；模型名取槽位模型文件名（router 对外广告名）。
   * @param {string} roleName
   * @param {{ embed?: boolean }} [filter]
   * @returns {Promise<{baseUrl:string, model:string, role:string, ready:boolean, slotId:string}|null>}
   */
  async function resolveRole(roleName, filter = {}) {
    const value = await resolveOnce();
    if (!value) return null;
    const wanted = String(roleName || "").trim().toLowerCase();
    const roles = Array.isArray(value.roles) ? value.roles : [];
    const matches = roles.filter((role) => {
      if (filter.embed === true && role.embed !== true) return false;
      if (filter.embed === false && role.embed === true) return false;
      const name = String(role.role || "").toLowerCase();
      const id = String(role.id || "").toLowerCase();
      if (name === wanted) return true;
      if (wanted && id.startsWith(wanted + "-")) return true;
      return false;
    });
    if (matches.length === 0) return null;
    const chosen = matches.find((role) => role.ready) || matches[0];
    if (!chosen.model) return null;
    return {
      baseUrl: value.baseUrl,
      model: chosen.model,
      role: chosen.role,
      ready: Boolean(chosen.ready),
      slotId: chosen.id,
      apiToken: value.apiToken || "",
    };
  }

  /**
   * 自动识别 NPU 的「检索/向量」槽位（用户要求：装了 NPU 且存在 memory/retrieve/vector
   * 这类相关槽位时自动增强）。
   * @returns {Promise<{baseUrl:string, model:string, ready:boolean, slotId:string,
   *   role:string, source:'npu'}|null>}
   */
  async function resolveEmbedRole() {
    const value = await resolveOnce();
    if (!value) return null;
    const role = value.embedRole || pickEmbedRole(value.roles || []);
    if (!role || !role.model) return null;
    return {
      baseUrl: value.baseUrl,
      model: role.model,
      ready: Boolean(role.ready),
      slotId: role.id,
      role: role.role,
      source: "npu",
    };
  }

  return {
    /** @returns {Promise<{baseUrl:string, model:string, ready:boolean, slotId:string, source:string, apiToken:string, roles:Array}|null>} */
    resolve: resolveOnce,
    resolveRole,
    resolveEmbedRole,
    /** 端点可能变了（IP/端口/模型换掉，或调用失败）：清缓存，下次 resolve 重查。 */
    invalidate() {
      cache = null;
    },
    status() {
      return {
        cached: cache ? cache.value : null,
        ageMs: cache ? Date.now() - cache.at : null,
        lastError,
      };
    },
  };
}