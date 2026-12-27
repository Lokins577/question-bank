const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const externalRuntime = '/tmp/btze-web-contract-runtime/node_modules';
const nativeMode = process.argv.includes('--native');
const workerMode = !nativeMode && (process.argv.includes('--worker') || process.env.LIVE_WORKER === '1');
const workerKey = workerMode ? crypto.randomBytes(32).toString('hex') : '';
const python = process.env.PYTHON || 'python3';
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BQ_')));
Object.assign(env, { PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' });
const passwords = { staff: crypto.randomUUID(), student: crypto.randomUUID(), batch: ` ${crypto.randomUUID()} `, reset: crypto.randomUUID() };
const accounts = { first: '2026120701', second: '2026120702' };
const setId = 'live-set';
const questionIds = ['live-q1', 'live-q2'];
const explanations = ['真实后端解析：细胞是基本单位。', '真实后端解析：线粒体参与有氧呼吸。'];
const processes = [];
const pages = [];
const audit = [];
const preflights = [];
const browserNetwork = [];
const fetchAudit = [];
const cacheWindows = [];
const pendingAudit = new Set();
const expectedErrors = new Set();
const pageErrors = [];
const networkErrors = [];
const dialogs = [];
const dismissDiscard = new WeakSet();
const results = [];
const probes = [];
const credentialLeaks = [];
const unexpectedTargets = [];
const runtimeInfo = {};
let checks = 0;
let directRequests = 0;
let browser;
let worker;
let workerOptions;
let workerStopped = false;
let temporary;
let artifacts;
let apiBase;
let backendBase;
let origins;
let cleanupPromise;
let stage = '初始化';
let failure;

const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const ok = (value, message) => { assert.ok(value, message); checks++; };
const redact = (value) => [...Object.values(passwords), workerKey].filter(Boolean).reduce((text, secret) => text.split(secret).join('[REDACTED]'), String(value));
const inside = (parent, file) => file === parent || file.startsWith(parent + path.sep);
const field = (page, form, name) => page.locator(`#${form} [name="${name}"]`);
const fill = async (page, form, values) => {
  for (const [name, value] of Object.entries(values)) await field(page, form, name).fill(String(value));
};
const ready = (page) => page.waitForFunction(() => {
  const content = document.getElementById('content');
  return content && !content.inert && !content.hasAttribute('aria-busy');
}, null, { timeout: 15000 });
const click = async (page, action) => { await page.locator(`[data-action="${action}"]`).first().click(); await ready(page); };
const route = async (page, name) => { await page.locator(`[data-route="${name}"]`).click(); await ready(page); };
const choose = async (page, name, value) => { await page.locator(`[name="${name}"]`).selectOption(value); await ready(page); };
const draftValues = (page) => page.locator('#setMeta,#questionForm').evaluateAll((forms) => forms.map((form) => ({ id: form.id, values: [...new FormData(form)] })));
const status = async (page, text) => ok((await page.locator('#status').textContent()).includes(text), `页面状态应包含：${text}`);
const publicTtl = (pathname) => pathname === '/api/sets' || pathname === '/api/banks' || /^\/api\/sets\/[^/]+\/play$/.test(pathname) ? 30 : pathname.startsWith('/assets/') ? 86400 : 0;
const publicRequest = (entry) => entry.method === 'GET' && entry.status === 200 && publicTtl(entry.path) > 0 && !entry.bearer && !entry.cookie && !entry.range && !entry.cacheControl && !entry.pragma;

async function group(name, task) {
  stage = name;
  const started = Date.now();
  await task();
  results.push({ name, durationMs: Date.now() - started });
  console.log(`PASS ${name}`);
}

function dependency(name = 'playwright', variable = 'PLAYWRIGHT_PATH', fallback = path.join(externalRuntime, name)) {
  let resolved;
  try { resolved = require.resolve(process.env[variable] || (fs.existsSync(fallback) ? fallback : name)); }
  catch (error) {
    if (process.env[variable]) throw error;
    resolved = require.resolve(fallback);
  }
  ok(!inside(fs.realpathSync(root), fs.realpathSync(resolved)), `${name} 必须位于项目外，请设置 ${variable}`);
  runtimeInfo[name] = require(require.resolve(`${name}/package.json`, { paths: [path.dirname(resolved)] })).version;
  if (name === 'miniflare') runtimeInfo.workerd = require(require.resolve('workerd/package.json', { paths: [path.dirname(resolved)] })).version;
  return require(resolved);
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function start(name, args, extraEnv, pattern) {
  const child = spawn(python, ['-B', ...args], { cwd: temporary, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  const record = { name, child, tail: '', log: path.join(artifacts, `${name}.log`), stopped: false };
  processes.push(record);
  record.exited = new Promise((resolve) => child.once('close', (code, signal) => { record.stopped = true; resolve({ code, signal }); }));
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} 启动超时：${record.tail}`)), 15000);
    const finish = (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value); };
    child.once('error', (error) => finish(error));
    child.once('exit', (code) => finish(new Error(`${name} 提前退出（${code}）：${record.tail}`)));
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => {
      const text = redact(data.toString());
      fs.appendFileSync(record.log, text, { mode: 0o600 });
      record.tail = (record.tail + text).slice(-6000);
      const match = record.tail.match(pattern);
      if (match) finish(null, match[1]);
    });
  });
  return await opened;
}

async function health(base = apiBase, headers = {}) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    ok(processes.every(({ stopped }) => !stopped), '健康检查期间服务不能退出');
    try {
      const response = await fetch(base + '/health', { headers, signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.json()).ok === true) return;
    } catch {}
    await delay(50);
  }
  throw new Error(`真实服务健康检查超时：${base}`);
}

async function startWorker() {
  const { Miniflare, Log, LogLevel } = dependency('miniflare', 'MINIFLARE_PATH', '/tmp/btze-web-worker-runtime/node_modules/miniflare');
  class RuntimeLog extends Log {
    log(message) { fs.appendFileSync(path.join(artifacts, 'worker.log'), redact(message) + '\n', { mode: 0o600 }); }
  }
  const scriptPath = path.join(root, nativeMode ? 'worker/src/native.mjs' : 'worker/src/index.js');
  const compatibilityDate = fs.readFileSync(path.join(root, nativeMode ? 'worker/wrangler.native.toml' : 'worker/wrangler.toml'), 'utf8').match(/^compatibility_date\s*=\s*"([\d-]+)"/m)?.[1];
  ok(compatibilityDate, '使用仓库 Worker 的兼容日期');
  Object.assign(runtimeInfo, { compatibilityDate, workerSourceSha256: crypto.createHash('sha256').update(fs.readFileSync(scriptPath)).digest('hex') });
  workerOptions = {
    rootPath: temporary, defaultPersistRoot: path.join(temporary, 'runtime'), defaultProjectTmpPath: path.join(temporary, 'runtime-tmp'),
    modules: true, scriptPath, compatibilityDate, host: '127.0.0.1', port: Number(new URL(apiBase).port), cf: false,
    cache: true, cachePersist: path.join(temporary, 'cache'), log: new RuntimeLog(LogLevel.INFO),
    bindings: { VPS_BASE: backendBase, ALLOWED_ORIGINS: Object.values(origins).join(','), WORKER_KEY: workerKey },
    handleRuntimeStdio: (stdout, stderr) => {
      for (const stream of [stdout, stderr]) stream.on('data', (data) => fs.appendFileSync(path.join(artifacts, 'workerd.log'), redact(data.toString()), { mode: 0o600 }));
    },
  };
  if (nativeMode) Object.assign(workerOptions, {
    bindings: { ALLOWED_ORIGINS: Object.values(origins).join(',') },
    d1Databases: ['DB'], r2Buckets: ['IMAGES'],
    modules: fs.readdirSync(path.join(root, 'worker/src')).filter((name) => /\.(mjs|js)$/.test(name)).sort((a, b) => Number(b === 'native.mjs') - Number(a === 'native.mjs')).map((name) => ({
      type: 'ESModule', path: path.join(root, 'worker/src', name), contents: fs.readFileSync(path.join(root, 'worker/src', name), 'utf8'),
    })),
  });
  worker = new Miniflare(workerOptions);
  eq((await worker.ready).origin, apiBase);
  if (nativeMode) {
    const DB = await worker.getD1Database('DB');
    for (const name of fs.readdirSync(path.join(root, 'worker/migrations')).filter((name) => name.endsWith('.sql')).sort()) {
      const parsed = spawnSync(python, ['-c', 'import sys,sqlite3,json; a=[]; p=""\nfor l in sys.stdin:\n p+=l\n if sqlite3.complete_statement(p): a.append(p); p=""\nprint(json.dumps(a))'], { input: fs.readFileSync(path.join(root, 'worker/migrations', name), 'utf8'), encoding: 'utf8', cwd: temporary, env });
      if (parsed.error || parsed.status !== 0) throw new Error(`迁移解析失败：${parsed.stderr}`);
      await DB.batch(JSON.parse(parsed.stdout).map((sql) => DB.prepare(sql)));
    }
    const { accountValues } = await import(path.join(root, 'worker/src/auth.mjs'));
    for (const role of ['editor', 'teacher']) {
      const values = await accountValues({ studentNo: `live-${role}`, name: `联调${role}`, password: passwords.staff }, role);
      await DB.prepare('INSERT INTO users (id, student_no, name, class_name, role, nickname, password_hash) VALUES (?,?,?,?,?,?,?)').bind(...values).run();
    }
  }
}

async function probe(name, base, pathname, options = {}, expected = 200) {
  const response = await fetch(base + pathname, { ...options, signal: AbortSignal.timeout(10000), redirect: 'manual' });
  const body = Buffer.from(await response.arrayBuffer());
  const headers = Object.fromEntries(response.headers);
  eq(response.status, expected, name);
  ok(!workerKey || !JSON.stringify(headers).includes(workerKey) && !body.includes(Buffer.from(workerKey)), `${name} 不泄漏网关密钥`);
  probes.push({ name, path: pathname, status: response.status, edgeCache: headers['x-edge-cache'] || null, cache: headers['cache-control'], allowOrigin: headers['access-control-allow-origin'] || null });
  return { body, headers, data: () => JSON.parse(body.toString()) };
}

function privateCache(headers, edge = 'BYPASS') {
  eq(headers['x-edge-cache'], edge);
  for (const name of ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control']) eq(headers[name], 'no-store');
}

function createStaff(role) {
  const result = spawnSync(python, ['-B', path.join(root, 'tools/manage_users.py'), 'create', '--data-dir', path.join(temporary, 'data'), '--role', role, '--student-no', `live-${role}`, '--name', `联调${role}`, '--password-stdin'], {
    cwd: temporary, env, input: passwords.staff + '\n', encoding: 'utf8', timeout: 15000,
  });
  if (result.error || result.status !== 0) throw new Error(`${role} 临时账号建立失败：${redact(result.error || result.stderr)}`);
  eq(JSON.parse(result.stdout).user.role, role);
}

async function newPage(site) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    const original = window.fetch;
    window.__liveFetches = [];
    window.fetch = function (input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) window.__liveFetches.push({ path: url.pathname, method: request.method, cache: request.cache, credentials: request.credentials, bearer: request.headers.has('Authorization'), cacheControl: request.headers.has('Cache-Control'), pragma: request.headers.has('Pragma') });
      return original.call(this, input, init);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(15000);
  pages.push({ page, site });
  const cdp = await context.newCDPSession(page);
  const requests = new Map();
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (!request.url.startsWith(apiBase + '/api/')) return;
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const entry = { site, url: request.url, path: new URL(request.url).pathname, method: request.method, origin: headers.origin, cached: false };
    requests.set(requestId, entry);
    browserNetwork.push(entry);
    if (request.method === 'OPTIONS') preflights.push(entry);
  });
  cdp.on('Network.requestServedFromCache', ({ requestId }) => {
    const entry = requests.get(requestId);
    if (entry) entry.cached = true;
  });
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const entry = requests.get(requestId);
    if (!entry) return;
    const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));
    Object.assign(entry, { status: response.status, allowOrigin: headers['access-control-allow-origin'], cache: headers['cache-control'], edgeCache: headers['x-edge-cache'], cached: entry.cached || !!response.fromDiskCache, serviceWorker: !!response.fromServiceWorker });
  });
  await cdp.send('Network.enable');
  page.on('pageerror', (error) => pageErrors.push({ site, message: redact(error.message) }));
  page.on('requestfailed', (request) => networkErrors.push({ site, url: request.url(), error: request.failure()?.errorText }));
  if (workerMode) page.on('request', (request) => {
    const task = (async () => {
      const url = new URL(request.url());
      const headers = await request.allHeaders();
      if (url.pathname.startsWith('/api/') && url.origin !== apiBase || url.origin === backendBase) unexpectedTargets.push({ site, origin: url.origin, path: url.pathname });
      if (JSON.stringify(headers).includes(workerKey) || (request.postData() || '').includes(workerKey) || request.url().includes(workerKey)) credentialLeaks.push({ site, direction: 'request', path: url.pathname });
    })().catch((error) => networkErrors.push({ site, error: redact(error.message) }));
    pendingAudit.add(task);
    void task.finally(() => pendingAudit.delete(task));
  });
  page.on('dialog', async (dialog) => {
    dialogs.push({ site, type: dialog.type(), message: dialog.message() });
    try {
      if (dismissDiscard.has(page) && dialog.type() === 'confirm' && dialog.message().includes('丢弃')) await dialog.dismiss();
      else if (dialog.type() === 'confirm' || dialog.type() === 'beforeunload') await dialog.accept();
      else { pageErrors.push({ site, message: `非预期 ${dialog.type()}：${dialog.message()}` }); await dialog.dismiss(); }
    } catch (error) { pageErrors.push({ site, message: redact(error.message) }); }
  });
  page.on('response', (response) => {
    if (!workerMode && !response.url().startsWith(apiBase + '/api/')) return;
    const network = [...requests.values()].findLast((entry) => entry.url === response.url() && entry.method === response.request().method());
    const task = (async () => {
      const request = response.request();
      const headers = await request.allHeaders();
      const received = response.headers();
      if (workerMode && (JSON.stringify(received).includes(workerKey) || request.method() !== 'OPTIONS' && (await response.body()).includes(Buffer.from(workerKey)))) credentialLeaks.push({ site, direction: 'response', path: new URL(response.url()).pathname });
      if (!response.url().startsWith(apiBase + '/api/')) return;
      audit.push({ response, site, path: new URL(response.url()).pathname, method: request.method(), status: response.status(), cached: !!network?.cached, origin: headers.origin, bearer: /^Bearer \S+$/.test(headers.authorization || ''), cookie: 'cookie' in headers, range: 'range' in headers, cacheControl: 'cache-control' in headers, pragma: 'pragma' in headers, legacy: ['x-teacher-code', 'x-content-key', 'x-worker-key'].some((key) => key in headers), allowOrigin: received['access-control-allow-origin'], cache: received['cache-control'], edgeCache: received['x-edge-cache'], cdnCache: received['cdn-cache-control'], cloudflareCache: received['cloudflare-cdn-cache-control'] });
    })().catch((error) => networkErrors.push({ site, error: redact(error.message) }));
    pendingAudit.add(task);
    void task.finally(() => pendingAudit.delete(task));
  });
  return page;
}

async function responseFor(page, pathname, action, expectedStatus = 200, method = 'POST') {
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url().startsWith(apiBase + pathname) && new URL(response.url()).pathname === pathname && response.request().method() === method),
    action(),
  ]);
  eq(response.status(), expectedStatus, `${method} ${pathname} HTTP 状态码`);
  if (expectedStatus >= 400) expectedErrors.add(response);
  eq(await response.finished(), null, `${pathname} 响应完整传输`);
  eq(response.headers()['access-control-allow-origin'], new URL(page.url()).origin);
  if (method === 'GET' && expectedStatus === 200 && publicTtl(pathname)) eq(response.headers()['cache-control'], `public, max-age=${publicTtl(pathname)}`);
  else if (workerMode || nativeMode) privateCache(response.headers());
  else eq(response.headers()['cache-control'], 'no-store');
  await ready(page);
  const data = await response.json();
  ok(data && typeof data === 'object' && !Array.isArray(data), `${pathname} 返回 JSON 对象`);
  return { data, sent: response.request().postDataJSON(), response };
}

async function login(page, site, studentNo, password) {
  await page.goto(origins[site]);
  await fill(page, 'loginForm', { studentNo, password });
  const { data } = await responseFor(page, '/api/auth/login', () => page.locator('#loginForm button').click());
  await page.locator('#navigation:not([hidden])').waitFor();
  eq(data.user.studentNo, studentNo);
  eq(await page.evaluate(() => Object.keys(sessionStorage)), [`bq_${site}_token`]);
  eq(await page.evaluate(() => localStorage.length), 0);
  return data.user;
}

async function api(page, pathname, options = {}) {
  const token = options.anonymous ? '' : await page.evaluate(() => sessionStorage.getItem(`bq_${document.body.dataset.site}_token`));
  const headers = { Origin: new URL(page.url()).origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const response = await page.context().request.fetch(apiBase + pathname, { method: options.body === undefined ? 'GET' : 'POST', headers, ...(options.body === undefined ? {} : { data: options.body }), timeout: 10000 });
  directRequests++;
  eq(response.status(), options.status || 200, `真实 API 辅助核对：${pathname}`);
  eq(response.headers()['access-control-allow-origin'], headers.Origin);
  if (options.anonymous && options.body === undefined && (options.status || 200) === 200 && publicTtl(new URL(apiBase + pathname).pathname)) {
    eq(response.headers()['cache-control'], `public, max-age=${publicTtl(new URL(apiBase + pathname).pathname)}`);
    if (workerMode || nativeMode) ok(['MISS', 'HIT'].includes(response.headers()['x-edge-cache']));
  } else if (workerMode || nativeMode) privateCache(response.headers());
  else eq(response.headers()['cache-control'], 'no-store');
  const data = await response.json();
  await response.dispose();
  return data;
}

async function browserRead(page, pathname, expectedStatus = 200) {
  const before = browserNetwork.length;
  const result = await responseFor(page, new URL(apiBase + pathname).pathname, () => page.evaluate(async (pathname) => {
    try { return await BQ.api(pathname, undefined, true); }
    catch (error) { return { error: error.message }; }
  }, pathname), expectedStatus, 'GET');
  const entries = browserNetwork.slice(before).filter((entry) => entry.url === apiBase + pathname && entry.method === 'GET');
  eq(entries.length, 1, '每次前端公共读取均有独立 CDP 证据');
  eq(entries[0].serviceWorker, false);
  return { ...result, network: entries[0] };
}

async function browserCatalogCaches(student) {
  await route(student, 'home');
  const before = browserNetwork.length;
  await click(student, 'refresh');
  const refreshed = browserNetwork.slice(before).filter((entry) => entry.method === 'GET' && ['/api/sets', '/api/banks'].includes(entry.path));
  eq(refreshed.length, 2);
  for (const entry of refreshed) {
    eq(entry.cached, true, '页面刷新操作复用浏览器公共目录缓存');
    eq(entry.cache, 'public, max-age=30');
  }
  const cold = await newPage('student');
  await cold.goto(origins.student);
  for (const pathname of ['/api/sets', '/api/banks']) {
    const first = await browserRead(cold, pathname);
    eq(first.network.cached, false, '独立浏览器上下文首次读取真实网络');
    if (workerMode || nativeMode) eq(first.response.headers()['x-edge-cache'], 'HIT', '热公共目录在新浏览器上下文真实 HIT');
    noAnswers(first.data);
    const second = await browserRead(cold, pathname);
    eq(second.network.cached, true, '再次读取命中浏览器本地缓存，不将保留的响应头算作边缘命中');
    eq(second.data, first.data);
  }
  return cold;
}

async function entity(page, kind, id, name, parentName, parentId) {
  await click(page, 'new-entity');
  await field(page, 'entityForm', 'kind').selectOption(kind);
  await fill(page, 'entityForm', { id, name });
  if (parentName) await field(page, 'entityForm', parentName).selectOption(parentId);
  const { data } = await responseFor(page, '/api/content/' + ({ bank: 'banks', library: 'libraries', pointSet: 'point-sets', point: 'points' })[kind], () => page.locator('#entityForm button').click());
  eq(data.id, id);
  await status(page, '目录实体已保存');
  ok((await page.locator('#content table').textContent()).includes(name));
}

async function question(page, index, id = questionIds[index]) {
  await click(page, 'add-question');
  await fill(page, 'questionForm', {
    id, stem: index === 0 ? '细胞是基本单位吗？<img src=x onerror=alert(1)>' : '有氧呼吸的主要场所是什么？',
    optionA: index === 0 ? '细胞' : '核糖体', optionB: index === 0 ? '分子' : '线粒体', optionC: '组织', optionD: '器官',
    explanation: explanations[index], source: '真实浏览器联调', knowledge: '', level: index === 0 ? 'L1' : 'L2', score: index === 0 ? 4 : 6,
  });
  await field(page, 'questionForm', 'answer').selectOption(index === 0 ? 'A' : 'B');
  await page.locator('#questionForm [name=knowledgeIds][value=live-cell]').check();
  await click(page, 'keep-question');
}

function revision(value) { ok(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'Python 返回稳定内容 revision'); }

function noAnswers(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    ok(!['answer', 'correctAnswer', 'explanation'].includes(key), `公开题面不能包含 ${key}`);
    noAnswers(nested);
  }
}

async function openSet(page) {
  await route(page, 'sets');
  const { data } = await responseFor(page, `/api/content/sets/${setId}`, () => page.locator(`[data-action=open-set][data-id="${setId}"]`).click(), 200, 'GET');
  return data;
}

async function openSingle(page) {
  await route(page, 'questions');
  await page.locator('#questionResults tbody tr').filter({ hasText: questionIds[0] }).locator('[data-action=edit-single]').click();
  await ready(page);
}

async function retainDraft(page, values) {
  const before = dialogs.length;
  dismissDiscard.add(page);
  try { await click(page, 'back-sets'); } finally { dismissDiscard.delete(page); }
  eq(dialogs.length, before + 1);
  ok(dialogs.at(-1).message.includes('丢弃'));
  eq(await draftValues(page), values, '取消离开后完整表单保留');
}

async function publicCaches(student, teacher, bank) {
  const asset = path.join(temporary, 'data/assets/live');
  fs.mkdirSync(asset, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(root, 'server/data/assets/week01/image1.png'), path.join(asset, 'image.png'));
  const assetName = nativeMode ? `${crypto.createHash('sha256').update(fs.readFileSync(path.join(asset, 'image.png'))).digest('hex')}.png` : 'image.png';
  if (nativeMode) await (await worker.getR2Bucket('IMAGES')).put(`live/${assetName}`, fs.readFileSync(path.join(asset, 'image.png')), { httpMetadata: { contentType: 'image/png' } });
  const token = await student.evaluate(() => sessionStorage.getItem('bq_student_token'));
  const query = `?live_cache=${crypto.randomUUID()}`;
  const caches = await worker.getCaches();
  for (const [pathname, ttl] of [['/api/sets', 30], ['/api/banks', 30], [`/api/sets/${setId}/play`, 30], [`/assets/live/${assetName}`, 86400]]) {
    const target = pathname + query;
    const first = await probe('真实公共缓存首次 MISS', apiBase, target, { headers: { Origin: origins.student } });
    eq(first.headers['x-edge-cache'], 'MISS');
    eq(first.headers['cache-control'], `public, max-age=${ttl}`);
    if (pathname.startsWith('/api/')) noAnswers(first.data());
    else eq(first.body, fs.readFileSync(path.join(asset, 'image.png')));
    const deadline = Date.now() + 3000;
    let hit;
    do {
      hit = await probe('等待真实 Cache API 写入并命中', apiBase, target, { headers: { Origin: origins.student } });
      if (hit.headers['x-edge-cache'] === 'HIT') break;
      await delay(25);
    } while (Date.now() < deadline);
    eq(hit.headers['x-edge-cache'], 'HIT', `${pathname} 真实缓存必须命中`);
    for (const origin of Object.values(origins)) {
      const cached = await probe('公共 HIT 跨来源重写 CORS', apiBase, target, { headers: { Origin: origin } });
      eq(cached.headers['x-edge-cache'], 'HIT');
      eq(cached.headers['access-control-allow-origin'], origin);
      eq(cached.headers['access-control-expose-headers'], 'X-Edge-Cache');
      ok(/(?:^|,)\s*Origin\s*(?:,|$)/i.test(cached.headers.vary));
      eq(cached.headers['cache-control'], `public, max-age=${ttl}`);
      eq(cached.body, first.body);
    }
    const stored = await caches.default.match(apiBase + '/__public_cache/v2' + target);
    ok(stored, 'Miniflare Cache API 存在真实缓存项');
    eq(stored.headers.get('access-control-allow-origin'), null, '缓存项不保存站点来源');
    await stored.arrayBuffer();
    for (const [name, value] of [['Authorization', `Bearer ${token}`], ['Cookie', 'live=value'], ['Range', 'bytes=0-10'], ['Cache-Control', 'no-store'], ['Pragma', 'no-cache']]) {
      const bypass = await probe(`公共热缓存跳过 ${name}`, apiBase, target, { headers: { Origin: origins.student, [name]: value } });
      privateCache(bypass.headers);
      eq(bypass.body, first.body);
    }
    const head = await probe('HEAD 不复用公共 GET 缓存', apiBase, target, { method: 'HEAD', headers: { Origin: origins.student } });
    privateCache(head.headers);
    eq(head.body.length, 0);
    for (const origin of [undefined, 'https://evil.invalid']) {
      const rejected = await probe('热缓存不绕过来源验证', apiBase, target, { headers: origin ? { Origin: origin } : {} }, 403);
      eq(rejected.headers['access-control-allow-origin'], undefined);
      eq(rejected.headers['cache-control'], 'no-store');
    }
    const finalHit = await probe('BYPASS 与拒绝请求不污染公共缓存', apiBase, target, { headers: { Origin: origins.bank } });
    eq(finalHit.headers['x-edge-cache'], 'HIT');
    eq(finalHit.body, first.body);
  }
  for (const [page, pathname] of [[student, '/api/auth/me'], [student, `/api/me/progress?set=${setId}`], [student, `/api/board?set=${setId}`], [teacher, '/api/teacher/sets'], [bank, '/api/content/catalog']]) {
    const bearer = await page.evaluate(() => sessionStorage.getItem(`bq_${document.body.dataset.site}_token`));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await probe('私有真实数据连续请求均 BYPASS', apiBase, pathname, { headers: { Origin: new URL(page.url()).origin, Authorization: `Bearer ${bearer}` } });
      privateCache(result.headers);
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const unauthorized = await probe('无效 Bearer 错误不可缓存', apiBase, '/api/auth/me', { headers: { Origin: origins.student, Authorization: 'Bearer invalid' } }, 401);
    privateCache(unauthorized.headers);
    const missing = await probe('公共路径 404 不得缓存', apiBase, '/api/sets/live-missing/play', { headers: { Origin: origins.student } }, 404);
    privateCache(missing.headers);
  }
}

async function main() {
  artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'bioquest-live-report-'));
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bioquest-live-data-'));
  ok(!inside(fs.realpathSync(root), fs.realpathSync(temporary)) && !inside(fs.realpathSync(root), fs.realpathSync(artifacts)), '数据、缓存及报告必须位于项目外');
  fs.chmodSync(artifacts, 0o700);
  fs.chmodSync(temporary, 0o700);
  fs.mkdirSync(path.join(temporary, 'data'), { mode: 0o700 });
  console.log(`运行日志：${artifacts}`);
  const { chromium } = dependency();
  await group(nativeMode ? '隔离 D1/R2、真实原生 Worker 与三站静态服务（无 Python API）' : workerMode ? '隔离临时库、严格 serve.py、真实 Worker 运行时与三站' : '隔离临时库、真实 Python API 与三站 dev_server', async () => {
    if (!nativeMode) { createStaff('editor'); createStaff('teacher'); }
    const port = await availablePort();
    backendBase = `http://127.0.0.1:${port}`;
    apiBase = workerMode ? `http://127.0.0.1:${await availablePort()}` : backendBase;
    origins = {};
    for (const site of ['student', 'teacher', 'bank']) origins[site] = await start(site, [path.join(root, 'server/tools/dev_server.py'), '--site', site, '--bind', '127.0.0.1', '--port', '0', '--api-base', apiBase], {}, /dev server on (http:\/\/127\.0\.0\.1:\d+)/);
    eq(new Set([backendBase, apiBase, ...Object.values(origins)]).size, workerMode ? 5 : 4);
    if (!nativeMode) {
    eq(await start('backend', [path.join(root, workerMode ? 'server/deploy/serve.py' : 'server/app.py')], {
      BQ_DATA_DIR: path.join(temporary, 'data'), BQ_BIND: '127.0.0.1', BQ_PORT: String(port),
      BQ_REQUIRE_WORKER_KEY: workerMode ? '1' : '0', BQ_WORKER_KEY: workerKey, BQ_TEACHER_CODE: '', BQ_CORS_ORIGIN: '', BQ_CORS_ORIGINS: workerMode ? '' : Object.values(origins).join(','),
    }, /BioQuest API on (http:\/\/127\.0\.0\.1:\d+)/), backendBase);
    await health(backendBase, workerMode ? { 'X-Worker-Key': workerKey } : {});
    }
    if (workerMode || nativeMode) await startWorker();
    await health();
    for (const origin of Object.values(origins)) {
      const response = await fetch(origin + '/config.js');
      eq(response.status, 200);
      eq(response.headers.get('cache-control'), 'no-store');
      const source = await response.text();
      ok(source.includes(apiBase));
      if (workerMode) ok(!source.includes(backendBase) && !source.includes(workerKey), '三站配置只暴露 Worker origin');
    }
    let executablePath = process.env.CHROMIUM_PATH;
    let args = [];
    const portablePath = process.env.SPARTICUZ_PATH || (!executablePath && fs.existsSync(path.join(externalRuntime, '@sparticuz/chromium/build/index.js')) ? path.join(externalRuntime, '@sparticuz/chromium/build/index.js') : '');
    if (portablePath) {
      ok(!inside(fs.realpathSync(root), fs.realpathSync(portablePath)), '便携 Chromium 依赖必须位于项目外');
      const runtime = (await import(portablePath)).default;
      executablePath ||= await runtime.executablePath();
      args = runtime.args;
    }
    args = args.filter((arg) => !['--disable-web-security', '--allow-running-insecure-content', '--disable-site-isolation-trials'].includes(arg) && !arg.startsWith('--disable-features='));
    browser = await chromium.launch({ executablePath, args, headless: true, timeout: 20000 });
    runtimeInfo.chromium = browser.version();
    console.log(`浏览器：${browser.version()}`);
  });

  if (workerMode) await group('严格回源密钥、来源白名单、预检和内部路由拒绝', async () => {
    for (const [pathname, method] of [['/health', 'GET'], ['/health', 'HEAD'], ['/api/sets', 'GET'], ['/api/auth/login', 'POST'], ['/api/auth/login', 'OPTIONS'], ['/assets/live/image.png', 'GET'], ['/missing', 'DELETE']]) {
      for (const key of ['', 'invalid-worker-key']) {
        const result = await probe(`严格入口 ${method} ${pathname} ${key ? '错误密钥' : '无密钥'}`, backendBase, pathname, { method, headers: key ? { 'X-Worker-Key': key } : {} }, 401);
        eq(result.headers['cache-control'], 'no-store');
        eq(result.headers['access-control-allow-origin'], undefined);
        if (method !== 'HEAD') eq(result.data(), { error: 'invalid worker key' });
      }
    }
    const healthy = await probe('正确密钥回源健康检查', backendBase, '/health', { headers: { 'X-Worker-Key': workerKey } });
    eq(healthy.data().service, 'vps');
    const noCors = await probe('严格后端拒绝浏览器 Origin', backendBase, '/api/sets', { headers: { 'X-Worker-Key': workerKey, Origin: origins.student } }, 403);
    eq(noCors.headers['access-control-allow-origin'], undefined);
    eq((await probe('真实 Worker 健康检查', apiBase, '/health')).data(), { ok: true, edge: 'worker' });
    for (const origin of [undefined, 'null', 'https://evil.invalid', origins.student + '.evil.invalid']) {
      const result = await probe('Worker 拒绝非法来源', apiBase, '/api/sets', { headers: origin === undefined ? {} : { Origin: origin } }, 403);
      eq(result.headers['access-control-allow-origin'], undefined);
      eq(result.headers['cache-control'], 'no-store');
    }
    for (const origin of Object.values(origins)) {
      const result = await probe('三站允许 Authorization 预检', apiBase, '/api/auth/login', { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' } }, 204);
      eq(result.headers['access-control-allow-origin'], origin);
      eq(result.headers['access-control-allow-headers'], 'Content-Type, Authorization');
      eq(result.headers['cache-control'], 'no-store');
    }
    for (const header of ['X-Worker-Key', 'X-Teacher-Code', 'X-Content-Key', 'X-Worker-Client-IP']) {
      await probe(`拒绝客户端内部头 ${header}`, apiBase, '/api/auth/login', { method: 'OPTIONS', headers: { Origin: origins.bank, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': header } }, 403);
    }
    for (const pathname of ['/api/internal', '/api/internal/attempt', `/api/sets/${setId}`, '/api/stats']) {
      await probe('Worker 屏蔽内部或旧答案路由', apiBase, pathname, { headers: { Origin: origins.student } }, 404);
    }
    const wrongOptions = { ...workerOptions, bindings: { ...workerOptions.bindings, WORKER_KEY: crypto.randomBytes(32).toString('hex') } };
    try {
      await worker.setOptions(wrongOptions);
      const denied = await probe('Worker 错配回源密钥必须被严格后端拒绝', apiBase, '/api/sets', { headers: { Origin: origins.student, 'Cache-Control': 'no-store' } }, 401);
      eq(denied.data(), { error: 'invalid worker key' });
      privateCache(denied.headers);
    } finally { await worker.setOptions(workerOptions); }
    const injected = await probe('Worker 覆盖客户端伪造密钥，不透传 Origin', apiBase, '/api/sets', { headers: { Origin: origins.student, 'X-Worker-Key': 'forged', 'X-Teacher-Code': 'forged', 'Cache-Control': 'no-store' } });
    eq(injected.data(), { sets: [] });
    privateCache(injected.headers);
  });

  const bank = await newPage('bank');
  const teacher = await newPage('teacher');
  const student = await newPage('student');
  const other = await newPage('student');
  const editor = await newPage('bank');
  let saved;
  let published;
  let firstSession;
  let cachePage;

  await group('编辑独立登录、会话恢复与四类目录实体建库', async () => {
    await login(bank, 'bank', 'live-editor', passwords.staff);
    const { data } = await responseFor(bank, '/api/auth/me', () => bank.reload(), 200, 'GET');
    eq(data.user.role, 'editor');
    await route(bank, 'catalog');
    await entity(bank, 'bank', 'live-bank', '真实联调题库');
    await entity(bank, 'library', 'live-library', '真实联调题集库', 'bankId', 'live-bank');
    await entity(bank, 'pointSet', 'live-points', '真实联调考点集', 'bankId', 'live-bank');
    await entity(bank, 'point', 'live-cell', '细胞结构', 'pointSetId', 'live-points');
  });

  await group('可视化新建两题、保存草稿及连续保存回读 revision', async () => {
    await route(bank, 'sets');
    await click(bank, 'new-set');
    await fill(bank, 'setMeta', { id: setId, weekKey: 'live-week', title: '真实端到端题集', subtitle: '临时数据库隔离', durationSec: 600 });
    await field(bank, 'setMeta', 'bankId').selectOption('live-bank');
    await field(bank, 'setMeta', 'libraryId').selectOption('live-library');
    await question(bank, 0);
    await question(bank, 1);
    let result = await responseFor(bank, '/api/content/publish', () => click(bank, 'save-draft'));
    eq(result.sent.published, false);
    ok(!Object.hasOwn(result.sent, 'revision'));
    ok(result.sent.questions.every((q) => !Object.hasOwn(q, 'revision')));
    saved = result.data;
    revision(saved.revision);
    saved.questions.forEach((q) => revision(q.revision));
    eq(saved.questionCount, 2);
    eq(saved.totalScore, 10);
    eq(saved.questions.map((q) => q.knowledge), [['细胞结构'], ['细胞结构']]);
    eq(await api(bank, `/api/content/sets/${setId}`), saved);
    eq((await api(bank, `/api/sets?live_draft=${crypto.randomUUID()}`, { anonymous: true })).sets, []);
    await fill(bank, 'setMeta', { subtitle: '连续保存后的副标题' });
    result = await responseFor(bank, '/api/content/publish', () => click(bank, 'save-draft'));
    eq(result.sent.revision, saved.revision);
    eq(result.sent.questions.map((q) => q.revision), saved.questions.map((q) => q.revision));
    ok(result.data.revision !== saved.revision);
    saved = result.data;
    await status(bank, '题集已保存为未发布');
  });

  await group('教师私有未发布目录、单个及批量建号的真实部分失败', async () => {
    await login(teacher, 'teacher', 'live-teacher', passwords.staff);
    eq(await teacher.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)), ['', setId]);
    const catalog = await api(teacher, '/api/teacher/sets');
    eq(catalog.sets, [{ id: setId, title: saved.title, published: false }]);
    noAnswers(catalog);
    await route(teacher, 'students');
    await fill(teacher, 'createStudent', { studentNo: accounts.first, name: '联调学生甲', className: '联调一班', password: passwords.student });
    let result = await responseFor(teacher, '/api/teacher/students', () => teacher.locator('#createStudent button').click());
    eq(result.data.created.length, 1);
    eq(result.data.created[0].role, 'student');
    eq(result.data.created[0].showStudentNo, false);
    await fill(teacher, 'previewBatch', { rows: `${accounts.first}\t重复学号\t联调一班\t${passwords.batch}\n${accounts.second}\t联调学生乙\t联调二班\t${passwords.batch}` });
    await teacher.locator('#previewBatch button').click();
    await ready(teacher);
    ok(!(await teacher.locator('#batchPreview').textContent()).includes(passwords.batch));
    result = await responseFor(teacher, '/api/teacher/students', () => click(teacher, 'create-batch'));
    eq(result.data.created.length, 1);
    eq(result.data.errors.length, 1);
    eq(result.data.errors[0].studentNo, accounts.first);
    ok(result.sent.students.every((entry) => entry.password === passwords.batch), '批量密码保留首尾空格');
    eq(await teacher.locator('#studentRows tbody tr').count(), 2);
  });

  await group('真实发布与学生公共题面不泄漏答案和解析', async () => {
    const result = await responseFor(bank, '/api/content/publish', () => click(bank, 'publish-set'));
    eq(result.sent.revision, saved.revision);
    eq(result.sent.published, true);
    published = result.data;
    ok(published.revision !== saved.revision);
    eq(await api(bank, `/api/content/sets/${setId}`), published);
    await login(student, 'student', accounts.first, passwords.student);
    await student.locator('[data-action=start-ranked]').waitFor();
    const sets = await api(student, '/api/sets', { anonymous: true });
    eq(sets.sets.map((set) => set.id), [setId]);
    noAnswers(sets);
    noAnswers(await api(student, `/api/sets/${setId}/play`, { anonymous: true }));
    await api(student, '/api/content/catalog', { status: 403 });
    await api(student, '/api/teacher/sets', { status: 403 });
    await api(teacher, '/api/content/catalog', { status: 403 });
  });

  await group('教材原文挖空、随机选词首答与教师易混词', async () => {
    await bank.locator('[data-route=cloze]').click();
    for (const word of ['细胞核', '细胞膜', '细胞壁', '液泡']) {
      await bank.locator('[data-action=cloze-add-term]').click();
      await bank.locator('#cloze [name=name]').fill(word);
      await bank.locator('[name=pointIds][value=live-cell]').check();
    }
    await bank.locator('[data-action=cloze-add-lesson]').click();
    await bank.locator('#cloze [name=title]').fill('识别细胞结构');
    await bank.locator('#clozeText').fill('细胞核');
    await bank.locator('#clozeText').selectText();
    await bank.locator('[data-action=cloze-insert]').click();
    await responseFor(bank, '/api/content/cloze', () => bank.locator('[data-action=cloze-publish]').click());
    await bank.locator('[data-route=sets]').click();
    await student.locator('[data-route=cloze]').click();
    await student.locator('[data-action=cloze-open]').click();
    const options = student.locator('[data-action=cloze-word]');
    await options.first().waitFor();
    eq(await options.count(), 4);
    await options.filter({hasText:'液泡'}).click();
    await responseFor(student, '/api/cloze/submit', () => options.filter({hasText:'细胞核'}).click());
    await student.getByText('首次答对 0 / 1 空').waitFor();
    await student.locator('[data-route=home]').click();
    await teacher.locator('[data-route=cloze]').click();
    await teacher.locator('#clozeRows table').getByText('液泡').waitFor();
    await teacher.locator('[data-route=students]').click();
  });

  if (nativeMode) await group('D1 教材书章节折叠与练习返回恢复当前章节', async () => {
    const content = await api(bank, '/api/content/cloze');
    const original = content.lessons[0];
    const lessons = [
      { ...original, book: '真实教材甲', chapter: '第一章' },
      { ...original, id: 'live-native-section-2', title: '第二节结构', book: '真实教材甲', chapter: '第二章' },
      { ...original, id: 'live-native-section-3', title: '第三节结构', book: '真实教材甲', chapter: '第二章' },
      { ...original, id: 'live-native-section-4', title: '另一册结构', book: '真实教材乙', chapter: '第三章' },
    ];
    await api(bank, '/api/content/cloze', { body: { ...content, lessons } });
    await route(student, 'cloze');
    const books = student.locator('.cloze-book');
    eq(await books.count(), 2);
    const first = books.filter({ hasText: '真实教材甲' });
    const second = books.filter({ hasText: '真实教材乙' });
    eq(await first.getAttribute('open'), '');
    eq(await second.getAttribute('open'), null);
    const chapter = first.locator('.cloze-chapter').filter({ hasText: '第二章' });
    eq(await chapter.getAttribute('open'), null);
    await chapter.locator('summary').click();
    eq(await chapter.locator('.cloze-section').count(), 2);
    await first.locator(':scope > summary').click();
    eq(await chapter.locator('[data-action=cloze-open]').first().isVisible(), false);
    await first.locator(':scope > summary').click();
    await chapter.locator('[data-id=live-native-section-2]').click();
    await student.locator('[data-action=cloze-word]').first().waitFor();
    await click(student, 'cloze-list');
    eq(await chapter.getAttribute('open'), '');
    eq(await first.getAttribute('open'), '');
    eq(await second.getAttribute('open'), null);
    ok(await chapter.locator('[data-id=live-native-section-2]').isVisible(), '练习返回恢复当前教材章节');
    await route(student, 'home');
  });

  if (workerMode || nativeMode) await group('真实 Cache API 的 MISS/HIT、跨来源、TTL、私有及错误 BYPASS', () => publicCaches(student, teacher, bank));

  await group('公共目录 default、浏览器本地缓存与独立上下文网络读取', async () => {
    cachePage = await browserCatalogCaches(student);
  });

  await group('学生整卷首答锁定、权威判题交卷与 50% 结果持久化', async () => {
    const start = await responseFor(student, '/api/practice/start', () => click(student, 'start-ranked'));
    noAnswers(start.data);
    firstSession = start.data.sessionId;
    eq(start.sent.mode, 'ranked');
    eq(Object.keys(start.sent).sort(), ['level', 'mode', 'requestId', 'setId']);
    ok(/^[0-9a-f-]{36}$/.test(start.sent.requestId));
    eq((await api(student, '/api/practice/start', { body: start.sent })).sessionId, firstSession);
    eq(await student.locator('.question-text img').count(), 0);
    eq(await student.locator('.question-text').textContent(), published.questions[0].stem);
    ok(!(await student.locator('#content').textContent()).includes(explanations[0]));
    const checked = await responseFor(student, '/api/check', () => student.locator('[data-action=answer][data-answer=A]').click());
    eq(checked.data.isCorrect, true);
    eq(checked.data.explanation, explanations[0]);
    ok(!JSON.stringify(checked.data).includes(explanations[1]));
    eq(await student.locator('[data-action=answer]:disabled').count(), 4);
    eq(await api(student, '/api/check', { body: { sessionId: firstSession, qid: questionIds[0], answer: 'B' } }), checked.data);
    await click(student, 'next');
    const wrong = await responseFor(student, '/api/check', () => student.locator('[data-action=answer][data-answer=A]').click());
    eq(wrong.data.isCorrect, false);
    eq(wrong.data.correctAnswer, 'B');
    const submitted = await responseFor(student, '/api/submit', () => click(student, 'submit-quiz'));
    eq(submitted.sent, { sessionId: firstSession });
    eq([submitted.data.correct, submitted.data.total, submitted.data.accuracy, submitted.data.baseScore, submitted.data.score, submitted.data.ranked], [1, 2, 0.5, 4, 4, true]);
    eq(await student.locator('.stat strong').nth(2).textContent(), '50%');
    eq(await api(student, '/api/submit', { body: submitted.sent }), submitted.data);
    await student.locator('.review summary').first().click();
    eq(await student.locator('.review').first().locator('.answer-option').count(), 4);
    await click(student, 'go-history');
    const progress = await api(student, `/api/me/progress?set=${setId}`);
    eq(progress.history.length, 1);
    eq(progress.history[0].id, firstSession);
    eq(Object.keys(progress.attempts).sort(), questionIds);
    eq(await student.locator('#content table').first().locator('tbody tr').count(), 1);
  });

  await group('榜单隐私开关、脱敏、跨学生隔离与自由练习不上榜', async () => {
    await route(student, 'board');
    let board = await api(student, `/api/board?set=${setId}`);
    eq(board.rows.length, 1);
    eq(board.rows[0].studentNo, '');
    eq(await student.locator('#boardRows tbody tr td').nth(3).textContent(), '不公开');
    await route(student, 'account');
    await student.locator('#profileForm [name=showStudentNo]').check();
    let result = await responseFor(student, '/api/auth/profile', () => student.locator('#profileForm button').click());
    eq(result.data.user.showStudentNo, true);
    result = await responseFor(student, '/api/auth/me', () => student.reload(), 200, 'GET');
    eq(result.data.user.showStudentNo, true);
    await route(student, 'board');
    board = await api(student, `/api/board?set=${setId}`);
    eq(board.rows[0].studentNo, '20261207**');
    eq(await student.locator('#boardRows tbody tr td').nth(3).textContent(), '20261207**');
    ok(!JSON.stringify(board).includes(accounts.first), '榜单响应不包含完整学号');
    await login(other, 'student', accounts.second, passwords.batch);
    const initial = await api(other, `/api/me/progress?set=${setId}`);
    eq(initial.history, []);
    eq(initial.attempts, {});
    await route(other, 'board');
    board = await api(other, `/api/board?set=${setId}`);
    eq(board.rows.map((row) => row.isMe), [false]);
    await route(other, 'home');
    await responseFor(other, '/api/practice/start', () => click(other, 'start-practice'));
    await responseFor(other, '/api/check', () => other.locator('[data-action=answer][data-answer=A]').click());
    await click(other, 'next');
    await responseFor(other, '/api/check', () => other.locator('[data-action=answer][data-answer=B]').click());
    const submitted = await responseFor(other, '/api/submit', () => click(other, 'submit-quiz'));
    eq([submitted.data.accuracy, submitted.data.baseScore, submitted.data.score, submitted.data.ranked], [1, 10, 12, false]);
    eq(await other.locator('.stat strong').nth(2).textContent(), '100%');
    board = await api(other, `/api/board?set=${setId}`);
    eq(board.rows.length, 1);
    eq(board.rows[0].studentNo, '20261207**');
    eq((await api(other, `/api/me/progress?set=${setId}`)).history.length, 1);
    eq((await api(student, `/api/me/progress?set=${setId}`)).history.length, 1);
    await route(student, 'account');
    await student.locator('#profileForm [name=showStudentNo]').uncheck();
    await responseFor(student, '/api/auth/profile', () => student.locator('#profileForm button').click());
    await route(other, 'board');
    eq((await api(other, `/api/board?set=${setId}`)).rows[0].studentNo, '');
    eq(await other.locator('#boardRows tbody tr td').nth(3).textContent(), '不公开');
  });

  await group('教师真实统计、考点比例、班级筛选和完整学号练习记录', async () => {
    await route(teacher, 'stats');
    await teacher.locator('#statsContent table').waitFor();
    const stats = await api(teacher, `/api/teacher/stats?set=${setId}`);
    eq([stats.attempts, stats.students, stats.avgScore, stats.maxScore, stats.minScore], [2, 2, 7, 10, 4]);
    eq(stats.questions.map((q) => [q.answered, q.correct, q.accuracy]), [[2, 2, 1], [2, 1, 0.5]]);
    eq(stats.knowledge.map((k) => [k.name, k.answered, k.correct, k.accuracy]), [['细胞结构', 4, 3, 0.75]]);
    eq(await teacher.locator('#statsContent tbody tr td:nth-child(5)').allTextContents(), ['100%', '50%']);
    eq(await teacher.locator('#statsContent .bar-row strong').allTextContents(), ['75%']);
    eq(await teacher.locator('#statsContent .progress span').evaluateAll((nodes) => nodes.map((node) => node.style.width)), ['75%']);
    await choose(teacher, 'classFilter', '联调一班');
    eq(await teacher.locator('#statsContent tbody tr td:nth-child(5)').allTextContents(), ['100%', '0%']);
    eq(await teacher.locator('#statsContent .bar-row strong').allTextContents(), ['50%']);
    await route(teacher, 'attempts');
    eq(await teacher.locator('#attemptRows tbody tr').count(), 1);
    ok((await teacher.locator('#attemptRows').textContent()).includes(accounts.first));
    ok(!(await teacher.locator('#attemptRows').textContent()).includes(accounts.second));
    await choose(teacher, 'classFilter', '');
    eq(await teacher.locator('#attemptRows tbody tr').count(), 2);
    ok((await teacher.locator('#attemptRows').textContent()).includes(accounts.second));
    await click(teacher, 'refresh');
    eq(await teacher.locator('[name=setFilter]').inputValue(), setId);
  });

  await group('教师重置密码撤销真实会话，学生 401 清理后重新登录保留历史', async () => {
    await route(teacher, 'students');
    const row = teacher.locator('#studentRows tbody tr').filter({ hasText: accounts.second });
    await row.locator('[data-action=reset-password]').click();
    await fill(teacher, 'resetPasswordForm', { password: passwords.reset });
    await responseFor(teacher, '/api/teacher/students/reset-password', () => teacher.locator('#resetPasswordForm button').first().click());
    await status(teacher, '所有会话已撤销');
    await responseFor(other, '/api/me/progress', () => route(other, 'history'), 401, 'GET');
    await other.locator('#loginForm').waitFor();
    eq(await other.evaluate(() => sessionStorage.length), 0);
    await login(other, 'student', accounts.second, passwords.reset);
    eq((await api(other, `/api/me/progress?set=${setId}`)).history.length, 1);
  });

  await group('两个独立编辑会话制造题集 409，保留草稿且数据库无部分写入', async () => {
    const original = await openSet(bank);
    await login(editor, 'bank', 'live-editor', passwords.staff);
    const remote = await openSet(editor);
    eq(remote.revision, original.revision);
    ok(await bank.evaluate(() => sessionStorage.getItem('bq_bank_token')) !== await editor.evaluate(() => sessionStorage.getItem('bq_bank_token')), '两个编辑标签页使用不同真实会话');
    await fill(bank, 'setMeta', { title: '冲突保留的本地标题', subtitle: '本地副标题' });
    await fill(bank, 'questionForm', { stem: '冲突保留的本地题干', optionC: '本地选项', explanation: '本地未提交解析' });
    const values = await draftValues(bank);
    await fill(editor, 'setMeta', { subtitle: '另一编辑会话已提交' });
    const updated = await responseFor(editor, '/api/content/publish', () => click(editor, 'save-draft'));
    ok(updated.data.revision !== original.revision);
    const before = { set: await api(editor, `/api/content/sets/${setId}`), questions: await api(editor, '/api/content/questions?bank=live-bank') };
    for (const action of ['save-draft', 'publish-set']) {
      const rejected = await responseFor(bank, '/api/content/publish', () => click(bank, action), 409);
      eq(rejected.sent.revision, original.revision);
      ok(rejected.data.error.includes('revision'));
      eq(await draftValues(bank), values);
      eq({ set: await api(editor, `/api/content/sets/${setId}`), questions: await api(editor, '/api/content/questions?bank=live-bank') }, before);
    }
    await retainDraft(bank, values);
    await click(bank, 'back-sets');
    const reloaded = await openSet(bank);
    eq(reloaded, before.set);
    eq(await field(bank, 'setMeta', 'subtitle').inputValue(), '另一编辑会话已提交');
    const republished = await responseFor(bank, '/api/content/publish', () => click(bank, 'publish-set'));
    eq(republished.sent.revision, before.set.revision);
  });

  await group('单题真实连续保存和过期 revision 的两次 409 不覆盖新内容', async () => {
    await openSingle(bank);
    await openSingle(editor);
    const original = (await api(editor, '/api/content/questions?bank=live-bank')).questions.find((q) => q.id === questionIds[0]);
    await fill(bank, 'questionForm', { stem: '单题冲突本地题干', source: '单题本地来源', optionD: '单题本地选项' });
    const values = await draftValues(bank);
    let previous = original;
    for (const source of ['另一编辑单题来源一', '另一编辑单题来源二']) {
      await fill(editor, 'questionForm', { source });
      const result = await responseFor(editor, '/api/content/questions', () => editor.locator('#questionForm button[type=submit]').click());
      eq(result.sent.revision, previous.revision);
      ok(result.data.revision !== previous.revision);
      previous = result.data;
      await status(editor, '单题已保存');
    }
    const before = { set: await api(editor, `/api/content/sets/${setId}`), questions: await api(editor, '/api/content/questions?bank=live-bank') };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await responseFor(bank, '/api/content/questions', () => bank.locator('#questionForm button[type=submit]').click(), 409);
      eq(result.sent.revision, original.revision);
      ok(result.data.error.includes('revision'));
      eq(await draftValues(bank), values);
      eq({ set: await api(editor, `/api/content/sets/${setId}`), questions: await api(editor, '/api/content/questions?bank=live-bank') }, before);
    }
    await route(bank, 'sets');
  });

  await group('新题集复用过期单题返回 409，不创建题集或提前写入新题', async () => {
    await click(bank, 'new-set');
    await fill(bank, 'setMeta', { id: 'live-conflict-new', weekKey: 'live-conflict-week', title: '复用冲突草稿' });
    await field(bank, 'setMeta', 'bankId').selectOption('live-bank');
    await field(bank, 'setMeta', 'libraryId').selectOption('live-library');
    await question(bank, 0, 'live-rollback-q');
    await click(bank, 'open-reuse');
    await bank.locator('#reuseResults tbody tr').filter({ hasText: questionIds[0] }).locator('[data-action=reuse-question]').click();
    await ready(bank);
    await fill(bank, 'questionForm', { source: '本地复用未保存来源' });
    const values = await draftValues(bank);
    await fill(editor, 'questionForm', { source: '复用后远端再次更新' });
    await responseFor(editor, '/api/content/questions', () => editor.locator('#questionForm button[type=submit]').click());
    const before = { catalog: await api(editor, '/api/content/catalog'), questions: await api(editor, '/api/content/questions?bank=live-bank') };
    const rejected = await responseFor(bank, '/api/content/publish', () => click(bank, 'save-draft'), 409);
    ok(!Object.hasOwn(rejected.sent, 'revision'));
    ok(rejected.data.error.includes('revision'));
    eq(await draftValues(bank), values);
    eq({ catalog: await api(editor, '/api/content/catalog'), questions: await api(editor, '/api/content/questions?bank=live-bank') }, before);
    ok(!before.catalog.sets.some((set) => set.id === 'live-conflict-new'));
    ok(!before.questions.questions.some((q) => q.id === 'live-rollback-q'));
    await retainDraft(bank, values);
    await click(bank, 'back-sets');
  });

  await group('下架的真实 30 秒缓存窗口、过期回源与教师历史保留', async () => {
    const query = `?live_unpublish=${crypto.randomUUID()}`;
    const windows = [];
    for (const pathname of ['/api/sets', '/api/banks', `/api/sets/${setId}/play`]) {
      const target = pathname + query;
      const started = Date.now();
      const warm = await browserRead(cachePage, target);
      eq(warm.network.cached, false);
      if (workerMode || nativeMode) eq(warm.response.headers()['x-edge-cache'], 'MISS');
      noAnswers(warm.data);
      ok(JSON.stringify(warm.data).includes(setId), '下架前预热数据包含已发布题集');
      windows.push({ pathname, target, started, data: warm.data });
    }
    await responseFor(bank, '/api/content/unpublish', () => bank.locator(`[data-action=unpublish][data-id="${setId}"]`).click());
    const unpublishedAt = Date.now();
    await route(student, 'home');
    eq(await student.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)), ['', setId], 'TTL 内不要求浏览器公共目录立即移除题集');
    for (const entry of windows) {
      const stale = await browserRead(cachePage, entry.target);
      eq(stale.network.cached, true, '下架后 TTL 内浏览器仍复用公共响应');
      eq(stale.data, entry.data);
      ok(Date.now() - entry.started < 30000, '旧响应仅在真实 30 秒新鲜期内验证');
      const current = await probe('下架窗口内真实网络读取', apiBase, entry.target, { headers: { Origin: origins.student } }, workerMode || nativeMode || !entry.pathname.endsWith('/play') ? 200 : 404);
      if (workerMode || nativeMode) {
        eq(current.headers['x-edge-cache'], 'HIT');
        eq(current.data(), entry.data, '下架不会同步清除已写入的公共边缘缓存');
      } else if (entry.pathname.endsWith('/play')) eq(current.headers['cache-control'], 'no-store');
      else ok(!JSON.stringify(current.data()).includes(setId), `无边缘缓存，实时返回下架结果：${JSON.stringify(current.data())}`);
      const fresh = await probe('新缓存键确认后端已立即下架', apiBase, entry.target + '&fresh=1', { headers: { Origin: origins.student } }, entry.pathname.endsWith('/play') ? 404 : 200);
      ok(!JSON.stringify(fresh.data()).includes(setId));
      if (entry.pathname.endsWith('/play')) {
        if (workerMode || nativeMode) privateCache(fresh.headers);
        else eq(fresh.headers['cache-control'], 'no-store');
      } else eq(fresh.headers['cache-control'], 'public, max-age=30');
    }
    const denied = await api(student, '/api/practice/start', { body: { setId, level: '', mode: 'practice', requestId: crypto.randomUUID() }, status: 400 });
    ok(denied.error.includes('未发布'), '即使目录缓存尚在，新练习也立即被服务端拒绝');
    await route(teacher, 'stats');
    eq(await teacher.locator('[name=setFilter]').inputValue(), setId);
    eq((await api(teacher, '/api/teacher/sets')).sets, [{ id: setId, title: '真实端到端题集', published: false }]);
    eq((await api(teacher, `/api/teacher/stats?set=${setId}`)).attempts, 2);
    eq(await teacher.locator('#statsContent tbody tr td:nth-child(5)').allTextContents(), ['100%', '50%']);
    await delay(Math.max(0, unpublishedAt + 31000 - Date.now()));
    for (const entry of windows) {
      const expired = await browserRead(cachePage, entry.target, entry.pathname.endsWith('/play') ? 404 : 200);
      eq(expired.network.cached, false, '真实 TTL 到期后浏览器重新发出网络请求');
      ok(!JSON.stringify(expired.data).includes(setId));
      if (workerMode || nativeMode) eq(expired.response.headers()['x-edge-cache'], entry.pathname.endsWith('/play') ? 'BYPASS' : 'MISS');
      cacheWindows.push({ path: entry.pathname, ttl: 30, staleBrowserCache: true, staleEdgeCache: workerMode || nativeMode ? 'HIT' : null, elapsedSinceUnpublishMs: Date.now() - unpublishedAt, expiredStatus: expired.response.status(), expiredEdgeCache: expired.response.headers()['x-edge-cache'] || null, expiredBrowserCache: expired.network.cached });
    }
    await click(student, 'refresh');
    eq(await student.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)), ['']);
    ok((await student.locator('#content').textContent()).includes('暂无可用题集'));
    for (let attempt = 0; attempt < 2; attempt++) {
      const missing = await browserRead(cachePage, `/api/sets/${setId}/play` + query, 404);
      eq(missing.network.cached, false, '下架后的 404 连续请求均不进浏览器缓存');
    }
  });

  await group('三站真实跨域 Bearer、预检、私有缓存及页面错误核对', async () => {
    for (const { page, site } of pages) fetchAudit.push(...(await page.evaluate(() => window.__liveFetches)).map((entry) => ({ site, ...entry })));
    await Promise.all([...pendingAudit]);
    eq(pageErrors, []);
    eq(networkErrors, []);
    eq(credentialLeaks, [], '浏览器请求、响应与静态资源不泄漏网关密钥');
    eq(unexpectedTargets, [], '三站全部 API 请求只经过 Worker，不直连后端');
    eq(audit.filter((entry) => entry.status === 409).length, 5);
    eq(audit.filter((entry) => entry.status >= 400 && !expectedErrors.has(entry.response)).map(({ site, path, status }) => ({ site, path, status })), []);
    for (const site of ['bank', 'student', 'teacher']) {
      const requests = audit.filter((entry) => entry.site === site);
      const options = preflights.filter((entry) => entry.site === site);
      ok(options.length > 0, `${site} 发生真实 CORS 预检`);
      for (const entry of options) {
        eq(entry.status, 204);
        eq(entry.origin, origins[site]);
        eq(entry.allowOrigin, origins[site]);
      }
      for (const entry of requests) {
        if (entry.cached) ok(publicRequest(entry), '本地复用必须有 CDP 缓存证据且为公共成功 GET');
        else eq(entry.origin, origins[site]);
        eq(entry.allowOrigin, origins[site]);
        eq(entry.legacy, false);
        if (entry.method === 'OPTIONS') eq(entry.cache, 'no-store');
        else if (publicRequest(entry)) {
          eq(entry.cache, `public, max-age=${publicTtl(entry.path)}`);
          if (workerMode || nativeMode) ok(['MISS', 'HIT'].includes(entry.edgeCache), '匿名公共 GET 允许 MISS/HIT，不强制 BYPASS');
        } else {
          if (workerMode || nativeMode) privateCache({ 'x-edge-cache': entry.edgeCache, 'cache-control': entry.cache, 'cdn-cache-control': entry.cdnCache, 'cloudflare-cdn-cache-control': entry.cloudflareCache });
          else eq(entry.cache, 'no-store');
        }
        if (entry.method !== 'OPTIONS' && entry.path !== '/api/auth/login' && !publicTtl(entry.path)) eq(entry.bearer, true);
      }
    }
    ok(fetchAudit.length > 0);
    for (const entry of fetchAudit) {
      const publicGet = entry.method === 'GET' && publicTtl(entry.path) > 0 && !entry.bearer;
      eq(entry.cache, publicGet ? 'default' : 'no-store', '检查前端实际传入 fetch 的缓存模式');
      eq(entry.credentials, 'omit');
      eq(entry.cacheControl, false);
      eq(entry.pragma, false);
    }
    const localHits = browserNetwork.filter((entry) => entry.cached && entry.method !== 'OPTIONS');
    ok(localHits.length > 0, '存在真实浏览器公共缓存命中');
    for (const entry of localHits) {
      ok(entry.status === 200 && publicTtl(entry.path) > 0, '只有公共成功响应进入浏览器缓存');
      eq(entry.cache, `public, max-age=${publicTtl(entry.path)}`);
    }
    if (workerMode || nativeMode) for (const pathname of ['/api/sets', '/api/banks']) ok(browserNetwork.some((entry) => entry.path === pathname && entry.method === 'GET' && !entry.cached && entry.edgeCache === 'HIT'), `${pathname} 浏览器通过真实网络命中公共边缘缓存`);
    eq(processes.length, nativeMode ? 3 : 4);
    ok(processes.every(({ stopped }) => !stopped), '全部真实服务在验证结束前存活');
    if (nativeMode) eq((await (await worker.getD1Database('DB')).prepare('SELECT count(*) AS n FROM users').first()).n, 4);
    else ok(fs.existsSync(path.join(temporary, 'data/bq.sqlite3')));
    if (workerMode) {
      eq((await worker.ready).origin, apiBase);
      for (const { page } of pages) {
        const values = await page.evaluate(() => JSON.stringify({ session: { ...sessionStorage }, local: { ...localStorage }, cookie: document.cookie }));
        ok(!values.includes(workerKey), '浏览器存储不包含网关密钥');
      }
      for (const name of fs.readdirSync(artifacts)) ok(!fs.readFileSync(path.join(artifacts, name)).includes(Buffer.from(workerKey)), '日志不包含网关密钥');
    }
  });
}

