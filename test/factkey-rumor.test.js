/**
 * factkey-rumor.test.js — v0.6.4：传闻/转述/假设句不进事实槽位。
 *
 * 背景：100 题抽考里 2 题（P14 隔壁铺子搬迁传闻）的原始转述被 factkey 误判成
 * 「居住地=河坊街」，新条目把旧转述标成 superseded，导致「是谁说的/有没有告示」永远查不到。
 * 这里用通用例句固定三类行为（与评测语料无关）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { inferFactKey } from "../src/factkey.js";

test("factkey: 传闻/假设句不进槽位", () => {
  const rumor = [
    "李楠午饭时说隔壁铺子可能要搬去河坊街，他也是听房东说的，没见他们贴通知。",
    "隔壁铺子可能要搬去河坊街。",
    "听说你要搬到北京了。",
    "假如我搬去成都，你会怎么安排？",
  ];
  for (const text of rumor) {
    assert.equal(inferFactKey(text), null, "传闻/假设不该进槽位: " + text);
  }
});

test("factkey: 正常居住地陈述仍然识别", () => {
  assert.deepEqual(inferFactKey("我住在杭州，工作在滨江。"), { key: "居住地", value: "杭州" });
  assert.deepEqual(inferFactKey("去年搬到苏州了。"), { key: "居住地", value: "苏州" });
  assert.deepEqual(inferFactKey("我妈住在绍兴。"), { key: "妈|居住地", value: "绍兴" });
});

test("factkey: 别人的状态不记进用户槽位", () => {
  assert.equal(inferFactKey("他说他要搬到南京去。"), null, "第三人称要去，不记用户居住地");
  assert.equal(inferFactKey("邻居上周搬去郊区了。"), null, "邻居的事不记用户居住地");
});

test("factkey: 句中出现的亲属仍能被识别为主语", () => {
  assert.equal(inferFactKey("我说我妈住在绍兴。")?.key, "妈|居住地");
});
