(function () {
  'use strict';
  const { $, esc, state, api, option, select, badge, empty, time, date, percent, table, stats, image, message, navigate } = BQ;
  const S = { sets: [], banks: [], setId: '', bankId: '', libraryId: '', progress: null, quiz: null, starts: new Map(), index: 0, busy: false, scope: 'week', ticket: 0 };
  const current = () => S.sets.find((s) => s.id === S.setId);
  const button = (action, text, attrs = '') => `<button type="button" data-action="${action}" ${attrs}>${text}</button>`;
  const filteredSets = () => {
    const libs = S.banks.filter((b) => !S.bankId || b.id === S.bankId).flatMap((b) => b.libraries || []);
    return S.sets.filter((s) => (!S.bankId || s.bankId === S.bankId || libs.some((l) => l.id === s.libraryId)) && (!S.libraryId || s.libraryId === S.libraryId));
  };
  async function catalog() {
    const [sets, banks] = await Promise.all([api('/api/sets', undefined, true), api('/api/banks', undefined, true)]);
    S.sets = sets.sets || [];
    S.banks = banks.banks || [];
    if (!S.banks.some((b) => b.id === S.bankId)) S.bankId = '';
    if (!S.banks.filter((b) => !S.bankId || b.id === S.bankId).flatMap((b) => b.libraries || []).some((l) => l.id === S.libraryId)) S.libraryId = '';
    if (!filteredSets().some((s) => s.id === S.setId)) S.setId = filteredSets()[0]?.id || '';
  }
  function filters(extra = '') {
    const libs = S.banks.flatMap((b) => b.libraries || []).filter((l) => !S.bankId || (l.bank_id || l.bankId) === S.bankId || S.banks.find((b) => b.id === S.bankId)?.libraries?.some((x) => x.id === l.id));
    const sets = S.sets.filter((s) => (!S.bankId || s.bankId === S.bankId || libs.some((l) => l.id === s.libraryId)) && (!S.libraryId || s.libraryId === S.libraryId));
    return `<div class="toolbar">${select('题库', 'bankFilter', option('', '全部题库', S.bankId) + S.banks.map((b) => option(b.id, b.name, S.bankId)).join(''))}${select('题集库', 'libraryFilter', option('', '全部题集库', S.libraryId) + libs.map((l) => option(l.id, l.name, S.libraryId)).join(''))}${select('当前题集', 'setFilter', option('', '请选择题集', S.setId) + sets.map((s) => option(s.id, s.title, S.setId)).join(''))}${extra}${button('refresh', '刷新')}</div>`;
  }
  async function progress() {
    const ticket = ++S.ticket;
    const view = state.view;
    const setId = S.setId;
    S.progress = null;
    if (setId) {
      const data = await api('/api/me/progress?set=' + encodeURIComponent(setId));
      if (ticket !== S.ticket || view !== state.view || setId !== S.setId) return false;
      S.progress = data;
    }
    return ticket === S.ticket && view === state.view;
  }
  function homeHTML() {
    const set = current();
    const attempts = Object.values(S.progress?.attempts || {});
    const correct = attempts.filter((a) => a.correct).length;
    $('content').innerHTML = `<section class="card hero"><div><span class="eyebrow">LEARN / PRACTICE / GROW</span><h1>把高考生物题，闯成你的战绩</h1><p>从考点出发，循序练习。答案由服务器判定，进度随账号保存。</p>${badge('即时解析')}${badge('账号学情')}${badge('首答锁定')}${set ? `<div class="actions">${button('start-ranked', '开始整卷排名训练', 'class="primary"')}${button('start-practice', '自由练习 · 不上榜')}</div>` : ''}</div><div class="orb" aria-hidden="true">β</div></section>${filters()}${set ? `<div class="page-head"><div><h2>${esc(set.title)}</h2><p>${esc(set.subtitle || '专注本次练习，积累每一步进步。')}</p></div>${badge(`${set.questionCount || 0} 题 · 卷面 ${set.totalScore || 0} 分`)}</div><p class="score-note">卷面分按答对题目分值累计；积分可能包含连击加成。只有完整题集排名训练参与榜单，关卡和自由练习不上榜。</p>${stats([['已答题目', attempts.length], ['已答正确率', attempts.length ? percent(correct / attempts.length) : '—'], ['题集最高积分', typeof S.progress?.best === 'number' ? S.progress.best : S.progress?.best?.score ?? '—'], ['参考时长', time(set.durationSec)]])}<div class="page-head"><div><h2>关卡地图</h2><p>每关按题集范围练习，答题进度会保留在账号学情中。</p></div></div><div class="grid">${(set.levels || []).map((l, i) => { const done = attempts.filter((a) => a.level === l.id).length; const p = Math.min(100, Math.round(done / Math.max(1, l.count) * 100)); return `<article class="card"><span class="eyebrow">LEVEL ${String(i + 1).padStart(2, '0')}</span><h3>${esc(l.id)}</h3><p class="muted">第 ${esc(l.from)}—${esc(l.to)} 题 · ${esc(l.count)} 题</p><div class="progress" role="progressbar" aria-label="${esc(l.id)}完成进度" aria-valuemin="0" aria-valuemax="${esc(l.count)}" aria-valuenow="${Math.min(done,l.count)}"><span style="width:${p}%"></span></div><p class="muted">已答 ${done} / ${esc(l.count)}</p>${button('start-level', '进入关卡 →', `data-level="${esc(l.id)}"`)}</article>`; }).join('') || empty('本题集未划分关卡，可使用整卷练习。')}</div>` : empty('暂无可用题集，请选择其他筛选或等待编辑发布。')}`;
  }
  function historyHTML() {
    const history = S.progress?.history || [];
    const attempts = Object.entries(S.progress?.attempts || {});
    $('content').innerHTML = `<div class="page-head"><div><span class="eyebrow">MY LEARNING</span><h1>我的学情</h1><p>按所选题集查看服务端保存的最近作答与练习历史，不认领旧设备成绩。</p></div></div>${filters()}${stats([['已保存练习', history.length], ['已答题目', attempts.length], ['最近答对', attempts.filter(([,a]) => a.correct).length], ['待巩固题目', attempts.filter(([,a]) => !a.correct).length]])}<section class="card"><h2>练习历史</h2>${table(['题集', '时间', '模式 / 关卡', '卷面分 / 积分', '答对', '用时'], history.map((h) => [esc(h.title || h.setId), esc(date(h.createdAt)), esc(`${h.mode === 'ranked' && !h.level ? '排名' : '练习'} ${h.level || ''}`), `${esc(h.baseScore)} / ${esc(h.score)}`, `${esc(h.correct)} / ${esc(h.total)}`, esc(time(h.durationSec))]))}</section><section class="card"><h2>逐题最近作答</h2>${table(['题目 ID', '关卡', '选择', '结果', '时间'], attempts.map(([id,a]) => [esc(id), esc(a.level || '整卷'), esc(a.selected || '—'), badge(a.correct ? '正确' : '待巩固'), esc(date(a.at))]))}<p class="muted">历史接口未提供完整题干快照回看，详细解析可在本次交卷结果查看。</p></section>`;
  }
  async function board() {
    $('content').innerHTML = `<div class="page-head"><div><span class="eyebrow">LEADERBOARD</span><h1>练习排行榜</h1><p>只有完整题集的排名训练上榜。学号只展示服务端返回的脱敏值。</p></div></div>${filters(select('榜单范围', 'scopeFilter', option('week', '当前题集榜', S.scope) + option('total', '累计榜', S.scope)))}<div id="boardRows">${empty('正在加载榜单…')}</div>`;
    if (S.scope === 'week' && !S.setId) { $('boardRows').innerHTML = empty('请先选择题集'); return; }
    const ticket = ++S.ticket;
    const data = await api('/api/board?scope=' + S.scope + (S.scope === 'week' ? '&set=' + encodeURIComponent(S.setId) : ''));
    if (ticket !== S.ticket || state.route !== 'board') return;
    $('boardRows').innerHTML = table(['排名', '姓名', '班级', '脱敏学号', '积分', '答对 / 总题数'], (data.rows || []).map((r) => [esc(r.rank), `${esc(r.name)}${r.isMe ? badge('我') : ''}`, esc(r.className), esc(r.studentNo || '不公开'), esc(r.score), `${esc(r.correct)} / ${esc(r.total)}`]));
  }
  async function render(route) {
    const view = state.view;
    if (route === 'cloze') return clozeCatalog();
    if (route === 'quiz' && S.quiz) return renderQuiz();
    if (route === 'result' && S.quiz?.result) return renderResult();
    await catalog();
    if (view !== state.view) return;
    if (route === 'board') return board();
    $('content').innerHTML = `<div class="page-head"><h1>${route === 'history' ? '我的学情' : '练习中心'}</h1></div>${filters()}${empty('正在读取账号进度…')}`;
    if (!await progress()) return;
    if (route === 'history') historyHTML(); else homeHTML();
    if (S.quiz?.result) $('content').insertAdjacentHTML('afterbegin', `<div class="notice">本标签页保留了最近一次交卷解析。${button('show-result', '回看本次结果')}</div>`);
  }
  async function start(mode, level = '') {
    if (!S.setId) throw new Error('请先选择题集');
    if (S.busy) return;
    if (S.quiz && !S.quiz.result) { BQ.setRoute('quiz'); renderQuiz(); return; }
    const setId = S.setId;
    const scope = JSON.stringify([setId, level, mode]);
    const requestId = S.starts.get(scope) || crypto.randomUUID();
    S.starts.set(scope, requestId);
    S.busy = true;
    try {
      const data = await api('/api/practice/start', { setId, level, mode, requestId });
      if (!data.sessionId || !Array.isArray(data.questions) || !data.questions.length) throw new Error('练习会话响应无效或没有题目');
      S.quiz = { ...data, setId, mode, level, checks: {}, pending: {}, started: Date.now(), result: null };
      S.starts.delete(scope);
      S.index = 0;
      BQ.setRoute('quiz');
      renderQuiz();
      message('练习已开始，首答由服务端锁定。请勿刷新页面。');
    } finally { S.busy = false; }
  }
  function renderQuiz() {
    const qz = S.quiz;
    if (!qz) return;
    const q = qz.questions[S.index];
    const check = qz.checks[q.id];
    const locked = Boolean(check) || Boolean(qz.pending[q.id]);
    $('content').innerHTML = `<div class="page-head"><div><span class="eyebrow">${qz.level ? 'LEVEL PRACTICE' : qz.mode === 'ranked' ? 'RANKED PRACTICE' : 'FREE PRACTICE'}</span><h1>${esc(qz.set?.title || current()?.title || '练习')}</h1><p>${esc(qz.level || '完整题集')} · 已答 ${Object.keys(qz.checks).length} / ${qz.questions.length}</p></div>${badge(qz.mode === 'ranked' && !qz.level ? '排名模式' : '不上榜')}</div><div class="quiz-layout"><section class="card" aria-label="当前题目"><div class="toolbar">${badge(`第 ${q.number ?? S.index + 1} 题`)}${badge(q.source || '单选题')}${badge(`卷面分 ${q.score ?? '—'}`)}</div><div class="question-text">${esc(q.stem)}</div>${image(q.image)}${['A','B','C','D'].map((a) => `<button class="answer-option ${check?.correctAnswer === a ? 'correct' : check?.userAnswer === a && !check.isCorrect ? 'wrong' : ''}" data-action="answer" data-answer="${a}" ${locked ? 'disabled' : ''} aria-pressed="${check?.userAnswer === a || qz.pending[q.id] === a ? 'true' : 'false'}"><strong>${a}</strong><span>${esc(q.options?.[a] || '')}</span></button>`).join('')}${check ? `<div class="feedback" role="status" aria-live="polite"><h3>${check.isCorrect ? '回答正确' : '继续巩固'} · 正确答案 ${esc(check.correctAnswer)}</h3><p>你的选择：${esc(check.userAnswer)} · 本题积分 ${esc(check.score)} · 当前积分 ${esc(check.currentScore)} · 连击 ${esc(check.combo)}</p><p>${esc(check.explanation || '暂无解析')}</p>${(check.knowledge || []).map(badge).join('')}</div>` : qz.pending[q.id] ? `<div class="notice" role="status" aria-live="polite">上次判题响应未确认，首次选择 ${esc(qz.pending[q.id])} 已锁定。请重试同一请求，服务端不会重复计分。${button('retry-answer', '重试判题')}</div>` : '<p class="muted">选择后即提交首答，不可更改。</p>'}<div class="actions">${button('previous', '上一题', S.index === 0 ? 'disabled' : '')}${button('next', '下一题', S.index === qz.questions.length - 1 ? 'disabled' : '')}</div></section><aside class="card"><h3>答题卡</h3><p class="muted">已答表示服务器已确认判题；红色为答错，当前题有紫色边框。</p><div class="question-map">${qz.questions.map((v,i) => button('jump', String(v.number ?? i + 1), `data-index="${i}" class="${i === S.index ? 'active' : ''} ${qz.checks[v.id] ? qz.checks[v.id].isCorrect ? 'done' : 'wrong' : ''}" aria-current="${i === S.index ? 'step' : 'false'}" aria-label="第 ${v.number ?? i + 1} 题${qz.checks[v.id] ? qz.checks[v.id].isCorrect ? '，已答正确' : '，已答错误' : '，未答'}"`)).join('')}</div><p class="muted">参考时长 ${esc(time(qz.set?.durationSec))}<br>成绩由服务器计算。</p><div class="actions">${button('submit-quiz', '提交并查看结果', 'class="primary"')}</div><p class="muted">离开页面前请交卷；刷新后本页面无法恢复会话。</p></aside></div>`;
  }
  async function answer(value) {
    const quiz = S.quiz;
    const question = quiz.questions[S.index];
    if (S.busy || quiz.checks[question.id]) return;
    const selected = quiz.pending[question.id] || value;
    quiz.pending[question.id] = selected;
    S.busy = true;
    renderQuiz();
    try {
      const data = await api('/api/check', { sessionId: quiz.sessionId, qid: question.id, answer: selected });
      if (data.qid !== question.id || !['A','B','C','D'].includes(data.correctAnswer)) throw new Error('判题响应不符合契约，请重试');
      quiz.checks[question.id] = data;
      delete quiz.pending[question.id];
      message('首答已保存');
    } finally { S.busy = false; if (S.quiz) renderQuiz(); }
  }
  async function finish() {
    if (S.busy) return;
    const quiz = S.quiz;
    if (Object.keys(quiz.pending).length) throw new Error('有未确认的判题请求，请先重试确认后交卷');
    const left = quiz.questions.length - Object.keys(quiz.checks).length;
    if (left && !confirm(`还有 ${left} 题未作答，确定交卷？未作答按服务端规则计算。`)) return;
    S.busy = true;
    try {
      const result = await api('/api/submit', { sessionId: quiz.sessionId });
      if (result.sessionId !== quiz.sessionId || !Array.isArray(result.detail)) throw new Error('交卷响应不符合契约，请重试同一会话');
      quiz.result = result;
      BQ.setRoute('result');
      renderResult();
      message('交卷成功');
    } finally { S.busy = false; }
  }
  function renderResult() {
    const quiz = S.quiz;
    const result = quiz.result;
    $('content').innerHTML = `<section class="card hero result-hero"><div><span class="eyebrow">PRACTICE COMPLETE</span><h1>🎉 闯关完成！</h1><p>${result.ranked ? '服务端确认：本次成绩参与排名。' : '本次练习不上榜，历史已由服务端保存。'}</p></div><div><div class="result-score">${esc(result.score)}</div><span>本次积分（含连击加成）</span></div><p>卷面分为答对题目分值之和；积分含连击加成，两者均以服务端计分为准。</p></section>${stats([['卷面得分', result.baseScore], ['正确 / 总数', `${result.correct} / ${result.total}`], ['正确率', percent(result.accuracy)], ['用时', time(result.durationSec)]])}<section class="card"><h2>逐题复盘</h2><p class="muted">最长连击 ${esc(result.comboMax)} · 答案与计分来自本次服务端快照。</p>${result.detail.map((d) => { const q = quiz.questions.find((v) => v.id === d.qid); return `<details class="review"><summary>第 ${esc(d.number)} 题 · ${d.isCorrect ? '正确' : '待巩固'} · 你的选择 ${esc(d.userAnswer || '未答')} / 答案 ${esc(d.correctAnswer)}</summary><div class="question-text">${esc(q?.stem || d.qid)}</div>${image(q?.image)}${['A','B','C','D'].map((a) => `<div class="answer-option ${d.correctAnswer === a ? 'correct' : d.userAnswer === a ? 'wrong' : ''}"><strong>${a}</strong><span>${esc(q?.options?.[a] || '')}</span></div>`).join('')}<p>${esc(d.explanation || '暂无解析')}</p>${(d.knowledge || []).map(badge).join('')}<p>卷面分 ${esc(d.baseScore)} / 积分 ${esc(d.score)}</p></details>`; }).join('')}<div class="actions">${button('again', '再练一次 · 不上榜', 'class="primary"')}${button('go-history', '查看我的学情')}${button('go-home', '返回练习中心')}</div></section>`;
  }
  let round = null;
  const clozePending = () => round && !round.result;

  async function clozeCatalog() {
    $('content').innerHTML = empty('正在加载教材…');
    let lessons;
    try {
      ({ lessons } = await api('/api/cloze'));
    } catch (error) {
      if (state.route === 'cloze') $('content').innerHTML = button('cloze-list', '重新加载教材');
      throw error;
    }
    const books = new Map();
    for (const lesson of lessons) {
      const book = lesson.book || '';
      const chapter = lesson.chapter || '';
      if (!books.has(book)) books.set(book, new Map());
      const chapters = books.get(book);
      if (!chapters.has(chapter)) chapters.set(chapter, []);
      chapters.get(chapter).push(lesson);
    }
    const active = lessons.find(l => l.id === lastLesson) || lessons[0];
    const directory = Array.from(books, ([book, chapters]) => `
      <details class="card cloze-book" ${book === (active.book || '') ? 'open' : ''}>
        <summary>${esc(book || '未分类教材')} <small class="muted">${chapters.size} 章</small></summary>
        ${Array.from(chapters, ([chapter, sections]) => `
          <details class="cloze-chapter" ${sections.includes(active) ? 'open' : ''}>
            <summary>${esc(chapter || '未分类章节')} <small class="muted">${sections.length} 节</small></summary>
            ${sections.map(l => `<div class="cloze-section"><div>${esc(l.title)} <small class="muted">${esc(l.count)} 空</small></div>${button('cloze-open', '开始练习', `class="primary" data-id="${esc(l.id)}"`)}</div>`).join('')}
          </details>`).join('')}
      </details>`).join('');
    $('content').innerHTML = `<div class="page-head"><div><span class="eyebrow">CLOZE PRACTICE</span><h1>教材填空</h1><p>点击空格选词，答错可以重选。全部填对后自动提交，每空只计首次选择。</p></div></div>
      <div class="cloze">${directory || empty('暂无教材填空练习')}</div>`;
  }
  function shuffled(items) {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
  function clozeChoices({ answer, preferred, others }) {
    const choices = new Map([[String(answer.id), answer]]);
    for (const pool of [preferred, others]) {
      for (const word of shuffled(pool)) {
        const id = String(word.id);
        if (!choices.has(id)) choices.set(id, word);
        if (choices.size === 4) return shuffled(choices.values());
      }
    }
    return shuffled(choices.values());
  }
  let lastLesson;
  function startCloze(lesson) {
    lastLesson = lesson.id;
    if (!lesson.blanks.length) throw new Error('本课暂无填空');
    round = {
      lesson, requestId: crypto.randomUUID(), index: 0,
      slots: lesson.blanks.map((blank) => ({ choices: clozeChoices(blank), wrong: new Set(), done: false }))
    };
    message('');
    renderCloze();
  }
  function renderCloze() {
    const { lesson, slots, index, result, error } = round;
    const slot = slots[index];
    const done = slots.filter((s) => s.done).length;
    const text = esc(lesson.text).replace(/\{\{(\d+)\}\}/g, (marker, n) => {
      const i = Number(n) - 1;
      if (!slots[i]) return marker;
      if (slots[i].done) return `<strong class="cloze-filled">${esc(lesson.blanks[i].answer.name)}</strong>`;
      return button('cloze-blank', n, `class="cloze-blank ${i === index ? 'active' : ''}" data-index="${i}" aria-label="第 ${n} 空" aria-pressed="${i === index}"`);
    });
    let panel = '<h2>全部填对，正在提交…</h2>';
    if (slot) {
      panel = `<h3>第 ${index + 1} 空 · 选择词条</h3><p class="${slot.wrong.size ? 'error' : 'muted'}">${slot.wrong.size ? '回答错误，请重新选择。' : '每空只计首次选择。'}</p>
        <div class="cloze-options">${slot.choices.map((word, i) => button('cloze-word', esc(word.name), `data-index="${i}" class="answer-option ${slot.wrong.has(i) ? 'wrong' : ''}" ${slot.wrong.has(i) ? 'disabled' : ''}`)).join('')}</div>`;
    } else if (result) {
      panel = `<h2>练习完成</h2><p>首次答对 ${esc(result.correct)} / ${esc(result.total)} 空</p>${button('cloze-again', '重新练习', 'class="primary"')}`;
    } else if (error) {
      panel = `<h3 class="error">提交失败</h3><p>${esc(error)}</p>${button('cloze-retry', '重试提交', 'class="primary"')}`;
    }
    $('content').innerHTML = `<section class="cloze"><div class="page-head"><div><span class="eyebrow">教材填空</span><h1>${esc(lesson.title)}</h1>${badge(`已填 ${done} / ${slots.length}`)}</div>${button('cloze-list', '返回教材目录')}</div>
      <div class="cloze-layout"><article class="card cloze-text">${text}</article><aside class="card cloze-panel" role="status">${panel}</aside></div></section>`;
    const target = $('content').querySelector(slot ? '.cloze-blank.active' : '.cloze-panel');
    target?.scrollIntoView({ block: 'center' });
  }
  async function submitCloze() {
    const currentRound = round;
    const { lesson, requestId, slots } = currentRound;
    currentRound.error = '';
    renderCloze();
    try {
      const result = await api('/api/cloze/submit', {
        lessonId: lesson.id, revision: lesson.revision, requestId, answers: slots.map((s) => s.first)
      });
      if (!Number.isInteger(result.correct) || result.total !== slots.length) throw new Error('成绩响应无效，请重试');
      currentRound.result = result;
    } catch (error) {
      currentRound.error = error.message;
    }
    if (round === currentRound) renderCloze();
  }
  async function clozeAction(name, data) {
    if (state.route !== 'cloze') return;
    if (name === 'cloze-list') return navigate('cloze');
    if (name === 'cloze-open') return startCloze(await api('/api/cloze/' + encodeURIComponent(data.id)));
    if (name === 'cloze-again') return startCloze(round.lesson);
    if (name === 'cloze-retry') return submitCloze();
    const i = Number(data.index);
    if (name === 'cloze-blank') round.index = i;
    if (name === 'cloze-word') {
      const { slots, index, lesson } = round;
      const slot = slots[index];
      const id = String(slot.choices[i].id);
      slot.first ??= id;
      if (id !== String(lesson.blanks[index].answer.id)) {
        slot.wrong.add(i);
      } else {
        slot.done = true;
        round.index = slots.findIndex((s, j) => j > index && !s.done);
        if (round.index < 0) round.index = slots.findIndex((s) => !s.done);
        if (round.index < 0) return submitCloze();
      }
    }
    renderCloze();
  }
  function canLeave(route) {
    if (round) {
      if (clozePending() && !confirm('本轮填空尚未提交成功，离开将丢失作答，确定离开？')) return false;
      if (route !== 'logout') round = null;
    }
    if (!S.quiz || S.quiz.result || route === 'quiz') return true;
    message('当前练习尚未交卷，请先提交；如要退出，请确认后结束当前会话。', true);
    if (route !== 'logout') return false;
    return confirm('当前练习尚未交卷，退出后本页面无法恢复会话，仍要退出？');
  }
  async function action(name, node) {
    if (name.startsWith('cloze-')) return clozeAction(name, node.dataset);
    if (name === 'refresh') return navigate(state.route);
    if (name === 'start-ranked') return start('ranked');
    if (name === 'start-practice') return start('practice');
    if (name === 'start-level') return start('practice', node.dataset.level);
    if (name === 'answer') return answer(node.dataset.answer);
    if (name === 'retry-answer') return answer();
    if (S.busy) return;
    if (name === 'previous') S.index--;
    if (name === 'next') S.index++;
    if (name === 'jump') S.index = Number(node.dataset.index);
    if (['previous','next','jump'].includes(name)) return renderQuiz();
    if (name === 'submit-quiz') return finish();
    if (name === 'again') { S.setId = S.quiz.setId; return start('practice', S.quiz.level); }
    if (name === 'show-result') return navigate('result');
    if (name === 'go-home') return navigate('home');
    if (name === 'go-history') return navigate('history');
  }
  document.addEventListener('change', async (event) => {
    const { name, value } = event.target;
    if (!['bankFilter','libraryFilter','setFilter','scopeFilter'].includes(name) || state.working) return;
    if (name === 'bankFilter') { S.bankId = value; S.libraryId = ''; S.setId = ''; }
    if (name === 'libraryFilter') { S.libraryId = value; S.setId = ''; }
    if (name === 'setFilter') S.setId = value;
    if (name === 'scopeFilter') S.scope = value;
    if (name === 'bankFilter' || name === 'libraryFilter') S.setId = filteredSets()[0]?.id || '';
    S.ticket++;
    await BQ.interact(async () => { if (state.route === 'board') await board(); else if (await progress()) { if (state.route === 'history') historyHTML(); else homeHTML(); } });
  });
  window.addEventListener('beforeunload', (event) => { if (clozePending() || (S.quiz && !S.quiz.result)) { event.preventDefault(); event.returnValue = ''; } });
  window.Site = { home: 'home', render, action, canLeave, reset() { round = null; S.quiz = null; S.starts.clear(); S.progress = null; S.sets = []; S.banks = []; S.setId = ''; S.bankId = ''; S.libraryId = ''; S.scope = 'week'; S.ticket++; S.busy = false; } };
  BQ.boot();
})();
