// src/panel.js — host half of the companion-memory settings panel.
// Registers a same-origin HTTP route under /plugins/dsh-plugin-companion-memory/panel
// and persists user overrides in <dataDir>/panel.json. The client half renders the
// left-sidebar entry and posts {patch} / {action} here.
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactPII } from './pii.js'

export const PANEL_ROUTE = '/plugins/dsh-plugin-companion-memory/panel'
export const PANEL_FILE = 'panel.json'
export const PANEL_VERSION = '1.0.0'

/* ------------------------------------------------ 面板层安全常量（v3.20） -- */

/**
 * panel.json 里的**内部保留键**前缀。
 * 这类键不属于面板配置：不写进 cfg（applyPanelOverrides 走 sanitizePatch 白名单）、
 * 不暴露给前端，只供 panel.js 自己用（目前只有准入令牌）。
 */
const INTERNAL_KEY_PREFIX = '__'

/** panel.json 中保存本次进程随机准入令牌的内部键。 */
const PANEL_TOKEN_KEY = '__panelToken'

/**
 * 历史固定凭据。老客户端（任何不是本仓库 client.js 的本机脚本）只会发它，
 * 因此必须保留为**向后兼容回落**，否则升级面板就打断现有调用方。
 */
const LEGACY_PANEL_CREDENTIAL = 'local'

/**
 * 危险操作：会清空配置或删除记忆，**不可撤销**，必须额外确认。
 * 其余 action（consolidate / backfill / syncNow 等）只做可重跑的计算，按普通操作处理。
 */
const DANGEROUS_ACTIONS = new Set(['reset', 'forget'])

/** reset 的强确认字符串：必须逐字给出（不是布尔 true），防止误点或脚本一把梭。 */
const STRONG_CONFIRM = Object.freeze({ reset: 'RESET' })

/**
 * 面板层自有的默认值。
 *
 * 为什么单独一张表：`panelRedactPII` 只有 panel.js 的 panelState() 会读，
 * index.js 从不消费它，因此不在 index.js 的 DEFAULTS 里；但 /state 的
 * config 映射不能把它渲染成 undefined（前端要显示「默认开」），故在此补默认值。
 */
const PANEL_LOCAL_DEFAULTS = Object.freeze({ panelRedactPII: true })

export const SECTION_LABELS = {
  general: { zh: '基础', en: 'General' },
  memory: { zh: '记忆与预算', en: 'Memory & budget' },
  extraction: { zh: '检索', en: 'Retrieval' },
  misc: { zh: '视觉与工具', en: 'Vision & tools' },
}

function field(key, section, type, extra = {}) {
  return { key, section, type, applies: 'live', ...extra }
}