function cleanup() {
  cleanupPromise ||= (async () => {
    let browserError;
    let workerError;
    if (browser) await browser.close().catch((error) => { browserError = error; });
    if (worker) await worker.dispose().then(() => { workerStopped = true; }).catch((error) => { workerError = error; });
    for (const { child, stopped } of processes) if (!stopped) child.kill('SIGTERM');
    for (const record of processes) {
      if (!record.stopped) {
        const timer = setTimeout(() => record.child.kill('SIGKILL'), 5000);
        try { await record.exited; } finally { clearTimeout(timer); }
      }
    }
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    ok(processes.every(({ stopped }) => stopped), '四个服务子进程全部退出');
    if (worker) ok(workerStopped, 'Miniflare/workerd 运行时已释放');
    if (temporary) ok(!fs.existsSync(temporary), '临时数据库、WAL/SHM 与 Worker 缓存已清理');
    if (browserError) throw new Error(`关闭浏览器失败：${redact(browserError.message)}`);
    if (workerError) throw new Error(`关闭 Worker 失败：${redact(workerError.message)}`);
  })();
  return cleanupPromise;
}

process.once('exit', () => { for (const { child, stopped } of processes) if (!stopped) child.kill('SIGKILL'); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  failure ||= new Error(`收到 ${signal}`);
  void cleanup().finally(() => process.exit(1));
});

