/* PeopleHub 统一提示：取代浏览器自带的 alert / confirm（"localhost says"）。
   用法：showAppPopup(message, 'success'|'warning'|'error'|'info', title, onClose)
         const ok = await uiConfirm('Delete this record?', { title:'Delete', okText:'Delete', danger:true })
   旧代码里的 alert('...') 会自动变成这个弹窗。 */
(function () {
  var css = '.ph-pop-ov{position:fixed;inset:0;display:none;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.48);backdrop-filter:blur(4px);z-index:2147483000}' +
    '.ph-pop-ov.show{display:flex;animation:phFade .2s ease}' +
    '.ph-pop{width:min(420px,100%);padding:30px 28px 24px;background:#fff;border:1px solid #e2e8f0;border-radius:18px;box-shadow:0 24px 70px rgba(15,23,42,.22);text-align:center;font-family:Inter,"Segoe UI",sans-serif;animation:phSlide .22s ease}' +
    '.ph-pop-icon{width:62px;height:62px;margin:0 auto 17px;display:grid;place-items:center;border-radius:50%;font-size:27px}' +
    '.ph-pop-icon.success{color:#059669;background:#d1fae5}.ph-pop-icon.warning{color:#d97706;background:#fef3c7}.ph-pop-icon.error{color:#dc2626;background:#fee2e2}.ph-pop-icon.info{color:#4f46e5;background:#e0e7ff}' +
    '.ph-pop h3{margin:0 0 9px;color:#0f172a;font-size:21px;font-weight:700}' +
    '.ph-pop p{margin:0;color:#64748b;font-size:14px;line-height:1.6;overflow-wrap:anywhere;white-space:pre-line}' +
    '.ph-pop-actions{display:flex;justify-content:center;gap:10px;margin-top:24px}' +
    '.ph-pop-btn{min-width:112px;padding:10px 24px;border:1px solid #cbd5e1;border-radius:9px;background:#fff;color:#334155;font:600 14px Inter,"Segoe UI",sans-serif;cursor:pointer;transition:background .2s}' +
    '.ph-pop-btn:hover{background:#f1f5f9}' +
    '.ph-pop-btn.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}.ph-pop-btn.primary:hover{background:#4338ca}' +
    '.ph-pop-btn.danger{background:#dc2626;border-color:#dc2626;color:#fff}.ph-pop-btn.danger:hover{background:#b91c1c}' +
    '.ph-pop-btn:focus-visible{outline:2px solid #4f46e5;outline-offset:2px}' +
    '@keyframes phFade{from{opacity:0}to{opacity:1}}@keyframes phSlide{from{transform:translateY(8px);opacity:0}to{transform:none;opacity:1}}';
  var ICONS = { success: 'fa-check', warning: 'fa-exclamation', error: 'fa-xmark', info: 'fa-info' };
  var TITLES = { success: 'Success', warning: 'Attention', error: 'Something Went Wrong', info: 'Notice' };
  var ov, queue = [], busy = false, lastFocus = null;

  function build() {
    if (ov) return;
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    ov = document.createElement('div'); ov.className = 'ph-pop-ov';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-labelledby', 'ph-pop-title');
    ov.innerHTML = '<div class="ph-pop"><div class="ph-pop-icon" id="ph-pop-icon"></div><h3 id="ph-pop-title"></h3><p id="ph-pop-msg"></p><div class="ph-pop-actions" id="ph-pop-actions"></div></div>';
    document.body.appendChild(ov);
  }
  function guess(msg) {
    var m = String(msg || '').toLowerCase();
    if (/^\s*(❌|⚠)/.test(msg) || /fail|error|unable|cannot|could not|invalid|not found|expired|do not match|must |please (select|complete|enter|allow)|doesn't|no response/.test(m)) return /^\s*⚠|please/.test(msg.toLowerCase()) && !/fail|error|unable/.test(m) ? 'warning' : 'error';
    if (/^\s*✅/.test(msg) || /success|saved|submitted|added|recorded|updated|sent|created|deleted|scheduled|approved/.test(m)) return 'success';
    return 'info';
  }
  function clean(msg) { return String(msg == null ? '' : msg).replace(/^\s*(✅|❌|⚠️?)\s*/, ''); }

  function next() {
    if (busy || !queue.length) return;
    busy = true; build();
    var q = queue.shift();
    var icon = document.getElementById('ph-pop-icon');
    icon.className = 'ph-pop-icon ' + q.type; icon.innerHTML = '<i class="fa-solid ' + ICONS[q.type] + '"></i>';
    document.getElementById('ph-pop-title').textContent = q.title || TITLES[q.type];
    document.getElementById('ph-pop-msg').textContent = q.message || 'Please try again.';
    var box = document.getElementById('ph-pop-actions'); box.innerHTML = '';
    function done(v) { ov.classList.remove('show'); document.removeEventListener('keydown', onKey, true);
      if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) {}
      busy = false; if (q.resolve) q.resolve(v); if (q.onClose) q.onClose(v); next(); }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(false); } }
    if (q.confirm) {
      var c = document.createElement('button'); c.type = 'button'; c.className = 'ph-pop-btn'; c.textContent = q.cancelText || 'Cancel'; c.onclick = function () { done(false); };
      box.appendChild(c);
    }
    var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'ph-pop-btn ' + (q.danger ? 'danger' : 'primary'); ok.textContent = q.okText || 'OK'; ok.onclick = function () { done(true); };
    box.appendChild(ok);
    ov.onclick = function (e) { if (e.target === ov) done(false); };
    document.addEventListener('keydown', onKey, true);
    lastFocus = document.activeElement; ov.classList.add('show'); ok.focus();
  }
  function enqueue(q) { queue.push(q); if (document.body) next(); else document.addEventListener('DOMContentLoaded', next); }

  window.showAppPopup = function (message, type, title, onClose) {
    enqueue({ message: clean(message), type: ICONS[type] ? type : guess(message), title: title, onClose: onClose });
  };
  window.uiConfirm = function (message, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      enqueue({ message: message, type: opts.danger ? 'warning' : 'info', title: opts.title || 'Please Confirm', confirm: true, okText: opts.okText, cancelText: opts.cancelText, danger: opts.danger, resolve: resolve });
    });
  };
  window.alert = function (message) { window.showAppPopup(message); };
})();

/* 所有发往后端的请求自动带上登录令牌（审计日志靠它记录「谁」做了操作） */
(function () {
  if (!window.fetch || window.__phFetch) return; window.__phFetch = true;
  var orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var tk = localStorage.getItem('phToken');
      if (tk && window.PH_ORIGIN && url.indexOf(window.PH_ORIGIN) === 0) {
        init = init || {};
        var h = new Headers(init.headers || (typeof input !== 'string' && input.headers) || {});
        if (!h.has('Authorization')) h.set('Authorization', 'Bearer ' + tk);
        init.headers = h;
      }
    } catch (e) {}
    return orig(input, init);
  };
})();
