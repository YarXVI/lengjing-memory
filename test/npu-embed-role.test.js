import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createNpuEndpointResolver } from "../src/npu-discovery.js";

// v0.7.6 测试隔离（KIMI v0.7.5 体检 P1-2）：
// 面板请求在并行负载下偶发超时，resolveEmbedRole 会回退读真实 ~/.dsh/dsh-npu.json，
// 而实际机器上那份配置里有 memory 槽位 —— 于是本机真实配置决定了测试结果。
// 这里显式把 homeDir 指向空目录，并把 DSH_HOME 也指过去，切断真实配置回退。
const EMPTY_HOME = (() => {
  const dir = path.join(os.tmpdir(), 'cm-npu-test-empty-home');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
})();

// 双保险：即使被测代码用了 env.DSH_HOME 优先，也注入一个「任何路径都读不到」的 fsImpl，
// 这样「真实 dsh-npu.json 决定测试结果」这条路彻底断掉（不依赖环境变量是否被清理）。
const NO_CONFIG_FS = {
  readFile: async () => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err },
};
const isolatedOptions = (origin) => ({
  getWebServer: () => ({ getOrigin: () => origin }),
  homeDir: EMPTY_HOME,
  fsImpl: NO_CONFIG_FS,
});

function startPanel(handler) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/plugins/dsh-npu/panel/state") {
      res.end(JSON.stringify(handler(server.address().port)));
      return;
    }
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model" }] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => new Promise((done) => server.close(done)) }));
  });
}

function stateWith(port, slots, statusSlots = []) {
  return {
    ok: true,
    runningPort: port,
    config: {
      frontPort: port,
      bindHost: "127.0.0.1",
      backendPref: "llamacpp-cuda",
      lanNoAuth: true,
      slots,
    },
    status: { front: `http://127.0.0.1:${port}/v1`, slots: statusSlots },
    models: [{ name: "fake-model" }],
  };
}

test("npu-discovery: embed=true 的 memory 槽位被识别为嵌入目标", async () => {
  const panel = await startPanel((port) =>
    stateWith(port, [{ id: "memory-llamacpp-cuda", backend: "llamacpp-cuda", name: "memory", embed: true, enabled: true, model: "D:\\mods\\WeMM.gguf" }], [{ id: "memory-llamacpp-cuda", ready: true }]),
  );
  try {
    const resolver = createNpuEndpointResolver(isolatedOptions(`http://127.0.0.1:${panel.port}`));
    const role = await resolver.resolveEmbedRole();
    assert.ok(role, "应识别到嵌入槽位");
    assert.equal(role.source, "npu");
    assert.equal(role.role, "memory");
    assert.equal(role.ready, true);
    assert.equal(role.baseUrl, `http://127.0.0.1:${panel.port}/v1`);
  } finally {
    await panel.close();
  }
});

test("npu-discovery: 没有 embed 标志、但槽位名命中 retrieve/vector 时也自动识别", async () => {
  const panel = await startPanel((port) =>
    stateWith(port, [
      { id: "retrieve-llamacpp-cuda", backend: "llamacpp-cuda", name: "retrieve", embed: false, enabled: true, model: "D:\\mods\\bge.gguf" },
    ], [{ id: "retrieve-llamacpp-cuda", ready: false }]),
  );
  try {
    const resolver = createNpuEndpointResolver(isolatedOptions(`http://127.0.0.1:${panel.port}`));
    const role = await resolver.resolveEmbedRole();
    assert.ok(role, "名字命中 retrieve 也应识别");
    assert.equal(role.role, "retrieve");
    assert.equal(role.ready, false, "ready=false 要如实返回（上层决定预热）");
  } finally {
    await panel.close();
  }
});

test("npu-discovery: 只有 chat/translate 槽位时不误判为嵌入目标", async () => {
  const panel = await startPanel((port) =>
    stateWith(port, [
      { id: "chat-llamacpp-cuda", backend: "llamacpp-cuda", name: "chat", embed: false, enabled: true, model: "D:\\mods\\chat.gguf" },
      { id: "translate-llamacpp-cuda", backend: "llamacpp-cuda", name: "translate", embed: false, enabled: true, model: "D:\\mods\\mt.gguf" },
    ]),
  );
  try {
    const resolver = createNpuEndpointResolver(isolatedOptions(`http://127.0.0.1:${panel.port}`));
    assert.equal(await resolver.resolveEmbedRole(), null);
  } finally {
    await panel.close();
  }
});