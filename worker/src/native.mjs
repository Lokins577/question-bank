import { gateway } from './index.js';
import { authenticate, handleAuth } from './auth.mjs';
import { handleCatalog } from './catalog.mjs';
import { handlePractice } from './practice.mjs';
import { handleCloze } from './cloze.mjs';
import { importDocx } from './docx.mjs';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function payload(request, path) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(415, '请求必须为 JSON');
  const limit = (path.startsWith('/api/content/') ? 24 : 2) * 1024 * 1024;
  if (Number(request.headers.get('Content-Length')) > limit) fail(413, '请求内容超过限制');
  let text = '', size = 0, body;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    if (request.body) for await (const bytes of request.body) {
      size += bytes.length;
      if (size > limit) fail(413, '请求内容超过限制');
      text += decoder.decode(bytes, { stream: true });
    }
    body = JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error.status === 413) throw error;
    fail(400, '无效 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '请求必须是 JSON 对象');
  return body;
}

async function dispatch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  if (path === '/health' && method === 'GET') {
    await env.DB.prepare('SELECT 1').first();
    return { ok: true, service: 'native-worker' };
  }
  const publicRead = method === 'GET' && (/^\/api\/(banks|sets|sets\/[^/]+\/play)$/.test(path) || path.startsWith('/assets/'));
  const login = method === 'POST' && path === '/api/auth/login';
  const board = method === 'GET' && path === '/api/board';
  const user = !publicRead && !login && request.headers.has('Authorization') ? await authenticate(env, request) : null;
  if (!publicRead && !login && !board && !user) fail(401, '请先登录或重新登录');
  const role = path.startsWith('/api/content/') ? 'editor' : path.startsWith('/api/teacher/') ? 'teacher' : null;
  if (role && ![role, 'admin'].includes(user.role)) fail(403, '此账号没有操作权限');
  const body = method === 'POST' ? await payload(request, path) : {};
  if (method === 'POST' && path === '/api/content/import-docx') return importDocx(env, body);
  const context = { env, request, url, path, method, body, user };
  for (const handle of [handleAuth, handleCloze, handlePractice, handleCatalog]) {
    const result = await handle(context);
    if (result !== undefined) return result;
  }
  fail(404, '接口不存在');
}

async function serve(request, env) {
  let response;
  try {
    const data = await dispatch(request, env);
    response = data instanceof Response ? data : Response.json(data);
    const path = new URL(request.url).pathname;
    const cacheable = response.status === 200 && request.method === 'GET' && (path.startsWith('/assets/') || /^\/api\/(banks|sets|sets\/[^/]+\/play)$/.test(path));
    response.headers.set('Cache-Control', cacheable ? (path.startsWith('/assets/') ? 'public, max-age=86400' : 'public, max-age=30') : 'no-store');
  } catch (error) {
    const known = Number.isInteger(error.status) && error.status >= 400 && error.status < 500;
    const status = known ? (error.status === 400 && error.message.includes('revision') ? 409 : error.status) : 503;
    if (!known) console.error('native-error', new URL(request.url).pathname, error?.stack || String(error));
    response = Response.json({ error: known ? error.message : '数据服务暂不可用' }, { status, headers: { 'Cache-Control': 'no-store' } });
  }
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export default {
  fetch(request, env, ctx) { return gateway(request, env, ctx, serve); },
};
