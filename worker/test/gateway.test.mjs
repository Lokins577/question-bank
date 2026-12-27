import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const student = 'https://student.example.com';
const teacher = 'https://teacher.example.com';
const bank = 'https://bank.example.com';
const env = {
  ALLOWED_ORIGINS: `${student}, ${teacher}\n${bank}`,
  VPS_BASE: 'https://origin.example.com',
  WORKER_KEY: '7c2346729c0196b5ba52c087c003cf1787c2346729c0196b5ba52c087c003cf178',
};
let calls;
let stored;
let matches;
let upstream;

beforeEach(() => {
  calls = [];
  stored = new Map();
  matches = 0;
  upstream = () => new Response('{"ok":true}', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
  });
  globalThis.fetch = async (target, init) => {
    calls.push({ target, init });
    return upstream();
  };
  globalThis.caches = { default: {
    async match(key) {
      matches += 1;
      return stored.get(key.url)?.clone();
    },
    async put(key, response) {
      stored.set(key.url, response.clone());
    },
  } };
});

async function send(path, options = {}, config = env) {
  const headers = new Headers(options.headers);
  if (!options.noOrigin && !headers.has('Origin')) headers.set('Origin', student);
  const { noOrigin, ...init } = options;
  const pending = [];
  const response = await worker.fetch(new Request(`https://gateway.example.com${path}`, { ...init, headers }), config, {
    waitUntil(promise) { pending.push(promise); },
  });
  await Promise.all(pending);
  return response;
}

