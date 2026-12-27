import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { handleCloze } from '../src/cloze.mjs';
const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || '/tmp/btze-web-worker-runtime/node_modules/miniflare');
async function fixture(t) {
  const entry = new URL('./cloze-runtime.mjs', import.meta.url).pathname;
  const mf = new Miniflare({ compatibilityDate: '2026-07-01', scriptPath: entry, modules: [
    { type: 'ESModule', path: entry, contents: `import {handleCloze} from '../src/cloze.mjs'; export default {async fetch(request,env){try{const url=new URL(request.url);const user=request.headers.has('X-Role')?{id:'student',role:request.headers.get('X-Role')}:null;const data=await handleCloze({env,request,url,path:url.pathname,method:request.method,body:request.method==='POST'?await request.json():{},user});return Response.json(data??{}, {status:data===undefined?404:200});}catch(e){return Response.json({error:e.message},{status:e.status||500});}}};` },
    { type: 'ESModule', path: new URL('../src/cloze.mjs', import.meta.url).pathname, contents: readFileSync(new URL('../src/cloze.mjs', import.meta.url), 'utf8') }
  ], d1Databases: ['DB'] });
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  const folder = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(folder).filter(n => n.endsWith('.sql')).sort()) {
    const parts = JSON.parse(execFileSync('python3', ['-c', 'import sys,sqlite3,json; a=[]; p=""\nfor l in sys.stdin:\n p+=l\n if sqlite3.complete_statement(p): a.append(p); p=""\nprint(json.dumps(a))'], { input: readFileSync(new URL(name, folder), 'utf8'), encoding: 'utf8' }));
    await DB.batch(parts.map(sql => DB.prepare(sql)));
  }
  await DB.batch([
    DB.prepare("INSERT INTO point_sets VALUES('ps','bank_bio','细胞')"),
    DB.prepare("INSERT INTO points VALUES('p','ps','细胞结构')"),
    DB.prepare("INSERT INTO users(id,student_no,name,class_name,role,password_hash) VALUES('student','01','学生','一班','student','unused')")
  ]);
  const call = async (path, body, role = 'editor') => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method: body === undefined ? 'GET' : 'POST', headers: role ? { 'X-Role': role } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  return { call, DB };
}
const draft = () => ({ revision: '0', terms: ['细胞核', '液泡', '线粒体', '细胞壁'].map((name, i) => ({ id: `t${i}`, name, aliases: [], pointIds: ['p'], enabled: true })), lessons: [{ id: 'l', title: '细胞结构', book: '必修一', chapter: '第一章', text: '遗传信息位于{{1}}', published: true, blanks: [{ termId: 't0', pointId: 'p', prefer: [], exclude: [] }] }] });
test('真实 D1 教材发布、三级目录、判分幂等和教师记录', async t => {
  const { call, DB } = await fixture(t);
  const saved = await call('/api/content/cloze', draft());
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal((await call('/api/content/cloze')).data.revision, saved.data.revision);
  const lessons = (await call('/api/cloze', undefined, 'student')).data.lessons;
  assert.equal(lessons[0].book, '必修一');
  const pack = (await call('/api/cloze/l', undefined, 'student')).data;
  const body = { lessonId: 'l', revision: pack.revision, requestId: 'r', answers: ['t1'] };
  const attempts = await Promise.all([call('/api/cloze/submit', body, 'student'), call('/api/cloze/submit', body, 'student')]);
  for (const result of attempts) assert.deepEqual(result.data, { correct: 0, total: 1 });
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM cloze_attempts').first()).n, 1);
  assert.equal((await call('/api/cloze/submit', { ...body, answers: ['t0'] }, 'student')).status, 400);
  const records = (await call('/api/teacher/cloze?className=一班', undefined, 'teacher')).data.attempts;
  assert.equal(records[0].title, '必修一 > 第一章 > 细胞结构');
  assert.equal(records[0].mistakes[0].chosen, '液泡');
  assert.equal((await call('/api/teacher/cloze?className=二班', undefined, 'teacher')).data.attempts.length, 0);
  const updated = { ...saved.data, lessons: [{ ...saved.data.lessons[0], published: false }] };
  assert.equal((await call('/api/content/cloze', updated)).status, 200);
  assert.equal((await call('/api/cloze/l', undefined, 'student')).status, 404);
  assert.deepEqual((await call('/api/cloze/submit', body, 'student')).data, { correct: 0, total: 1 });
  assert.equal((await call('/api/cloze/submit', { ...body, requestId: 'new' }, 'student')).status, 409);
});
test('真实 D1 教材原子保存、并发 revision 与引用保护', async t => {
  const { call, DB } = await fixture(t);
  const writes = await Promise.all([call('/api/content/cloze', draft()), call('/api/content/cloze', draft())]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  await assert.rejects(DB.prepare("DELETE FROM points WHERE id='p'").run(), /FOREIGN KEY/);
  const saved = (await call('/api/content/cloze')).data;
  for (const change of [
    d => { d.lessons[0].text = '{{2}}'; },
    d => { d.terms.pop(); },
    d => { d.terms[1].aliases = ['细胞核']; },
    d => { d.lessons[0].blanks[0].exclude = ['t0']; },
    d => { d.lessons[0].book = 1; }
  ]) {
    const invalid = structuredClone(saved); change(invalid);
    assert.equal((await call('/api/content/cloze', invalid)).status, 400);
    assert.equal((await call('/api/content/cloze')).data.revision, saved.revision);
  }
  await DB.prepare("CREATE TRIGGER reject_cloze BEFORE INSERT ON cloze_packs BEGIN SELECT RAISE(ABORT,'rollback'); END").run();
  assert.equal((await call('/api/content/cloze', saved)).status, 500);
  assert.equal((await call('/api/content/cloze')).data.revision, saved.revision);
  assert.equal((await call('/api/cloze')).data.lessons.length, 1);
});
test('教材权限、未分类旧格式和分块存储', async t => {
  const { call, DB } = await fixture(t);
  assert.equal((await call('/api/cloze', undefined, null)).status, 401);
  assert.equal((await call('/api/content/cloze', draft(), 'student')).status, 403);
  assert.equal((await call('/api/teacher/cloze', undefined, 'editor')).status, 403);
  const body = draft();
  delete body.lessons[0].book; delete body.lessons[0].chapter;
  body.lessons[0].text = '细胞'.repeat(24000) + '{{1}}';
  const saved = await call('/api/content/cloze', body);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const pack = (await call('/api/cloze/l', undefined, 'student')).data;
  assert.equal(pack.book, '');
  assert.equal(pack.text, body.lessons[0].text);
  assert.equal(await handleCloze({ path: '/api/other' }), undefined);
  const broken = { ...saved.data, lessons: [{ ...saved.data.lessons[0], chapter: '改动' }] };
  let reached, release;
  const waiting = new Promise(r => { reached = r; }), gate = new Promise(r => { release = r; });
  const env = { DB: { prepare: sql => DB.prepare(sql), batch: async statements => { if (statements.length > 3) { reached(); await gate; } return DB.batch(statements); } } };
  const pending = handleCloze({ env, method: 'POST', path: '/api/content/cloze', body: broken, user: { role: 'editor' } });
  await waiting;
  await DB.prepare("UPDATE points SET name='新考点' WHERE id='p'").run();
  release();
  await assert.rejects(pending, { status: 409 });
});