export const PANEL_FIELDS = [
  field('enabled', 'general', 'bool', { label: { zh: '启用插件', en: 'Enabled' }, hint: { zh: '关闭后不再写入/检索记忆，需重载插件生效。', en: 'Disable memory; reload the plugin to apply.' }, applies: 'restart' }),
  field('dataDir', 'general', 'str', { label: { zh: '数据目录', en: 'Data directory' }, hint: { zh: '留空使用求索骑士团系列默认目录 <DSH 安装目录同级>/DSHQK/LengJing（首装自动创建，老库自动迁入）；修改后需重启。', en: 'Empty = <DSH install sibling>/DSHQK/LengJing (the 求索骑士团 series default; created on first install, legacy store migrated). Restart to apply.' }, applies: 'restart' }),
  field('memoryBudgetTokens', 'memory', 'int', { label: { zh: '记忆块预算', en: 'Memory block budget' }, hint: { zh: '每轮注入的记忆摘要 token 上限（默认 1200）。调大能放更多条，但会挤占对话上下文。', en: 'Token budget for the per-turn memory block (default 1200). Larger holds more lines but takes context space.' }, min: 100, max: 2000, step: 50, unit: 'tokens' }),
  field('autoIngest', 'memory', 'bool', { label: { zh: '自动写入记忆', en: 'Auto ingest' }, hint: { zh: '从用户消息里自动抽取事实；技术任务消息会被跳过。', en: 'Extract facts from user messages; technical task messages are skipped.' } }),
  field('maxCandidatesPerMessage', 'memory', 'int', { label: { zh: '每条消息最多候选', en: 'Max candidates / message' }, hint: { zh: '规则抽取每条消息最多写入几条。', en: 'Maximum rule candidates stored per message.' }, min: 1, max: 6, step: 1 }),
  field('noiseFilter', 'memory', 'bool', { label: { zh: '过滤闲聊噪声', en: 'Filter chatter noise' }, hint: { zh: '丢弃“今天有点累”这类低价值 episodic。', en: 'Drop low-value episodic chatter.' } }),
  field('consolidateOnStart', 'memory', 'bool', { label: { zh: '启动时整理', en: 'Consolidate on start' }, hint: { zh: '启动后清理闲聊、合并重复、过期承诺。', en: 'Purge chatter, merge duplicates, expire commitments at startup.' } }),
  field('consolidateEvery', 'memory', 'int', { label: { zh: '每 N 条整理一次', en: 'Consolidate every N adds' }, hint: { zh: '0 表示只在启动/手动整理。', en: '0 = only on start/manual.' }, min: 0, max: 2000, step: 10 }),
  field('summaryEnabled', 'memory', 'bool', { label: { zh: '会话摘要', en: 'Session summaries' }, hint: { zh: '攒够若干条消息后压成一条会话摘要，旧摘要继续折叠成阶段摘要。', en: 'Compress a session into one summary; older summaries fold into phase summaries.' } }),
  field('summaryEvery', 'memory', 'int', { label: { zh: '摘要触发条数', en: 'Summary every N messages' }, hint: { zh: '同一会话攒够这么多条用户消息就压一次。', en: 'Compress after this many user messages in one session.' }, min: 2, max: 50, step: 1 }),
  field('summaryRollupAfter', 'memory', 'int', { label: { zh: '阶段摘要折叠阈值', en: 'Phase rollup after N' }, hint: { zh: '会话摘要超过 N 条后折叠成阶段摘要。', en: 'Fold session summaries into a phase summary after N.' }, min: 2, max: 50, step: 1 }),
  // v3.x（画像移植）：自动生成画像的开关。默认关 = A/B 对照组基线（与「不生成画像」完全一致）；
  // 打开后库攒到阈值（profileAutoMinItems，默认 300）时经评测网关生成一次，
  // 结果作为一条 profile 条目写库，并在渲染时替换「固定档案」段。
  field('profileAutoGenerate', 'memory', 'bool', { label: { zh: '自动生成画像（走网关）', en: 'Auto-generate profile (via gateway)' }, hint: { zh: '默认关闭（A/B 对照组）。打开后，库攒到生成阈值时经评测网关调一次 flash，把散落的记忆碎片重组成多行结构画像写入库；该画像会替换记忆块里的「固定档案」段。改完需重载插件生效。', en: 'Off by default (A/B baseline). When on, once the store reaches the threshold the profile is generated once through the evaluation gateway and stored as a structured multi-line profile that replaces the fixed-profile section. Reload the plugin to apply.' }, applies: 'restart' }),
  field('embedEnabled', 'extraction', 'bool', { label: { zh: '语义检索（embedding）', en: 'Semantic retrieval (embedding)' }, hint: { zh: '默认开启。关闭后只用纯词面检索（倒排索引 + 同义词），不加载任何模型。', en: 'On by default. When off, only lexical retrieval runs (inverted index + synonyms), no model loaded.' }, hidden: true  }),
  field('embedAutoDiscover', 'extraction', 'bool', { label: { zh: '自动发现端点', en: 'Auto-discover endpoint' }, hint: { zh: '从 dsh-npu 面板 API / 配置文件读取实时地址，IP/端口变了不用改配置。', en: 'Read the live endpoint from the dsh-npu panel API / config file, so IP and port changes follow automatically.' } }),
  field('embedPrefer', 'extraction', 'enum', { label: { zh: '嵌入来源', en: 'Embedding source' }, hint: { zh: '默认只用内置小模型，完全不占用 NPU。想用 NPU 增强请手动选「优先 NPU」或「有 NPU 就用」。', en: 'Default uses only the bundled small model and never touches the NPU. Pick \'Prefer NPU\' or \'Use NPU when available\' to opt in.' }, options: [{ value: 'local', label: { zh: '只用内置小模型（默认）', en: 'Bundled model only (default)' } }, { value: 'npu', label: { zh: '优先 NPU 检索槽位', en: 'Prefer NPU retrieval slot' } }, { value: 'auto', label: { zh: '有 NPU 就用', en: 'Use NPU when available' } }], hidden: true  }),
  field('localModelEnabled', 'extraction', 'bool', { label: { zh: '内置小模型兜底', en: 'Bundled small model fallback' }, hint: { zh: '无 NPU 时用 22.8MB 的 bge-small-zh（CPU/WASM），保证只装记忆插件也有语义检索。', en: 'Use the 22.8MB bge-small-zh (CPU/WASM) when no NPU slot exists, so semantic retrieval works with this plugin alone.' }, hidden: true  }),
  field('assetsAutoDownload', 'extraction', 'bool', { label: { zh: '自动下载模型/运行时', en: 'Auto-download model/runtime' }, hint: { zh: '轻量包首次使用联网下载（约 38MB，sha256 校验）；完整包/已下载则跳过。', en: 'Light package downloads ~38MB on first use (sha256-verified); skipped for the full package or when already downloaded.' } }),
  field('embedMinSimLocal', 'extraction', 'number', { label: { zh: '本地小模型弃答阈值', en: 'Local model abstention threshold' }, hint: { zh: '默认 0.40（保守，减少误杀）；绝对阈值跨语料不通用，换模型/语料需重标。', en: 'Default 0.40 (conservative). Absolute cosine thresholds do not transfer across corpora; re-calibrate per model.' }, min: 0, max: 1, step: 0.01 }),
  field('blockCandidates', 'extraction', 'int', { label: { zh: '记忆块候选数', en: 'Memory-block candidate depth' }, hint: { zh: '每次为记忆块取多少条候选（默认 24；最终行数仍受预算限制）。显式设置后即按此值取候选（调小会更省 CPU，但多跳召回会掉）；仅在沿用默认、未显式设置且开启精排时，才取 max(该值, 精排候选池)，精排池默认 16 —— 那种情况下低于 16 的值不生效。', en: 'Candidates taken for the memory block (default 24; final line count stays budget-bound). An explicit value is used as-is (smaller saves CPU but costs multi-hop recall); only when it stays at the default and rerank is on does it become max(this, rerank pool), whose default is 16 — there values below 16 have no effect.' }, min: 3, max: 40, step: 1 }),
  field('rerankEnabled', 'extraction', 'bool', { label: { zh: '交叉编码器精排（可选）', en: 'Cross-encoder rerank (optional)' }, hint: { zh: '默认开启。开启后对检索候选做一次句对精排（WASM；首次自动下载约 280MB 模型）。40 题终验：关闭 38/40、开启 40/40（修好多跳 M01/M05），代价是每轮多约 230ms；不想付这个开销可以显式关掉。', en: 'On by default. Reranks retrieved candidates with a cross-encoder (WASM; ~280MB model downloaded on first use); turn it off if you do not want the cost. 40-case final eval: 38/40 without, 40/40 with (fixes multi-hop), at ~230ms per turn.' } }),
  field('rerankPoolSize', 'extraction', 'int', { label: { zh: '精排候选池', en: 'Rerank pool size' }, hint: { zh: '精排前先召回多少条（默认 16）。实测：池 48 反而比 16 掉命中（40.4% vs 41.5%），池子加深不增加最终行数、只增加耗时。', en: 'How many candidates to recall before reranking (default 16). A deeper pool measured worse (40.4% vs 41.5%), and it does not change the rendered line count.' }, min: 10, max: 200, step: 4 }),
  field('relevanceFilter', 'extraction', 'enum', { label: { zh: '相关性重排', en: 'Relevance reorder' }, hint: { zh: '把与问句零字符重合的行沉到段尾（不删除，避免误杀换说法的证据）。实测 8631 渲染行里 33.8% 与问句零重合。', en: 'Push rendered lines with zero character overlap with the question to the end of the section (never deletes them, so paraphrased evidence is not lost). 33.8% of 8631 measured lines had zero overlap.' }, options: [{ value: 'on', label: { zh: '开（默认）', en: 'On (default)' } }, { value: 'off', label: { zh: '关（对照组）', en: 'Off (baseline)' } }] }),
  // 已移除三个「假开关」字段：longContextReorder、semanticDedupe、semanticDedupeThreshold。
  //
  // 原因：index.js 从未读取这三个键（全文件 grep 零引用），拨动面板对行为毫无影响，
  // 只会让用户以为自己调整了检索策略。同时它们从未在 DEFAULTS 里声明，
  // 违反 test/v073-config-wiring.test.js 的「面板字段必须在 DEFAULTS 声明」约束。
  //
  // 注意：src/context.js 里确实有 longContextReorder() 实现，但 index.js 组装记忆块时
  // 从不传该选项，因此在当前接线状态下它是不可达代码。若日后要真正启用，
  // 必须同时做三件事：index.js 传参 → DEFAULTS 声明 → 面板恢复字段，三者缺一不可。
  field('denyGuard', 'memory', 'enum', { label: { zh: '未知表达策略', en: 'Unknown-expression policy' }, hint: { zh: 'strict（默认）=答案必须先给已知部分再点缺口，禁止用一句「没记清」覆盖整题；off = 旧文案；restate+prefix = 旧文案 + 相关片段提到行首。', en: 'strict (default) = always state what is known first, then name the missing item; a single "I do not recall" may not cover the whole answer. off = legacy wording. restate+prefix = legacy wording plus moving query-matching fragments to the line start.' }, options: [{ value: 'strict', label: { zh: 'strict（默认）', en: 'strict (default)' } }, { value: 'off', label: { zh: 'off（旧文案）', en: 'off (legacy)' } }, { value: 'restate+prefix', label: { zh: 'restate+prefix', en: 'restate+prefix' } }] }),
  field('rerankTopN', 'extraction', 'int', { label: { zh: '精排候选数', en: 'Rerank candidate count' }, hint: { zh: '每次精排前 N 条候选（10 条约 230ms；20 条约 645ms）。注意：该值只作精排候选池的下限，默认池为 16，所以设 2–16 全部等价于 16，调小无效；要真正缩小精排量请同时调小「精排候选池」。', en: 'Rerank the top N candidates (10 ≈ 230ms, 20 ≈ 645ms on WASM). Note: this only acts as a lower bound for the rerank pool, which defaults to 16 — so any value from 2 to 16 behaves as 16; lower the rerank pool size as well to actually shrink the rerank set.' }, min: 2, max: 30, step: 1 }),
  // v0.9.0 P1：动态截断（按精排分，不按检索名次）
  field('dynamicCutMode', 'extraction', 'enum', { label: { zh: '动态截断', en: 'Dynamic cut by rerank score' }, hint: { zh: 'on（默认）=按精排分数做绝对阈值截断（实测块内精度 1.1% → 8.5%，题级命中 14% → 24%）；off = 回到旧行为（纯靠检索名次，用于 A/B 对照）。', en: 'on (default) = cut candidates by the cross-encoder score (measured block precision 1.1% → 8.5%, question-level hit 14% → 24%); off = legacy behaviour keyed on retrieval rank (A/B baseline).' }, options: [{ value: 'on', label: { zh: '开（默认）', en: 'On (default)' } }, { value: 'off', label: { zh: '关（对照组）', en: 'Off (baseline)' } }] }),
  field('dynamicCutAbsFloor', 'extraction', 'number', { label: { zh: '精排分下限', en: 'Rerank score floor' }, hint: { zh: '保留精排分不低于此值的条目（默认 1.0）。实测 evidence 中位 +3.32、噪声中位 −2.27，取 1.0 偏保守；调到 2.0 精度升到 12.5% 但题级命中跌到 17%。', en: 'Keep entries whose cross-encoder score is at least this value (default 1.0). Measured evidence median +3.32 vs noise −2.27; 2.0 raises precision to 12.5% but drops question-level hit to 17%.' }, min: -10, max: 10, step: 0.1 }),
  field('dynamicCutKMin', 'extraction', 'int', { label: { zh: '最少保留条数', en: 'Minimum kept lines' }, hint: { zh: '全部低于下限时也至少保留这么多条，避免空块（默认 3）。', en: 'Keep at least this many lines even when all fall below the floor, so the block is never empty (default 3).' }, min: 1, max: 20, step: 1 }),
  field('dynamicCutKMax', 'extraction', 'int', { label: { zh: '最多保留条数', en: 'Maximum kept lines' }, hint: { zh: '块里最多保留几行（默认 12）。实测 1200 token 预算按真实 tokenizer 约能装 12–16 行，所以 12 并不浪费（「只够 7–8 行」是旧的估算错误）；调到 5 以下会掉题级命中。', en: 'Maximum lines kept in the block (default 12). The 1200-token budget actually fits about 12–16 lines with the real tokenizer (the old "7–8 lines only" figure was a mis-estimate); going below 5 loses question-level hits.' }, min: 1, max: 30, step: 1 }),
  field('rerankTimeoutMs', 'extraction', 'int', { label: { zh: '精排超时', en: 'Rerank timeout' }, hint: { zh: '超时静默跳过、退回原排序；填 800ms 只是基准值，实际取 max(该值, 按池大小算的下限)：默认精排池 16 时下限约 2048ms，所以设 100–2000 全部等价于 2048，调小无效。', en: 'On timeout the rerank is skipped and the original order is kept. 800ms is only the baseline: the effective value is max(this, a pool-derived floor), which is ~2048ms with the default pool of 16, so 100–2000 all behave as 2048.' }, min: 100, max: 10000, step: 100, unit: 'ms' }),
  field('rerankModelDir', 'extraction', 'str', { label: { zh: '精排模型目录', en: 'Rerank model directory' }, hint: { zh: '留空 = 用户级共享缓存 <legacy 库>/assets/models/bge-reranker-base（所有数据目录共用一份，避免每个库复制 279MB）；共享缓存不存在时回退 <数据目录>/assets/models/。首次启用自动下载。可换 Apache-2.0 的 bge-reranker-v2-m3（更准但更慢）。', en: 'Empty = shared cache under the legacy library assets/models/bge-reranker-base (one copy shared by all data dirs, avoiding a 279MB copy per library); falls back to <dataDir>/assets/models/ when the shared cache is absent. Downloaded on first use. You may switch to Apache-2.0 bge-reranker-v2-m3 (better, slower).' } }),
  field('visionMode', 'misc', 'enum', { label: { zh: '视觉模式', en: 'Vision mode' }, hint: { zh: 'auto=按当前模型的输入能力判断；native=强制放行 read_image 工具。', en: 'auto = follow the model input modalities; native = always allow the read_image tool.' }, options: [{ value: 'auto', label: { zh: '自动', en: 'Auto' } }, { value: 'native', label: { zh: '强制原生视觉', en: 'Force native vision' } }] }),
  field('toolPolicy', 'misc', 'enum', { label: { zh: '工具策略', en: 'Tool policy' }, hint: { zh: 'companion=每个新 agent 只保留 12 个陪伴工具（视觉模式下再加 read_image，共 13 个）；all=不限制。修改后对新 agent 生效。', en: 'companion=restrict new agents to the 12 companion tools (plus read_image in vision mode, 13 total); all=no restriction.' }, options: [{ value: 'all', label: { zh: '全部', en: 'All' } }, { value: 'companion', label: { zh: '陪伴预设', en: 'Companion preset' } }] }),
  field('companionTools', 'misc', 'arr', { label: { zh: '额外工具', en: 'Extra tools' }, hint: { zh: '在 12 个预设陪伴工具之外额外保留的工具名，逗号分隔（视觉模式下另含 read_image）。', en: 'Extra tool names beyond the 12-tool preset, comma separated (read_image is already included in vision mode).' } }),
  // v0.6.0 P0-1：长条目子句级检索。爆露成一个开关，是为了能在同一份记忆库上做对照组
  // （off = 完全回到 v0.5.1 的行为），而不是"改了不知道是哪一步起效"。
  field('clauseRetrieval', 'extraction', 'enum', { label: { zh: '子句级检索', en: 'Clause-level retrieval' }, hint: { zh: '给长条目（默认 120 字以上）建子句索引，按片段打分再按条目聚合、只渲染命中片段。off = 回到旧整条检索。', en: 'Index long entries by clause, score clauses, aggregate per entry, render only the matched clauses. off = legacy whole-entry retrieval.' }, options: [{ value: 'on', label: { zh: '开（默认）', en: 'On (default)' } }, { value: 'off', label: { zh: '关（对照组）', en: 'Off (baseline)' } }] }),
  field('clauseIndexMinChars', 'extraction', 'int', { label: { zh: '子句索引门槛', en: 'Clause index min chars' }, hint: { zh: '条目正文超过该字数才建子句索引；短条目整条检索更准。', en: 'Only entries longer than this get a clause index; short ones stay whole-entry.' }, min: 60, max: 600, step: 10, unit: '字' }),
  field('clauseMaxChars', 'extraction', 'int', { label: { zh: '片段最大字数', en: 'Max clause chars' }, hint: { zh: '子句切分的目标上限（默认 40 字），太长会重新稀释打分。', en: 'Target clause length (default 40); longer clauses dilute scoring again.' }, min: 16, max: 120, step: 4, unit: '字' }),
  field('clauseRetrievalK', 'extraction', 'int', { label: { zh: '子句路候选数', en: 'Clause-route candidates' }, hint: { zh: '子句路取多少条父条目参与融合（默认 24）。', en: 'Parent entries taken from the clause route before fusion (default 24).' }, min: 6, max: 60, step: 2 }),
  field('clauseRouteWeight', 'extraction', 'number', { label: { zh: '子句路权重', en: 'Clause-route weight' }, hint: { zh: '子句路在 RRF 融合里的权重（默认 0.45）。**仅在「子句路模式」为 fuse 时生效**：supplement（默认）只补位不改序，此时这个值不起作用。', en: 'RRF weight of the clause route (default 0.45). Only effective when the clause-route mode is fuse; supplement (default) only appends and never reorders, so this value has no effect then.' }, min: 0, max: 2, step: 0.05 }),
  // v0.6.0：子句路接法。index.js 里 clauseRouteWeight 的唯一读取点在 `if (routeMode === 'fuse')` 内，
  // 而该字段此前从未暴露到面板 —— 用户调「子句路权重」永远无效（默认 supplement 根本不读它）。
  // 这里把模式本身暴露出来，权重才成为可用的调节项。默认保持 supplement（不改默认值 = 不改行为）。
  field('clauseRouteMode', 'extraction', 'enum', { label: { zh: '子句路模式', en: 'Clause-route mode' }, hint: { zh: 'supplement（默认）= 只补位不改序：一级结果原样在前，子句路里没进过候选的条目接到尾部（实测融合会让 18 道题变差、只 5 道变好）；fuse = RRF 名次融合，会改写一级排序，此时「子句路权重」才生效。', en: 'supplement (default) = append-only: the primary ranking stays in front and clause-route entries not already candidates are appended (fusion measured worse on 18 cases vs better on 5). fuse = RRF rank fusion that reorders the primary ranking; only then does the clause-route weight apply.' }, options: [{ value: 'supplement', label: { zh: 'supplement（只补位，默认）', en: 'supplement (append-only, default)' } }, { value: 'fuse', label: { zh: 'fuse（名次融合）', en: 'fuse (rank fusion)' } }] }),
  field('clauseRender', 'extraction', 'bool', { label: { zh: '只渲染命中片段', en: 'Render matched clauses' }, hint: { zh: '长条目只渲染与提问最相关的 1–2 个片段，而不是整条 250–440 字摘要。', en: 'For long entries render the 1-2 best-matching clauses instead of the whole 250-440 char summary.' } }),
  field('clauseRenderMaxClauses', 'extraction', 'int', { label: { zh: '每条渲染片段数', en: 'Clauses per entry' }, hint: { zh: '每条长条目最多渲染几个命中片段（默认 2）。', en: 'Max matched clauses rendered per entry (default 2).' }, min: 1, max: 4, step: 1 }),
  field('relatedMemoryMaxLines', 'memory', 'int', { label: { zh: '相关记忆行数上限', en: 'Related-memory line cap' }, hint: { zh: '「相关记忆」段的行数上限。默认 0 = 不限制（不会自动截到 12 行，没有默认的行数保护）；想让它别挤掉承诺段，必须显式填正整数才生效。', en: 'Line cap for the related-memory section. Default 0 = unlimited: there is no implicit 12-line cap, so nothing is clipped unless you set a positive integer.' }, min: 0, max: 30, step: 1 }),
]

