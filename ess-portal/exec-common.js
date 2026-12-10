// 主管端 / 角色权限页面共用：token 请求、页面守卫、小工具。
(function () {
  var user = null;
  try { user = JSON.parse(localStorage.getItem('loggedInUser') || 'null'); } catch (e) {}
  function token() { try { return localStorage.getItem('phToken') || ''; } catch (e) { return ''; } }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function fmtDate(v) { if (!v) return '-'; var d = new Date(v); if (isNaN(d)) return String(v).slice(0, 10); return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); }
  function logout() { try { localStorage.removeItem('loggedInUser'); localStorage.removeItem('phToken'); } catch (e) {} location.href = 'index.html'; }
  function homeFor(role) {
    role = String(role || '').toLowerCase();
    return role === 'hr' || role === 'hr_admin' ? 'hr-home.html' : (role === 'executive' || role === 'director') ? 'executive-home.html' : 'employee-home.html';
  }
  // roles: 允许的角色列表；不符合就回到自己的首页
  function guard(roles) {
    if (!user || !user.staffId) { location.replace('index.html'); return false; }
    var r = String(user.role || '').toLowerCase();
    if (roles.indexOf(r) < 0) { location.replace(homeFor(r)); return false; }
    return true;
  }
  async function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Authorization': 'Bearer ' + token() }, opts.headers || {});
    if (opts.body !== undefined && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    var res = await fetch(PH_ORIGIN + path, { method: opts.method || 'GET', headers: headers, body: opts.body === undefined ? undefined : (opts.body instanceof FormData ? opts.body : JSON.stringify(opts.body)) });
    var data = {};
    try { data = await res.json(); } catch (e) {}
    if (res.status === 401) {
      try { localStorage.removeItem('phToken'); } catch (e) {}
      await (window.showAppPopup ? new Promise(function (ok) { showAppPopup('Your session has expired. Please sign in again.', 'info', 'Session expired', ok); }) : 0);
      location.href = 'index.html'; throw new Error('Session expired');
    }
    if (!res.ok || data.success === false) { var err = new Error((data.error || data.message || 'Request failed.') + (data.details ? ' (' + data.details + ')' : '')); err.status = res.status; if (data.details) console.error('API error', path, data.details); throw err; }
    return data;
  }
  function toast(msg, type) { if (window.showAppPopup) showAppPopup(msg, type || 'success'); else alert(msg); }
  function initials(n) { return String(n || '?').trim().split(/\s+/).slice(0, 2).map(function (x) { return x[0]; }).join('').toUpperCase(); }
  function statusPill(s) { s = String(s || ''); var l = s.toLowerCase(); return '<span class="pill ' + (l === 'approved' || l === 'paid' || l === 'present' || l === 'on time' ? 'ok' : l === 'rejected' ? 'bad' : l === 'late' ? 'late' : l === 'pending' || l === 'draft' ? 'warn' : '') + '">' + esc(s || '-') + '</span>'; }
  // HR 薪资相关接口：需要再次输入密码（10 分钟）
  var UNLOCK_KEY = 'phPayUnlock', gate = null;
  function getUnlock() { try { var u = JSON.parse(sessionStorage.getItem(UNLOCK_KEY) || 'null'); return u && u.exp > Date.now() ? u.token : null; } catch (e) { return null; } }
  function askPassword() {
    if (gate) return gate;
    gate = new Promise(function (resolve) {
      var ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.72);backdrop-filter:blur(6px)';
      ov.innerHTML = '<form style="width:min(420px,100%);background:#fff;border-radius:18px;padding:30px 28px;text-align:center"><div style="width:60px;height:60px;margin:0 auto 14px;border-radius:50%;background:#e0e7ff;color:#4338ca;display:grid;place-items:center;font-size:24px"><i class="fa-solid fa-lock"></i></div><h3 style="font-size:20px;color:#0f172a;margin-bottom:6px">Confirm it\'s you</h3><p style="font-size:13px;color:#64748b;line-height:1.6;margin-bottom:18px">This page uses salary data. Enter your password again to continue. Access stays open for 10 minutes.</p><input type="password" autocomplete="current-password" placeholder="Password" required style="width:100%;padding:12px 14px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;box-sizing:border-box"><div class="err" style="min-height:20px;margin-top:8px;font-size:12px;color:#dc2626"></div><div style="display:flex;gap:10px;margin-top:10px"><button type="button" class="btn back" style="flex:1">Back</button><button type="submit" class="btn btn-primary ok" style="flex:1">Unlock</button></div></form>';
      document.body.appendChild(ov);
      var pw = ov.querySelector('input'), err = ov.querySelector('.err'), ok = ov.querySelector('.ok');
      setTimeout(function () { pw.focus(); }, 50);
      ov.querySelector('.back').onclick = function () { location.href = 'hr-home.html'; };
      ov.querySelector('form').onsubmit = async function (e) {
        e.preventDefault(); ok.disabled = true; err.textContent = '';
        try { var d = await api('/api/hr/security/unlock', { method: 'POST', body: { password: pw.value } });
          sessionStorage.setItem(UNLOCK_KEY, JSON.stringify({ token: d.unlockToken, exp: Date.now() + (d.expiresInSeconds - 5) * 1000 })); ov.remove(); gate = null; resolve(d.unlockToken);
        } catch (ex) { err.textContent = ex.message; pw.select(); } finally { ok.disabled = false; }
      };
    });
    return gate;
  }
  async function payApi(path, opts) {
    opts = opts || {};
    var t = getUnlock() || await askPassword();
    try { return await api(path, Object.assign({}, opts, { headers: { 'X-Payroll-Unlock': t } })); }
    catch (e) { if (e.status === 403 && /unlock|password/i.test(e.message)) { sessionStorage.removeItem(UNLOCK_KEY); return payApi(path, opts); } throw e; }
  }
  function ago(v) { var d = new Date(v); if (isNaN(d)) return ''; var s = (Date.now() - d) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago'; if (s < 86400) return Math.floor(s / 3600) + ' h ago'; return fmtDate(v); }
  // 简单弹出表单：fields=[{name,label,type,options,value,required,placeholder,full}]，返回 {name:value} 或 null
  function modal(title, fields, okText, intro) {
    return new Promise(function (resolve) {
      var ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(15,23,42,.45)';
      var inner = fields.map(function (f) {
        var id = 'mf_' + f.name, v = f.value == null ? '' : f.value, ctl;
        if (f.type === 'select') ctl = '<select id="' + id + '">' + f.options.map(function (o) { var ov_ = typeof o === 'object' ? o.value : o, ol = typeof o === 'object' ? o.label : o; return '<option value="' + esc(ov_) + '"' + (String(ov_) === String(v) ? ' selected' : '') + '>' + esc(ol) + '</option>'; }).join('') + '</select>';
        else if (f.type === 'textarea') ctl = '<textarea id="' + id + '" rows="4" placeholder="' + esc(f.placeholder || '') + '" style="width:100%;box-sizing:border-box">' + esc(v) + '</textarea>';
        else if (f.type === 'checkbox') ctl = '<label style="display:flex;gap:8px;align-items:center;font-weight:500"><input type="checkbox" id="' + id + '"' + (v ? ' checked' : '') + '> ' + esc(f.text || '') + '</label>';
        else ctl = '<input id="' + id + '" type="' + (f.type || 'text') + '" value="' + esc(v) + '" placeholder="' + esc(f.placeholder || '') + '"' + (f.min != null ? ' min="' + f.min + '"' : '') + (f.max != null ? ' max="' + f.max + '"' : '') + (f.step ? ' step="' + f.step + '"' : '') + ' style="width:100%;box-sizing:border-box">';
        return '<div class="form-group" style="margin-bottom:14px"><label>' + esc(f.label || '') + (f.required ? ' *' : '') + '</label>' + ctl + '</div>';
      }).join('');
      ov.innerHTML = '<form style="background:#fff;width:min(480px,100%);max-height:90vh;overflow:auto;border-radius:14px;padding:24px;box-shadow:0 20px 40px rgba(15,23,42,.2)"><h3 style="margin:0 0 6px;font-size:18px;color:#0f172a">' + esc(title) + '</h3>' + (intro ? '<p style="margin:0 0 16px;font-size:13px;color:#64748b;line-height:1.6">' + esc(intro) + '</p>' : '<div style="height:10px"></div>') + inner + '<div class="merr" style="min-height:18px;font-size:12px;color:#dc2626;margin-bottom:6px"></div><div style="display:flex;gap:10px;justify-content:flex-end"><button type="button" class="btn mc">Cancel</button><button type="submit" class="btn btn-primary">' + esc(okText || 'Save') + '</button></div></form>';
      document.body.appendChild(ov);
      var first = ov.querySelector('input,select,textarea'); if (first) setTimeout(function () { first.focus(); }, 30);
      function close(v) { ov.remove(); resolve(v); }
      ov.querySelector('.mc').onclick = function () { close(null); };
      ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(null); });
      ov.querySelector('form').onsubmit = function (e) {
        e.preventDefault(); var out = {};
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i], el = ov.querySelector('#mf_' + f.name), val = f.type === 'checkbox' ? el.checked : el.value.trim();
          if (f.required && !val) { ov.querySelector('.merr').textContent = (f.label || f.name) + ' is required.'; el.focus(); return; }
          out[f.name] = val;
        }
        close(out);
      };
    });
  }
  window.PHX = { modal: modal, payApi: payApi, ago: ago, user: user, token: token, api: api, guard: guard, esc: esc, fmtDate: fmtDate, logout: logout, toast: toast, initials: initials, statusPill: statusPill, homeFor: homeFor };
  window.logout = logout;
})();
