(function () {
  'use strict';
  const { $, esc, state, api, option, field: baseField, area, select, badge, empty, table, stats, image, message, navigate } = BQ;
  const field = (label, name, value, attrs = '') => baseField(label, name, value, name === 'score' ? attrs.replace('min="0"', 'min="1"') : attrs);
  const S = { catalog: { banks: [], pointSets: [], points: [], sets: [] }, draft: null, index: -1, dirty: false, persisted: false, question: null, bank: '', search: '', results: [], warnings: [], entity: null, pending: false, ticket: 0 };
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
  function normalize(q = {}, bankId = '') {
    return { ...q, id: q.id || id('q'), bankId: q.bankId || bankId, number: q.number ?? 1, type: q.type || 'single_choice', stem: q.stem || '', options: { A: '', B: '', C: '', D: '', ...q.options }, answer: q.answer || '', explanation: q.explanation || '', difficulty: q.difficulty ?? 0.85, source: q.source || '', knowledge: Array.isArray(q.knowledge) ? q.knowledge : [q.knowledge].filter(Boolean), knowledgeIds: q.knowledgeIds || [], image: q.image || '', level: q.level || '', score: q.score ?? 3 };
  }
  async function load() {
    const data = await api('/api/content/catalog');
    if (!Array.isArray(data.banks) || !Array.isArray(data.sets)) throw new Error('目录响应不符合新版接口契约');
    S.catalog = data;
  }
  const header = (en, title, note, actions = '') => `<div class="page-head"><div><span class="eyebrow">${en}</span><h1>${title}</h1><p>${note}</p></div><div class="actions">${actions}</div></div>`;
  function listSets() {
    $('content').innerHTML = `${header('CONTENT STUDIO', '题集工作台', '保存未发布草稿、可视化编辑、复用题目，确认后再发布。', button('new-set','新建题集','class="primary"') + button('refresh','刷新目录'))}${stats([['题库',banks().length],['题集库',libraries().length],['已发布题集',(S.catalog.sets || []).filter((s) => s.published).length],['未发布题集',(S.catalog.sets || []).filter((s) => !s.published).length]])}${table(['题集','所属题集库','题数 / 卷面分','状态 / 修订号','操作'], (S.catalog.sets || []).map((s) => [esc(s.title),esc(libraries().find((l) => l.id === s.libraryId)?.name || s.libraryId),`${esc(s.questionCount ?? '—')} / ${esc(s.totalScore)}`,`${badge(s.published ? '已发布' : '未发布')}${esc(s.revision || '—')}`,button('open-set','编辑题集',`data-id="${esc(s.id)}"`) + (s.published ? ' ' + button('unpublish','下架',`data-id="${esc(s.id)}" class="danger"`) : '')]))}<div class="notice">修改同 ID 的题目会影响其未来被复用的题集内容；历史练习快照不应改变，由服务端保证。题集删除接口未提供，已发布题集可下架。</div>`;
  }
  function captureMeta() {
    const form = $('setMeta');
    if (!form || !S.draft) return;
    const data = Object.fromEntries(new FormData(form));
    Object.assign(S.draft, { id: data.id.trim(), weekKey: data.weekKey.trim(), title: data.title, subtitle: data.subtitle, bankId: data.bankId, libraryId: data.libraryId, durationSec: Number(data.durationSec) });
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
    $('content').innerHTML = `${header('SET EDITOR', '可视化题集编辑', '移动题目将按列表重新编号。所有编辑先保留在当前页面，离开前请保存。', button('save-draft','保存为未发布','class="primary"') + button('publish-set','校验并发布') + button('back-sets','返回题集列表'))}<div class="notice">${S.dirty ? '有未保存的更改。' : '当前无未保存更改。'} 发布会写入同 ID 题目；“保存为未发布”也会下架同 ID 的已发布题集。当前修订号：${esc(d.revision || '新建')}。</div><section class="card"><h2>题集信息</h2><form id="setMeta"><div class="question-fields">${field('题集 ID','id',d.id,`required pattern="[A-Za-z0-9_-]+" maxlength="120" ${S.persisted ? 'readonly' : ''}`)}${field('周标识 weekKey','weekKey',d.weekKey,'required maxlength="120"')}${field('标题','title',d.title,'required maxlength="200"')}${select('所属题库','bankId',bankOptions(d.bankId))}${select('所属题集库','libraryId',libOptions(d.bankId,d.libraryId))}${field('参考时长（秒）','durationSec',d.durationSec,'type="number" min="0" step="1" required')}</div>${area('副标题','subtitle',d.subtitle,'maxlength="2000"')}</form><p class="muted">共 ${d.questions.length} 题 · 卷面总分 ${d.questions.reduce((sum,v) => sum + (Number(v.score) || 0),0)} 分 · 关卡由题目关联自动汇总。</p><div class="toolbar"><label class="field"><span>Word 导入（仅 .docx，最大 ${Math.round((BQ_CONFIG.maxDocxBytes || 8388608)/1048576)} MiB）</span><input id="docxFile" type="file" accept=".docx"></label>${button('import-docx','追加 Word 题目')}${button('add-question','新增空白题')}${button('open-reuse','从单题库复用')}</div><div id="importWarnings">${S.warnings.length ? `<div class="notice"><strong>导入提示：请逐题核对</strong><ul class="warning-list">${S.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}</div><div id="reusePanel"></div></section><div class="editor-layout"><aside class="card"><h3>题目列表</h3><div class="list">${d.questions.map((v,i) => button('select-question',`${esc(v.number)}. ${esc((v.stem || '未填写题干').slice(0,30))}`,`data-index="${i}" class="${i === S.index ? 'active' : ''}"`)).join('') || empty('还没有题目')}</div></aside><section class="card">${q ? `<div class="page-head"><h2>第 ${esc(q.number)} 题</h2><div class="actions">${button('move-up','上移',S.index === 0 ? 'disabled' : '')}${button('move-down','下移',S.index === d.questions.length - 1 ? 'disabled' : '')}${button('remove-question','移出题集','class="danger"')}</div></div>${questionForm(q)}` : empty('新建、复用或导入题目后，在这里完成可视化编辑。')}</section></div>`;
  }
  function validateQuestion(q, published = true) {
    const issues = [];
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(q.id)) issues.push('ID 应为 1—128 位英文、数字、下划线或连字符');
    if (!banks().some((b) => b.id === q.bankId)) issues.push('请选择有效题库');
    if (q.type !== 'single_choice') issues.push('仅支持单选题');
    if (!q.stem.trim()) issues.push('题干不能为空');
    if (published && ['A','B','C','D'].some((a) => !q.options[a]?.trim())) issues.push('A—D 四个选项必须完整');
    if (!(published ? ['A','B','C','D'] : ['', 'A','B','C','D']).includes(q.answer)) issues.push('请选择正确答案');
    if (!Number.isInteger(q.number) || q.number < 1 || q.number > 1000000) issues.push('题号应为 1—1000000 的整数');
    if (!Number.isInteger(q.score) || q.score < 1 || q.score > 100000) issues.push('分值应为 1—100000 的整数');
    if (!Number.isFinite(q.difficulty) || q.difficulty < 0 || q.difficulty > 1) issues.push('难度应在 0—1 之间');
    const allowed = pointSets().filter((p) => p.bankId === q.bankId).map((p) => p.id);
    if (q.knowledgeIds.some((v) => !points().some((p) => p.id === v && allowed.includes(p.pointSetId)))) issues.push('存在未知或跨题库考点');
    if (q.knowledgeIds.length > 100 || q.knowledge.length > 100 || q.knowledge.some((v) => v.length > 200)) issues.push('考点最多 100 项，每项文本不超过 200 字符');
    if (q.stem.length > 100000 || q.explanation.length > 200000 || Object.values(q.options).some((v) => v.length > 20000) || q.source.length > 1000 || q.level.length > 100) issues.push('题目文本超过服务端长度限制');
    if (q.image && !BQ.image(q.image).startsWith('<img')) issues.push('配图必须是 API 同源 /assets/ 下的栅格图路径');
    return issues;
  }
  function validateSet(published) {
    const d = S.draft;
    const issues = [];
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(d.id)) issues.push('题集 ID 格式不正确');
    if (!d.title.trim() || !d.weekKey.trim()) issues.push('题集标题与周标识不能为空');
    if (!libraries().some((l) => l.id === d.libraryId && l.bankId === d.bankId)) issues.push('题集库不属于选中的题库');
    if (!Number.isInteger(d.durationSec) || d.durationSec < 0 || d.durationSec > 604800) issues.push('参考时长必须为 0—604800 的整数秒');
    if (d.title.length > 500 || d.weekKey.length > 128 || d.subtitle.length > 2000) issues.push('题集信息超过服务端长度限制');
    if (published && !d.questions.length) issues.push('已发布题集至少需要一题');
    if (d.questions.length > 1000) issues.push('每个题集最多 1000 题');
    const seen = new Set();
    const numbers = new Set();
    d.questions.forEach((q,i) => {
      if (seen.has(q.id)) issues.push(`第 ${i+1} 项题目 ID 重复`);
      if (numbers.has(q.number)) issues.push(`题号 ${q.number} 重复`);
      seen.add(q.id); numbers.add(q.number);
      if (q.bankId !== d.bankId) issues.push(`第 ${i+1} 项题目不属于本题集题库`);
      validateQuestion(q, published).forEach((issue) => issues.push(`第 ${i+1} 项：${issue}`));
    });
    return issues;
  }
  async function saveSet(published) {
    capture();
    const errors = validateSet(published);
    if (errors.length) throw new Error('请完成校验：\n' + errors.join('\n'));
    if (!confirm(`${published ? '发布' : '保存为未发布（同 ID 已发布题集将下架）'}题集「${S.draft.title}」？同 ID 题目的内容会同步影响未来使用它的题集。`)) return;
    const levels = [...new Set(S.draft.questions.map((q) => q.level).filter(Boolean))].map((level) => { const qs = S.draft.questions.filter((q) => q.level === level); return { id: level, count: qs.length, from: Math.min(...qs.map((q) => q.number)), to: Math.max(...qs.map((q) => q.number)) }; });
    const payload = { ...clone(S.draft), published, totalScore: S.draft.questions.reduce((sum,q) => sum + q.score,0), questionCount: S.draft.questions.length, levels };
    const result = await api('/api/content/publish', payload);
    Object.assign(S.draft, result, { questions: result.questions.map((q) => normalize(q,result.bankId)) });
    S.dirty = false;
    S.persisted = true;
    editor();
    message(published ? '题集已发布；学生公共目录缓存刷新以网关策略为准' : '题集已保存为未发布内容');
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
    container.innerHTML = `${table(['ID','题干','来源','操作'],S.results.map((v,i) => [esc(v.id),`<span>${esc((v.stem || '').slice(0,75))}</span>`,esc(v.source),button(reuse ? 'reuse-question' : 'edit-single', reuse ? '加入题集' : '编辑单题',`data-index="${i}"`)]))}<p class="muted">接口有数量上限，未找到时请使用更精确的搜索词。</p>`;
  }
  function singleEditor() {
    $('singleEditor').innerHTML = `<section class="card"><h2>单题可视化编辑</h2><p class="notice">修改同 ID 题目会影响后续引用；题号、关卡与分值只是单题默认值，不应用于覆盖其他题集关联。</p>${questionForm(S.question,true)}</section>`;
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
    $('content').innerHTML = `${header('TAXONOMY','目录与考点','题库、题集库、考点集与考点是独立实体；有引用时服务端拒绝删除。',button('new-entity','新建目录实体','class="primary"') + button('refresh','刷新'))}${table(['类型','ID','名称','所属 ID','操作'],rows.map((v,i) => [esc({bank:'题库',library:'题集库',pointSet:'考点集',point:'考点'}[v.kind]),esc(v.id),esc(v.name),esc(v.parent || '—'),button('edit-entity','重命名',`data-index="${i}"`) + ' ' + button('delete-entity','删除',`data-index="${i}" class="danger"`)]))}<div id="entityPanel"></div>`;
  }
  function entityForm(entity = null) {
    if (S.dirty && !confirm('丢弃当前目录实体未保存的修改？')) return;
    S.dirty = false;
    S.entity = entity;
    const kind = entity?.kind || 'bank';
    $('entityPanel').innerHTML = `<section class="card"><h2>${entity ? '重命名实体' : '建立目录实体'}</h2><form id="entityForm">${select('类型','kind',['bank','library','pointSet','point'].map((v) => option(v,{bank:'题库',library:'题集库',pointSet:'考点集',point:'考点'}[v],kind)).join(''))}${field('实体 ID','id',entity?.id || '',`required pattern="[A-Za-z0-9_-]+" maxlength="120" ${entity ? 'readonly' : ''}`)}${field('名称','name',entity?.name || '','required maxlength="200"')}<div id="entityParent"></div><button class="primary">保存实体</button></form></section>`;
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
    if (result.setId !== d.id) throw new Error('导入结果不属于当前题集，未追加');
    if (!Array.isArray(result.questions) || !result.questions.length) throw new Error('未识别到题目：' + (result.warnings || []).join('；'));
    const number = nextNumber();
    const imported = result.questions.map((q,i) => normalize({...q, bankId:d.bankId, number:number+i},d.bankId));
    if (d.questions.length + imported.length > 1000) throw new Error('导入后超过每题集 1000 题限制，未追加');
    if (imported.some((q,i) => d.questions.some((v) => v.id === q.id) || imported.findIndex((v) => v.id === q.id) !== i)) throw new Error('导入题目 ID 与现有题目重复，未追加。请改用新的题集 ID 或手工处理，不会静默覆盖。');
    d.questions.push(...imported);
    S.index = d.questions.length - imported.length;
    S.warnings = result.warnings || [];
    S.dirty = true;
    editor();
    message(`已追加 ${imported.length} 题，尚未保存。请核对答案、选项、考点和解析。`);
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
    if (route === 'catalog') catalogPage();
    else if (route === 'questions') await questions();
    else if (route === 'edit') editor();
    else listSets();
  }
  async function submit(form,data) {
    const formId = form.getAttribute('id');
    if (formId === 'setMeta') return;
    if (formId === 'questionForm') {
      captureQuestion();
      const q = activeQuestion();
      const errors = validateQuestion(q);
      if (errors.length) throw new Error(errors.join('\n'));
      if (state.route === 'edit') { S.dirty = true; editor(); message('已应用到页面草稿，请保存题集'); return; }
      if (!confirm('保存同 ID 单题？未来使用它的题集内容会受到影响。')) return;
      const result = await api('/api/content/questions',clone(q));
      S.question = normalize(result.question || result,q.bankId);
      S.dirty = false;
      singleEditor();
      await searchQuestions(false);
      message('单题已保存');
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
      const payload = { id:data.id.trim(), name:data.name.trim() };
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
    try { await perform(name,node); } finally { S.pending = false; }
  }
  async function perform(name,node) {
    if (name.startsWith('cloze-')) return BankCloze.action(S, name.slice(6), node);
    if (name === 'refresh') return navigate(state.route);
    if (name === 'new-set') {
      S.draft = { id:id('set'),weekKey:id('week'),title:'新题集',subtitle:'',bankId:banks()[0]?.id || '',libraryId:'',durationSec:1800,questions:[],published:false };
      S.draft.libraryId = libraries().find((l) => l.bankId === S.draft.bankId)?.id || '';
      S.dirty = true; S.persisted = false; S.index = -1; S.warnings = []; BQ.setRoute('edit'); editor();
    }
    if (name === 'open-set') {
      const data = await api('/api/content/sets/' + encodeURIComponent(node.dataset.id));
      S.draft = {...data,questions:(data.questions || []).map((q) => normalize(q,data.bankId))};
      S.index = S.draft.questions.length ? 0 : -1; S.persisted = true; S.dirty = false; S.warnings = []; BQ.setRoute('edit'); editor();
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
    if (name === 'keep-question') { capture(); const errors = validateQuestion(activeQuestion()); if (errors.length) throw new Error(errors.join('\n')); S.dirty = true; editor(); message('当前题目已应用到页面草稿，尚未提交服务器'); }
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
    const notice = document.querySelector('#content > .notice');
    if (state.route === 'edit' && notice && S.dirty) notice.firstChild.textContent = notice.firstChild.textContent.replace('当前无未保存更改。', '有未保存的更改。');
  }
  document.addEventListener('input', (event) => { if (event.target.closest('#setMeta,#questionForm,#entityForm')) { S.dirty = true; updateDirtyNotice(); } });
  document.addEventListener('change', (event) => {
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
  });
  function canLeave(route) {
    if (S.pending) return false;
    if (S.dirty && !confirm('有未保存的内容，确定丢弃并离开？')) return false;
    S.dirty = false; S.question = null; if (route !== 'edit') S.draft = null;
    return true;
  }
  window.addEventListener('beforeunload', (event) => { if (S.dirty || S.pending || state.working) { event.preventDefault(); event.returnValue = ''; } });
  window.Site = { home:'sets', render, submit, action, canLeave, reset() { S.cloze = null; S.draft = null; S.question = null; S.dirty = false; S.catalog = {banks:[],pointSets:[],points:[],sets:[]}; S.bank = ''; S.search = ''; S.results = []; S.warnings = []; S.entity = null; S.entities = []; S.pending = false; S.ticket++; } };
  BQ.boot();
})();