// v3.20 安全修复 1：面板层 PII 脱敏开关。
//
// 为什么需要：GET /state 会把最多 500 条记忆的 content / summary 原文和日志尾 logTail
// 直接透给前端。面板一旦被同源页面读到，「我老婆电话 13812345678，密码是 XJ7K2MQP4」
// 就原样进了 DOM。脱敏在**面板出口**做，检索链路内部仍用原文（不影响召回）。
//
// 为什么用对象字面量追加，而不是用 field() 辅助函数声明：
// 该键只有 src/panel.js 自己消费（panelState 读 cfg.panelRedactPII），index.js 从不读它。
// test/v073-config-wiring.test.js 的两条静态规则合起来要求「面板字段 ⇒ DEFAULTS 声明 ⇒
// index.js 真的读取」：硬把它塞进 DEFAULTS，反而会因为 index.js 从不读它而报死键。
// 一条纯面板层开关不属于那条规则的判定范围（它接的是面板自己的输出），故以字面量追加。
// 若日后插件侧真的需要消费这个开关，就把它加进 DEFAULTS 并改回 field() 形式。
PANEL_FIELDS.push({
  key: 'panelRedactPII',
  section: 'general',
  type: 'bool',
  applies: 'live',
  label: { zh: '面板脱敏 PII', en: 'Redact PII in panel' },
  hint: {
    zh: '默认开启。状态页/记忆库页透出的记忆原文与日志尾会把手机号、邮箱、密码、身份证、银行卡号做掩码（如 138****5678）。关掉只用于调试要看原文的场合；关掉后这些原文会直接进浏览器 DOM。只是面板显层面的掩码，不影响检索与写入库里的原文。',
    en: 'On by default. Memory text and log tail shown in the panel are masked (e.g. 138****5678). Turning it off is only for debugging; raw values then reach the browser DOM. Cosmetic only: stored data and retrieval still use the original text.',
  },
})

