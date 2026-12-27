(function () {
  'use strict';
  const { $, esc, api, option, field, area, select, badge, table, stats, empty, message } = BQ;
  const button = (action, text, attrs = '') => `<button type="button" data-action="ai-${action}" ${attrs}>${text}</button>`;
  const PROMPT = `你是中学生物题库录入助手。老师会给你教材原文或 Word 转出的文字，请把它整理成题库系统可直接导入的 JSON。

一、输出规则
1. 只输出一个 JSON 对象：不要 Markdown 代码块、不要解释、不要注释、不要多余文字。
2. 必须是标准 JSON：字符串用英文双引号，不能有中文引号、省略号、尾随逗号。
3. 只出单选题，每题恰好 A、B、C、D 四个选项，只有一个正确答案。
4. 题目必须来自原文，不得编造原文没有的结论；原文信息不足时宁可不处出题。
5. 题干中的换行写成 \\n，不要使用加粗、标题等 Markdown 标记；表格内容请改写成通顺的文字。

二、JSON 结构
{
  "schema": "btze.bank.v1",
  "set": {
    "title": "题集标题，例如：第1周 细胞的分子组成",
    "weekKey": "周标识，例如：2026-w01",
    "subtitle": "一句话说明，可为空字符串",
    "durationSec": 1800,
    "bankId": "题库 ID，老师没指定就留空字符串",
    "libraryId": "题集库 ID，老师没指定就留空字符串"
  },
  "questions": [
    {
      "number": 1,
      "stem": "题干……",
      "options": { "A": "选项A", "B": "选项B", "C": "选项C", "D": "选项D" },
      "answer": "B",
      "explanation": "解析：为什么选 B，其他选项错在哪里",
      "difficulty": 0.85,
      "score": 3,
      "level": "第一关",
      "source": "教材 第2章 第1节",
      "knowledge": ["细胞膜的组成"],
      "image": ""
    }
  ]
}

三、取值要求
- number：从 1 开始连续递增。
- answer：只能是 A、B、C、D 之一。
- difficulty：0 到 1 之间的小数，0 最难、1 最易，没有把握时写 0.85。
- score：1 到 100 的整数，一般写 3。
- level：关卡名称，可以按知识点起名；没有要求就写空字符串。
- source：内容出处，方便老师核对。
- knowledge：1 到 3 个简短考点词，不要写长句。
- image：一律留空字符串，图片由老师导入后手动上传。
- explanation：不能为空，要说明正确项依据和主要干扰项。

四、分批要求
- 一次最多 30 题。内容更多时先只输出第一批 JSON，等老师回复“继续”再输出下一批。
- 每一批的 number 都从 1 重新开始，每一批都是完整的 JSON。

五、输出前自检
1. 每题四个选项齐全且互不相同，答案与解析一致。
2. 每道题都能在原文中找到依据。
3. JSON 能直接被 JSON.parse 解析通过。`;
  const SAMPLE = `{
  "schema": "btze.bank.v1",
  "set": {
    "title": "第1周 细胞的分子组成",
    "weekKey": "2026-w01",
    "subtitle": "教材第2章第1节 基础巩固",
    "durationSec": 1800,
    "bankId": "",
    "libraryId": ""
  },
  "questions": [
    {
      "number": 1,
      "stem": "下列关于细胞膜结构的叙述，正确的是（  ）",
      "options": { "A": "细胞膜以磷脂双分子层为基本支架", "B": "细胞膜是静止不变的结构", "C": "细胞膜中不含蛋白质", "D": "细胞膜不能控制物质进出" },
      "answer": "A",
      "explanation": "磷脂双分子层构成细胞膜的基本支架，蛋白质镶嵌或贯穿其中；细胞膜具有流动性并能控制物质进出，因此 B、C、D 错误。",
      "difficulty": 0.85,
      "score": 3,
      "level": "第一关",
      "source": "教材 第2章 第1节",
      "knowledge": ["细胞膜的结构"],
      "image": ""
    }
  ]
}`;
  const A = { set: null, questions: [], index: -1 };
  let CTX = null;
  const header = (en, title, note, actions = '') => `<div class="page-head"><div><span class="eyebrow">${en}</span><h1>${title}</h1><p>${note}</p></div><div class="actions">${actions}</div></div>`;
  const autoId = (prefix) => `${prefix}-${crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 8)}`;
  const str = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
  const num = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const picked = () => A.questions.filter((q) => q.include);
  const issuesOf = (q) => CTX.validateQuestion(q, true);
  const box = (items) => stats(items).replace('<div class="stats">', '<div class="stats" id="aiStatistics">');

  function weekKey(date = new Date()) {
    const base = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const day = base.getUTCDay() || 7;
    base.setUTCDate(base.getUTCDate() + 4 - day);
    const start = new Date(Date.UTC(base.getUTCFullYear(), 0, 1));
    return `${base.getUTCFullYear()}-w${String(Math.ceil(((base - start) / 86400000 + 1) / 7)).padStart(2, '0')}`;
  }
  function cleanQuestion(raw, index, setId, bankId) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const options = Array.isArray(source.options) ? Object.fromEntries(['A', 'B', 'C', 'D'].map((key, i) => [key, source.options[i]])) : source.options || {};
    const knowledge = Array.isArray(source.knowledge) ? source.knowledge : typeof source.knowledge === 'string' ? source.knowledge.split(/[，,；;]/) : [];
    return { id: str(source.id, 120).trim() || `${setId}-q${index + 1}`, bankId, number: index + 1, type: 'single_choice',
      stem: str(source.stem, 100000), options: Object.fromEntries(['A', 'B', 'C', 'D'].map((key) => [key, str(options?.[key], 20000)])),
      answer: str(source.answer, 1).trim().toUpperCase(), explanation: str(source.explanation, 200000),
      difficulty: Math.max(0, Math.min(1, num(source.difficulty, 0.85))), source: str(source.source, 1000),
      knowledge: knowledge.map((value) => str(String(value), 200).trim()).filter(Boolean).slice(0, 100),
      knowledgeIds: Array.isArray(source.knowledgeIds) ? source.knowledgeIds.filter((value) => typeof value === 'string') : [],
      image: str(source.image, 1000), level: str(source.level, 100), score: Math.round(Math.max(1, Math.min(100000, num(source.score, 3)))) };
  }
  function parse(text) {
    const cleaned = (text || '').replace(/^\uFEFF/, '').trim();
    if (!cleaned) throw new Error('请先粘贴或上传 JSON');
    let data;
    try { data = JSON.parse(cleaned); } catch (error) { throw new Error('JSON 无法解析：' + error.message + '；请让 AI 只输出纯 JSON，不要 Markdown 代码块'); }
    if (Array.isArray(data)) data = { questions: data };
    if (!data || typeof data !== 'object') throw new Error('JSON 顶层必须是对象');
    const meta = data.set && typeof data.set === 'object' && !Array.isArray(data.set) ? data.set : data;
    const list = Array.isArray(data.questions) ? data.questions : Array.isArray(meta.questions) ? meta.questions : null;
    if (!list || !list.length) throw new Error('JSON 中没有 questions 数组，或题目为空');
    if (list.length > 1000) throw new Error('一次最多导入 1000 题，请分批处理');
    const setId = autoId('set');
    const bankId = CTX.banks().some((bank) => bank.id === meta.bankId) ? meta.bankId : CTX.banks()[0]?.id || '';
    const libraryId = CTX.libraries().some((lib) => lib.id === meta.libraryId && lib.bankId === bankId) ? meta.libraryId : CTX.libraries().find((lib) => lib.bankId === bankId)?.id || '';
    A.set = { id: setId, title: str(meta.title, 500).trim() || 'AI 导入题集', weekKey: str(meta.weekKey, 128).trim() || weekKey(),
      subtitle: str(meta.subtitle, 2000), durationSec: Math.max(0, Math.min(604800, Math.round(num(meta.durationSec, 1800)))),
      bankId, libraryId, published: false };
    A.questions = list.map((raw, index) => ({ ...CTX.normalize(cleanQuestion(raw, index, setId, bankId), bankId), number: index + 1, include: true }));
    A.index = -1;
  }
  function shell() {
    $('content').innerHTML = `${header('AI IMPORT', 'AI 辅助导入', '把教材原文交给外部 AI，按提示词生成 JSON；这里先预览、逐题修改、勾选，再决定存草稿或发布。', button('copy-prompt', '复制提示词', 'class="primary"') + button('download-prompt', '下载提示词文件'))}<section class="card"><h2>第一步 · 让外部 AI 生成 JSON</h2><p class="muted">把提示词和教材原文一起发给 AI（豆包、ChatGPT、Kimi 等均可），拿到它输出的 JSON。提示词已写明字段和自检要求，AI 输出越规范，下面越省事。</p><div class="actions">${button('copy-prompt', '复制提示词')}${button('sample', '查看 JSON 示例')}</div><details class="ai-prompt"><summary>展开提示词全文</summary><pre>${esc(PROMPT)}</pre></details></section><section class="card"><h2>第二步 · 粘贴或上传 JSON</h2><label class="field"><span>粘贴 AI 返回的 JSON</span><textarea id="aiJson" class="ai-json" spellcheck="false" placeholder='{"set": {...}, "questions": [...]}'></textarea></label><div class="toolbar"><label class="field"><span>或选择 .json 文件（最大 4 MiB）</span><input id="aiFile" type="file" accept=".json,application/json"></label>${button('parse', '解析并预览', 'class="primary"')}${button('clear', '清空')}</div><div id="aiParseNotice"></div></section><div id="aiPreview">${empty('解析成功后会在这里逐题预览、修改和勾选。')}</div>`;
  }
  function draw() {
    const target = $('aiPreview');
    if (!target) return;
    if (!A.set) { target.innerHTML = empty('解析成功后会在这里逐题预览、修改和勾选。'); return; }
    const issues = A.questions.map((q) => issuesOf(q));
    const bad = issues.filter((list) => list.length).length;
    target.innerHTML = `<section class="card"><h2>第三步 · 预览、修改与勾选</h2><form id="aiMeta"><div class="question-fields">${field('题集标题', 'title', A.set.title, 'required maxlength="500"')}${field('周标识 weekKey', 'weekKey', A.set.weekKey, 'required maxlength="128"')}${select('所属题库', 'bankId', option('', '请选择题库', A.set.bankId) + CTX.banks().map((bank) => option(bank.id, bank.name, A.set.bankId)).join(''))}${select('所属题集库', 'libraryId', option('', '请选择题集库', A.set.libraryId) + CTX.libraries().filter((lib) => lib.bankId === A.set.bankId).map((lib) => option(lib.id, lib.name, A.set.libraryId)).join(''))}${field('参考时长（秒）', 'durationSec', A.set.durationSec, 'type="number" min="0" max="604800" step="1" required')}${field('题集 ID（自动生成）', 'showId', A.set.id, 'readonly')}</div>${area('副标题', 'subtitle', A.set.subtitle, 'maxlength="2000"')}</form>${box([['导入题目', A.questions.length], ['已勾选', picked().length], ['待修正', bad], ['卷面分', picked().reduce((sum, q) => sum + (Number(q.score) || 0), 0)]])}<div class="actions">${button('select-all', '全选')}${button('select-none', '全不选')}${button('save-draft', '保存为草稿', 'class="primary"')}${button('publish', '发布到学生端')}${button('reset', '放弃本次导入', 'class="danger"')}</div><div id="aiIssues">${bad ? `<div class="notice"><strong>有 ${bad} 道题在发布前需要修正</strong>（可以先用草稿保存）：<ul class="warning-list">${issues.map((list, i) => list.length ? `<li>第 ${i + 1} 题：${list.map((issue) => `<button type="button" class="link" data-action="ai-edit" data-index="${i}">${esc(issue)}</button>`).join('；')}</li>` : '').join('')}</ul></div>` : ''}</div>${A.index >= 0 ? questionEditor(A.questions[A.index]) : ''}${table(['勾选 / 题号', '题干', '答案', '关卡 / 分值', '状态', '操作'], A.questions.map((q, i) => [`<label class="ai-pick"><input type="checkbox" data-ai-pick="${i}"${q.include ? ' checked' : ''}><span>${i + 1}</span></label>`, `<span>${esc((q.stem || '（未填写题干）').slice(0, 70))}</span>`, esc(q.answer || '—'), `${esc(q.level || '—')} / ${esc(q.score)}`, issues[i].length ? `<span class="error">${issues[i].length} 项待修正</span>` : badge('就绪'), button('edit', '编辑', `data-index="${i}"`) + ' ' + button('remove', '移除', `data-index="${i}" class="danger"`)]))}</section>`;
  }
  function questionEditor(q) {
    return `<section class="card" id="aiQuestionCard"><div class="page-head"><h3>修改第 ${esc(q.number)} 题</h3><div class="actions">${button('back-list', '收起')}</div></div><form id="aiQuestion">${area('题干', 'stem', q.stem, 'required maxlength="100000"')}<div class="two-col">${['A', 'B', 'C', 'D'].map((key) => area(`选项 ${key}`, `option${key}`, q.options[key], 'required maxlength="20000"')).join('')}</div><div class="question-fields">${select('正确答案', 'answer', option('', '请选择', q.answer) + ['A', 'B', 'C', 'D'].map((key) => option(key, key, q.answer)).join(''))}${field('难度系数（0—1）', 'difficulty', q.difficulty, 'type="number" min="0" max="1" step="0.01" required')}${field('分值', 'score', q.score, 'type="number" min="1" max="100000" step="1" required')}${field('关卡', 'level', q.level, 'maxlength="100"')}${field('来源', 'source', q.source, 'maxlength="1000"')}${field('配图路径（可留空）', 'image', q.image, 'maxlength="1000"')}</div>${area('解析', 'explanation', q.explanation, 'maxlength="200000"')}${area('考点文字（每行一个）', 'knowledge', q.knowledge.join('\n'), 'maxlength="5000"')}<div class="actions"><button class="primary" type="submit">应用到预览</button></div></form></section>`;
  }
  function captureMeta() {
    const form = $('aiMeta');
    if (!form || !A.set) return null;
    const data = Object.fromEntries(new FormData(form));
    Object.assign(A.set, { title: data.title.trim(), weekKey: data.weekKey.trim(), bankId: data.bankId || '', libraryId: data.libraryId || '', durationSec: Math.round(num(data.durationSec, 1800)), subtitle: data.subtitle });
    return data;
  }
  function captureQuestion() {
    const form = $('aiQuestion');
    const q = A.questions[A.index];
    if (!form || !q) return;
    const data = Object.fromEntries(new FormData(form));
    Object.assign(q, { stem: data.stem, options: Object.fromEntries(['A', 'B', 'C', 'D'].map((key) => [key, data['option' + key]])), answer: data.answer, explanation: data.explanation, difficulty: Number(data.difficulty), score: Math.round(Number(data.score)), level: data.level.trim(), source: data.source.trim(), image: data.image.trim(), knowledge: data.knowledge.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) });
  }
  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(PROMPT);
      message('提示词已复制，粘贴给外部 AI 即可');
    } catch {
      const area = document.createElement('textarea');
      area.value = PROMPT;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      message(ok ? '提示词已复制，粘贴给外部 AI 即可' : '复制失败，请展开提示词后手动选择复制', !ok);
    }
  }
  function downloadPrompt() {
    const url = URL.createObjectURL(new Blob([PROMPT], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = '题库-AI导入提示词.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  function refreshCounts() {
    const counts = $('aiStatistics');
    if (!counts || !A.set) return;
    counts.outerHTML = box([['导入题目', A.questions.length], ['已勾选', picked().length], ['待修正', A.questions.filter((q) => issuesOf(q).length).length], ['卷面分', picked().reduce((sum, q) => sum + (Number(q.score) || 0), 0)]]);
  }
  async function saveSet(mode) {
    if (!A.set) throw new Error('请先解析 JSON');
    if (A.index >= 0) captureQuestion();
    captureMeta();
    if (!A.set.title.trim()) throw new Error('请填写题集标题');
    if (!CTX.banks().some((bank) => bank.id === A.set.bankId)) throw new Error('请选择题库');
    if (!CTX.libraries().some((lib) => lib.id === A.set.libraryId && lib.bankId === A.set.bankId)) throw new Error('请选择题集库');
    const chosen = picked();
    if (!chosen.length) throw new Error('请至少勾选一道题');
    const questions = chosen.map((q, i) => { const { include, ...rest } = q; return { ...rest, number: i + 1 }; });
    if (mode === 'publish') {
      const issues = [];
      questions.forEach((q, i) => issuesOf(q).forEach((issue) => issues.push(`第 ${i + 1} 题：${issue}`)));
      if (issues.length) throw new Error(`发布前还有 ${issues.length} 处需要修正（可先保存草稿）：\n` + issues.slice(0, 12).join('\n') + (issues.length > 12 ? '\n……' : ''));
      if (!confirm(`发布题集「${A.set.title}」，共 ${questions.length} 题？发布后学生端立即可见。`)) return;
      await api('/api/content/publish', { id: A.set.id, weekKey: A.set.weekKey, title: A.set.title, subtitle: A.set.subtitle, bankId: A.set.bankId, libraryId: A.set.libraryId, durationSec: A.set.durationSec, questions, published: true });
      reset();
      message('已发布，学生端可见');
      return CTX.afterSave();
    }
    const result = await api('/api/content/draft', { id: A.set.id, weekKey: A.set.weekKey, title: A.set.title, subtitle: A.set.subtitle, bankId: A.set.bankId, libraryId: A.set.libraryId, durationSec: A.set.durationSec, questions });
    reset();
    message(`已保存草稿（${result.draft.questions.length} 题），未影响线上；可在“题集工作台”继续编辑或发布`);
    return CTX.afterSave();
  }
  function reset() { A.set = null; A.questions = []; A.index = -1; }
  async function action(S, name, node) {
    if (name === 'copy-prompt') return copyPrompt();
    if (name === 'download-prompt') return downloadPrompt();
    if (name === 'sample') { const area = $('aiJson'); if (area) { area.value = SAMPLE; area.focus(); } return message('已填入示例模板，可点“解析并预览”看效果'); }
    if (name === 'clear') { const area = $('aiJson'); if (area) area.value = ''; const file = $('aiFile'); if (file) file.value = ''; $('aiParseNotice').innerHTML = ''; return; }
    if (name === 'parse') {
      parse($('aiJson').value);
      $('aiParseNotice').innerHTML = `<div class="notice">已解析 ${A.questions.length} 题；题集将新建为 <span class="inline-code">${esc(A.set.id)}</span>。请逐题核对，取消勾选不需要的题目。</div>`;
      return draw();
    }
    if (name === 'select-all' || name === 'select-none') {
      A.questions.forEach((q) => { q.include = name === 'select-all'; });
      return draw();
    }
    if (name === 'edit') { captureMeta(); A.index = Number(node.dataset.index); draw(); return $('aiQuestionCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    if (name === 'back-list') { captureQuestion(); A.index = -1; return draw(); }
    if (name === 'remove') {
      const index = node.dataset.index === undefined ? A.index : Number(node.dataset.index);
      if (!A.questions[index] || !confirm(`移除第 ${index + 1} 题？`)) return;
      A.questions.splice(index, 1);
      A.questions.forEach((q, i) => { q.number = i + 1; });
      A.index = -1;
      return draw();
    }
    if (name === 'reset') { if (!confirm('放弃本次导入的全部预览内容？已保存的草稿不受影响。')) return; reset(); return draw(); }
    if (name === 'save-draft' || name === 'publish') return saveSet(name === 'publish' ? 'publish' : 'draft');
  }
  async function submit(S, form) {
    if (form.getAttribute('id') !== 'aiQuestion') return;
    captureQuestion();
    const q = A.questions[A.index];
    const issues = q ? issuesOf(q) : [];
    A.index = -1;
    draw();
    message(issues.length ? `已更新；第 ${q.number} 题仍有：${issues.join('；')}` : '题目已更新');
  }
  function canLeave() {
    if (!A.set) return true;
    if (!confirm('AI 导入还有未保存的预览内容，确定离开并丢弃？')) return false;
    reset();
    return true;
  }
  document.addEventListener('change', async (event) => {
    const target = event.target;
    if (target.id === 'aiFile' && target.files?.[0]) {
      if (target.files[0].size > 4194304) return message('JSON 文件不能超过 4 MiB', true);
      const area = $('aiJson');
      if (!area) return;
      try { area.value = await target.files[0].text(); message(`已读取 ${target.files[0].name}，请点“解析并预览”`); }
      catch { message('文件读取失败，请重新选择', true); }
      return;
    }
    const pick = target.closest?.('[data-ai-pick]');
    if (pick) {
      const item = A.questions[Number(pick.dataset.aiPick)];
      if (item) item.include = target.checked;
      return refreshCounts();
    }
    if (target.closest('#aiMeta')) {
      captureMeta();
      if (target.name === 'bankId' && CTX) {
        const library = CTX.libraries().find((lib) => lib.bankId === A.set.bankId);
        A.set.libraryId = library?.id || '';
        draw();
      }
    }
  });
  document.addEventListener('input', (event) => { if (event.target.closest('#aiMeta')) captureMeta(); });
  window.BankAi = { open(S, ctx) { CTX = ctx; shell(); draw(); }, action, submit, canLeave, reset, get state() { return A; } };
})();
