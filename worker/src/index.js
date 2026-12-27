const READ_CACHE_TTL = 60;
const PLAY_CACHE_TTL = 30;
const ASSET_CACHE_TTL = 86400;
const METHODS = ['GET', 'HEAD', 'POST'];
const REQUEST_HEADERS = ['authorization', 'content-type'];

export default { fetch: (request, env, ctx) => gateway(request, env, ctx) };

export async function gateway(request, env, ctx, native) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    let allowed;
    try {
      allowed = allowedOrigins(env);
    } catch {
      return json({ error: '来源白名单配置无效' }, 503);
    }
    const allowedOrigin = origin && allowed.has(origin) ? origin : '';

    if (origin !== null && !allowedOrigin) {
      return json({ error: '来源不允许' }, 403);
    }
    if (url.pathname === '/health' && ['GET', 'HEAD'].includes(request.method)) {
      if (native) return withCors(await native(request, env), allowedOrigin);
      return json({ ok: true, edge: 'worker' }, 200, allowedOrigin, request.method === 'HEAD');
    }
    if (!allowed.size) return json({ error: '来源白名单未配置' }, 503);
    if (!allowedOrigin) return json({ error: '缺少允许的 Origin' }, 403);

    if (request.method === 'OPTIONS') {
      const method = request.headers.get('Access-Control-Request-Method');
      const headers = (request.headers.get('Access-Control-Request-Headers') || '')
        .split(',').map((header) => header.trim().toLowerCase()).filter(Boolean);
      if (!METHODS.includes(method) || headers.some((header) => !REQUEST_HEADERS.includes(header))) {
        return json({ error: '预检方法或请求头不允许' }, 403, allowedOrigin);
      }
      const response = withCors(new Response(null, { status: 204 }), allowedOrigin);
      response.headers.set('Access-Control-Allow-Methods', METHODS.join(', '));
      response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      response.headers.set('Access-Control-Max-Age', '600');
      response.headers.set('Cache-Control', 'no-store');
      response.headers.set('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
      return response;
    }
    if (!METHODS.includes(request.method)) {
      return json({ error: '请求方法不允许' }, 405, allowedOrigin);
    }
    if (url.pathname === '/api/internal' || url.pathname.startsWith('/api/internal/') ||
        /^\/api\/sets\/[^/]+$/.test(url.pathname) || url.pathname === '/api/stats') {
      return json({ error: 'not found' }, 404, allowedOrigin);
    }

    let vpsBase;
    if (!native) try {
      vpsBase = new URL(env.VPS_BASE);
      if (!validEndpoint(vpsBase) || vpsBase.pathname !== '/' || vpsBase.search || vpsBase.hash ||
          !/^[A-Za-z0-9_-]{32,}$/.test(env.WORKER_KEY || '') ||
          /^(dev|change|replace|example)/i.test(env.WORKER_KEY)) throw new Error();
    } catch {
      return json({ error: '网关回源配置无效' }, 503, allowedOrigin);
    }

    const load = () => native ? native(request, env) : fetchVps(request, vpsBase, env);
    const isRead = request.method === 'GET' && isCacheableRead(url.pathname) &&
      !['Authorization', 'Cookie', 'Range', 'Cache-Control', 'Pragma'].some((header) => request.headers.has(header));

    try {
      if (isRead && typeof caches !== 'undefined' && caches.default) {
        const cache = caches.default;
        const cacheKey = new Request(`${url.origin}/__public_cache/v2${url.pathname}${url.search}`);
        const cached = await cache.match(cacheKey);
        if (cached && isPublicResponse(cached)) return withCors(cloneWith(cached, 'HIT'), allowedOrigin);

        const upstream = await load();
        if (isPublicResponse(upstream)) {
          const toCache = cloneWith(upstream, 'MISS');
          toCache.headers.set('Cache-Control', `public, max-age=${ttlFor(url.pathname, upstream)}`);
          stripCors(toCache.headers);
          ctx.waitUntil(cache.put(cacheKey, toCache.clone()).catch(() => {}));
          return withCors(toCache, allowedOrigin);
        }
        return privateResponse(upstream, allowedOrigin);
      }

      return privateResponse(await load(), allowedOrigin);
    } catch {
      return json({ error: '后端暂不可用' }, 502, allowedOrigin);
    }
}

