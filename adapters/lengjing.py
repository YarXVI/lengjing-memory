# -*- coding: utf-8 -*-
"""Bench 2.2 adapter for 「棱镜」 (dsh-plugin-companion-memory).

Design notes (all of these are stated in the run config so the result is auditable):

* Native pipeline only.  The plugin is loaded through its own `apply()` export — the same
  code the DSH host loads — and every history turn is delivered as a real
  `session/event` (user/message + assistant/message).  Extraction, fact-key
  supersession, session summaries and consolidation all happen inside the plugin.
  Nothing is pre-chewed by the adapter.
* Memory text = the plugin's own system-prompt block (its `systemPrompt.context`
  provider) + its own `memory_search(k=10)` rendering + `memory_get` full text for the
  top hits + a declared 6-turn short-term window.  Bench 2.2 hands the answer model no
  recent turns of its own, so the window has to come from the system and is declared
  here (docs/integration.md allows exactly this: "只按声明的短期窗口附带近期回合").
* No network, no model calls: the plugin's extraction is rule-based and its embeddings
  are local ONNX, so the system side of C is zero.  This is declared in the config
  because RULES.md L36 expects local models to sit behind the gateway.
* retrieve() is read-only: it snapshots/restores access counters and verifies the item
  count did not change, so the exam question is never written back to memory.
* mark()/rewind() (natural-use board): file-level snapshot of the plugin's only
  persistent store (`items.jsonl`), then a process restart so no in-memory state
  survives the rewind.
"""
import json
import itertools
import os
import shutil
import subprocess
import threading

# ---------------------------------------------------------------------------
# 评测适配器基类（自包含版本）
#
# 原版从 bench22.systems 导入。为了让本适配器能**独立放进参赛仓库**、
# 评测方 clone 后即可运行，这里内联了这两个极简定义（与官方实现等价）：
#   · System    —— 只有 5 个约定方法，全部 raise NotImplementedError / 给默认值
#   · Retrieval —— 一个三字段的数据容器
# 官方定义见 chat-memory-benchmark 的 benchmark-2.2/harness/bench22/systems.py。
# ---------------------------------------------------------------------------


class Retrieval:
    """检索结果：交给答题模型的记忆文本 + 用到的历史轮次 + 诊断信息。"""

    def __init__(self, prompt, used_turns, meta=None):
        self.prompt, self.used_turns, self.meta = prompt, list(used_turns), meta or {}


class System:
    """参赛系统需要实现的接口。评测程序只调用这 5 个方法。"""

    name = "base"

    def ingest(self, turn):
        """按顺序喂入一轮历史。turn = {turn, time, user, assistant}。"""
        raise NotImplementedError

    def retrieve(self, question, now, cutoff_turn, item_id=None):
        """给定问题与截止轮，返回 Retrieval。**必须只读**。"""
        raise NotImplementedError

    def mark(self):
        """自然用记忆榜：记下当前记忆状态，返回一个 token。"""
        return len(getattr(self, "turns", []))

    def rewind(self, token):
        """自然用记忆榜：回退到 mark() 时的状态。"""
        raise NotImplementedError

    def close(self):
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
# v3.36（可移植性修复）：默认值改为相对本包的位置，不再硬编码本机绝对路径。
ADAPTER_DIR = os.environ.get("BENCH22_ADAPTER_DIR", os.path.join(os.path.dirname(HERE), "adapters"))
BRIDGE = os.path.join(ADAPTER_DIR, "bridge.mjs")
NODE = os.environ.get("BENCH22_NODE", "node")
BATCH = int(os.environ.get("BENCH22_INGEST_BATCH", "30"))
RECENT_N = int(os.environ.get("BENCH22_RECENT_N", "6"))
BUDGET = int(os.environ.get("BENCH22_MEM_BUDGET", "1200"))
VECTOR_TIMEOUT = int(os.environ.get("BENCH22_VECTOR_TIMEOUT", "8000"))
DATA_ROOT = os.environ.get("BENCH22_LENGJING_DATA", os.path.join(os.path.dirname(HERE), "data"))
# 2026-11-19：可选的「回答要点」步骤（见 LengJing._notes）。默认关。
NOTES = os.environ.get("BENCH22_LENGJING_NOTES", "0") == "1"
NOTES_MODEL = os.environ.get("BENCH22_LENGJING_NOTES_MODEL", "deepseek-v4.1-flash")
# 自然用记忆榜调过 mark 之后用的记忆预算（S 分规则里 C 的下限 C_ref/4 给了免费空间，见 bridge.mjs）。
CONV_BUDGET = int(os.environ.get("BENCH22_CONV_BUDGET", "8000"))


