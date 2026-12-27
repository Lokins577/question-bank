(function () {
  'use strict';
  const site = document.body.dataset.site;
  const key = `bq_${site}_token`;
  const roles = { student: ['student', 'teacher', 'editor', 'admin'], teacher: ['teacher', 'admin'], bank: ['editor', 'admin'] };
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const state = { token: '', user: null, route: '', epoch: 0, view: 0, working: false };
  let base = '';
  let configError = '';
  try {
    const url = new URL(window.BQ_CONFIG?.apiBase || location.origin, location.origin);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('API 地址必须为独立 HTTPS origin，本机开发可用 HTTP');
    base = url.href.replace(/\/+$/, '');
    state.token = sessionStorage.getItem(key) || '';
  } catch (error) { configError = error.message; }
  function message(text, bad = false) {
    $('status').textContent = text;
    $('status').className = bad ? 'status error' : 'status';
  }
  function clearSession() {
    state.token = '';
    state.user = null;
    state.epoch++;
    setRoute('');
    try { sessionStorage.removeItem(key); } catch {}
    window.Site?.reset?.();
  }
  async function api(path, body, publicRequest = false) {
    if (configError) throw new Error(configError);
    if (!publicRequest && !state.token) throw new Error('请先登录');
    const headers = { Accept: 'application/json' };
    if (!publicRequest) headers.Authorization = `Bearer ${state.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const epoch = state.epoch;
    try {
      const cache = publicRequest && body === undefined ? 'default' : 'no-store';
      const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', cache, referrerPolicy: 'no-referrer', signal: controller.signal });
      if (epoch !== state.epoch) throw new Error('会话已切换，请重新操作');
      if (response.status === 401 && !publicRequest) {
        clearSession();
        loginView();
      }
      let data;
      try { data = await response.json(); } catch { throw new Error(`接口未返回 JSON（HTTP ${response.status}），请核对 API 地址与后端版本`); }
      if (epoch !== state.epoch && response.status !== 401) throw new Error('会话已切换，请重新操作');
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('接口响应不是有效的 JSON 对象');
      if (!response.ok) throw Object.assign(new Error(data.error || `请求失败（HTTP ${response.status}）`), { status: response.status });
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('请求超时；写入可能已生效，请刷新核对后重试');
      if (error instanceof TypeError) throw new Error('无法连接 API，请检查服务地址、网络与 CORS 配置');
      throw error;
    } finally { clearTimeout(timer); }
  }
  const option = (v, label, selected) => `<option value="${esc(v)}"${String(v) === String(selected) ? ' selected' : ''}>${esc(label)}</option>`;
  const field = (label, name, value = '', attrs = '') => `<label class="field"><span>${esc(label)}</span><input name="${esc(name)}" value="${esc(value)}" ${attrs}></label>`;
  const area = (label, name, value = '', attrs = '') => `<label class="field"><span>${esc(label)}</span><textarea name="${esc(name)}" ${attrs}>${esc(value)}</textarea></label>`;
  const select = (label, name, options) => `<label class="field"><span>${esc(label)}</span><select name="${esc(name)}">${options}</select></label>`;
  const badge = (text) => `<span class="badge">${esc(text)}</span>`;
  const empty = (text) => `<div class="empty">${esc(text)}</div>`;
  const number = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
  const time = (v) => { const seconds = Math.max(0, Math.round(number(v))); return `${Math.floor(seconds / 60)}分${seconds % 60}秒`; };
  const date = (v) => v && !Number.isNaN(new Date(v).getTime()) ? new Date(v).toLocaleString('zh-CN') : '—';
  const percent = (v) => `${Math.round(Math.max(0, Math.min(1, number(v))) * 100)}%`;
  const table = (heads, rows) => `<div class="table-wrap"><table><thead><tr>${heads.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map((r) => `<tr>${r.map((v) => `<td>${v ?? '—'}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${heads.length}">暂无数据</td></tr>`}</tbody></table></div>`;
  const stats = (items) => `<div class="stats">${items.map(([label, value]) => `<article class="stat"><span>${esc(label)}</span><strong>${esc(value ?? '—')}</strong></article>`).join('')}</div>`;
  function asset(value) {
    if (!value) return '';
    try {
      const url = new URL(value, base + '/');
      if (url.origin !== new URL(base).origin || !/^\/assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(png|jpe?g|gif|webp)$/i.test(url.pathname) || url.username || url.password || url.search || url.hash) return '';
      return url.href;
    } catch { return ''; }
  }
  const image = (value) => asset(value) ? `<img class="question-image" crossorigin="anonymous" src="${esc(asset(value))}" alt="题目配图" loading="lazy" referrerpolicy="no-referrer">` : value ? '<p class="error">配图地址不受信任或不是受支持的资源路径</p>' : '';
  function shell() {
    $('identity').textContent = state.user ? `${state.user.name || state.user.studentNo} · ${state.user.className || state.user.role}` : '未登录';
    $('logout').hidden = !state.user;
    $('navigation').hidden = !state.user;
  }
  function loginView() {
    shell();
    $('content').innerHTML = `<section class="login card"><span class="eyebrow">独立账号会话 / ${esc(document.title)}</span><h1>欢迎回来</h1><p class="muted">使用分配的账号登录，无开放注册。令牌仅保存在本站当前标签页。</p><form id="loginForm">${field('学号 / 账号', 'studentNo', '', 'required autocomplete="username" maxlength="80"')}${field('密码', 'password', '', 'required type="password" autocomplete="current-password" maxlength="256"')}<button class="primary" type="submit">登录本站</button></form><p class="muted">忘记密码请联系管理员；本站不使用教师公共口令。</p></section>`;
  }
  async function account() {
    const user = state.user;
    $('content').innerHTML = `<div class="page-head"><div><span class="eyebrow">ACCOUNT</span><h1>个人设置</h1><p>学号、班级与角色由管理端维护。</p></div></div><div class="two-col"><section class="card"><h2>资料与隐私</h2><p>${esc(user.studentNo)} · ${esc(user.className || '未分班')} · ${esc(user.role)}</p><form id="profileForm">${field('显示姓名', 'name', user.name, 'required maxlength="80"')}<label class="check"><input type="checkbox" name="showStudentNo" ${user.showStudentNo ? 'checked' : ''}>允许榜单显示服务端脱敏学号</label><p class="muted">不会在榜单显示完整学号；旧设备成绩不会自动认领。</p><button class="primary">保存资料</button></form></section><section class="card"><h2>修改密码</h2><form id="passwordForm">${field('原密码', 'oldPassword', '', 'type="password" required autocomplete="current-password"')}${field('新密码', 'newPassword', '', 'type="password" required minlength="8" maxlength="256" autocomplete="new-password"')}${field('确认新密码', 'confirmPassword', '', 'type="password" required minlength="8" autocomplete="new-password"')}<button class="primary">更新密码</button><p class="muted">成功后其他会话失效。前端建议至少 8 位，最终以服务端规则为准。</p></form></section></div>`;
  }
  function setRoute(route) {
    state.route = route;
    state.view++;
    document.querySelectorAll('[data-route]').forEach((el) => {
      el.classList.toggle('active', el.dataset.route === route);
      if (el.dataset.route === route) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    });
  }
  async function navigate(route) {
    if (!state.user) return loginView();
    if (window.Site?.canLeave && !window.Site.canLeave(route)) return;
    setRoute(route);
    const view = state.view;
    message('');
    $('content').setAttribute('aria-busy', 'true');
    try { await (route === 'account' ? account() : window.Site.render(route)); }
    catch (error) { if (view === state.view || !state.user) message(error.message, true); }
    finally { if (view === state.view) $('content').removeAttribute('aria-busy'); }
  }
  async function acceptUser(user) {
    if (!user || !roles[site].includes(user.role)) {
      try { await api('/api/auth/logout', {}); } finally { clearSession(); loginView(); }
      throw new Error('此账号没有本站访问权限');
    }
    state.user = user;
    shell();
    await navigate(window.Site.home);
  }
  async function submit(form) {
    const data = Object.fromEntries(new FormData(form));
    const formId = form.getAttribute('id');
    if (formId === 'loginForm') {
      const result = await api('/api/auth/login', { studentNo: data.studentNo.trim(), password: data.password }, true);
      if (!result.token || !result.user) throw new Error('登录响应不符合接口契约');
      state.epoch++;
      state.token = result.token;
      try { sessionStorage.setItem(key, state.token); } catch {
        try { await api('/api/auth/logout', {}); } finally { clearSession(); }
        throw new Error('无法保存标签页会话，请允许 sessionStorage 后登录');
      }
      form.reset();
      await acceptUser(result.user);
    } else if (formId === 'profileForm') {
      if (!data.name.trim()) throw new Error('显示姓名不能为空');
      const result = await api('/api/auth/profile', { name: data.name.trim(), showStudentNo: form.elements.showStudentNo.checked });
      if (!result.user || !roles[site].includes(result.user.role)) throw new Error('资料响应不符合用户契约');
      state.user = result.user;
      shell();
      message('资料已保存');
    } else if (formId === 'passwordForm') {
      if (data.newPassword !== data.confirmPassword) throw new Error('两次新密码不一致');
      await api('/api/auth/password', { oldPassword: data.oldPassword, newPassword: data.newPassword });
      form.reset();
      message('密码已修改，其他会话已失效');
    } else await window.Site.submit?.(form, data);
  }
  async function interact(task) {
    if (state.working) return;
    state.working = true;
    $('content').inert = true;
    try { return await task(); } catch (error) { message(error.message, true); }
    finally { state.working = false; $('content').inert = false; $('content').removeAttribute('aria-busy'); }
  }
  document.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    if (form.dataset.busy || state.working) return;
    form.dataset.busy = '1';
    const buttons = [...form.querySelectorAll('button[type="submit"], button:not([type])')];
    buttons.forEach((b) => { b.disabled = true; });
    try { await interact(() => submit(form)); }
    finally { delete form.dataset.busy; buttons.forEach((b) => { b.disabled = false; }); }
  });
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action],button[data-route],#logout');
    if (!button || button.disabled || state.working) return;
    button.disabled = true;
    try { await interact(async () => {
      if (button.id === 'logout') {
        if (window.Site?.canLeave && !window.Site.canLeave('logout')) return;
        await api('/api/auth/logout', {});
        clearSession();
        loginView();
        message('服务端会话已撤销');
      } else if (button.dataset.route) await navigate(button.dataset.route);
      else await window.Site.action?.(button.dataset.action, button);
    }); } finally { button.disabled = false; }
  });
  async function boot() {
    loginView();
    if (configError) return message(configError, true);
    if (state.token) {
      await interact(async () => {
        try { await acceptUser((await api('/api/auth/me')).user); }
        catch (error) { clearSession(); loginView(); throw error; }
      });
    }
  }
  window.BQ = { $, esc, state, api, option, field, area, select, badge, empty, number, time, date, percent, table, stats, image, message, navigate, setRoute, interact, boot };
})();
