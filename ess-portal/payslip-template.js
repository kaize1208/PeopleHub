// 工资单打印模板（HR 页和员工页共用）：等宽字体、EARNING / DEDUCTION 两栏、雇主供款、年度累计 SUMMARY。
// 用法：PHPayslip.open({ record, name, staffId, records, emp, company })
(function () {
  var safe = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var n = function (v) { return Number(v || 0); };
  var money = function (v) { return n(v).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  var ceil05 = function (v) { return Math.ceil(v * 20 - 1e-9) / 20; };
  var MONTHS = ['JANUARY','FEBRUARY','MARCH','APRIL','MAY','JUNE','JULY','AUGUST','SEPTEMBER','OCTOBER','NOVEMBER','DECEMBER'];

  function ym(r) {
    var m = String(r.pay_month || '').match(/^(\d{4})-(\d{1,2})/);
    if (m) return { y: +m[1], m: +m[2] };
    var idx = MONTHS.indexOf(String(r.month || '').toUpperCase());
    return { y: +r.year || 0, m: idx >= 0 ? idx + 1 : 0 };
  }
  // 雇主供款估算（与系统的雇员扣款估算同一套规则）
  function employer(r) {
    var gross = n(r.gross_salary) || (n(r.basic_salary) + n(r.allowances) + n(r.overtime));
    var wage = Math.min(gross, 6000);
    return { epf: Math.ceil(gross * (gross <= 5000 ? 0.13 : 0.12)), socso: ceil05(wage * 0.0175), eis: ceil05(wage * 0.002) };
  }

  function build(o) {
    var r = o.record, emp = o.emp || {}, co = o.company || {};
    var p = ym(r), period = (MONTHS[p.m - 1] || '-') + ' ' + (p.y || '');
    var basic = n(r.basic_salary), allow = n(r.allowances), ot = n(r.overtime), other = n(r.deductions);
    var epf = n(r.epf), socso = n(r.socso), eis = n(r.eis), pcb = n(r.pcb);
    var gross = r.gross_salary != null ? n(r.gross_salary) : basic + allow + ot;
    var totalDed = other + epf + socso + eis + pcb;
    var net = r.net_salary != null ? n(r.net_salary) : gross - totalDed;
    var er = employer(r);
    // 年度累计：同一员工、同一年、到本月为止、已发放
    var ytd = { net: 0, gross: 0, epf: 0, erEpf: 0, socso: 0, erSocso: 0 };
    (o.records || [r]).forEach(function (x) {
      if (String(x.staff_id || '') !== String(r.staff_id || o.staffId || '') ) return;
      if (String(x.status || '').toLowerCase() !== 'paid') return;
      var q = ym(x); if (q.y !== p.y || q.m > p.m) return;
      var e = employer(x), g = x.gross_salary != null ? n(x.gross_salary) : n(x.basic_salary) + n(x.allowances) + n(x.overtime);
      ytd.net += x.net_salary != null ? n(x.net_salary) : 0; ytd.gross += g; ytd.epf += n(x.epf); ytd.erEpf += e.epf; ytd.socso += n(x.socso); ytd.erSocso += e.socso;
    });
    var f = function (k, v) { return '<div class="f"><span class="k">' + k + '</span><span class="c">:</span><span class="v">' + safe(v || '-') + '</span></div>'; };
    var row = function (label, v) { return '<div class="r"><span>' + label + '</span><span class="a">' + (v === '' ? '' : money(v)) + '</span></div>'; };
    var bank = [emp.bank_name, emp.bank_account].filter(Boolean).join(' ');
    return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payslip - ' + safe(period) + '</title><style>'
      + '*{box-sizing:border-box}body{margin:0;padding:24px;background:#eef2f7;font-family:"Courier New",Courier,monospace;color:#111;font-size:13px}'
      + '.bar{max-width:760px;margin:0 auto 10px;text-align:right}.bar button{border:1px solid #94a3b8;background:#fff;padding:8px 14px;cursor:pointer;font-family:inherit;margin-left:6px}.bar .p{background:#111;color:#fff;border-color:#111}'
      + '.sheet{max-width:760px;margin:0 auto;background:#fff;padding:34px 40px;border:1px solid #cbd5e1}'
      + 'h1{margin:0;text-align:center;font-size:16px;letter-spacing:1px}.sub{text-align:center;margin:2px 0 14px;font-size:12px}'
      + '.hr{border-top:1px dashed #111;margin:10px 0}.hd{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}'
      + '.f{display:flex;gap:6px;padding:1px 0}.k{width:84px;flex:none}.c{flex:none}.v{flex:1;word-break:break-word}'
      + '.cols{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}.cols h3{margin:0 0 4px;font-size:13px;text-decoration:underline}'
      + '.r{display:flex;justify-content:space-between;padding:1px 0}.a{min-width:92px;text-align:right}.t{font-weight:bold}'
      + '.net{display:flex;justify-content:space-between;font-weight:bold;font-size:15px;padding:4px 0}'
      + '.sum{border:1px solid #111;padding:8px 12px;margin-top:6px}.sum h3{margin:0 0 4px;font-size:13px}.sum .g{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}'
      + '.foot{margin-top:16px;text-align:center;font-size:11px;line-height:1.5}.note{margin-top:8px;font-size:10px;color:#555}'
      + '@page{size:A4;margin:12mm}@media print{body{background:#fff;padding:0}.bar{display:none}.sheet{border:0;max-width:none;padding:8px 6px}}'
      + '</style></head><body><div class="bar"><button onclick="window.close()">Close</button><button class="p" onclick="window.print()">Print / Save as PDF</button></div><main class="sheet">'
      + '<h1>' + safe((co.name || 'PeopleHub').toUpperCase()) + '</h1><div class="sub">PAYSLIP / ' + safe(period) + '</div><div class="hr"></div>'
      + '<div class="hd"><div>' + f('EMP#', emp.staff_id || o.staffId) + f('NAME', o.name || emp.name) + f('POST', emp.position) + f('SEX', emp.gender) + f('EPF#', emp.epf_number) + '</div>'
      + '<div>' + f('I/C#', emp.ic_number) + f('DEPT', emp.department) + f('TAX#', emp.tax_number) + f('PERIOD', period) + f('SOCSO#', emp.socso_number) + '</div></div><div class="hr"></div>'
      + '<div class="cols"><div><h3>EARNING</h3>' + row('BASIC SALARY', basic) + row('ALLOWANCES', allow) + row('OVERTIME', ot) + '</div>'
      + '<div><h3>DEDUCTION</h3>' + row('EMPLOYEE EPF', epf) + row('EMPLOYEE SOCSO', socso) + row('EIS', eis) + row('PCB (TAX)', pcb) + (other ? row('OTHER DEDUCTION', other) : '') + '</div></div><div class="hr"></div>'
      + '<div class="cols"><div class="r t"><span>TOTAL EARNING</span><span class="a">' + money(gross) + '</span></div><div class="r t"><span>TOTAL DEDUCTION</span><span class="a">' + money(totalDed) + '</span></div></div><div class="hr"></div>'
      + '<div class="net"><span>NETT PAY</span><span>RM ' + money(net) + '</span></div>' + f('BANK ACC', bank) + '<div class="hr"></div>'
      + '<div class="cols"><div>' + row("E'R EPF", er.epf) + '</div><div>' + row("E'R SOCSO", er.socso) + row("E'R EIS", er.eis) + '</div></div>'
      + '<div class="sum"><h3>SUMMARY (YEAR TO DATE ' + (p.y || '') + ')</h3><div class="g"><div>' + row('NETT PAY', ytd.net) + row('GROSS PAY', ytd.gross) + '</div><div>' + row("E'E EPF", ytd.epf) + row("E'R EPF", ytd.erEpf) + row("E'E SOCSO", ytd.socso) + row("E'R SOCSO", ytd.erSocso) + '</div></div></div>'
      + '<div class="foot"><b>' + safe(co.name || 'PeopleHub') + '</b><br>' + safe(co.address || '') + '</div>'
      + '<div class="note">Employer (E\'R) contributions are statutory estimates and are not deducted from the employee. This payslip is confidential and for the named employee only. Generated by PeopleHub on ' + new Date().toLocaleDateString('en-MY') + '.</div>'
      + '</main></body></html>';
  }

  async function open(o) {
    var w = window.open('', '_blank');
    if (!w) { alert('Please allow pop-ups for PeopleHub to print or save the payslip.'); return; }
    w.document.write('<p style="font-family:monospace;padding:20px">Preparing payslip…</p>');
    var base = (typeof PH_ORIGIN !== 'undefined' ? PH_ORIGIN : (typeof API_BASE !== 'undefined' ? API_BASE : ''));
    var tok = ''; try { tok = localStorage.getItem('phToken') || ''; } catch (e) {}
    var get = async function (path) { try { var r = await fetch(base + path, { headers: tok ? { Authorization: 'Bearer ' + tok } : {} }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
    var sid = o.staffId || (o.record && o.record.staff_id);
    var emp = o.emp || (await get('/api/profile/' + encodeURIComponent(sid))) || {};
    var st = await get('/api/settings') || {};
    o.emp = emp; o.company = { name: st.company_name || '', address: st.company_address || '' };
    w.document.open(); w.document.write(build(o)); w.document.close();
  }
  window.PHPayslip = { build: build, open: open };
})();
