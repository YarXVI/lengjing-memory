// v069-access-split.test.js — 改进 1（访问计数拆到 access.jsonl）的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.js'

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-acc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonl(dir, name) {
  const file = join(dir, name);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('v0.6.9: 访问计数只写 access.jsonl，不碰 items.jsonl', async (t) => {
  const dir = makeDir(t);
  // 用默认延迟（30s）才会走「合并窗口」路径；0 是「每次立即落盘」，那是另一个语义。
  const store = new MemoryStore({ dir, accessWriteDelayMs: 60000 });
  await store.init();
  const item = store.add({ content: '我喜欢喝美式咖啡', type: 'profile', summary: '喜欢美式' });
  const itemsFile = join(dir, 'items.jsonl');
  const sizeBefore = statSync(itemsFile).size;
  for (let i = 0; i < 50; i += 1) store.recordAccess([item.id]);
  store.flushAccess();
  assert.equal(statSync(itemsFile).size, sizeBefore, 'items.jsonl 不应因访问计数而增长');
  const rows = readJsonl(dir, 'access.jsonl');
  assert.equal(rows.length, 1, 'access.jsonl 应把 50 次访问合并成一行');
  assert.equal(rows[0].accessCount, 50);
  const bytes = statSync(join(dir, 'access.jsonl')).size;
  assert.ok(bytes < 120, 'access 行应远小于一条完整 item（4498 字节），实际 ' + bytes);
  store.close();
})

test('v0.6.9: access.jsonl 重开后计数能挂回（顺序是先 items 后 access）', async (t) => {
  const dir = makeDir(t);
  const a = new MemoryStore({ dir, accessWriteDelayMs: 0 });
  await a.init();
  const item = a.add({ content: '我住在成都', type: 'profile', summary: '住成都' });
  a.recordAccess([item.id]);
  a.flushAccess();
  a.close();
  const b = new MemoryStore({ dir });
  await b.init();
  assert.equal(b.get(item.id).accessCount, 1, '重开后计数不应丢');
  assert.ok(b.get(item.id).lastAccess > 0);
  b.close();
})

test('v0.6.9: compact 重建 access.jsonl，不留中间态', async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, accessWriteDelayMs: 0 });
  await store.init();
  const item = store.add({ content: '我喜欢听爵士乐', type: 'profile', summary: '爵士乐' });
  for (let round = 0; round < 5; round += 1) {
    store.recordAccess([item.id]);
    store.flushAccess();
  }
  store.compact();
  const rows = readJsonl(dir, 'access.jsonl');
  assert.equal(rows.length, 1, 'compact 后 access.jsonl 只应剩一条');
  assert.equal(rows[0].accessCount, 5, '计数应是最终值');
  store.close();
})

test('v0.6.9: restoreAccessValues 只写 access.jsonl（评测还原不污染正文）', async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir, accessWriteDelayMs: 0 });
  await store.init();
  const item = store.add({ content: '我养了一只猫', type: 'profile', summary: '养猫' });
  const itemsFile = join(dir, 'items.jsonl');
  const sizeBefore = statSync(itemsFile).size;
  store.restoreAccessValues([{ id: item.id, accessCount: 0, lastAccess: 0 }]);
  assert.equal(statSync(itemsFile).size, sizeBefore, '还原计数不应写 items.jsonl');
  assert.equal(store.get(item.id).accessCount, 0);
  store.close();
})

test('v0.6.9: 没有 access.jsonl 的旧库照常工作（混合格式）', async (t) => {
  const dir = makeDir(t);
  const store = new MemoryStore({ dir });
  await store.init();
  const item = store.add({ content: '我今年三十岁', type: 'profile', summary: '三十岁' });
  assert.equal(item.accessCount, 0, '新库默认计数为 0');
  assert.equal(existsSync(join(dir, 'access.jsonl')), false, '没有访问就不应凭空建文件');
  store.close();
})