import { getSet } from './catalog.mjs';

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求内容无效');
  return value;
}

function text(value, label, limit, required = false) {
  if (typeof value !== 'string' || [...value].length > limit || value.includes('\0')) fail(`${label}格式无效`);
  value = value.trim();
  if (required && !value) fail(`缺少${label}`);
  return value;
}

function truthy(value) {
  return value === true || value === 1 || ['true', 'yes', '1'].includes(String(value).toLowerCase());
}

function account(user) {
  if (!user || typeof user !== 'object' || !['string', 'number'].includes(typeof user.id) || !String(user.id).trim()) fail('需要登录');
  return { id: text(String(user.id), '用户 ID', 128, true), studentNo: text(user.studentNo ?? '', '学号', 128),
    name: text(user.name ?? '', '姓名', 200), className: text(user.className ?? '', '班级', 200), showStudentNo: truthy(user.showStudentNo) };
}

function statement(env, sql, ...values) {
  return env.DB.prepare(sql).bind(...values);
}

function points(question) {
  if (question.score) return Math.trunc(Number(question.score));
  const value = 10 + (1 - Number(question.difficulty || 0.85)) * 20, floor = Math.floor(value);
  return Math.max(2, value - floor === 0.5 ? floor + floor % 2 : Math.round(value));
}

function clientQuestion(question) {
  const { answer, explanation, ...safe } = question;
  return safe;
}

function fingerprint(setId, level, mode) {
  return JSON.stringify({ setId, level, mode });
}

function sameRequest(session, key) {
  if ((session.request_fingerprint ?? fingerprint(session.set_id, session.level, session.mode)) !== key) fail('幂等键已用于其他练习请求');
}

async function startResult(env, session) {
  const rows = await statement(env, 'SELECT question_json FROM practice_questions WHERE session_id=? ORDER BY position', session.id).all();
  return { sessionId: session.id, set: JSON.parse(session.set_meta_json), questions: rows.results.map(row => clientQuestion(JSON.parse(row.question_json))) };
}

async function start(env, user, payload) {
  const setId = text(payload.setId, '题集 ID', 128, true), level = text(payload.level ?? '', '关卡', 128);
  const mode = payload.mode ?? 'ranked';
  if (!['ranked', 'practice'].includes(mode)) fail('练习模式无效');
  if (mode === 'ranked' && level) fail('排名模式不能指定关卡');
  let key = Object.hasOwn(payload, 'requestId') ? payload.requestId : payload.idempotencyKey;
  if (key != null) key = text(key, '幂等键', 128, true);
  else key = null;
  const signature = fingerprint(setId, level, mode);
  if (key !== null) {
    const existing = await statement(env, 'SELECT * FROM practice_sessions WHERE user_id=? AND request_key=?', user.id, key).first();
    if (existing) { sameRequest(existing, signature); return startResult(env, existing); }
  }
  const set = await getSet(env, setId);
  if (!set) fail('题集不存在或未发布');
  if (!Array.isArray(set.questions) || !set.questions.length) fail('题集没有可练习题目');
  const questions = level ? set.questions.filter(q => (q.level ?? '') === level) : set.questions;
  if (!questions.length) fail('关卡不存在或没有题目');
  const { questions: ignored, ...meta } = set;
  const revision = text(String(set.revision || ''), '内容修订号', 256);
  const id = crypto.randomUUID(), now = new Date().toISOString();
  const writes = [statement(env, `INSERT INTO practice_sessions
    (id,user_id,request_key,request_fingerprint,set_id,set_title,set_meta_json,revision,student_no,name,class_name,show_student_no,mode,level,question_count,started_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,request_key) DO NOTHING`,
  id, user.id, key, key === null ? null : signature, setId, String(meta.title || ''), JSON.stringify(meta), revision,
  user.studentNo, user.name, user.className, Number(user.showStudentNo), mode, level, questions.length, now)];
  for (const [index, question] of questions.entries()) {
    if (typeof question.id !== 'string' || !question.id) fail('题目 ID 无效');
    writes.push(statement(env, `INSERT INTO practice_questions(session_id,qid,position,question_json,answer,base_score)
      SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM practice_sessions WHERE id=?)`,
    id, question.id, index + 1, JSON.stringify(question), String(question.answer || '').trim().toUpperCase(), points(question), id));
  }
  await env.DB.batch(writes);
  const session = await statement(env, key === null ? 'SELECT * FROM practice_sessions WHERE id=?' : 'SELECT * FROM practice_sessions WHERE user_id=? AND request_key=?',
    ...(key === null ? [id] : [user.id, key])).first();
  sameRequest(session, signature);
  return startResult(env, session);
}

