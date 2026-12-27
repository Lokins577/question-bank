const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = path.resolve(__dirname, '../..');
const pass = crypto.randomUUID();
const requests = [];
const errors = [];
let checks = 0;
let groups = 0;
const clone = (v) => JSON.parse(JSON.stringify(v));
const revise = (v) => ({...clone(v),revision:crypto.createHash('sha256').update(JSON.stringify({...v,revision:undefined})).digest('hex')});
const user = (role) => ({ id: role, studentNo: role, name: `${role} 测试用户`, className: '高三(1)班', role, showStudentNo: false });
const q1 = revise({ id:'q1',bankId:'b1',number:1,type:'single_choice',stem:'细胞是生命活动的基本单位吗？<img src=x onerror=alert(1)>',options:{A:'是',B:'不是',C:'仅动物',D:'仅植物'},answer:'A',explanation:'细胞是基本单位。',difficulty:0.85,source:'测试题',knowledge:['细胞'],knowledgeIds:['p1'],image:'',level:'L1',score:3 });
const q2 = revise({ ...clone(q1),id:'q2',number:2,stem:'第二题',level:'L2' });
const fixture = { banks:[{id:'b1',name:'生物题库',libraries:[{id:'l1',bank_id:'b1',name:'周练',sets:[]}]}],pointSets:[{id:'ps1',bankId:'b1',name:'基础考点'}],points:[{id:'p1',pointSetId:'ps1',name:'细胞'}],sets:[{id:'s1',weekKey:'week01',title:'契约测试题集',subtitle:'服务端模拟数据',bankId:'b1',libraryId:'l1',durationSec:600,totalScore:6,questionCount:2,levels:[{id:'L1',count:1,from:1,to:1},{id:'L2',count:1,from:2,to:2}],published:true,revision:'r1',questions:[q1,q2]}] };
fixture.sets = fixture.sets.map(revise);
const catalog = clone(fixture);
catalog.sets.push(revise({...clone(fixture.sets[0]),id:'draft-set',title:'未发布测试题集',published:false,questions:[],questionCount:0,totalScore:0,levels:[]}));
const archivedSets = [{id:'archived-set',title:'仅历史练习题集',published:false}];
const teacherSets = () => [...catalog.sets.map(({id,title,published}) => ({id,title,published})),...archivedSets];
const questionStore = new Map([q1,q2].map((q) => [q.id,clone(q)]));
const students = [{...user('student'),id:'u1',studentNo:'2026001',name:'李明'}, {...user('student'),id:'u2',studentNo:'2026002',name:'王青',className:'高三(2)班'}];
const sessions = new Map();
const startRequests = new Map();
const maskedNumbers = ['**01','***','20****001','**<img src=x onerror=alert(1)>01',null,'',undefined];
const accuracyCases = [{correct:0,answered:2},{correct:1,answered:2},{correct:2,answered:2},{correct:1,answered:3}];
const tokens = new Map();
let failStart = '';
let failCheck = true;
let expire = false;
let failImport = false;
let failBatch = false;
let dismissDiscard = false;
const dialogs = [];
function ok(value = true) { assert.ok(value); checks++; }
function eq(a,b) { assert.deepEqual(a,b); checks++; }
function saveQuestion(data, standalone = false) {
  const current = questionStore.get(data.id);
  const defaults = !standalone && current ? {number:current.number,level:current.level,score:current.score} : {};
  const saved = revise({...clone(data),...defaults,knowledge:[...new Set([...data.knowledge,'服务端规范化考点'])]});
  questionStore.set(saved.id,saved);
  for (const set of catalog.sets.filter((s) => s.questions.some((q) => q.id === saved.id))) {
    set.questions = set.questions.map((q) => q.id === saved.id ? {...clone(saved),number:q.number,level:q.level,score:q.score} : q);
    Object.assign(set,revise(set));
  }
  return clone(saved);
}
const revisionError = (kind,current,data) => current && data.revision !== current.revision ? `${kind} ${data.id} 的 revision 缺失或已过期，请重新加载后重试` : '';
async function mock(route) {
  const req = route.request();
  const url = new URL(req.url());
  const p = url.pathname;
  const data = req.postDataJSON();
  const auth = req.headers().authorization;
  const request = { p, method:req.method(),data,auth,query:url.search,headers:req.headers() };
  requests.push(request);
  const reply = (json,status = 200) => { request.status = status; return route.fulfill({ status,contentType:'application/json',body:JSON.stringify(json) }); };
  if (p === '/api/auth/login') {
    if (data.password !== pass) return reply({error:'密码错误'},401);
    const token = crypto.randomUUID(); const u = user(data.studentNo);
    tokens.set(token,u); return reply({ token,user:u });
  }
  if (p === '/api/sets') return reply({sets:catalog.sets.filter((s) => s.published).map(({questions,...s}) => s)});
  if (p === '/api/banks') return reply({banks:catalog.banks});
  const token = auth?.replace('Bearer ','');
  const me = tokens.get(token);
  if (!me || expire) return reply({error:'会话已失效'},401);
  if (p === '/api/auth/logout') { tokens.delete(token); return reply({ok:true}); }
  if (p === '/api/auth/me') return reply({user:me});
  if (p === '/api/auth/profile') { Object.assign(me,data); return reply({user:me}); }
  if (p === '/api/auth/password') return reply({ok:true});
  if (p === '/api/me/progress') return reply({attempts:{q1:{selected:'A',correct:true,level:'L1',at:'2026-12-06T01:00:00Z'}},best:5,history:[{id:'a1',setId:'s1',title:'契约测试题集',score:5,baseScore:3,correct:1,total:2,durationSec:12,createdAt:'2026-12-06T01:00:00Z',mode:'practice',level:''}]});
  if (p === '/api/board') return reply({rows:maskedNumbers.map((studentNo,i) => ({rank:i+1,name:me.name,className:me.className,studentNo,score:5,correct:1,total:2,isMe:i === 0}))});
  if (p === '/api/practice/start') {
    eq(Object.keys(data).sort(),['level','mode','requestId','setId']);
    ok(typeof data.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.requestId));
    const key = JSON.stringify([me.id,data.requestId]);
    let saved = startRequests.get(key);
    if (saved) eq(data,saved.data);
    else {
      const set = catalog.sets.find((s) => s.id === data.setId);
      const questions = set.questions.filter((q) => !data.level || q.level === data.level);
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId,{set,questions,checks:{},...data});
      saved = {data:clone(data),response:{sessionId,set,questions:questions.map(({answer,explanation,...q}) => q)}};
      startRequests.set(key,saved);
    }
    const failure = failStart;
    failStart = '';
    if (failure === 'unavailable') return reply({error:'模拟开始响应丢失，请重试'},503);
    if (failure === 'network') return route.abort('failed');
    if (failure === 'invalid') return reply({...saved.response,questions:[]});
    if (failure === 'json') return route.fulfill({status:200,contentType:'text/html',body:'invalid response'});
    return reply(saved.response);
  }
  if (p === '/api/check') {
    eq(Object.keys(data).sort(),['answer','qid','sessionId']);
    if (failCheck) { failCheck = false; return reply({error:'模拟判题响应丢失，请重试'},503); }
    const session = sessions.get(data.sessionId);
    const q = session.questions.find((v) => v.id === data.qid);
    const score = data.answer === q.answer ? q.score : 0;
    session.checks[q.id] ||= {qid:q.id,isCorrect:data.answer === q.answer,userAnswer:data.answer,correctAnswer:q.answer,explanation:q.explanation,knowledge:q.knowledge,score,currentScore:score,combo:score ? 1 : 0,comboMax:score ? 1 : 0};
    return reply(session.checks[q.id]);
  }
  if (p === '/api/submit') {
    eq(Object.keys(data),['sessionId']);
    const s = sessions.get(data.sessionId);
    const detail = s.questions.map((q) => ({qid:q.id,number:q.number,userAnswer:s.checks[q.id]?.userAnswer || '',correctAnswer:q.answer,isCorrect:!!s.checks[q.id]?.isCorrect,score:s.checks[q.id]?.score || 0,baseScore:s.checks[q.id]?.score || 0,explanation:q.explanation,knowledge:q.knowledge}));
    const correct = detail.filter((d) => d.isCorrect).length;
    const score = detail.reduce((sum,d) => sum + d.score,0);
    return reply({score,baseScore:score,correct,total:detail.length,accuracy:detail.length ? correct/detail.length : 0,comboMax:correct ? 1 : 0,detail,durationSec:12,setId:s.setId,sessionId:data.sessionId,ranked:s.mode === 'ranked' && !s.level});
  }
  if (p.startsWith('/api/teacher/') && !['teacher','admin'].includes(me.role)) return reply({error:'权限不足'},403);
  if (p === '/api/teacher/sets' && req.method() === 'GET') return reply({sets:teacherSets()});
  if (p === '/api/teacher/students') {
    if (req.method() === 'GET') return reply({students});
    if (data.students) {
      if (failBatch) { failBatch = false; return reply({error:'模拟批次响应丢失，请先核对'},503); }
      return reply({created:1,errors:data.students.slice(1).map((s) => ({studentNo:s.studentNo,error:'学号重复'}))});
    }
    eq(Object.keys(data).sort(),['className','name','password','studentNo']);
    students.push({...data,id:crypto.randomUUID(),role:'student',showStudentNo:false}); return reply({created:1});
  }
  if (p === '/api/teacher/students/reset-password') { eq(Object.keys(data).sort(),['id','password']); return reply({ok:true}); }
  if (p === '/api/teacher/stats') return reply({attempts:3,students:2,avgScore:3,maxScore:6,minScore:0,questions:accuracyCases.map(({correct,answered},i) => ({qid:'q'+(i+1),number:i+1,stem:q1.stem,answered,correct,accuracy:correct/answered,options:{A:correct,B:answered-correct,C:0,D:0}})),knowledge:accuracyCases.map(({correct,answered},i) => ({name:'考点'+(i+1),answered,correct,accuracy:correct/answered}))});
  if (p === '/api/teacher/attempts') {
    const set = teacherSets().find((s) => s.id === url.searchParams.get('set')) || fixture.sets[0];
    return reply({attempts:[{...students[0],id:'a1',setId:set.id,title:set.title,score:5,baseScore:3,correct:1,total:2,durationSec:20,createdAt:'2026-12-06T01:00:00Z',mode:'practice',level:'L1'}]});
  }
  if (p.startsWith('/api/content/') && !['editor','admin'].includes(me.role)) return reply({error:'权限不足'},403);
  if (p === '/api/content/catalog') return reply(catalog);
  if (p.startsWith('/api/content/sets/')) return reply(catalog.sets.find((s) => s.id === p.split('/').pop()));
  if (p === '/api/content/questions') {
    if (req.method() === 'GET') return reply({questions:[...questionStore.values()].filter((q) => !url.searchParams.get('bank') || q.bankId === url.searchParams.get('bank'))});
    const error = revisionError('题目',questionStore.get(data.id),data);
    if (error) return reply({error},409);
    eq(data.type,'single_choice'); ok(Array.isArray(data.knowledgeIds)); return reply(saveQuestion(data,true));
  }
  if (p === '/api/content/publish') {
    const old = catalog.sets.findIndex((s) => s.id === data.id);
    const error = revisionError('题集',catalog.sets[old],data) || data.questions.map((q) => revisionError('题目',questionStore.get(q.id),q)).find(Boolean);
    if (error) return reply({error},409);
    const questions = data.questions.map((q) => ({...saveQuestion(q),number:q.number,level:q.level,score:q.score}));
    const saved = revise({...data,questions});
    if (old < 0) catalog.sets.push(saved); else catalog.sets[old] = saved;
    return reply(saved);
  }
  if (p === '/api/content/unpublish') { const set = catalog.sets.find((s) => s.id === data.id); Object.assign(set,revise({...set,published:false})); return reply({ok:true}); }
  if (p === '/api/content/upload-image') return reply({image:'/assets/hash.png'});
  if (p === '/api/content/import-docx') {
    if (failImport) { failImport = false; return reply({error:'Word 内容格式不受支持'},400); }
    return reply({setId:data.setId,questions:[{...clone(q1),id:'imported-q',revision:undefined,answer:'',knowledgeIds:[]}],warnings:['第 1 题缺少答案，请核对']});
  }
  if (p === '/api/content/delete') return reply({error:'有子项或题目引用，不能删除'},400);
  const names = {'/api/content/banks':'bank','/api/content/libraries':'library','/api/content/point-sets':'pointSet','/api/content/points':'point'};
  if (names[p]) return reply({ok:true});
  return reply({error:'未模拟接口 ' + p},404);
}
function serve(req,res,apiOrigin = '') {
  const url = new URL(req.url,'http://localhost');
  const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  if (!['web','teacher-web','bank-web'].includes(segments[0])) { res.writeHead(404); res.end(); return; }
  if (segments.length === 1) segments.push('index.html');
  const file = path.resolve(root,...segments);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
  if (apiOrigin && segments[segments.length - 1] === 'config.js') {
    res.setHeader('Content-Type','text/javascript'); res.end(`window.BQ_CONFIG = { apiBase: ${JSON.stringify(apiOrigin)} };`); return;
  }
  res.setHeader('Content-Type',({'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'})[path.extname(file)] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
}
const server = http.createServer((req,res) => serve(req,res));
let browser;
let context;
let page;
let origin;
const click = async (action) => { await page.locator(`[data-action="${action}"]`).first().click(); };
const ready = async () => { await page.waitForFunction(() => window.BQ && !BQ.state.working); };
async function login(dir,role) {
  await page.goto(`${origin}/${dir}/`);
  await page.locator('#loginForm [name=studentNo]').fill(role);
  await page.locator('#loginForm [name=password]').fill(pass);
  await page.locator('#loginForm button').click();
  await ready();
}
const fill = async (form,name,value) => page.locator(`#${form} [name="${name}"]`).fill(String(value));
const draftValues = async () => page.locator('#setMeta,#questionForm').evaluateAll((forms) => forms.map((form) => ({id:form.id,values:[...new FormData(form)]})));
async function retainDraft(action) {
  const before = dialogs.length;
  dismissDiscard = true;
  try { await action(); await ready(); } finally { dismissDiscard = false; }
  eq(dialogs.length,before+1);
  ok(dialogs.at(-1).message.includes('丢弃'));
}
async function test(name,fn) { await fn(); groups++; console.log('PASS ' + name); }
async function main() {
  await new Promise((resolve) => server.listen(0,'127.0.0.1',resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  let executablePath = process.env.CHROMIUM_PATH;
  let args = [];
  if (process.env.SPARTICUZ_PATH) { const runtime = (await import(process.env.SPARTICUZ_PATH)).default; executablePath = await runtime.executablePath(); args = runtime.args; }
  args = args.filter((arg) => !['--disable-web-security','--allow-running-insecure-content','--disable-site-isolation-trials'].includes(arg) && !arg.startsWith('--disable-features='));
  browser = await chromium.launch({executablePath,args,headless:true});
  context = await browser.newContext({viewport:{width:1440,height:1000}});
  await context.route('**/api/**',mock);
  page = await context.newPage();
  page.on('pageerror',(error) => errors.push(error.message));
  page.on('dialog',async (dialog) => {
    dialogs.push({type:dialog.type(),message:dialog.message()});
    if (dismissDiscard && dialog.type() === 'confirm' && dialog.message().includes('丢弃')) await dialog.dismiss();
    else await dialog.accept();
  });
  await test('学生独立登录、sessionStorage 和会话恢复',async () => {
    await login('web','student');
    await page.locator('[data-action=start-ranked]').waitFor();
    eq(await page.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)),['','s1']);
    eq(await page.evaluate(() => Object.keys(sessionStorage)),['bq_student_token']);
    eq(await page.evaluate(() => localStorage.length),0);
    await page.reload();
    await page.locator('[data-action=start-ranked]').waitFor();
    ok(requests.some((r) => r.p === '/api/auth/me'));
  });
  await test('开始请求响应丢失后跨题集、模式与关卡重试不重复创建',async () => {
    catalog.sets.push({...clone(fixture.sets[0]),id:'s2',title:'第二测试题集'});
    await click('refresh'); await ready();
    const before = sessions.size;
    const scopes = [
      {setId:'s1',selector:'[data-action=start-ranked]',failure:'unavailable',error:'模拟开始响应丢失'},
      {setId:'s1',selector:'[data-action=start-practice]',failure:'network',error:'无法连接 API'},
      {setId:'s1',selector:'[data-action=start-level][data-level=L1]',failure:'invalid',error:'练习会话响应无效'},
      {setId:'s1',selector:'[data-action=start-level][data-level=L2]',failure:'json',error:'接口未返回 JSON'},
      {setId:'s2',selector:'[data-action=start-ranked]',failure:'unavailable',error:'模拟开始响应丢失'}
    ];
    for (const scope of scopes) {
      await page.locator('[name=setFilter]').selectOption(scope.setId); await ready();
      failStart = scope.failure;
      await page.locator(scope.selector).click(); await ready();
      ok((await page.locator('#status').textContent()).includes(scope.error));
      eq(await page.locator('[data-action=answer]').count(),0);
      scope.data = requests.filter((r) => r.p === '/api/practice/start').at(-1).data;
    }
    eq(new Set(scopes.map((s) => s.data.requestId)).size,scopes.length);
    eq(sessions.size,before+scopes.length);
    await click('refresh'); await ready();
    for (const scope of scopes) {
      await page.locator('[name=setFilter]').selectOption(scope.setId); await ready();
      await page.locator(scope.selector).click(); await ready();
      eq(requests.filter((r) => r.p === '/api/practice/start').at(-1).data,scope.data);
      eq(sessions.size,before+scopes.length);
      ok(await page.locator('[data-action=submit-quiz]').isVisible());
      await click('submit-quiz'); await ready();
      eq(await page.locator('.stat strong').nth(2).textContent(),'0%');
      await click('go-home'); await ready();
    }
    catalog.sets.splice(catalog.sets.findIndex((s) => s.id === 's2'),1);
    await click('refresh'); await ready();
    eq(await page.locator('[name=setFilter]').inputValue(),'s1');
  });
  await test('整卷排名、首答锁定、失败同答重试和权威交卷',async () => {
    const before = sessions.size;
    await click('start-ranked'); await ready();
    const starts = requests.filter((r) => r.p === '/api/practice/start');
    ok(starts.slice(0,-1).every((r) => r.data.requestId !== starts.at(-1).data.requestId));
    eq(sessions.size,before+1);
    await page.locator('[data-action=answer][data-answer=A]').click();
    await ready();
    ok((await page.locator('#status').textContent()).includes('模拟判题'));
    eq(await page.locator('[data-action=answer]:disabled').count(),4);
    await click('retry-answer'); await ready();
    const saved = requests.filter((r) => r.p === '/api/check');
    eq(saved[0].data,saved[1].data);
    eq(await page.locator('.question-text img').count(),0);
    await page.locator('[data-route=history]').click();
    ok(await page.locator('[data-action=submit-quiz]').isVisible());
    await click('submit-quiz'); await ready();
    ok((await page.locator('#content').textContent()).includes('服务端确认：本次成绩参与排名'));
    eq(await page.locator('.stat strong').nth(2).textContent(),'50%');
    await click('go-history'); await ready();
    ok((await page.locator('#content').textContent()).includes('逐题最近作答'));
    await click('show-result'); await ready();
    await page.locator('.review summary').first().click();
    eq(await page.locator('.review').first().locator('.answer-option').count(),4);
    ok((await page.locator('.review').first().textContent()).includes('仅动物'));
    await click('go-history'); await ready();
  });
  await test('自由与关卡练习不上榜、服务端脱敏字符串原样显示、个人设置',async () => {
    await page.locator('[data-route=home]').click(); await ready();
    await click('start-level'); await ready();
    const start = requests.filter((r) => r.p === '/api/practice/start').at(-1);
    eq(start.data,{setId:'s1',level:'L1',mode:'practice',requestId:start.data.requestId});
    await page.locator('[data-action=answer][data-answer=B]').click(); await ready();
    await click('submit-quiz'); await ready();
    ok((await page.locator('#content').textContent()).includes('本次练习不上榜'));
    eq(await page.locator('.stat strong').nth(2).textContent(),'0%');
    await click('again'); await ready();
    const again = requests.filter((r) => r.p === '/api/practice/start').at(-1);
    eq(again.data,{...start.data,requestId:again.data.requestId});
    ok(again.data.requestId !== start.data.requestId);
    await page.locator('[data-action=answer][data-answer=A]').click(); await ready();
    await click('submit-quiz'); await ready();
    eq(await page.locator('.stat strong').nth(2).textContent(),'100%');
    await page.locator('[data-route=board]').click(); await ready();
    const expected = maskedNumbers.map((v) => v || '不公开');
    eq(await page.locator('#boardRows tbody tr td:nth-child(4)').allTextContents(),expected);
    eq(await page.locator('#boardRows img').count(),0);
    ok(!(await page.locator('#boardRows').textContent()).includes('2026001'));
    await page.locator('[name=scopeFilter]').selectOption('total');
    await ready();
    eq(await page.locator('#boardRows tbody tr td:nth-child(4)').allTextContents(),expected);
    ok(requests.filter((r) => r.p === '/api/board').at(-1).query.includes('scope=total'));
    await page.locator('[data-route=account]').click(); await ready();
    await fill('profileForm','name','新的显示名'); await page.locator('[name=showStudentNo]').check();
    await page.locator('#profileForm button').click(); await ready();
    eq(requests.filter((r) => r.p === '/api/auth/profile').at(-1).data,{name:'新的显示名',showStudentNo:true});
    await fill('passwordForm','oldPassword',pass); await fill('passwordForm','newPassword',pass+'x'); await fill('passwordForm','confirmPassword',pass+'x');
    await page.locator('#passwordForm button').click(); await ready();
    eq(await page.locator('[name=newPassword]').inputValue(),'');
    catalog.banks.push({id:'empty-bank',name:'暂无发布题集',libraries:[]});
    await page.locator('[data-route=home]').click(); await ready();
    await page.locator('[name=bankFilter]').selectOption('empty-bank'); await ready();
    await click('refresh'); await ready();
    eq(await page.locator('[name=bankFilter]').inputValue(),'empty-bank');
    eq(await page.locator('[name=setFilter]').inputValue(),'');
    eq(await page.locator('[data-action=start-ranked]').count(),0);
    await page.locator('[name=bankFilter]').selectOption(''); await ready();
  });
  await test('退出登录后清除未确认开始请求的幂等键',async () => {
    failStart = 'unavailable';
    await click('start-practice'); await ready();
    const pending = requests.filter((r) => r.p === '/api/practice/start').at(-1).data;
    ok((await page.locator('#status').textContent()).includes('模拟开始响应丢失'));
    await page.locator('#logout').click(); await ready();
    await fill('loginForm','studentNo','student'); await fill('loginForm','password',pass);
    await page.locator('#loginForm button').click(); await ready();
    const before = sessions.size;
    await click('start-practice'); await ready();
    const next = requests.filter((r) => r.p === '/api/practice/start').at(-1).data;
    ok(next.requestId !== pending.requestId);
    eq({...next,requestId:pending.requestId},pending);
    eq(sessions.size,before+1);
    await click('submit-quiz'); await ready();
    await click('go-home'); await ready();
  });
  await test('会话过期清理与三站隔离',async () => {
    expire = true;
    await page.locator('[data-route=history]').click(); await ready();
    await page.locator('#loginForm').waitFor();
    eq(await page.evaluate(() => sessionStorage.getItem('bq_student_token')),null);
    expire = false;
    await page.goto(origin+'/teacher-web/');
    ok(await page.locator('#loginForm').isVisible());
    await login('teacher-web','student');
    ok((await page.locator('#status').textContent()).includes('没有本站访问权限'));
  });
  await test('教师分析、班级筛选、练习记录',async () => {
    const before = requests.length;
    await login('teacher-web','teacher');
    await page.locator('#statsContent table').waitFor();
    ok(requests.slice(before).some((r) => r.p === '/api/teacher/sets' && r.method === 'GET' && r.status === 200));
    ok(!requests.slice(before).some((r) => r.p === '/api/sets'));
    eq(await page.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)),['',...teacherSets().map((s) => s.id)]);
    const expected = ['0%','50%','100%','33%'];
    eq(await page.locator('#statsContent tbody tr td:nth-child(5)').allTextContents(),expected);
    eq(await page.locator('#statsContent .bar-row strong').allTextContents(),expected);
    eq(await page.locator('#statsContent .progress span').evaluateAll((nodes) => nodes.map((node) => node.style.width)),expected);
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/teacher/stats?') && r.url().includes('className=')),
      page.locator('[name=classFilter]').selectOption('高三(2)班')
    ]); await ready();
    await page.locator('[data-route=attempts]').click(); await ready();
    ok((await page.locator('#attemptRows').textContent()).includes('契约测试题集'));
    await page.locator('[name=setFilter]').selectOption(''); await ready();
    await click('refresh'); await ready();
    eq(await page.locator('[name=setFilter]').inputValue(),'');
    ok(!new URLSearchParams(requests.filter((r) => r.p === '/api/teacher/attempts').at(-1).query).has('set'));
  });
  await test('教师私有目录包含未发布和仅历史题集，筛选与刷新不回退公共目录',async () => {
    const before = requests.length;
    for (const id of ['draft-set','archived-set']) {
      ok(!catalog.sets.some((s) => s.id === id && s.published));
      await page.locator('[name=setFilter]').selectOption(id); await ready();
      let params = new URLSearchParams(requests.filter((r) => r.p === '/api/teacher/attempts').at(-1).query);
      eq(params.get('set'),id); eq(params.get('className'),'高三(2)班');
      ok((await page.locator('#attemptRows').textContent()).includes(teacherSets().find((s) => s.id === id).title));
      await click('refresh'); await ready();
      eq(await page.locator('[name=setFilter]').inputValue(),id);
      await page.locator('[data-route=stats]').click(); await ready();
      params = new URLSearchParams(requests.filter((r) => r.p === '/api/teacher/stats').at(-1).query);
      eq(params.get('set'),id); eq(params.get('className'),'高三(2)班');
      ok(await page.locator('#statsContent table').isVisible());
      await page.locator('[data-route=attempts]').click(); await ready();
    }
    const archived = archivedSets.pop();
    await click('refresh'); await ready();
    eq(await page.locator('[name=setFilter]').inputValue(),'s1');
    archivedSets.push(archived);
    await page.locator('[name=setFilter]').selectOption(''); await ready();
    await click('refresh'); await ready();
    eq(await page.locator('[name=setFilter]').inputValue(),'');
    ok(!new URLSearchParams(requests.filter((r) => r.p === '/api/teacher/attempts').at(-1).query).has('set'));
    ok(!requests.slice(before).some((r) => r.p === '/api/sets'));
  });
  await test('学生单个建立、批量预览部分失败和密码重置',async () => {
    await page.locator('[data-route=students]').click(); await ready();
    for (const [k,v] of Object.entries({studentNo:'2026003',name:'赵新',className:'高三(2)班',password:pass})) await fill('createStudent',k,v);
    await page.locator('#createStudent button').click(); await ready();
    ok((await page.locator('#studentRows').textContent()).includes('赵新'));
    await fill('previewBatch','rows',`2026004\t甲\t高三(2)班\t${pass}\n2026005\t乙\t高三(2)班\t${pass}`);
    await page.locator('#previewBatch button').click(); await ready();
    ok(!(await page.locator('#batchPreview').textContent()).includes(pass));
    await click('create-batch'); await ready();
    ok((await page.locator('#batchPreview').textContent()).includes('学号重复'));
    await fill('previewBatch','rows',`2026006\t丙\t高三(2)班\t ${pass} `);
    await page.locator('#previewBatch button').click(); await ready();
    failBatch = true;
    await click('create-batch'); await ready();
    eq(requests.filter((r) => r.p === '/api/teacher/students' && r.data?.students).at(-1).data.students[0].password,` ${pass} `);
    eq(await page.locator('[data-action=create-batch]').count(),0);
    ok((await page.locator('#batchPreview').textContent()).includes('不要盲目重复创建'));
    await fill('previewBatch','rows',`2026007\t丁\t高三(2)班\t${pass}`);
    await page.locator('#previewBatch button').click(); await ready();
    await page.locator('[name=classFilter]').selectOption(''); await ready();
    eq(await page.locator('[data-action=create-batch]').count(),0);
    await click('reset-password'); await fill('resetPasswordForm','password',pass+'reset');
    await page.locator('#resetPasswordForm button:not([type=button])').click(); await ready();
    ok((await page.locator('#status').textContent()).includes('所有会话已撤销'));
    await page.locator('#logout').click(); await ready();
    eq(await page.evaluate(() => sessionStorage.getItem('bq_teacher_token')),null);
  });
  await test('题库站角色拒绝与完整题集编辑发布',async () => {
    await login('bank-web','teacher');
    ok((await page.locator('#status').textContent()).includes('没有本站访问权限'));
    await login('bank-web','editor');
    await click('open-set'); await ready();
    const original = clone(catalog.sets.find((s) => s.id === 's1'));
    await fill('setMeta','title','更新后的题集');
    await fill('questionForm','stem','更新后的题干');
    await fill('questionForm','optionA','新选项 A');
    await fill('questionForm','explanation','完整可视化解析');
    await fill('questionForm','score',4);
    await page.locator('#questionForm [name=answer]').selectOption('B');
    await click('preview-question'); await ready();
    ok((await page.locator('#questionPreview').textContent()).includes('完整可视化解析'));
    await click('move-down'); await ready();
    await click('save-draft'); await ready();
    let payload = requests.filter((r) => r.p === '/api/content/publish').at(-1).data;
    eq(payload.published,false); eq(payload.questions[1].id,'q1'); eq(payload.questions[1].number,2); eq(payload.questions[1].score,4); eq(payload.questions[1].knowledgeIds,['p1']); eq(payload.totalScore,7);
    eq(payload.revision,original.revision);
    eq(payload.questions.map((q) => [q.id,q.revision]),[original.questions[1],original.questions[0]].map((q) => [q.id,q.revision]));
    const saved = clone(catalog.sets.find((s) => s.id === 's1'));
    ok(saved.revision !== original.revision);
    ok(saved.questions.find((q) => q.id === 'q1').revision !== q1.revision);
    ok((await page.locator('#content .notice').first().textContent()).includes(saved.revision));
    ok((await page.locator('#questionForm [name=knowledge]').inputValue()).includes('服务端规范化考点'));
    eq(requests.filter((r) => r.p === '/api/content/publish').at(-1).status,200);
    await click('publish-set'); await ready();
    payload = requests.filter((r) => r.p === '/api/content/publish').at(-1).data;
    eq(payload.published,true); eq(payload.title,'更新后的题集');
    eq(payload.revision,saved.revision);
    eq(payload.questions.map((q) => [q.id,q.revision]),saved.questions.map((q) => [q.id,q.revision]));
    eq(requests.filter((r) => r.p === '/api/content/publish').at(-1).status,200);
    ok((await page.locator('#status').textContent()).includes('题集已发布'));
    await click('back-sets'); await ready();
    ok(await page.locator('[data-action=new-set]').isVisible());
    await click('unpublish'); await ready();
    ok((await page.locator('#status').textContent()).includes('已下架'));
  });
  await test('题集 revision 冲突保留完整草稿、原修订号和离开确认',async () => {
    await page.locator('[data-action=open-set][data-id=s1]').click(); await ready();
    const original = clone(catalog.sets.find((s) => s.id === 's1'));
    await fill('setMeta','title','冲突时保留的题集标题');
    await fill('setMeta','subtitle','尚未提交的副标题');
    await fill('questionForm','stem','冲突时保留的题干');
    await fill('questionForm','optionC','冲突时保留的选项');
    await fill('questionForm','explanation','冲突时保留的解析');
    const draft = await draftValues();
    const current = catalog.sets.find((s) => s.id === 's1');
    Object.assign(current,revise({...current,subtitle:'其他编辑者的服务端副标题'}));
    const serverBefore = clone({sets:catalog.sets,questions:[...questionStore]});
    const before = requests.length;
    for (const action of ['save-draft','publish-set']) {
      await click(action); await ready();
      const request = requests.filter((r) => r.p === '/api/content/publish').at(-1);
      eq(request.status,409); eq(request.data.revision,original.revision);
      eq(request.data.title,'冲突时保留的题集标题');
      eq(request.data.questions[0].stem,'冲突时保留的题干');
      ok((await page.locator('#status').textContent()).includes('题集 s1 的 revision 缺失或已过期'));
      eq(await draftValues(),draft);
      eq({sets:catalog.sets,questions:[...questionStore]},serverBefore);
    }
    eq(requests.slice(before).map((r) => r.p),['/api/content/publish','/api/content/publish']);
    await retainDraft(() => click('back-sets'));
    eq(await draftValues(),draft);
    await click('keep-question'); await ready();
    eq(await draftValues(),draft);
    ok((await page.locator('#content .notice').first().textContent()).includes(original.revision));
    ok((await page.locator('#content .notice').first().textContent()).includes('有未保存的更改'));
    await click('back-sets'); await ready();
    await page.locator('[data-action=open-set][data-id=s1]').click(); await ready();
    eq(await page.locator('#setMeta [name=title]').inputValue(),original.title);
    eq(await page.locator('#setMeta [name=subtitle]').inputValue(),current.subtitle);
    ok((await page.locator('#content .notice').first().textContent()).includes(current.revision));
    await click('back-sets'); await ready();
  });
  await test('新题集复用单题 revision 冲突不创建题集、不覆盖题目并保留草稿',async () => {
    await click('new-set'); await ready();
    await fill('setMeta','title','复用冲突草稿');
    await click('open-reuse'); await ready(); await click('reuse-question'); await ready();
    const id = await page.locator('#setMeta [name=id]').inputValue();
    const qid = await page.locator('#questionForm [name=id]').inputValue();
    const original = clone(questionStore.get(qid));
    await fill('questionForm','source','本地复用题来源草稿');
    const draft = await draftValues();
    saveQuestion({...original,source:'其他编辑者更新的来源'},true);
    const serverBefore = clone({sets:catalog.sets,questions:[...questionStore]});
    await click('save-draft'); await ready();
    const request = requests.filter((r) => r.p === '/api/content/publish').at(-1);
    eq(request.status,409); eq(request.data.revision,undefined);
    eq(request.data.questions[0].revision,original.revision);
    ok((await page.locator('#status').textContent()).includes(`题目 ${qid} 的 revision 缺失或已过期`));
    eq(await draftValues(),draft);
    eq({sets:catalog.sets,questions:[...questionStore]},serverBefore);
    ok(!catalog.sets.some((s) => s.id === id));
    await retainDraft(() => click('back-sets'));
    eq(await draftValues(),draft);
    await click('back-sets'); await ready();
  });
  await test('Word 格式/体积拦截、导入警告和图片上传',async () => {
    await click('open-set'); await ready();
    await page.locator('#docxFile').setInputFiles({name:'invalid.docx',mimeType:'application/octet-stream',buffer:Buffer.from('not a zip')});
    await click('import-docx'); await ready();
    ok((await page.locator('#status').textContent()).includes('真实的 .docx'));
    await page.locator('#docxFile').setInputFiles({name:'large.docx',mimeType:'application/octet-stream',buffer:Buffer.alloc(8388609)});
    await click('import-docx'); await ready();
    ok((await page.locator('#status').textContent()).includes('超过 8 MiB'));
    const before = requests.filter((r) => r.p === '/api/content/import-docx').length;
    eq(before,0);
    await page.locator('#docxFile').setInputFiles({name:'test.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:Buffer.from([80,75,3,4,0,0])});
    failImport = true;
    await click('import-docx'); await ready();
    ok((await page.locator('#status').textContent()).includes('格式不受支持'));
    eq(await page.locator('.list button').count(),2);
    eq(await page.locator('#docxFile').inputValue().then((v) => v.endsWith('test.docx')),true);
    await click('import-docx'); await ready();
    ok((await page.locator('#importWarnings').textContent()).includes('缺少答案'));
    await click('publish-set'); await ready();
    ok((await page.locator('#status').textContent()).includes('请选择正确答案'));
    await page.locator('#questionForm [name=answer]').selectOption('A');
    await page.locator('#imageFile').setInputFiles({name:'bad.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg></svg>')});
    await click('upload-image'); await ready();
    ok((await page.locator('#status').textContent()).includes('禁止 SVG'));
    await page.locator('#imageFile').setInputFiles({name:'test.png',mimeType:'image/png',buffer:Buffer.from([137,80,78,71,13,10,26,10,0])});
    await click('upload-image'); await ready();
    eq(await page.locator('#questionForm [name=image]').inputValue(),'/assets/hash.png');
    eq(await page.locator('#questionPreview img').getAttribute('crossorigin'),'anonymous');
    await click('remove-image'); await ready();
    eq(await page.locator('#questionForm [name=image]').inputValue(),'');
    await click('save-draft'); await ready();
    const request = requests.filter((r) => r.p === '/api/content/publish').at(-1);
    eq(request.status,200); ok(!Object.hasOwn(request.data.questions.find((q) => q.id === 'imported-q'),'revision'));
    ok(/^[0-9a-f]{64}$/.test(catalog.sets.find((s) => s.id === 's1').questions.find((q) => q.id === 'imported-q').revision));
  });
  await test('新建/移除/复用题目与单题保存',async () => {
    await click('back-sets'); await ready(); await click('new-set'); await ready();
    await fill('setMeta','title','新建测试题集');
    await click('open-reuse'); await ready();
    await click('reuse-question'); await ready();
    await click('add-question'); await ready();
    for (const [k,v] of Object.entries({stem:'新题',optionA:'A项',optionB:'B项',optionC:'C项',optionD:'D项',explanation:'新题解析'})) await fill('questionForm',k,v);
    await page.locator('#questionForm [name=answer]').selectOption('A');
    await click('keep-question'); await ready();
    await click('remove-question'); await ready();
    eq(await page.locator('.list button').count(),1);
    await click('save-draft'); await ready();
    await page.locator('[data-route=questions]').click(); await ready();
    await click('edit-single'); await ready();
    const qid = await page.locator('#questionForm [name=id]').inputValue();
    const original = clone(questionStore.get(qid));
    await fill('questionForm','source','编辑后的来源');
    await page.locator('#questionForm button[type=submit]').click(); await ready();
    let request = requests.filter((r) => r.p === '/api/content/questions' && r.method === 'POST').at(-1);
    eq(request.data.source,'编辑后的来源'); eq(request.data.revision,original.revision); eq(request.status,200);
    ok((await page.locator('#questionForm [name=knowledge]').inputValue()).includes('服务端规范化考点'));
    const saved = clone(questionStore.get(qid));
    ok(saved.revision !== original.revision);
    await fill('questionForm','source','连续保存后的来源');
    await page.locator('#questionForm button[type=submit]').click(); await ready();
    request = requests.filter((r) => r.p === '/api/content/questions' && r.method === 'POST').at(-1);
    eq(request.data.revision,saved.revision); eq(request.status,200);
    ok((await page.locator('#status').textContent()).includes('单题已保存'));
    await click('edit-single'); await ready();
    eq(await page.locator('#questionForm [name=source]').inputValue(),'连续保存后的来源');
  });
  await test('单题 revision 冲突保留全部编辑字段、重试原修订号和离开确认',async () => {
    const qid = await page.locator('#questionForm [name=id]').inputValue();
    const original = clone(questionStore.get(qid));
    await fill('questionForm','stem','单题冲突保留的题干');
    await fill('questionForm','source','单题冲突保留的来源');
    await fill('questionForm','optionD','单题冲突保留的选项');
    await fill('questionForm','explanation','单题冲突保留的解析');
    await page.locator('#questionForm [name=answer]').selectOption('D');
    const draft = await draftValues();
    saveQuestion({...original,explanation:'其他编辑者保存的解析'},true);
    const serverBefore = clone({sets:catalog.sets,questions:[...questionStore]});
    const before = requests.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.locator('#questionForm button[type=submit]').click(); await ready();
      const request = requests.filter((r) => r.p === '/api/content/questions' && r.method === 'POST').at(-1);
      eq(request.status,409); eq(request.data.revision,original.revision);
      eq(request.data.source,'单题冲突保留的来源'); eq(request.data.answer,'D');
      ok((await page.locator('#status').textContent()).includes(`题目 ${qid} 的 revision 缺失或已过期`));
      eq(await draftValues(),draft);
      eq({sets:catalog.sets,questions:[...questionStore]},serverBefore);
    }
    eq(requests.slice(before).map((r) => [r.p,r.method]),[['/api/content/questions','POST'],['/api/content/questions','POST']]);
    await retainDraft(() => page.locator('[data-route=sets]').click());
    eq(await draftValues(),draft);
    await click('preview-question'); await ready();
    ok((await page.locator('#questionPreview').textContent()).includes('单题冲突保留的解析'));
    await page.locator('[data-route=sets]').click(); await ready();
    await page.locator('[data-route=questions]').click(); await ready();
    await click('edit-single'); await ready();
    eq(await page.locator('#questionForm [name=explanation]').inputValue(),'其他编辑者保存的解析');
  });
  await test('新建单题首次无 revision，保存回读后携带服务端 revision',async () => {
    await click('new-question'); await ready();
    for (const [k,v] of Object.entries({stem:'新建单题',optionA:'A项',optionB:'B项',optionC:'C项',optionD:'D项',explanation:'新建单题解析'})) await fill('questionForm',k,v);
    await page.locator('#questionForm [name=answer]').selectOption('A');
    await page.locator('#questionForm button[type=submit]').click(); await ready();
    let request = requests.filter((r) => r.p === '/api/content/questions' && r.method === 'POST').at(-1);
    eq(request.status,200); ok(!Object.hasOwn(request.data,'revision'));
    const saved = clone(questionStore.get(request.data.id));
    ok(/^[0-9a-f]{64}$/.test(saved.revision));
    await fill('questionForm','source','新题连续保存');
    await page.locator('#questionForm button[type=submit]').click(); await ready();
    request = requests.filter((r) => r.p === '/api/content/questions' && r.method === 'POST').at(-1);
    eq(request.status,200); eq(request.data.revision,saved.revision);
  });
  await test('空草稿、不完整草稿、严格发布与题号安全追加',async () => {
    await page.locator('[data-route=sets]').click(); await ready();
    await click('new-set'); await ready();
    await click('save-draft'); await ready();
    let payload = requests.filter((r) => r.p === '/api/content/publish').at(-1).data;
    eq(payload.questions,[]); ok(!Object.hasOwn(payload,'revision'));
    const emptySaved = clone(catalog.sets.find((s) => s.id === payload.id));
    ok(/^[0-9a-f]{64}$/.test(emptySaved.revision));
    await click('publish-set'); await ready();
    ok((await page.locator('#status').textContent()).includes('至少需要一题'));
    await click('add-question'); await ready();
    await fill('questionForm','stem','待完善的草稿题');
    await fill('questionForm','number',9);
    await click('save-draft'); await ready();
    payload = requests.filter((r) => r.p === '/api/content/publish').at(-1).data;
    eq(payload.questions[0].answer,''); eq(payload.questions[0].options.A,'');
    eq(payload.revision,emptySaved.revision); ok(!Object.hasOwn(payload.questions[0],'revision'));
    const incompleteSaved = clone(catalog.sets.find((s) => s.id === payload.id));
    await click('publish-set'); await ready();
    ok((await page.locator('#status').textContent()).includes('请选择正确答案'));
    await click('add-question'); await ready();
    eq(await page.locator('#questionForm [name=number]').inputValue(),'10');
    await fill('questionForm','stem','第二道草稿题');
    await fill('questionForm','score',0);
    await click('save-draft'); await ready();
    ok((await page.locator('#status').textContent()).includes('分值应为 1—100000'));
    await fill('questionForm','score',3);
    await click('save-draft'); await ready();
    payload = requests.filter((r) => r.p === '/api/content/publish').at(-1).data;
    eq(payload.questions.map((q) => q.number),[9,10]);
    eq(payload.revision,incompleteSaved.revision);
    eq(payload.questions[0].revision,incompleteSaved.questions[0].revision);
    ok(!Object.hasOwn(payload.questions[1],'revision'));
    eq(requests.filter((r) => r.p === '/api/content/publish').at(-1).status,200);
    await click('back-sets'); await ready();
  });
  await test('目录实体四种写入、重命名与删除引用错误',async () => {
    await page.locator('[data-route=catalog]').click(); await ready();
    for (const kind of ['bank','library','pointSet','point']) {
      await click('new-entity'); await ready();
      await page.locator('#entityForm [name=kind]').selectOption(kind);
      await fill('entityForm','id','new-'+kind); await fill('entityForm','name','测试'+kind);
      if (kind === 'point') await page.locator('#entityForm [name=pointSetId]').selectOption('ps1');
      if (['library','pointSet'].includes(kind)) await page.locator('#entityForm [name=bankId]').selectOption('b1');
      await page.locator('#entityForm button').click(); await ready();
      ok((await page.locator('#status').textContent()).includes('已保存'));
    }
    await click('edit-entity'); await ready(); await fill('entityForm','name','新的题库名');
    await page.locator('#entityForm button').click(); await ready();
    eq(requests.filter((r) => r.p === '/api/content/banks').at(-1).data,{id:'b1',name:'新的题库名'});
    await click('delete-entity'); await ready();
    ok((await page.locator('#status').textContent()).includes('有子项或题目引用'));
  });
  await test('三站资源信任边界、时间格式与 0..1 百分比契约',async () => {
    for (const dir of ['web','teacher-web','bank-web']) {
      await page.goto(`${origin}/${dir}/`); await ready();
      eq(await page.evaluate(() => BQ.time(59.6)),'1分0秒');
      eq(await page.evaluate(() => [-1,0,0.005,0.5,1/3,1,2,null,'invalid'].map(BQ.percent)),['0%','0%','1%','50%','33%','100%','100%','0%','0%']);
      ok(await page.evaluate(() => BQ.image('/assets/test/hash.png').includes('crossorigin="anonymous"')));
      for (const imagePath of ['/assets/%2e%2e/private.png','/assets/test.svg','https://other.invalid/assets/test.png','/assets/test.png?token=secret']) {
        ok(!await page.evaluate((value) => BQ.image(value).startsWith('<img'),imagePath));
      }
    }
  });
  await test('非 JSON 的 401 仍清除令牌并显示登录',async () => {
    catalog.sets.find((s) => s.id === 's1').published = true;
    await login('web','student');
    await page.route('**/api/me/progress?*',(route) => route.fulfill({status:401,contentType:'text/html',body:'unauthorized'}));
    await page.locator('[data-route=history]').click(); await ready();
    ok(await page.locator('#loginForm').isVisible());
    eq(await page.evaluate(() => sessionStorage.getItem('bq_student_token')),null);
    await page.unroute('**/api/me/progress?*');
  });
  await test('错误 API 配置拒绝发送账号信息',async () => {
    await page.route('**/config.js',(route) => route.fulfill({contentType:'text/javascript',body:'window.BQ_CONFIG = { apiBase: "https://example.invalid/path" };'}));
    const before = requests.length;
    await page.goto(`${origin}/web/`); await ready();
    await fill('loginForm','studentNo','student'); await fill('loginForm','password',pass);
    await page.locator('#loginForm button').click(); await ready();
    ok((await page.locator('#status').textContent()).includes('独立 HTTPS origin'));
    eq(requests.length,before);
    await page.unroute('**/config.js');
  });
  await test('不同 origin 的三站独立登录与真实跨域题图请求',async () => {
    const origins = new Set([origin]);
    const observed = [];
    const gateway = http.createServer(async (req,res) => {
      const requestOrigin = req.headers.origin;
      observed.push({path:req.url,method:req.method,origin:requestOrigin,authorization:req.headers.authorization,mode:req.headers['sec-fetch-mode']});
      if (!origins.has(requestOrigin)) { res.writeHead(403); res.end(); return; }
      res.setHeader('Access-Control-Allow-Origin',requestOrigin);
      res.setHeader('Vary','Origin');
      res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (req.url === '/assets/week01/image1.png') {
        res.setHeader('Content-Type','image/png');
        res.end(fs.readFileSync(path.join(root,'server/data/assets/week01/image1.png')));
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const data = raw ? JSON.parse(raw) : {};
      const value = req.url === '/api/auth/login' ? {token:crypto.randomUUID(),user:user(data.studentNo)} :
        req.url === '/api/sets' ? {sets:fixture.sets.map(({questions,...s}) => s)} :
        req.url === '/api/banks' ? {banks:fixture.banks} :
        req.url === '/api/teacher/sets' ? {sets:teacherSets()} :
        req.url === '/api/teacher/students' ? {students} :
        req.url === '/api/content/catalog' ? fixture :
        req.url.startsWith('/api/teacher/stats') ? {attempts:0,students:0,questions:[],knowledge:[]} :
        req.url === '/api/practice/start' ? {sessionId:crypto.randomUUID(),set:fixture.sets[0],questions:[{...q1,image:'/assets/week01/image1.png',answer:undefined,explanation:undefined}]} :
        req.url.startsWith('/api/me/progress') ? {attempts:{},history:[]} : {ok:true};
      res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(value));
    });
    let gatewayOrigin;
    const independent = Array.from({length:3},() => http.createServer((req,res) => serve(req,res,gatewayOrigin)));
    let crossContext;
    try {
      for (const local of [gateway,...independent]) await new Promise((resolve) => local.listen(0,'127.0.0.1',resolve));
      gatewayOrigin = `http://127.0.0.1:${gateway.address().port}`;
      const addresses = independent.map((local) => `http://127.0.0.1:${local.address().port}`);
      addresses.forEach((value) => origins.add(value));
      crossContext = await browser.newContext();
      const tabs = [];
      for (const [i,[dir,role]] of [['web','student'],['teacher-web','teacher'],['bank-web','editor']].entries()) {
        const tab = await crossContext.newPage(); tabs.push(tab);
        tab.on('pageerror',(error) => errors.push(error.message));
        await tab.goto(`${addresses[i]}/${dir}/`);
        eq(await tab.locator('#loginForm').count(),1);
        eq(await tab.evaluate(() => sessionStorage.length),0);
        await tab.locator('#loginForm [name=studentNo]').fill(role);
        await tab.locator('#loginForm [name=password]').fill(pass);
        await tab.locator('#loginForm button').click();
        await tab.waitForFunction(() => !BQ.state.working);
        assert.ok(await tab.evaluate(() => Boolean(BQ.state.user)),JSON.stringify({dir,status:await tab.locator('#status').textContent(),observed:observed.map(({path,method,origin}) => ({path,method,origin}))}));
        eq(await tab.evaluate(() => Object.keys(sessionStorage)),[`bq_${dir === 'web' ? 'student' : dir === 'teacher-web' ? 'teacher' : 'bank'}_token`]);
        eq(await tab.locator('#status.error').count(),0);
        if (dir === 'teacher-web') {
          eq(await tab.locator('[name=setFilter] option').evaluateAll((nodes) => nodes.map((node) => node.value)),['',...teacherSets().map((s) => s.id)]);
          ok(observed.some((req) => req.path === '/api/teacher/sets' && req.method === 'GET' && req.origin === addresses[i] && req.authorization?.startsWith('Bearer ')));
          ok(!observed.some((req) => req.path === '/api/sets' && req.origin === addresses[i]));
        }
      }
      for (const [tab,key] of [[tabs[1],'teacher'],[tabs[2],'bank']]) {
        await tab.locator('#logout').click();
        await tab.waitForFunction(() => !BQ.state.working);
        eq(await tab.evaluate((site) => sessionStorage.getItem(`bq_${site}_token`),key),null);
      }
      ok(await tabs[0].evaluate(() => Boolean(sessionStorage.getItem('bq_student_token'))));
      await tabs[0].locator('[data-action=start-practice]').click();
      await tabs[0].waitForFunction(() => document.querySelector('.question-image')?.naturalWidth > 0);
      const resource = observed.find((req) => req.path === '/assets/week01/image1.png');
      eq(resource.origin,addresses[0]); eq(resource.mode,'cors'); eq(resource.authorization,undefined);
      ok(observed.some((req) => req.method === 'OPTIONS' && req.path === '/api/auth/login'));
      ok(observed.filter((req) => req.method !== 'OPTIONS' && ['/api/practice/start','/api/content/catalog','/api/teacher/students','/api/teacher/sets'].includes(req.path)).every((req) => req.authorization?.startsWith('Bearer ')));
    } finally {
      if (crossContext) await crossContext.close();
      await Promise.all([gateway,...independent].map((local) => new Promise((resolve) => { local.close(resolve); local.closeAllConnections(); })));
    }
  });
  await test('三站移动端布局、静态资源独立和请求安全',async () => {
    await page.setViewportSize({width:390,height:844});
    for (const dir of ['web','teacher-web','bank-web']) {
      await page.goto(`${origin}/${dir}/`);
      await ready();
      await page.locator('h1').waitFor();
      ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      ok(await page.evaluate(() => [...document.scripts].every((s) => new URL(s.src).pathname.startsWith(location.pathname))));
    }
    for (const req of requests) {
      ok(!req.headers['x-teacher-code'] && !req.headers['x-content-key'] && !req.headers['x-worker-key']);
      if (!['/api/auth/login','/api/sets','/api/banks'].includes(req.p)) ok(req.auth?.startsWith('Bearer '));
    }
    eq(requests.filter((r) => r.status === 404).map((r) => r.p),[]);
    eq(requests.filter((r) => r.status === 409).map((r) => r.p),['/api/content/publish','/api/content/publish','/api/content/publish','/api/content/questions','/api/content/questions']);
    eq(errors,[]);
  });
  console.log(JSON.stringify({groups,assertions:checks,requests:requests.length,conflicts:requests.filter((r) => r.status === 409).length,pageErrors:errors,mode:'contract-mock-with-real-cors'},null,2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => { if (browser) await browser.close(); await new Promise((resolve) => server.close(resolve)); });
