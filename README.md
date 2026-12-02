# dsh-plugin-companion-memory

DSH 陪伴型 agent 记忆系统 —— M2 + P3 + P4（会话摘要、分段预算、跨入口共享、可选向量检索）。

---

## 从干净检出运行（评测 / 新机器必读）

> **两个模型与运行时二进制全部已入库**（向量 23 MB + 精排 266 MB + wasm 14 MB，共约 322 MB），
> `git clone` 后**无需任何额外准备**即可运行 —— 精排模型以分片形式存放，首次使用时自动重组（见第 3 节）。

### 1. 已入库的部分（不用管）

| 内容 | 体积 | 路径 |
|---|---:|---|
| 嵌入模型 `bge-small-zh-v1.5` int8 ONNX | 23.2 MB | `models/bge-small-zh-v1.5/` |
| 精排模型 `bge-reranker-base` int8 ONNX | 265.9 MB | `models/bge-reranker-base/`（分片，见第 3 节） |
| onnxruntime wasm | 14.2 MB | `runtime/ort/ort-wasm-simd-threaded.wasm` |
| onnxruntime ESM 入口与 common | 0.23 MB | `runtime/ort/*.js`、`runtime/ort/common/` |

> 为什么破例入库：评测要求「从干净检出运行，除计量网关外没有任何网络」。
> 模型/wasm 不入库就必然下载失败，插件会**静默退化为纯词面检索**——
> 实测同一条评测链路：有模型 A=49.49，无模型 A=0.00。

### 2. 资产查找顺序（了解即可）

插件按下列顺序找嵌入模型与运行时，**命中第一个完整目录就停止**（不会重复下载）：

1. `<插件目录>/models/bge-small-zh-v1.5` + `<插件目录>/runtime/ort` ← **本仓库走这条**
2. `<插件目录>/assets/models/...` + `<插件目录>/assets/runtime/ort`
3. `<dataDir>/assets/models/...` + `<dataDir>/assets/runtime/ort`

只有全部落空且 `assetsAutoDownload !== false` 时才会尝试联网下载（默认镜像
`hf-mirror.com` / `cdn.jsdelivr.net`，可用 `assetsBaseUrl` / `assetsRuntimeBaseUrl` 覆盖）。
下载失败只记日志、不影响插件可用性，下次启动重试。

> 启动自举的时机：**插件加载后约 2 秒**主动检查一次，而不是等到第一次检索。
> 原因：懒加载路径（第一次检索 / 补向量）在若干场景下根本不会触发（库是空的、嵌入被关掉、
> 来源解析到 NPU），结果是「装了插件、模型一直没下，一直用纯词面检索却没有任何提示」。

<details>
<summary>离线机器 / 自定义镜像的下载地址（点击展开）</summary>