test('三个来源分别收到精确 CORS，缓存不串用来源头', async () => {
  for (const origin of [student, teacher, bank]) {
    const response = await send('/api/sets', { headers: { Origin: origin } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
    assert.match(response.headers.get('Vary'), /Origin/i);
  }
  assert.equal(calls.length, 1);
  assert.equal(stored.size, 1);
  assert.equal([...stored.values()][0].headers.get('Access-Control-Allow-Origin'), null);
});

for (const origin of ['https://evil.example.com', `${student}.evil.test`, 'null', '']) {
  test(`拒绝非法来源 ${JSON.stringify(origin)}，且不访问缓存与上游`, async () => {
    const response = await send('/api/sets', { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(matches, 0);
    assert.equal(calls.length, 0);
  });
}

test('缺失 Origin 不能绕过热缓存，独立健康检查允许无 Origin', async () => {
  await send('/api/sets');
  const response = await send('/api/sets', { noOrigin: true });
  assert.equal(response.status, 403);
  assert.equal(matches, 1);
  assert.equal(calls.length, 1);
  assert.equal((await send('/health', { noOrigin: true }, {})).status, 200);
  assert.equal(await (await send('/health', { method: 'HEAD', noOrigin: true }, {})).text(), '');
});

test('预检允许 Authorization，旧教师头与内部密钥头被拒绝', async () => {
  const response = await send('/api/auth/login', { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'Content-Type, AUTHORIZATION',
  } });
  assert.equal(response.status, 204);
  assert.match(response.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  assert.match(response.headers.get('Vary'), /Access-Control-Request-Headers/);
  for (const header of ['X-Teacher-Code', 'X-Worker-Key', 'X-Content-Key', 'X-Worker-Client-IP', 'X-Forwarded-For', 'CF-Connecting-IP']) {
    assert.equal((await send('/api/content/catalog', { method: 'OPTIONS', headers: {
      'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': header,
    } })).status, 403);
  }
  assert.equal((await send('/api/sets', { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'DELETE',
  } })).status, 403);
  assert.equal(calls.length, 0);
});

for (const origins of ['*', 'https://*.example.com', `${student}/path`, 'http://remote.example.com', 'null']) {
  test(`错误白名单失败关闭：${origins}`, async () => {
    assert.equal((await send('/api/sets', {}, { ...env, ALLOWED_ORIGINS: origins })).status, 503);
    assert.equal(calls.length, 0);
  });
}

test('空配置失败关闭，兼容单来源配置及回环开发来源', async () => {
  assert.equal((await send('/api/sets', {}, { ...env, ALLOWED_ORIGINS: '' })).status, 403);
  assert.equal((await send('/api/sets', { noOrigin: true }, { ...env, ALLOWED_ORIGINS: '' })).status, 503);
  assert.equal((await send('/api/sets', {}, { ...env, ALLOWED_ORIGINS: '', ALLOWED_ORIGIN: student })).status, 200);
  const local = 'http://127.0.0.1:5500';
  assert.equal((await send('/api/sets', { headers: { Origin: local } }, { ...env, ALLOWED_ORIGINS: local })).status, 200);
});

test('Bearer、请求体和查询参数透传，客户端不能注入内部凭据', async () => {
  const body = new Uint8Array([0, 255, 13, 10, 128]);
  const response = await send('/api/content/publish?mode=draft', { method: 'POST', body, headers: {
    Authorization: 'Bearer session-token', 'Content-Type': 'application/octet-stream',
    'X-Worker-Key': 'attacker', 'X-Content-Key': 'attacker', 'X-Teacher-Code': 'attacker',
    'X-Forwarded-For': 'attacker', 'CF-Connecting-IP': '192.0.2.1',
    'X-Worker-Client-IP': '198.51.100.2', 'X-Real-IP': '198.51.100.3', Forwarded: 'for=198.51.100.4',
  } });
  assert.equal(response.status, 200);
  const { target, init } = calls[0];
  assert.equal(target, 'https://origin.example.com/api/content/publish?mode=draft');
  assert.equal(init.headers.get('Authorization'), 'Bearer session-token');
  assert.equal(init.headers.get('X-Worker-Key'), env.WORKER_KEY);
  assert.equal(init.headers.get('X-Content-Key'), null);
  assert.equal(init.headers.get('X-Teacher-Code'), null);
  assert.equal(init.headers.get('X-Worker-Client-IP'), '192.0.2.1');
  for (const header of ['X-Forwarded-For', 'X-Real-IP', 'Forwarded', 'CF-Connecting-IP']) {
    assert.equal(init.headers.get(header), null);
  }
  assert.deepEqual(new Uint8Array(init.body), body);
  assert.equal(init.redirect, 'manual');
  assert.equal(init.cf.cacheTtl, 0);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(matches, 0);
});

test('IPv6 客户端地址只通过专用网关头传递', async () => {
  await send('/api/auth/me', { headers: { 'CF-Connecting-IP': '2001:db8::1' } });
  assert.equal(calls[0].init.headers.get('X-Worker-Client-IP'), '2001:db8::1');
  assert.equal(calls[0].init.headers.get('X-Forwarded-For'), null);
});

test('缺少 CF 地址时丢弃客户端伪造的全部 IP 头', async () => {
  await send('/api/auth/me', { headers: {
    'X-Worker-Client-IP': '192.0.2.1', 'X-Forwarded-For': '192.0.2.2',
    'X-Real-IP': '192.0.2.3', Forwarded: 'for=192.0.2.4',
  } });
  for (const header of ['X-Worker-Client-IP', 'X-Forwarded-For', 'X-Real-IP', 'Forwarded', 'CF-Connecting-IP']) {
    assert.equal(calls[0].init.headers.get(header), null);
  }
});

test('本地测试环境模板对齐回环地址、三站来源和唯一网关密钥', async () => {
  const parse = (text) => Object.fromEntries(text.trim().split('\n').map((line) => {
    const position = line.indexOf('=');
    return [line.slice(0, position), line.slice(position + 1).replace(/^"|"$/g, '')];
  }));
  const local = parse(await readFile(new URL('../.dev.vars.example', import.meta.url), 'utf8'));
  const backend = parse(await readFile(new URL('../../server/deploy/.env.test.example', import.meta.url), 'utf8'));
  assert.equal(local.VPS_BASE, `http://${backend.BQ_BIND}:${backend.BQ_PORT}`);
  assert.equal(local.WORKER_KEY, '');
  assert.equal(local.WORKER_KEY, backend.BQ_WORKER_KEY);
  assert.equal('CONTENT_KEY' in local, false);
  assert.equal('BQ_CONTENT_KEY' in backend, false);
  assert.deepEqual(local.ALLOWED_ORIGINS.split(','), [5500, 5501, 5502].map((port) => `http://127.0.0.1:${port}`));
  for (const origin of local.ALLOWED_ORIGINS.split(',')) {
    assert.equal((await send('/api/sets', { headers: { Origin: origin } }, { ...local, WORKER_KEY: env.WORKER_KEY })).status, 200);
  }
});

for (const path of ['/api/internal', '/api/internal/attempt', '/api/sets/week01', '/api/stats']) {
  test(`禁止旧答案与内部路由 ${path}`, async () => {
    assert.equal((await send(path)).status, 404);
    assert.equal(calls.length, 0);
  });
}

for (const [path, ttl] of [['/api/banks', 60], ['/api/sets', 60], ['/api/sets/week01/play', 30], ['/assets/a.png', 86400]]) {
  test(`公共路径可缓存并命中：${path}`, async () => {
    upstream = () => new Response('public', { headers: { 'Cache-Control': 'public' } });
    const first = await send(path);
    const second = await send(path);
    assert.equal(first.headers.get('X-Edge-Cache'), 'MISS');
    assert.equal(second.headers.get('X-Edge-Cache'), 'HIT');
    assert.equal(second.headers.get('Cache-Control'), `public, max-age=${ttl}`);
    assert.equal(calls.length, 1);
    assert.match([...stored.keys()][0], /\/__public_cache\/v2/);
  });
}

test('公共缓存不延长上游较短的 TTL', async () => {
  upstream = () => new Response('public', { headers: { 'Cache-Control': 'public, max-age=15, s-maxage=5' } });
  const response = await send('/assets/a.png');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=5');
});

for (const path of ['/api/board?scope=total', '/api/auth/me', '/api/me/progress', '/api/teacher/students', '/api/content/catalog']) {
  test(`私有路径从不访问缓存：${path}`, async () => {
    const response = await send(path);
    await send(path);
    assert.equal(matches, 0);
    assert.equal(stored.size, 0);
    assert.equal(calls.length, 2);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('CDN-Cache-Control'), 'no-store');
  });
}

for (const [name, value] of [['Authorization', 'Bearer abc'], ['Authorization', ''], ['Cookie', 'session=abc'], ['Range', 'bytes=0-10'], ['Cache-Control', 'no-cache'], ['Pragma', 'no-cache']]) {
  test(`即使有公共热缓存也跳过 ${name} 请求`, async () => {
    await send('/api/sets');
    const response = await send('/api/sets', { headers: { [name]: value } });
    assert.equal(response.headers.get('X-Edge-Cache'), 'BYPASS');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(matches, 1);
    assert.equal(calls.length, 2);
  });
}

for (const headers of [
  { 'Cache-Control': 'private, max-age=60' },
  { 'Cache-Control': 'no-store' },
  { 'Cache-Control': 'public, no-cache' },
  { 'Cache-Control': 'public, max-age=0' },
  { 'Cache-Control': 'public, max-age="0"' },
  { 'Cache-Control': 'public', 'Content-Range': 'bytes 0-5/10' },
  { 'Cache-Control': 'public', 'Set-Cookie': 'session=secret' },
  { 'Cache-Control': 'public', Vary: 'Authorization' },
  { 'Cache-Control': 'public', Vary: 'Cookie' },
  { 'Cache-Control': 'public', Vary: '*' },
  { 'Cache-Control': 'public', 'WWW-Authenticate': 'Bearer' },
  { 'Cache-Control': 'public', 'CDN-Cache-Control': 'private' },
  { 'Cache-Control': 'public', 'Cloudflare-CDN-Cache-Control': 'no-store' },
]) {
  test(`尊重上游私有或禁止缓存响应 ${JSON.stringify(headers)}`, async () => {
    upstream = () => new Response('private data', { headers });
    const response = await send('/api/sets');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Edge-Cache'), 'BYPASS');
    assert.equal(stored.size, 0);
  });
}

for (const status of [201, 206, 400, 401, 403, 404, 500]) {
  test(`非 200 响应不缓存：${status}`, async () => {
    upstream = () => new Response('error', { status, headers: { 'Cache-Control': 'public' } });
    const response = await send('/api/sets');
    assert.equal(response.status, status);
    assert.equal(stored.size, 0);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  });
}

test('CORS 覆盖上游宽泛许可，保留 Vary，并隔离查询缓存', async () => {
  upstream = () => new Response('public', { headers: {
    'Cache-Control': 'public', Vary: 'Accept-Encoding',
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'true',
  } });
  const response = await send('/api/sets?q=one');
  await send('/api/sets?q=two');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), student);
  assert.equal(response.headers.get('Access-Control-Allow-Credentials'), null);
  assert.match(response.headers.get('Vary'), /Accept-Encoding, Origin/);
  assert.equal(stored.size, 2);
});