async function snapshot(env, user, id) {
  if (typeof id !== 'string' || !id) fail('缺少练习会话 ID');
  const [sessions, questions] = await env.DB.batch([
    statement(env, 'SELECT * FROM practice_sessions WHERE id=? AND user_id=?', id, user.id),
    statement(env, 'SELECT * FROM practice_questions WHERE session_id=? AND EXISTS(SELECT 1 FROM practice_sessions WHERE id=? AND user_id=?) ORDER BY position', id, id, user.id),
  ]);
  const session = sessions.results[0];
  if (!session) fail('练习会话不存在');
  return { session, rows: questions.results };
}

function feedback(row) {
  if (row.feedback_json) return JSON.parse(row.feedback_json);
  const q = JSON.parse(row.question_json);
  return { qid: row.qid, isCorrect: row.selected === row.answer, userAnswer: row.selected, correctAnswer: row.answer,
    explanation: q.explanation || '', knowledge: q.knowledge || [], score: row.earned_score,
    currentScore: row.current_score, combo: row.combo, comboMax: row.combo_max };
}

async function write(env, session, statements) {
  try {
    await env.DB.batch([statement(env, `UPDATE practice_sessions SET version=CASE
      WHEN version=? AND submitted_at IS NULL THEN version+1 ELSE -1 END WHERE id=?`, session.version, session.id), ...statements]);
    return true;
  } catch (error) {
    if (/practice_version/.test(String(error))) return false;
    throw error;
  }
}

async function check(env, user, payload) {
  const qid = text(payload.qid, '题目 ID', 128, true);
  if (typeof payload.answer !== 'string') fail('答案必须是 A、B、C 或 D');
  const answer = payload.answer.trim().toUpperCase();
  if (!['A', 'B', 'C', 'D'].includes(answer)) fail('答案必须是 A、B、C 或 D');
  for (let retry = 0; retry < 64; retry++) {
    const { session, rows } = await snapshot(env, user, payload.sessionId), row = rows.find(q => q.qid === qid);
    if (!row) fail('题目不属于当前练习');
    if (row.selected !== null) return feedback(row);
    if (session.submitted_at !== null) fail('练习已交卷');
    const q = JSON.parse(row.question_json), correct = Boolean(row.answer) && answer === row.answer;
    const combo = correct ? session.current_combo + 1 : 0, comboMax = Math.max(session.combo_max, combo);
    const earned = correct ? points(q) + Math.min(combo - 1, 5) * 2 : 0;
    const result = { qid, isCorrect: correct, userAnswer: answer, correctAnswer: row.answer, explanation: q.explanation || '',
      knowledge: q.knowledge || [], score: earned, currentScore: session.score + earned, combo, comboMax };
    const seq = Math.max(0, ...rows.map(q => q.answer_seq || 0)) + 1;
    if (await write(env, session, [statement(env, `UPDATE practice_questions SET selected=?,answered_at=?,earned_score=?,current_score=?,combo=?,combo_max=?,answer_seq=?,feedback_json=?
      WHERE session_id=? AND qid=? AND selected IS NULL`, answer, new Date().toISOString(), earned, result.currentScore, combo, comboMax, seq, JSON.stringify(result), session.id, qid)])) return result;
  }
  fail('练习正在更新，请重试');
}

function resultFor(session, rows, elapsed) {
  return { score: session.score, baseScore: session.base_score, correct: session.correct, total: rows.length,
    accuracy: rows.length ? session.correct / rows.length : 0, comboMax: session.combo_max,
    detail: rows.map(row => {
      const q = JSON.parse(row.question_json);
      return { qid: row.qid, number: q.number ?? null, userAnswer: row.selected || '', correctAnswer: row.answer,
        isCorrect: row.selected !== null && Boolean(row.answer) && row.selected === row.answer, score: row.earned_score || 0,
        baseScore: points(q), explanation: q.explanation || '', knowledge: q.knowledge || [] };
    }), durationSec: elapsed, setId: session.set_id, sessionId: session.id, ranked: session.mode === 'ranked' && !session.level };
}

