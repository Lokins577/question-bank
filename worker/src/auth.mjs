const ITERATIONS = 100_000;
const TTL = 86400;
const WINDOW = 900;
const encoder = new TextEncoder();
const roles = ['student', 'teacher', 'editor', 'admin'];

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求必须是 JSON 对象');
  return value;
}

function text(value, label, limit = 80, required = true) {
  if (typeof value !== 'string' || [...value].length > limit) fail(`${label} 必须是长度不超过 ${limit} 的文本`);
  if (/[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(value)) fail(`${label} 包含无效字符`);
  value = value.trim();
  if (required && !value) fail(`缺少${label}`);
  return value;
}

function password(value, minimum = 8) {
  if (typeof value !== 'string' || [...value].length < minimum || [...value].length > 256 || !value.trim()) {
    fail(`密码必须为 ${minimum} 至 256 位非空文本`);
  }
  if (/[\x00\ud800-\udfff]/u.test(value)) fail('密码包含无效字符');
  return value;
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function random(size) {
  return crypto.getRandomValues(new Uint8Array(size));
}

async function digest(value) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

async function derive(value, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(value), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

async function hashPassword(value) {
  const salt = random(16);
  return `pbkdf2_sha256$${ITERATIONS}$${hex(salt)}$${await derive(value, salt, ITERATIONS)}`;
}

async function verify(value, encoded) {
  const match = /^pbkdf2_sha256\$(\d+)\$([0-9a-fA-F]{32})\$([0-9a-fA-F]{64})$/.exec(encoded || '');
  if (!match || Number(match[1]) < ITERATIONS || Number(match[1]) > 2_000_000) return false;
  const actual = await derive(value, Uint8Array.from(match[2].match(/../g), part => parseInt(part, 16)), Number(match[1]));
  let difference = 0;
  const expected = match[3].toLowerCase();
  for (let index = 0; index < actual.length; index++) difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}

const dummy = `pbkdf2_sha256$${ITERATIONS}$${'00'.repeat(16)}$${'00'.repeat(32)}`;

function user(row) {
  return { id: row.id, studentNo: row.student_no, name: row.name, className: row.class_name,
    role: row.role, showStudentNo: Boolean(row.show_student_no) };
}

function token(request) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') || '')?.[1] || null;
}

function statement(env, sql, ...values) {
  return env.DB.prepare(sql).bind(...values);
}

export async function accountValues(payload, role) {
  object(payload);
  if (!roles.includes(role)) fail('角色必须为 student、teacher、editor 或 admin');
  if (Object.hasOwn(payload, 'role') && payload.role !== role) fail('请求角色与允许建立的角色不符');
  const number = text(payload.studentNo, '学号');
  const name = text(payload.name, '姓名');
  const className = text(Object.hasOwn(payload, 'className') ? payload.className : '', '班级', 80, false);
  const encoded = await hashPassword(password(payload.password));
  return [hex(random(16)), number, name, className, role, '', encoded];
}

export async function authenticate(env, request) {
  const value = token(request);
  if (!value) return null;
  const row = await statement(env, 'SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>?',
    await digest(value), Date.now() / 1000).first();
  return row ? user(row) : null;
}

async function login(env, request, payload) {
  object(payload);
  let number, secret;
  try {
    number = text(payload.studentNo, '学号');
    secret = password(payload.password, 1);
  } catch {
    fail('学号或密码错误');
  }
  const account = `account:${await digest(number)}`;
  const ip = `ip:${await digest(text(request.headers.get('CF-Connecting-IP') || 'unknown', 'IP 地址', 128))}`;
  const timestamp = Date.now() / 1000;
  const reserved = await env.DB.batch([
    statement(env, 'DELETE FROM login_limits WHERE window_start<=?', timestamp - WINDOW),
    statement(env, `WITH allowed AS MATERIALIZED (
      SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM login_limits WHERE (key=? AND attempts>=5) OR (key=? AND attempts>=50))
    ) INSERT INTO login_limits (key, attempts, window_start)
      SELECT key, 1, ? FROM (SELECT ? AS key UNION ALL SELECT ?) WHERE EXISTS (SELECT 1 FROM allowed)
      ON CONFLICT(key) DO UPDATE SET attempts=attempts+1 RETURNING key`, account, ip, timestamp, account, ip),
  ]);
  if (reserved[1].results.length !== 2) fail('登录尝试过于频繁，请稍后重试');
  const row = await statement(env, 'SELECT * FROM users WHERE student_no=?', number).first();
  if (!await verify(secret, row?.password_hash || dummy) || !row) fail('学号或密码错误');
  const value = btoa(String.fromCharCode(...random(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const hashed = await digest(value);
  const now = Date.now() / 1000;
  const result = await env.DB.batch([
    statement(env, 'DELETE FROM sessions WHERE expires_at<=?', now),
    statement(env, `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      SELECT ?, id, ?, ? FROM users WHERE id=? AND password_hash=? RETURNING user_id`, hashed, now, now + TTL, row.id, row.password_hash),
    statement(env, 'DELETE FROM login_limits WHERE key=? AND EXISTS (SELECT 1 FROM sessions WHERE token_hash=?)', account, hashed),
    statement(env, 'UPDATE login_limits SET attempts=MAX(0,attempts-1) WHERE key=? AND EXISTS (SELECT 1 FROM sessions WHERE token_hash=?)', ip, hashed),
    statement(env, 'SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token_hash=?', hashed),
  ]);
  if (!result[1].results.length) fail('学号或密码错误');
  return { token: value, user: user(result[4].results[0]) };
}

async function createStudent(env, payload) {
  const values = await accountValues(payload, 'student');
  try {
    const row = await statement(env, `INSERT INTO users (id, student_no, name, class_name, role, nickname, password_hash)
      VALUES (?,?,?,?,?,?,?) RETURNING *`, ...values).first();
    return user(row);
  } catch (error) {
    if (/UNIQUE constraint failed: users.student_no/.test(error.message)) fail('学号已存在');
    throw error;
  }
}

export async function handleAuth(ctx) {
  const { env, request, path, method, body, user: current } = ctx;
  const authRoute = ['/api/auth/me', '/api/auth/logout', '/api/auth/profile', '/api/auth/password'].includes(path);
  const teacherRoute = ['/api/teacher/students', '/api/teacher/students/reset-password'].includes(path);
  if (path === '/api/auth/login' && method === 'POST') return login(env, request, body);
  if (!authRoute && !teacherRoute) return undefined;
  if (!current) fail('请先登录或重新登录', 401);
  if (teacherRoute && !['teacher', 'admin'].includes(current.role)) fail('此账号没有操作权限', 403);
  if (method === 'GET' && path === '/api/auth/me') return { user: current };
  if (method === 'GET' && path === '/api/teacher/students') {
    const result = await statement(env, "SELECT * FROM users WHERE role='student' ORDER BY class_name, student_no").all();
    return { students: result.results.map(user) };
  }
  if (method !== 'POST') return undefined;
  object(body);
  if (path === '/api/auth/logout') {
    const value = token(request);
    if (value) await statement(env, 'DELETE FROM sessions WHERE token_hash=?', await digest(value)).run();
    return { ok: true };
  }
  if (path === '/api/auth/profile') {
    const row = await statement(env, 'SELECT * FROM users WHERE id=?', current.id).first();
    if (!row) fail('用户不存在');
    const name = text(Object.hasOwn(body, 'name') ? body.name : row.name, '姓名');
    const show = Object.hasOwn(body, 'showStudentNo') ? body.showStudentNo : Boolean(row.show_student_no);
    if (typeof show !== 'boolean') fail('showStudentNo 必须是布尔值');
    const updated = await statement(env, `UPDATE users SET name=CASE WHEN ? THEN ? ELSE name END,
      show_student_no=CASE WHEN ? THEN ? ELSE show_student_no END WHERE id=? RETURNING *`,
    Number(Object.hasOwn(body, 'name')), name, Number(Object.hasOwn(body, 'showStudentNo')), Number(show), current.id).first();
    if (!updated) fail('用户不存在');
    return { user: user(updated) };
  }
  if (path === '/api/auth/password') {
    const old = password(body.oldPassword, 1);
    const next = password(body.newPassword);
    const value = token(request);
    const hashed = value ? await digest(value) : '';
    const row = await statement(env, `SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id
      WHERE u.id=? AND s.token_hash=? AND s.expires_at>?`, current.id, hashed, Date.now() / 1000).first();
    if (!row || !await verify(old, row.password_hash)) fail('原密码错误或登录会话已失效');
    const encoded = await hashPassword(next);
    const result = await env.DB.batch([
      statement(env, `UPDATE users SET password_hash=? WHERE id=? AND password_hash=?
        AND EXISTS (SELECT 1 FROM sessions WHERE user_id=? AND token_hash=? AND expires_at>?) RETURNING id`,
      encoded, current.id, row.password_hash, current.id, hashed, Date.now() / 1000),
      statement(env, `DELETE FROM sessions WHERE user_id=? AND token_hash<>?
        AND EXISTS (SELECT 1 FROM users WHERE id=? AND password_hash=?)`, current.id, hashed, current.id, encoded),
    ]);
    if (!result[0].results.length) fail('密码或登录会话已变化，请重新登录');
    return { ok: true };
  }
  if (path === '/api/teacher/students') {
    if (Object.hasOwn(body, 'role') && body.role !== 'student') fail('学生管理只能建立 student 账号');
    if (!Object.hasOwn(body, 'students')) return { created: [await createStudent(env, body)], errors: [] };
    if (!Array.isArray(body.students) || body.students.length < 1 || body.students.length > 200) fail('students 必须是包含 1 至 200 项的数组');
    const created = [], errors = [];
    for (const item of body.students) {
      try {
        created.push(await createStudent(env, item));
      } catch (error) {
        if (error.status !== 400) throw error;
        errors.push({ studentNo: typeof item?.studentNo === 'string' ? [...item.studentNo].slice(0, 80).join('') : '', error: error.message });
      }
    }
    return { created, errors };
  }
  if (path === '/api/teacher/students/reset-password') {
    const id = text(body.id, '学生 ID', 128);
    const encoded = await hashPassword(password(body.password));
    const result = await env.DB.batch([
      statement(env, "UPDATE users SET password_hash=? WHERE id=? AND role='student' RETURNING id", encoded, id),
      statement(env, "DELETE FROM sessions WHERE user_id=? AND EXISTS (SELECT 1 FROM users WHERE id=? AND role='student' AND password_hash=?)", id, id, encoded),
    ]);
    if (!result[0].results.length) fail('学生不存在，不能重置非学生账号');
    return { ok: true };
  }
  return undefined;
}