test('缺失密钥、不安全回源地址拒绝请求', async () => {
  for (const config of [
    { WORKER_KEY: '' }, { WORKER_KEY: 'dev-worker-key' },
    { VPS_BASE: '' }, { VPS_BASE: 'http://remote.example.com' },
    { VPS_BASE: 'https://origin.example.com/path' },
    { VPS_BASE: 'https://user:password@origin.example.com' },
  ]) {
    assert.equal((await send('/api/sets', {}, { ...env, ...config })).status, 503);
  }
  assert.equal(calls.length, 0);
});

test('不跟随重定向，不泄漏异常详情，缓存写失败不影响响应', async () => {
  upstream = () => new Response(null, { status: 302, headers: { Location: 'https://evil.test' } });
  assert.equal((await send('/api/sets')).status, 502);
  upstream = () => { throw new Error('secret-internal-host'); };
  const failed = await send('/api/sets');
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: '后端暂不可用' });
  upstream = () => new Response('ok', { headers: { 'Cache-Control': 'public' } });
  globalThis.caches.default.put = async () => { throw new Error('cache write failed'); };
  assert.equal((await send('/api/sets')).status, 200);
  delete globalThis.caches;
  assert.equal((await send('/api/sets')).headers.get('Cache-Control'), 'no-store');
});
