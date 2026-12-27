(function () {
  'use strict';
  const { $, api, esc, field, area, option, select, badge, empty, message } = BQ;
  const endpoint = '/api/content/cloze';
  const marker = /\{\{([1-9]\d*)\}\}/g;
  const key = (s) => s.trim().normalize('NFKC').toLowerCase();
  const names = (t) => [t.name, ...t.aliases].map(key).filter(Boolean);
  const button = (action, text, attrs = '') => `<button type="button" data-action="cloze-${action}" ${attrs}>${text}</button>`;
  const options = (items, value) => items.map((t) => option(t.id, t.name, value)).join('');
  const original = new WeakMap();
  function highlight(lesson) {
    return esc(lesson.text).replace(marker, (_, n) => `<button type="button" class="cloze-gap" data-action="cloze-gap" data-index="${Number(n) - 1}" title="第 ${n} 空">${n}</button>`);
  }

  function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }
  function pool(terms, blank) {
    return terms.filter((t) => t.enabled && t.pointIds.includes(blank.pointId) && key(t.name));
  }
  function draw(terms, blank) {
    const eligible = pool(terms, blank);
    const answer = eligible.find((t) => t.id === blank.termId);
    if (!answer) return [];
    const seen = new Set(names(answer));
    const ids = new Set([answer.id, ...blank.exclude]);
    const choices = [answer];
    const preferred = new Set(blank.prefer);
    const ordered = shuffle(eligible).sort((a,b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)));
    for (const t of ordered) {
      const labels = names(t);
      if (ids.has(t.id) || labels.some((label) => seen.has(label))) continue;
      ids.add(t.id);
      labels.forEach((label) => seen.add(label));
      choices.push(t);
      if (choices.length === 4) break;
    }
    return shuffle(choices);
  }
  function checkMarkers(lesson) {
    const tokens = [...lesson.text.matchAll(marker)];
    const ids = new Set(tokens.map((m) => Number(m[1])));
    if (tokens.length !== lesson.blanks.length || lesson.blanks.some((_,i) => !ids.has(i+1)) || /\{\{|\}\}/.test(lesson.text.replace(marker, ''))) {
      throw new Error(`「${lesson.title}」编号与填空不匹配，请确保每个编号恰好出现一次，删除请用“删除此空”。`);
    }
    return tokens;
  }
  function reorder(lesson, remove = -1, replacement = '') {
    const blanks = [];
    lesson.text = lesson.text.replace(marker, (_, n) => {
      if (n-1 === remove) return replacement;
      blanks.push(lesson.blanks[n-1]);
      return `{{${blanks.length}}}`;
    });
    lesson.blanks = blanks;
  }
  function validate(data) {
    const used = new Map();
    for (const t of data.terms) {
      if (!t.name || !t.pointIds.length) throw new Error(`请填写词条名称并选择考点：${t.name || '未命名词条'}`);
      for (const point of t.pointIds) {
        if (!used.has(point)) used.set(point, new Map());
        const labels = used.get(point);
        for (const label of names(t)) {
          if (labels.has(label) && labels.get(label) !== t.id) throw new Error(`同一考点的名称或别名重复：${label}`);
          labels.set(label, t.id);
        }
      }
    }
    for (const l of data.lessons) {
      checkMarkers(l);
      reorder(l);
      if (l.published && (!l.title || !l.blanks.length)) throw new Error('发布前请填写章节标题并挖空');
      l.blanks.forEach((b,i) => {
        const count = draw(data.terms,b).length;
        if (!count) throw new Error(`「${l.title}」第 ${i+1} 空请选择考点和已启用的正确词条`);
        if (l.published && count < 4) throw new Error(`「${l.title}」第 ${i+1} 空干扰项不足 3 个，可先保存草稿`);
      });
    }
  }

  function blankEditor(b, i, terms, points) {
    const candidates = pool(terms,b);
    const answer = terms.find((t) => t.id === b.termId);
    const invalid = b.termId && !candidates.includes(answer);
    const checks = (group, title) => `<fieldset class="points"><legend>${title}</legend>${terms.filter((t) => (t !== answer && candidates.includes(t)) || b[group].includes(t.id)).map((t) =>
      `<label><input type="checkbox" name="${group}" value="${esc(t.id)}" ${b[group].includes(t.id) ? 'checked' : ''}>${esc(t.name)}</label>`).join('') || '暂无其他词条'}</fieldset>`;
    return `<section class="card" data-blank="${i}"><h3>第 ${i+1} 空 ${badge(`{{${i+1}}}`)} ${esc(original.get(b))}</h3>
      <div class="two-col">${select('考点','pointId',option('','请选择考点',b.pointId)+options(points,b.pointId))}
      ${select('正确词条','termId',option('','请选择答案',b.termId)+(invalid ? option(b.termId,`${answer?.name || '未知'}（不可用）`,b.termId) : '')+options(candidates,b.termId))}</div>
      <details><summary>干扰项 · 优先 ${b.prefer.length} / 排除 ${b.exclude.length}</summary>${checks('prefer','优先随机抽取')}${checks('exclude','排除')}</details>
      <div class="actions">${button('remove','删除此空',`data-index="${i}" class="danger"`)}</div></section>`;
  }
  function render(S) {
    const { data, lessonId, termId } = S.cloze;
    const { terms, lessons } = data;
    const t = terms.find((item) => item.id === termId);
    const l = lessons.find((item) => item.id === lessonId);
    const points = S.catalog.points || [];
    $('content').innerHTML = `<div id="cloze"><div class="page-head"><div><span class="eyebrow">CLOZE</span><h1>教材填空</h1><p>词条全局共用，每次保存提交全部词条和章节，已发布内容也会更新。</p></div>
      <div class="actions"><span id="clozeDirty">${S.dirty ? '有未保存的更改' : ''}</span>${button('save','保存全部','class="primary"')}</div></div>
      <section class="card"><h2>全局词条 · ${terms.length}</h2><div class="toolbar">${select('选择词条','term',terms.map((item) => option(item.id,`${item.enabled ? '' : '停用 · '}${item.name || '未命名词条'}`,termId)).join(''))}${button('add-term','新增词条')}</div>
      ${t ? `<div class="two-col">${field('名称','name',t.name)}${field('别名（逗号分隔）','aliases',t.aliases.join('，'))}</div>
        <fieldset class="points"><legend>关联考点（可多选）</legend>${points.map((p) => `<label><input type="checkbox" name="pointIds" value="${esc(p.id)}" ${t.pointIds.includes(p.id) ? 'checked' : ''}>${esc(p.name)}</label>`).join('') || '请先在目录与考点中添加考点'}</fieldset>
        <label class="check"><input type="checkbox" name="enabled" ${t.enabled ? 'checked' : ''}>启用词条</label>${button('delete-term','删除词条','class="danger"')}` : empty('先添加词条，再为章节挖空')}</section>
      <section class="card"><h2>章节 · ${lessons.length}</h2><div class="toolbar">${select('选择章节','lesson',lessons.map((item) => option(item.id,`${item.published ? '已发布' : '草稿'} · ${[item.book, item.chapter, item.title || '未命名章节'].filter(Boolean).join(' / ')}`,lessonId)).join(''))}${button('add-lesson','新增章节')}</div>
      ${l ? `${field('教材册（可选）','book',l.book || '')}${field('章（可选）','chapter',l.chapter || '')}${field('节标题','title',l.title)}${area('原文（选中文字后挖空，请保留编号）','text',l.text,'id="clozeText" rows="8"')}
        <div class="notice"><strong>原文预览</strong><div class="cloze-source" id="clozeSource">${highlight(l)}</div><p class="muted">点击编号可跳到对应填空设置；未挖空部分按原文显示。</p></div>
        <div class="actions">${button('insert','选中文字挖空','class="primary"')}${button('reorder','按原文重排编号')}${button('preview','随机预览')}</div>
        <div class="actions">${l.published ? button('unpublish','下架') : button('draft','保存草稿')}${button('publish',l.published ? '更新发布' : '发布','class="primary"')}${button('delete-lesson','删除章节','class="danger"')}</div>` : empty('暂无章节')}</section>
      <div id="clozePreview"></div>${l ? l.blanks.map((b,i) => blankEditor(b,i,terms,points)).join('') : ''}</div>`;
    if (l) $('clozeText').value = l.text;
  }
  function dirty(S) {
    S.dirty = true;
    $('clozeDirty').textContent = '有未保存的更改';
    $('clozePreview').innerHTML = '';
    message('');
  }
  function input(S, el) {
    const c = S.cloze;
    const { terms, lessons } = c.data;
    const t = terms.find((item) => item.id === c.termId);
    const l = lessons.find((item) => item.id === c.lessonId);
    const { name, value, checked } = el;
    if (name === 'term' || name === 'lesson') {
      c[`${name}Id`] = value;
      return render(S);
    }
    dirty(S);
    const section = el.closest('[data-blank]');
    if (section) {
      const b = l.blanks[section.dataset.blank];
      if (name === 'pointId' || name === 'termId') {
        if (name === 'pointId') b.termId = '';
        b[name] = value;
        b.prefer = []; b.exclude = [];
        return render(S);
      }
      for (const group of ['prefer','exclude']) {
        b[group] = b[group].filter((id) => id !== value);
        if (group === name && checked) b[group].push(value);
        section.querySelectorAll(`input[name="${group}"]`).forEach((box) => { box.checked = b[group].includes(box.value); });
      }
      section.querySelector('summary').textContent = `干扰项 · 优先 ${b.prefer.length} / 排除 ${b.exclude.length}`;
    } else if (['book', 'chapter', 'title', 'text'].includes(name)) {
      l[name] = value;
      if (name === 'text') $('clozeSource').innerHTML = highlight(l);
      if (name !== 'text') $('cloze').querySelector('[name="lesson"]').selectedOptions[0].textContent = `${l.published ? '已发布' : '草稿'} · ${[l.book, l.chapter, l.title || '未命名章节'].filter(Boolean).join(' / ')}`;
    } else if (name === 'name') {
      t.name = value;
      $('cloze').querySelector('[name="term"]').selectedOptions[0].textContent = `${t.enabled ? '' : '停用 · '}${value || '未命名词条'}`;
      $('cloze').querySelectorAll('[data-blank]').forEach((block,i) => {
        block.outerHTML = blankEditor(l.blanks[i],i,terms,S.catalog.points || []);
      });
    }
    else if (name === 'aliases') t.aliases = [...new Set(value.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean))];
    else {
      if (name === 'enabled') t.enabled = checked;
      if (name === 'pointIds') t.pointIds = checked ? [...t.pointIds,value] : t.pointIds.filter((id) => id !== value);
      render(S);
    }
  }
  function preview(l, terms) {
    checkMarkers(l);
    $('clozePreview').innerHTML = `<section class="card"><h2>${esc(l.title)} · 随机预览</h2><div class="question-text">${esc(l.text).replace(marker,'（$1）______')}</div>${l.blanks.map((b,i) => {
      const choices = draw(terms,b);
      return `<h3>第 ${i+1} 空 ${choices.length < 4 ? badge(choices.length ? '干扰项不足 3 个' : '请选择有效答案') : ''}</h3>${choices.map((t,j) => `<div class="answer-option ${t.id === b.termId ? 'correct' : ''}"><strong>${'ABCD'[j]}</strong>${esc(t.name)}${t.id === b.termId ? badge('正确') : ''}</div>`).join('')}`;
    }).join('')}</section>`;
    $('clozePreview').scrollIntoView({block:'start'});
  }
  function setData(S, data) {
    const current = S.cloze;
    const selected = (list,id) => list.find((item) => item.id === id)?.id || list[0]?.id;
    S.cloze = { data, termId:selected(data.terms,current?.termId), lessonId:selected(data.lessons,current?.lessonId) };
    S.dirty = false;
    render(S);
  }
  async function action(S, name, node) {
    const c = S.cloze;
    const { terms, lessons } = c.data;
    const l = lessons.find((item) => item.id === c.lessonId);
    message('');
    if (name === 'preview') return preview(l,terms);
    if (name === 'gap') {
      const card = document.querySelector(`[data-blank="${Number(node.dataset.index)}"]`);
      if (card) { card.scrollIntoView({ behavior:'smooth', block:'center' }); card.querySelector('select')?.focus({ preventScroll:true }); }
      return;
    }
    if (['save','draft','publish','unpublish'].includes(name)) {
      const data = JSON.parse(JSON.stringify(c.data));
      if (name !== 'save') data.lessons.find((item) => item.id === l.id).published = name === 'publish';
      data.terms.forEach((t) => { t.name = t.name.trim(); });
      data.lessons.forEach((item) => { item.title = item.title.trim(); });
      validate(data);
      try { setData(S, await api(endpoint,data)); }
      catch (error) {
        if (error.status === 409) throw new Error(`${error.message}。本页草稿已保留，请先复制修改再重新加载核对。`);
        throw error;
      }
      return message(name === 'publish' ? '章节已发布' : name === 'unpublish' ? '章节已下架' : '教材填空已保存');
    }
    if (name === 'add-term') {
      c.termId = crypto.randomUUID();
      terms.push({ id:c.termId, name:'', aliases:[], pointIds:[], enabled:true });
    } else if (name === 'delete-term') {
      if (lessons.some((item) => item.blanks.some((b) => [b.termId,...b.prefer,...b.exclude].includes(c.termId)))) throw new Error('词条已被引用，请先解除关联');
      if (!confirm('删除当前全局词条？')) return;
      terms.splice(terms.findIndex((t) => t.id === c.termId),1);
      c.termId = terms[0]?.id;
    } else if (name === 'add-lesson') {
      c.lessonId = crypto.randomUUID();
      lessons.push({ id:c.lessonId, book:'', chapter:'', title:'', text:'', blanks:[], published:false });
    } else if (name === 'delete-lesson') {
      if (!confirm('删除当前章节及全部填空？')) return;
      lessons.splice(lessons.indexOf(l),1);
      c.lessonId = lessons[0]?.id;
    } else if (name === 'insert') {
      const tokens = checkMarkers(l);
      const { selectionStart:start, selectionEnd:end } = $('clozeText');
      const word = l.text.slice(start,end);
      if (!word.trim() || tokens.some((m) => start < m.index + m[0].length && end > m.index)) throw new Error('请选中不含已有编号的原文文字');
      const match = terms.find((t) => t.enabled && names(t).includes(key(word)));
      const b = { termId:match?.id || '', pointId:match?.pointIds[0] || '', prefer:[], exclude:[] };
      original.set(b,word);
      l.blanks.push(b);
      l.text = l.text.slice(0,start) + `{{${l.blanks.length}}}` + l.text.slice(end);
      reorder(l);
    } else if (name === 'remove') {
      checkMarkers(l);
      const i = Number(node.dataset.index);
      const b = l.blanks[i];
      reorder(l,i,original.get(b) || terms.find((t) => t.id === b.termId)?.name || '');
    } else if (name === 'reorder') {
      checkMarkers(l);
      reorder(l);
    } else return;
    dirty(S);
    render(S);
  }
  window.BankCloze = { async open(S) { setData(S, await api(endpoint)); }, input, action };
})();
