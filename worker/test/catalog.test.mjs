import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { handleCatalog, getSet } from '../src/catalog.mjs';

const require = createRequire(import.meta.url);
const { Miniflare } = require(process.env.MINIFLARE_PATH || '/tmp/btze-web-worker-runtime/node_modules/miniflare');

async function fixture(t) {
  const entry = new URL('./catalog-runtime.mjs', import.meta.url).pathname;
  const mf = new Miniflare({ compatibilityDate: '2026-07-01', scriptPath: entry,
    modules: [{ type: 'ESModule', path: entry, contents: `import {handleCatalog} from '../src/catalog.mjs';
export default {async fetch(request,env){try {const url=new URL(request.url); const result=await handleCatalog({env,request,url,path:url.pathname,method:request.method,body:request.method==='POST'?await request.json():{},user:request.headers.has('X-Role')?{role:request.headers.get('X-Role')}:null});return result instanceof Response?result:Response.json(result??{}, {status:result===undefined?404:200});}catch(e){return Response.json({error:e.message},{status:e.status||500});}}};` },
    ...['catalog.mjs', 'catalog-images.mjs'].map(name => ({ type: 'ESModule', path: new URL(`../src/${name}`, import.meta.url).pathname, contents: readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8') }))],
    d1Databases: ['DB'], r2Buckets: ['IMAGES'] });
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    const sql = JSON.parse(execFileSync('python3', ['-c', 'import sys,sqlite3,json; a=[]; p=""\nfor l in sys.stdin:\n p+=l\n if sqlite3.complete_statement(p): a.append(p); p=""\nprint(json.dumps(a))'], { input: readFileSync(new URL(file, migrations), 'utf8'), encoding: 'utf8' }));
    await DB.batch(sql.map(statement => DB.prepare(statement)));
  }
  async function call(path, body, role = 'editor') {
    const response = await mf.dispatchFetch(`http://localhost${path}`, { method: body === undefined ? 'GET' : 'POST', headers: role ? { 'X-Role': role } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : new Uint8Array(await response.arrayBuffer()), response };
  }
  return { DB, env: { DB, IMAGES: await mf.getR2Bucket('IMAGES') }, call };
}

const question = { id: 'q1', stem: '题干', options: { A: '甲', B: '乙', C: '丙', D: '丁' }, answer: 'A', explanation: '秘密解析', knowledge: [], number: 1 };

test('真实 D1 发布生命周期、公开答案隔离与共享题目 revision', async t => {
  const { call, env } = await fixture(t);
  let result = await call('/api/content/publish', { id: 's1', questions: [question] });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const saved = result.data;
  assert.equal((await getSet(env, 's1')).questions[0].answer, 'A');
  const play = await call('/api/sets/s1/play', undefined, null);
  assert.equal(play.status, 200);
  assert.ok(!JSON.stringify(play.data).includes('秘密解析'));
  for (const key of ['answer', 'explanation', 'revision', 'setCount', 'draftCount']) assert.ok(!(key in play.data.questions[0]));
  assert.ok(!('revision' in play.data));
  assert.equal((await call('/api/sets', undefined, null)).data.sets.length, 1);
  assert.equal((await call('/api/banks', undefined, null)).data.banks[0].libraries[0].sets.length, 1);
  assert.equal((await call('/api/content/publish', { ...saved, revision: 'stale' })).status, 409);
  const q = (await call('/api/content/questions')).data.questions[0];
  assert.equal((await call('/api/content/questions', { ...q, stem: '更新题干' })).status, 200);
  assert.notEqual((await getSet(env, 's1')).revision, saved.revision);
  assert.equal((await call('/api/content/publish', saved)).status, 409);
  assert.equal((await call('/api/content/unpublish', { id: 's1' })).status, 200);
  assert.equal(await getSet(env, 's1'), null);
  assert.equal((await call('/api/sets/s1/play', undefined, null)).status, 404);
  assert.equal((await getSet(env, 's1', true)).published, false);
  assert.equal((await call('/api/content/publish', { id: 'draft', published: false, questions: [] })).status, 200);
  assert.equal((await call('/api/content/catalog', undefined, null)).status, 401);
  assert.equal((await call('/api/content/catalog', undefined, 'teacher')).status, 403);
  assert.equal(await handleCatalog({ path: '/api/other' }), undefined);
});

test('真实 D1 单题引用计数与公开快照隔离', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('/api/content/publish', { id: 's1', questions: [{ ...question, id: 'shared' }] })).status, 200);
  const shared = (await call('/api/content/questions')).data.questions.find(item => item.id === 'shared');
  assert.equal(shared.setCount, 1);
  assert.equal(shared.draftCount, 0);
  assert.equal((await call('/api/content/publish', { id: 's2', questions: [shared] })).status, 200, '共享题目应可再次发布');
  assert.equal((await call('/api/content/draft', { id: 's3', title: '草稿', libraryId: 'lib_weekly', questions: [shared] })).status, 200);
  const counted = (await call('/api/content/questions')).data.questions.find(item => item.id === 'shared');
  assert.equal(counted.setCount, 2);
  assert.equal(counted.draftCount, 1);
  assert.equal((await call('/api/content/sets/s1')).data.questions[0].setCount, 2);
  const play = await call('/api/sets/s1/play', undefined, null);
  assert.ok(!('setCount' in play.data.questions[0]));
  assert.ok(!('draftCount' in play.data.questions[0]));
});

test('真实 D1 目录、考点引用、搜索及删除保护', async t => {
  const { call } = await fixture(t);
  for (const [route, body] of [['banks', { id: 'b', name: '题库' }], ['point-sets', { id: 'ps', name: '考点集', bankId: 'b' }], ['points', { id: 'p', name: '专属考点', pointSetId: 'ps' }]]) {
    assert.equal((await call(`/api/content/${route}`, body)).status, 200);
  }
  const saved = await call('/api/content/questions', { ...question, bankId: 'b', knowledgeIds: ['p'] });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.knowledge, ['专属考点']);
  assert.equal((await call('/api/content/questions?q=专属考点&bank=b')).data.questions.length, 1);
  assert.equal((await call('/api/content/questions?q=%25')).data.questions.length, 0);
  assert.equal((await call('/api/content/delete', { kind: 'point', id: 'p' })).status, 400);
  assert.equal((await call('/api/content/questions', { ...saved.data, knowledgeIds: [], knowledge: [] })).status, 200);
  assert.equal((await call('/api/content/delete', { kind: 'point', id: 'p' })).status, 200);
  assert.equal((await call('/api/content/delete', { kind: 'pointSet', id: 'ps' })).status, 200);
  assert.equal((await call('/api/content/delete', { kind: 'point', id: 'p' })).status, 404);
});

