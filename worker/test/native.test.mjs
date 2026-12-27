import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/native.mjs';

test('原生入口健康检查、来源拒绝、写接口鉴权', async () => {
  const env = { DB: { prepare: () => ({ first: async () => ({ value: 1 }) }) }, ALLOWED_ORIGINS: 'http://localhost:8080' };
  const response = await worker.fetch(new Request('http://localhost/health'), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).service, 'native-worker');
  assert.equal((await worker.fetch(new Request('http://localhost/health', { headers: { Origin: 'https://evil.test' } }), env)).status, 403);
  const headers = { Origin: env.ALLOWED_ORIGINS };
  const post = (path) => worker.fetch(new Request(`http://localhost/api/${path}`, { method: 'POST', headers }), env);
  assert.equal((await post('auth/login')).status, 415);
  for (const path of ['content/publish', 'teacher/students', 'submit', 'cloze/submit']) {
    const denied = await post(path);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('Cache-Control'), 'no-store');
  }
});

test('R2 图片读取和 HEAD 不返回响应体', async () => {
  const headers = { Origin: 'http://localhost:8080' };
  const env = { ALLOWED_ORIGINS: headers.Origin, IMAGES: { get: async () => ({ body: new Uint8Array([1, 2]) }) } };
  const url = `http://localhost/assets/uploads/${'a'.repeat(64)}.png`;
  const response = await worker.fetch(new Request(url, { headers }), env);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal((await response.arrayBuffer()).byteLength, 2);
  assert.equal(await (await worker.fetch(new Request(url, { method: 'HEAD', headers }), env)).text(), '');
});