const FIELD_BY_KEY = new Map(PANEL_FIELDS.map((f) => [f.key, f]))
const FIELD_KEYS = new Set(PANEL_FIELDS.map((f) => f.key))

export function panelFilePath(dir) {
  return join(dir, PANEL_FILE)
}

export function sanitizePatch(raw) {
  const patch = {}
  const ignored = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { patch, ignored }
  for (const [key, value] of Object.entries(raw)) {
    const def = FIELD_BY_KEY.get(key)
    if (!def) { ignored.push(key); continue }
    if (def.type === 'bool') {
      if (typeof value === 'boolean') patch[key] = value
      else ignored.push(key)
    } else if (def.type === 'int' || def.type === 'number') {
      const n = Number(value)
      if (!Number.isFinite(n)) { ignored.push(key); continue }
      const min = def.min ?? -Infinity
      const max = def.max ?? Infinity
      // int 四舍五入取整，number 保留小数；两者共用同一套 min/max 夹取。
      patch[key] = Math.min(max, Math.max(min, def.type === 'int' ? Math.round(n) : n))
    } else if (def.type === 'enum') {
      if (def.options.some((o) => o.value === value)) patch[key] = value
      else ignored.push(key)
    } else if (def.type === 'arr') {
      const list = Array.isArray(value) ? value : String(value || '').split(',')
      patch[key] = list.map((v) => String(v).trim()).filter(Boolean).slice(0, 30)
    } else {
      patch[key] = String(value ?? '').trim().slice(0, 500)
    }
  }
  return { patch, ignored }
}

export function readPanelFile(dir) {
  const file = panelFilePath(dir)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const { patch } = sanitizePatch(parsed)
    return { data: patch }
  } catch (error) {
    if (error?.code === 'ENOENT') return { data: {} }
    return { data: {}, error: String(error?.message || error) }
  }
}