const deadline = setTimeout(() => {
  failure ||= new Error(`测试整体超时，当前流程：${stage}`);
  console.error(redact(failure.message));
  void cleanup().finally(() => process.exit(1));
}, 180000);

main().catch(async (error) => {
  failure = error;
  console.error(`FAIL ${stage}\n${redact(error.stack || error)}`);
  for (const { page, site } of pages) {
    if (page.isClosed()) continue;
    console.error(JSON.stringify({ site, url: page.url(), status: await page.locator('#status').textContent({ timeout: 1000 }).catch(() => '') }));
  }
}).finally(async () => {
  try { await cleanup(); } catch (error) { failure ||= error; console.error(redact(error.stack || error)); }
  clearTimeout(deadline);
  const report = {
    passed: !failure, mode: nativeMode ? 'native' : workerMode ? 'worker' : 'direct', runtime: runtimeInfo,
    backendEntry: nativeMode ? 'worker/src/native.mjs' : workerMode ? 'server/deploy/serve.py' : 'server/app.py', backendBase: nativeMode ? null : backendBase, apiBase, origins,
    groups: results.length, checks, browserApiRequests: audit.filter((entry) => entry.method !== 'OPTIONS').length,
    preflights: preflights.length, directRequests,
    conflicts: audit.filter((entry) => entry.status === 409).length, pageErrors, networkErrors,
    servicesStopped: processes.every(({ stopped }) => stopped) && (!worker || workerStopped), workerStopped: worker ? workerStopped : null,
    temporaryDataRemoved: !temporary || !fs.existsSync(temporary), credentialLeaks, unexpectedTargets, probes,
    browserCacheHits: browserNetwork.filter((entry) => entry.cached && entry.method !== 'OPTIONS').length,
    browserEdgeCache: Object.fromEntries(['MISS', 'HIT', 'BYPASS'].map((state) => [state, browserNetwork.filter((entry) => entry.method !== 'OPTIONS' && !entry.cached && entry.edgeCache === state).length])),
    fetchModes: Object.fromEntries(['default', 'no-store'].map((mode) => [mode, fetchAudit.filter((entry) => entry.cache === mode).length])),
    cacheWindows, browserNetwork,
    results, ...(failure ? { failedStage: stage, error: redact(failure.stack || failure) } : {}),
  };
  if (artifacts) fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(`${failure ? 'FAIL' : 'PASS'} ${report.groups} 组流程，${checks} 项断言，${report.browserApiRequests} 次真实浏览器 API 请求，${report.preflights} 次预检，${report.conflicts} 次预期 409`);
  if (artifacts) console.log(`结果报告：${path.join(artifacts, 'result.json')}`);
  process.exitCode = failure ? 1 : 0;
});