function validEndpoint(url) {
  return !url.username && !url.password && !url.hostname.includes('*') && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

function allowedOrigins(env) {
  const entries = (env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || '').split(/[\s,]+/).filter(Boolean);
  return new Set(entries.map((entry) => {
    const url = new URL(entry);
    if (!validEndpoint(url) || url.origin !== entry) throw new Error();
    return entry;
  }));
}

function isCacheableRead(pathname) {
  return (
    pathname === '/api/banks' ||
    pathname === '/api/sets' ||
    pathname.startsWith('/assets/') ||
    /^\/api\/sets\/[^/]+\/play$/.test(pathname)
  );
}

function ttlFor(pathname, response) {
  let ttl = READ_CACHE_TTL;
  if (pathname.endsWith('/play')) ttl = PLAY_CACHE_TTL;
  if (pathname.startsWith('/assets/')) ttl = ASSET_CACHE_TTL;
  const control = response.headers.get('Cache-Control') || '';
  for (const match of control.matchAll(/(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?(\d+)/gi)) {
    ttl = Math.min(ttl, Number(match[1]));
  }
  return ttl;
}

function isPublicResponse(response) {
  const control = `${response.headers.get('Cache-Control') || ''},${response.headers.get('CDN-Cache-Control') || ''},${response.headers.get('Cloudflare-CDN-Cache-Control') || ''}`;
  const vary = (response.headers.get('Vary') || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  return response.status === 200 && !response.headers.has('Set-Cookie') && !response.headers.has('Content-Range') &&
    !response.headers.has('WWW-Authenticate') && !/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s|=|,|$)/i.test(control) &&
    !/(?:s-maxage|max-age)\s*=\s*"?0(?:\D|$)/i.test(control) &&
    vary.every((value) => ['origin', 'accept-encoding'].includes(value));
}

function cloneWith(response, cacheState) {
  const copy = new Response(response.clone().body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
  copy.headers.set('X-Edge-Cache', cacheState);
  return copy;
}

async function fetchVps(request, vpsBase, env) {
  const url = new URL(request.url);
  const target = new URL(vpsBase);
  target.pathname = url.pathname;
  target.search = url.search;

  const headers = new Headers();
  for (const header of ['Accept', 'Content-Type', 'Authorization']) {
    if (request.headers.has(header)) headers.set(header, request.headers.get(header));
  }
  headers.set('X-Worker-Key', env.WORKER_KEY);
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) headers.set('X-Worker-Client-IP', clientIp);

  const init = { method: request.method, headers, redirect: 'manual', cf: { cacheTtl: 0, cacheEverything: false } };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  const response = await fetch(target.toString(), init);
  if (response.status >= 300 && response.status < 400) throw new Error();
  return response;
}

function stripCors(headers) {
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith('access-control-')) headers.delete(key);
  }
}

function withCors(response, origin) {
  const copy = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
  stripCors(copy.headers);
  if (origin) {
    copy.headers.set('Access-Control-Allow-Origin', origin);
    copy.headers.set('Access-Control-Expose-Headers', 'X-Edge-Cache');
  }
  const vary = new Set((copy.headers.get('Vary') || '').split(',').map((value) => value.trim()).filter(Boolean));
  if (![...vary].some((value) => value.toLowerCase() === 'origin')) vary.add('Origin');
  copy.headers.set('Vary', [...vary].join(', '));
  return copy;
}

function privateResponse(response, origin) {
  const copy = withCors(cloneWith(response, 'BYPASS'), origin);
  copy.headers.set('Cache-Control', 'no-store');
  copy.headers.set('CDN-Cache-Control', 'no-store');
  copy.headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  return copy;
}

function json(payload, status, origin = '', head = false) {
  return withCors(new Response(head ? null : JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  }), origin);
}