async function submit(env, user, payload) {
  for (let retry = 0; retry < 64; retry++) {
    const { session, rows } = await snapshot(env, user, payload.sessionId);
    if (session.result_json) {
      const result = JSON.parse(session.result_json);
      result.accuracy = result.total ? result.correct / result.total : 0;
      return result;
    }
    if (session.submitted_at !== null) return resultFor(session, rows, session.duration_sec);
    const writes = [];
    if (Object.hasOwn(payload, 'answers')) {
      const answers = object(payload.answers);
      for (const [qid, value] of Object.entries(answers)) {
        if (!rows.some(row => row.qid === qid)) fail('题目不属于当前练习');
        if (typeof value !== 'string' || !['A', 'B', 'C', 'D'].includes(value.trim().toUpperCase())) fail('答案必须是 A、B、C 或 D');
      }
      let seq = Math.max(0, ...rows.map(row => row.answer_seq || 0));
      for (const row of rows) {
        if (row.selected !== null || !Object.hasOwn(answers, row.qid)) continue;
        const answer = answers[row.qid].trim().toUpperCase(), q = JSON.parse(row.question_json);
        const correct = Boolean(row.answer) && answer === row.answer;
        const combo = correct ? session.current_combo + 1 : 0;
        const comboMax = Math.max(session.combo_max, combo), earned = correct ? points(q) + Math.min(combo - 1, 5) * 2 : 0;
        const feedback = { qid: row.qid, isCorrect: correct, userAnswer: answer, correctAnswer: row.answer,
          explanation: q.explanation || '', knowledge: q.knowledge || [], score: earned, currentScore: session.score + earned, combo, comboMax };
        session.score += earned;
        session.base_score += correct ? points(q) : 0;
        session.correct += Number(correct);
        session.current_combo = combo;
        session.combo_max = comboMax;
        Object.assign(row, { selected: answer, earned_score: earned });
        writes.push(statement(env, `UPDATE practice_questions SET selected=?,answered_at=?,earned_score=?,current_score=?,combo=?,combo_max=?,answer_seq=?,feedback_json=?
          WHERE session_id=? AND qid=? AND selected IS NULL`, answer, new Date().toISOString(), earned, feedback.currentScore, combo, comboMax, ++seq, JSON.stringify(feedback), session.id, row.qid));
      }
    }
    const endedAt = new Date().toISOString(), elapsed = Math.max(0, Math.floor((Date.parse(endedAt) - Date.parse(session.started_at)) / 1000));
    const result = resultFor(session, rows, elapsed);
    writes.push(statement(env, 'UPDATE practice_sessions SET submitted_at=?,duration_sec=?,result_json=? WHERE id=?', endedAt, elapsed, JSON.stringify(result), session.id));
    if (await write(env, session, writes)) return result;
  }
  fail('练习正在更新，请重试');
}

function historyRow(row) {
  return { id: row.id, setId: row.set_id, title: row.set_title, score: row.score, baseScore: row.base_score,
    correct: row.correct, total: row.question_count, durationSec: row.duration_sec, createdAt: row.submitted_at, mode: row.mode, level: row.level };
}

async function progress(env, user, setId) {
  text(setId, '题集 ID', 128, true);
  const [sessions, answers] = await env.DB.batch([
    statement(env, 'SELECT * FROM practice_sessions WHERE user_id=? AND set_id=? ORDER BY started_at DESC', user.id, setId),
    statement(env, `SELECT pq.* FROM practice_questions pq JOIN practice_sessions ps ON ps.id=pq.session_id
      WHERE ps.user_id=? AND ps.set_id=? AND pq.answered_at IS NOT NULL
      ORDER BY pq.answered_at DESC,ps.started_at DESC,ps.id DESC,pq.answer_seq DESC`, user.id, setId),
  ]);
  const attempts = Object.create(null);
  for (const row of answers.results) if (!Object.hasOwn(attempts, row.qid)) attempts[row.qid] = {
    selected: row.selected, correct: row.selected === row.answer, level: JSON.parse(row.question_json).level || '', at: row.answered_at,
  };
  const submitted = sessions.results.filter(row => row.submitted_at !== null);
  return { attempts, best: Math.max(0, ...submitted.filter(row => row.mode === 'ranked' && !row.level).map(row => row.score)), history: submitted.slice(0, 100).map(historyRow) };
}

