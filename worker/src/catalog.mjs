import { imageInfo } from './catalog-images.mjs';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function id(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) fail(400, 'id 格式无效');
  return value;
}

function text(value, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || /[\u0000\uD800-\uDFFF]/u.test(value)) fail(400, '文本格式无效');
  value = value.trim();
  if (required && !value) fail(400, '缺少必填文本');
  return value;
}

function integer(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(400, '整数超出范围');
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function digest(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

export async function saveAsset(env, folder, filename, bytes) {
  id(folder);
  if (typeof filename !== 'string' || !filename || filename.length > 255 || /[/\\\u0000]/.test(filename)) fail(400, '图片文件名无效');
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 8 * 1024 * 1024) fail(400, '图片必须是非空字节，大小不超过 8 MiB');
  const type = await imageInfo(bytes), suffix = filename.split('.').pop().toLowerCase();
  if (!(type === 'jpg' ? ['jpg', 'jpeg'] : [type]).includes(suffix)) fail(400, '图片扩展名与实际内容不一致');
  const key = `${folder}/${await digest(bytes)}.${type}`;
  await env.IMAGES.put(key, bytes, { httpMetadata: { contentType: `image/${type === 'jpg' ? 'jpeg' : type}` } });
  return `/assets/${key}`;
}

async function snapshot(env) {
  const results = await env.DB.batch([
    'SELECT version FROM catalog_version WHERE id=1',
    'SELECT * FROM banks ORDER BY id', 'SELECT * FROM libraries ORDER BY id',
    'SELECT * FROM point_sets ORDER BY id', 'SELECT * FROM points ORDER BY id',
    'SELECT * FROM questions ORDER BY bank_id,number,qid',
    'SELECT * FROM question_points ORDER BY position,point_id',
    'SELECT * FROM sets ORDER BY created_at,id', 'SELECT * FROM set_questions ORDER BY position,qid',
    'SELECT * FROM set_drafts ORDER BY updated_at DESC',
  ].map(sql => env.DB.prepare(sql)));
  const [version, banks, libraries, pointSets, points, questions, links, sets, members, drafts] = results.map(result => result.results);
  const data = { version: version[0].version, banks, libraries, pointSets, points, questions: [], sets: [] };
  for (const row of questions) {
    const q = { ...JSON.parse(row.data), bankId: row.bank_id, number: row.number, level: row.level, score: row.default_score };
    const linked = links.filter(link => link.qid === row.qid).map(link => points.find(point => point.id === link.point_id));
    q.knowledgeIds = linked.map(point => point.id);
    q.knowledge = [...new Set([...(q.knowledge || []), ...linked.map(point => point.name)])];
    delete q.revision;
    q.revision = await digest(canonical(q));
    data.questions.push(q);
  }
  for (const row of sets) {
    const qs = members.filter(member => member.set_id === row.id).map(member => ({ ...data.questions.find(q => q.id === member.qid), number: member.number, level: member.level, score: member.score }));
    const levels = {};
    for (const q of qs) if (q.level) {
      const group = levels[q.level] ||= { id: q.level, count: 0, from: q.number, to: q.number };
      group.count++; group.from = Math.min(group.from, q.number); group.to = Math.max(group.to, q.number);
    }
    const set = { id: row.id, weekKey: row.week_key, title: row.title, subtitle: row.subtitle, libraryId: row.library_id, durationSec: row.duration_sec,
      bankId: libraries.find(library => library.id === row.library_id)?.bank_id, published: Boolean(row.published), totalScore: qs.reduce((sum, q) => sum + q.score, 0),
      questionCount: qs.length, levels: Object.keys(levels).sort().map(key => levels[key]), questions: qs };
    set.revision = await digest(canonical(set));
    data.sets.push(set);
  }
  data.drafts = drafts.flatMap(row => {
    try { return [{ ...JSON.parse(row.data), updatedAt: row.updated_at }]; } catch { return []; }
  });
  const refs = new Map();
  const bump = (qid, key) => {
    const entry = refs.get(qid) || { sets: 0, drafts: 0 };
    entry[key]++;
    refs.set(qid, entry);
  };
  for (const set of data.sets) if (set.published) for (const qid of new Set(set.questions.map(q => q.id))) bump(qid, 'sets');
  for (const draft of data.drafts) for (const qid of new Set((Array.isArray(draft.questions) ? draft.questions : []).map(q => q?.id).filter(Boolean))) bump(qid, 'drafts');
  const attach = (q) => {
    q.setCount = refs.get(q.id)?.sets || 0;
    q.draftCount = refs.get(q.id)?.drafts || 0;
  };
  for (const q of data.questions) attach(q);
  for (const set of data.sets) for (const q of set.questions) attach(q);
  return data;
}

export async function getSet(env, setId, includeUnpublished = false) {
  id(setId);
  return (await snapshot(env)).sets.find(set => set.id === setId && (set.published || includeUnpublished)) || null;
}

function metadata(set) {
  const { questions, ...meta } = set;
  return meta;
}

function catalog(data, publishedOnly = false) {
  const sets = data.sets.filter(set => !publishedOnly || set.published).map(metadata);
  const result = { banks: data.banks.map(bank => ({ ...bank, libraries: data.libraries.filter(library => library.bank_id === bank.id).map(library => ({ ...library, sets: sets.filter(set => set.libraryId === library.id) })) })),
    pointSets: data.pointSets.map(row => ({ id: row.id, bankId: row.bank_id, name: row.name })),
    points: data.points.map(row => ({ id: row.id, pointSetId: row.point_set_id, name: row.name })), sets };
  if (!publishedOnly) result.drafts = (data.drafts || []).map(draft => {
    const live = data.sets.find(set => set.id === draft.id);
    return { id: draft.id, title: draft.title, weekKey: draft.weekKey, subtitle: draft.subtitle, bankId: draft.bankId,
      libraryId: draft.libraryId, durationSec: draft.durationSec, questionCount: (draft.questions || []).length,
      totalScore: (draft.questions || []).reduce((sum, q) => sum + (Number(q.score) || 0), 0),
      published: Boolean(live?.published), updatedAt: draft.updatedAt };
  });
  return result;
}

async function write(env, data, statements) {
  try {
    await env.DB.batch([env.DB.prepare('UPDATE catalog_version SET version=CASE WHEN version=? THEN version+1 ELSE -1 END WHERE id=1').bind(data.version), ...statements]);
  } catch (error) {
    if (String(error).includes('catalog_snapshot')) fail(409, 'revision 已变化，请重新加载');
    if (/constraint|FOREIGN KEY|UNIQUE/i.test(String(error))) fail(400, '数据存在冲突或引用，不能操作');
    throw error;
  }
}

function revision(existing, payload) {
  if (existing && existing.revision !== payload.revision) fail(409, 'revision 缺失或已过期，请重新加载');
}

function normalize(data, raw, bank, incomplete = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, '题目必须是对象');
  const qid = id(raw.id), existing = data.questions.find(q => q.id === qid);
  revision(existing, raw);
  const bankId = id(raw.bankId ?? bank ?? existing?.bankId ?? 'bank_bio');
  if ((bank && bank !== bankId) || !data.banks.some(row => row.id === bankId)) fail(400, '题库不存在或不匹配');
  if (data.sets.some(set => set.bankId !== bankId && set.questions.some(q => q.id === qid))) fail(400, '题目已被其他题库引用');
  if ((raw.type ?? 'single_choice') !== 'single_choice') fail(400, '仅支持 single_choice');
  const difficulty = raw.difficulty ?? 0.85;
  if (typeof difficulty !== 'number' || !Number.isFinite(difficulty) || difficulty < 0 || difficulty > 1) fail(400, 'difficulty 无效');
  const options = raw.options ?? {};
  if (!options || Array.isArray(options) || typeof options !== 'object' || Object.keys(options).some(key => !'ABCD'.includes(key) || key.length !== 1)) fail(400, '选项无效');
  const answer = text(raw.answer ?? '', 1).toUpperCase();
  if (!['', 'A', 'B', 'C', 'D'].includes(answer) || (!incomplete && !answer)) fail(400, '答案必须为 A、B、C、D 之一');
  let knowledge = raw.knowledge ?? [];
  if (typeof knowledge === 'string') knowledge = knowledge.split(',').map(s => s.trim()).filter(Boolean);
  const knowledgeIds = raw.knowledgeIds ?? [];
  if (!Array.isArray(knowledge) || knowledge.length > 100 || !Array.isArray(knowledgeIds) || knowledgeIds.length > 100) fail(400, '考点列表无效');
  for (const pointId of knowledgeIds) {
    const point = data.points.find(row => row.id === id(pointId));
    if (!point || !data.pointSets.some(row => row.id === point.point_set_id && row.bank_id === bankId)) fail(400, '考点不存在或不属于该题库');
  }
  const image = text(raw.image ?? '', 512);
  if (image && !/^\/assets\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.(png|jpe?g|gif|webp)$/i.test(image)) fail(400, '图片路径无效');
  const score = 10 + (1 - difficulty) * 20, floor = Math.floor(score);
  const rounded = score - floor === 0.5 ? floor + floor % 2 : Math.round(score);
  return { id: qid, bankId, number: integer(raw.number ?? existing?.number ?? 0, 0, 1000000), type: 'single_choice', stem: text(raw.stem ?? '', 100000, true),
    options: Object.fromEntries([... 'ABCD'].map(key => [key, text(options[key] ?? '', 20000, !incomplete)])), answer, explanation: text(raw.explanation ?? '', 200000),
    difficulty, source: text(raw.source ?? '', 1000), knowledge: [...new Set(knowledge.map(name => text(name, 200, true)))], knowledgeIds: [...new Set(knowledgeIds)], image,
    level: text(raw.level ?? existing?.level ?? '', 100), score: integer(raw.score ?? Math.max(2, rounded), 1, 100000) };
}

