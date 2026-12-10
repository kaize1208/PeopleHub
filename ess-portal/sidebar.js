// 共用侧边栏（员工端 + HR 端）。新增菜单只需要改这个文件。
(function () {
  var COMPANY = ['Company', [
    ['inbox.html','fa-regular fa-bell','Inbox'],
    ['announcements.html','fa-solid fa-bullhorn','Announcements'],
    ['orgchart.html','fa-solid fa-sitemap','Org Chart & Directory'],
    ['leave-calendar.html','fa-regular fa-calendar','Leave Calendar']
  ]];
  var MENUS = {
    hr: { subtitle: 'HR Portal', settings: 'hr-settings.html', sections: [
      ['HR Menu', [
        ['hr-home.html','fa-solid fa-house','Home'],
        ['hr-profile.html','fa-regular fa-user','My Profile'],
        ['hr-dashboard.html','fa-solid fa-table-cells-large','Dashboard'],
        ['hr-employees.html','fa-solid fa-users','Employees'],
        ['hr-leaves.html','fa-regular fa-calendar-xmark','Leave Management'],
        ['hr-leave-report.html','fa-solid fa-file-lines','Leave Report'],
        ['hr-attendance.html','fa-regular fa-clock','Attendance Report'],
        ['hr-analytics.html','fa-solid fa-chart-line','Analytics'],
        ['hr-turnover.html','fa-solid fa-arrow-trend-down','Turnover Prediction'],
        ['hr-whatif.html','fa-solid fa-sliders','What-if Simulator'],
        ['hr-sentiment.html','fa-regular fa-face-smile','Sentiment Pulse'],
        ['hr-kpi.html','fa-solid fa-chart-pie','KPI & Performance'],
        ['hr-payslips.html','fa-solid fa-money-check-dollar','Payroll & Payslips'],
        ['hr-payequity.html','fa-solid fa-scale-balanced','Pay Equity'],
        ['hr-policy.html','fa-solid fa-robot','Policy Q&A Bot'],
        ['hr-recruitment.html','fa-solid fa-user-plus','Recruitment'],
        ['hr-roles.html','fa-solid fa-user-shield','Roles & Access']
      ]],
      ['People Operations', [
        ['hr-requests.html','fa-solid fa-inbox','Requests & Claims'],
        ['hr-checklists.html','fa-solid fa-list-check','Onboarding / Offboarding'],
        ['hr-announcements.html','fa-solid fa-bullhorn','Announcements'],
        ['hr-reports.html','fa-regular fa-envelope','Monthly Report'],
        ['hr-audit.html','fa-solid fa-clipboard-list','Audit Log']
      ]],
      COMPANY
    ] },
    employee: { subtitle: 'Employee Portal', settings: 'settings.html', sections: [
      ['My Workspace', [
        ['employee-home.html','fa-solid fa-house','Home'],
        ['profile.html','fa-regular fa-user','My Profile'],
        ['leave.html','fa-regular fa-calendar-xmark','My Leaves'],
        ['attendance.html','fa-regular fa-clock','My Attendance'],
        ['corrections.html','fa-solid fa-clock-rotate-left','Attendance Correction'],
        ['payslips.html','fa-regular fa-file-lines','My Payslips'],
        ['claims.html','fa-solid fa-receipt','My Claims'],
        ['performance.html','fa-regular fa-chart-bar','My Performance'],
        ['goals.html','fa-solid fa-bullseye','Goals & 1-on-1'],
        ['sentiment.html','fa-regular fa-face-smile','Sentiment Pulse'],
        ['policy.html','fa-solid fa-robot','Policy Q&A Bot']
      ]],
      COMPANY
    ] },
    // 主管端：团队功能 + 个人功能（个人页面与员工共用）
    executive: { subtitle: 'Executive Portal', settings: 'settings.html', sections: [
      ['Team Management', [
        ['executive-home.html','fa-solid fa-house','Home'],
        ['exec-team.html','fa-solid fa-people-group','My Team'],
        ['exec-leaves.html','fa-regular fa-calendar-check','Team Leave'],
        ['exec-attendance.html','fa-regular fa-clock','Team Attendance'],
        ['exec-kpi.html','fa-solid fa-chart-pie','Team KPI'],
        ['exec-report.html','fa-solid fa-file-lines','Monthly Team Report'],
        ['exec-approvals.html','fa-solid fa-stamp','Corrections & Claims'],
        ['exec-oneonone.html','fa-solid fa-comments','Goals & 1-on-1']
      ]],
      ['My Workspace', [
        ['profile.html','fa-regular fa-user','My Profile'],
        ['leave.html','fa-regular fa-calendar-xmark','My Leaves'],
        ['attendance.html','fa-regular fa-clock','My Attendance'],
        ['corrections.html','fa-solid fa-clock-rotate-left','Attendance Correction'],
        ['payslips.html','fa-regular fa-file-lines','My Payslips'],
        ['claims.html','fa-solid fa-receipt','My Claims'],
        ['performance.html','fa-regular fa-chart-bar','My Performance'],
        ['goals.html','fa-solid fa-bullseye','My Goals'],
        ['sentiment.html','fa-regular fa-face-smile','Sentiment Pulse'],
        ['policy.html','fa-solid fa-robot','Policy Q&A Bot']
      ]],
      COMPANY
    ] }
  };
  var el = document.querySelector('.sidebar[data-portal]');
  if (!el) return;
  var portal = el.getAttribute('data-portal');
  var page = el.getAttribute('data-active') || location.pathname.split('/').pop();
  // 员工页面被主管/总监打开时，换成主管菜单（页面本身共用）
  var role = '';
  try { role = String((JSON.parse(localStorage.getItem('loggedInUser') || 'null') || {}).role || '').toLowerCase(); } catch (e) {}
  if (portal === 'auto') portal = (role === 'hr' || role === 'hr_admin') ? 'hr' : 'employee';
  if (portal === 'employee' && (role === 'executive' || role === 'director')) {
    if (page === 'employee-home.html') { location.replace('executive-home.html'); return; }
    portal = 'executive';
  }
  var m = MENUS[portal];
  if (!m) return;
  function link(href, icon, label) {
    var on = href === page;
    return '<a href="' + href + '"' + (on ? ' class="active" aria-current="page"' : '') + '><i class="' + icon + '"></i> ' + label.replace(/&/g, '&amp;') + '</a>';
  }
  el.innerHTML =
    '<div class="sidebar-header"><div class="sidebar-logo"><i class="fa-regular fa-heart"></i></div>' +
    '<div class="sidebar-title"><h2>PeopleHub</h2><p>' + m.subtitle + '</p></div></div>' +
    (m.sections ? m.sections : [[m.main, m.items]]).map(function (sec) {
      return '<div class="sidebar-section-title">' + sec[0] + '</div>' +
        sec[1].map(function (i) { return link(i[0], i[1], i[2]); }).join('');
    }).join('') +
    '<div class="sidebar-section-title">System</div>' +
    link(m.settings, 'fa-solid fa-gear', 'Settings');
  // 收件箱未读数（安静的小红点，不弹窗）
  try {
    var tk = localStorage.getItem('phToken');
    if (tk && window.PH_ORIGIN) fetch(PH_ORIGIN + '/api/me/notifications/count', { headers: { Authorization: 'Bearer ' + tk } }).then(function (r) { return r.json(); }).then(function (d) {
      var n = (d.unread || 0) + (d.pendingAcks || 0); if (!n) return;
      var a = el.querySelector('a[href="inbox.html"]'); if (a) a.insertAdjacentHTML('beforeend', ' <span style="margin-left:auto;background:#ef4444;color:#fff;border-radius:999px;font-size:11px;padding:1px 7px;font-weight:700">' + n + '</span>');
    }).catch(function () {});
  } catch (e) {}
})();
