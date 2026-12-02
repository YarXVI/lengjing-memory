# 模型清单（Bench 2.2 参赛冻结版本 v0.9.15）

> 报名要求提交「冻结的 commit / tag、仓库地址、许可证和模型清单」。
> 仓库：https://github.com/YarXVI/lengjing-memory
> 冻结 tag：`v0.9.15-bench22`（commit `cdf0905d41e63c7b3cfc3d29e15946c50216309a`）
> 许可证：MIT

---

## 一、随仓库分发的代码与模型

仓库**包含全部必需的模型权重与运行时**，`git clone` 后**无需任何额外准备、无需联网**即可运行。
总工作区约 **322 MB**。

> 为什么破例把权重入库：评测要求「从干净检出运行，除计量网关外没有任何网络」。
> 模型不入库就必然下载失败，插件会静默退化为纯词面检索 ——
> 实测同一条评测链路：**有模型 A=49.49，无模型 A=0.00**（记忆 token 从 1,929,139 掉到 6,949）。

## 二、仓库内的模型与运行时

### 1. 本地向量嵌入（必需，默认启用）

| 项 | 值 |
|---|---|
| 模型 | `Xenova/bge-small-zh-v1.5`（int8 ONNX，512 维，CLS pooling） |
| 许可证 | MIT |
| 来源 | `https://hf-mirror.com/Xenova/bge-small-zh-v1.5` |
| 体积 | 23.22 MB（3 个文件） |
| 仓库路径 | `models/bge-small-zh-v1.5/` |
| 用途 | 记忆检索的向量召回（词面 + 向量 RRF 融合），**不参与任何生成** |

| 文件 | 字节 | sha256 |
|---|---:|---|
| `tokenizer.json` | 439,125 | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |
| `config.json` | 716 | `d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f` |
| `onnx/model_int8.onnx` | 23,903,394 | `b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5` |

### 2. 精排模型（必需，评测配置里启用）

| 项 | 值 |
|---|---|
| 模型 | `Xenova/bge-reranker-base`（int8 ONNX） |
| 许可证 | **MIT**（因此可随插件分发） |
| 来源 | `https://hf-mirror.com/Xenova/bge-reranker-base` |
| 体积 | 265.91 MB |
| 仓库路径 | `models/bge-reranker-base/` |
| 用途 | 对检索候选做 cross-encoder 精排，`rerankEnabled=true`（默认）时加载 |

**onnx 以 3 片形式入库**（单文件 265.91 MiB 超过 GitHub 单文件 100 MiB 硬限制）：

| 文件 | 字节 | sha256 |
|---|---:|---|
| `tokenizer.json` | 17,098,079 | `48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c` |
| `onnx/model_int8.onnx.part1` | 99,614,720 | 见下 |
| `onnx/model_int8.onnx.part2` | 99,614,720 | 见下 |
| `onnx/model_int8.onnx.part3` | 79,595,868 | 见下 |

三片合并后为 `onnx/model_int8.onnx`（278,825,308 字节），完整 sha256：

```
2059d8ef0b6e935b4845e11b38c9af9e9e2e7b91f69fc99efe03254e0a7da8d3
```

**运行时自动重组**：`src/assets.js` 的 `checkRerankModel` 检测到 onnx 缺失或大小不符时，
会按 `.partN` 顺序流式拼回（8 MiB 缓冲，不占 265 MB 内存），校验大小后原子 rename。
实测 514 ms，合并后 sha256 逐字节一致。之后走哈希缓存，无额外开销。
重组是**幂等**的（目标文件已存在且大小正确就零 IO），用户无需任何手工步骤。

### 3. onnxruntime-web 运行时（必需）

| 项 | 值 |
|---|---|
| 包 | `onnxruntime-web` 1.31.1 |
| 许可证 | MIT |
| 来源 | `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist` |
| 体积 | 14.16 MB（wasm）+ 0.23 MB（JS） |
| 仓库路径 | `runtime/ort/` |
| wasm 文件 | `ort-wasm-simd-threaded.wasm`（14,848,852 字节，sha256 `4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d`） |

## 三、通过评测网关调用的模型

| 用途 | 模型 | 说明 |
|---|---|---|
| 用户画像生成 | `deepseek-v4.1-flash` | 建库期每涨 300 条记忆条目重新生成一次；只读当时库内容（日期隔离）。**走评测网关**（`OPENAI_BASE_URL`），不直连供应商 |

答题与判分模型由评测程序提供，插件不调用。

## 四、声明

1. **所有生成类模型调用都走评测网关**（`OPENAI_BASE_URL`）——唯一一处是画像生成，
   插件内没有任何供应商密钥，也不直连任何供应商。
2. **本地模型（bge-small-zh-v1.5 / bge-reranker-base）在插件进程内用 onnxruntime-web 推理**，
   不经过网络、不调用任何外部服务。权重已随仓库分发，首次运行也不需要下载。
3. 许可证全部为 MIT，与仓库的 MIT 许可证兼容；第三方声明见 `THIRD-PARTY-LICENSES/`。
4. 仓库中**不含**任何针对 M01 / M02 人物的专用数据或提示词。
5. 除评测网关外，插件在运行期**不发起任何网络请求**（资产已内置，`assetsAutoDownload` 在评测配置下不触发）。