function draftQuestion(raw, index, setId, bankId) {
  const prefix = `第 ${index + 1} 题：`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, `${prefix}必须是对象`);
  let qid;
  try { qid = raw.id ? id(raw.id) : `${setId}-q${index + 1}`; } catch { fail(400, `${prefix}题目 ID 无效`); }
  const number = raw.number === undefined ? index + 1 : integer(raw.number, 1, 1000000);
  const difficulty = raw.difficulty ?? 0.85;
  if (typeof difficulty !== 'number' || !Number.isFinite(difficulty) || difficulty < 0 || difficulty > 1) fail(400, `${prefix}难度无效`);
  const options = raw.options ?? {};
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !'ABCD'.includes(key) || key.length !== 1)) fail(400, `${prefix}选项无效`);
  const answer = text(raw.answer ?? '', 1).toUpperCase();
  if (!['', 'A', 'B', 'C', 'D'].includes(answer)) fail(400, `${prefix}答案必须为 A、B、C、D 之一`);
  let knowledge = raw.knowledge ?? [];
  if (typeof knowledge === 'string') knowledge = knowledge.split(',').map(value => value.trim()).filter(Boolean);
  if (!Array.isArray(knowledge) || knowledge.length > 100) fail(400, `${prefix}考点列表无效`);
  const knowledgeIds = Array.isArray(raw.knowledgeIds) ? raw.knowledgeIds.map(value => id(value)) : [];
  if (knowledgeIds.length > 100) fail(400, `${prefix}关联考点过多`);
  const question = { id: qid, bankId, number, type: 'single_choice', stem: text(raw.stem ?? '', 100000),
    options: Object.fromEntries([...'ABCD'].map(key => [key, text(options[key] ?? '', 20000)])), answer,
    explanation: text(raw.explanation ?? '', 200000), difficulty, source: text(raw.source ?? '', 1000),
    knowledge: [...new Set(knowledge.map(name => text(name, 200, true)))], knowledgeIds: [...new Set(knowledgeIds)],
    image: text(raw.image ?? '', 1000), level: text(raw.level ?? '', 100), score: raw.score === undefined ? 3 : integer(raw.score, 1, 100000) };
  const revision = text(raw.revision ?? '', 128);
  if (revision) question.revision = revision;
  return question;
}

