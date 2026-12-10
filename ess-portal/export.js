// 共用导出（Excel / PDF / CSV）。导出的是页面上"当前筛选后"看到的表格。
// 用法：<span data-export="Leave Report" data-table="#report-table-body"></span>
//       或 PHExport.mount(el, { title, filename, getTable: () => tableElement, skipCols: ['Actions'] })
(function () {
  var LIBS = {
    xlsx: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
    jspdf: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
    autotable: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.5.31/jspdf.plugin.autotable.min.js'
  };
  var loaded = {};
  function load(key) {
    if (loaded[key]) return loaded[key];
    loaded[key] = new Promise(function (ok, fail) {
      var s = document.createElement('script');
      s.src = LIBS[key]; s.onload = ok; s.onerror = function () { loaded[key] = null; fail(new Error('Could not load ' + key)); };
      document.head.appendChild(s);
    });
    return loaded[key];
  }
  function clean(t) { return String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); }

  // 把 <table> 读成 {head, rows}；跳过"没有数据/加载中"的占位行和被排除的列
  function readTable(table, skipCols) {
    var ths = Array.prototype.slice.call(table.querySelectorAll('thead th'));
    var skip = {};
    var head = [];
    ths.forEach(function (th, i) {
      var name = clean(th.innerText || th.textContent);
      if ((skipCols || []).some(function (s) { return s.toLowerCase() === name.toLowerCase(); })) skip[i] = true;
      else head.push(name);
    });
    var rows = [];
    Array.prototype.forEach.call(table.querySelectorAll('tbody tr'), function (tr) {
      if (tr.style.display === 'none') return;
      var tds = tr.children;
      if (tds.length < ths.length || (tds.length === 1 && tds[0].colSpan > 1)) return; // 空状态行
      var row = [];
      Array.prototype.forEach.call(tds, function (td, i) { if (!skip[i]) row.push(clean(td.innerText || td.textContent)); });
      rows.push(row);
    });
    return { head: head, rows: rows };
  }
  function stamp() { return new Date().toISOString().slice(0, 10); }
  function save(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
  }
  function toCSV(d) {
    var q = function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; };
    return '﻿' + [d.head.map(q).join(',')].concat(d.rows.map(function (r) { return r.map(q).join(','); })).join('\r\n');
  }
  function doCSV(d, o) { save(new Blob([toCSV(d)], { type: 'text/csv;charset=utf-8;' }), o.filename + '-' + stamp() + '.csv'); }

  function doExcel(d, o) {
    return load('xlsx').then(function () {
      var aoa = [d.head].concat(d.rows.map(function (r) {
        return r.map(function (v) { return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v; });
      }));
      var ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = d.head.map(function (h, i) {
        var w = h.length; d.rows.forEach(function (r) { w = Math.max(w, String(r[i] || '').length); });
        return { wch: Math.min(Math.max(w + 2, 8), 40) };
      });
      var wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, o.title.slice(0, 31).replace(/[\\\/?*\[\]:]/g, ''));
      XLSX.writeFile(wb, o.filename + '-' + stamp() + '.xlsx');
    });
  }
  function doPDF(d, o) {
    return load('jspdf').then(function () { return load('autotable'); }).then(function () {
      var J = window.jspdf.jsPDF;
      var doc = new J({ orientation: d.head.length > 6 ? 'landscape' : 'portrait', unit: 'pt', format: 'a4' });
      doc.setFontSize(15); doc.text('PeopleHub - ' + o.title, 40, 40);
      doc.setFontSize(9); doc.setTextColor(100);
      doc.text('Generated ' + new Date().toLocaleString() + '  |  ' + d.rows.length + ' record(s)', 40, 56);
      doc.autoTable({ head: [d.head], body: d.rows, startY: 68, styles: { fontSize: 8, cellPadding: 4 },
        headStyles: { fillColor: [79, 70, 229] }, alternateRowStyles: { fillColor: [248, 250, 252] }, margin: { left: 40, right: 40 } });
      doc.save(o.filename + '-' + stamp() + '.pdf');
    });
  }

  function run(kind, o) {
    var table = o.getTable();
    if (!table) return notify('There is nothing to export on this tab.', 'warning', 'Nothing to Export');
    var d = readTable(table, o.skipCols);
    if (!d.rows.length) return notify('No records match the current filters.', 'warning', 'Nothing to Export');
    var p;
    try { p = kind === 'csv' ? doCSV(d, o) : kind === 'xlsx' ? doExcel(d, o) : doPDF(d, o); } catch (e) { p = Promise.reject(e); }
    return Promise.resolve(p).catch(function (e) {
      console.error(e);
      if (kind === 'csv') return notify('Export failed.', 'error', 'Export Failed');
      doCSV(d, o); // 外部库载入不了（离线）时，退回 CSV
      notify('The ' + (kind === 'xlsx' ? 'Excel' : 'PDF') + ' library could not be loaded (offline?). A CSV file was downloaded instead.', 'warning', 'Exported as CSV');
    });
  }
  function notify(m, t, title) { if (window.showAppPopup) showAppPopup(m, t, title); else alert(m); }

  function mount(host, o) {
    o = Object.assign({ title: 'Report', filename: 'peoplehub-report', skipCols: [] }, o);
    host.classList.add('export-menu');
    host.innerHTML = '<button type="button" class="btn" aria-haspopup="true" aria-expanded="false"><i class="fa-solid fa-download"></i> Export <i class="fa-solid fa-chevron-down" style="font-size:10px"></i></button>' +
      '<div class="export-list" role="menu">' +
      '<button type="button" role="menuitem" data-k="xlsx"><i class="fa-regular fa-file-excel"></i> Excel (.xlsx)</button>' +
      '<button type="button" role="menuitem" data-k="pdf"><i class="fa-regular fa-file-pdf"></i> PDF</button>' +
      '<button type="button" role="menuitem" data-k="csv"><i class="fa-solid fa-file-csv"></i> CSV</button></div>';
    var btn = host.querySelector('.btn');
    function set(open) { host.classList.toggle('open', open); btn.setAttribute('aria-expanded', open); }
    btn.addEventListener('click', function (e) { e.stopPropagation(); set(!host.classList.contains('open')); });
    host.querySelector('.export-list').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-k]'); if (!b) return;
      set(false); run(b.getAttribute('data-k'), o);
    });
    document.addEventListener('click', function () { set(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') set(false); });
  }
  window.PHExport = { mount: mount, readTable: readTable };
})();
