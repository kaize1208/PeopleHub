// PeopleHub：设置 / KPI v2 / 离职风险(行为信号+模型) / 跟进记录 的接口。
// 在 server.js 里只需要：require('./hr-insights')(app, db);
const fs = require('fs');
const path = require('path');
const E = require('./risk-engine');

module.exports = function register(app, db) {
    const q = (sql, params = []) => new Promise((ok, fail) => db.query(sql, params, (e, r) => e ? fail(e) : ok(r)));
    const fail = (res, e, msg) => { console.error(msg, e); res.status(500).json({ success: false, error: msg, details: e.sqlMessage || e.message }); };
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const r1 = v => Math.round(v * 10) / 10;
    const ACTIVE = `LOWER(TRIM(u.role)) = 'employee' AND LOWER(COALESCE(TRIM(u.employment_status), 'active')) <> 'resigned'`;

    /* ---------- 表 ---------- */
    [`CREATE TABLE IF NOT EXISTS app_settings (k VARCHAR(60) PRIMARY KEY, v TEXT)`,
     `CREATE TABLE IF NOT EXISTS turnover_risk_snapshots (
        id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, snap_date DATE NOT NULL,
        model_score DECIMAL(5,1) NULL, behavior_score DECIMAL(5,1) NOT NULL, composite_score DECIMAL(5,1) NOT NULL,
        risk_level VARCHAR(20) NOT NULL, factors TEXT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_staff_day (staff_id, snap_date))`,
     `CREATE TABLE IF NOT EXISTS turnover_followups (
        id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL,
        status VARCHAR(20) NOT NULL, note TEXT NULL, owner VARCHAR(100) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id))`
    ].forEach(sql => db.query(sql, err => err && console.error('hr-insights table error:', err.message)));

    /* ---------- 设置 ---------- */
    const SETTING_DEFAULTS = { company_name: '', hr_email: '', company_address: '', kpi_benchmark: 80, risk_high: 60, risk_medium: 30, model_weight: 50, leave_hr_review_days: 3, monthly_report_enabled: 1,
        w_sentiment: 20, w_attendance: 15, w_overtime: 15, w_leave: 10, w_kpi: 20, w_tenure: 10, w_oneonone: 10 };
    async function getSettings() {
        const rows = await q('SELECT k, v FROM app_settings').catch(() => []);
        const s = { ...SETTING_DEFAULTS };
        rows.forEach(r => { s[r.k] = ['company_name', 'hr_email', 'company_address'].includes(r.k) ? r.v : (num(r.v) ?? s[r.k]); });
        return s;
    }
    const engineCfg = s => ({ high: s.risk_high, medium: s.risk_medium, modelWeight: s.model_weight / 100, kpiBenchmark: s.kpi_benchmark,
        weights: Object.fromEntries(E.FACTOR_KEYS.map(k => [k, s['w_' + k]])) });

    app.get('/api/settings', async (req, res) => {
        try {
            const s = await getSettings();
            res.json({ ...s, success: true });
        } catch (e) { fail(res, e, 'Unable to load settings.'); }
    });
    app.put('/api/settings', async (req, res) => {
        const b = req.body || {};
        const map = { company_name: b.companyName, hr_email: b.hrEmail, kpi_benchmark: b.kpiBenchmark,
                      risk_high: b.riskHigh, risk_medium: b.riskMedium, model_weight: b.modelWeight,
                      leave_hr_review_days: b.leaveHrReviewDays, monthly_report_enabled: b.monthlyReportEnabled };
        const range = { kpi_benchmark: [1, 100], risk_high: [1, 100], risk_medium: [1, 100], model_weight: [0, 100], leave_hr_review_days: [0, 60], monthly_report_enabled: [0, 1] };
        try {
            const cur = await getSettings();
            const next = { ...cur };
            for (const [k, v] of Object.entries(map)) {
                if (v === undefined || v === null || v === '') continue;
                if (range[k]) {
                    const n = num(v);
                    if (n === null || n < range[k][0] || n > range[k][1])
                        return res.status(400).json({ success: false, error: `${k} must be between ${range[k][0]} and ${range[k][1]}.` });
                    next[k] = n;
                } else next[k] = String(v).trim();
            }
            if (next.risk_medium >= next.risk_high)
                return res.status(400).json({ success: false, error: 'Medium-risk threshold must be lower than the high-risk threshold.' });
            for (const k of Object.keys(SETTING_DEFAULTS))
                await q('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, String(next[k] ?? '')]);
            res.json({ success: true, message: 'Settings saved.' });
        } catch (e) { fail(res, e, 'Unable to save settings.'); }
    });


    /* ---------- 行为分数：7 个因素满分（HR 可调，合计必须 100） ---------- */
    const HR_ONLY = fn => (req, res) => app.locals.px.wrap('hr', fn)(req, res);
    app.get('/api/hr/turnover/weights', HR_ONLY(async (req, res) => {
        const s = await getSettings();
        res.json({ success: true, weights: Object.fromEntries(E.FACTOR_KEYS.map(k => [k, s['w_' + k]])), defaults: E.DEFAULT_WEIGHTS });
    }));
    app.put('/api/hr/turnover/weights', HR_ONLY(async (req, res) => {
        const b = (req.body && req.body.weights) || {}, next = {};
        for (const k of E.FACTOR_KEYS) {
            const n = num(b[k]);
            if (n === null || !Number.isInteger(n) || n < 0 || n > 60)
                return res.status(400).json({ success: false, error: `Max points for "${k}" must be a whole number from 0 to 60.` });
            next[k] = n;
        }
        const total = Object.values(next).reduce((a, v) => a + v, 0);
        if (total !== 100) return res.status(400).json({ success: false, error: `The 7 factors must add up to 100 (now ${total}).` });
        for (const k of E.FACTOR_KEYS)
            await q('INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', ['w_' + k, String(next[k])]);
        res.json({ success: true, weights: next, message: 'Saved. New scores use these maximums from the next analysis.' });
    }));

    /* ---------- KPI 公共：读取全部得分，按 员工×周期 算加权总分 ---------- */
    const weighted = (kpis, totalWeight) => {
        const tw = totalWeight ?? kpis.reduce((s, k) => s + k.weight, 0);
        if (!tw) return null;
        return r1(kpis.reduce((s, k) => s + (k.max > 0 ? Math.max(0, Math.min(k.score / k.max, 1)) : 0) * 100 * k.weight, 0) / tw);
    };

    async function loadKpiData() {
        const employees = await q(`SELECT u.staff_id, u.name, u.department, u.position, u.join_date FROM users u WHERE ${ACTIVE} ORDER BY u.name`);
        const byId = new Map(employees.map(e => [e.staff_id, e]));
        let source = 'templates';
        const tw = {};
        const trows = await q(`SELECT LOWER(TRIM(position)) AS p, SUM(weight) AS w FROM position_kpi_templates WHERE is_active = 1 GROUP BY LOWER(TRIM(position))`).catch(() => []);
        trows.forEach(r => tw[r.p] = Number(r.w));
        let rows = await q(`SELECT s.staff_id, s.period, s.score, s.comments, t.id AS template_id, t.kpi_name, t.weight, t.max_score
                            FROM employee_kpi_scores s JOIN position_kpi_templates t ON t.id = s.template_id
                            WHERE t.is_active = 1`).catch(() => []);
        const records = []; // {staff_id, period, overall, kpis[]}
        if (rows.length) {
            const g = new Map();
            rows.forEach(r => {
                const key = r.staff_id + '\u0000' + r.period;
                if (!g.has(key)) g.set(key, { staff_id: r.staff_id, period: String(r.period), kpis: [] });
                g.get(key).kpis.push({ template_id: r.template_id, name: r.kpi_name, score: Number(r.score), max: Number(r.max_score || 100),
                    weight: Number(r.weight), pct: r1(Number(r.max_score) > 0 ? Math.min(100, Number(r.score) / Number(r.max_score) * 100) : 0), comments: r.comments || '' });
            });
            g.forEach(v => {
                const emp = byId.get(v.staff_id); if (!emp) return;
                const total = tw[String(emp.position || '').trim().toLowerCase()] || null;
                v.overall = weighted(v.kpis, total);
                v.complete = total ? Math.abs(v.kpis.reduce((s, k) => s + k.weight, 0) - total) < 0.01 : true;
                records.push(v);
            });
        } else {
            // 旧表 performance（5 个固定维度）作为备用来源
            source = 'legacy';
            const L = await q(`SELECT staff_id, period, code_quality, delivery, collaboration, innovation, learning, overall_score FROM performance`).catch(() => []);
            const names = { delivery: 'Delivery', code_quality: 'Code Quality', collaboration: 'Collaboration', innovation: 'Innovation', learning: 'Learning' };
            L.forEach(r => {
                if (!byId.has(r.staff_id)) return;
                records.push({ staff_id: r.staff_id, period: String(r.period), complete: true, overall: num(r.overall_score),
                    kpis: Object.keys(names).map(k => ({ template_id: null, name: names[k], score: Number(r[k]) || 0, max: 100, weight: 20, pct: Number(r[k]) || 0, comments: '' })) });
            });
        }
        const periods = [...new Set(records.map(r => r.period))].sort();
        return { employees, byId, records, periods, source, totalWeights: tw };
    }

    const avg = a => a.length ? r1(a.reduce((s, v) => s + v, 0) / a.length) : null;

    app.get('/api/hr/kpi/v2', async (req, res) => {
        try {
            const cfg = await getSettings(), bench = cfg.kpi_benchmark;
            const D = await loadKpiData();
            const periodsDesc = [...D.periods].reverse();
            const period = D.periods.includes(req.query.period) ? req.query.period : (periodsDesc[0] || null);
            const idx = D.periods.indexOf(period);
            const prevPeriod = idx > 0 ? D.periods[idx - 1] : null;
            const get = (id, p) => D.records.find(r => r.staff_id === id && r.period === p);
            const out = { success: true, source: D.source, benchmark: bench, periods: periodsDesc, period, prevPeriod };

            const recs = [];
            D.employees.forEach(e => {
                const cur = period && get(e.staff_id, period); if (!cur) return;
                const prev = prevPeriod && get(e.staff_id, prevPeriod);
                const hist = D.periods.slice(0, idx + 1).map(p => get(e.staff_id, p)).filter(Boolean).map(r => r.overall);
                recs.push({ staff_id: e.staff_id, name: e.name, department: e.department || 'Unassigned', position: e.position || '',
                    overall: cur.overall, prev_overall: prev ? prev.overall : null, delta: prev && cur.overall !== null && prev.overall !== null ? r1(cur.overall - prev.overall) : null,
                    complete: cur.complete, scored: cur.kpis.length, kpis: cur.kpis, history: hist });
            });
            out.records = recs;
            out.employeeCount = recs.length;
            out.totalEmployees = D.employees.length;
            out.unscored = D.employees.filter(e => !recs.some(r => r.staff_id === e.staff_id))
                .map(e => ({ staff_id: e.staff_id, name: e.name, department: e.department || 'Unassigned', position: e.position || '' }));
            const overalls = recs.map(r => r.overall).filter(v => v !== null);
            out.overallAverage = avg(overalls);
            out.aboveBenchmark = overalls.filter(v => v >= bench).length;

            // 部门 + 排名
            const dmap = {};
            recs.forEach(r => (dmap[r.department] = dmap[r.department] || []).push(r));
            out.departments = Object.entries(dmap).map(([name, rows]) => {
                const a = avg(rows.map(r => r.overall).filter(v => v !== null));
                const pv = avg(rows.map(r => r.prev_overall).filter(v => v !== null));
                return { name, count: rows.length, avg: a, prev_avg: pv, delta: a !== null && pv !== null ? r1(a - pv) : null,
                         below: rows.filter(r => r.overall !== null && r.overall < bench).length };
            }).sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1)).map((d, i) => ({ ...d, rank: i + 1 }));

            // KPI 项目平均达成率（按名称）
            const kmap = {};
            recs.forEach(r => r.kpis.forEach(k => (kmap[k.name] = kmap[k.name] || []).push(k.pct)));
            out.kpiBreakdown = Object.entries(kmap).map(([name, v]) => ({ name, avg_pct: avg(v), count: v.length })).sort((a, b) => a.avg_pct - b.avg_pct);

            // 趋势（最近 8 期）：公司 + 部门
            out.trend = D.periods.slice(-8).map(p => {
                const rs = D.records.filter(r => r.period === p && D.byId.has(r.staff_id));
                const dep = {};
                rs.forEach(r => { const d = D.byId.get(r.staff_id).department || 'Unassigned'; (dep[d] = dep[d] || []).push(r.overall); });
                const depAvg = {}; Object.entries(dep).forEach(([d, v]) => depAvg[d] = avg(v.filter(x => x !== null)));
                return { period: p, company: avg(rs.map(r => r.overall).filter(v => v !== null)), count: rs.length, departments: depAvg };
            });

            // 警示：低于基准 / 连续 2 期下降
            out.alerts = [];
            recs.forEach(r => {
                const h = r.history.filter(v => v !== null);
                const below = r.overall !== null && r.overall < bench;
                const declining = h.length >= 3 && h[h.length - 1] < h[h.length - 2] && h[h.length - 2] < h[h.length - 3] && h[h.length - 3] - h[h.length - 1] >= 5;
                if (!below && !declining) return;
                const reasons = [];
                if (below) reasons.push(`Below benchmark (${r.overall} < ${bench})`);
                if (declining) reasons.push(`Declined 2 periods in a row (${h.slice(-3).join(' → ')})`);
                out.alerts.push({ staff_id: r.staff_id, name: r.name, department: r.department, overall: r.overall, type: below && declining ? 'both' : below ? 'below' : 'declining', reasons });
            });
            const sev = { both: 0, declining: 1, below: 2 };
            out.alerts.sort((a, b) => sev[a.type] - sev[b.type] || (a.overall ?? 0) - (b.overall ?? 0));
            res.json(out);
        } catch (e) { fail(res, e, 'Unable to load KPI data.'); }
    });

    // 单个员工：该职位模板 + 指定周期得分 + 历史（用于打分）
    app.get('/api/hr/kpi/employee/:staffId', async (req, res) => {
        try {
            const id = String(req.params.staffId).trim();
            const [emp] = await q(`SELECT staff_id, name, department, position FROM users u WHERE u.staff_id = ? AND LOWER(TRIM(u.role)) = 'employee'`, [id]);
            if (!emp) return res.status(404).json({ success: false, error: 'Employee not found.' });
            const templates = await q(`SELECT id, kpi_name, description, weight, max_score, development_action FROM position_kpi_templates
                WHERE LOWER(TRIM(position)) = LOWER(TRIM(?)) AND is_active = 1 ORDER BY display_order, id`, [emp.position || '']);
            const periods = (await q(`SELECT DISTINCT period FROM employee_kpi_scores WHERE staff_id = ? ORDER BY period DESC`, [id]).catch(() => [])).map(r => String(r.period));
            const period = String(req.query.period || periods[0] || '');
            const scores = period ? await q(`SELECT template_id, score, comments FROM employee_kpi_scores WHERE staff_id = ? AND period = ?`, [id, period]) : [];
            const sm = new Map(scores.map(s => [s.template_id, s]));
            const kpis = templates.map(t => ({ template_id: t.id, name: t.kpi_name, description: t.description, weight: Number(t.weight), max: Number(t.max_score || 100),
                development_action: t.development_action || '', score: sm.has(t.id) ? Number(sm.get(t.id).score) : null, comments: sm.has(t.id) ? sm.get(t.id).comments || '' : '' }));
            const scored = kpis.filter(k => k.score !== null).map(k => ({ ...k, score: k.score }));
            const total = kpis.reduce((s, k) => s + k.weight, 0);
            res.json({ success: true, employee: emp, period, periods, kpis, overall: scored.length ? weighted(scored, total) : null });
        } catch (e) { fail(res, e, 'Unable to load KPI details.'); }
    });

    // 批量保存一个员工一个周期的得分（空白行跳过）
    app.post('/api/hr/kpi/scores/bulk', async (req, res) => {
        const id = String(req.body.staff_id || '').trim();
        const period = String(req.body.period || '').trim();
        const items = Array.isArray(req.body.scores) ? req.body.scores : [];
        const by = String(req.body.evaluated_by || '').trim() || null;
        if (!id || !/^[0-9A-Za-z_\- ]{3,20}$/.test(period) || !items.length)
            return res.status(400).json({ success: false, error: 'Staff ID, a valid period (e.g. 2026-H2) and at least one score are required.' });
        try {
            const [emp] = await q(`SELECT position FROM users WHERE staff_id = ?`, [id]);
            if (!emp) return res.status(404).json({ success: false, error: 'Employee not found.' });
            const tpl = await q(`SELECT id, max_score FROM position_kpi_templates WHERE LOWER(TRIM(position)) = LOWER(TRIM(?)) AND is_active = 1`, [emp.position || '']);
            const tm = new Map(tpl.map(t => [t.id, Number(t.max_score || 100)]));
            const clean = [];
            for (const it of items) {
                if (it.score === '' || it.score === null || it.score === undefined) continue;
                const tid = Number(it.template_id), sc = num(it.score);
                if (!tm.has(tid)) return res.status(400).json({ success: false, error: 'A KPI does not belong to this employee\'s position.' });
                if (sc === null || sc < 0 || sc > tm.get(tid)) return res.status(400).json({ success: false, error: `Score must be between 0 and ${tm.get(tid)}.` });
                clean.push([id, tid, period, sc, String(it.comments || '').slice(0, 500) || null, by]);
            }
            if (!clean.length) return res.status(400).json({ success: false, error: 'Enter at least one score.' });
            for (const row of clean)
                await q(`INSERT INTO employee_kpi_scores (staff_id, template_id, period, score, comments, evaluated_by) VALUES (?,?,?,?,?,?)
                         ON DUPLICATE KEY UPDATE score = VALUES(score), comments = VALUES(comments), evaluated_by = VALUES(evaluated_by), evaluated_at = CURRENT_TIMESTAMP`, row);
            res.json({ success: true, saved: clean.length });
        } catch (e) { fail(res, e, 'Unable to save KPI scores.'); }
    });

    /* ---------- 离职风险：行为信号 + 模型 ---------- */
    async function computeInsights() {
        const cfg = await getSettings(), ec = engineCfg(cfg);
        const [emps, preds, att, leave, mood, follow, snaps, K, oo] = await Promise.all([
            q(`SELECT u.staff_id, u.name, u.department, u.position, u.join_date FROM users u WHERE ${ACTIVE} ORDER BY u.staff_id`),
            q(`SELECT t.staff_id, t.prediction, t.risk_score, t.predicted_at FROM turnover_predictions t
               JOIN (SELECT staff_id, MAX(id) AS mid FROM turnover_predictions GROUP BY staff_id) l ON l.mid = t.id`),
            q(`SELECT staff_id, COUNT(*) AS days, SUM(LOWER(status) = 'late') AS late, AVG(total_hours) AS avg_hours, SUM(TIME_TO_SEC(clock_out) >= 68400) AS long_days
               FROM attendance WHERE work_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY) GROUP BY staff_id`).catch(() => []),
            q(`SELECT staff_id,
                 SUM(CASE WHEN start_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY) THEN days ELSE 0 END) AS d90,
                 SUM(CASE WHEN start_date < DATE_SUB(CURDATE(), INTERVAL 90 DAY) AND start_date >= DATE_SUB(CURDATE(), INTERVAL 180 DAY) THEN days ELSE 0 END) AS dprev
               FROM leave_applications WHERE LOWER(TRIM(status)) = 'approved' GROUP BY staff_id`).catch(() => []),
            q(`SELECT staff_id, mood_score FROM sentiment_checkins WHERE checkin_date >= DATE_SUB(CURDATE(), INTERVAL 120 DAY) ORDER BY staff_id, checkin_date DESC, id DESC`).catch(() => []),
            q(`SELECT f.* FROM turnover_followups f JOIN (SELECT staff_id, MAX(id) AS mid FROM turnover_followups GROUP BY staff_id) l ON l.mid = f.id`).catch(() => []),
            q(`SELECT staff_id, composite_score, snap_date FROM turnover_risk_snapshots WHERE snap_date < CURDATE() ORDER BY snap_date DESC`).catch(() => []),
            loadKpiData().catch(() => ({ records: [], periods: [] })),
            q(`SELECT staff_id, COUNT(*) AS n, AVG(mood) AS avg_mood, DATEDIFF(CURDATE(), MAX(meeting_date)) AS since
               FROM one_on_ones WHERE meeting_date >= DATE_SUB(CURDATE(), INTERVAL 180 DAY) GROUP BY staff_id`).catch(() => [])
        ]);
        const OO = new Map(oo.map(r => [r.staff_id, r]));
        const P = new Map(preds.map(r => [r.staff_id, r])), A = new Map(att.map(r => [r.staff_id, r])),
              L = new Map(leave.map(r => [r.staff_id, r])), F = new Map(follow.map(r => [r.staff_id, r]));
        const M = new Map(); mood.forEach(r => { if (!M.has(r.staff_id)) M.set(r.staff_id, []); if (M.get(r.staff_id).length < 6) M.get(r.staff_id).push(Number(r.mood_score)); });
        const S = new Map(); snaps.forEach(r => { if (!S.has(r.staff_id)) S.set(r.staff_id, []); if (S.get(r.staff_id).length < 6) S.get(r.staff_id).push({ date: r.snap_date, score: Number(r.composite_score) }); });
        const now = Date.now();

        const rows = emps.map(e => {
            const a = A.get(e.staff_id), l = L.get(e.staff_id), m = M.get(e.staff_id) || [], p = P.get(e.staff_id);
            const kr = (K.records || []).filter(r => r.staff_id === e.staff_id).sort((x, y) => x.period < y.period ? -1 : 1);
            const recent = m.slice(0, 3), prevM = m.slice(3, 6);
            const signals = {
                att: a ? { days: Number(a.days), late: Number(a.late || 0), avgHours: a.avg_hours === null ? null : Number(a.avg_hours), longDays: Number(a.long_days || 0) } : {},
                leave: l ? { days90: Number(l.d90 || 0), days90prev: Number(l.dprev || 0) } : (a ? { days90: 0, days90prev: 0 } : {}),
                mood: { count: m.length, avgRecent: recent.length ? avg(recent) : null, avgPrev: prevM.length ? avg(prevM) : null, lowCount: m.filter(v => v <= 2).length },
                kpi: { latest: kr.length ? kr[kr.length - 1].overall : null, previous: kr.length > 1 ? kr[kr.length - 2].overall : null },
                oneonone: OO.has(e.staff_id) ? { count: Number(OO.get(e.staff_id).n), avgMood: OO.get(e.staff_id).avg_mood === null ? null : Number(OO.get(e.staff_id).avg_mood), daysSinceLast: Number(OO.get(e.staff_id).since) } : {},
                tenureYears: e.join_date ? r1((now - new Date(e.join_date).getTime()) / (365.25 * 864e5)) : null
            };
            const behavior = E.behaviorRisk(signals, ec);
            const modelScore = p ? Number(p.risk_score) : null;
            const noData = modelScore === null && behavior.confidence === 'Low';
            const comp = noData ? { score: null } : E.composite(modelScore, behavior, ec);
            const level = noData ? 'Not analysed' : E.levelOf(comp.score, ec);
            const hist = S.get(e.staff_id) || [];
            const rec = noData ? null : E.recommend(level, behavior.factors, modelScore);
            return {
                staff_id: e.staff_id, name: e.name, department: e.department || 'Unassigned', position: e.position || '',
                model_score: modelScore, model_prediction: p ? p.prediction : null, model_at: p ? p.predicted_at : null,
                behavior_score: behavior.score, confidence: behavior.confidence, factors: behavior.factors,
                composite_score: comp.score, model_weight: comp.model_weight ?? null, risk_level: level,
                prev_score: hist.length ? hist[0].score : null, delta: hist.length && comp.score !== null ? r1(comp.score - hist[0].score) : null,
                history: hist.map(h => h.score).reverse(),
                recommendation: rec, followup: F.has(e.staff_id) ? { status: F.get(e.staff_id).status, note: F.get(e.staff_id).note, owner: F.get(e.staff_id).owner, at: F.get(e.staff_id).created_at } : null
            };
        });
        return { cfg, rows };
    }


    app.locals.computeInsights = computeInsights;

    /* ---------- 如果…会怎样：模拟加薪 / 取消加班 / 降低工时 ---------- */
    const axios = require('axios');
    app.post('/api/hr/turnover/whatif/:staffId', async (req, res) => {
        try {
            const id = String(req.params.staffId).trim(), b = req.body || {};
            const raise = Math.max(0, Math.min(100, num(b.raise_pct) || 0));
            const noOt = !!b.remove_overtime;
            const hoursCut = Math.max(0, Math.min(40, num(b.hours_cut_pct) || 0));
            const { cfg, rows } = await computeInsights();
            const row = rows.find(r => r.staff_id === id);
            if (!row) return res.status(404).json({ success: false, error: 'Employee not found or not an active employee.' });
            const ec = engineCfg(cfg);
            // 行为侧：把工时 / 长工作日按比例降低后重新计算
            const sig = await q(`SELECT COUNT(*) AS days, SUM(LOWER(status)='late') AS late, AVG(total_hours) AS avg_hours, SUM(TIME_TO_SEC(clock_out) >= 68400) AS long_days
                                 FROM attendance WHERE staff_id = ? AND work_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY)`, [id]).catch(() => [{}]);
            const a = sig[0] || {};
            const base = row.factors.reduce((o, f) => (o[f.key] = f, o), {});
            const f = 1 - hoursCut / 100;
            let behaviorAfter = row.behavior_score;
            if (a.days >= 10 && hoursCut > 0) {
                const scaledAvg = a.avg_hours === null ? null : Number(a.avg_hours) * f;
                const longRate = (Number(a.long_days || 0) * f) / a.days;
                let p = Math.min(1, longRate / 0.4) * 10;
                if (scaledAvg !== null) p += Math.max(0, Math.min(1, (scaledAvg - 8.5) / 2)) * 5;
                behaviorAfter = Math.max(0, r1(row.behavior_score - (base.overtime ? base.overtime.points : 0) + p));
            }
            // 模型侧：改 MonthlyIncome / OverTime 后重新问 AI 服务
            let modelAfter = row.model_score, modelUsed = false, note = null;
            if (row.model_score !== null && (raise > 0 || noOt)) {
                const [prof] = await q(`SELECT * FROM employee_ai_profiles WHERE staff_id = ?`, [id]).catch(() => []);
                if (prof) {
                    const data = { ...prof }; ['staff_id', 'id', 'created_at', 'updated_at'].forEach(k => delete data[k]);
                    if (raise > 0 && data.MonthlyIncome !== undefined) data.MonthlyIncome = Math.round(Number(data.MonthlyIncome) * (1 + raise / 100));
                    if (noOt) data.OverTime = 'No';
                    try { const r = await axios.post('http://127.0.0.1:5000/predict', data, { timeout: 8000 }); modelAfter = Number(r.data.risk_score); modelUsed = true; }
                    catch (e) { note = 'AI service is not running, so the model part of the score could not be re-estimated.'; }
                } else note = 'No approved AI profile for this person, so only behaviour signals were simulated.';
            }
            const beh = { ...{ score: behaviorAfter }, confidence: row.confidence };
            const comp = (modelAfter === null && row.model_score === null && !row.composite_score) ? { score: behaviorAfter } : E.composite(modelAfter, beh, ec);
            let after = r1(comp.score);
            // If the AI service or the AI profile is missing, the pay / overtime part cannot be re-estimated by the model.
            // Use a simple, clearly labelled rule of thumb so the simulator still gives a useful answer.
            if (!modelUsed && (raise > 0 || noOt) && row.composite_score !== null) {
                const drop = Math.min(12, raise * 0.4) + (noOt ? 4 : 0);
                after = r1(Math.max(0, after - drop));
                note = (note ? note + ' ' : '') + 'Pay and overtime effects are a rough rule of thumb (about 4 points per 10% raise and 4 points for no overtime), not the AI model.';
            }
            res.json({ success: true, staff_id: id, name: row.name,
                before: { composite: row.composite_score, model: row.model_score, behavior: row.behavior_score, level: row.risk_level },
                after: { composite: after, model: modelAfter, behavior: behaviorAfter, level: E.levelOf(after, ec) },
                delta: row.composite_score === null ? null : r1(after - row.composite_score), modelReestimated: modelUsed, note,
                disclaimer: 'Estimate only. It shows how the score would move if the inputs change; it does not guarantee the person will stay.' });
        } catch (e) { fail(res, e, 'Unable to run the what-if simulation.'); }
    });

    app.get('/api/hr/turnover/insights', async (req, res) => {
        try {
            const { cfg, rows } = await computeInsights();
            const lv = { High: 0, Medium: 0, Low: 0, 'Not analysed': 0 };
            rows.forEach(r => lv[r.risk_level]++);
            const dmap = {};
            rows.filter(r => r.composite_score !== null).forEach(r => (dmap[r.department] = dmap[r.department] || []).push(r));
            const departments = Object.entries(dmap).map(([name, rs]) => ({ name, count: rs.length, avg: avg(rs.map(r => r.composite_score)), high: rs.filter(r => r.risk_level === 'High').length }))
                .sort((a, b) => b.avg - a.avg);
            const open = rows.filter(r => r.followup && ['Open', 'In Progress'].includes(r.followup.status)).length;
            const needsAction = rows.filter(r => r.risk_level === 'High' && (!r.followup || !['Open', 'In Progress', 'Retained'].includes(r.followup.status))).length;
            res.json({ success: true, thresholds: { high: cfg.risk_high, medium: cfg.risk_medium, model_weight: cfg.model_weight }, levels: lv, departments, open_followups: open, high_without_action: needsAction, employees: rows });
        } catch (e) { fail(res, e, 'Unable to compute turnover insights.'); }
    });

    // 保存今天的风险快照（用来画趋势线）；同一天重复执行会覆盖
    app.post('/api/hr/turnover/snapshot', async (req, res) => {
        try {
            const { rows } = await computeInsights();
            let saved = 0;
            for (const r of rows) {
                if (r.composite_score === null) continue;
                await q(`INSERT INTO turnover_risk_snapshots (staff_id, snap_date, model_score, behavior_score, composite_score, risk_level, factors)
                         VALUES (?, CURDATE(), ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE model_score = VALUES(model_score), behavior_score = VALUES(behavior_score),
                           composite_score = VALUES(composite_score), risk_level = VALUES(risk_level), factors = VALUES(factors)`,
                    [r.staff_id, r.model_score, r.behavior_score, r.composite_score, r.risk_level, JSON.stringify(r.factors)]);
                saved++;
            }
            res.json({ success: true, saved });
        } catch (e) { fail(res, e, 'Unable to save risk snapshot.'); }
    });

    app.get('/api/hr/turnover/history/:staffId', async (req, res) => {
        try {
            const id = String(req.params.staffId).trim();
            const snaps = await q(`SELECT snap_date, model_score, behavior_score, composite_score, risk_level FROM turnover_risk_snapshots WHERE staff_id = ? ORDER BY snap_date DESC LIMIT 24`, [id]);
            const follow = await q(`SELECT id, status, note, owner, created_at FROM turnover_followups WHERE staff_id = ? ORDER BY id DESC LIMIT 20`, [id]);
            res.json({ success: true, snapshots: snaps.reverse(), followups: follow });
        } catch (e) { fail(res, e, 'Unable to load history.'); }
    });

    const FOLLOW = ['Open', 'In Progress', 'Retained', 'Resigned', 'Dismissed'];
    app.post('/api/hr/turnover/followup', async (req, res) => {
        const id = String(req.body.staff_id || '').trim(), status = String(req.body.status || '').trim();
        const note = String(req.body.note || '').trim().slice(0, 1000), owner = String(req.body.owner || '').trim().slice(0, 100);
        if (!id || !FOLLOW.includes(status)) return res.status(400).json({ success: false, error: 'Staff ID and a valid status are required.' });
        try {
            const [u] = await q(`SELECT staff_id FROM users WHERE staff_id = ?`, [id]);
            if (!u) return res.status(404).json({ success: false, error: 'Employee not found.' });
            await q(`INSERT INTO turnover_followups (staff_id, status, note, owner) VALUES (?, ?, ?, ?)`, [id, status, note || null, owner || null]);
            if (status === 'Resigned') {
                await q(`UPDATE users SET employment_status = 'Resigned' WHERE staff_id = ?`, [id]);
                // 记录离职日期/原因（如果表里有这两列），这样 Analytics 的真实离职率才算得出来
                await q(`UPDATE users SET resignation_date = COALESCE(resignation_date, CURDATE()), resignation_reason = COALESCE(resignation_reason, ?) WHERE staff_id = ?`,
                    [note || null, id]).catch(() => {});
            }
            res.json({ success: true });
        } catch (e) { fail(res, e, 'Unable to save follow-up.'); }
    });

    /* ---------- Workforce Analytics ---------- */
    const monthKey = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const monthsBack = n => { const out = [], now = new Date(); for (let i = n - 1; i >= 0; i--) out.push(new Date(now.getFullYear(), now.getMonth() - i, 1)); return out; };

    app.get('/api/hr/analytics/overview', async (req, res) => {
        const months = [6, 12, 24].includes(Number(req.query.months)) ? Number(req.query.months) : 12;
        const dept = String(req.query.dept || '').trim();
        try {
            let users;
            try {
                users = await q(`SELECT staff_id, COALESCE(NULLIF(TRIM(department), ''), 'Unassigned') AS department, join_date, created_at,
                                        resignation_date, resignation_reason, LOWER(COALESCE(TRIM(employment_status), 'active')) AS status
                                 FROM users WHERE LOWER(TRIM(role)) = 'employee'`);
            } catch (e) {
                users = await q(`SELECT staff_id, COALESCE(NULLIF(TRIM(department), ''), 'Unassigned') AS department, join_date, created_at,
                                        NULL AS resignation_date, NULL AS resignation_reason, LOWER(COALESCE(TRIM(employment_status), 'active')) AS status
                                 FROM users WHERE LOWER(TRIM(role)) = 'employee'`);
            }
            const allDepts = [...new Set(users.map(u => u.department))].sort();
            const emps = users.map(u => ({ ...u,
                start: u.join_date ? new Date(u.join_date) : (u.created_at ? new Date(u.created_at) : null),
                end: u.resignation_date ? new Date(u.resignation_date) : null,
                endForHc: u.resignation_date ? new Date(u.resignation_date) : (u.status === 'resigned' ? new Date() : null),
                resigned: u.status === 'resigned' })).filter(u => !dept || u.department === dept);

            const slots = monthsBack(months);
            const eom = d => new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59);
            const labels = slots.map(monthKey);
            const headcount = slots.map(d => emps.filter(u => u.start && u.start <= eom(d) && !(u.endForHc && u.endForHc <= eom(d))).length);
            const hires = slots.map(d => emps.filter(u => u.start && monthKey(u.start) === monthKey(d)).length);
            const leavers = slots.map(d => emps.filter(u => u.end && monthKey(u.end) === monthKey(d)).length);
            const rate = slots.map((d, i) => { const base = (headcount[i] + (i ? headcount[i - 1] : headcount[i])) / 2; return base ? r1(leavers[i] / base * 100) : 0; });

            const active = emps.filter(u => !u.resigned);
            const from = slots[0];
            const leavers12 = emps.filter(u => u.end && u.end >= from).length;
            const avgHc = headcount.length ? headcount.reduce((a, b) => a + b, 0) / headcount.length : 0;
            const now = Date.now(), yrs = u => (now - u.start.getTime()) / (365.25 * 864e5);
            const withStart = active.filter(u => u.start);
            const tenure = [['< 1 yr', 0, 1], ['1-3 yrs', 1, 3], ['3-5 yrs', 3, 5], ['5-10 yrs', 5, 10], ['10+ yrs', 10, 999]]
                .map(([label, lo, hi]) => ({ label, count: withStart.filter(u => yrs(u) >= lo && yrs(u) < hi).length }));
            const reasons = {};
            emps.filter(u => u.end && u.end >= from).forEach(u => { const k = (u.resignation_reason || 'Not recorded').trim() || 'Not recorded'; reasons[k] = (reasons[k] || 0) + 1; });

            // 考勤 / 请假（按月）
            const dparams = dept ? [months, dept] : [months];
            const dwhere = dept ? `AND COALESCE(NULLIF(TRIM(u.department), ''), 'Unassigned') = ?` : '';
            const att = await q(`SELECT DATE_FORMAT(a.work_date, '%Y-%m') AS m, COUNT(*) AS n, SUM(LOWER(a.status) = 'late') AS late, AVG(a.total_hours) AS hrs
                                 FROM attendance a JOIN users u ON u.staff_id = a.staff_id
                                 WHERE LOWER(TRIM(u.role)) = 'employee' AND a.work_date >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL ? - 1 MONTH) ${dwhere}
                                 GROUP BY m`, dparams).catch(() => []);
            const lv = await q(`SELECT DATE_FORMAT(la.start_date, '%Y-%m') AS m, SUM(la.days) AS d
                                FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                                WHERE LOWER(TRIM(u.role)) = 'employee' AND LOWER(TRIM(la.status)) = 'approved'
                                  AND la.start_date >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL ? - 1 MONTH) ${dwhere}
                                GROUP BY m`, dparams).catch(() => []);
            const am = new Map(att.map(r => [r.m, r])), lm = new Map(lv.map(r => [r.m, r]));

            // 部门表 + 风险
            let risk = { rows: [] };
            try { risk = await computeInsights(); } catch (e) { /* 风险数据不可用时跳过 */ }
            const riskBy = new Map(risk.rows.map(r => [r.staff_id, r]));
            const deptTable = allDepts.filter(d => !dept || d === dept).map(d => {
                const all = users.filter(u => u.department === d), act = all.filter(u => u.status !== 'resigned');
                const lv12 = all.filter(u => u.resignation_date && new Date(u.resignation_date) >= from).length;
                const rs = act.map(u => riskBy.get(u.staff_id)).filter(r => r && r.composite_score !== null);
                const st = act.filter(u => u.join_date || u.created_at).map(u => (now - new Date(u.join_date || u.created_at).getTime()) / (365.25 * 864e5));
                return { name: d, headcount: act.length, leavers: lv12, turnover_rate: act.length + lv12 ? r1(lv12 / (act.length + lv12 / 2) * 100) : 0,
                         avg_tenure: st.length ? r1(st.reduce((a, b) => a + b, 0) / st.length) : null,
                         avg_risk: rs.length ? r1(rs.reduce((a, r) => a + r.composite_score, 0) / rs.length) : null, high_risk: rs.filter(r => r.risk_level === 'High').length };
            }).sort((a, b) => b.headcount - a.headcount);
            const levels = { High: 0, Medium: 0, Low: 0, 'Not analysed': 0 };
            risk.rows.filter(r => !dept || r.department === dept).forEach(r => levels[r.risk_level]++);

            res.json({
                success: true, months, dept, departments: allDepts,
                summary: {
                    headcount: active.length, new_hires: emps.filter(u => u.start && u.start >= from).length, leavers: leavers12,
                    turnover_rate: avgHc ? r1(leavers12 / avgHc * 100) : 0,
                    avg_tenure: withStart.length ? r1(withStart.reduce((s, u) => s + yrs(u), 0) / withStart.length) : null,
                    resigned_without_date: emps.filter(u => u.resigned && !u.end).length
                },
                trend: { labels, headcount, hires, leavers, turnover_rate: rate },
                attendance: { late_rate: labels.map(l => am.has(l) && am.get(l).n ? r1(Number(am.get(l).late || 0) / Number(am.get(l).n) * 100) : null),
                              avg_hours: labels.map(l => am.has(l) && am.get(l).hrs !== null ? r1(Number(am.get(l).hrs)) : null) },
                leave_days: labels.map(l => lm.has(l) ? r1(Number(lm.get(l).d || 0)) : 0),
                tenure, reasons: Object.entries(reasons).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
                department_table: deptTable, risk_levels: levels
            });
        } catch (e) { fail(res, e, 'Unable to load analytics.'); }
    });

    // 训练脚本(dataset/train_model.py)导出的模型指标
    app.get('/api/hr/turnover/model-metrics', (req, res) => {
        const file = path.join(__dirname, '..', 'dataset', 'model_metrics.json');
        fs.readFile(file, 'utf8', (err, txt) => {
            if (err) return res.json({ success: false, error: 'model_metrics.json not found. Run dataset/train_model.py once to generate it.' });
            try { res.json({ success: true, metrics: JSON.parse(txt) }); } catch (e) { res.json({ success: false, error: 'model_metrics.json is invalid.' }); }
        });
    });

    /* ---------- HR Dashboard 补充数据 ---------- */
    app.get('/api/hr/dashboard/extra', async (req, res) => {
        try {
            const safe = (sql, p = []) => q(sql, p).catch(() => []);
            const active = `LOWER(COALESCE(TRIM(u.employment_status),'active')) <> 'resigned'`;
            const [today, trend, dept, roles, pipe, upcoming, joiners, leavers, pending, anniv, onLeaveRow] = await Promise.all([
                safe(`SELECT COUNT(DISTINCT a.staff_id) AS clocked, SUM(LOWER(a.status) = 'late') AS late
                      FROM attendance a JOIN users u ON u.staff_id = a.staff_id
                      WHERE a.work_date = CURDATE() AND LOWER(TRIM(u.role)) = 'employee'`),
                safe(`SELECT a.work_date AS d, SUM(LOWER(a.status) = 'present') AS present, SUM(LOWER(a.status) = 'late') AS late
                      FROM attendance a JOIN users u ON u.staff_id = a.staff_id
                      WHERE a.work_date >= DATE_SUB(CURDATE(), INTERVAL 13 DAY) AND LOWER(TRIM(u.role)) = 'employee'
                      GROUP BY a.work_date ORDER BY a.work_date`),
                safe(`SELECT COALESCE(NULLIF(TRIM(u.department),''),'Unassigned') AS department, COUNT(*) AS n
                      FROM users u WHERE ${active} GROUP BY department ORDER BY n DESC`),
                safe(`SELECT LOWER(TRIM(u.role)) AS role, COUNT(*) AS n FROM users u WHERE ${active} GROUP BY LOWER(TRIM(u.role))`),
                safe(`SELECT status, COUNT(*) AS n FROM candidates GROUP BY status`),
                safe(`SELECT la.staff_id, u.name, u.department, la.leave_type, la.start_date, la.end_date, la.days
                      FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                      WHERE LOWER(la.status) = 'approved' AND la.end_date >= CURDATE() AND la.start_date <= DATE_ADD(CURDATE(), INTERVAL 7 DAY)
                      ORDER BY la.start_date LIMIT 8`),
                safe(`SELECT COUNT(*) AS n FROM users u WHERE u.join_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')`),
                safe(`SELECT COUNT(*) AS n FROM users u WHERE u.resignation_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')`),
                safe(`SELECT COUNT(*) AS n FROM leave_applications WHERE LOWER(status) = 'pending'`),
                safe(`SELECT u.staff_id, u.name, u.department, u.join_date, TIMESTAMPDIFF(YEAR, u.join_date, CURDATE()) + 1 AS years
                      FROM users u WHERE ${active} AND u.join_date IS NOT NULL AND MONTH(u.join_date) = MONTH(CURDATE())
                        AND YEAR(u.join_date) < YEAR(CURDATE()) ORDER BY DAY(u.join_date) LIMIT 6`),
                safe(`SELECT COUNT(DISTINCT la.staff_id) AS n FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                      WHERE LOWER(la.status) = 'approved' AND CURDATE() BETWEEN la.start_date AND la.end_date AND LOWER(TRIM(u.role)) = 'employee'`)
            ]);
            const headcount = roles.reduce((s, r) => s + Number(r.n), 0);
            const emps = Number((roles.find(r => r.role === 'employee') || {}).n || 0);
            const clocked = Number((today[0] || {}).clocked || 0), late = Number((today[0] || {}).late || 0);
            const onLeave = Number((onLeaveRow[0] || {}).n || 0);
            res.json({
                success: true,
                today: { clocked, late, absentOrNotYet: Math.max(0, emps - clocked - onLeave), employees: emps },
                headcount, attendanceTrend: trend, departments: dept, roles, pipeline: pipe, upcomingLeaves: upcoming,
                joinersThisMonth: Number((joiners[0] || {}).n || 0), leaversThisMonth: Number((leavers[0] || {}).n || 0),
                pendingLeaves: Number((pending[0] || {}).n || 0), anniversaries: anniv
            });
        } catch (e) { console.error('dashboard extra error:', e); res.status(500).json({ success: false, error: 'Unable to load dashboard extras.', details: e.message }); }
    });

};