function draftSet(data, body) {
  if (!body.libraryId) fail(400, '请选择题集库');
  const setId = id(body.id), libraryId = id(body.libraryId);
  const library = data.libraries.find(row => row.id === libraryId);
  if (!library) fail(400, '题集库不存在');
  const raw = body.questions ?? [];
  if (!Array.isArray(raw) || raw.length > 1000) fail(400, '题目数量无效');
  const draft = { id: setId, weekKey: text(body.weekKey ?? setId, 128, true), title: text(body.title ?? '未命名题集', 500, true),
    subtitle: text(body.subtitle ?? '', 2000), bankId: library.bank_id, libraryId, durationSec: integer(body.durationSec ?? 0, 0, 604800),
    questions: [] };
  const seen = new Set();
  draft.questions = raw.map((q, index) => {
    const value = draftQuestion(q, index, setId, library.bank_id);
    if (seen.has(value.id)) fail(400, `第 ${index + 1} 题：题目 ID 重复`);
    seen.add(value.id);
    return value;
  });
  const revision = text(body.revision ?? '', 128);
  if (revision) draft.revision = revision;
  return draft;
}

async function questionStatements(env, data, q, defaults) {
  const old = data.questions.find(item => item.id === q.id);
  const stored = { ...q };
  const linkedNames = data.points.filter(point => q.knowledgeIds.includes(point.id)).map(point => point.name);
  stored.knowledge = q.knowledge.filter(name => !linkedNames.includes(name));
  if (old && !defaults) Object.assign(stored, { number: old.number, level: old.level, score: old.score });
  const encoded = canonical(stored);
  return [env.DB.prepare('INSERT INTO questions(qid,bank_id,number,level,default_score,data,digest) VALUES(?,?,?,?,?,?,?) ON CONFLICT(qid) DO UPDATE SET bank_id=excluded.bank_id,number=excluded.number,level=excluded.level,default_score=excluded.default_score,data=excluded.data,digest=excluded.digest')
    .bind(q.id, q.bankId, stored.number, stored.level, stored.score, encoded, await digest(encoded)),
  env.DB.prepare('DELETE FROM question_points WHERE qid=?').bind(q.id),
  ...q.knowledgeIds.map((point, index) => env.DB.prepare('INSERT INTO question_points VALUES(?,?,?)').bind(q.id, point, index))];
}