async function board(env, scope, setId, user) {
  if (!['week', 'total'].includes(scope)) fail('榜单范围无效');
  setId = text(setId, '题集 ID', 128, scope === 'week');
  let sql = `WITH ranked AS (SELECT *,ROW_NUMBER() OVER (PARTITION BY set_id,user_id
    ORDER BY score DESC,duration_sec ASC,submitted_at ASC,id ASC) AS attempt_rank
    FROM practice_sessions WHERE mode='ranked' AND level='' AND submitted_at IS NOT NULL${scope === 'week' ? ' AND set_id=?' : ''})`;
  if (scope === 'total') sql += `,totals AS (SELECT user_id,student_no,name,class_name,show_student_no,
    SUM(score) OVER (PARTITION BY user_id) AS score,SUM(correct) OVER (PARTITION BY user_id) AS correct,
    SUM(question_count) OVER (PARTITION BY user_id) AS question_count,
    FIRST_VALUE(duration_sec) OVER (PARTITION BY user_id ORDER BY score DESC,duration_sec ASC,submitted_at ASC,id ASC) AS duration_sec,
    MAX(submitted_at) OVER (PARTITION BY user_id) AS submitted_at,
    ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY submitted_at DESC,score DESC,duration_sec ASC,id ASC) AS profile_rank
    FROM ranked WHERE attempt_rank=1),best AS (SELECT * FROM totals WHERE profile_rank=1)`;
  else sql += ',best AS (SELECT * FROM ranked WHERE attempt_rank=1)';
  sql += `,limited AS (SELECT * FROM best ORDER BY score DESC,duration_sec ASC,submitted_at ASC,user_id ASC LIMIT 100)
    SELECT b.*,u.id AS profile_id,u.name AS profile_name,u.class_name AS profile_class,u.student_no AS profile_number,u.show_student_no AS profile_show
    FROM limited b LEFT JOIN users u ON u.id=b.user_id ORDER BY b.score DESC,b.duration_sec ASC,b.submitted_at ASC,b.user_id ASC`;
  const { results } = await statement(env, sql, ...(scope === 'week' ? [setId] : [])).all();
  return { rows: results.map((row, index) => {
    const live = row.profile_id !== null;
    const show = live ? truthy(row.profile_show) : user?.id === row.user_id ? user.showStudentNo : truthy(row.show_student_no);
    const number = show ? (live ? row.profile_number : row.student_no) : '';
    return { rank: index + 1, name: live ? row.profile_name : row.name, className: live ? row.profile_class : row.class_name,
      studentNo: number ? [...number].slice(0, -2).join('') + '**' : '', score: row.score, correct: row.correct, total: row.question_count, isMe: user?.id === row.user_id };
  }) };
}

