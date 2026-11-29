# 模型清单（Bench 2.2 参赛冻结版本 v0.9.7）

> 报名要求提交「冻结的 commit / tag、仓库地址、许可证和模型清单」。
> 仓库：https://github.com/YarXVI/lengjing-memory
> 冻结 tag：`v0.9.7-bench22`（commit `794f5e2bdc909fdcd44da50e9e107a8cbc93f25d`）
> 许可证：MIT

---

## 一、随仓库分发的代码（无模型权重）

仓库里**不含任何模型权重**，只有插件源码、内置的 onnxruntime-web JS 与测试。

## 二、运行期下载的模型与运行时

### 1. 本地向量嵌入（必需，默认启用）

| 项 | 值 |
|---|---|
| 模型 | `Xenova/bge-small-zh-v1.5`（int8 ONNX，512 维，CLS pooling） |
| 许可证 | MIT |
| 来源 | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5` |
| 体积 | 24.4 MB（3 个文件） |
| 用途 | 记忆检索的向量召回（词面 + 向量 RRF 融合），**不参与任何生成** |
| 缓存位置 | `<dataDir>/assets/models/bge-small-zh-v1.5/` |

文件明细（sha256 由 `src/assets.js` 的 `DEFAULT_MODEL` 校验）：

| 文件 | 字节 | sha256 |
|---|---:|---|
| `tokenizer.json` | 439,125 | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |
| `config.json` | 716 | `d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f` |
| `onnx/model_int8.onnx` | 23,903,394 | `b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5` |

### 2. onnxruntime-web 运行时（必需）

| 项 | 值 |
|---|---|
| 包 | `onnxruntime-web` 1.31.1 |
| 许可证 | MIT |
| 来源 | `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist` |
| 体积 | 14.8 MB（1 个 wasm；JS 已随仓库内置） |
| 文件 | `ort-wasm-simd-threaded.wasm`（sha256 `4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d`） |

### 3. 精排模型（可选，评测配置里启用）

| 项 | 值 |
|---|---|
| 模型 | `Xenova/bge-reranker-base`（int8 ONNX） |
| 许可证 | **MIT**（因此可随插件分发） |
| 来源 | `https://hf-mirror.com/Xenova/bge-reranker-base` |
| 体积 | 296.2 MB（2 个文件） |
| 用途 | 对检索候选做 cross-encoder 精排，只在 `rerankEnabled=true` 时加载 |
| 缓存位置 | 用户级共享目录 `<DSHQK>/assets/models/bge-reranker-base/`（多个数据目录共用一份） |

文件明细：

| 文件 | 字节 | sha256 |
|---|---:|---|
| `tokenizer.json` | 17,098,079 | `48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d41...`（完整值见 `src/assets.js`） |
| `onnx/model_int8.onnx` | 278,825,308 | `2059d8ef0b6e935b4845e11b38c9af9e9e2e7b91f6...`（完整值见 `src/assets.js`） |

## 三、通过评测网关调用的模型

| 用途 | 模型 | 说明 |
|---|---|---|
| 用户画像生成 | `deepseek-v4.1-flash` | 建库期每涨 300 条记忆条目重新生成一次；只读当时库内容（日期隔离）。**走评测网关**，不直连供应商 |

答题与判分模型由评测程序提供，插件不调用。

## 四、声明

1. **所有模型调用都走评测网关**（`OPENAI_BASE_URL`），插件内没有任何供应商密钥，也不直连任何供应商。
2. 本地模型（bge-small / bge-reranker）通过 onnxruntime-web 在本进程内推理，**不经过网络**；只有首次下载权重时会访问上面的镜像地址。
3. 许可证全部为 MIT，与仓库的 MIT 许可证兼容；第三方声明见 `THIRD-PARTY-LICENSES/`。
4. 仓库中**不含**任何针对 M01 / M02 人物的专用数据或提示词；测试夹具使用通用化的人名。
