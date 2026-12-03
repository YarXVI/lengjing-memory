# 评测适配器（Bench 2.2）

这两个文件把「棱镜」插件的原生流程接到评测程序上。
**评测方需要它们才能复现成绩** —— 之前漏提交，导致自建桥跑出 M01 15.8 / M02 9.8（我报 50.2 / 45.8）。

## 文件

| 文件 | 作用 |
|---|---|
| `bridge.mjs` | 常驻 Node 进程，JSON-lines 协议。加载插件 `apply()`，接收 ingest/retrieve/mark/rewind |
| `lengjing.py` | Python 侧的 System 实现（`LengJing` 类），驱动 bridge 子进程 |

## 启动

评测程序（`bench22/runner.py`）通过 `REGISTRY["lengjing"]` 实例化 `LengJing`，
它自己会拉起 `bridge.mjs`。只需让评测方能找到这两个文件：

```bash
export BENCH22_ADAPTER_DIR=/path/to/repo/adapters
export BRIDGE_PLUGIN=/path/to/repo/index.js
```

`lengjing.py` 里的默认路径是**相对本文件**的（`../plugin_base/index.js`），
所以只要仓库结构不变，两个环境变量都可以不设。

## 桥做了哪些非平凡的事

没有这些，插件拿到的记忆会严重残缺（这正是自建桥只得 15.8% 的原因）：

1. **模拟宿主生命周期**：发 `agent/created` 事件 + 提供 `systemPrompt.context()` 收集器，
   触发插件的记忆块渲染（`renderBlock`）。不这么做 = **完全没有长期记忆**。
2. **精排等待**：`BRIDGE_RERANK_WAIT_MS`（默认 1200ms）等异步精排算完；
   不等的话块里 80% 的行没有精排分。
3. **双检索通道**：插件原生的 `memory_search(k=10)` + `memory_get` 取全文，
   与记忆块并列注入（`【检索到的记忆】` / `【记忆全文】`）。
4. **原话通道**：`rawK` 直接回放历史原文（`raw_turns.jsonl`），补词面/向量都召不回的长尾证据。
5. **只读闸门**：retrieve 期间 `store.setReadOnly(true)`，保证规则 3（检索不得写盘）。
6. **逻辑时钟**：把 `Date.now()` 换成题目给定的时间，保证同题可复现。
7. **mark/rewind**：自然用记忆榜需要——文件级快照 + 原子还原 + 进程重启。

## 已知限制：画像成本归属

插件的画像生成是**唯一**走网关的调用（其余模型都是本地 ONNX）。
它在 **ingest 阶段**触发，而评测 runner 要到**第一次 retrieve 之前**才把
`gw.system` 设为 `<system>:<persona>:<split>`（`runner.py:125`）。

于是 **ingest 早期发生的画像调用**记在 `system="lengjing"`（runner 构造 Gateway 时的原值），
而 `runner.py:218` 按 `system == "lengjing:M01:dev"` 过滤时不包含它。

**实测影响（v918_m01）**：画像 27 次调用 / **¥0.2166 未计入 C**。
按 M01 的 C_ref=¥0.5806 算，这部分会让 S 偏高约 **0.49 分**。

本版已加 `setSystem` 命令：retrieve 之后发生的画像调用会正确归属。
但 **ingest 期的第一次画像** 仍无法修正（需要 runner 在构造 System 前就知道 persona）。

如果评测方希望把这笔成本算进去，最简单的做法是在统计 C 时把
`system == "<system>"`（不含 persona 后缀）的行一并计入。