async function stats(env, setId, className) {
  setId = text(setId, '题集 ID', 128, true);
  className = text(className, '班级', 200);
  const condition = 'ps.set_id=?' + (className ? ' AND ps.class_name=?' : ''), args = className ? [setId, className] : [setId];
  const [totals, answers] = await env.DB.batch([
    statement(env, `SELECT COUNT(*) AS attempts,COUNT(DISTINCT user_id) AS students,COALESCE(AVG(base_score),0) AS avg_score,
      COALESCE(MAX(base_score),0) AS max_score,COALESCE(MIN(base_score),0) AS min_score FROM practice_sessions ps WHERE ${condition} AND ps.submitted_at IS NOT NULL`, ...args),
    statement(env, `SELECT pq.* FROM practice_sessions ps JOIN practice_questions pq ON pq.session_id=ps.id WHERE ${condition}`, ...args),
  ]);
  const questions = new Map(), knowledge = new Map();
  function itemFor(qid, q) {
    if (!questions.has(qid)) questions.set(qid, { qid, number: q.number ?? null, stem: q.stem || '', answered: 0, correct: 0, options: { A: 0, B: 0, C: 0, D: 0 }, _at: '' });
    return questions.get(qid);
  }
  for (const row of answers.results) {
    const q = JSON.parse(row.question_json), item = itemFor(row.qid, q);
    if ((row.answered_at || '') >= item._at) Object.assign(item, { number: q.number ?? null, stem: q.stem || '', _at: row.answered_at || '' });
    if (row.answered_at === null) continue;
    const correct = Number(row.selected === row.answer);
    item.answered++; item.correct += correct;
    if (Object.hasOwn(item.options, row.selected)) item.options[row.selected]++;
    for (const name of new Set(q.knowledge || [])) {
      if (!knowledge.has(name)) knowledge.set(name, { name, answered: 0, correct: 0 });
      const point = knowledge.get(name); point.answered++; point.correct += correct;
    }
  }
  const set = await getSet(env, setId, true);
  for (const q of set?.questions || []) itemFor(q.id, q);
  const total = totals.results[0];
  const sorted = [...questions.values()].sort((a, b) => Number(a.number === null) - Number(b.number === null) || (a.number || 0) - (b.number || 0) || compare(a.qid, b.qid));
  return { attempts: total.attempts, students: total.students, avgScore: Math.round(total.avg_score * 10) / 10, maxScore: total.max_score, minScore: total.min_score,
    questions: sorted.map(({ _at, ...q }) => ({ ...q, accuracy: q.answered ? q.correct / q.answered : 0 })),
    knowledge: [...knowledge.values()].sort((a, b) => compare(a.name, b.name)).map(q => ({ ...q, accuracy: q.correct / q.answered })) };
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function attempts(env, setId, className) {
  setId = text(setId, '题集 ID', 128); className = text(className, '班级', 200);
  const filters = ['submitted_at IS NOT NULL'], args = [];
  if (setId) { filters.push('set_id=?'); args.push(setId); }
  if (className) { filters.push('class_name=?'); args.push(className); }
  const { results } = await statement(env, `SELECT * FROM practice_sessions WHERE ${filters.join(' AND ')} ORDER BY submitted_at DESC,id DESC LIMIT 100`, ...args).all();
  return { attempts: results.map(row => ({ ...historyRow(row), studentNo: row.student_no, name: row.name, className: row.class_name })) };
}

export async function handlePractice({ env, request, url, path, method, body = {}, user } = {}) {
  const post = method === 'POST' && ['/api/practice/start', '/api/check', '/api/submit'].includes(path);
  const get = method === 'GET' && ['/api/me/progress', '/api/board', '/api/teacher/sets', '/api/teacher/stats', '/api/teacher/attempts'].includes(path);
  if (!post && !get) return undefined;
  if (!user && path !== '/api/board') throw Object.assign(new Error('请先登录或重新登录'), { status: 401 });
  const current = path === '/api/board' && user == null ? null : account(user);
  if (path.startsWith('/api/teacher/') && !['teacher', 'admin'].includes(user.role)) throw Object.assign(new Error('此账号没有操作权限'), { status: 403 });
  if (post) {
    object(body);
    if (path === '/api/practice/start') return start(env, current, body);
    if (path === '/api/check') return check(env, current, body);
    return submit(env, current, body);
  }
  url ||= request ? new URL(request.url) : new URL('http://localhost');
  const param = name => url.searchParams.get(name) || '';
  if (path === '/api/me/progress') return progress(env, current, param('set'));
  if (path === '/api/board') return board(env, param('scope') || 'week', param('set'), current);
  if (path === '/api/teacher/stats') return stats(env, param('set'), param('className'));
  if (path === '/api/teacher/attempts') return attempts(env, param('set'), param('className'));
  const { results } = await env.DB.prepare(`SELECT id,title,published FROM sets UNION ALL
    SELECT set_id AS id,MAX(set_title) AS title,0 AS published FROM practice_sessions
    WHERE set_id NOT IN (SELECT id FROM sets) GROUP BY set_id ORDER BY id`).all();
  return { sets: results.map(row => ({ id: row.id, title: row.title, published: Boolean(row.published) })) };
}