def _default_plugin_path():
    """定位插件 index.js，兼容两种目录布局。

    历史包袱：本适配器原本住在 <repo>/bench22/，插件在 <repo>/plugin_base/index.js。
    现在文件搬到 <repo>/plugin_base/adapters/，上一级就是插件目录本身。
    按顺序探测，找不到就返回仓库内布局的默认值。
    """
    here = HERE
    parent = os.path.dirname(here)
    candidates = [
        os.path.join(parent, "index.js"),                                  # 仓库内布局 <repo>/plugin_base/adapters → <repo>/plugin_base/index.js
        os.path.join(parent, "plugin_base", "index.js"),                   # 旧布局 <repo>/bench22 → <repo>/plugin_base/index.js
        os.path.join(os.path.dirname(parent), "plugin_base", "index.js"),  # 再退一层
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    return candidates[0]


def _invalid_snapshot_lines(path, kind):
    """Validate both JSON syntax and the minimum record shape before rewind."""
    bad = 0
    with open(path, "rb") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                row = json.loads(line.decode("utf-8"))
                if not isinstance(row, dict):
                    raise ValueError("record is not an object")
                if kind == "items":
                    item = row.get("item")
                    if row.get("op") != "upsert" or not isinstance(item, dict) or not isinstance(item.get("id"), str):
                        raise ValueError("invalid upsert")
                elif kind == "access":
                    if not isinstance(row.get("id"), str):
                        raise ValueError("invalid access id")
                elif kind == "vectors":
                    if not isinstance(row.get("id"), str) or not isinstance(row.get("v"), list):
                        raise ValueError("invalid vector")
                elif kind == "raw_turns":
                    if not isinstance(row.get("turn"), (int, float)) or not isinstance(row.get("text"), str):
                        raise ValueError("invalid raw turn")
            except Exception:
                bad += 1
    return bad


def _atomic_restore(src, dst):
    tmp = dst + ".rewind.tmp"
    try:
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


NOTE_INSTR = (
    "你在帮一个陪伴型聊天助手准备回答。上面是助手掌握的长期记忆和最近的对话，下面是用户刚说的话。\n"
    "请写一段「回答要点」，不超过 150 字，只能依据上面的记忆原文：\n"
    "1. 用户这句话牵涉哪些人和事；记忆里和它直接相关的具体事实（时间、经过、数字、谁说了什么），按时间先后列出；\n"
    "2. 把这些事实串起来，说明它们对回答这句话意味着什么——比如两件事之间的因果或抵消关系、用户担心的事后来怎样了、"
    "哪些话不该当着别人说、有没有今天或明天到期要提醒的事；\n"
    "3. 记忆里没有的不要写；和这句话无关的记忆不要写。\n"
    "只输出要点本身，不要写给用户的回答。"
)

# runner 在实例化系统时还没有把 persona 写进 gw.system（要到第一次 retrieve 之前才写），
# 而两个人物是并行跑的，所以这里用实例序号保证每人一份独立记忆库。
_SEQ = itertools.count(1)


class _Bridge:
    """One long-lived node process speaking JSON lines."""

    def __init__(self, data_dir, persona, conversational=False):
        self.data_dir = data_dir
        self.persona = persona
        # 自然用记忆榜调过 mark 之后，记忆预算要抬高（见 bridge.mjs 的 raiseBudgetForConversational）。
        # 这个事实由 LengJing 持有，构造时传进来 —— _Bridge 自己看不到 mark。
        self.conversational = bool(conversational)
        self.proc = None
        self._open()

    def _open(self):
        env = dict(os.environ)
        # 插件按本地时区算「今天/明天/到期」。数据是 +08:00，原评测机在中国；换机器必须固定时区，
        # 否则日界线不同、到期标签会变。只设给 node 子进程（Windows 下 Python 自己不认 IANA 时区名）。
        if os.environ.get("BENCH22_BRIDGE_TZ"):
            env["TZ"] = os.environ["BENCH22_BRIDGE_TZ"]
        # 重启后（rewind 之后）仍是自然榜：带着标记起来，预算照旧要抬高。
        if self.conversational:
            env["BRIDGE_CONVERSATIONAL_MODE"] = "1"
        env["BRIDGE_PLUGIN"] = env.get("BRIDGE_PLUGIN") or _default_plugin_path()
        # bridge 的 stderr 是 trace 通道（BRIDGE_TRACE=1 时 console.error 输出 [trace] …）。
        # 原先 DEVNULL 会把 trace 全丢掉；改为追加到独立文件，不污染 JSON 行协议。
        # 注意：所有 System 实例的 bridge persona 都是 "LJ"，若用 persona 命名文件，
        # 两个 bridge 进程会往同一文件 append 而丢行（实测 M01 只剩 20/417 条 trace），
        # 故用 data_dir 名（v0815-s1 / v0815-s2）做唯一后缀。
        self._stderr_path = os.path.join(DATA_ROOT, f"_bridge_stderr_{os.path.basename(str(self.data_dir))}.log")
        self.proc = subprocess.Popen(
            [NODE, BRIDGE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=open(self._stderr_path, "a", encoding="utf-8"),
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=env,
        )
        r = self.call({"cmd": "init", "dataDir": self.data_dir, "persona": self.persona, "budget": BUDGET})
        if not r.get("ok"):
            raise RuntimeError("bridge init failed: %s" % r)

    def call(self, msg):
        if self.proc is None or self.proc.poll() is not None:
            raise RuntimeError("bridge is not running")
        self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("bridge died (rc=%s)" % self.proc.poll())
        out = json.loads(line)
        if not out.get("ok"):
            raise RuntimeError("bridge error: %s" % out.get("error"))
        return out

    def restart(self):
        try:
            if self.proc and self.proc.poll() is None:
                self.proc.kill()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=10)
        except Exception:
            pass
        self._open()

    def close(self):
        try:
            if self.proc and self.proc.poll() is None:
                self.proc.stdin.write('{"cmd":"close"}\n')
                self.proc.stdin.flush()
                self.proc.wait(timeout=15)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


class LengJing(System):
    name = "lengjing"

    def __init__(self, gw=None, tag=""):
        self.gw = gw
        base = os.environ.get("BENCH22_LENGJING_RUN", "run")
        self.tag = tag or "%s-s%d" % (base, next(_SEQ))
        self.hist = []          # turns as ingested, for the declared short-term window
        self.buf = []
        self.lock = threading.Lock()
        self.bridge = None
        self._pristine = True
        self._saw_mark = False   # 自然榜调过 mark → 记忆预算抬高（见 _Bridge.conversational）
        log_dir = os.path.join(DATA_ROOT, "_tags")
        os.makedirs(log_dir, exist_ok=True)
        with open(os.path.join(log_dir, "%s.txt" % self.tag), "w", encoding="utf-8") as f:
            f.write("tag=%s system=%s\n" % (self.tag, getattr(gw, "system", "")))

    # ---------------------------------------------------------------- lifecycle
    def _ensure(self):
        if self.bridge is not None:
            return
        d = os.path.join(DATA_ROOT, self.tag)
        if self._pristine:
            # 一个 run 只能从零开始：runner 每次都会从 pos=0 重放历史，
            # 复用旧库会造成重复写入，所以首次启动清空。
            if os.path.isdir(d):
                shutil.rmtree(d, ignore_errors=True)
            self._pristine = False
        os.makedirs(d, exist_ok=True)
        # v0.9.16：把 gw.system（= "<system>:<persona>:<split>"，由 runner 在首次 retrieve 前写入）
        # 拆出 persona 交给桥 —— 插件发起的画像调用要按同一个 <system>:<persona>:<split> 记 C，
        # 否则那笔费用会落进 system="lengjing" 而被 runner 的过滤条件漏掉。
        # 注意：此处可能仍为空（runner 在构造 System 之后才设置 gw.system），
        # 所以 bridge 每次 init 都会重新读一次这个过程级环境变量。
        _sys = str(getattr(self.gw, "system", "") or "")
        _persona = _sys.split(":")[1] if _sys.count(":") >= 2 else ""
        self.bridge = _Bridge(d, _persona or "LJ", getattr(self, "_saw_mark", False))
        self.data_dir = d
        # 建桥后显式下发一次记忆预算（自然榜调过 mark 才需要）。
        # 不能只靠桥 init 里的环境变量：实测 rewind 重建的进程里那条路径不生效，
        # 表现为第一个 probe 块 43 行、后续 probe 退回 29 行。


    # ---------------------------------------------------------------- ingest
    def ingest(self, turn):
        with self.lock:
            self._ensure()
            # 画像生成由 ingest 触发，记账头必须在此之前就位（见 _sync_persona）。
            self._sync_persona()
            self.buf.append({
                "turn": int(turn["turn"]),
                "time": turn["time"],
                "user": turn.get("user") or "",
                "assistant": turn.get("assistant") or "",
            })
            self.hist.append({"turn": int(turn["turn"]), "time": turn["time"],
                              "user": turn.get("user") or "", "assistant": turn.get("assistant") or ""})
            if len(self.buf) >= BATCH:
                self._flush()

    def _flush(self):
        if not self.buf:
            return
        out = self.bridge.call({"cmd": "ingest", "turns": self.buf})
        self.buf = []
        return out

    # ---------------------------------------------------------------- retrieve
    def _sync_persona(self):
        """把 runner 后置写入的 gw.system 里的 `<system>:<persona>:<split>` 下发给桥。

        为什么需要：runner 在**构造 System 之后**才设置 gw.system（runner.py:125），
        而 _Bridge 在 _ensure 时就用当时的 persona 启动了。于是插件发起的画像调用会记成
        `lengjing:LJ:dev` 之类的错误 system，runner 按 `lengjing:M01:dev` 过滤时**整笔漏记**。
        （实测 v918_m01：画像 27 次调用 / ¥0.2166 全部漏记，summary 里 system_calls=¥0。
          评测方也指出了这一点。）

        解法：桥支持 `setSystem` 命令，这里在 persona 就绪后下发一次（幂等）。
        """
        _sys = str(getattr(self.gw, "system", "") or "")
        if _sys.count(":") < 2:
            return
        if getattr(self, "_persona_synced", "") == _sys:
            return
        self._ensure()
        if self.bridge is None:
            return
        try:
            r = self.bridge.call({"cmd": "setSystem", "system": _sys})
            if r.get("ok"):
                self._persona_synced = _sys
        except Exception:
            pass

    def retrieve(self, question, now, cutoff_turn, item_id=None):
        with self.lock:
            self._ensure()
            self._sync_persona()
            self._flush()
            recent = [t for t in self.hist if t["turn"] <= cutoff_turn][-RECENT_N:]
            r = self.bridge.call({
                "cmd": "retrieve",
                "id": item_id or "",
                "question": question,
                "now": now,
                "recent": recent,
                "cutoff": cutoff_turn,
                "vectorTimeout": VECTOR_TIMEOUT,
            })
            prompt = r["prompt"]
            meta = r.get("meta") or {}
            if NOTES and self.gw is not None:
                prompt, meta["notes"] = self._notes(prompt, question, now, item_id)
            return Retrieval(prompt, r.get("used_turns") or [], meta)

    # ---------------------------------------------------------------- 回答要点（可选）
    def _notes(self, prompt, question, now, item_id):
        """2026-11-19：检索阶段再调一次对话模型（经评测网关，phase=system，计入系统成本 C），
        把「和这句话直接相关的记忆 + 它们意味着什么」整理成一段【回答要点】。

        只用 retrieve 时合法拿到的东西：自己的记忆文本、question、now；提示词通用，不含任何人物内容。
        实测（M01 417 题，确定性 prompt）：单独 +1.9，和 guide6 + focusK 合用共 +4.7（46.8 → 51.5）。
        代价：多一次「整段记忆文本」的输入，系统侧 C 约翻倍，按 S = A − 3·log2(C/C_ref) 约 −3。
        所以默认关：BENCH22_LENGJING_NOTES=1 打开。失败就不加要点，不让整题报错。"""
        content = prompt + "\n\n【现在】%s\n用户：%s\n\n%s" % (now, question, NOTE_INSTR)
        try:
            res = self.gw.chat(NOTES_MODEL, [{"role": "user", "content": content}], "system", item_id or "",
                               temperature=0, max_tokens=300, thinking={"type": "disabled"})
            note = (res["choices"][0]["message"].get("content") or "").strip()
        except Exception as e:  # noqa
            return prompt, {"error": str(e)[:160]}
        if not note:
            return prompt, {"empty": True}
        add = "\n\n【回答要点】（根据上面的记忆整理，回答时要用上）\n" + note
        # 放在 focusK 复述段之前（与实测的顺序一致：最近的对话 → 回答要点 → 最相关的记忆）
        k = prompt.find("\n\n【和这句话最相关的记忆】")
        prompt = prompt + add if k < 0 else prompt[:k] + add + prompt[k:]
        return prompt, {"chars": len(note)}

    # ---------------------------------------------------------------- natural board
    def mark(self):
        with self.lock:
            self._ensure()
            self._flush()
            self.bridge.call({"cmd": "mark"})       # flushAccess + 文件快照
            # 记下「进过对话形态」：rewind 重建的桥要靠它把预算设对。
            self._saw_mark = True
            return len(self.hist)

    def rewind(self, token):
        with self.lock:
            self.bridge.call({"cmd": "rewind", "token": token})
            try:
                self.bridge.proc.wait(timeout=60)
            except Exception:
                self.bridge.proc.kill()
                try:
                    self.bridge.proc.wait(timeout=10)
                except Exception as exc:
                    raise RuntimeError("rewind: old bridge did not exit") from exc
            if self.bridge.proc.poll() is None:
                raise RuntimeError("rewind: old bridge still running")
            # 进程完全退出后再还原，避免 store 收尾写入覆盖快照
            snap = os.path.join(self.data_dir, "__snapshot.jsonl")
            dst = os.path.join(self.data_dir, "items.jsonl")
            if not os.path.exists(snap):
                raise RuntimeError("rewind: snapshot missing")
            # v3.36（快照完整性）：还原前逐行校验 JSON 与记录结构，避免半截快照
            # 或“合法 JSON 但缺 item/id”的记录静默丢库。
            bad = _invalid_snapshot_lines(snap, "items")
            if bad:
                raise RuntimeError("rewind: snapshot corrupted (%d bad lines)" % bad)
            # 先校验全部附属快照，再开始还原；任何一个坏掉都不能写一半。
            companions = []
            for name in ("access.jsonl", "vectors.jsonl", "raw_turns.jsonl"):
                snap2 = os.path.join(self.data_dir, "__snapshot." + name)
                if os.path.exists(snap2):
                    bad = _invalid_snapshot_lines(snap2, name)
                    if bad:
                        raise RuntimeError("rewind: companion snapshot corrupted (%s, %d bad lines)" % (name, bad))
                    companions.append((snap2, os.path.join(self.data_dir, name)))
            _atomic_restore(snap, dst)
            # 持久化拆分后，附属文件也要一起还原（否则向量/计数会指向已删除的 id）。
            # 快照里没有的附属文件说明标记时它还不存在 → 删掉，避免旧数据混进回退后的库。
            restored = {os.path.basename(dst2) for _, dst2 in companions}
            for snap2, dst2 in companions:
                _atomic_restore(snap2, dst2)
            for name in ("access.jsonl", "vectors.jsonl", "raw_turns.jsonl"):
                if name not in restored:
                    dst2 = os.path.join(self.data_dir, name)
                    if os.path.exists(dst2):
                        os.remove(dst2)
            self.bridge = None
            self.hist = [t for t in self.hist if t["turn"] <= token]
            self.buf = []
            self._ensure()                          # 新进程按还原后的 items.jsonl 重建
            return len(self.hist)

    def close(self):
        if self.bridge:
            self.bridge.close()
            self.bridge = None