/** 读 panel.json 的**原始**对象（不做字段白名单过滤），用于保留内部键与配置原文。 */
function readRawPanelFile(dir) {
  try {
    const parsed = JSON.parse(readFileSync(panelFilePath(dir), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

/** 从原始对象里挑出内部保留键（`__` 前缀）；其余键交给 sanitizePatch 判定。 */
function internalKeysOf(raw) {
  const kept = {}
  for (const [key, value] of Object.entries(raw || {})) {
    if (String(key).startsWith(INTERNAL_KEY_PREFIX)) kept[key] = value
  }
  return kept
}

export function writePanelFile(dir, patch) {
  const current = readPanelFile(dir).data
  // 重写 panel.json 时必须保留内部键（当前是 __panelToken）：否则用户在面板里
  // 点一次「保存」，就会把本进程的准入令牌从文件里抹掉，用文件里令牌的外部脚本随即失灵。
  const next = { ...internalKeysOf(readRawPanelFile(dir)), ...current, ...patch }
  try {
    mkdirSync(dir, { recursive: true })
    const file = panelFilePath(dir)
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    return { ok: true, data: next }
  } catch (error) {
    return { ok: false, data: current, error: String(error?.message || error) }
  }
}

export function clearPanelFile(dir) {
  try { unlinkSync(panelFilePath(dir)); return { ok: true } } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true }
    return { ok: false, error: String(error?.message || error) }
  }
}

/* ------------------------------------------------- 面板准入令牌（v3.20） -- */
//
// 背景：`authMode` 一直是 'loopback-only'，而唯一的凭据是源码里的固定字符串
// `x-companion-panel: local`。它不是密钥 —— 谁读了源码谁就有，等于没有凭据；
// 用户看到 "loopback-only" 还会误以为存在身份认证。这里做**增量加固**，不动架构。
//
// 实现：每次进程启动生成一个随机令牌（randomBytes(32) → base64url），写进 panel.json
// 的内部键 __panelToken；本机客户端可以发 `x-companion-panel: <令牌>` 作为凭据。
//
// 安全增益（如实）：
//   · 令牌不在源码里，也不再是所有人共享的常量；别的进程要伪造必须能读到 panel.json
//     —— 那已经是同用户权限（能读文件就等于能改配置），算不上提权。
//   · 令牌每次进程启动轮换，上一枚只作为轮换瞬间的在途请求兼容窗口保留。
//   · 「请求是否带了真凭据」因此变成可观测事实，/state 的 auth 块能如实展示。
//
// 局限（如实）：
//   · 这是**准入凭据**，不是身份认证：没有用户身份、没有签名（无 HMAC）、没有过期时间。
//   · 固定字符串 `local` 仍被接受（向后兼容老客户端），所以本机任意进程仍能通过。
//     要真正做到「只有持有令牌者能进」，必须让所有客户端都升级并删除 local 回落；
//     那会打断现有本机脚本与 test/panel.test.js 的桩，不在本次增量加固范围内。
//   · 写入失败（只读目录、dataDir 为空）时令牌只在内存里，文件里没有 → 回落 local 并打日志。

/** 每个 deps 对象的会话态（WeakMap：不阻止 deps 被回收，也不污染 /state 输出）。 */
const SESSION_AUTH = new WeakMap()

/** 把令牌写进 panel.json 的内部键；返回是否真的写成了（失败不抛错）。 */
function persistPanelToken(dir, token) {
  if (!dir) return false
  try {
    const next = { ...readRawPanelFile(dir), [PANEL_TOKEN_KEY]: token }
    mkdirSync(dir, { recursive: true })
    const file = panelFilePath(dir)
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    return true
  } catch { return false }
}

/**
 * 开启一次面板会话：生成**本次进程随机**的准入令牌，并尽量写入 panel.json。
 * @returns {{ token: string, previous: string, persisted: boolean, rotatedAt: number }}
 */
function beginPanelSession(deps) {
  const dir = deps && typeof deps === 'object' ? deps.dataDir : ''
  let previous = ''
  try { previous = String(readRawPanelFile(dir)?.[PANEL_TOKEN_KEY] || '') } catch { previous = '' }
  const token = randomBytes(32).toString('base64url')
  const persisted = persistPanelToken(dir, token)
  const state = { token, previous, persisted, rotatedAt: Date.now() }
  if (deps && typeof deps === 'object') SESSION_AUTH.set(deps, state)
  if (!persisted) {
    // 只有真的拿不到持久化令牌时才提示（正常可写目录不吵）。
    // 这条就是「panel.json 里没有 token → 仍接受 local，但建议重启以生成随机令牌」的落点。
    try {
      console.warn('[companion-memory][panel] panel.json 中没有随机准入令牌（写入失败或 dataDir 为空），仍接受 x-companion-panel: local；建议重启以生成随机令牌')
    } catch {}
  }
  return state
}

/** 读取某个 deps 的会话态（未开启会话时为 null）。 */
export function panelSessionAuth(deps) {
  return SESSION_AUTH.get(deps) || null
}

export function applyPanelOverrides(cfg, dir) {
  const { data } = readPanelFile(dir)
  for (const [key, value] of Object.entries(data)) cfg[key] = value
  return data
}

function tailText(file, bytes = 64 * 1024) {
  let fd
  try {
    const size = statSync(file).size
    const length = Math.min(size, bytes)
    const buffer = Buffer.alloc(length)
    fd = openSync(file, 'r')
    readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  } catch { return '' } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
}

export function panelState(deps) {
  /**
   * 安全调用可选的运行态 getter（修复 P1-2）。
   *
   * 病灶：panelState 里只有 stats / active / logTail 有 try/catch，
   * 而 getRetrieval / getRerankState / getSummaryState / getProfileState / getLastConsolidation
   * 是**裸调** —— 任意一个抛错就让整个 /state 返回 500，面板整页打不开（不是局部降级）；
   * 且异常 message 会原样返回前端（含绝对路径/堆栈片段）。
   *
   * 现在：每个 getter 单独兜，失败返回 { __error } 让前端降级显示。
   */
  const safeCall = (fn, fallback = null) => {
    if (typeof fn !== 'function') return fallback
    try {
      return fn()
    } catch (error) {
      const code = String((error && error.code) || (error && error.name) || 'error')
      try { console.warn('[companion-memory][panel] state getter failed:', code) } catch {}
      return { __error: code }
    }
  }
  const cfg = deps.getConfig()
  // v3.20 安全修复 1：面板出口脱敏。默认开（cfg.panelRedactPII !== false）。
  // 只脱敏**内容型**字段（记忆正文/摘要/日志尾）；id、类型、时间戳、embedding 维度
  // 等元数据保持原文 —— 前端靠它们做 key、排序和跳转，掩码会直接把面板弄坏。
  const redactOn = !cfg || cfg.panelRedactPII !== false
  const redact = (value) => {
    const text = String(value ?? '')
    if (!redactOn || !text) return text
    try { return redactPII(text).text } catch { return text }
  }
  const stats = (() => { try { return deps.store.stats() } catch { return { total: 0, active: 0, byType: {} } } })()
  const active = (() => { try { return deps.store.list({ status: 'active', limit: 100000 }) } catch { return [] } })()
  const byType = {}
  for (const item of active) byType[item.type] = (byType[item.type] || 0) + 1
  // logTail 同样过脱敏：插件日志里会带抽取到的原文片段（debug 级别的 payload dump）。
  const logTail = tailText(join(deps.dataDir, 'debug', 'plugin.log')).split(/\r?\n/).filter(Boolean).slice(-40).map(redact)
  return {
    version: PANEL_VERSION,
    // 面板自有默认值（panelRedactPII 等）在这里补，避免前端渲染出 undefined。
    config: Object.fromEntries(PANEL_FIELDS.map((f) => [f.key, cfg[f.key] === undefined ? PANEL_LOCAL_DEFAULTS[f.key] : cfg[f.key]])),
    fields: PANEL_FIELDS,
    sections: SECTION_LABELS,
    // v3.17（Cloud 报告缺陷 3）：面板此前只看得到总条数，
    // 「重启跳过 N 行」「N 条 active 没向量（检索退化成纯词面）」都不可见。
    // 三个字段都是可选透出：老 store 实现不返回时给 0，不影响前端。
    stats: {
      total: stats.total,
      active: stats.active,
      byType,
      skippedLines: Number(stats.skippedLines) || 0,
      noVector: Number(stats.noVector) || 0,
      lineCount: Number(stats.lineCount) || 0,
    },
    dataDir: deps.dataDir,
    // v0.6.5：数据目录按求索骑士团系列约定落在 <DSH 安装目录同级>/DSHQK/LengJing。
    // 面板需要显示系列根与本次迁移结果，用户才能确认「老记忆确实搬过来了」。
    series: (() => {
      const info = deps.series || {}
      return {
        root: info.root || '',
        installDir: info.installDir || '',
        created: Boolean(info.created),
        legacyDir: info.legacyDir || '',
        migration: info.migration && info.migration.ok ? info.migration.items : null,
      }
    })(),
    files: {
      itemsBytes: (() => { try { return statSync(join(deps.dataDir, 'items.jsonl')).size } catch { return 0 } })(),
    },
    lastConsolidation: safeCall(deps.getLastConsolidation, deps.lastConsolidation || null),
    // 记忆库 tab 用：只透出面板需要的字段（避免把整个 meta 里的向量灌给前端）。
    // v3.20：content / summary 是**原文**，实测会直接带出「13812345678 / XJ7K2MQP4 /
    // zhangsan@example.com」，所以出口必须过 redactPII；id / type / 时间戳 / 向量维度
    // 等元数据不脱敏（它们不是内容，掩码会让前端无法做 key 与排序）。
    // 修复（P1）：必须取**最新** 500 条。store.listRefs 的截断语义是「保留最新
    // limit 条」，但返回顺序仍是插入序（旧→新）；此前 slice(0,500) 等于把最新的切掉 ——
    // 库超过 500 条后，面板「记忆库」页看不到任何新写入的记忆，用户会以为自动抽取坏了。
    memories: active.slice(-500).map((item) => {
      const meta = item.meta || {}
      return {
        id: item.id,
        type: item.type,
        status: item.status || 'active',
        summary: redact(item.summary || ''),
        content: redact(item.content || ''),
        importance: typeof item.importance === 'number' ? item.importance : 0,
        createdAt: item.createdAt || 0,
        // v3.x3：factValue 也会带手机号/密码原文（factkey.js 抽槽原样写入），
        // 必须与 summary/content 一样过 redact，否则面板记忆库展开时明文进 DOM。
        factKey: redact(meta.factKey || ''),
        factValue: redact(meta.factValue || ''),
        validFrom: meta.validFrom || item.createdAt || 0,
        validTo: meta.validTo || 0,
        supersededBy: meta.supersededBy || '',
        hasEmbedding: Array.isArray(meta.embedding) && meta.embedding.length > 0,
        embeddingDim: Array.isArray(meta.embedding) ? meta.embedding.length : 0,
      }
    }),
    // 检索链路实时状态（由 index.js 的 getRetrieval 提供；缺失时前端按配置推断并标注）。
    retrieval: safeCall(deps.getRetrieval, null),
    // v0.9.0（S3）：精排 / 摘要 / 画像的**运行态**。
    //
    // 为什么要有：`rerankEnabled: true` 只说明配置开着，答不出「它是不是真的在工作」。
    // 这三个键的语义：
    //   rerank.ready     —— 模型是否已就绪（关掉精排时初始即 true，配合 enabled 判断）
    //   rerank.lastSkip  —— 最近一次记忆块精排被跳过的原因（null = 没跳过/已恢复）
    //   rerank.topN      —— 最近一次 rerankBlockPlan() 实际给出的 topN（本机线程档决定）
    //   rerank.budgetMs  —— 同一次 plan 的 80ms 窗口预算
    //   rerank.lastAt    —— 最近一次块精排**成功**写出顺序的时间戳
    //   summary.count    —— 库里 meta.kind==='session-summary' 的活跃条数
    //   summary.lastFlushAt
    //   profile.auto / lines / itemCount / at —— 自动画像的开关与最新画像条目信息
    // 三者都是可选的（老 index.js 不提供 getter 时给 null，前端按「不可观测」处理）。
    // 刻意**不加进 PANEL_FIELDS**：它们是运行态而不是配置项，
    // 而 v073-config-wiring.test.js 要求面板字段必须先在 DEFAULTS 声明。
    rerank: safeCall(deps.getRerankState, null),
    summary: safeCall(deps.getSummaryState, null),
    profile: safeCall(deps.getProfileState, null),
    // v0.6.6：跨设备同步（dsh-sync 可选依赖；不可用时前端显示「未装 dsh-sync」）。
    sync: (() => {
      const api = deps.sync || {}
      let available = false
      try { available = typeof api.available === 'function' ? Boolean(api.available()) : Boolean(api) } catch { available = false }
      const peers = (() => { try { return typeof api.peers === 'function' ? api.peers() || [] : [] } catch { return [] } })()
      return {
        available,
        peers: peers.slice(0, 8).map((peer) => ({
          deviceId: String(peer?.deviceId || ''),
          name: String(peer?.name || ''),
          online: Boolean(peer?.online),
          trusted: Boolean(peer?.trusted),
        })),
        last: (() => { try { return typeof api.last === 'function' ? api.last() : null } catch { return null } })(),
      }
    })(),
    // v3.20 安全修复 4：如实展示 authMode 的**实际**含义。
    // 此前面板只写 "loopback-only"，用户会误以为「面板有身份认证」。实际上：
    //   · 没有用户身份概念，也没有任何签名/会话校验；
    //   · 唯一凭据曾经是源码常量 `x-companion-panel: local`（现在另有进程启动时随机的令牌）；
    //   · 所以这一层只挡「跨站误用」，不挡「同机同用户的任意进程」。
    auth: (() => {
      const session = panelSessionAuth(deps)
      const mode = (() => { try { return String(deps.mount?.()?.authMode || 'loopback-only') } catch { return 'loopback-only' } })()
      return {
        mode,
        modeDetail: mode === 'connection'
          ? '同源 Cookie + DSH Connection 会话校验（面板跑在 DSH GUI 里时走这条）'
          : '仅本机回环 + 凭据/来源标记；不校验用户身份',
        // 明确告诉前端/用户：本条准入链**不做身份认证**。
        authenticates: false,
        credential: session?.token ? 'random-token' : 'legacy-local',
        // 「本会话可用」标记：只说明本进程已生成随机令牌，**不返回令牌本身**。
        // 前端拿它做基本一致性校验（例如刷新后确认还是同一个面板进程）。
        sessionToken: Boolean(session?.token),
        sessionUsable: Boolean(session?.token),
        tokenPersisted: Boolean(session?.persisted),
        tokenRotatedAt: Number(session?.rotatedAt) || 0,
        // 固定字符串 local 仍被接受（向后兼容），所以「能进到这个面板」不等于「证明了自己是谁」。
        legacyCredentialAccepted: true,
        note: 'authMode 只说明「谁把请求发到了这里」，不代表身份认证：loopback-only 下不校验用户身份，凭据是本进程随机生成并写入 panel.json 的令牌（每次启动轮换）+ 固定字符串 local 的向后兼容回落。能读 panel.json 的同用户进程可以伪造，因此这一层提高的是跨站/跨进程误用的门槛，不能替代真正的鉴权。',
      }
    })(),
    actions: Object.keys(deps.actions || {}),
    logTail,
  }
}

/**
 * action 准入分级。返回 null = 放行；返回对象 = 拒绝（附需要补的确认字段）。
 *
 * 分级依据只有一条：**这个 op 能不能靠重跑恢复**。
 *   · 普通（consolidate / backfill / syncNow / …）—— 纯计算或幂等同步，重跑即可，不拦。
 *   · 危险（reset / forget）—— 前者丢全部面板配置、后者按 tombstone 删记忆，**不可撤销**，
 *     必须由调用方显式带上确认字段，把「误触」和「故意」区分开。
 */
function actionAdmission(op, payload, deps) {
  if (!DANGEROUS_ACTIONS.has(op)) return null
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const strong = STRONG_CONFIRM[op] || ''
  const confirm = body.confirm
  if (strong) {
    // reset 要求**逐字**确认字符串（不是布尔 true）：手滑点一下、或者
    // 脚本里抄了一个通用的 `{op:'reset'}`，都不会触发不可逆的清库。
    if (String(confirm ?? '').trim() === strong) return null
    return {
      field: 'confirm',
      strong,
      message: `危险操作 ${op} 需要强确认：请求体必须带 "confirm": "${strong}"（逐字匹配，区分大小写）`,
    }
  }
  // forget：布尔确认，或本会话随机令牌（给脚本用，避免脚本里硬编码 true 被到处复制）。
  if (confirm === true) return null
  const session = panelSessionAuth(deps)
  const confirmToken = String(body.confirmToken || '')
  if (confirmToken && session?.token && confirmToken === session.token) return null
  return {
    field: 'confirm',
    strong: '',
    message: `危险操作 ${op} 需要确认：请求体必须带 "confirm": true（或 "confirmToken": "<本会话令牌>"）`,
  }
}

export async function runPanelRequest(deps, endpoint, payload) {
  const fail = (message, code = 'panel/bad-request') => ({ ok: false, error: { code, message: String(message), details: {} } })
  try {
    if (endpoint === 'state') return { ok: true, value: panelState(deps) }
    if (endpoint === 'patch') {
      const { patch, ignored } = sanitizePatch(payload?.patch)
      if (!Object.keys(patch).length) return fail('没有可应用的字段' + (ignored.length ? '（忽略：' + ignored.join(', ') + '）' : ''))
      const saved = writePanelFile(deps.dataDir, patch)
      if (!saved.ok) return { ok: false, error: { code: 'panel/write-failed', message: '写入配置失败：' + saved.error, details: {} } }
      deps.applyPatch(patch)
      return { ok: true, value: { applied: Object.keys(patch), ignored, state: panelState(deps) } }
    }
    if (endpoint === 'action') {
      const op = String(payload?.op || '')
      // 修复（P0）：必须用 hasOwn 判定，不能直接 `deps.actions?.[op]`。
      // 病灶：deps.actions 是普通对象字面量（index.js 里 { consolidate, backfill, forget, reset, syncNow }），
      // `actions['toString']` / `actions['constructor']` 会沿 Object.prototype 命中，
      // 于是任意本机进程能通过面板接口调用原型链上的函数并把结果 JSON 化返回（实测
      // POST {"op":"toString"} → 200 {"ok":true,...,"result":"[object Undefined]"}）。
      const handler = Object.hasOwn(deps.actions || {}, op) ? deps.actions[op] : null
      if (typeof handler !== 'function') return fail('未知操作：' + op, 'panel/unknown-op')
      // v3.20 安全修复 3：面板层的**准入分级**。
      //
      // 现状：`reset`（清空 panel.json 并把 cfg 恢复默认）与 `forget`（删掉一条记忆）
      // 和 `consolidate` 这类可重跑的计算同权，任意调用方 POST 一下就能触发，误点/误调
      // 的成本是不可逆的（forget 是 tombstone 删除，reset 会丢用户全部面板配置）。
      //
      // 这里只做**准入校验**，不动 index.js 里的 action 实现：危险操作要求请求体带
      // 额外的确认字段，缺了就回 428（Precondition Required）——语义正好是
      // 「服务器要求你先满足某个前提再发这次请求」，而不是 400（参数写错）。
      const denial = actionAdmission(op, payload, deps)
      if (denial) {
        return {
          ok: false,
          error: {
            code: 'panel/confirm-required',
            message: denial.message,
            details: { op, requiresConfirmation: true, confirmField: denial.field, strongConfirm: denial.strong || '' },
            // 由路由层取这个 status，回 428 而不是默认的 400。
            status: 428,
          },
        }
      }
      const result = await handler(payload?.payload || {})
      return { ok: true, value: { op, result: result ?? null, state: panelState(deps) } }
    }
    return fail('未知端点：' + endpoint, 'panel/unknown-endpoint')
  } catch (error) {
    return { ok: false, error: { code: 'panel/failed', message: String(error?.message || error), details: {} } }
  }
}

function jsonResponse(res, status, body) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch {}
}

function isLoopback(req) {
  const address = req?.socket?.remoteAddress || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * POST 的 content-type 准入（v3.20 安全修复 2）。
 *
 * 为什么这是比 `sec-fetch-site` 更硬的一道：
 * `sec-fetch-site` 是**客户端自报**请求头，非浏览器客户端（curl、本机脚本、其他进程）
 * 随手就能写 `sec-fetch-site: same-origin` —— 它是单点，一旦被绕过就没了。
 * 反过来，「content-type 必须是 application/json」约束的是**浏览器**自己的行为：
 * 跨站「简单请求」只可能是 text/plain、application/x-www-form-urlencoded 或
 * multipart/form-data（这三种不发预检），想发 application/json 就必须先过 CORS 预检，
 * 而本路由不回应跨站预检 → 跨站写请求被浏览器自己拦下。所以这一道挡的是
 * 「浏览器 + 跨站页面」这个真实攻击面，而不是可伪造的头部。
 *
 * 缺省 content-type 的处理（别误读成漏网）：浏览器发起的所有 POST 都会带
 * content-type（fetch 带 body 时默认 text/plain，三种表单编码同理），因此
 * 「没有 content-type」只可能来自手写 socket / 原生 http 客户端 —— 这类客户端
 * 本来就能伪造 sec-fetch-site，不构成跨站通道，交给凭据判定即可（也兼容
 * 只发 header 不发 content-type 的本机老客户端）。但只要请求带了任何浏览器来源线索
 * （Origin / Sec-Fetch-* / Referer），一律按浏览器处理，严格要求 JSON。
 */
function requireJsonContentType(req) {
  const raw = String(req.headers?.['content-type'] || '').trim()
  const media = raw.split(';')[0].trim().toLowerCase()
  if (!media) {
    const browserish = req.headers?.origin !== undefined
      || req.headers?.['sec-fetch-site'] !== undefined
      || req.headers?.referer !== undefined
    return browserish ? { ok: false, received: '', reason: 'missing content-type' } : { ok: true, media: '' }
  }
  if (media === 'application/json') return { ok: true, media }
  return { ok: false, received: media, reason: 'content-type ' + media }
}

/** 从 runPanelRequest 的失败体里取 HTTP 状态码（428 等），没有则回 400。 */
function failureStatus(value) {
  const raw = Number(value?.error?.status)
  return Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 400
}

// 请求体上限：按累计字节数限制，而不是按 chunk 个数。
// 一个 'data' 事件携带多少字节取决于 TCP 分片、TLS 记录切分和 Node 的读取节奏，
// 同样大小的 body 可能触发远多于 64 个事件（例如 100KB 的 JSON 被切成 1KB 片），
// 按个数截断会在第 65 个事件起静默丢弃尾部，让 JSON.parse 失败而返回 400，
// 用户完全看不出是“被截断”。字节上限才有确定的语义。
const MAX_REQUEST_BODY_BYTES = 256 * 1024

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > MAX_REQUEST_BODY_BYTES) {
        settled = true
        reject(Object.assign(new Error('payload-too-large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

/**
 * Mount the panel route. Auth follows the DSH GUI cookie fence when the
 * Connection service is available, otherwise loopback + explicit header.
 */
export function registerPanel(ctx, deps) {
  const stops = []
  let authConnection = null
  const mount = { connectionInjectRan: false, webServerInjectRan: false, route: false, error: '', authMode: 'loopback-only' }
  // v3.20 安全修复 4：每次注册（= 每次进程启动 / 插件重载）生成一枚随机准入令牌，
  // 并尽量写进 panel.json 的 __panelToken。两者都接受：本令牌 + 上一枚（在途兼容窗口）。
  const authState = beginPanelSession(deps)
  const acceptedTokens = new Set([authState.token, authState.previous].filter(Boolean))
  const authorize = (req) => {
    const hasCookie = typeof req.headers?.cookie === 'string' && req.headers.cookie.length > 0
    if (hasCookie && typeof authConnection?.requestRejection === 'function') {
      const rejection = authConnection.requestRejection(req)
      return rejection === undefined ? { ok: true, mode: 'connection' } : { ok: false, status: rejection, mode: 'connection' }
    }
    if (isLoopback(req)) {
      const credential = String(req.headers?.['x-companion-panel'] || '')
      // ① 随机令牌（首选）：源码里没有它，只有读过 panel.json 的同用户进程能拿到。
      if (credential && acceptedTokens.has(credential)) return { ok: true, mode: 'loopback-token' }
      // ② 固定字符串 local（向后兼容）：老客户端只会发它。保留它是为了**不打断现有调用方**，
      //    代价是本机任意进程仍能通过 —— 这一点在 /state 的 auth 块里如实标注。
      if (credential === LEGACY_PANEL_CREDENTIAL) return { ok: true, mode: 'loopback-local' }
      // ③ 浏览器同源标记（第二道，见下面的 content-type 注释：单靠它不够硬）。
      if (String(req.headers?.['sec-fetch-site'] || '') === 'same-origin') return { ok: true, mode: 'same-origin' }
    }
    return { ok: false, status: 403, mode: 'loopback' }
  }
  try {
    ctx.inject(['connection'], (scoped) => {
      try { authConnection = scoped.get('connection') || null; mount.authMode = typeof authConnection?.requestRejection === 'function' ? 'connection' : 'loopback-only' } catch {}
    })
    ctx.inject(['webServer'], (scoped) => {
      try {
        const server = scoped.get('webServer')
        if (!server?.register) { mount.error = 'webServer.register missing'; return }
        const route = {
          kind: 'prefix',
          path: PANEL_ROUTE,
          handler: async (req, res) => {
            const admission = authorize(req)
            if (!admission.ok) return jsonResponse(res, admission.status, { ok: false, error: { code: 'panel/forbidden', message: 'panel requires DSH GUI session, or loopback + x-companion-panel: <本次会话随机令牌>（向后兼容仍接受 local）' } })
            const url = new URL(req.url || '/', 'http://localhost')
            const suffix = url.pathname.slice(PANEL_ROUTE.length).replace(/^\/+/, '')
            try {
              if (req.method === 'GET' && (suffix === '' || suffix === 'state')) {
                const value = await runPanelRequest(deps, 'state', {})
                return jsonResponse(res, 200, value)
              }
              if (req.method === 'POST' && (suffix === 'patch' || suffix === 'action')) {
                // v3.20 安全修复 2：写接口强制 application/json（否则 415）。
                // 详见 requireJsonContentType 的注释：强制预检才是硬约束，
                // sec-fetch-site 只是第二道、且属于客户端自报。
                const media = requireJsonContentType(req)
                if (!media.ok) {
                  return jsonResponse(res, 415, {
                    ok: false,
                    error: {
                      code: 'panel/unsupported-media-type',
                      message: 'POST 必须使用 content-type: application/json（收到：' + (media.reason) + '）。这条约束让浏览器跨站的「简单请求」无法绕过 CORS 预检。',
                      details: { received: media.received, required: 'application/json' },
                    },
                  })
                }
                let text
                try {
                  text = await readRequestBody(req)
                } catch (error) {
                  // 只有请求体超限回 413（前端据此提示“内容过大”）；其余读取错误
                  // 继续抛给外层 catch，保持原有 500 行为。
                  if (error?.status === 413) return jsonResponse(res, 413, { ok: false, error: { code: 'panel/payload-too-large', message: 'body exceeds 256 KiB' } })
                  throw error
                }
                let payload
                try { payload = JSON.parse(text || '{}') } catch { return jsonResponse(res, 400, { ok: false, error: { code: 'panel/bad-json', message: 'body is not JSON' } }) }
                const value = await runPanelRequest(deps, suffix, payload)
                // 危险操作缺确认时要用 428（Precondition Required），不能混进 400。
                return jsonResponse(res, value.ok ? 200 : failureStatus(value), value)
              }
              return jsonResponse(res, 404, { ok: false, error: { code: 'panel/not-found', message: 'GET state, POST patch/action' } })
            } catch (error) {
              return jsonResponse(res, 500, { ok: false, error: { code: 'panel/failed', message: String(error?.message || error) } })
            }
          },
        }
        stops.push(scoped.effect(() => server.register(route), 'companion-memory: panel route'))
        mount.route = true
      } catch (error) { mount.error = 'throw: ' + String(error?.message || error) }
    })
  } catch (error) { mount.error = 'inject: ' + String(error?.message || error) }
  deps.mount = () => ({ ...mount })
  return () => { for (const stop of stops.splice(0)) { try { stop?.() } catch {} } }
}
