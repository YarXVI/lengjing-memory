import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createNpuEndpointResolver } from "../src/npu-discovery.js";

const EMBED_MODEL = "WeMM-Embedding-2B-Q4_K_M";

function startNpu({ withModels = true } = {}) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/plugins/dsh-npu/panel/state") {
      const port = server.address().port;
      res.end(JSON.stringify({
        ok: true,
        runningPort: port,
        config: {
          frontPort: port,
          bindHost: "127.0.0.1",
          backendPref: "llamacpp-cuda",
          lanAccess: false,
          lanNoAuth: true,
          apiUrl: `http://127.0.0.1:${port}/v1`,
          slots: [
            { id: "memory-llamacpp-cuda", backend: "llamacpp-cuda", name: "memory", embed: true, enabled: true, model: "D:\\mods\\WeMM-Embedding-2B-GGUF\\" + EMBED_MODEL + ".gguf" },
            { id: "chat-llamacpp-cuda", backend: "llamacpp-cuda", name: "chat", embed: false, enabled: true, model: "D:\\mods\\Ling.gguf" },
          ],
        },
        status: {
          front: `http://127.0.0.1:${port}/v1`,
          slots: [{ id: "memory-llamacpp-cuda", ready: true }],
        },
        models: [{ name: EMBED_MODEL }],
      }));
      return;
    }
    if (withModels && req.url === "/v1/models") {
      res.end(JSON.stringify({ object: "list", data: [{ id: EMBED_MODEL }] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      server,
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

test("npu-discovery: 从 dsh-npu 面板 API 解析端点（status.front + embed 槽位）", async () => {
  const npu = await startNpu();
  try {
    const resolver = createNpuEndpointResolver({
      getWebServer: () => ({ getOrigin: () => `http://127.0.0.1:${npu.port}` }),
      ttlMs: 60000,
    });
    const found = await resolver.resolve();
    assert.ok(found, "应解析到端点");
    assert.equal(found.baseUrl, `http://127.0.0.1:${npu.port}/v1`);
    assert.equal(found.model, EMBED_MODEL);
    assert.equal(found.ready, true);
    assert.equal(found.source, "panel");
    // 第二次走缓存
    const again = await resolver.resolve();
    assert.deepEqual(again, found);
  } finally {
    await npu.close();
  }
});

test("npu-discovery: 面板 API 不可用时读 dsh-npu.json 兜底", async () => {
  const npu = await startNpu();
  try {
    const config = {
      frontPort: npu.port,
      bindHost: "127.0.0.1",
      backendPref: "llamacpp-cuda",
      slots: [
        { id: "memory-llamacpp-cuda", backend: "llamacpp-cuda", name: "memory", embed: true, enabled: true, model: "D:\\mods\\" + EMBED_MODEL + ".gguf" },
      ],
    };
    const resolver = createNpuEndpointResolver({
      getWebServer: () => null,
      fsImpl: { readFile: async () => JSON.stringify(config) },
      pathJoin: (...parts) => parts.join("/"),
      homeDir: "C:/Users/test",
      ttlMs: 60000,
    });
    const found = await resolver.resolve();
    assert.ok(found);
    assert.equal(found.baseUrl, `http://127.0.0.1:${npu.port}/v1`);
    assert.equal(found.model, EMBED_MODEL);
    assert.equal(found.source, "config-file");
  } finally {
    await npu.close();
  }
});

test("npu-discovery: IP/端口变了 → invalidate 后重新解析到新地址", async () => {
  const first = await startNpu();
  const second = await startNpu();
  let origin = `http://127.0.0.1:${first.port}`;
  try {
    const resolver = createNpuEndpointResolver({
      getWebServer: () => ({ getOrigin: () => origin }),
      ttlMs: 60000,
    });
    const before = await resolver.resolve();
    assert.equal(before.baseUrl, `http://127.0.0.1:${first.port}/v1`);

    // 模拟用户改了 bindHost/端口：webServer 同源不变，但 NPU 前端换了地址
    origin = `http://127.0.0.1:${second.port}`;
    resolver.invalidate();
    const after = await resolver.resolve();
    assert.ok(after);
    assert.equal(after.baseUrl, `http://127.0.0.1:${second.port}/v1`);
  } finally {
    await first.close();
    await second.close();
  }
});

test("npu-discovery: 端点完全不可达时返回 null（调用方退回词面）", async () => {
  const resolver = createNpuEndpointResolver({
    getWebServer: () => null,
    fsImpl: { readFile: async () => { throw new Error("ENOENT"); } },
    pathJoin: (...parts) => parts.join("/"),
    homeDir: "C:/none",
    ttlMs: 60000,
  });
  assert.equal(await resolver.resolve(), null);
  const status = resolver.status();
  assert.ok(status.lastError);
});

test("npu-discovery: 面板 state 里没有 embed 槽位时返回 null（不瞎猜模型）", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/plugins/dsh-npu/panel/state") {
      res.end(JSON.stringify({ ok: true, config: { frontPort: 1234, bindHost: "127.0.0.1", slots: [] }, status: { front: "http://127.0.0.1:1234/v1" } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const resolver = createNpuEndpointResolver({ getWebServer: () => ({ getOrigin: () => `http://127.0.0.1:${server.address().port}` }) });
    assert.equal(await resolver.resolve(), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});