| 文件 | 体积 | 目标路径 | 下载地址 |
|---|---:|---|---|
| `onnx/model_int8.onnx` | 22.8 MB | `models/bge-small-zh-v1.5/onnx/model_int8.onnx` | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_int8.onnx` |
| `tokenizer.json` | 429 KB | `models/bge-small-zh-v1.5/tokenizer.json` | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/tokenizer.json` |
| `config.json` | 716 B | `models/bge-small-zh-v1.5/config.json` | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/config.json` |
| `ort-wasm-simd-threaded.wasm` | 14.2 MB | `runtime/ort/ort-wasm-simd-threaded.wasm` | `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm` |

</details>

### 3. 精排模型（已入库，以分片形式）

`rerankEnabled: true`（默认）时会用到 `bge-reranker-base`（MIT 许可，265.91 MiB）。

**它已入库**，但 onnx 超过 GitHub 单文件 100 MiB 硬限制，所以切成 3 片存放：

| 内容 | 体积 | 路径 |
|---|---:|---|
| tokenizer | 16.31 MiB | `models/bge-reranker-base/tokenizer.json` |
| onnx 分片 ×3 | 99.61 + 99.61 + 79.60 MiB | `models/bge-reranker-base/onnx/model_int8.onnx.part{1,2,3}` |

**无需任何手工步骤** —— 首次需要精排时，`src/assets.js` 会自动把分片流式拼回
`onnx/model_int8.onnx`（实测 514 ms，合并后 sha256 与原文件**逐字节一致**）。
之后走哈希缓存，无额外开销。

设计要点：重组是**幂等**的（目标文件已存在且大小正确就零 IO）和**原子**的
（先写 `.reassembling`，校验通过才 rename，断电不留半截文件）。

想完全避开精排就把 `rerankEnabled` 设 false（会退化为纯向量 + 词面排序）。

<details>
<summary>离线机器手工重建（一般用不到）</summary>

```bash
cd models/bge-reranker-base/onnx
cat model_int8.onnx.part1 model_int8.onnx.part2 model_int8.onnx.part3 > model_int8.onnx
# 校验：sha256 应为 2059d8ef0b6e935b4845e11b38c9af9e9e2e7b91f69fc99efe03254e0a7da8d3
```

</details>

### 4. 自检

```bash
node --test test/*.test.js      # 期望 726 pass / 3 skip / 0 fail（干净检出，含模型）
node test/client-smoke.mjs      # 期望 CLIENT_SMOKE_OK
```

实测（从 GitHub 重新 `git clone` 本 tag、无 `node_modules`）：

| 检查项 | 结果 |
|---|---|
| 嵌入模型 | dim 512，onnxruntime 1.31.1，model `bge-small-zh-v1.5-int8` |
| 精排模型 | 分片自动重组 514 ms，sha256 匹配，打分 2.542 / -10.185 / -10.107（排序正确） |
| 完整链路 | 8 轮 ingest → 9 条 items + 向量 → `memory_search` 命中原文 |
| 全量单测 | 729 项：**726 pass / 0 fail / 3 skip** |
| 前端冒烟 | `CLIENT_SMOKE_OK` |
| 工作区大小 | 322.05 MB（向量 23.22 + 精排 265.91 + wasm 14.16 MB） |

> 三个 skip 分别是：内置小模型建向量（干净检出未附带本地小模型）、
> padding 分档（需真实模型）、NPU 自动发现（本机无 NPU 槽位时跳过）。
> 它们**不依赖缺失的模型**，其余测试照常通过。

模型缺失时 `assets.test.js` 会 skip，其余测试照常通过 —— 但**功能是降级的**，别把测试全绿当成环境就绪。

## 现在能做什么

- 自动把用户消息里的"可记忆内容"用**中文规则表**抽取后写入本地 JSONL：不依赖任何大模型，零网络、零等待；
- 提供 **7 个工具**：memory_search / memory_get / memory_remember / memory_forget / memory_stats，
  外加跨设备同步的 memory_sync_status / memory_sync_now（注册点在 `index.js` 的 `registerTools`，全部无条件注册）。
  **没有 image_ocr** —— OCR 链已整体移除；
- 每个 agent 创建时，在系统提示词里注册一个"相关记忆块"（query 命中优先 + profile pin + 未完成承诺，
  **1200 token** 预算 = `DEFAULTS.memoryBudgetTokens`）；
- 同义词/查询改写检索、闲聊过滤、重复合并、跨类型 semantic/episodic 去重、承诺过期；
- 会话级摘要：攒够 N 条消息（或空闲）自动压成一条摘要，旧摘要继续折叠成阶段摘要（M2-A）；
- 记忆块四段分账：会话摘要 / 相关记忆 / 固定档案 / 未完成承诺，总额受 memoryBudgetTokens 约束（M2-B）；
- memory_search 支持 offset 分页（返回 nextOffset / hasMore），细节仍用 memory_get 取全文；
- 与 QQbot 共享同一套 store（P3）：群消息按 `group:<gid>` 隔离写入，DSH 与群聊都能读到
  `user:local` 的个人事实；细节见 P3-REPORT.md；
- 可选 embedding（P4）：配置端点后词面 + 向量混合检索，未配置/端点失败时自动退回纯词面；
  细节见 P4-REPORT.md；
- **P1 向量混合检索**：词面 + 本地嵌入 **RRF 融合 + MMR 去冗余 + 时间重排 + 弱证据弃答**；
  端点**自动从 dsh-npu 插件设置发现**（不写死 IP/端口/模型名），失败自动退回纯词面；详见 P1-REPORT.md；
- **P0 数据卫生**：启动清理占位噪声（历史 OCR 空结果仍被 `PLACEHOLDER_RE` 挡在向量召回之外，见
  `src/hybrid.js`）、访问计数合并落盘、死记录膨胀自动压缩；详见 P0-REPORT.md；
- **P2 状态层**：事实槽位（住址/手机号/密码/模型/端口/偏好…）更新时旧值自动 `superseded`（保留 validTo/supersededBy 可追溯），
  检索只回当前值；同值重复写入 NOOP；启动整理收敛历史脏数据 + 选择性遗忘老/低价值 episodic；详见 P2-REPORT.md；
- **显示名「棱镜」，求索骑士团系列插件**。数据默认在 **<DSH 安装目录同级>/DSHQK/LengJing**
  （本机即 `D:\DSHQK\LengJing`；可用 dataDir 覆盖）。首装时自动创建 DSHQK 文件夹；
  v0.6.5 之前的 `~/.dsh/companion-memory` 老库会在首次启动时**按 id 合并**迁入（旧目录保留作回滚，
  结果写在 `<dataDir>/migration.json`）。
- **跨设备同步（0.6.6）**：装 `dsh-sync` 并配对后，用 `memory_sync_status` / `memory_sync_now`
  或面板「跨设备同步」卡把记忆与对端合并。走 dsh-sync 的扩展通道（`ext.memory.info/pull/push`），
  **不新增同步集、不碰文件级同步**；规则是「按 id 差集 + updatedAt 取新」，遗忘状态一并传播，
  向量与本地访问计数不传。实测收敛后每次同步 0–40 ms（digest 相同直接跳过）。
- **检索与渲染（0.6.7）**：精排默认开启（`rerankEnabled: true`），精排候选池 **16 条**
  （`rerankPoolSize: 16`；48 只是 `rerankPoolOf` 里的内部兜底值，不是默认值 ——
  池 48 的「+9.2pt」是在精排只给前 10 条打分的 bug 下测的，修好后深池反而更差，见 `index.js` 的 `rerankPoolSize` 注释）；
  渲染时把与问句零字符重合的行沉底（只重排不删除，实测 33.8% 的渲染行是零重合噪声）；
  `denyGuard` 默认 strict：先给已知、再点缺口，禁止一句「没记清」覆盖整题。

## 目录

`src/` 下实际有 **31 个文件**（`ls src/` 或 `Get-ChildItem src` 可核对）；下面按职责列出全部文件，非 src 的目录/脚本另列。

- index.js：插件入口（name / inject / apply）
- src/datadir.js：求索骑士团数据根解析（安装目录探测、DSHQK/LengJing、首装创建、老库迁移与按 id 合并）
- src/sync.js：跨设备同步协议原语（id 差集、digest、字段裁剪、分块、LWW 合并）
- src/sync-service.js：把协议接到 dsh-sync 的 broker（ext.memory.info/pull/push）+ 客户端编排
- src/store.js：JSONL + 倒排索引的记忆库
- src/retrieve.js：同义扩展、打分、排序、MMR
- src/synonyms.js：同义词/关系概念表、查询改写
- src/extract.js：中文规则表抽取
- src/consolidate.js：闲聊过滤、去重合并、承诺过期
- ~~src/render.js~~ —— **该文件不存在**（`src/` 下没有 `render.js`）。「真实 per-agent 记忆选择（query/pin/commitment）」
  的等价逻辑已内联在 `index.js`（`index.js` 顶部 import 区注释原文：「src/ 下**没有** render.js —— selectDetailed /
  renderAgentMemory 的等价逻辑已内联在 index.js …… 这里不再有任何死引用」）。
- src/context.js：记忆块渲染、分段预算组装
- src/summary.js：会话摘要 / 阶段摘要（M2）
- src/embed.js：可选 embedding 客户端与余弦相似度（P4）
- src/npu-discovery.js：从 dsh-npu 插件设置自动发现嵌入端点（P1，不写死 IP/端口/模型名）
- src/assets.js：内置小模型/WASM 资产定位、sha256 校验、轻量包自动下载（T1）
- src/bert-tokenizer.js：纯 JS BERT WordPiece 分词（与 Python tokenizers 逐 id 一致）
- src/local-embed.js：WASM ONNX 本地嵌入（bge-small-zh，CPU，无外部依赖）
- src/factkey.js：事实槽位推断（P2：同槽位新值 supersede 旧值）
- src/hybrid.js：词面 + 向量混合检索（P1：RRF/MMR/时间重排/意图重排/弃答）
- src/tokenize.js：中英混合分词、归一化与 token 估算（context / extract 共用）
- src/clauses.js：通用文本切分与语义标注（长句拆分、相对时间解析）
- src/clause-index.js：长条目的子句切分（子句级检索的索引基础）
- src/clusters.js：事件簇只读聚合（「影子簇」，不落盘）
- src/facts.js：结构化事实抽取（要素级，v3.0）
- src/query-rewrite.js：多轮指代/省略改写（规则版，v0.9.0 P4）
- src/retrieval-cache.js：检索结果缓存（命中时链路约 630ms → 35ms）
- src/rerank.js：cross-encoder 精排（onnxruntime-web / WASM）
- src/rerank-tokenizer.js：重排模型用的 SentencePiece/Unigram 分词
- src/cpu-budget.js：按实际可用核决定 ONNX 线程数与精排深度（v0.8.5）
- src/pii.js：PII 类型化脱敏（进 LLM 前掩码，检索链路内部仍用原文，v0.9.0 P5）
- src/profile-gen.js：经评测网关生成结构化用户画像（v3.22）
- src/panel.js：面板 host 半边（`/plugins/dsh-plugin-companion-memory/panel` 路由、`panel.json` 持久化、面板字段定义）
- src/dedupe.js：检索时语义去重实现 —— ⚠️ **生产代码未 import（只有 `test/v324-dedupe.test.js` 引用），当前不生效**，
  详见 CHANGELOG「v3.25 · 二、语义去重」里的 v3.26 更正
- runtime/ort/：裁剪版 onnxruntime-web（完整包内含 wasm；轻量包首次下载）
- models/：内置嵌入模型（完整包内含；轻量包首次下载）
- scripts/pack.ps1：一键生成轻量/完整两个发布包
- LICENSE：MIT（对应 `package.json` 的 `"license": "MIT"`）
- NOTICE.md：第三方组件与许可说明（内置 bge-small-zh-v1.5 模型、onnxruntime-web 1.31.1 等）
- THIRD-PARTY-LICENSES/：第三方许可全文（`bge-small-zh-v1.5-MIT.txt`、`onnxruntime-MIT.txt`）
- ~~src/ocr.js + sidecar/：RapidOCR 兜底~~ —— OCR 链已整体移除，这两个路径在仓库里**已不存在**
- test/：`node:test` 用例 + 独立前端冒烟脚本 `test/client-smoke.mjs`（非 node:test，见「测试」章节）
- eval/：M0/M1 评测与长程压测

## 装进 DSH（M0 手动安装）

1. 把本目录链接/复制到 profile 插件目录：

    New-Item -ItemType Junction -Path C:\Users\shens\.dsh\profiles\desktop\plugins\dsh-plugin-companion-memory -Target D:\DeepSeek\工作区\companion-memory

2. profile 的 package.json 加依赖：

    "dsh-plugin-companion-memory": "link:./plugins/dsh-plugin-companion-memory"

3. profile 的 package.json 的 dsh.profile.bundles 末尾加：

    "dsh-plugin-companion-memory"

4. 重启 DSH（Host 插件需要重启，不是 HMR）。

5. 会话里让 agent 调用 memory_remember / memory_search 验证；插件日志看 DSH 启动日志。

## 配置

    - insert:
        - id: companion-memory
          name: dsh-plugin-companion-memory
          config:
            enabled: true
            dataDir: ""   # 留空 = <DSH 安装目录同级>/DSHQK/LengJing
            memoryBudgetTokens: 400
            autoIngest: true
            agentInstructions: true





            noiseFilter: true
            consolidateOnStart: true
            consolidateEvery: 200
            # P2 状态层：同事实槽位新值取代旧值；选择性遗忘老/低价值 episodic
            supersedeEnabled: true
            decayEnabled: true
            decayAfterDays: 180
            # 向量检索：默认开启；端点留空 = 自动从 dsh-npu 插件设置读取（IP/端口变了不用改配置）
            embedEnabled: true
            embedAutoDiscover: true
            # 语义来源分层：auto=有 NPU 检索槽位就增强，没有用内置小模型；local=始终本地
            embedPrefer: local   # local=只用内置小模型（默认，不占 NPU）；npu=优先 NPU；auto=有 NPU 就用
            localModelEnabled: true
            assetsAutoDownload: true
            # 弃答阈值（按来源标定）：NPU=0.44 / 本地小模型=0.53
            embedMinSim: 0.44
            embedMinSimLocal: 0.53
            embedBaseUrl: ''
            embedModel: ''
            # 弃答/时间重排阈值（按本机语料标定；换 embedding 模型需重标）
            embedMinSim: 0.44
            embedAbstainGap: 0.06
            embedLexMinConfidence: 0.2
            embedRecencyWeight: 0.15
            embedIntentRerank: true

## 前端面板（DSH 原版风格）

左侧栏「陪伴记忆」→ 面板。信息架构：**状态页**（6 张摘要卡 + 降级链可视化 + 检索链路实时状态）→ **记忆库**（只读浏览、类型/关键词过滤、展开看 factKey 与 P2 状态链）→ **操作页**（整理 / 重建向量 / 遗忘等改库操作）→ 配置分组（由 Host 的 `sections` 动态生成 4 组：基础 / 记忆与预算 / 检索 / 视觉与工具），共 7 个页签。

颜色/圆角/字体只用 DSH 设计令牌 var(--dsw-*, 兜底)，深色主题自动适配：36 个令牌、0 个裸颜色字面量（
node test/client-smoke.mjs 验证）。

## 交叉编码器精排（默认开启）

`DEFAULTS.rerankEnabled = true`（`index.js` 的 `DEFAULTS`）——**默认开启**；只有**显式**设 `rerankEnabled: false` 时才零开销
（不加载模块、不探测资产）。

开启后：

- 工具路径：先召回精排候选池 `rerankPoolSize = 16` 条再精排，取 `rerankTopN`（默认 10）；
- 记忆块路径：`topN = min(候选池, rerankBlockTopN)`，默认 `min(16, 8) = 8`；
- 模型：MIT 的 `bge-reranker-base`（`src/assets.js` 的 `RERANK_MODEL`，约 279MB，首次启用按 `assetsAutoDownload` 下载并 sha256 校验）；
- 40 题终验：不精排 38/40；加一跳上下文扩展后 **39/40（`src/assets.js` 注释）** 或 **40/40（`index.js` / `src/panel.js` 注释）** ——
  代码注释里这两处口径不一致，本文不裁断，引用时请以对应版本的实测报告为准；
- 模型缺失 / 加载失败 / 打分异常 / 超时 → 静默退回原排序，不影响可用性。

**超时口径（容易误读）**：`rerankTimeoutMs = 800` 只是**基准值，不是实际超时**。实际值由
`rerankTimeoutOf()` 算成 `max(800, ceil(pool / 10 * 800 * 1.6))`，默认池 16 → `ceil(1.6 * 1280) = 2048`，
所以**默认实际超时是 2048 ms**；把 `rerankTimeoutMs` 设成 100–2000 全部等价于 2048（面板提示同此口径）。
`evalDeterministic: true` 时返回 0，即不设超时。

## 发布包（轻量 / 完整）

    pwsh -File scripts/pack.ps1 -Version 0.9.1

> ⚠️ **`dist/` 里的产物是旧版本，需重新打包。** 现有两个 zip 都是 **2026-11-19 21:45** 生成的
> `0.1.0`（打开 zip 内根 `package.json` 可确认 `"version": "0.1.0"`），而当前源码版本是
> `package.json` 的 **0.9.1**。发布前请用 `-Version 0.9.1`（或直接对齐 `package.json`）重跑上面的命令。
> 注意 `scripts/pack.ps1:5` 的 `param([string]$Version = "0.1.0")` 默认值仍是旧的 `0.1.0`，
> 不传参就会再产出一份 0.1.0。

| 包 | 大小 | 首次使用 |
|---|---|---|
| `dist/dsh-plugin-companion-memory-lite-0.1.0.zip` | 421,898 字节 ≈ 0.40 MiB（旧产物） | 自动下载模型(23MB)+wasm(15MB) 到 `<dataDir>/assets`，sha256 校验；离线则退词面 |
| `dist/dsh-plugin-companion-memory-full-0.1.0.zip` | 18,349,248 字节 ≈ 17.5 MiB（旧产物） | 零联网，模型与运行时全部内置 |

包大小以**实测的 dist 文件**为准（上表为 2026-11-19 产物的实际字节数）；`scripts/pack.ps1` 头部注释里的
「lite 约 1MB / full 约 40MB」是旧估算，与本机实测不符。

包内容以 `package.json` 的 `files` 为准：`index.js`、`client.js`、`src/`、`runtime/`、`cordis.patch.yml`、
`README.md`、`NOTICE.md`、`LICENSE`、`THIRD-PARTY-LICENSES/`。本插件以 **MIT** 许可发布（根目录 `LICENSE`），
内置或按需下载的第三方组件许可见 `NOTICE.md` 与 `THIRD-PARTY-LICENSES/`。

检索能力自动分层：手动端点 > NPU 检索槽位（memory/retrieve/vector/embed，自动识别）> 内置小模型 > 纯词面。
只装记忆插件也有语义检索；装了 NPU 且有空闲/可加载的检索槽位时自动增强。详见 [T1-REPORT.md](T1-REPORT.md)。

## 测试

    cd companion-memory
    npm test            # = node --test test/*.test.js && node test/client-smoke.mjs
    npm run test:client # 只跑前端冒烟：node test/client-smoke.mjs

`npm test` 现在跑**两段**（见 `package.json` 的 `scripts.test`）：

1. `node --test test/*.test.js` —— 全部 `node:test` 用例；
2. `node test/client-smoke.mjs` —— **前端（`client.js` v2.1）冒烟脚本，不是 `node:test` 协议**：它用
   `node:assert/strict` 手写断言，失败即非 0 退出，覆盖模块契约、CSS 令牌审计（裸颜色必须为 0）、纯函数、
   真实渲染（内置迷你 React 运行时 mount → settle → click）与协议常量。它不接受 `--test-isolation` /
   `--test-concurrency` 这类 `node:test` 参数，只想跑它就 `npm run test:client`。

## 嵌入端点自动发现（P1）

不写死 `http://host:port/v1`。解析顺序（前一步失败才走下一步）：

1. 同进程 `webServer.getOrigin()` + `GET /plugins/dsh-npu/panel/state`：读运行中 dsh-npu 的实时设置
   （`status.front` / `config.apiUrl` / `config.slots`（`embed:true` 的槽位）/ `status.slots.ready`）；
2. 读 dsh-npu 配置文件 `$DSH_HOME/dsh-npu.json`（默认 `~/.dsh/dsh-npu.json`）派生；
3. 候选地址探测（主地址不通时换 127.0.0.1 / localhost / lanAddresses），用 `GET {base}/models` 校验。

结果缓存 30s；调用失败立即 invalidate 重查。嵌入槽位未就绪时，查询路径不阻塞（退词面），
后台用长超时预热（`embedWarmTimeoutMs`）并补齐历史记忆的向量（分批 32 条）。

说明（2026-11-13 更正，版本矩阵）：此前这里写过「`--test-isolation=none` 已废弃」——**那是错的**，
该参数在 Node 22/24/26 上都有效（`node --help` 明确列出 `--experimental-test-isolation`）。
真实情况是按环境分支：

| 环境 | 可用命令 | 已知现象 |
|---|---|---|
| 普通机器 / Node 24 | `npm test` = `node --test test/*.test.js && node test/client-smoke.mjs` | 全绿 |
| 沙箱内/受限 spawn / Node 26 | `node --test --test-isolation=none "test/*.test.js"` | 进程内跑，绕开子进程管道 EPERM |
| 任意环境（排查偶发红时） | `node --test --test-concurrency=1 test/*.test.js` | 串行，用于区分「测试隔离问题」与「真实回归」 |

上表后两行的 `--test-*` 参数只作用于 `npm test` 的**第一段**（`node --test`）；第二段 `test/client-smoke.mjs`
是独立脚本、不走 `node:test` 协议，单独跑用 `node test/client-smoke.mjs` 或 `npm run test:client`。

`node --test test/`（旧 npm test 写法）**在 Node 24 上会报 MODULE_NOT_FOUND**（目录入口解析失败），
在 Node 26 + 沙箱下会报 spawn EPERM。已改为 glob 写法，两种环境都不再踩这两个坑。

## 本地验证

    node eval/e2e-local.mjs --limit 10 --max-tokens 300

需要本地 27B llama-server 在 127.0.0.1:8281（配置见 eval/model-probe.md）。

## 状态

> **2026-11-07 变更**：LLM 抽取（Extractor / llmExtract*）已整体移除——抽取只用中文规则表，不依赖任何大模型、零网络请求、无 1–3s 等待。src/llm-extract.js 与相关配置项已删除；面板「检索与抽取」随之改名「检索」。

## 历史里程碑


M0 已完成：存储/检索/抽取/上下文块/工具/自动入库；59 项测试全绿；本地 27B（32K）三条件对照：无记忆 0/8、全量记忆 8/8（343 tok）、检索记忆 8/8（147 tok）。

真实 DSH headless 冒烟已通过：插件加载、5 个工具注册、agent scoped 记忆块、memory_remember -> memory_search 全链路工作（独立 cm-test profile，不影响桌面 GUI）。32K f16 复测可加载；18,206 token needle 正确，约 30K prompt 在内存压力下出现分页/失败。

工具 schema 裁剪已验证：companion preset 30 -> 12 个工具、5,799 -> 1,440 tokens，首步 input 7,030 -> 2,646，prefill 80.4s -> 41.6s，任务仍成功；web_search/web_fetch 保留。详见 TOOL-SCHEMA.md。

详见 [M0-REPORT.md](M0-REPORT.md) 与 [eval/model-probe.md](eval/model-probe.md)。

M1 已完成：规则表重写、LLM 抽取、同义检索、噪声过滤、consolidation、真实渲染预算、2000 轮压测、OCR 重试；112/112 测试通过。详见 [M1-REPORT.md](M1-REPORT.md) 与 [EVAL-REPORT.md](EVAL-REPORT.md)。

M1 冻结验证（v6）：规则 60%、云端 LLM 90%、本地 27B LLM 95% 召回；hybrid 是推荐部署方式。M2 方向：embedding 检索、压缩写放大、本地抽取延迟、桌面 DSH 实机。
