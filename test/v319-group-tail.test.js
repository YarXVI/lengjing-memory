import test from "node:test";
import assert from "node:assert/strict";
import { groupTailByEntity } from "../src/context.js";

// ───────── v3.19（方向 A）：尾部按实体聚拢 ─────────
const line = (i, text) => `- 09-0${i % 9 + 1} ${text}`;

function makeBlock() {
  const rows = [];
  // 前 20 行：前部不动（证据高地）
  for (let i = 0; i < 20; i++) rows.push(line(i, (i % 2 ? "咪咪" : "阿雪") + " 的第 " + i + " 条不同事实"));
  // 尾部：同一实体分散
  rows.push(line(1, "阿雪借了一百二交水电"));
  rows.push(line(2, "咪咪今天八斤半"));
  rows.push(line(3, "张姐把名字挪回夜班"));
  rows.push(line(4, "阿雪说月底前还"));
  rows.push(line(5, "咪咪不喝碗里的水"));
  rows.push(line(6, "张姐批的半天补休"));
  rows.push(line(7, "阿雪带桂花味的东西回来"));
  return rows;
}

test("v3.19 尾部聚拢: 前 N 行一字不动", () => {
  const rows = makeBlock();
  const out = groupTailByEntity(rows, { headKeep: 20, minFreq: 3 });
  assert.deepEqual(out.slice(0, 20), rows.slice(0, 20), "前 20 行必须原样保留");
});

test("v3.19 尾部聚拢: 同一实体的尾部行被聚到一起", () => {
  const rows = makeBlock();
  // minFreq=2：尾部阿雪3行、咪咪2行、张姐2行，三者都该成组
  const out = groupTailByEntity(rows, { headKeep: 20, minFreq: 2 });
  // 只看尾部（前 20 行本来就有同名实体，会把跨度撑大，不能算）
  const tail = out.slice(20);
  const positions = (name) => tail.map((l, i) => (l.includes(name) ? i : -1)).filter((i) => i >= 0);
  // 尾部行数：阿雪 3 行、咪咪 2 行、张姐 2 行
  for (const [name, expect] of [["阿雪", 3], ["咪咪", 2], ["张姐", 2]]) {
    const ps = positions(name);
    assert.equal(ps.length, expect, name + " 在尾部应有 " + expect + " 行，实际 " + ps.length);
    const span = ps[ps.length - 1] - ps[0];
    // 聚拢后同实体的行应是连续的（跨度 = 行数 - 1）
    assert.equal(span, expect - 1, name + " 的尾部行没有聚拢，跨度 " + span);
  }
});

test("v3.19 尾部聚拢: 行数不变、无丢行", () => {
  const rows = makeBlock();
  const out = groupTailByEntity(rows, { headKeep: 20, minFreq: 3 });
  assert.equal(out.length, rows.length, "重排不能丢行");
  assert.deepEqual(out.slice().sort(), rows.slice().sort(), "行内容应完全一致");
});

test("v3.19 尾部聚拢: 短块/实体不足时原样返回", () => {
  const short = [line(1, "随便一条"), line(2, "另一条")];
  assert.deepEqual(groupTailByEntity(short, { headKeep: 20 }), short, "块太短不该动");
  const noEnt = [line(1, "甲乙丙丁"), line(2, "戊己庚辛"), line(3, "子丑寅卯")];
  for (let i = 0; i < 20; i++) noEnt.push(line(i, "不同的内容 " + i));
  assert.equal(groupTailByEntity(noEnt, { headKeep: 20 }).length, noEnt.length);
});