test('真实 D1 并发快照断言与中途失败回滚', async t => {
  const { call, DB, env } = await fixture(t);
  await call('/api/content/questions', question);
  const q = (await call('/api/content/questions')).data.questions[0];
  let reached, release;
  const waiting = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const wrapped = { DB: { batch: async statements => {
    if (statements.length === 3) { reached(); await gate; }
    return DB.batch(statements);
  }, prepare: sql => DB.prepare(sql) } };
  const pending = handleCatalog({ env: wrapped, path: '/api/content/questions', method: 'POST', user: { role: 'editor' }, body: { ...q, stem: '迟到写入' } });
  await waiting;
  await call('/api/content/questions', { ...q, stem: '先到写入' });
  release();
  await assert.rejects(pending, { status: 409 });
  const version = await DB.prepare('SELECT version FROM catalog_version').first();
  await DB.prepare("CREATE TRIGGER reject_member BEFORE INSERT ON set_questions BEGIN SELECT RAISE(ABORT,'test rollback'); END").run();
  assert.equal((await call('/api/content/publish', { id: 'rollback', questions: [{ ...question, id: 'newq' }] })).status, 400);
  assert.equal(await getSet(env, 'rollback', true), null);
  assert.equal(await DB.prepare("SELECT * FROM questions WHERE qid='newq'").first(), null);
  assert.deepEqual(await DB.prepare('SELECT version FROM catalog_version').first(), version);
});

