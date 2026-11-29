# NOTICE — 第三方组件与许可

本插件（dsh-plugin-companion-memory）内置或按需下载以下第三方组件。发布与再分发时请保留本文件。

## 1. 内置嵌入模型

| 项 | 内容 |
|---|---|
| 模型 | **BAAI/bge-small-zh-v1.5**（4 层 BERT，hidden 512，词表 21128，CLS pooling） |
| 上游 | https://huggingface.co/BAAI/bge-small-zh-v1.5 |
| 上游许可 | **MIT**（已通过 HF API 核实：`cardData.license = "mit"`，`gated = false`） |
| 本插件使用的文件 | `models/bge-small-zh-v1.5/onnx/model_int8.onnx`（int8 量化）、`tokenizer.json`、`config.json` |
| ONNX 转换来源 | **Xenova/bge-small-zh-v1.5**（https://huggingface.co/Xenova/bge-small-zh-v1.5） |
| 转换仓库许可 | ⚠️ 该转换仓库**未在模型卡中声明 license 字段**（HF API 返回空）。其权重派生自 BAAI 的 MIT 许可模型，转换本身是格式转换（Optimum/ONNX 导出），按惯例沿用上游许可。**再分发前建议**：① 保留 BAAI 版权声明与 MIT 许可全文；② 若合规要求严格，可自行用 `optimum-cli export onnx` 从 BAAI 原始权重重新导出，彻底规避转换仓库的许可不确定性。 |

MIT 许可要求：保留版权声明与许可声明。BAAI 模型卡版权声明归属北京智源人工智能研究院（BAAI）。

## 2. 内置推理运行时

| 项 | 内容 |
|---|---|
| 组件 | **onnxruntime-web 1.31.1**（裁剪版：`ort.node.min.mjs`、`ort-wasm-simd-threaded.mjs`、`ort-wasm-simd-threaded.wasm`、`onnxruntime-common`） |
| 上游 | https://github.com/microsoft/onnxruntime |
| 许可 | **MIT**（npm 包 `license = "MIT"`，已核实） |
| 修改说明 | 本插件对 `ort.node.min.mjs` 做了一处**最小改动**：把裸模块说明符 `"onnxruntime-common"` 替换为相对路径 `"./common/dist/esm/index.js"`，以便在插件目录内自包含加载（不依赖 node_modules 解析）。逻辑未改动。 |
| 再分发 | 需附 Microsoft 的 MIT 许可全文。 |

## 3. 运行时下载来源（轻量包）

轻量包首次使用时从以下公共镜像下载，均按 sha256 校验：

| 文件 | 来源 | sha256 |
|---|---|---|
| `tokenizer.json` | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/tokenizer.json` | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |
| `config.json` | 同上 `/config.json` | `d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f` |
| `onnx/model_int8.onnx` | 同上 `/onnx/model_int8.onnx` | `b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5` |
| `ort-wasm-simd-threaded.wasm` | `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm` | `4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d` |

镜像地址可通过配置项 `assetsModelBaseUrl` / `assetsRuntimeBaseUrl` 替换（例如内网镜像、ModelScope）。

**真实镜像验证（2026-11-07 实测）**：上述 4 个文件从 hf-mirror 与 jsDelivr 实际下载，**sha256 与大小全部一致**；
下载耗时：tokenizer 2.0s、config 2.0s、model 16.4s（23.9MB）、wasm 23.9s（14.8MB），合计约 44s。

## 4. 本插件自身

本插件代码（含 `src/`、`index.js`、`client.js`）遵循插件仓库自身许可；`client.js` 仅使用宿主提供的 React 与可选 `@deepseek-ai/dsh-client-ui-primitives`，未内联第三方 UI 代码。

## 5. 不包含的组件（可选、需用户自行确认）

- **cross-encoder 重排模型**（若启用）：另行下载，许可随所选模型（bge-reranker 系为 MIT，Qwen3-Reranker 为 Apache-2.0）；启用前请核对对应模型卡。
- **可选多语言/更强中文模型包**（jina-embeddings-v2-base-zh 等）：jina 模型权重许可与商用条款需单独核对，**不随本插件分发**。

## 6. 可选精排模型（默认关闭，用户开启时才下载）

`rerankEnabled` 默认 **false**，关闭时零开销（不加载模块、不探测资产）。

| 模型 | 许可 | 体积 | 10 对延迟(WASM) | 终验 40 题 | 用途 |
|---|---|---|---|---|---|
| **BAAI/bge-reranker-base**（默认） | **MIT** ✅ | 278.8MB | 226ms | 39/40 | 可随插件分发 |
| BAAI/bge-reranker-v2-m3 | Apache-2.0 ✅ | 570.7MB | 1106ms | 40/40 | 更准、更慢 |
| jinaai/jina-reranker-v2-base-multilingual | **CC-BY-NC-4.0 ❌ 非商用** | 279.6MB | 230ms | 40/40 | **不建议随产品分发** |

默认选 MIT 的 bge-reranker-base，就是为了让插件在商用/再分发场景下没有许可风险。
想换模型只需改 `src/assets.js` 的 `RERANK_MODEL` manifest（repo + 文件 + sha256），`src/rerank.js` 与模型无关。

另：**M01 这类多跳问题不用精排也能修**——把记忆块候选深度 `blockCandidates` 从 6 提到 10 即可（免费，38/40 → 39/40）。

## 7. NPU 增强的启用策略（重要）

**是否使用 NPU 增强由用户手动决定**，插件默认不接管 NPU：

| `embedPrefer` | 行为 | 默认 |
|---|---|---|
| `local` | **只用插件内置小模型**（bge-small-zh-v1.5，CPU/WASM）。**完全不探测、不预热、不占用 NPU**。 | ✅ 默认 |
| `npu` | 优先使用 NPU 检索槽位（memory/retrieve/vector 等）；槽位未就绪时先用内置小模型兜底并后台预热。 | 需手动开启 |
| `auto` | 有 NPU 检索槽位就用。 | 需手动开启 |

另外 `embedBaseUrl` + `embedModel` 手动配置的端点优先级最高，始终覆盖以上三档。
面板「降级链」会如实显示：默认档下 NPU 层标为 **「未启用」并置灰**，不会出现"待命/已就绪"的误导。