const entities = { banks: ['banks'], libraries: ['libraries', 'bank_id', 'bankId'], 'point-sets': ['point_sets', 'bank_id', 'bankId'], points: ['points', 'point_set_id', 'pointSetId'] };

export async function handleCatalog(ctx = {}) {
  const { env, request, path, method, body = {}, user } = ctx;
  const url = ctx.url || (request ? new URL(request.url) : new URL('http://localhost'));
  const content = /^\/api\/content\/(catalog|questions|sets\/[^/]+|draft|banks|libraries|point-sets|points|delete|publish|unpublish|upload-image)$/.test(path || '');
  const play = /^\/api\/sets\/([^/]+)\/play$/.exec(path || '');
  if (!content && !play && !['/api/banks', '/api/sets'].includes(path) && !path?.startsWith('/assets/')) return undefined;
  if (content) {
    if (!user) fail(401, '请先登录或重新登录');
    if (!['editor', 'admin'].includes(user.role)) fail(403, '此账号没有操作权限');
  }
  if (method === 'GET' && path.startsWith('/assets/')) {
    if (!/^\/assets\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(path)) fail(404, '图片不存在');
    const object = await env.IMAGES.get(path.slice(8));
    if (!object) fail(404, '图片不存在');
    const ext = path.split('.').pop();
    return new Response(object.body, { headers: { 'Content-Type': `image/${ext === 'jpg' ? 'jpeg' : ext}`, 'X-Content-Type-Options': 'nosniff' } });
  }
  if (!['GET', 'POST'].includes(method)) return undefined;
  if (method === 'POST' && path === '/api/content/upload-image') {
    if (typeof body.contentBase64 !== 'string' || body.contentBase64.length > 11184812 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.contentBase64)) fail(400, '图片编码无效');
    return { image: await saveAsset(env, 'uploads', body.fileName, Uint8Array.from(atob(body.contentBase64), c => c.charCodeAt(0))) };
  }
  if (method === 'GET' && path === '/api/content/draft') {
    const setId = id(url.searchParams.get('id') || '');
    const row = await env.DB.prepare('SELECT data,updated_at FROM set_drafts WHERE id=?').bind(setId).first();
    if (!row) return { draft: null };
    return { draft: { ...JSON.parse(row.data), updatedAt: row.updated_at } };
  }
  const data = await snapshot(env);
  if (method === 'GET') {
    if (path === '/api/banks') return { banks: catalog(data, true).banks };
    if (path === '/api/sets') return { sets: catalog(data, true).sets };
    if (play || path.startsWith('/api/content/sets/')) {
      const setId = id(decodeURIComponent(play ? play[1] : path.slice(18)));
      const set = data.sets.find(item => item.id === setId && (content || item.published));
      if (!set) fail(404, '题集不存在');
      if (!play) return set;
      const { revision: ignored, ...publicSet } = set;
      publicSet.questions = set.questions.map(({ answer, explanation, revision, setCount, draftCount, ...q }) => q);
      return publicSet;
    }
    if (path === '/api/content/catalog') return catalog(data);
    if (path === '/api/content/questions') {
      const bank = url.searchParams.get('bank') || '', query = text(url.searchParams.get('q') || '', 200).toLowerCase();
      if (bank) id(bank);
      return { questions: data.questions.filter(q => (!bank || q.bankId === bank) && [q.id, q.stem, q.source, ...q.knowledge].some(value => value.toLowerCase().includes(query))).slice(0, 500) };
    }
    return undefined;
  }
  const entity = entities[path.slice(13)];
  if (entity) {
    const [table, column, key] = entity, entityId = id(body.id), name = text(body.name, 200, true);
    const rows = table === 'point_sets' ? data.pointSets : data[table];
    const old = rows.find(row => row.id === entityId), parent = column ? id(body[key] ?? old?.[column]) : null;
    if (column && !(table === 'points' ? data.pointSets : data.banks).some(row => row.id === parent)) fail(400, '所属题库或考点集不存在');
    if (old && column && old[column] !== parent) {
      if (table === 'libraries' && data.sets.some(set => set.libraryId === entityId)) fail(400, '题集库包含题集');
      if (table === 'point_sets' && data.points.some(point => point.point_set_id === entityId)) fail(400, '考点集包含考点');
      if (table === 'points' && data.questions.some(q => q.knowledgeIds.includes(entityId) && q.bankId !== data.pointSets.find(row => row.id === parent).bank_id)) fail(400, '考点已被其他题库引用');
    }
    await write(env, data, [env.DB.prepare(column ? `INSERT INTO ${table}(id,name,${column}) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,${column}=excluded.${column}` : 'INSERT INTO banks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').bind(...(column ? [entityId, name, parent] : [entityId, name]))]);
    return { id: entityId, name, ...(key ? { [key]: parent } : {}) };
  }
  if (path === '/api/content/delete') {
    const route = { bank: 'banks', library: 'libraries', pointSet: 'point-sets', point: 'points' }[body.kind];
    if (!route) fail(400, '无效的实体类型');
    const table = entities[route][0], entityId = id(body.id);
    const rows = table === 'point_sets' ? data.pointSets : data[table];
    if (!rows.some(row => row.id === entityId)) fail(404, '内容不存在');
    await write(env, data, [env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(entityId)]);
    return { ok: true };
  }
  if (path === '/api/content/draft') {
    const setId = id(body.id);
    if (body.discard) {
      await env.DB.prepare('DELETE FROM set_drafts WHERE id=?').bind(setId).run();
      return { ok: true, id: setId, discarded: true };
    }
    const draft = draftSet(data, body), encoded = canonical(draft);
    if (encoded.length > 4194304) fail(413, '草稿内容过大');
    await env.DB.prepare("INSERT INTO set_drafts(id,data,updated_at) VALUES(?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at").bind(setId, encoded).run();
    const row = await env.DB.prepare('SELECT updated_at FROM set_drafts WHERE id=?').bind(setId).first();
    return { draft: { ...draft, updatedAt: row?.updated_at || '' } };
  }
  if (path === '/api/content/questions') {
    const q = normalize(data, body);
    await write(env, data, await questionStatements(env, data, q, true));
    return (await snapshot(env)).questions.find(item => item.id === q.id);
  }
  if (path === '/api/content/unpublish') {
    const setId = id(body.id);
    if (!data.sets.some(set => set.id === setId)) fail(404, '题集不存在');
    await write(env, data, [env.DB.prepare('UPDATE sets SET published=0 WHERE id=?').bind(setId)]);
    return { ok: true };
  }
  if (path === '/api/content/publish') {
    const setId = id(body.id || body.weekKey), old = data.sets.find(set => set.id === setId);
    revision(old, body);
    const published = body.published ?? true;
    if (typeof published !== 'boolean') fail(400, 'published 必须是布尔值');
    const libraryId = id(body.libraryId ?? old?.libraryId ?? 'lib_weekly'), library = data.libraries.find(row => row.id === libraryId);
    if (!library || (body.bankId && body.bankId !== library.bank_id)) fail(400, '题集库不存在或不匹配');
    const raw = body.questions ?? [];
    if (!Array.isArray(raw) || raw.length > 1000 || (published && !raw.length)) fail(400, '题目数量无效');
    const qs = raw.map((q, index) => {
      if (!q || typeof q !== 'object' || Array.isArray(q)) fail(400, '题目必须是对象');
      const value = { id: `${setId}-q${index + 1}`, number: index + 1, ...q };
      return normalize(data, value, library.bank_id, !published && !data.sets.some(set => set.id !== setId && set.published && set.questions.some(item => item.id === value.id)));
    });
    if (new Set(qs.map(q => q.id)).size !== qs.length || new Set(qs.map(q => q.number)).size !== qs.length || qs.some(q => !q.number)) fail(400, '重复 ID、题号或零题号');
    const statements = [env.DB.prepare('INSERT INTO sets(id,week_key,title,subtitle,library_id,duration_sec,published) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET week_key=excluded.week_key,title=excluded.title,subtitle=excluded.subtitle,library_id=excluded.library_id,duration_sec=excluded.duration_sec,published=excluded.published')
      .bind(setId, text(body.weekKey ?? old?.weekKey ?? setId, 128, true), text(body.title ?? old?.title ?? '未命名题集', 500, true), text(body.subtitle ?? old?.subtitle ?? '', 2000), libraryId, integer(body.durationSec ?? old?.durationSec ?? 0, 0, 604800), Number(published)),
    env.DB.prepare('DELETE FROM set_questions WHERE set_id=?').bind(setId),
    env.DB.prepare('DELETE FROM set_drafts WHERE id=?').bind(setId)];
    for (const [index, q] of qs.entries()) {
      statements.push(...await questionStatements(env, data, q, false), env.DB.prepare('INSERT INTO set_questions VALUES(?,?,?,?,?,?)').bind(setId, q.id, index + 1, q.number, q.level, q.score));
    }
    await write(env, data, statements);
    return getSet(env, setId, true);
  }
  return undefined;
}
