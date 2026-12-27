import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { accountValues } from '../src/auth.mjs';

const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || '/tmp/btze-web-worker-runtime/node_modules/miniflare');
const origin = 'http://localhost';
const password = 'Native-integration-password-1';

async function fixture(t) {
  const source = new URL('../src/', import.meta.url);
  const mf = new Miniflare({
    compatibilityDate: '2026-07-01',
    scriptPath: new URL('native.mjs', source).pathname,
    modules: ['native.mjs', ...readdirSync(source).filter(name => /\.(mjs|js)$/.test(name) && name !== 'native.mjs')].map(name => ({
      type: 'ESModule', path: new URL(name, source).pathname, contents: readFileSync(new URL(name, source), 'utf8'),
    })),
    bindings: { ALLOWED_ORIGINS: origin }, d1Databases: ['DB'], r2Buckets: ['IMAGES'],
  });
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    const statements = JSON.parse(execFileSync('python3', ['-c',
      'import sys,sqlite3,json; a=[]; p=""\nfor l in sys.stdin:\n p+=l\n if sqlite3.complete_statement(p): a.append(p); p=""\nprint(json.dumps(a))',
    ], { input: readFileSync(new URL(file, migrations), 'utf8'), encoding: 'utf8' }));
    await DB.batch(statements.map(sql => DB.prepare(sql)));
  }
  for (const role of ['editor', 'teacher', 'student']) {
    const values = await accountValues({ studentNo: role, name: `${role}姓名`, className: '一班', password }, role);
    await DB.prepare('INSERT INTO users (id, student_no, name, class_name, role, nickname, password_hash) VALUES (?,?,?,?,?,?,?)').bind(...values).run();
  }
  async function call(path, body, token, options = {}) {
    const method = options.method || (body === undefined ? 'GET' : 'POST');
    const headers = { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers };
    if (method !== 'OPTIONS' && (headers.Authorization || headers['Content-Type'])) {
      const preflight = await mf.dispatchFetch(`${origin}${path}`, { method: 'OPTIONS', headers: {
        Origin: headers.Origin, 'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': [headers.Authorization && 'authorization', headers['Content-Type'] && 'content-type'].filter(Boolean).join(', '),
      } });
      assert.equal(preflight.status, 204, `OPTIONS ${path}: ${await preflight.text()}`);
      assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), headers.Origin);
      assert.equal(preflight.headers.get('Cache-Control'), 'no-store');
    }
    const response = await mf.dispatchFetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    if (headers.Origin === origin) {
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin, `${method} ${path} CORS`);
      assert.match(response.headers.get('Vary') || '', /Origin/i);
    }
    if (!path.startsWith('/assets/') && !/^\/api\/(banks|sets|sets\/[^/]+\/play)$/.test(path) || response.status >= 400) {
      assert.equal(response.headers.get('Cache-Control'), 'no-store', `${method} ${path} sensitive cache`);
    }
    return { status: response.status, data, response };
  }
  async function ok(path, body, token) {
    const result = await call(path, body, token);
    assert.equal(result.status, 200, `${path}: HTTP ${result.status} ${JSON.stringify(result.data)}`);
    return result.data;
  }
  return { DB, call, ok };
}

function noAnswers(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!['answer', 'explanation'].includes(key), `公开数据泄漏 ${key}`);
    noAnswers(child);
  }
}

