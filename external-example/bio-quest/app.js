/* 生物闯关 · 前端应用 */
(function () {
  'use strict';

  const CFG = window.BIO_QUEST_CONFIG;
  const STORE = {
    profile: 'bq_profile',
    attempts: (week) => `bq_attempts_${week}`,
    submitted: (week) => `bq_submitted_${week}`,
  };

  let cloud = null;
  let cloudReady = false;
  let weeks = [];
  let activeWeekKey = CFG.defaultWeek;
  let filterLevel = null;
  let quizQueue = [];
  let quizIndex = 0;
  let quiz = null;
  let boardScope = 'week';
  let teacherUnlocked = false;
  let parsedDraft = null;

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const el = (id) => document.getElementById(id);

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage full */ }
  }
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(message) {
    const node = el('toast');
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove('show'), 2600);
  }
  function uid() {
    return (crypto && crypto.randomUUID) ? crypto.randomUUID() : 'd-' + Math.random().toString(36).slice(2) + Date.now();
  }
  function formatTime(seconds) {
    const s = Math.max(0, Math.round(seconds));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function getProfile() {
    return readJSON(STORE.profile, null);
  }
  function setProfile(name, className) {
    const profile = { name: name.trim().slice(0, 20), className: className.trim().slice(0, 30), deviceId: uid() };
    writeJSON(STORE.profile, profile);
    updateUserChip();
    return profile;
  }
  function updateUserChip() {
    const profile = getProfile();
    el('profileBtn').innerHTML = profile
      ? `<span class="dot"></span>${escapeHtml(profile.name)} · ${escapeHtml(profile.className)}`
      : '<span class="dot" style="background:#c8ccdb"></span>游客';
  }

  /* -------------------- Cloud -------------------- */
  function initCloud() {
    if (!window.WorkBuddyCloud || !CFG.cloud.endpoint || !CFG.cloud.publishableKey) {
      el('cloudStatus').textContent = '云端连接不可用：仅本地练习可用';
      return false;
    }
    try {
      cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
        endpoint: CFG.cloud.endpoint,
        oauthRelayBaseUrl: CFG.cloud.oauthRelayBaseUrl,
        publishableKey: CFG.cloud.publishableKey,
      });
      cloudReady = true;
      el('cloudStatus').textContent = '云端已连接';
      return true;
    } catch (error) {
      el('cloudStatus').textContent = '云端初始化失败：' + (error && error.message || '未知错误');
      return false;
    }
  }

  async function loadWeeks() {
    let local = null;
    try {
      const response = await fetch('data/week01.json');
      if (response.ok) local = await response.json();
    } catch (e) { /* ignore */ }

    if (cloudReady) {
      try {
        const { data, error } = await cloud.database.from('weekly_sets').select('*').eq('published', true).order('week_key');
        if (error) throw error;
        if (data && data.length) {
          weeks = data.map((row) => ({
            weekKey: row.week_key,
            title: row.title,
            subtitle: row.subtitle || '',
            questions: row.questions,
            levels: row.levels || buildLevels(row.questions.length),
          }));
        } else if (local) {
          weeks = [local];
          // Seed the initial week into the cloud once so all devices share the same source.
          cloud.database.from('weekly_sets').insert({
            week_key: local.weekKey,
            title: local.title,
            subtitle: local.subtitle,
            questions: local.questions,
            levels: local.levels || buildLevels(local.questions.length),
            published: true,
          }).select().then(({ error: seedError }) => {
            if (seedError) el('cloudStatus').textContent = '云端题库写入失败：' + seedError.message;
          });
        }
      } catch (error) {
        el('cloudStatus').textContent = '云端题库读取失败：' + (error.message || '未知错误');
        if (local && !weeks.length) weeks = [local];
      }
    } else if (local) {
      weeks = [local];
    }
    if (!weeks.length && local) weeks = [local];
    if (!weeks.some((w) => w.weekKey === activeWeekKey)) activeWeekKey = weeks[0] ? weeks[0].weekKey : null;
  }

  function getActiveWeek() {
    return weeks.find((w) => w.weekKey === activeWeekKey) || weeks[0] || null;
  }

  function buildLevels(total) {
    const names = [
      ['细胞基础营', '结构与功能 · 实验方法', 'cell'],
      ['代谢能量站', '膜 · ATP · 色素', 'energy'],
      ['遗传密码塔', '分裂 · 遗传 · 分化', 'dna'],
      ['稳态免疫殿', '调节 · 免疫 · 耐药', 'shield'],
      ['生态平衡谷', '群落 · 循环 · 足迹', 'leaf'],
      ['生物工坊', '细胞工程 · 基因工程', 'flask'],
    ];
    const groups = Math.min(6, Math.max(1, Math.ceil(total / 5)));
    const per = Math.ceil(total / groups);
    return Array.from({ length: groups }, (_, i) => ({
      id: 'L' + (i + 1),
      title: names[i][0],
      subtitle: names[i][1],
      icon: names[i][2],
      range: [i * per + 1, Math.min(total, (i + 1) * per)],
    }));
  }

  /* -------------------- Navigation -------------------- */
  function showPage(page) {
    ['home', 'levels', 'quiz', 'result', 'board', 'teacher'].forEach((name) => {
      const section = el('page-' + name);
      if (section) section.classList.toggle('hidden', name !== page);
    });
    $$('.nav-btn').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderWeekTabs() {
    const container = el('weekTabs');
    container.innerHTML = weeks.map((week) =>
      `<button class="week-tab ${week.weekKey === activeWeekKey ? 'active' : ''}" data-week="${escapeHtml(week.weekKey)}">${escapeHtml(week.title)}</button>`
    ).join('');
    container.querySelectorAll('[data-week]').forEach((button) => button.addEventListener('click', () => {
      activeWeekKey = button.dataset.week;
      filterLevel = null;
      renderHome();
    }));
  }

  /* -------------------- Home -------------------- */
  function renderHome() {
    const week = getActiveWeek();
    if (!week) {
      el('mainContent').innerHTML = '<div class="loading">题库加载中，请稍候…</div>';
      return;
    }
    el('mainContent').classList.remove('hidden');
    showPage('home');
    renderWeekTabs();

    const attempts = readJSON(STORE.attempts(week.weekKey), {});
    const answered = Object.keys(attempts).length;
    const correct = Object.values(attempts).filter((a) => a.correct).length;
    const myScore = Object.values(attempts).reduce((sum, a) => sum + (a.points || 0), 0);

    el('statWeek').textContent = week.questions.length;
    el('statLevels').textContent = (week.levels || buildLevels(week.questions.length)).length;
    el('statScore').textContent = myScore;
    el('statCorrect').innerHTML = `${correct}<small> / ${answered} 已答</small>`;
    el('heroWeek').textContent = week.title;
    el('heroSub').textContent = week.subtitle || '高考真题 / 模拟题精选 · 难度系数 0.75 以上';
    renderLevelsPreview(week, attempts);
  }

  function renderLevelsPreview(week, attempts) {
    const levels = week.levels || buildLevels(week.questions.length);
    const colors = [
      ['#ecebff', '#5a5bd6'], ['#e6f7f1', '#0ca678'], ['#fff0e6', '#e08a2e'],
      ['#e9f0ff', '#4263c7'], ['#eaf8e8', '#2f9e44'], ['#f6ebff', '#8b46c9'],
    ];
    const icons = { cell: '🧫', energy: '⚡', dna: '🧬', shield: '🛡️', leaf: '🌿', flask: '🧪' };
    el('levelGrid').innerHTML = levels.map((level, index) => {
      const total = level.range[1] - level.range[0] + 1;
      let done = 0;
      let ok = 0;
      for (let n = level.range[0]; n <= level.range[1]; n++) {
        const question = week.questions.find((q) => q.number === n);
        if (question && attempts[question.id]) {
          done++;
          if (attempts[question.id].correct) ok++;
        }
      }
      const percent = Math.round((done / total) * 100);
      return `<article class="level-card" data-level="${escapeHtml(level.id)}">
        <span class="level-badge ${done === total ? 'done' : ''}">${done === total ? '已通关' : done + '/' + total}</span>
        <div class="level-icon" style="background:${colors[index % colors.length][0]}">${icons[level.icon] || '📘'}</div>
        <h3>${escapeHtml(level.title)}</h3>
        <div class="sub">${escapeHtml(level.subtitle)} · 第 ${level.range[0]}—${level.range[1]} 题</div>
        <div class="progress"><span style="width:${percent}%;background:${colors[index % colors.length][1]}"></span></div>
        <div class="level-meta"><span>答对 ${ok} 题</span><span>${percent}%</span></div>
      </article>`;
    }).join('');
    el('levelGrid').querySelectorAll('[data-level]').forEach((card) => card.addEventListener('click', () => {
      filterLevel = card.dataset.level;
      startQuiz();
    }));
  }

  /* -------------------- Quiz -------------------- */
  function startQuiz(practiceOnly) {
    const week = getActiveWeek();
    if (!week) return;
    if (!getProfile() && !practiceOnly) {
      openProfileModal(() => startQuiz(false));
      return;
    }
    const attempts = readJSON(STORE.attempts(week.weekKey), {});
    let questions = week.questions.slice();
    if (filterLevel) {
      const level = (week.levels || []).find((l) => l.id === filterLevel);
      if (level) questions = questions.filter((q) => q.number >= level.range[0] && q.number <= level.range[1]);
    }
    quizQueue = questions.map((q) => q.id);
    quizIndex = 0;
    quiz = {
      weekKey: week.weekKey,
      answers: {},
      score: 0,
      combo: 0,
      comboMax: 0,
      startedAt: Date.now(),
      practiceOnly: !!practiceOnly,
      pristine: questions.every((q) => !attempts[q.id]),
    };
    renderQuiz();
  }

  function currentQuestion() {
    const week = getActiveWeek();
    const id = quizQueue[quizIndex];
    return week.questions.find((q) => q.id === id);
  }

  function pointsFor(question) {
    const difficulty = Number(question.difficulty) || 0.85;
    return Math.round(10 + (1 - difficulty) * 20);
  }

  function renderQuiz() {
    const week = getActiveWeek();
    const question = currentQuestion();
    if (!question) return finishQuiz();
    showPage('quiz');
    const attempts = readJSON(STORE.attempts(week.weekKey), {});
    const record = quiz.answers[question.id] || attempts[question.id];
    const answered = !!record;
    const level = (week.levels || []).find((l) => question.number >= l.range[0] && question.number <= l.range[1]);
    const source = question.source || '未知来源';
    const imageHtml = question.image
      ? `<img class="q-image" src="${escapeHtml(question.image)}" alt="题图">` : '';
    const options = ['A', 'B', 'C', 'D'].map((letter) => {
      let cls = 'option';
      if (answered) {
        if (letter === question.answer) cls += ' correct';
        else if (letter === record.selected) cls += ' wrong';
      } else if (record && record.selected === letter) cls += ' selected';
      return `<button class="${cls}" data-option="${letter}" ${answered ? 'disabled' : ''}>
        <span class="letter">${letter}</span><span>${escapeHtml(question.options[letter] || '')}</span>
      </button>`;
    }).join('');

    let feedbackHtml = '';
    if (answered) {
      const ok = record.correct;
      feedbackHtml = `<div class="feedback ${ok ? 'ok' : 'no'}">
        <h4>${ok ? '✅ 答对了！' : `❌ 答错了，正确答案是 ${question.answer}`}</h4>
        <div>${escapeHtml(question.explanation || '本题解析待补充。')}</div>
        ${(question.knowledge || []).length ? `<div class="knowledge-tags">${question.knowledge.map((k) => `<span>${escapeHtml(k)}</span>`).join('')}</div>` : ''}
      </div>`;
    }

    el('quizCard').innerHTML = `
      <div class="quiz-top">
        <div class="badges">
          <span class="badge source">${escapeHtml(source)}</span>
          <span class="badge diff">难度系数 ${question.difficulty}</span>
          ${level ? `<span class="badge">${escapeHtml(level.title)}</span>` : ''}
          ${quiz.combo > 1 ? `<span class="badge combo">🔥 ${quiz.combo} 连击</span>` : ''}
        </div>
        <span class="q-number">${quizIndex + 1} / ${quizQueue.length}</span>
      </div>
      <div class="stem">${escapeHtml(question.stem)}</div>
      ${imageHtml}
      <div class="options">${options}</div>
      ${feedbackHtml}
      <div class="quiz-actions">
        ${quizIndex > 0 ? '<button class="btn btn-ghost btn-small" id="prevBtn">上一题</button>' : ''}
        <button class="btn btn-dark" id="nextBtn">${quizIndex === quizQueue.length - 1 ? '完成闯关' : '下一题 →'}</button>
      </div>`;

    el('quizCard').querySelectorAll('[data-option]').forEach((button) => button.addEventListener('click', () => answerQuestion(button.dataset.option)));
    if (el('prevBtn')) el('prevBtn').addEventListener('click', () => { quizIndex = Math.max(0, quizIndex - 1); renderQuiz(); });
    el('nextBtn').addEventListener('click', () => {
      if (quizIndex === quizQueue.length - 1) finishQuiz();
      else { quizIndex++; renderQuiz(); }
    });
    renderQuizSide();
  }

  function answerQuestion(letter) {
    const week = getActiveWeek();
    const question = currentQuestion();
    if (!question || quiz.answers[question.id]) return;
    const attempts = readJSON(STORE.attempts(week.weekKey), {});
    const correct = letter === question.answer;
    let points = 0;
    if (correct) {
      quiz.combo += 1;
      quiz.comboMax = Math.max(quiz.comboMax, quiz.combo);
      const comboBonus = Math.min(quiz.combo - 1, 5) * 2;
      if (quiz.pristine && !attempts[question.id]) {
        points = pointsFor(question) + comboBonus;
        quiz.score += points;
      }
    } else {
      quiz.combo = 0;
    }
    const record = { selected: letter, correct, points, at: Date.now() };
    quiz.answers[question.id] = record;
    if (!attempts[question.id]) {
      attempts[question.id] = record;
      writeJSON(STORE.attempts(week.weekKey), attempts);
    }
    renderQuiz();
  }

  function renderQuizSide() {
    const week = getActiveWeek();
    const attempts = readJSON(STORE.attempts(week.weekKey), {});
    const answeredCount = quizQueue.filter((id) => quiz.answers[id] || attempts[id]).length;
    const correctCount = quizQueue.filter((id) => (quiz.answers[id] || attempts[id] || {}).correct).length;
    const dots = quizQueue.map((id, index) => {
      const record = quiz.answers[id] || attempts[id] || {};
      const cls = record.correct ? 'ok' : (record.selected ? 'no' : (attempts[id] ? 'done' : ''));
      return `<span class="dot ${cls} ${index === quizIndex ? 'current' : ''}">${index + 1}</span>`;
    }).join('');
    el('quizSide').innerHTML = `
      <h4>本关战绩</h4>
      <div class="score-big">${quiz.score}<small> 分</small></div>
      <div class="side-line"><span>已作答</span><b>${answeredCount} / ${quizQueue.length}</b></div>
      <div class="side-line"><span>答对</span><b>${correctCount}</b></div>
      <div class="side-line"><span>当前连击</span><b>${quiz.combo}</b></div>
      <div class="side-line"><span>用时</span><b>${formatTime((Date.now() - quiz.startedAt) / 1000)}</b></div>
      <div class="dot-grid">${dots}</div>
      ${quiz.practiceOnly ? '<div class="notice" style="margin-top:14px">练习模式：本次成绩不计入排行榜。</div>' : ''}
      <button class="btn btn-ghost btn-small" style="width:100%;margin-top:14px" id="quitBtn">退出闯关</button>`;
    el('quitBtn').addEventListener('click', () => { filterLevel = null; renderHome(); });
  }

  async function finishQuiz() {
    const week = getActiveWeek();
    const total = quizQueue.length;
    const correct = quizQueue.filter((id) => (quiz.answers[id] || {}).correct).length;
    const duration = Math.round((Date.now() - quiz.startedAt) / 1000);
    const accuracy = total ? Math.round((correct / total) * 100) : 0;
    let rankText = '—';
    let submitted = false;

    if (!quiz.practiceOnly && getProfile() && quiz.pristine) {
      const submittedStore = readJSON(STORE.submitted(week.weekKey), {});
      const previous = submittedStore[getProfile().deviceId] || 0;
      if (quiz.score > previous) {
        const result = await submitScore(week, quiz.score, correct, total, quiz.comboMax, duration);
        if (result.ok) {
          submitted = true;
          submittedStore[getProfile().deviceId] = quiz.score;
          writeJSON(STORE.submitted(week.weekKey), submittedStore);
        }
      } else {
        rankText = '已有更高成绩，未重复提交';
      }
    }

    showPage('result');
    el('resultScore').textContent = quiz.score;
    el('resultTitle').textContent = accuracy >= 90 ? '🏆 完美通关！' : accuracy >= 70 ? '🎉 闯关成功！' : '💪 继续加油！';
    el('resultGrid').innerHTML = `
      <div class="result-box"><div class="v">${correct}/${total}</div><div class="l">答对题数</div></div>
      <div class="result-box"><div class="v">${accuracy}%</div><div class="l">正确率</div></div>
      <div class="result-box"><div class="v">${quiz.comboMax}</div><div class="l">最高连击</div></div>
      <div class="result-box"><div class="v">${formatTime(duration)}</div><div class="l">用时</div></div>`;
    el('resultNote').textContent = submitted
      ? '成绩已提交到云端排行榜。'
      : quiz.practiceOnly ? '练习模式成绩不计入排行榜。' : (rankText || '本次未提交排行榜（可能尚未填写昵称或云端不可用）。');
  }

  async function submitScore(week, score, correct, total, comboMax, duration) {
    if (!cloudReady) return { ok: false };
    const profile = getProfile();
    if (!profile) return { ok: false };
    try {
      const { error } = await cloud.database.from('leaderboard').insert({
        week_key: week.weekKey,
        player_name: profile.name,
        class_name: profile.className,
        score,
        correct,
        total,
        combo_max: comboMax,
        duration_sec: duration,
        device_id: profile.deviceId,
      }).select();
      if (error) throw error;
      return { ok: true };
    } catch (error) {
      toast('排行榜提交失败：' + (error.message || '网络错误'));
      return { ok: false };
    }
  }

  /* -------------------- Leaderboard -------------------- */
  async function loadBoard() {
    const tbody = el('boardBody');
    tbody.innerHTML = '<tr><td colspan="6" class="empty">排行榜加载中…</td></tr>';
    if (!cloudReady) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">云端未连接，暂时无法显示排行榜。</td></tr>';
      return;
    }
    try {
      const { data, error } = await cloud.database.from('leaderboard').select('*').limit(2000);
      if (error) throw error;
      const week = getActiveWeek();
      const profile = getProfile();
      const best = new Map();
      (data || []).forEach((row) => {
        const key = `${row.week_key}|${row.player_name}|${row.class_name}|${row.device_id}`;
        const existing = best.get(key);
        if (!existing || row.score > existing.score) best.set(key, row);
      });
      let rows = Array.from(best.values());
      if (boardScope === 'week') {
        rows = rows.filter((row) => row.week_key === (week && week.weekKey));
      } else {
        const totals = new Map();
        rows.forEach((row) => {
          const key = `${row.player_name}|${row.class_name}|${row.device_id}`;
          const item = totals.get(key) || { name: row.player_name, className: row.class_name, deviceId: row.device_id, score: 0, correct: 0 };
          item.score += row.score;
          item.correct += row.correct;
          totals.set(key, item);
        });
        rows = Array.from(totals.values()).map((item) => ({ ...item, week_key: '累计' }));
      }
      rows.sort((a, b) => b.score - a.score || a.duration_sec - b.duration_sec);
      rows = rows.slice(0, 100);
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty">还没有成绩，快来成为第一名吧！</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map((row, index) => {
        const isMe = profile && row.device_id === profile.deviceId;
        const rankClass = index < 3 ? 'top' + (index + 1) : '';
        return `<tr class="${isMe ? 'me' : ''}">
          <td class="rank ${rankClass}">${index + 1}</td>
          <td>${escapeHtml(row.name || row.player_name)}</td>
          <td>${escapeHtml(row.className || row.class_name)}</td>
          <td>${escapeHtml(row.week_key === '累计' ? '全部周测' : (weeks.find((w) => w.weekKey === row.week_key) || {}).title || row.week_key)}</td>
          <td><b>${row.score}</b></td>
          <td>${row.correct}/${row.total || '—'}</td>
        </tr>`;
      }).join('');
      el('boardWeekLabel').textContent = boardScope === 'week' ? ((week && week.title) || '本周') : '累计积分';
    } catch (error) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty">排行榜读取失败：${escapeHtml(error.message || '网络错误')}</td></tr>`;
    }
  }

  function renderBoard() {
    showPage('board');
    loadBoard();
  }

  /* -------------------- Profile modal -------------------- */
  function openProfileModal(callback) {
    const profile = getProfile();
    el('profileName').value = profile ? profile.name : '';
    el('profileClass').value = profile ? profile.className : '';
    el('profileModal').classList.remove('hidden');
    el('profileError').textContent = '';
    el('profileCallback').textContent = '';
    if (callback) el('profileCallback').textContent = '1';
    el('profileForm').onsubmit = (event) => {
      event.preventDefault();
      const name = el('profileName').value.trim();
      const className = el('profileClass').value.trim();
      if (!name || !className) {
        el('profileError').textContent = '请填写姓名和班级。';
        return;
      }
      if (!profile || profile.name !== name || profile.className !== className) {
        setProfile(name, className);
      }
      el('profileModal').classList.add('hidden');
      if (callback) callback();
    };
  }

  /* -------------------- Teacher console -------------------- */
  function openTeacherModal() {
    if (!teacherUnlocked) {
      el('teacherGate').classList.remove('hidden');
      el('teacherPanel').classList.add('hidden');
      return;
    }
    el('teacherGate').classList.add('hidden');
    el('teacherPanel').classList.remove('hidden');
  }

  async function parseDocx(file) {
    if (!window.JSZip) throw new Error('文档解析组件未加载，请检查网络。');
    const zip = await window.JSZip.loadAsync(file);
    const documentXml = await zip.file('word/document.xml').async('string');
    const relsXml = await zip.file('word/_rels/document.xml.rels').async('string');
    const xmlDoc = new DOMParser().parseFromString(documentXml, 'application/xml');
    const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
    const relMap = {};
    Array.from(relsDoc.getElementsByTagName('Relationship')).forEach((rel) => {
      relMap[rel.getAttribute('Id')] = rel.getAttribute('Target');
    });
    const paragraphs = Array.from(xmlDoc.getElementsByTagName('w:p'));
    const nodeText = (node) => Array.from(node.getElementsByTagName('w:t')).map((t) => t.textContent).join('');

    const answers = {};
    Array.from(xmlDoc.getElementsByTagName('w:tbl')).forEach((table) => {
      const rows = Array.from(table.getElementsByTagName('w:tr'));
      for (let i = 0; i + 1 < rows.length; i += 2) {
        const numberCells = Array.from(rows[i].getElementsByTagName('w:tc'));
        const answerCells = Array.from(rows[i + 1].getElementsByTagName('w:tc'));
        numberCells.forEach((cell, index) => {
          const n = nodeText(cell).trim();
          const a = (answerCells[index] ? nodeText(answerCells[index]).trim() : '').toUpperCase();
          if (/^\d+$/.test(n) && /^[A-D]$/.test(a)) answers[n] = a;
        });
      }
    });

    const questions = [];
    let current = null;
    for (const paragraph of paragraphs) {
      const text = nodeText(paragraph).trim();
      const blip = paragraph.getElementsByTagName('a:blip')[0];
      if (current && blip) {
        const target = relMap[blip.getAttribute('r:embed')];
        if (target) {
          const mediaName = 'word/' + target.replace(/^\//, '');
          const media = zip.file(mediaName);
          if (media) {
            const base64 = await media.async('base64');
            const mime = mediaName.endsWith('.png') ? 'image/png' : mediaName.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
            current.image = `data:${mime};base64,${base64}`;
          }
        }
      }
      if (!text) continue;
      const match = text.match(/^\s*(\d+)\s*[.．、]\s*\[([^\]]*)\]\s*(.*)$/);
      if (match) {
        const parts = match[2].split('·');
        const difficulty = /^0\.\d+$/.test(parts[parts.length - 1]) ? parts.pop() : '0.85';
        current = {
          id: `q${match[1]}`,
          number: Number(match[1]),
          stem: match[3].trim(),
          options: {},
          answer: answers[match[1]] || '',
          source: parts.join('·'),
          difficulty: Number(difficulty),
          image: '',
          knowledge: [],
          explanation: '',
        };
        questions.push(current);
        continue;
      }
      if (current && /^[A-D]\s*[．.、]/.test(text)) {
        const markers = Array.from(text.matchAll(/([A-D])\s*[．.、]/g));
        markers.forEach((marker, index) => {
          const start = marker.index + marker[0].length;
          const end = index + 1 < markers.length ? markers[index + 1].index : text.length;
          current.options[marker[1]] = text.slice(start, end).trim();
        });
      }
    }
    if (!questions.length) throw new Error('没有识别到题目，请确认文档格式与第01卷一致。');
    return questions;
  }

  function renderParsedPreview(questions) {
    el('parsedCount').textContent = `已识别 ${questions.length} 道选择题`;
    el('previewList').innerHTML = questions.map((question, index) => `
      <div class="preview-item">
        <b>${question.number}. ${escapeHtml(question.source)} · 答案 ${escapeHtml(question.answer)}</b>
        <p>${escapeHtml(question.stem.slice(0, 70))}${question.stem.length > 70 ? '…' : ''}</p>
        <div class="field" style="margin:6px 0">
          <label>知识点（用逗号分隔）</label>
          <input data-k="${index}" value="${escapeHtml((question.knowledge || []).join('，'))}" placeholder="例如：细胞分化，基因选择性表达">
        </div>
        <div class="field" style="margin:6px 0">
          <label>答案解析</label>
          <textarea data-e="${index}" placeholder="写下这道题的解析与易错点">${escapeHtml(question.explanation || '')}</textarea>
        </div>
      </div>`).join('');
  }

  function collectDraft() {
    parsedDraft.questions.forEach((question, index) => {
      const knowledgeInput = el('previewList').querySelector(`[data-k="${index}"]`);
      const explanationInput = el('previewList').querySelector(`[data-e="${index}"]`);
      question.knowledge = (knowledgeInput.value || '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
      question.explanation = (explanationInput.value || '').trim();
    });
  }

  /* -------------------- Events -------------------- */
  function bindEvents() {
    el('startBtn').addEventListener('click', () => { filterLevel = null; startQuiz(false); });
    el('practiceBtn').addEventListener('click', () => { filterLevel = null; startQuiz(true); });
    el('boardBtn').addEventListener('click', renderBoard);
    el('resetBtn').addEventListener('click', () => {
      const week = getActiveWeek();
      if (!week) return;
      if (!confirm('确定清空本周本地答题记录吗？排行榜成绩不会删除。')) return;
      localStorage.removeItem(STORE.attempts(week.weekKey));
      renderHome();
      toast('本地答题记录已清空');
    });
    $$('.nav-btn').forEach((button) => button.addEventListener('click', () => {
      const page = button.dataset.page;
      if (page === 'home') renderHome();
      else if (page === 'levels') { filterLevel = null; renderHome(); document.getElementById('levelGrid').scrollIntoView({ behavior: 'smooth' }); }
      else if (page === 'board') renderBoard();
      else if (page === 'teacher') openTeacherModal();
    }));
    el('profileBtn').addEventListener('click', () => openProfileModal());
    el('profileClose').addEventListener('click', () => el('profileModal').classList.add('hidden'));

    el('resultBack').addEventListener('click', () => { filterLevel = null; renderHome(); });
    el('resultBoard').addEventListener('click', renderBoard);
    el('resultAgain').addEventListener('click', () => startQuiz(true));

    el('boardWeek').addEventListener('click', () => { boardScope = 'week'; updateBoardTabs(); loadBoard(); });
    el('boardTotal').addEventListener('click', () => { boardScope = 'total'; updateBoardTabs(); loadBoard(); });

    el('teacherClose').addEventListener('click', () => el('teacherModal').classList.add('hidden'));
    el('teacherUnlock').addEventListener('click', () => {
      if (el('teacherCode').value === CFG.teacherCode) {
        teacherUnlocked = true;
        openTeacherModal();
      } else {
        el('teacherGateError').textContent = '口令不正确。';
      }
    });
    el('docxInput').addEventListener('change', async (event) => {
      const file = event.target.files[0];
      if (!file) return;
      el('teacherError').textContent = '';
      el('parsedCount').textContent = '正在解析文档…';
      try {
        parsedDraft = { questions: await parseDocx(file) };
        renderParsedPreview(parsedDraft.questions);
      } catch (error) {
        el('parsedCount').textContent = '解析失败';
        el('teacherError').textContent = error.message;
      }
    });
    el('publishWeek').addEventListener('click', async () => {
      el('teacherError').textContent = '';
      if (!parsedDraft || !parsedDraft.questions.length) {
        el('teacherError').textContent = '请先上传并解析文档。';
        return;
      }
      const weekKey = el('newWeekKey').value.trim();
      const title = el('newWeekTitle').value.trim();
      if (!/^week\d{2,}$/.test(weekKey) || !title) {
        el('teacherError').textContent = '请填写周次 key（如 week02）和标题。';
        return;
      }
      if (weeks.some((w) => w.weekKey === weekKey)) {
        el('teacherError').textContent = '该周次已存在，请换一个 key。';
        return;
      }
      collectDraft();
      const invalid = parsedDraft.questions.filter((q) => !q.answer || Object.keys(q.options).length !== 4);
      if (invalid.length) {
        el('teacherError').textContent = `有 ${invalid.length} 道题缺答案或缺选项，请检查源文档。`;
        return;
      }
      if (!cloudReady) {
        el('teacherError').textContent = '云端未连接，无法发布。';
        return;
      }
      el('publishWeek').disabled = true;
      el('publishWeek').textContent = '发布中…';
      try {
        const payload = {
          week_key: weekKey,
          title,
          subtitle: '教师上传 · ' + new Date().toLocaleDateString('zh-CN'),
          questions: parsedDraft.questions,
          levels: buildLevels(parsedDraft.questions.length),
          published: true,
        };
        const { error } = await cloud.database.from('weekly_sets').insert(payload).select();
        if (error) throw error;
        weeks.push({ weekKey, title, subtitle: payload.subtitle, questions: payload.questions, levels: payload.levels });
        activeWeekKey = weekKey;
        toast('新周测已发布！');
        el('teacherModal').classList.add('hidden');
        renderHome();
      } catch (error) {
        el('teacherError').textContent = '发布失败：' + (error.message || '网络错误');
      } finally {
        el('publishWeek').disabled = false;
        el('publishWeek').textContent = '发布到云端';
      }
    });
  }

  function updateBoardTabs() {
    el('boardWeek').classList.toggle('active', boardScope === 'week');
    el('boardTotal').classList.toggle('active', boardScope === 'total');
  }

  async function init() {
    initCloud();
    updateUserChip();
    bindEvents();
    el('mainContent').classList.add('hidden');
    await loadWeeks();
    el('mainContent').classList.remove('hidden');
    renderHome();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
