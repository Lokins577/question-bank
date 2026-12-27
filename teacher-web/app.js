(function () {
  'use strict';
  const { $, esc, state, api, option, field, area, select, badge, empty, time, date, percent, table, stats, message, navigate } = BQ;
  const S = { students: [], sets: [], className: '', setId: null, search: '', ticket: 0, resetId: '', batch: null };
  const button = (action, text, attrs = '') => `<button type="button" data-action="${action}" ${attrs}>${text}</button>`;
  const query = (withSet = true) => { const p = new URLSearchParams(); if (withSet && S.setId) p.set('set', S.setId); if (S.className) p.set('className', S.className); return p.toString(); };
  async function load() {
    const [students, sets] = await Promise.all([api('/api/teacher/students'), api('/api/teacher/sets')]);
    S.students = students.students || [];
    S.sets = sets.sets || [];
    if (S.setId === null || (S.setId && !S.sets.some((s) => s.id === S.setId))) S.setId = S.sets[0]?.id || '';
    if (S.className && !S.students.some((s) => s.className === S.className)) S.className = '';
  }
  function filters(allowAll = false) {
    const classes = [...new Set(S.students.map((s) => s.className).filter(Boolean))].sort();
    return `<div class="toolbar">${select('班级', 'classFilter', option('', '全部班级', S.className) + classes.map((v) => option(v, v, S.className)).join(''))}${state.route === 'cloze' ? '' : select('题集', 'setFilter', option('', allowAll ? '全部题集' : '请选择题集', S.setId) + S.sets.map((s) => option(s.id, s.title, S.setId)).join(''))}${button('refresh', '刷新数据')}</div>`;
  }
  const header = (eyebrow, title, note) => `<div class="page-head"><div><span class="eyebrow">${eyebrow}</span><h1>${title}</h1><p>${note}</p></div></div>`;
  async function analysis() {
    $('content').innerHTML = `${header('TEACHING INSIGHTS', '学情分析', '卷面分用于统计；逐题分析包含未交卷但已作答的数据。')}${filters()}<div id="statsContent">${empty(S.setId ? '正在分析…' : '请先选择题集')}</div>`;
    if (!S.setId) return;
    const ticket = ++S.ticket;
    const data = await api('/api/teacher/stats?' + query());
    if (ticket !== S.ticket || state.route !== 'stats') return;
    $('statsContent').innerHTML = `${stats([['已提交练习', data.attempts], ['参与学生', data.students], ['平均卷面分', data.avgScore], ['最高 / 最低', `${data.maxScore ?? '—'} / ${data.minScore ?? '—'}`]])}<section class="card"><h2>逐题分析</h2><p class="muted">选项列为服务端返回的选择人数；正确率以已作答记录为分母。</p>${table(['题号 / ID', '题干', '作答', '答对', '正确率', 'A', 'B', 'C', 'D'], (data.questions || []).map((q) => [esc(q.number || q.qid), `<details><summary>${esc(String(q.stem || '').slice(0,42))}</summary><p class="question-text">${esc(q.stem)}</p><span class="inline-code">${esc(q.qid)}</span></details>`, esc(q.answered), esc(q.correct), badge(percent(q.accuracy)), ...['A','B','C','D'].map((a) => esc(q.options?.[a] ?? 0))]))}</section><section class="card"><h2>考点掌握情况</h2>${(data.knowledge || []).map((k) => `<div class="bar-row"><span>${esc(k.name)}</span><div class="progress"><span style="width:${percent(k.accuracy)}"></span></div><strong>${percent(k.accuracy)}</strong></div><p class="muted">${esc(k.correct)} / ${esc(k.answered)} 次作答正确</p>`).join('') || empty('暂无考点作答记录')}</section>`;
  }
  async function attempts() {
    $('content').innerHTML = `${header('PRACTICE LOG', '练习记录', '最多显示服务端最近 100 条已提交练习；可筛选本部署全部班级。')}${filters(true)}<div id="attemptRows">${empty('正在加载…')}</div>`;
    const ticket = ++S.ticket;
    const data = await api('/api/teacher/attempts?' + query());
    if (ticket !== S.ticket || state.route !== 'attempts') return;
    $('attemptRows').innerHTML = table(['学生', '学号', '班级', '题集', '卷面分 / 积分', '答对', '模式 / 关卡', '用时', '提交时间'], (data.attempts || []).map((a) => [esc(a.name), esc(a.studentNo), esc(a.className), esc(a.title || a.setId), `${esc(a.baseScore)} / ${esc(a.score)}`, `${esc(a.correct)} / ${esc(a.total)}`, esc(`${a.mode === 'ranked' && !a.level ? '排名' : '练习'} ${a.level || ''}`), esc(time(a.durationSec)), esc(date(a.createdAt))]));
  }
  async function cloze() {
    $('content').innerHTML = `${header('CLOZE INSIGHTS', '教材填空学情', '统计当前筛选范围内最近 100 条记录。首次正确率 = 首次答对空数 ÷ 总空数。')}${filters()}<div id="clozeRows">${empty('正在加载…')}</div>`;
    const ticket = ++S.ticket;
    const rows = $('clozeRows');
    const params = query(false);
    let data;
    try {
      data = await api('/api/teacher/cloze' + (params ? '?' + params : ''));
    } catch (error) {
      if (ticket !== S.ticket || state.route !== 'cloze') return;
      rows.innerHTML = empty('加载失败，请刷新数据重试');
      throw error;
    }
    if (ticket !== S.ticket || state.route !== 'cloze') return;
    const records = (data.attempts || []).slice(0, 100);
    if (!records.length) { rows.innerHTML = empty('当前班级范围暂无教材填空记录'); return; }
    const words = new Map();
    let correct = 0, total = 0;
    for (const a of records) {
      correct += Number(a.correct);
      total += Number(a.total);
      for (const { point, answer, chosen } of a.mistakes || []) {
        const key = JSON.stringify([point, answer, chosen]);
        if (!words.has(key)) words.set(key, { point, answer, chosen, count: 0 });
        words.get(key).count++;
      }
    }
    const ranked = [...words.values()].sort((a, b) => b.count - a.count);
    const rate = (right, count) => Number(count) > 0 ? percent(right / count) : '—';
    const mistakes = ranked.map((m) => [esc(m.point), esc(m.answer), esc(m.chosen), esc(m.count)]);
    const log = records.map((a) => {
      const details = (a.mistakes || []).map((m) => `<li>${esc(m.point)}：误选「${esc(m.chosen)}」，应填「${esc(m.answer)}」</li>`).join('');
      return `<article class="review"><strong>${esc(a.name)} · ${esc(a.studentNo)} · ${esc(a.className)}</strong><div>${esc(a.title)}</div><div>${badge('首次正确率 ' + rate(a.correct, a.total))} 首次答对 ${esc(a.correct)} / ${esc(a.total)} 空</div><small class="muted">${esc(date(a.createdAt))}</small>${details ? `<details><summary>查看错词（${a.mistakes.length}）</summary><ul>${details}</ul></details>` : ''}</article>`;
    }).join('');
    rows.innerHTML = `${stats([['首次正确率', rate(correct, total)], ['首次答对空数', correct], ['总空数', total], ['提交记录', records.length]])}<section class="card"><h2>易混词统计</h2>${mistakes.length ? table(['考点', '正确词', '误选词', '误选次数'], mistakes) : empty('暂无易混词')}</section><section class="card"><h2>教材填空记录</h2>${log}</section>`;
  }
  function students() {
    const classes = [...new Set(S.students.map((s) => s.className).filter(Boolean))].sort();
    $('content').innerHTML = `${header('STUDENT MANAGEMENT', '学生管理', '只能新建 student 账号。教师不自动拥有内容编辑权限。')}${stats([['学生账号', S.students.filter((s) => s.role === 'student').length], ['班级数', classes.length], ['当前班级', S.className || '全部'], ['账号注册', '教师建立']])}<div class="toolbar">${select('班级', 'classFilter', option('', '全部班级', S.className) + classes.map((v) => option(v,v,S.className)).join(''))}${field('搜索姓名 / 学号', 'studentSearch', S.search, 'type="search"')}${button('refresh', '刷新')}</div><div id="studentRows"></div><div id="resetPanel"></div><div class="two-col"><section class="card"><h2>建立单个学生账号</h2><form id="createStudent">${field('学号', 'studentNo', '', 'required maxlength="80" autocomplete="off"')}${field('姓名', 'name', '', 'required maxlength="80"')}${field('班级', 'className', S.className, 'required maxlength="80"')}${field('初始密码', 'password', '', 'type="password" required minlength="8" maxlength="256" autocomplete="new-password"')}<button class="primary">建立学生账号</button></form></section><section class="card"><h2>批量建立</h2><p class="muted">每行：学号、姓名、班级、初始密码，使用 Tab 分隔。支持从表格复制，不支持带引号的 CSV。最多 200 行。</p><form id="previewBatch">${area('学生列表（Tab 分隔）', 'rows', '', 'required spellcheck="false" placeholder="2026001&#9;李明&#9;高三(1)班&#9;初始密码"')}<button>预览批量数据</button></form><div id="batchPreview"></div></section></div>`;
    studentRows();
  }
  function studentRows() {
    const rows = S.students.filter((s) => (!S.className || s.className === S.className) && `${s.name} ${s.studentNo}`.toLowerCase().includes(S.search.toLowerCase()));
    $('studentRows').innerHTML = table(['学号', '姓名', '班级', '角色', '操作'], rows.map((s) => [esc(s.studentNo), esc(s.name), esc(s.className), badge(s.role), s.role === 'student' ? button('reset-password', '重置密码', `data-id="${esc(s.id)}"`) : '非学生账号不可重置']));
  }
  async function render(route) {
    S.ticket++;
    const view = state.view;
    await load();
    if (view !== state.view) return;
    if (route === 'students') students();
    else if (route === 'cloze') await cloze();
    else if (route === 'attempts') await attempts();
    else await analysis();
  }
  async function submit(form, data) {
    if (form.id === 'createStudent') {
      if (![data.studentNo, data.name, data.className].every((v) => v.trim())) throw new Error('学号、姓名与班级不能为空');
      await api('/api/teacher/students', { studentNo: data.studentNo.trim(), name: data.name.trim(), className: data.className.trim(), password: data.password });
      form.reset();
      await navigate('students');
      message('学生账号已建立');
    }
    if (form.id === 'resetPasswordForm') {
      const student = S.students.find((s) => String(s.id) === String(S.resetId));
      if (!student || student.role !== 'student') throw new Error('请选择学生账号');
      if (!confirm(`重置 ${student.name}（${student.studentNo}）密码并撤销其全部会话？`)) return;
      await api('/api/teacher/students/reset-password', { id: student.id, password: data.password });
      form.reset();
      $('resetPanel').innerHTML = '';
      S.resetId = '';
      message('密码已重置，该学生所有会话已撤销');
    }
    if (form.id === 'previewBatch') {
      S.batch = null;
      const lines = data.rows.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length > 200) throw new Error('一次最多 200 行，请拆分导入');
      const seen = new Set();
      const batch = lines.map((line, i) => {
        const values = line.split('\t');
        if (values.length !== 4 || values.some((v) => !v.trim())) throw new Error(`第 ${i + 1} 行必须包含 4 个非空列（Tab 分隔）`);
        const [studentNo, name, className] = values.slice(0,3).map((s) => s.trim());
        if ([studentNo, name, className].some((v) => v.length > 80)) throw new Error(`第 ${i + 1} 行学号、姓名或班级超过 80 字符`);
        if (seen.has(studentNo)) throw new Error(`批次内学号重复：${studentNo}`);
        if (values[3].length < 8 || values[3].length > 256) throw new Error(`第 ${i + 1} 行密码应为 8—256 位`);
        seen.add(studentNo);
        return { studentNo, name, className, password: values[3] };
      });
      if (!batch.length) throw new Error('没有有效学生数据');
      S.batch = batch;
      form.reset();
      $('batchPreview').innerHTML = `${table(['学号','姓名','班级','密码'], batch.map((s) => [esc(s.studentNo),esc(s.name),esc(s.className),'已录入，不回显']))}<div class="actions">${button('create-batch', `确认建立 ${batch.length} 个学生`, 'class="primary"')}${button('cancel-batch','清除批次')}</div>`;
    }
  }
  async function action(name, node) {
    if (name === 'refresh') return navigate(state.route);
    if (name === 'reset-password') {
      S.resetId = node.dataset.id;
      const user = S.students.find((s) => String(s.id) === S.resetId);
      if (!user || user.role !== 'student') throw new Error('不能重置非学生账号');
      $('resetPanel').innerHTML = `<section class="card"><h2>重置 ${esc(user.name)} 的密码</h2><p class="notice">成功后该学生所有登录会话都会撤销。</p><form id="resetPasswordForm">${field('新密码', 'password', '', 'type="password" required minlength="8" maxlength="256" autocomplete="new-password"')}<div class="actions"><button class="primary">确认重置</button>${button('cancel-reset','取消')}</div></form></section>`;
      $('resetPanel').querySelector('input').focus();
    }
    if (name === 'cancel-reset') { S.resetId = ''; $('resetPanel').innerHTML = ''; }
    if (name === 'cancel-batch') { S.batch = null; $('batchPreview').innerHTML = ''; }
    if (name === 'create-batch') {
      if (!S.batch?.length) throw new Error('请先预览批次');
      const batch = S.batch;
      S.batch = null;
      $('batchPreview').innerHTML = empty('批次已发送。若响应丢失，请先刷新学生列表核对，不要盲目重复创建。');
      const result = await api('/api/teacher/students', { students: batch });
      $('batchPreview').innerHTML = `<p>服务端报告已创建：${esc(typeof result.created === 'number' ? result.created : Array.isArray(result.created) ? result.created.length : '请刷新核对')}</p>${table(['失败学号','原因'], (result.errors || []).map((e) => [esc(e.studentNo),esc(e.error)]))}`;
      S.students = (await api('/api/teacher/students')).students || [];
      studentRows();
      message('批量处理完成；失败行请修正后单独提交，不要整批盲目重试');
    }
  }
  function hasDraft() {
    return Boolean(S.batch?.length) || ['createStudent', 'previewBatch', 'resetPasswordForm'].some((id) => {
      const form = $(id);
      return form && [...form.elements].some((el) => el.name && el.value !== el.defaultValue);
    });
  }
  function canLeave() {
    if (hasDraft() && !confirm('有未提交的学生录入草稿，确定丢弃？')) return false;
    S.batch = null; S.resetId = ''; return true;
  }
  window.addEventListener('beforeunload', (event) => { if (hasDraft()) { event.preventDefault(); event.returnValue = ''; } });
  document.addEventListener('input', (event) => { if (event.target.name === 'studentSearch') { S.search = event.target.value; studentRows(); } if (event.target.name === 'rows') { S.batch = null; if ($('batchPreview')) $('batchPreview').innerHTML = ''; } });
  document.addEventListener('change', async (event) => {
    const { name, value } = event.target;
    if (!['classFilter','setFilter'].includes(name) || state.working) return;
    if (state.route === 'students' && !canLeave()) { event.target.value = name === 'classFilter' ? S.className : S.setId; return; }
    S.ticket++;
    if (name === 'classFilter') S.className = value; else S.setId = value;
    await BQ.interact(async () => { if (state.route === 'students') { S.batch = null; S.resetId = ''; students(); } else if (state.route === 'cloze') await cloze(); else if (state.route === 'attempts') await attempts(); else await analysis(); });
  });
  window.Site = { home: 'stats', render, submit, action, reset() { S.students = []; S.sets = []; S.className = ''; S.setId = null; S.search = ''; S.batch = null; S.resetId = ''; S.ticket++; }, canLeave };
  BQ.boot();
})();
