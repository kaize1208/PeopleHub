// 首页公告条：显示最新公告（需要确认的会提示），不弹窗。
(function () {
  var area = document.querySelector('.content-area');
  var tk = ''; try { tk = localStorage.getItem('phToken') || ''; } catch (e) {}
  if (!area || !tk || !window.PH_ORIGIN) return;
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  fetch(PH_ORIGIN + '/api/announcements', { headers: { Authorization: 'Bearer ' + tk } }).then(function (r) { return r.json(); }).then(function (d) {
    var list = (d.announcements || []).filter(function (a) { return a.priority === 'important' || (a.require_ack && !a.acked_at) || (Date.now() - new Date(a.created_at) < 7 * 864e5); }).slice(0, 3);
    if (!list.length) return;
    var box = document.createElement('div');
    box.style.cssText = 'margin-bottom:20px;display:grid;gap:10px';
    box.innerHTML = list.map(function (a) {
      var need = a.require_ack && !a.acked_at, imp = a.priority === 'important';
      return '<a href="announcements.html" style="display:flex;gap:12px;align-items:center;padding:12px 16px;background:#fff;border:1px solid #e2e8f0;border-left:4px solid ' + (imp ? '#ef4444' : need ? '#f59e0b' : '#6366f1') + ';border-radius:10px;text-decoration:none;color:inherit">' +
        '<i class="fa-solid fa-bullhorn" style="color:' + (imp ? '#ef4444' : '#6366f1') + '"></i><span style="flex:1;min-width:0"><b style="color:#0f172a">' + esc(a.title) + '</b><span style="display:block;font-size:12px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(a.body) + '</span></span>' +
        (need ? '<span class="pill warn">Please confirm</span>' : '') + '<i class="fa-solid fa-chevron-right" style="color:#94a3b8"></i></a>';
    }).join('');
    area.insertBefore(box, area.firstChild);
  }).catch(function () {});
})();
