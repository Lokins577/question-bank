(function () {
  'use strict';
  const { $, esc, state, api, option, field: baseField, area, select, badge, empty, table, stats, image, message, navigate, date } = BQ;
  const field = (label, name, value, attrs = '') => baseField(label, name, value, name === 'score' ? attrs.replace('min="0"', 'min="1"') : attrs);
  const S = { catalog: { banks: [], pointSets: [], points: [], sets: [], drafts: [] }, draft: null, index: -1, dirty: false, persisted: false, question: null, bank: '', search: '', results: [], warnings: [], entity: null, entities: [], local: null, stashTimer: 0, pending: false, ticket: 0, errors: [], setQuery: '', setPage: 0, review: null };
  const PAGE_SIZE = 20;
  const button = (action, text, attrs = '') => `<button type="button" data-action="${action}" ${attrs}>${text}</button>`;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const id = (prefix) => `${prefix}-${crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2,8)}`;
  const banks = () => S.catalog.banks || [];
  const libraries = () => banks().flatMap((b) => (b.libraries || []).map((l) => ({ ...l, bankId: l.bankId || l.bank_id || b.id })));
  const pointSets = () => (S.catalog.pointSets || []).map((p) => ({ ...p, bankId: p.bankId || p.bank_id }));
  const points = () => (S.catalog.points || []).map((p) => ({ ...p, pointSetId: p.pointSetId || p.point_set_id }));
  const bankOptions = (selected) => option('', '请选择题库', selected) + banks().map((b) => option(b.id, b.name, selected)).join('');
  const libOptions = (bankId, selected) => option('', '请选择题集库', selected) + libraries().filter((l) => l.bankId === bankId).map((l) => option(l.id,l.name,selected)).join('');
  const nextNumber = () => Math.max(0, ...S.draft.questions.map((q) => Number(q.number) || 0)) + 1;
  const drafts = () => S.catalog.drafts || [];
  const setSearchForm = () => `<form id="setSearch" class="toolbar">${field('搜索题集', 'q', S.setQuery, 'type="search" maxlength="120" placeholder="标题、ID、周标识或题集库"')}<button>搜索</button>${S.setQuery ? button('clear-search', '清除搜索') : ''}</form>`;
  const pager = (total, pages) => total ? `<div class="toolbar"><span class="muted">共 ${total} 个题集${pages > 1 ? ` · 第 ${S.setPage + 1} / ${pages} 页` : ''}</span>${pages > 1 ? button('set-page', '上一页', `data-page="${S.setPage - 1}" ${S.setPage ? '' : 'disabled'}`) + button('set-page', '下一页', `data-page="${S.setPage + 1}" ${S.setPage >= pages - 1 ? 'disabled' : ''}`) : ''}</div>` : '';
  function errorPanel() {
    if (!S.errors.length) return '';
    return `<div class="notice error-notice" id="setIssues"><strong>还有 ${S.errors.length} 处需要处理，点击可跳转</strong><ul class="warning-list">${S.errors.map((e) => `<li><button type="button" class="link" data-action="jump-error" data-index="${e.index ?? -1}" data-field="${esc(e.field || '')}">${esc(e.text)}</button></li>`).join('')}</ul></div>`;
  }
  function refNotice(q, inSet = true) {
    const count = Number(q.setCount) || 0, draftCount = Number(q.draftCount) || 0;
    if (!count && !draftCount) return '<div class="notice">该题尚未被任何题集引用；保存后会进入单题库，供之后复用。</div>';
    if (count <= 1 && draftCount <= 1) return inSet ? `<div class="notice">该题只被当前题集使用（已发布题集 ${count} 个 / 草稿 ${draftCount} 个）；保存时会更新题库中的这一题。</div>` : `<div class="notice">该题被 ${count} 个已发布题集、${draftCount} 个草稿引用；保存会更新它们之后加载到的内容。</div>`;
    const copy = button('clone-question', inSet ? '复制为新题并替换本卷' : '复制为新题');
    return `<div class="notice error-notice"><strong>共享题提醒</strong>：该题被 ${count} 个已发布题集、${draftCount} 个草稿引用。保存${inSet ? '或发布本题集' : ''}会全局更新这一题，其他题集之后加载到的也是新内容（历史练习记录不变）。${inSet ? '只想改本卷时，请先 ' : '想保留原题时，请先 '}${copy}。</div>`;
  }
  function docxReview() {
    const review = S.review;
    if (!review) return '';
    const picked = review.questions.filter((q, i) => review.picked[i]).length;
    const rows = review.questions.map((q, i) => {
      const issues = validateQuestion(q, false);
      return [`<label class="ai-pick"><input type="checkbox" data-docx-pick="${i}"${review.picked[i] ? ' checked' : ''}><span>${i + 1}</span></label>`, `<span>${esc((q.stem || '（未识别题干）').slice(0, 80))}</span>`, esc(q.answer || '—'), issues.length ? `<span class="error">${esc(issues.join('；'))}</span>` : badge('格式正常')];
    });
    return `<section class="card" id="docxReview"><h2>Word 导入待审 · ${esc(review.fileName)}</h2><p class="muted">共解析 ${review.questions.length} 题，已勾选 <span id="docxCount">${picked}</span> 题；采纳后仍需保存草稿或发布才生效。</p>${review.warnings.length ? `<div class="notice"><strong>解析提示</strong><ul class="warning-list">${review.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}${table(['采纳 / 序号', '题干', '答案', '校验'], rows)}<div class="actions">${button('docx-adopt', '采纳勾选题目', 'class="primary"')}${button('docx-cancel', '放弃本次导入', 'class="danger"')}</div></section>`;
  }
  function saveFile(name, data) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name.replace(/[\\/:*?"<>|]/g, '_');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  const localKey = (setId) => 'bq_bank_draft_' + setId;
  function localDraft(setId) {
    try { const raw = localStorage.getItem(localKey(setId)); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function dropLocal(setId) { try { localStorage.removeItem(localKey(setId)); } catch {} }
  function stash() {
    if (!S.draft || state.route !== 'edit') return;
    clearTimeout(S.stashTimer);
    S.stashTimer = setTimeout(flushStash, 700);
  }
  function flushStash() {
    if (!S.draft || !S.dirty) return;
    capture();
    try { localStorage.setItem(localKey(S.draft.id), JSON.stringify({ savedAt: Date.now(), draft: S.draft })); } catch {}
  }
  function normalize(q = {}, bankId = '') {
    return { ...q, id: q.id || id('q'), bankId: q.bankId || bankId, number: q.number ?? 1, type: q.type || 'single_choice', stem: q.stem || '', options: { A: '', B: '', C: '', D: '', ...q.options }, answer: q.answer || '', explanation: q.explanation || '', difficulty: q.difficulty ?? 0.85, source: q.source || '', knowledge: Array.isArray(q.knowledge) ? q.knowledge : [q.knowledge].filter(Boolean), knowledgeIds: q.knowledgeIds || [], image: q.image || '', level: q.level || '', score: q.score ?? 3 };
  }
  async function load() {
    const data = await api('/api/content/catalog');
    if (!Array.isArray(data.banks) || !Array.isArray(data.sets)) throw new Error('目录响应不符合新版接口契约');
    if (!Array.isArray(data.drafts)) data.drafts = [];
    S.catalog = data;
  }
  const header = (en, title, note, actions = '') => `<div class="page-head"><div><span class="eyebrow">${en}</span><h1>${title}</h1><p>${note}</p></div><div class="actions">${actions}</div></div>`;
  function listSets() {
    const rows = (S.catalog.sets || []).map((s) => ({ ...s, draft: drafts().find((d) => d.id === s.id) }));
    for (const draft of drafts()) if (!rows.some((row) => row.id === draft.id)) rows.push({ ...draft, draft, draftOnly: true });
    const query = S.setQuery.trim().toLowerCase();
    const filtered = query ? rows.filter((s) => [s.title, s.id, s.weekKey, libraries().find((l) => l.id === s.libraryId)?.name].some((v) => String(v || '').toLowerCase().includes(query))) : rows;
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    S.setPage = Math.max(0, Math.min(S.setPage, pages - 1));
    const pageRows = filtered.slice(S.setPage * PAGE_SIZE, S.setPage * PAGE_SIZE + PAGE_SIZE);
    $('content').innerHTML = `${header('CONTENT STUDIO', '题集工作台', '草稿只保存在题库端，发布后才影响学生端；题目按稳定 ID 复用。', button('new-set','新建题集','class="primary"') + button('export-library','导出全库备份') + button('refresh','刷新目录'))}${setSearchForm()}${stats([['题库',banks().length],['题集库',libraries().length],['已发布题集',(S.catalog.sets || []).filter((s) => s.published).length],['服务器草稿',drafts().length]])}${table(['题集','所属题集库','题数 / 卷面分','状态','操作'], pageRows.map((s) => {
      const flags = [badge(s.published ? '已发布' : '未发布')];
      if (s.draft) flags.push(badge(`${s.draftOnly ? '仅草稿' : '有草稿'} · ${date(s.draft.updatedAt)}`));
      if (localDraft(s.id)) flags.push(badge('本机未上传'));
      const actions = [button('open-set', s.draft ? '继续编辑草稿' : '编辑题集', `data-id="${esc(s.id)}"`), button('duplicate-set','复制',`data-id="${esc(s.id)}"`), button('export-set','导出',`data-id="${esc(s.id)}"`)];
      if (s.published) actions.push(button('unpublish','下架',`data-id="${esc(s.id)}" class="danger"`));
      if (s.draftOnly) actions.push(button('delete-draft','丢弃草稿',`data-id="${esc(s.id)}" class="danger"`));
      return [esc(s.title), esc(libraries().find((l) => l.id === s.libraryId)?.name || s.libraryId), `${esc(s.questionCount ?? '—')} / ${esc(s.totalScore ?? '—')}`, flags.join(' '), actions.join(' ')];
    }))}${pager(filtered.length, pages)}<div class="notice">“保存草稿”只写题库端，学生端看不到；“发布到学生端”才会更新线上题集。修改同 ID 的题目会影响未来复用它的题集内容，历史练习快照由服务端保证不变。</div>`;
  }
  function captureMeta() {
    const form = $('setMeta');
    if (!form || !S.draft) return;
    const data = Object.fromEntries(new FormData(form));
    const nextId = data.id.trim();
    if (nextId !== S.draft.id) dropLocal(S.draft.id);
    Object.assign(S.draft, { id: nextId, weekKey: data.weekKey.trim(), title: data.title, subtitle: data.subtitle, bankId: data.bankId, libraryId: data.libraryId, durationSec: Number(data.durationSec) });
  }
  function activeQuestion() { return state.route === 'edit' ? S.draft?.questions[S.index] : S.question; }
  function captureQuestion() {
    const form = $('questionForm');
    const q = activeQuestion();
    if (!form || !q) return;
    const data = Object.fromEntries(new FormData(form));
    Object.assign(q, { id: data.id.trim(), bankId: data.bankId, number: Number(data.number), type: data.type, stem: data.stem, options: Object.fromEntries(['A','B','C','D'].map((a) => [a,data['option' + a]])), answer: data.answer, explanation: data.explanation, difficulty: Number(data.difficulty), source: data.source, knowledge: data.knowledge.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), knowledgeIds: new FormData(form).getAll('knowledgeIds'), image: data.image.trim(), level: data.level.trim(), score: Number(data.score) });
  }
  function capture() { captureMeta(); captureQuestion(); }
  function questionForm(q, standalone = false) {
    const sets = pointSets().filter((p) => p.bankId === q.bankId);
    const available = points().filter((p) => sets.some((s) => s.id === p.pointSetId));
    const unknown = q.knowledgeIds.filter((v) => !available.some((p) => p.id === v));
    return `<form id="questionForm"><div class="question-fields">${field('题目 ID（稳定复用标识）','id',q.id,'required pattern="[A-Za-z0-9_-]+" maxlength="120"')}${select('所属题库','bankId',bankOptions(q.bankId))}${select('题型','type',option('single_choice','单选题','single_choice'))}${field('题号（题集关联）','number',q.number,'type="number" min="1" step="1" required')}${field('关卡（题集关联）','level',q.level,'maxlength="80"')}${field('分值（题集关联）','score',q.score,'type="number" min="0" step="1" required')}</div>${area('题干','stem',q.stem,'required maxlength="30000"')}<div class="two-col">${['A','B','C','D'].map((a) => area(`选项 ${a}`,`option${a}`,q.options[a],'required maxlength="10000"')).join('')}</div><div class="question-fields">${select('正确答案','answer',option('','请选择',q.answer) + ['A','B','C','D'].map((a) => option(a,a,q.answer)).join(''))}${field('难度系数（0—1）','difficulty',q.difficulty,'type="number" min="0" max="1" step="0.01" required')}${field('来源','source',q.source,'maxlength="500"')}</div>${area('解析','explanation',q.explanation,'maxlength="30000"')}<fieldset class="points"><legend>关联考点（只显示所属题库）</legend>${available.map((p) => `<label><input type="checkbox" name="knowledgeIds" value="${esc(p.id)}"${q.knowledgeIds.includes(p.id) ? ' checked' : ''}>${esc(sets.find((s) => s.id === p.pointSetId)?.name)} / ${esc(p.name)}</label>`).join('') || '<span class="muted">暂无可关联考点，请在“目录与考点”创建。</span>'}${unknown.map((v) => `<label class="error"><input type="checkbox" name="knowledgeIds" value="${esc(v)}" checked>未知或跨库考点 ${esc(v)}（请取消）</label>`).join('')}</fieldset>${area('兼容考点文本（每行一个）','knowledge',q.knowledge.join('\n'),'maxlength="5000"')}${field('配图路径（本站 API /assets/ 下的栅格图）','image',q.image,'maxlength="1000"')}<label class="field"><span>上传配图（PNG / JPEG / GIF / WebP，最大 ${Math.round((BQ_CONFIG.maxImageBytes || 5242880)/1048576)} MiB）</span><input id="imageFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label><div class="actions">${button('upload-image','上传配图')}${button('remove-image','移除配图')}${button('preview-question','预览题目')}${standalone ? '<button class="primary" type="submit">保存单题</button>' : button('keep-question','应用当前题目','class="primary"')}</div></form><div id="questionPreview"></div>`;
  }
  function editor() {
    const d = S.draft;
    if (!d) return listSets();
    const q = d.questions[S.index];
    $('content').innerHTML = `${header('SET EDITOR', '可视化题集编辑', '先编辑并保存草稿，确认后再发布到学生端。', button('save-draft','保存草稿','class="primary"') + button('publish-set','发布到学生端') + button('validate-set','检查') + button('back-sets','返回题集列表'))}${errorPanel()}<div class="notice"><span id="dirtyFlag">${S.dirty ? '有未保存的更改' : '已同步到服务器'}</span> · 线上状态：${d.published ? '已发布' : '未发布'} · 修订号 ${esc(d.revision || '新建')}<br>草稿只写题库端，不改变学生端正在使用的版本；发布会用当前内容整体覆盖线上题集。</div>${S.local ? `<div class="notice"><strong>发现本机自动保存的草稿</strong>（${esc(date(S.local.savedAt))}，${esc(S.local.draft?.questions?.length ?? 0)} 题）。<div class="actions">${button('restore-local','恢复本机草稿')}${button('discard-local','丢弃本机草稿','class="danger"')}</div></div>` : ''}<section class="card"><h2>题集信息</h2><form id="setMeta"><div class="question-fields">${field('题集 ID','id',d.id,`required pattern="[A-Za-z0-9_-]+" maxlength="120" ${S.persisted ? 'readonly' : ''}`)}${field('周标识 weekKey','weekKey',d.weekKey,'required maxlength="120"')}${field('标题','title',d.title,'required maxlength="200"')}${select('所属题库','bankId',bankOptions(d.bankId))}${select('所属题集库','libraryId',libOptions(d.bankId,d.libraryId))}${field('参考时长（秒）','durationSec',d.durationSec,'type="number" min="0" step="1" required')}</div>${area('副标题','subtitle',d.subtitle,'maxlength="2000"')}</form><p class="muted">共 ${d.questions.length} 题 · 卷面总分 ${d.questions.reduce((sum,v) => sum + (Number(v.score) || 0),0)} 分 · 关卡由题目关联自动汇总。</p><div class="toolbar"><label class="field"><span>Word 导入（仅 .docx，最大 ${Math.round((BQ_CONFIG.maxDocxBytes || 8388608)/1048576)} MiB）</span><input id="docxFile" type="file" accept=".docx"></label>${button('import-docx','解析 Word 并预览')}${button('add-question','新增空白题')}${button('open-reuse','从单题库复用')}</div><div id="importWarnings">${S.warnings.length ? `<div class="notice"><strong>导入提示：请逐题核对</strong><ul class="warning-list">${S.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}</div><div id="reusePanel"></div></section>${docxReview()}<div class="editor-layout"><aside class="card"><h3>题目列表</h3><div class="list">${d.questions.map((v,i) => button('select-question',`${esc(v.number)}. ${esc((v.stem || '未填写题干').slice(0,30))}`,`data-index="${i}" class="${i === S.index ? 'active' : ''}"`)).join('') || empty('还没有题目')}</div></aside><section class="card">${q ? `<div class="page-head"><h2>第 ${esc(q.number)} 题</h2><div class="actions">${button('move-up','上移',S.index === 0 ? 'disabled' : '')}${button('move-down','下移',S.index === d.questions.length - 1 ? 'disabled' : '')}${button('remove-question','移出题集','class="danger"')}</div></div>${refNotice(q)}${questionForm(q)}` : empty('新建、复用或导入题目后，在这里完成可视化编辑。')}</section></div>`;
  }
  function validateQuestionDetails(q, published = true) {
    const issues = [];
    const add = (text, field) => issues.push({ text, field });
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(q.id)) add('ID 应为 1—128 位英文、数字、下划线或连字符', 'id');
    if (!banks().some((b) => b.id === q.bankId)) add('请选择有效题库', 'bankId');
    if (q.type !== 'single_choice') add('仅支持单选题', 'type');
    if (published && !q.stem.trim()) add('题干不能为空', 'stem');
    if (published) for (const a of ['A','B','C','D']) if (!q.options[a]?.trim()) add(`选项 ${a} 不能为空`, `option${a}`);
    if (!(published ? ['A','B','C','D'] : ['', 'A','B','C','D']).includes(q.answer)) add('请选择正确答案', 'answer');
    if (!Number.isInteger(q.number) || q.number < 1 || q.number > 1000000) add('题号应为 1—1000000 的整数', 'number');
    if (!Number.isInteger(q.score) || q.score < 1 || q.score > 100000) add('分值应为 1—100000 的整数', 'score');
    if (!Number.isFinite(q.difficulty) || q.difficulty < 0 || q.difficulty > 1) add('难度应在 0—1 之间', 'difficulty');
    const allowed = pointSets().filter((p) => p.bankId === q.bankId).map((p) => p.id);
    if (q.knowledgeIds.some((v) => !points().some((p) => p.id === v && allowed.includes(p.pointSetId)))) add('存在未知或跨题库考点', 'knowledgeIds');
    if (q.knowledgeIds.length > 100 || q.knowledge.length > 100 || q.knowledge.some((v) => v.length > 200)) add('考点最多 100 项，每项文本不超过 200 字符', 'knowledge');
    if (q.stem.length > 100000) add('题干超过服务端长度限制', 'stem');
    if (q.explanation.length > 200000) add('解析超过服务端长度限制', 'explanation');
    const longOption = ['A','B','C','D'].find((a) => (q.options[a] || '').length > 20000);
    if (longOption) add(`选项 ${longOption} 超过服务端长度限制`, `option${longOption}`);
    if (q.source.length > 1000) add('来源超过服务端长度限制', 'source');
    if (q.level.length > 100) add('关卡名称超过服务端长度限制', 'level');
    if (q.image && !BQ.image(q.image).startsWith('<img')) add('配图必须是 API 同源 /assets/ 下的栅格图路径', 'image');
    return issues;
  }
  function validateQuestion(q, published = true) { return validateQuestionDetails(q, published).map((issue) => issue.text); }
  function validateSet(published) {
    const d = S.draft;
    const issues = [];
    const add = (text, field, index = -1) => issues.push({ text, field, index });
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(d.id)) add('题集 ID 格式不正确', 'id');
    if (!d.title.trim()) add('题集标题不能为空', 'title');
    if (!d.weekKey.trim()) add('周标识不能为空', 'weekKey');
    if (!libraries().some((l) => l.id === d.libraryId && l.bankId === d.bankId)) add('题集库不属于选中的题库', 'libraryId');
    if (!Number.isInteger(d.durationSec) || d.durationSec < 0 || d.durationSec > 604800) add('参考时长必须为 0—604800 的整数秒', 'durationSec');
    if (d.title.length > 500) add('题集标题超过 500 字', 'title');
    if (d.weekKey.length > 128) add('周标识超过 128 字', 'weekKey');
    if (d.subtitle.length > 2000) add('副标题超过 2000 字', 'subtitle');
    if (published && !d.questions.length) add('已发布题集至少需要一题', '');
    if (d.questions.length > 1000) add('每个题集最多 1000 题', '');
    const seen = new Set();
    const numbers = new Set();
    d.questions.forEach((q,i) => {
      const prefix = `第 ${i+1} 题：`;
      if (seen.has(q.id)) add(prefix + '题目 ID 重复', 'id', i);
      if (numbers.has(q.number)) add(prefix + `题号 ${q.number} 重复`, 'number', i);
      seen.add(q.id); numbers.add(q.number);
      if (q.bankId !== d.bankId) add(prefix + '题目不属于本题集题库', 'bankId', i);
      validateQuestionDetails(q, published).forEach((issue) => add(prefix + issue.text, issue.field, i));
    });
    return issues;
  }
  async function saveSet(published) {
    capture();
    const errors = validateSet(published);
    S.errors = errors;
    if (errors.length) {
      editor();
      message(`${published ? '发布' : '保存草稿'}前还需处理 ${errors.length} 处问题，点击顶部列表可跳转`, true);
      return;
    }
    if (published && !confirm(`发布题集「${S.draft.title}」，共 ${S.draft.questions.length} 题？发布会用当前内容整体覆盖线上版本，学生端立即可见。`)) return;
    const payload = clone(S.draft);
    if (published) {
      delete payload.updatedAt;
      const levels = [...new Set(S.draft.questions.map((q) => q.level).filter(Boolean))].map((level) => { const qs = S.draft.questions.filter((q) => q.level === level); return { id: level, count: qs.length, from: Math.min(...qs.map((q) => q.number)), to: Math.max(...qs.map((q) => q.number)) }; });
      Object.assign(payload, { published: true, totalScore: S.draft.questions.reduce((sum,q) => sum + q.score,0), questionCount: S.draft.questions.length, levels });
      const result = await api('/api/content/publish', payload);
      Object.assign(S.draft, result, { questions: result.questions.map((q) => normalize(q,result.bankId)), published: true });
    } else {
      const refs = new Map(S.draft.questions.map((q) => [q.id, { setCount: q.setCount, draftCount: q.draftCount }]));
      const result = await api('/api/content/draft', payload);
      Object.assign(S.draft, result.draft, { questions: result.draft.questions.map((q) => normalize({ ...q, ...(refs.get(q.id) || {}) }, result.draft.bankId)) });
    }
    S.dirty = false;
    S.persisted = true;
    S.local = null;
    S.warnings = [];
    S.errors = [];
    dropLocal(S.draft.id);
    editor();
    message(published ? '已发布，学生端可见（公共目录缓存按网关策略刷新）' : '草稿已保存到题库端，线上内容未变；确认后点“发布到学生端”');
  }
  async function questions() {
    $('content').innerHTML = `${header('QUESTION LIBRARY','单题资源库','通过稳定 ID 修改或复用题目；修改不会复制新题。',button('new-question','新建单题','class="primary"'))}<form id="searchQuestions" class="toolbar">${select('题库','bank',option('','全部题库',S.bank) + banks().map((b) => option(b.id,b.name,S.bank)).join(''))}${field('搜索题目','q',S.search,'type="search" maxlength="300"')}<button>搜索</button></form><div id="questionResults">${empty('正在查询…')}</div><div id="singleEditor"></div>`;
    await searchQuestions(false);
  }
  async function searchQuestions(reuse) {
    const container = reuse ? $('reuseResults') : $('questionResults');
    const ticket = ++S.ticket;
    const bank = reuse ? S.draft.bankId : S.bank;
    const q = reuse ? $('reuseSearch')?.value || '' : S.search;
    const data = await api('/api/content/questions?' + new URLSearchParams({ bank, q }));
    if (ticket !== S.ticket || !container.isConnected) return;
    S.results = data.questions || [];
    container.innerHTML = `${table(['ID','题干','来源','引用','操作'],S.results.map((v,i) => [esc(v.id),`<span>${esc((v.stem || '').slice(0,75))}</span>`,esc(v.source),`${Number(v.setCount) || 0} 个题集${Number(v.draftCount) ? ` · ${Number(v.draftCount)} 个草稿` : ''}`,button(reuse ? 'reuse-question' : 'edit-single', reuse ? '加入题集' : '编辑单题',`data-index="${i}"`)]))}<p class="muted">接口有数量上限，未找到时请使用更精确的搜索词。</p>`;
  }
  function singleEditor() {
    $('singleEditor').innerHTML = `<section class="card"><h2>单题可视化编辑</h2><p class="notice">修改同 ID 题目会影响后续引用；题号、关卡与分值只是单题默认值，不应用于覆盖其他题集关联。</p>${refNotice(S.question,false)}${questionForm(S.question,true)}</section>`;
  }
  function showSingle(q) {
    if (S.dirty && !confirm('丢弃当前单题未保存的修改？')) return;
    S.question = normalize(clone(q), S.bank || banks()[0]?.id || '');
    S.dirty = false;
    singleEditor();
    $('singleEditor').scrollIntoView({ behavior:'smooth', block:'start' });
  }
  function catalogPage() {
    const rows = [ ...banks().map((v) => ({...v,kind:'bank',parent:''})), ...libraries().map((v) => ({...v,kind:'library',parent:v.bankId})), ...pointSets().map((v) => ({...v,kind:'pointSet',parent:v.bankId})), ...points().map((v) => ({...v,kind:'point',parent:v.pointSetId})) ];
    S.entities = rows;
    const ready = banks().length && libraries().length && pointSets().length;
    $('content').innerHTML = `${header('TAXONOMY','目录与考点','题库、题集库、考点集与考点是独立实体；有引用时服务端拒绝删除。',button('new-entity','新建目录实体','class="primary"') + button('init-catalog','一键初始化默认目录') + button('refresh','刷新'))}${ready ? '' : '<div class="notice">还没有完整的目录结构：点“一键初始化默认目录”会自动创建「生物题库 / 每周周测 / 核心考点」，之后可以直接建题集或导入 AI JSON。</div>'}${table(['类型','ID','名称','所属 ID','操作'],rows.map((v,i) => [esc({bank:'题库',library:'题集库',pointSet:'考点集',point:'考点'}[v.kind]),esc(v.id),esc(v.name),esc(v.parent || '—'),button('edit-entity','重命名',`data-index="${i}"`) + ' ' + button('delete-entity','删除',`data-index="${i}" class="danger"`)]))}<div id="entityPanel"></div>`;
  }
  function entityForm(entity = null) {
    if (S.dirty && !confirm('丢弃当前目录实体未保存的修改？')) return;
    S.dirty = false;
    S.entity = entity;
    const kind = entity?.kind || 'bank';
    $('entityPanel').innerHTML = `<section class="card"><h2>${entity ? '重命名实体' : '建立目录实体'}</h2><form id="entityForm">${select('类型','kind',['bank','library','pointSet','point'].map((v) => option(v,{bank:'题库',library:'题集库',pointSet:'考点集',point:'考点'}[v],kind)).join(''))}${field('实体 ID（留空自动生成）','id',entity?.id || '',`${entity ? 'readonly' : 'pattern="[A-Za-z0-9_-]+" placeholder="留空自动生成"'} maxlength="120"`)}${field('名称','name',entity?.name || '','required maxlength="200"')}<div id="entityParent"></div><button class="primary">保存实体</button></form></section>`;
    if (entity) $('entityForm').elements.kind.disabled = true;
    entityParent(kind,entity?.parent);
  }
  function entityParent(kind,selected = '') {
    $('entityParent').innerHTML = kind === 'bank' ? '' : kind === 'point' ? select('所属考点集','pointSetId',option('','请选择考点集',selected) + pointSets().map((p) => option(p.id,`${banks().find((b) => b.id === p.bankId)?.name || p.bankId} / ${p.name}`,selected)).join('')) : select('所属题库','bankId',bankOptions(selected));
    if (S.entity) $('entityParent').querySelectorAll('select').forEach((el) => { el.disabled = true; });
  }
  async function fileBase64(file, kind) {
    if (!file) throw new Error('请先选择文件');
    const max = kind === 'docx' ? BQ_CONFIG.maxDocxBytes || 8388608 : BQ_CONFIG.maxImageBytes || 5242880;
    if (file.size === 0 || file.size > max) throw new Error(`文件为空或超过 ${Math.round(max/1048576)} MiB 前端限制；服务端还会独立校验`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (kind === 'docx') {
      if (!/\.docx$/i.test(file.name) || bytes[0] !== 80 || bytes[1] !== 75 || bytes[2] !== 3 || bytes[3] !== 4) throw new Error('请选择真实的 .docx 文件；旧 .doc、PDF 和改后缀文件不受支持');
    } else {
      const signature = (a) => a.every((v,i) => bytes[i] === v);
      const png = signature([137,80,78,71,13,10,26,10]);
      const jpg = signature([255,216,255]);
      const gif = ['GIF87a', 'GIF89a'].includes(String.fromCharCode(...bytes.slice(0,6)));
      const webp = signature([82,73,70,70]) && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP';
      if (!((png && /\.png$/i.test(file.name)) || (jpg && /\.jpe?g$/i.test(file.name)) || (gif && /\.gif$/i.test(file.name)) || (webp && /\.webp$/i.test(file.name)))) throw new Error('仅支持扩展名与文件头一致的 PNG、JPEG、GIF、WebP 栅格图，禁止 SVG');
    }
    return await new Promise((resolve,reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('文件读取失败')); reader.readAsDataURL(file); });
  }
  async function importDocx() {
    capture();
    const file = $('docxFile').files[0];
    const d = S.draft;
    if (!/^[A-Za-z0-9_-]+$/.test(d.id) || !d.bankId) throw new Error('导入前请填写有效题集 ID 并选择题库');
    const contentBase64 = await fileBase64(file,'docx');
    const result = await api('/api/content/import-docx',{ setId:d.id,fileName:file.name,contentBase64 });
    if (result.setId !== d.id) throw new Error('导入结果不属于当前题集，未采纳');
    if (!Array.isArray(result.questions) || !result.questions.length) throw new Error('未识别到题目：' + (result.warnings || []).join('；'));
    const existing = new Set(d.questions.map((q) => q.id));
    const questions = result.questions.map((raw) => {
      const q = normalize({ ...raw, bankId: d.bankId }, d.bankId);
      if (existing.has(q.id)) q.id = id('q');
      existing.add(q.id);
      return q;
    });
    S.review = { fileName: file.name, questions, picked: questions.map(() => true), warnings: result.warnings || [] };
    S.warnings = [];
    editor();
    message(`Word 解析出 ${questions.length} 题，请逐题核对后勾选采纳`);
  }
  function previewQuestion() {
    capture();
    const q = activeQuestion();
    const knowledge = [...new Set([...q.knowledge, ...points().filter((p) => q.knowledgeIds.includes(p.id)).map((p) => p.name)])];
    $('questionPreview').innerHTML = `<section class="card"><h3>题目预览（仅编辑端含答案）</h3><div class="question-text">${esc(q.stem)}</div>${image(q.image)}${['A','B','C','D'].map((a) => `<div class="answer-option ${q.answer === a ? 'correct' : ''}"><strong>${a}</strong><span>${esc(q.options[a])}</span></div>`).join('')}<div class="feedback">正确答案 ${esc(q.answer || '未选择')}<p>${esc(q.explanation)}</p>${knowledge.map(badge).join('')}</div></section>`;
  }
  async function render(route) {
    const view = state.view;
    await load();
    if (view !== state.view) return;
    if (route === 'cloze') return BankCloze.open(S);
    if (route === 'ai') return BankAi.open(S, aiContext());
    if (route === 'catalog') catalogPage();
    else if (route === 'questions') await questions();
    else if (route === 'edit') editor();
    else listSets();
  }
  const aiContext = () => ({ catalog: S.catalog, banks, libraries, pointSets, points, normalize, validateQuestion, id, afterSave: () => { S.pending = false; return navigate('sets'); } });
  async function submit(form,data) {
    const formId = form.getAttribute('id');
    if (formId === 'aiQuestion') return BankAi.submit(S, form);
    if (formId === 'setMeta') return;
    if (formId === 'questionForm') {
      captureQuestion();
      const q = activeQuestion();
      const errors = validateQuestion(q);
      if (errors.length) throw new Error(errors.join('\n'));
      if (state.route === 'edit') { S.dirty = true; editor(); message('已应用到页面草稿，请保存草稿或发布'); return; }
      if (!confirm('保存同 ID 单题？未来使用它的题集内容会受到影响。')) return;
      const result = await api('/api/content/questions',clone(q));
      S.question = normalize(result.question || result,q.bankId);
      S.dirty = false;
      singleEditor();
      await searchQuestions(false);
      message('单题已保存');
    }
    if (formId === 'setSearch') {
      S.setQuery = (data.q || '').trim();
      S.setPage = 0;
      listSets();
      return;
    }
    if (formId === 'searchQuestions') {
      if (S.dirty && !confirm('丢弃当前单题修改并搜索？')) return;
      S.dirty = false; S.question = null; $('singleEditor').innerHTML = '';
      S.bank = data.bank; S.search = data.q;
      await searchQuestions(false);
    }
    if (formId === 'reuseForm') await searchQuestions(true);
    if (formId === 'entityForm') {
      const kind = S.entity?.kind || data.kind;
      const entityId = S.entity?.id || (data.id || '').trim() || id({bank:'bank',library:'lib',pointSet:'ps',point:'pt'}[kind]);
      const payload = { id: entityId, name:data.name.trim() };
      if (!payload.name) throw new Error('名称不能为空');
      if (kind === 'point') payload.pointSetId = S.entity?.parent || data.pointSetId;
      if (kind === 'library' || kind === 'pointSet') payload.bankId = S.entity?.parent || data.bankId;
      if (kind !== 'bank' && !(payload.bankId || payload.pointSetId)) throw new Error('请选择所属实体');
      const endpoints = {bank:'banks',library:'libraries',pointSet:'point-sets',point:'points'};
      await api('/api/content/' + endpoints[kind],payload);
      S.dirty = false;
      await load(); catalogPage(); message('目录实体已保存');
    }
  }
  async function action(name,node) {
    if (name === 'refresh') return navigate(state.route);
    if (name === 'back-sets') return navigate('sets');
    if (S.pending) return;
    S.pending = true;
    try { await perform(name,node); } finally { S.pending = false; if (S.dirty && state.route === 'edit') stash(); }
  }
  async function perform(name,node) {
    if (name.startsWith('cloze-')) return BankCloze.action(S, name.slice(6), node);
    if (name.startsWith('ai-')) return BankAi.action(S, name.slice(3), node);
    if (name === 'refresh') return navigate(state.route);
    if (name === 'clear-search') { S.setQuery = ''; S.setPage = 0; return listSets(); }
    if (name === 'set-page') { S.setPage = Math.max(0, Number(node.dataset.page) || 0); return listSets(); }
    if (name === 'duplicate-set') {
      const sourceId = node.dataset.id;
      if (!confirm('复制题集会生成新的题集 ID 和新的题目 ID，修改副本不影响原题集。继续？')) return;
      const live = await api('/api/content/sets/' + encodeURIComponent(sourceId)).catch((error) => { if (error.status === 404) return null; throw error; });
      const stored = (await api('/api/content/draft?id=' + encodeURIComponent(sourceId))).draft;
      const source = stored || live;
      if (!source) throw new Error('题集或草稿不存在');
      const nextId = `${sourceId}-copy-${Date.now().toString(36).slice(-4)}`.slice(0, 120);
      const questions = (source.questions || []).map((q, i) => {
        const rest = clone(q);
        delete rest.setCount; delete rest.draftCount; delete rest.revision;
        return normalize({ ...rest, id: id('q'), number: i + 1 }, source.bankId);
      });
      const result = await api('/api/content/draft', { id: nextId, weekKey: source.weekKey, title: `${source.title}（副本）`.slice(0, 200), subtitle: source.subtitle || '', bankId: source.bankId, libraryId: source.libraryId, durationSec: source.durationSec, questions });
      await load();
      S.draft = { ...result.draft, published: false, questions: result.draft.questions.map((q) => normalize(q, result.draft.bankId)) };
      S.index = S.draft.questions.length ? 0 : -1; S.persisted = true; S.dirty = false; S.errors = []; S.review = null; S.warnings = []; S.local = null; BQ.setRoute('edit'); editor();
      message('已复制为新草稿，修改并发布后才会出现在学生端');
      return;
    }
    if (name === 'export-set') {
      const setId = node.dataset.id;
      const live = await api('/api/content/sets/' + encodeURIComponent(setId)).catch((error) => { if (error.status === 404) return null; throw error; });
      const stored = (await api('/api/content/draft?id=' + encodeURIComponent(setId))).draft;
      if (!live && !stored) throw new Error('题集或草稿不存在');
      saveFile(`题集-${setId}.json`, { schema: 'btze.bank.set.v1', exportedAt: new Date().toISOString(), set: live, draft: stored });
      message('已导出该题集 JSON（含草稿）');
      return;
    }
    if (name === 'export-library') {
      const ids = [...new Set([...(S.catalog.sets || []).map((s) => s.id), ...drafts().map((d) => d.id)])];
      const sets = [];
      for (const setId of ids) {
        const live = await api('/api/content/sets/' + encodeURIComponent(setId)).catch((error) => { if (error.status === 404) return null; throw error; });
        const stored = (await api('/api/content/draft?id=' + encodeURIComponent(setId))).draft;
        sets.push({ set: live, draft: stored });
      }
      saveFile(`题库备份-${new Date().toISOString().slice(0, 10)}.json`, { schema: 'btze.bank.backup.v1', exportedAt: new Date().toISOString(), banks: banks(), pointSets: pointSets(), points: points(), sets });
      message(`已导出 ${sets.length} 个题集及其草稿`);
      return;
    }
    if (name === 'jump-error') {
      capture();
      const index = Number(node.dataset.index);
      const field = node.dataset.field || '';
      if (index >= 0 && S.draft?.questions[index]) S.index = index;
      editor();
      const target = index >= 0
        ? (field ? document.querySelector(`#questionForm [name="${field}"]`) : $('questionForm'))
        : (field ? document.querySelector(`#setMeta [name="${field}"]`) : $('setMeta'));
      if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
      return;
    }
    if (name === 'validate-set') {
      capture();
      S.errors = validateSet(true);
      editor();
      message(S.errors.length ? `发现 ${S.errors.length} 处问题，点击顶部列表可跳转` : '检查通过，可以发布到学生端', S.errors.length > 0);
      return;
    }
    if (name === 'clone-question') {
      capture();
      const q = activeQuestion();
      if (!q) return;
      const from = q.id;
      q.id = id('q');
      delete q.revision;
      q.setCount = 0;
      q.draftCount = 0;
      S.dirty = true;
      if (state.route === 'edit') {
        editor();
        message(`已复制为新题 ${q.id}（原题 ${from} 保持不变），发布只影响本题集`);
      } else {
        singleEditor();
        message(`已复制为新题 ${q.id}（原题 ${from} 保持不变），保存后成为独立题目`);
      }
      return;
    }
    if (name === 'docx-adopt') {
      capture();
      const review = S.review;
      if (!review) return;
      const chosen = review.questions.filter((q, i) => review.picked[i]);
      if (!chosen.length) throw new Error('请至少勾选一道题');
      if (S.draft.questions.length + chosen.length > 1000) throw new Error('采纳后超过每题集 1000 题限制');
      let number = nextNumber();
      chosen.forEach((q) => { q.number = number++; S.draft.questions.push(q); });
      S.index = S.draft.questions.length - 1;
      S.review = null; S.dirty = true; editor();
      message(`已采纳 ${chosen.length} 题到页面草稿，请继续核对并保存草稿或发布`);
      return;
    }
    if (name === 'docx-cancel') { S.review = null; editor(); message('已放弃本次 Word 导入'); return; }
    if (name === 'new-set') {
      S.draft = { id:id('set'),weekKey:id('week'),title:'新题集',subtitle:'',bankId:banks()[0]?.id || '',libraryId:'',durationSec:1800,questions:[],published:false };
      S.draft.libraryId = libraries().find((l) => l.bankId === S.draft.bankId)?.id || '';
      S.dirty = true; S.persisted = false; S.index = -1; S.warnings = []; S.errors = []; S.review = null; S.local = null; BQ.setRoute('edit'); editor();
    }
    if (name === 'open-set') {
      const setId = node.dataset.id;
      const live = await api('/api/content/sets/' + encodeURIComponent(setId)).catch((error) => { if (error.status === 404) return null; throw error; });
      const stored = (await api('/api/content/draft?id=' + encodeURIComponent(setId))).draft;
      const source = stored || live;
      if (!source) throw new Error('题集或草稿不存在');
      S.draft = { ...source, published: Boolean(live?.published), questions: (source.questions || []).map((q) => normalize(q, source.bankId)) };
      if (stored) {
        const liveById = new Map((live?.questions || []).map((q) => [q.id, q]));
        S.draft.questions.forEach((q) => {
          const ref = liveById.get(q.id);
          Object.assign(q, ref ? { setCount: ref.setCount, draftCount: ref.draftCount } : { setCount: 0, draftCount: 1 });
        });
      }
      S.index = S.draft.questions.length ? 0 : -1; S.persisted = true; S.dirty = false; S.warnings = []; S.errors = []; S.review = null; S.local = localDraft(setId); BQ.setRoute('edit'); editor();
    }
    if (name === 'restore-local') {
      const stored = S.local?.draft;
      if (!stored) return;
      S.draft = { ...stored, questions: (stored.questions || []).map((q) => normalize(q, stored.bankId)) };
      S.local = null; S.dirty = true; S.index = S.draft.questions.length ? 0 : -1; S.errors = []; S.review = null;
      editor(); message('已恢复本机草稿，请核对后保存或发布（本机副本仍在，直到保存成功）');
    }
    if (name === 'discard-local') {
      dropLocal(S.draft.id); S.local = null; editor(); message('已丢弃本机草稿');
    }
    if (name === 'delete-draft') {
      if (!confirm('丢弃服务器上的草稿？线上已发布题集不受影响。')) return;
      await api('/api/content/draft',{id:node.dataset.id,discard:true});
      dropLocal(node.dataset.id);
      await load(); listSets(); message('草稿已丢弃');
    }
    if (name === 'init-catalog') {
      const created = [];
      if (!banks().length) { await api('/api/content/banks',{id:'bank_bio',name:'生物题库'}); await load(); created.push('生物题库'); }
      const bankId = banks().find((b) => b.id === 'bank_bio')?.id || banks()[0]?.id || '';
      if (bankId && !libraries().some((l) => l.bankId === bankId)) { await api('/api/content/libraries',{id:'lib_weekly',name:'每周周测',bankId}); created.push('每周周测'); }
      if (bankId && !pointSets().some((p) => p.bankId === bankId)) { await api('/api/content/point-sets',{id:'ps_core',name:'核心考点',bankId}); created.push('核心考点'); }
      await load(); catalogPage();
      message(created.length ? '已创建：' + created.join('、') : '默认目录已存在，无需初始化');
    }
    if (name === 'back-sets') return navigate('sets');
    if (name === 'save-draft') return saveSet(false);
    if (name === 'publish-set') return saveSet(true);
    if (name === 'unpublish') {
      if (!confirm('下架后学生不能开始此题集的新练习，确定下架？')) return;
      await api('/api/content/unpublish',{id:node.dataset.id});
      await load(); listSets(); message('题集已下架');
    }
    if (name === 'add-question') { capture(); S.draft.questions.push(normalize({ number:nextNumber() },S.draft.bankId)); S.index = S.draft.questions.length-1; S.dirty = true; editor(); }
    if (name === 'select-question') { capture(); S.index = Number(node.dataset.index); editor(); }
    if (name === 'keep-question') { capture(); const q = activeQuestion(); const issues = validateQuestion(q, false); S.dirty = true; editor(); message(issues.length ? '已应用到草稿，仍有待完善：' + issues.join('；') : '当前题目已应用到页面草稿'); }
    if (name === 'remove-question') {
      if (!confirm('只移除当前题集关联，不删除单题资源，继续？')) return;
      capture(); S.draft.questions.splice(S.index,1); S.index = Math.min(S.index,S.draft.questions.length-1); S.dirty = true; editor();
    }
    if (name === 'move-up' || name === 'move-down') {
      const scrollTop = document.querySelector('.editor-layout .list')?.scrollTop || 0;
      capture(); const next = S.index + (name === 'move-up' ? -1 : 1);
      if (next < 0 || next >= S.draft.questions.length) return;
      [S.draft.questions[next],S.draft.questions[S.index]] = [S.draft.questions[S.index],S.draft.questions[next]];
      S.index = next; S.draft.questions.forEach((q,i) => {q.number = i+1;}); S.dirty = true; editor();
      const control = document.querySelector(`[data-action="${name}"]:not(:disabled)`) || document.querySelector(`[data-action="${name === 'move-up' ? 'move-down' : 'move-up'}"]:not(:disabled)`);
      requestAnimationFrame(() => { if (control?.isConnected) control.focus({ preventScroll: true }); });
      document.querySelector('.editor-layout .list').scrollTop = scrollTop;
    }
    if (name === 'preview-question') previewQuestion();
    if (name === 'import-docx') await importDocx();
    if (name === 'upload-image') {
      capture(); const file = $('imageFile').files[0]; const contentBase64 = await fileBase64(file,'image');
      const result = await api('/api/content/upload-image',{fileName:file.name,contentBase64});
      if (!result.image || !BQ.image(result.image).startsWith('<img')) throw new Error('上传接口返回了不受支持的资源路径');
      activeQuestion().image = result.image; $('questionForm').elements.image.value = result.image; $('imageFile').value = ''; S.dirty = true; updateDirtyNotice(); previewQuestion(); message('配图已上传，题目尚未保存');
    }
    if (name === 'remove-image') { capture(); activeQuestion().image = ''; $('questionForm').elements.image.value = ''; S.dirty = true; updateDirtyNotice(); previewQuestion(); }
    if (name === 'open-reuse') {
      capture(); if (!S.draft.bankId) throw new Error('请先选择题集所属题库');
      $('reusePanel').innerHTML = `<section class="card"><h3>从同题库复用单题</h3><form id="reuseForm" class="toolbar">${field('搜索题干','reuseSearch','','id="reuseSearch" type="search"')}<button>搜索</button></form><div id="reuseResults"></div></section>`;
      await searchQuestions(true);
    }
    if (name === 'reuse-question') {
      capture(); const q = S.results[Number(node.dataset.index)];
      if (!q || S.draft.questions.some((v) => v.id === q.id)) throw new Error('题目不存在或已加入此题集');
      if (q.bankId !== S.draft.bankId) throw new Error('不能关联其他题库的题目');
      S.draft.questions.push(normalize({...clone(q),number:nextNumber()},S.draft.bankId)); S.index = S.draft.questions.length-1; S.dirty = true; editor();
    }
    if (name === 'new-question') showSingle({ bankId:S.bank || banks()[0]?.id || '' });
    if (name === 'edit-single') showSingle(S.results[Number(node.dataset.index)]);
    if (name === 'new-entity') entityForm();
    if (name === 'edit-entity') entityForm(S.entities[Number(node.dataset.index)]);
    if (name === 'delete-entity') {
      const e = S.entities[Number(node.dataset.index)];
      if (!confirm(`删除「${e.name}」？有子项或题目引用时服务器会拒绝删除。`)) return;
      await api('/api/content/delete',{kind:e.kind,id:e.id}); await load(); catalogPage(); message('实体已删除');
    }
  }
  document.addEventListener('input', (event) => {
    if (event.target.closest('#cloze')) BankCloze.input(S, event.target);
  });
  function updateDirtyNotice() {
    const flag = document.getElementById('dirtyFlag');
    if (state.route === 'edit' && flag) flag.textContent = S.dirty ? '有未保存的更改' : '已同步到服务器';
  }
  document.addEventListener('input', (event) => { if (event.target.closest('#setMeta,#questionForm,#entityForm')) { S.dirty = true; updateDirtyNotice(); stash(); } });
  document.addEventListener('change', (event) => {
    const pick = event.target.closest?.('[data-docx-pick]');
    if (pick && S.review) {
      S.review.picked[Number(pick.dataset.docxPick)] = event.target.checked;
      const count = $('docxCount');
      if (count) count.textContent = String(S.review.questions.filter((q, i) => S.review.picked[i]).length);
      return;
    }
    const form = event.target.form;
    if (form?.getAttribute('id') === 'entityForm') S.dirty = true;
    if (form?.getAttribute('id') === 'entityForm' && event.target.name === 'kind') entityParent(event.target.value);
    if (form?.getAttribute('id') === 'setMeta') {
      S.dirty = true; captureMeta();
      if (event.target.name === 'bankId') { S.draft.libraryId = ''; form.elements.libraryId.innerHTML = libOptions(S.draft.bankId,''); }
    }
    if (form?.getAttribute('id') === 'questionForm') {
      S.dirty = true;
      if (event.target.name === 'bankId') { captureQuestion(); activeQuestion().knowledgeIds = []; if (state.route === 'edit') { captureMeta(); editor(); } else singleEditor(); }
    }
    updateDirtyNotice();
    stash();
  });
  function canLeave(route) {
    if (S.pending) return false;
    if (window.BankAi && !BankAi.canLeave()) return false;
    if (S.review && !confirm('Word 导入的待审题目还没采纳，确定离开并丢弃？')) return false;
    if (S.dirty && !confirm('有未保存的内容，确定丢弃并离开？本机自动保存的草稿仍会保留。')) return false;
    S.dirty = false; S.question = null; if (route !== 'edit') { S.draft = null; S.review = null; S.errors = []; }
    return true;
  }
  window.addEventListener('beforeunload', (event) => { if (S.dirty || S.review || S.pending || state.working) { flushStash(); event.preventDefault(); event.returnValue = ''; } });
  window.Site = { home:'sets', render, submit, action, canLeave, reset() { S.cloze = null; S.draft = null; S.question = null; S.dirty = false; S.catalog = {banks:[],pointSets:[],points:[],sets:[]}; S.bank = ''; S.search = ''; S.results = []; S.warnings = []; S.entity = null; S.entities = []; S.local = null; S.pending = false; S.errors = []; S.setQuery = ''; S.setPage = 0; S.review = null; S.ticket++; BankAi.reset(); } };
  BQ.boot();
})();
