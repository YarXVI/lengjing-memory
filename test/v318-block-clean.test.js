
import test from "node:test";
import assert from "node:assert/strict";

// ───────────────── v3.18：块内清洗（问题明确不存在的元素） ─────────────────

test('v3.18 块内清洗: 零重合 + 不含问题实体 + 非版本链 → 删除', async () => {
  const { pruneIrrelevantRows } = await import("../src/context.js");
  const focus = "咪咪今天称了多少斤";
  const knownEntities = ["咪咪", "小柯"];
  const items = [
    { id: "a", summary: "咪咪今天称了八斤半", content: "" },          // 有实体 → 留
    { id: "b", summary: "今天称了八斤半，小柯说刚好", content: "" },    // 有实体 → 留
    { id: "c", summary: "明天下雨记得带伞", content: "" },             // 零重合无实体 → 删
  ];
  const kept = pruneIrrelevantRows(items, focus, { knownEntities });
  assert.deepEqual(kept.map((x) => x.id), ["a", "b"]);
});

test('v3.18 块内清洗: 版本链行必须保留（问「原来」时要靠它）', async () => {
  const { pruneIrrelevantRows } = await import("../src/context.js");
  const focus = "咪咪今天称了多少斤";
  const items = [
    { id: "old", summary: "以前是九斤二", content: "", meta: { oldValue: "九斤二" } },
    { id: "corr", summary: "上次说错了", content: "", meta: { correction: true } },
    { id: "noise", summary: "明天下雨记得带伞", content: "" },
  ];
  const kept = pruneIrrelevantRows(items, focus, { knownEntities: ["咪咪"] });
  assert.ok(kept.some((x) => x.id === "old"), "旧值行不该被清洗掉");
  assert.ok(kept.some((x) => x.id === "corr"), "更正行不该被清洗掉");
  assert.ok(!kept.some((x) => x.id === "noise"), "噪声行应被删除");
});

test('v3.18 块内清洗: 问题没点名任何已知实体时完全不动（没有判据就不删）', async () => {
  const { pruneIrrelevantRows } = await import("../src/context.js");
  const items = [
    { id: "a", summary: "随便一条", content: "" },
    { id: "b", summary: "另一条", content: "" },
  ];
  const kept = pruneIrrelevantRows(items, "完全不相干的问题", { knownEntities: ["咪咪"] });
  assert.equal(kept.length, 2, "没有可用实体判据时必须原样返回");
});

test('v3.18 块内清洗: blockClean 默认开启（全量实测无损，用户决定默认开）', async () => {
  const fs = await import("node:fs");
  const raw = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  // 默认值在 DEFAULTS 里声明为 'on'；调用点的 falsy 兜底也必须落在 'on' 上。
  //
  // 2026-11-28 修正：原先调用点写的是 `|| 'off'`，与 DEFAULTS 的 'on' **方向相反** ——
  // 配置文件里把该键写成空串/删掉键（falsy）时会静默关闭块内清洗，而清洗是无损省 token 的优化。
  // 已把调用点兜底改为 'on'，本断言随之更新。行为上的要求是「配置缺失时仍开启」。
  assert.ok(raw.includes("blockClean: 'on'"), "blockClean 默认应声明为 on");
  assert.ok(raw.includes("String(cfg.blockClean || 'on') !== 'off'"), "调用点的 falsy 兜底应落在 on（与 DEFAULTS 一致）");
});
