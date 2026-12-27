import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { accountValues, authenticate, handleAuth } from '../src/auth.mjs';

const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || 'miniflare');
const secret = 'Test-password-1';
const entry = new URL('./auth-runtime.mjs', import.meta.url).pathname;
const source = new URL('../src/auth.mjs', import.meta.url).pathname;
const wrapper = `import { authenticate, handleAuth } from '../src/auth.mjs';
export default { async fetch(request, env) {
  try {
    const path = new URL(request.url).pathname;
    const method = request.method;
    const user = await authenticate(env, request);
    const body = method === 'POST' ? await request.json() : {};
    const result = await handleAuth({ env, request, path, method, user, body });
    return Response.json(result ?? { error: '接口不存在' }, { status: result === undefined ? 404 : 200 });
  } catch (error) { return Response.json({ error: error.message }, { status: error.status || 500 }); }
} };`;

async function fixture(t) {
  const mf = new Miniflare({
    compatibilityDate: '2026-07-01',
    scriptPath: entry,
    modules: [
      { type: 'ESModule', path: entry, contents: wrapper },
      { type: 'ESModule', path: source, contents: readFileSync(source, 'utf8') },
    ],
    d1Databases: ['DB'],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    const statements = JSON.parse(execFileSync('python3', ['-c',
      'import sys, sqlite3, json; statements=[]; pending=""\nfor line in sys.stdin:\n pending+=line\n if sqlite3.complete_statement(pending):\n  statements.append(pending); pending=""\nprint(json.dumps(statements))',
    ], { input: readFileSync(new URL(file, migrations), 'utf8'), encoding: 'utf8' }));
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
  async function seed(number, role = 'student', encoded) {
    const values = await accountValues({ studentNo: number, name: `姓名${number}`, className: '一班', password: secret }, role);
    if (encoded) values[6] = encoded;
    await db.prepare('INSERT INTO users (id, student_no, name, class_name, role, nickname, password_hash) VALUES (?,?,?,?,?,?,?)').bind(...values).run();
    return values[0];
  }
  async function call(path, body, token, ip = '192.0.2.1', extraHeaders = {}) {
    const headers = { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await mf.dispatchFetch(`http://localhost${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  async function login(number, password = secret, ip) {
    const result = await call('/api/auth/login', { studentNo: number, password }, undefined, ip);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  return { db, seed, call, login };
}

test('四种角色登录、Python 密码兼容、令牌哈希及会话有效期', async t => {
  const { db, seed, login, call } = await fixture(t);
  const encoded = execFileSync('python3', ['-c', 'from server.auth import _hash_password; print(_hash_password("Test-password-1"))'], {
    cwd: new URL('../../', import.meta.url), env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8',
  }).trim();
  for (const role of ['student', 'teacher', 'editor', 'admin']) {
    await seed(role, role, encoded);
    const session = await login(role);
    assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(Object.keys(session.user).sort(), ['className', 'id', 'name', 'role', 'showStudentNo', 'studentNo']);
    assert.equal(session.user.role, role);
    assert.deepEqual((await call('/api/auth/me', undefined, session.token)).data, { user: session.user });
    const stored = await db.prepare('SELECT * FROM sessions WHERE user_id=?').bind(session.user.id).first();
    assert.notEqual(stored.token_hash, session.token);
    assert.match(stored.token_hash, /^[0-9a-f]{64}$/);
    assert.equal(stored.expires_at - stored.created_at, 86400);
    await db.prepare('UPDATE sessions SET expires_at=0 WHERE user_id=?').bind(session.user.id).run();
    assert.equal((await call('/api/auth/me', undefined, session.token)).status, 401);
  }
});

test('严格 Bearer、未登录拒绝、未知接口透传', async () => {
  for (const value of ['', 'Basic test', 'Bearer bad', `bearer ${'a'.repeat(43)}`, `Bearer ${'a'.repeat(43)}, Bearer ${'b'.repeat(43)}`]) {
    assert.equal(await authenticate({}, new Request('http://localhost', { headers: { Authorization: value } })), null);
  }
  assert.equal(await handleAuth({ path: '/api/other' }), undefined);
  await assert.rejects(handleAuth({ path: '/api/auth/me', method: 'GET' }), { status: 401 });
});

test('个人资料仅允许姓名及学号展示开关，验证无效输入', async t => {
  const { seed, login, call } = await fixture(t);
  await seed('s1');
  const session = await login('s1');
  const result = await call('/api/auth/profile', { name: ' 新姓名😀 ', showStudentNo: true, role: 'admin', studentNo: 'fake', className: 'fake' }, session.token);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.user, { ...session.user, name: '新姓名😀', showStudentNo: true });
  for (const body of [{ name: '' }, { name: '\u0000' }, { name: '\ud800' }, { showStudentNo: 1 }, { name: null }]) {
    assert.equal((await call('/api/auth/profile', body, session.token)).status, 400);
  }
  await Promise.all([
    call('/api/auth/profile', { name: '并发姓名' }, session.token),
    call('/api/auth/profile', { showStudentNo: false }, session.token),
  ]);
  assert.deepEqual((await call('/api/auth/me', undefined, session.token)).data.user,
    { ...session.user, name: '并发姓名', showStudentNo: false });
});

test('退出仅撤销当前会话，改密保留当前会话并撤销其他会话', async t => {
  const { seed, login, call } = await fixture(t);
  await seed('s1');
  const first = await login('s1'), second = await login('s1');
  assert.equal((await call('/api/auth/password', { oldPassword: 'wrong', newPassword: 'Changed-password-2' }, first.token)).status, 400);
  assert.equal((await call('/api/auth/password', { oldPassword: secret, newPassword: 'Changed-password-2' }, first.token)).status, 200);
  assert.equal((await call('/api/auth/me', undefined, first.token)).status, 200);
  assert.equal((await call('/api/auth/me', undefined, second.token)).status, 401);
  assert.equal((await call('/api/auth/login', { studentNo: 's1', password: secret })).status, 400);
  const third = await login('s1', 'Changed-password-2');
  assert.equal((await call('/api/auth/logout', {}, first.token)).status, 200);
  assert.equal((await call('/api/auth/me', undefined, first.token)).status, 401);
  assert.equal((await call('/api/auth/me', undefined, third.token)).status, 200);
});

test('教师学生管理、批量部分成功、角色隔离及重置撤销全部会话', async t => {
  const { db, seed, login, call } = await fixture(t);
  const teacherId = await seed('teacher', 'teacher');
  await seed('editor', 'editor');
  await seed('s1');
  const teacher = await login('teacher'), editor = await login('editor'), student = await login('s1');
  for (const session of [editor, student]) {
    assert.equal((await call('/api/teacher/students', undefined, session.token)).status, 403);
    assert.equal((await call('/api/teacher/students', {}, session.token)).status, 403);
    assert.equal((await call('/api/teacher/students/reset-password', {}, session.token)).status, 403);
  }
  const result = await call('/api/teacher/students', { students: [
    { studentNo: 's2', name: '学生二', password: secret },
    { studentNo: 's1', name: '重复', password: secret },
    { studentNo: 'elevated', name: '越权', password: secret, role: 'admin' },
    null,
  ] }, teacher.token);
  assert.equal(result.status, 200);
  assert.equal(result.data.created.length, 1);
  assert.equal(result.data.errors.length, 3);
  assert.equal(result.data.errors[0].error, '学号已存在');
  for (const body of [{ role: 'admin' }, { students: [] }, { students: Array(201).fill({}) }, { studentNo: 'weak', name: '弱密码', password: 'short' }]) {
    assert.equal((await call('/api/teacher/students', body, teacher.token)).status, 400);
  }
  const single = await call('/api/teacher/students', { studentNo: 's3', name: '学生三', password: secret }, teacher.token);
  assert.equal(single.data.created.length, 1);
  assert.equal((await call('/api/teacher/students', undefined, teacher.token)).data.students.length, 3);
  const second = await login('s1');
  assert.equal((await call('/api/teacher/students/reset-password', { id: teacherId, password: 'Reset-password-2' }, teacher.token)).status, 400);
  assert.equal((await call('/api/auth/me', undefined, teacher.token)).status, 200);
  assert.equal((await call('/api/teacher/students/reset-password', { id: student.user.id, password: 'Reset-password-2' }, teacher.token)).status, 200);
  for (const session of [student, second]) assert.equal((await call('/api/auth/me', undefined, session.token)).status, 401);
  await login('s1', 'Reset-password-2');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").first()).n, 0);
});

test('账户限流并发预留、成功清除和窗口过期', async t => {
  const { db, seed, login, call } = await fixture(t);
  await seed('s1');
  const results = await Promise.all(Array.from({ length: 8 }, () => call('/api/auth/login', { studentNo: 's1', password: 'wrong' })));
  assert.equal(results.filter(result => result.data.error === '学号或密码错误').length, 5);
  assert.equal(results.filter(result => result.data.error.includes('频繁')).length, 3);
  assert.equal((await call('/api/auth/login', { studentNo: 's1', password: secret })).data.error, '登录尝试过于频繁，请稍后重试');
  await db.prepare('UPDATE login_limits SET window_start=0').run();
  await login('s1');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM login_limits WHERE key LIKE 'account:%'").first()).n, 0);
  assert.equal((await db.prepare("SELECT attempts FROM login_limits WHERE key LIKE 'ip:%'").first()).attempts, 0);
});

test('IP 限流只使用 CF 地址，不信任转发头', async t => {
  const { db, call } = await fixture(t);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('192.0.2.1'))).toString('hex');
  await db.prepare('INSERT INTO login_limits VALUES (?,50,?)').bind(`ip:${hash}`, Date.now() / 1000).run();
  assert.equal((await call('/api/auth/login', { studentNo: 'missing', password: secret }, undefined, '192.0.2.1', {
    'X-Forwarded-For': '192.0.2.2', 'X-Real-IP': '192.0.2.2', 'X-Worker-Client-IP': '192.0.2.2',
  })).data.error, '登录尝试过于频繁，请稍后重试');
  assert.equal((await call('/api/auth/login', { studentNo: 'missing', password: secret }, undefined, '192.0.2.2')).data.error, '学号或密码错误');
});

test('账号输入边界及 Python 可验证的离线建号哈希', async () => {
  const values = await accountValues({ studentNo: "s'1", name: '姓名😀', password: ' 密码Test-1 ' }, 'admin');
  assert.match(values[0], /^[a-f0-9]{32}$/);
  assert.equal(values[1], "s'1");
  const valid = execFileSync('python3', ['-c', 'import sys; from server.auth import _verify_password; print(_verify_password(" 密码Test-1 ", sys.stdin.read()))'], {
    input: values[6], cwd: new URL('../../', import.meta.url), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(valid.trim(), 'True');
  for (const payload of [null, [], { studentNo: 'x', name: 'x', password: '1234567' },
    { studentNo: 'x', name: 'x', className: null, password: secret },
    { studentNo: 'x', name: 'x', password: '1234567\u0000' }]) {
    await assert.rejects(accountValues(payload, 'student'), { status: 400 });
  }
});

test('登录校验后密码变化不签发会话，改密时退出不修改密码或撤销其他会话', async t => {
  const { db, seed, login } = await fixture(t);
  const id = await seed('s1');
  const original = await db.prepare('SELECT password_hash FROM users WHERE id=?').bind(id).first();
  let batches = 0;
  const env = { DB: {
    prepare: sql => db.prepare(sql),
    async batch(statements) {
      if (++batches === 2) await db.prepare('UPDATE users SET password_hash=? WHERE id=?').bind('changed', id).run();
      return db.batch(statements);
    },
  } };
  await assert.rejects(handleAuth({ env, request: new Request('http://localhost'), path: '/api/auth/login', method: 'POST',
    body: { studentNo: 's1', password: secret } }), { status: 400, message: '学号或密码错误' });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n, 0);
  await db.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(original.password_hash, id).run();
  const first = await login('s1'), second = await login('s1');
  const request = new Request('http://localhost', { headers: { Authorization: `Bearer ${first.token}` } });
  env.DB.batch = async statements => {
    await handleAuth({ env: { DB: db }, request, path: '/api/auth/logout', method: 'POST', body: {}, user: first.user });
    return db.batch(statements);
  };
  await assert.rejects(handleAuth({ env, request, path: '/api/auth/password', method: 'POST', user: first.user,
    body: { oldPassword: secret, newPassword: 'Changed-password-2' } }), { status: 400, message: '密码或登录会话已变化，请重新登录' });
  assert.equal((await db.prepare('SELECT password_hash FROM users WHERE id=?').bind(id).first()).password_hash, original.password_hash);
  assert.equal((await authenticate({ DB: db }, new Request('http://localhost', { headers: { Authorization: `Bearer ${second.token}` } }))).id, id);
});

test('离线 staff 工具生成的 SQL 可执行且不输出明文密码', async t => {
  const { db } = await fixture(t);
  const sql = execFileSync(process.execPath, ['worker/tools/staff.mjs', 'teacher', "teacher'1", '教师姓名'], {
    input: `${secret}\n`, cwd: new URL('../../', import.meta.url), encoding: 'utf8',
  });
  assert.ok(!sql.includes(secret));
  await db.prepare(sql).run();
  const row = await db.prepare('SELECT * FROM users').first();
  assert.equal(row.student_no, "teacher'1");
  assert.equal(row.role, 'teacher');
});