test('真实 R2 PNG 内容检查、哈希路径与读回', async t => {
  const { call, env } = await fixture(t);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');
  const uploaded = await call('/api/content/upload-image', { fileName: '图.png', contentBase64: bytes.toString('base64') });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.match(uploaded.data.image, /^\/assets\/uploads\/[a-f0-9]{64}\.png$/);
  const read = await call(uploaded.data.image, undefined, null);
  assert.equal(read.response.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(read.data), bytes);
  assert.ok(await env.IMAGES.get(uploaded.data.image.slice(8)));
  for (const [fileName, contentBase64] of [['x.svg', bytes.toString('base64')], ['x.jpg', bytes.toString('base64')], ['../x.png', bytes.toString('base64')], ['x.png', bytes.subarray(0, 30).toString('base64')], ['x.png', Buffer.from('<svg/>').toString('base64')], ['x.png', '!']]) {
    assert.equal((await call('/api/content/upload-image', { fileName, contentBase64 })).status, 400);
  }
  const corrupt = Buffer.from(bytes); corrupt[45] ^= 1;
  assert.equal((await call('/api/content/upload-image', { fileName: 'x.png', contentBase64: corrupt.toString('base64') })).status, 400);
  assert.equal((await call(`/assets/uploads/${'0'.repeat(64)}.png`, undefined, null)).status, 404);
});

test('真实 D1 草稿与线上隔离、发布后自动清理', async t => {
  const { call } = await fixture(t);
  const live = await call('/api/content/publish', { id: 's1', title: '线上题集', questions: [{ ...question, id: 'q1' }] });
  assert.equal(live.status, 200, JSON.stringify(live.data));
  const first = live.data;
  const draftBody = { id: 's1', title: '草稿标题', weekKey: first.weekKey, libraryId: 'lib_weekly', revision: first.revision,
    questions: [{ ...first.questions[0], stem: '草稿题干' }, { ...question, id: 'q2', stem: '新增草稿题', number: 2 }] };
  const saved = await call('/api/content/draft', draftBody);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.draft.questions.length, 2);
  assert.equal(saved.data.draft.revision, first.revision);
  const catalog = (await call('/api/content/catalog')).data;
  assert.equal(catalog.sets.find(set => set.id === 's1').title, '线上题集');
  assert.equal(catalog.drafts.length, 1);
  assert.equal(catalog.drafts[0].title, '草稿标题');
  assert.equal(catalog.drafts[0].published, true);
  assert.equal(catalog.drafts[0].questionCount, 2);
  const play = await call('/api/sets/s1/play', undefined, null);
  assert.ok(!JSON.stringify(play.data).includes('草稿题干'));
  const loaded = (await call('/api/content/draft?id=s1')).data.draft;
  assert.equal(loaded.questions[0].stem, '草稿题干');
  assert.deepEqual(loaded.questions[0].options, first.questions[0].options);
  const published = await call('/api/content/publish', { ...loaded, published: true });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.title, '草稿标题');
  assert.equal((await call('/api/content/catalog')).data.drafts.length, 0);
  assert.equal((await call('/api/content/draft?id=s1')).data.draft, null);
  assert.equal((await call('/api/content/draft', { id: 's2', title: '只有草稿', weekKey: 'w2', libraryId: 'lib_weekly', questions: [{ ...question, id: 'q3' }] })).status, 200);
  assert.equal((await call('/api/content/sets/s2')).status, 404);
  assert.ok((await call('/api/content/catalog')).data.drafts.some(draft => draft.id === 's2'));
  assert.equal((await call('/api/content/draft', { id: 's2', discard: true })).status, 200);
  assert.equal((await call('/api/content/catalog')).data.drafts.length, 0);
  assert.equal((await call('/api/content/draft', { id: 's3', title: 'x', libraryId: 'lib_weekly', questions: 'nope' })).status, 400);
  assert.equal((await call('/api/content/draft', { id: 's3', title: 'x', libraryId: 'missing', questions: [] })).status, 400);
  assert.equal((await call('/api/content/draft', { id: 's3', title: 'x', libraryId: 'lib_weekly', questions: [{ ...question, id: 'q1' }, { ...question, id: 'q1' }] })).status, 400);
  assert.equal((await call('/api/content/draft', { id: 's3', title: 'x', libraryId: 'lib_weekly', questions: [{ ...question, answer: 'E' }] })).status, 400);
  assert.equal((await call('/api/content/draft', { id: 's3', title: 'x', libraryId: 'lib_weekly', questions: [{ ...question, id: 'qz' }] })).status, 200);
  const untouched = await call('/api/content/publish', { id: 's2', title: '未发布校验', published: false, questions: [] });
  assert.equal(untouched.status, 200);
});