test('native 完整 HTTP/CORS：真实认证、全卷交卷、统计、教材与 R2', async t => {
  const { DB, call, ok } = await fixture(t);
  const tokens = {};
  for (const role of ['editor', 'teacher', 'student']) {
    const login = await ok('/api/auth/login', { studentNo: role, password });
    assert.equal(login.user.role, role);
    tokens[role] = login.token;
    const session = await DB.prepare('SELECT token_hash FROM sessions WHERE user_id=?').bind(login.user.id).first();
    assert.match(session.token_hash, /^[a-f0-9]{64}$/);
    assert.notEqual(session.token_hash, login.token);
  }
  const { editor, teacher, student } = tokens;
  const questions = ['A', 'B'].map((answer, i) => ({ id: `native-q${i}`, number: i + 1, stem: `题${i}`, options: { A: '甲', B: '乙', C: '丙', D: '丁' }, answer, explanation: '不可公开的解析', knowledge: [], score: 10, level: `L${i + 1}` }));
  await ok('/api/content/publish', { id: 'native-set', title: '原生集成试卷', bankId: 'bank_bio', libraryId: 'lib_weekly', durationSec: 300, published: true, questions }, editor);
  for (const path of ['/api/banks', '/api/sets', '/api/sets/native-set/play']) noAnswers(await ok(path));
  const started = await ok('/api/practice/start', { setId: 'native-set', requestId: 'native-start' }, student);
  assert.equal(started.questions.length, 2);
  for (const question of started.questions) {
    assert.ok(!('answer' in question)); assert.ok(!('explanation' in question));
  }
  const submission = { sessionId: started.sessionId, answers: { 'native-q0': ' a ', 'native-q1': 'b' }, score: 99999, correct: 999 };
  const result = await ok('/api/submit', submission, student);
  assert.equal(result.correct, 2); assert.equal(result.baseScore, 20); assert.equal(result.score, 22); assert.equal(result.accuracy, 1);
  assert.deepEqual(result.detail.map(row => row.userAnswer), ['A', 'B']);
  assert.deepEqual(await ok('/api/submit', submission, student), result);
  assert.equal((await ok('/api/me/progress?set=native-set', undefined, student)).history.length, 1);
  assert.equal((await ok('/api/board?set=native-set')).rows.length, 1);
  assert.equal((await ok('/api/teacher/stats?set=native-set', undefined, teacher)).attempts, 1);
  await ok('/api/content/point-sets', { id: 'native-ps', name: '细胞', bankId: 'bank_bio' }, editor);
  await ok('/api/content/points', { id: 'native-point', name: '细胞结构', pointSetId: 'native-ps' }, editor);
  await ok('/api/content/cloze', {
    revision: '0', terms: ['细胞核', '液泡', '线粒体', '细胞壁'].map((name, i) => ({ id: `native-t${i}`, name, aliases: [], pointIds: ['native-point'], enabled: true })),
    lessons: [{ id: 'native-lesson', title: '细胞结构', book: '必修一', chapter: '第一章', text: '遗传信息位于{{1}}', published: true, blanks: [{ termId: 'native-t0', pointId: 'native-point', prefer: [], exclude: [] }] }],
  }, editor);
  assert.equal((await ok('/api/cloze', undefined, student)).lessons.length, 1);
  const pack = await ok('/api/cloze/native-lesson', undefined, student);
  const cloze = await ok('/api/cloze/submit', { lessonId: 'native-lesson', revision: pack.revision, requestId: 'native-cloze', answers: ['native-t1'] }, student);
  assert.deepEqual(cloze, { correct: 0, total: 1 });
  const attempts = (await ok('/api/teacher/cloze?className=一班', undefined, teacher)).attempts;
  assert.equal(attempts.length, 1); assert.equal(attempts[0].mistakes[0].chosen, '液泡');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');
  const upload = await ok('/api/content/upload-image', { fileName: 'native.png', contentBase64: bytes.toString('base64') }, editor);
  const image = await call(upload.image);
  assert.equal(image.status, 200); assert.equal(image.response.headers.get('Content-Type'), 'image/png'); assert.deepEqual(image.data, bytes);
  for (const [path, body] of [['/api/me/progress'], ['/api/teacher/stats?set=native-set'], ['/api/content/catalog'], ['/api/cloze'], ['/api/practice/start', { setId: 'native-set' }]]) {
    assert.equal((await call(path, body)).status, 401, path);
  }
  for (const [path, token] of [['/api/content/catalog', student], ['/api/content/catalog', teacher], ['/api/teacher/stats?set=native-set', student], ['/api/teacher/cloze', editor]]) {
    assert.equal((await call(path, undefined, token)).status, 403, path);
  }
  const denied = await call('/api/sets', undefined, undefined, { headers: { Origin: 'https://untrusted.example' } });
  assert.equal(denied.status, 403); assert.equal(denied.response.headers.get('Access-Control-Allow-Origin'), null);
  const preflight = await call('/api/submit', undefined, undefined, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'DELETE' } });
  assert.equal(preflight.status, 403);
  await ok('/api/auth/logout', {}, student);
  assert.equal((await call('/api/auth/me', undefined, student)).status, 401);
  assert.equal((await call('/api/submit', submission, student)).status, 401);
  assert.equal((await ok('/api/auth/me', undefined, teacher)).user.role, 'teacher');
});
