import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { getSet, handleCatalog } from '../src/catalog.mjs';
import { handlePractice } from '../src/practice.mjs';

const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || '/tmp/btze-web-worker-runtime/node_modules/miniflare');

async function fixture(t) {
  const entry = new URL('./practice-runtime.mjs', import.meta.url).pathname;
  const modules = ['catalog.mjs', 'catalog-images.mjs', 'practice.mjs'].map(name => ({ type: 'ESModule', path: new URL(`../src/${name}`, import.meta.url).pathname, contents: readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8') }));
  const mf = new Miniflare({ compatibilityDate: '2026-07-01', scriptPath: entry,
    modules: [{ type: 'ESModule', path: entry, contents: `import {handleCatalog} from '../src/catalog.mjs'; import {handlePractice} from '../src/practice.mjs';
export default {async fetch(request,env){try {const url=new URL(request.url); const method=request.method; const path=url.pathname; const role=request.headers.get('X-Role'); const user=role?{id:request.headers.get('X-User')||'student-1',studentNo:'20260001',name:'学生甲',className:'一班',role,showStudentNo:true}:null; const body=method==='POST'?await request.json():{}; const ctx={env,request,url,path,method,body,user}; let result=await handlePractice(ctx); if(result===undefined) result=await handleCatalog(ctx); return result instanceof Response?result:Response.json(result??{}, {status:result===undefined?404:200});}catch(e){return Response.json({error:e.message},{status:e.status||500});}}};` }, ...modules], d1Databases: ['DB'] });
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) {
    const statements = JSON.parse(execFileSync('python3', ['-c', 'import sys,sqlite3,json; a=[]; p=""\nfor l in sys.stdin:\n p+=l\n if sqlite3.complete_statement(p): a.append(p); p=""\nprint(json.dumps(a))'], { input: readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'), encoding: 'utf8' }));
    await DB.batch(statements.map(sql => DB.prepare(sql)));
  }
  async function call(path, body, role = 'student', userId = 'student-1') {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method: body === undefined ? 'GET' : 'POST', headers: role ? { 'X-Role': role, 'X-User': userId } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  return { DB, env: { DB }, call };
}

const questions = [
  { id: 'q1', number: 1, stem: '题一', options: { A: '甲', B: '乙', C: '丙', D: '丁' }, answer: 'A', explanation: '解析一', knowledge: ['遗传'], difficulty: 0.5, score: 10, level: 'L1' },
  { id: 'q2', number: 2, stem: '题二', options: { A: '甲', B: '乙', C: '丙', D: '丁' }, answer: 'B', explanation: '解析二', knowledge: ['遗传'], difficulty: 0.5, score: 10, level: 'L2' },
];

async function publish(call, id = 's1', role = 'editor') {
  return call('/api/content/publish', { id, weekKey: id, title: '练习题集', subtitle: '', bankId: 'bank_bio', libraryId: 'lib_weekly', durationSec: 300, published: true, questions }, role);
}

test('D1练习启动、即刻反馈幂等、交卷统计与榜单角色保护', async t => {
  const { call } = await fixture(t);
  assert.equal((await publish(call)).status, 200);
  const started = await call('/api/practice/start', { setId: 's1', requestId: 'once' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.questions.length, 2);
  assert.ok(!JSON.stringify(started.data).includes('解析一'));
  assert.ok(!JSON.stringify(started.data).includes('"answer"'));
  assert.deepEqual((await call('/api/practice/start', { setId: 's1', requestId: 'once' })).data, started.data);
  assert.equal((await call('/api/practice/start', { setId: 's1', mode: 'practice', requestId: 'once' })).status, 400);
  const sessionId = started.data.sessionId;
  const first = await call('/api/check', { sessionId, qid: 'q1', answer: ' a ' });
  assert.equal(first.data.score, 10);
  assert.deepEqual((await call('/api/check', { sessionId, qid: 'q1', answer: 'D' })).data, first.data);
  const second = await call('/api/check', { sessionId, qid: 'q2', answer: 'B' });
  assert.equal(second.data.score, 12);
  const result = await call('/api/submit', { sessionId, score: 0, answers: { q1: 'D' } });
  assert.equal(result.data.score, 22);
  assert.equal(result.data.baseScore, 20);
  assert.equal(result.data.accuracy, 1);
  assert.deepEqual((await call('/api/submit', { sessionId })).data, result.data);
  assert.equal((await call('/api/check', { sessionId, qid: 'q1', answer: 'A' })).data.score, first.data.score);
  assert.equal((await call('/api/me/progress?set=s1')).data.history.length, 1);
  assert.equal((await call('/api/board?set=s1')).data.rows.length, 1);
  assert.equal((await call('/api/teacher/stats?set=s1', undefined, 'teacher')).data.attempts, 1);
  assert.equal((await call('/api/teacher/attempts?set=s1', undefined, 'teacher')).data.attempts.length, 1);
  assert.equal((await call('/api/teacher/sets', undefined, 'teacher')).data.sets.length, 1);
  assert.equal((await call('/api/teacher/stats?set=s1', undefined, 'student')).status, 403);
  assert.equal((await call('/api/teacher/stats?set=s1', undefined, null)).status, 401);
  assert.equal((await publish(call, 'forbidden', 'student')).status, 403);
  assert.equal((await publish(call, 'anonymous', null)).status, 401);
});

test('整卷答案提交由服务端判分且并发重交只计一次', async t => {
  const { call, DB } = await fixture(t);
  assert.equal((await publish(call)).status, 200);
  const started = await call('/api/practice/start', { setId: 's1', requestId: 'full-submit' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  const sessionId = started.data.sessionId;
  assert.equal((await call('/api/submit', { sessionId, answers: { q1: 'A', q2: 'B' } }, 'student', 'student-2')).status, 400);
  const payload = { sessionId, answers: { q1: ' a ', q2: 'b' }, score: 99999, correct: 99 };
  const submitted = await Promise.all([call('/api/submit', payload), call('/api/submit', payload)]);
  for (const response of submitted) assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.deepEqual(submitted[0].data, submitted[1].data);
  const result = submitted[0].data;
  assert.equal(result.score, 22);
  assert.equal(result.baseScore, 20);
  assert.equal(result.correct, 2);
  assert.equal(result.accuracy, 1);
  assert.equal(result.comboMax, 2);
  assert.deepEqual(result.detail.map(row => row.userAnswer), ['A', 'B']);
  assert.deepEqual((await call('/api/submit', { sessionId, answers: { q1: 'D', q2: 'D' } })).data, result);
  const session = await DB.prepare('SELECT score,base_score,correct,version FROM practice_sessions WHERE id=?').bind(sessionId).first();
  assert.equal(session.score, 22);
  assert.equal(session.base_score, 20);
  assert.equal(session.correct, 2);
  assert.equal(session.version, 1);
  assert.equal((await call('/api/me/progress?set=s1')).data.history.length, 1);
});

test('会话题目快照独立于后续重新发布及并发首次答题只计一次', async t => {
  const { call, DB, env } = await fixture(t);
  assert.equal((await publish(call)).status, 200);
  const started = await call('/api/practice/start', { setId: 's1', requestId: 'snap' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  const original = await getSet(env, 's1');
  const again = await call('/api/content/questions', { ...original.questions[0], bankId: 'bank_bio' }, 'editor');
  assert.equal(again.status, 200, JSON.stringify(again.data));
  const current = await getSet(env, 's1');
  const republished = await call('/api/content/publish', { ...current, title: '新版',
    questions: [{ ...current.questions[0], stem: '新版题干' }, current.questions[1]] }, 'editor');
  assert.equal(republished.status, 200, JSON.stringify(republished.data));
  const payload = { sessionId: started.data.sessionId, qid: 'q1', answer: 'A' };
  const raced = await Promise.all([handlePractice({ env, path: '/api/check', method: 'POST', user: { id: 'student-1' }, body: payload }), handlePractice({ env, path: '/api/check', method: 'POST', user: { id: 'student-1' }, body: payload })]);
  assert.deepEqual(raced[0], raced[1]);
  assert.equal((await DB.prepare('SELECT score,correct FROM practice_sessions WHERE id=?').bind(started.data.sessionId).first()).correct, 1);
  const replay = await call('/api/practice/start', { setId: 's1', requestId: 'snap' });
  assert.deepEqual(replay.data, started.data);
  assert.equal(replay.data.questions[0].stem, '题一');
});

