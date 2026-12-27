const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const list = (value, limit) => {
  if (!Array.isArray(value) || value.length > limit) fail(400, `列表无效或超过 ${limit} 项`);
  return value;
};
const id = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) fail(400, 'ID 格式无效');
  return value;
};
const text = (value, label, limit, required = false) => {
  if (typeof value !== 'string' || [...value].length > limit || /[\u0000\uD800-\uDFFF]/u.test(value)) fail(400, `${label}格式无效`);
  value = value.trim();
  if (required && !value) fail(400, `缺少${label}`);
  return value;
};
const ids = value => [...new Set(list(value, 500).map(id))];
function records(value, limit) {
  const seen = new Set();
  return list(value, limit).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(400, '词条或章节格式错误');
    const key = id(item.id);
    if (seen.has(key)) fail(400, '词条或章节 ID 重复');
    seen.add(key);
    return item;
  });
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const dump = value => JSON.stringify(canonical(value));
async function digest(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(dump(value)))), b => b.toString(16).padStart(2, '0')).join('');
}
function documents(DB, kind, key, value) {
  const encoded = dump(value), writes = [];
  for (let start = 0, part = 0; start < encoded.length; start += 80000, part++) {
    writes.push(DB.prepare('INSERT INTO cloze_documents VALUES (?,?,?,?)').bind(kind, key, part, encoded.slice(start, start + 80000)));
  }
  return writes;
}
const decode = rows => rows.length ? JSON.parse(rows.map(r => r.data).join('')) : null;
function normalize(raw, points) {
  const terms = new Map(), pools = new Map(), used = new Map();
  for (const item of records(raw, 5000)) {
    const name = text(item.name, '词条', 100, true);
    const aliases = list(item.aliases ?? [], 30).map(v => text(v, '别名', 100, true));
    const pointIds = ids(item.pointIds), enabled = item.enabled ?? true;
    if (!pointIds.length || pointIds.some(p => !points.has(p)) || typeof enabled !== 'boolean') fail(400, `${name}：请选择有效考点并检查启用状态`);
    const names = new Set([name, ...aliases].map(v => v.normalize('NFKC').toLowerCase().replaceAll('ß', 'ss').replaceAll('ς', 'σ')));
    terms.set(item.id, { id: item.id, name, aliases, pointIds, enabled });
    for (const point of pointIds) {
      if (!used.has(point)) { used.set(point, new Set()); pools.set(point, new Map()); }
      if ([...names].some(n => used.get(point).has(n))) fail(400, `${name}：同一考点下的词条或别名重复`);
      for (const n of names) used.get(point).add(n);
      if (enabled) pools.get(point).set(item.id, { id: item.id, name });
    }
  }
  return { terms, pools };
}
function lessonPack(item, terms, pools) {
  const published = item.published ?? false;
  if (typeof published !== 'boolean') fail(400, '发布状态无效');
  const title = text(item.title, '章节标题', 160, true);
  const body = text(item.text, '原文', 50000, published);
  const blanks = list(item.blanks, 300);
  const markers = [...body.matchAll(/\{\{([0-9]+)\}\}/g)].map(m => m[1]).sort();
  const expected = blanks.map((_, i) => String(i + 1)).sort();
  if (published && !blanks.length || markers.length !== body.split('{{').length - 1 || markers.length !== body.split('}}').length - 1 || dump(markers) !== dump(expected)) fail(400, `${title}：请检查原文空位与编号，每个编号须出现一次`);
  const base = { id: item.id, book: text(item.book ?? '', '教材册', 160), chapter: text(item.chapter ?? '', '章', 160), title, text: body };
  const lesson = { ...base, published, blanks: [] }, pack = { ...base, blanks: [] };
  let budget = 10000;
  for (const [index, blank] of blanks.entries()) {
    if (!blank || typeof blank !== 'object' || Array.isArray(blank)) fail(400, '空位格式错误');
    const answer = id(blank.termId), point = id(blank.pointId), prefer = ids(blank.prefer ?? []), exclude = ids(blank.exclude ?? []);
    const assigned = [answer, ...prefer, ...exclude];
    if (new Set(assigned).size !== assigned.length || assigned.some(key => !terms.get(key)?.pointIds.includes(point))) fail(400, `${title} 第 ${index + 1} 空：词条须属于当前考点且不能同时优先和排除`);
    lesson.blanks.push({ termId: answer, pointId: point, prefer, exclude });
    if (!published) continue;
    const pool = pools.get(point), preferred = prefer.filter(k => pool.has(k)).map(k => pool.get(k));
    const others = [...pool.values()].filter(word => !assigned.includes(word.id));
    if (!pool.has(answer) || preferred.length + others.length < 3) fail(400, `${title} 第 ${index + 1} 空：须启用答案并提供至少 3 个可用干扰项`);
    budget -= preferred.length + others.length;
    if (budget < 0) fail(400, `${title}：候选词过多，请拆分章节或细分考点`);
    pack.blanks.push({ pointId: point, answer: pool.get(answer), preferred, others });
  }
  return { lesson, pack };
}
async function catalog(DB) {
  const [state, docs] = await DB.batch([DB.prepare('SELECT revision FROM cloze_state WHERE id=1'), DB.prepare("SELECT data FROM cloze_documents WHERE kind='catalog' AND key='' ORDER BY part")]);
  return { revision: state.results[0].revision, ...(decode(docs.results) ?? { terms: [], lessons: [] }) };
}
async function save(env, body) {
  const DB = env.DB;
  const [states, versions, rows] = await DB.batch([DB.prepare('SELECT * FROM cloze_state WHERE id=1'), DB.prepare('SELECT version FROM catalog_version WHERE id=1'), DB.prepare('SELECT id FROM points')]);
  const state = states.results[0], version = versions.results[0].version;
  if (body.revision !== state.revision) fail(409, '教材 revision 已更新，请重新加载后再保存');
  const { terms, pools } = normalize(body.terms, new Set(rows.results.map(r => r.id)));
  const data = { terms: [...terms.values()], lessons: [] }, packs = [];
  let remaining = 16 * 1024 * 1024;
  for (const item of records(body.lessons, 500)) {
    const { lesson, pack } = lessonPack(item, terms, pools);
    data.lessons.push(lesson);
    if (lesson.published) {
      remaining -= new TextEncoder().encode(dump(pack)).byteLength;
      if (remaining < 0) fail(400, '已发布教材练习包总量超过 16 MiB');
      packs.push({ ...pack, revision: await digest(pack) });
    }
  }
  const revision = await digest(data);
  const writes = [DB.prepare('UPDATE catalog_version SET version=CASE WHEN version=? THEN version+1 ELSE -1 END WHERE id=1').bind(version),
    DB.prepare('UPDATE cloze_state SET revision=?,version=CASE WHEN version=? THEN version+1 ELSE -1 END WHERE id=1').bind(revision, state.version),
    DB.prepare('DELETE FROM cloze_packs'), DB.prepare('DELETE FROM cloze_documents'), DB.prepare('DELETE FROM cloze_points'), ...documents(DB, 'catalog', '', data)];
  for (const [position, { revision: rev, ...pack }] of packs.entries()) {
    writes.push(DB.prepare('INSERT INTO cloze_packs VALUES (?,?,?,?,?,?,?)').bind(pack.id, pack.title, pack.book, pack.chapter, pack.blanks.length, rev, position), ...documents(DB, 'pack', pack.id, pack));
  }
  for (const point of new Set([...terms.values()].flatMap(term => term.pointIds))) writes.push(DB.prepare('INSERT INTO cloze_points VALUES (?)').bind(point));
  try { await DB.batch(writes); }
  catch (error) {
    if (/cloze_snapshot|catalog_snapshot/.test(String(error))) fail(409, '教材或考点 revision 已更新，请重新加载后再保存');
    throw error;
  }
  return { revision, ...data };
}
async function readPack(DB, key) {
  const [meta, docs] = await DB.batch([DB.prepare('SELECT revision FROM cloze_packs WHERE id=?').bind(key), DB.prepare("SELECT data FROM cloze_documents WHERE kind='pack' AND key=? ORDER BY part").bind(key)]);
  return meta.results.length ? { ...decode(docs.results), revision: meta.results[0].revision } : null;
}
async function submit(env, user, body) {
  const DB = env.DB, requestId = id(body.requestId), key = id(body.lessonId), revision = id(body.revision);
  const answers = list(body.answers, 300).map(id), hash = await digest([key, revision, answers]);
  const prior = () => DB.prepare('SELECT digest,correct,total FROM cloze_attempts WHERE user_id=? AND request_id=?').bind(user.id, requestId).first();
  const previous = await prior();
  if (previous) {
    if (previous.digest !== hash) fail(400, '同一次提交不能更换答案');
    return { correct: previous.correct, total: previous.total };
  }
  const pack = await readPack(DB, key);
  if (!pack || pack.revision !== revision) fail(409, '章节 revision 已更新或已下架，请重新练习');
  if (answers.length !== pack.blanks.length) fail(400, '请完成全部空位');
  const points = new Map((await DB.prepare('SELECT id,name FROM points WHERE id IN (SELECT point_id FROM cloze_points)').all()).results.map(r => [r.id, r.name]));
  const mistakes = [];
  for (const [index, blank] of pack.blanks.entries()) {
    const chosen = answers[index];
    if (chosen === blank.answer.id) continue;
    const options = blank.preferred.length < 3 ? [...blank.preferred, ...blank.others] : blank.preferred;
    const word = options.find(v => v.id === chosen);
    if (!word) fail(400, '选项不属于该空');
    mistakes.push({ number: index + 1, pointId: blank.pointId, point: points.get(blank.pointId), answerId: blank.answer.id, answer: blank.answer.name, chosenId: chosen, chosen: word.name });
  }
  const total = answers.length, correct = total - mistakes.length;
  await DB.prepare('INSERT INTO cloze_attempts (user_id,request_id,digest,title,correct,total,mistakes,created_at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM cloze_packs WHERE id=? AND revision=?) ON CONFLICT(user_id,request_id) DO NOTHING')
    .bind(user.id, requestId, hash, [pack.book, pack.chapter, pack.title].filter(Boolean).join(' > '), correct, total, dump(mistakes), new Date().toISOString(), key, revision).run();
  const saved = await prior();
  if (!saved) fail(409, '章节 revision 已更新或已下架，请重新练习');
  if (saved.digest !== hash) fail(400, '同一次提交不能更换答案');
  return { correct: saved.correct, total: saved.total };
}
export async function handleCloze({ env, method, path, url, user, body }) {
  const content = path === '/api/content/cloze', teacher = path === '/api/teacher/cloze';
  if (!content && !teacher && path !== '/api/cloze' && !path.startsWith('/api/cloze/')) return undefined;
  if (!user) fail(401, '请先登录或重新登录');
  const role = content ? 'editor' : teacher ? 'teacher' : null;
  if (role && ![role, 'admin'].includes(user.role)) fail(403, '此账号没有操作权限');
  if (content && method === 'GET') return catalog(env.DB);
  if (content && method === 'POST') return save(env, body);
  if (teacher && method === 'GET') {
    const className = text(url.searchParams.get('className') ?? '', '班级', 200);
    const { results } = await env.DB.prepare("SELECT u.name,u.student_no AS studentNo,u.class_name AS className,a.title,a.correct,a.total,a.created_at AS createdAt,a.mistakes FROM cloze_attempts a JOIN users u ON u.id=a.user_id WHERE u.role='student' AND (?='' OR u.class_name=?) ORDER BY a.created_at DESC,a.rowid DESC LIMIT 100").bind(className, className).all();
    return { attempts: results.map(r => ({ ...r, mistakes: JSON.parse(r.mistakes) })) };
  }
  if (path === '/api/cloze/submit' && method === 'POST') return submit(env, user, body);
  if (path === '/api/cloze' && method === 'GET') return { lessons: (await env.DB.prepare('SELECT id,title,book,chapter,count,revision FROM cloze_packs ORDER BY position').all()).results };
  if (path.startsWith('/api/cloze/') && method === 'GET') {
    const pack = await readPack(env.DB, id(decodeURIComponent(path.slice(11))));
    if (!pack) fail(404, '章节不存在或已下架');
    return pack;
  }
  return undefined;
}
