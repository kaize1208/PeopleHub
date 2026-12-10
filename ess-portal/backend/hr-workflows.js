// PeopleHub 批次 B：入职/离职清单、目标 + 1 对 1、补卡、报销、资料变更审核、薪资公平性、月度报告邮件。
// 依赖 exec-portal.js（登录/权限）与 core-features.js（通知）。
const path = require('path');
const fs = require('fs');
const multer = require('multer');

/* ---------- 早期中间件：敏感资料修改改为「提交申请，HR 审核后生效」 ---------- */
const SENSITIVE = { bank_account: 'Bank account', bank_name: 'Bank name', address: 'Address', guardian_name: 'Emergency contact name', guardian_phone: 'Emergency contact phone', emergency_contact_name: 'Emergency contact name', emergency_contact_phone: 'Emergency contact phone' };
let getDb = () => { throw new Error('Database not ready'); };
const Q = (sql, params = []) => new Promise((ok, no) => getDb().query(sql, params, (e, r) => e ? no(e) : ok(r)));

function early(app, dbGetter) {
    getDb = dbGetter;
    app.put('/api/profile/:staffId', async (req, res, next) => {
        try {
            const staffId = String(req.params.staffId || '').trim();
            const body = req.body || {};
            const fields = Object.keys(SENSITIVE).filter(f => body[f] !== undefined);
            if (!fields.length) return next();
            const [u] = await Q(`SELECT * FROM users WHERE staff_id = ?`, [staffId]);
            if (!u) return next();
            if (['hr', 'hr_admin'].includes(String(u.role).toLowerCase().trim())) return next();   // HR 自己的资料直接生效
            await Q(`CREATE TABLE IF NOT EXISTS profile_change_requests (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, field VARCHAR(40) NOT NULL,
                     old_value TEXT NULL, new_value TEXT NULL, status VARCHAR(12) NOT NULL DEFAULT 'Pending', decided_by VARCHAR(50) NULL, decided_at DATETIME NULL,
                     decision_note VARCHAR(255) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id), INDEX (status))`);
            const submitted = [];
            for (const f of fields) {
                const nv = String(body[f] ?? '').trim(), ov = String(u[f] ?? '').trim();
                delete body[f];
                if (nv === ov) continue;
                await Q(`DELETE FROM profile_change_requests WHERE staff_id = ? AND field = ? AND status = 'Pending'`, [staffId, f]);
                await Q(`INSERT INTO profile_change_requests (staff_id, field, old_value, new_value) VALUES (?,?,?,?)`, [staffId, f, ov, nv.slice(0, 500)]);
                submitted.push(SENSITIVE[f]);
            }
            if (submitted.length && app.locals.notifyRole) app.locals.notifyRole('hr', 'request', 'Profile change to review', `${u.name} asked to change: ${submitted.join(', ')}.`, 'hr-requests.html');
            const remaining = Object.keys(body).filter(k => !['currentPassword'].includes(k) && body[k] !== undefined);
            if (!remaining.length) {
                return res.json({ message: submitted.length ? `Submitted for HR review: ${submitted.join(', ')}. The change applies once HR approves it.` : 'No changes provided', pendingReview: submitted });
            }
            const origJson = res.json.bind(res);
            res.json = payload => { if (submitted.length && payload && !payload.error) payload.message = `${payload.message || 'Profile updated.'} Sent to HR for review: ${submitted.join(', ')}.`; return origJson(payload); };
            next();
        } catch (e) { console.error('profile diversion error:', e.message); next(); }
    });
}

module.exports = function register(app, db) {
    const px = app.locals.px;
    const { q, wrap, isHr, isExec, teamWhere, inTeam } = px;
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const r1 = v => Math.round(v * 10) / 10;
    const ACTIVE = `LOWER(COALESCE(TRIM(u.employment_status),'active')) <> 'resigned'`;
    const notify = (...a) => app.locals.notify && app.locals.notify(...a);

    // 新增主管权限项（HR 面板里可开关）
    px.CATALOG.splice(7, 0,
        { key: 'oneonone.manage', group: 'Performance', label: 'Team goals & 1-on-1 notes', desc: 'Set goals with team members and keep 1-on-1 notes.', def: { executive: 1, director: 1 } },
        { key: 'attendance.approve_corrections', group: 'Attendance', label: 'Approve attendance corrections', desc: 'Missed clock-in/out requests from the team.', def: { executive: 1, director: 1 } },
        { key: 'claim.approve', group: 'Payroll', label: 'Approve team expense claims', desc: 'First approval; HR pays the claim.', def: { executive: 1, director: 1 } });

    /* ---------- 表 ---------- */
    const ready = (async () => {
        await app.locals.execReady;
        const stmts = [
            `CREATE TABLE IF NOT EXISTS checklist_templates (id INT AUTO_INCREMENT PRIMARY KEY, type VARCHAR(12) NOT NULL, title VARCHAR(150) NOT NULL, sort_order INT NOT NULL DEFAULT 0)`,
            `CREATE TABLE IF NOT EXISTS checklist_runs (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, type VARCHAR(12) NOT NULL,
                status VARCHAR(10) NOT NULL DEFAULT 'Open', due_date DATE NULL, started_by VARCHAR(50) NULL, started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME NULL, INDEX (staff_id), INDEX (status))`,
            `CREATE TABLE IF NOT EXISTS checklist_items (id INT AUTO_INCREMENT PRIMARY KEY, run_id INT NOT NULL, title VARCHAR(150) NOT NULL, sort_order INT NOT NULL DEFAULT 0,
                done TINYINT(1) NOT NULL DEFAULT 0, done_by VARCHAR(50) NULL, done_at DATETIME NULL, note VARCHAR(255) NULL, INDEX (run_id))`,
            `CREATE TABLE IF NOT EXISTS kpi_goals (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, period VARCHAR(20) NOT NULL, title VARCHAR(150) NOT NULL,
                description VARCHAR(500) NULL, target VARCHAR(120) NULL, progress TINYINT NOT NULL DEFAULT 0, status VARCHAR(12) NOT NULL DEFAULT 'Draft',
                created_by VARCHAR(50) NULL, agreed_by VARCHAR(50) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                INDEX (staff_id, period))`,
            `CREATE TABLE IF NOT EXISTS one_on_ones (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, manager_id VARCHAR(50) NULL, meeting_date DATE NOT NULL,
                mood TINYINT NULL, summary TEXT NULL, action_items TEXT NULL, next_date DATE NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id, meeting_date))`,
            `CREATE TABLE IF NOT EXISTS attendance_corrections (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, work_date DATE NOT NULL,
                req_clock_in TIME NULL, req_clock_out TIME NULL, reason VARCHAR(300) NOT NULL, status VARCHAR(12) NOT NULL DEFAULT 'Pending',
                decided_by VARCHAR(50) NULL, decided_at DATETIME NULL, decision_note VARCHAR(255) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id), INDEX (status))`,
            `CREATE TABLE IF NOT EXISTS claims (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, claim_type VARCHAR(40) NOT NULL, amount DECIMAL(10,2) NOT NULL,
                claim_date DATE NOT NULL, description VARCHAR(500) NULL, receipt_path VARCHAR(255) NULL, status VARCHAR(20) NOT NULL DEFAULT 'Pending Manager',
                mgr_by VARCHAR(50) NULL, mgr_at DATETIME NULL, mgr_note VARCHAR(255) NULL, hr_by VARCHAR(50) NULL, hr_at DATETIME NULL, hr_note VARCHAR(255) NULL,
                paid_month DATE NULL, payroll_synced TINYINT(1) NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id), INDEX (status))`,
            `CREATE TABLE IF NOT EXISTS profile_change_requests (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL, field VARCHAR(40) NOT NULL,
                old_value TEXT NULL, new_value TEXT NULL, status VARCHAR(12) NOT NULL DEFAULT 'Pending', decided_by VARCHAR(50) NULL, decided_at DATETIME NULL,
                decision_note VARCHAR(255) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id), INDEX (status))`,
            `CREATE TABLE IF NOT EXISTS report_log (period CHAR(7) PRIMARY KEY, sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, recipients INT NOT NULL DEFAULT 0)`
        ];
        for (const s of stmts) await q(s);
        const [{ n }] = await q(`SELECT COUNT(*) AS n FROM checklist_templates`);
        if (!Number(n)) {
            const on = ['Sign employment contract', 'Submit IC / passport copy and bank details', 'Issue laptop and equipment', 'Create email and system accounts',
                        'Orientation and policy briefing', 'Introduce team and assign a buddy', 'Agree probation goals with manager'];
            const off = ['Resignation letter received and acknowledged', 'Handover document completed', 'Knowledge transfer signed off by manager', 'Return laptop, access card and equipment',
                         'Disable email and system accounts', 'Final payslip and leave balance settled', 'Exit interview completed'];
            let i = 0;
            for (const t of on) await q(`INSERT INTO checklist_templates (type, title, sort_order) VALUES ('onboarding', ?, ?)`, [t, i++]);
            i = 0;
            for (const t of off) await q(`INSERT INTO checklist_templates (type, title, sort_order) VALUES ('offboarding', ?, ?)`, [t, i++]);
        }
    })().catch(e => console.error('hr-workflows migration error:', e.message));
    app.locals.wfReady = ready;
    const W = (needs, fn) => wrap(needs, async (req, res) => { await ready; return fn(req, res); });
    const todayStr = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);   // 马来西亚日期

    /* =========================================================
       入职 / 离职清单（HR）
       ========================================================= */
    app.get('/api/hr/checklists/templates', W('hr', async (req, res) => {
        res.json({ success: true, templates: await q(`SELECT id, type, title, sort_order FROM checklist_templates ORDER BY type, sort_order, id`) });
    }));
    app.put('/api/hr/checklists/templates/:type', W('hr', async (req, res) => {
        const type = req.params.type;
        if (!['onboarding', 'offboarding'].includes(type)) return res.status(400).json({ success: false, error: 'Unknown checklist type.' });
        const items = (Array.isArray(req.body.items) ? req.body.items : []).map(x => String(x).trim()).filter(Boolean).slice(0, 30);
        if (!items.length) return res.status(400).json({ success: false, error: 'A checklist needs at least one item.' });
        await q(`DELETE FROM checklist_templates WHERE type = ?`, [type]);
        for (let i = 0; i < items.length; i++) await q(`INSERT INTO checklist_templates (type, title, sort_order) VALUES (?,?,?)`, [type, items[i].slice(0, 150), i]);
        res.json({ success: true });
    }));
    app.get('/api/hr/checklists', W('hr', async (req, res) => {
        const st = ['Open', 'Done'].includes(req.query.status) ? req.query.status : null;
        const rows = await q(`SELECT r.id, r.staff_id, u.name, u.department, u.position, r.type, r.status, r.due_date, r.started_at, r.completed_at,
                                     (SELECT COUNT(*) FROM checklist_items i WHERE i.run_id = r.id) AS total,
                                     (SELECT COUNT(*) FROM checklist_items i WHERE i.run_id = r.id AND i.done = 1) AS done
                              FROM checklist_runs r JOIN users u ON u.staff_id = r.staff_id ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.status = 'Done', r.id DESC LIMIT 200`, st ? [st] : []);
        res.json({ success: true, runs: rows });
    }));
    app.post('/api/hr/checklists', W('hr', async (req, res) => {
        const sid = String(req.body.staff_id || '').trim(), type = req.body.type;
        if (!['onboarding', 'offboarding'].includes(type)) return res.status(400).json({ success: false, error: 'Type must be onboarding or offboarding.' });
        const [u] = await q(`SELECT staff_id FROM users WHERE staff_id = ?`, [sid]);
        if (!u) return res.status(404).json({ success: false, error: 'Person not found.' });
        const [open] = await q(`SELECT id FROM checklist_runs WHERE staff_id = ? AND type = ? AND status = 'Open'`, [sid, type]);
        if (open) return res.status(409).json({ success: false, error: `An open ${type} checklist already exists for this person.` });
        const due = /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_date || '') ? req.body.due_date : null;
        const r = await q(`INSERT INTO checklist_runs (staff_id, type, due_date, started_by) VALUES (?,?,?,?)`, [sid, type, due, req.user.staff_id]);
        const tpl = await q(`SELECT title, sort_order FROM checklist_templates WHERE type = ? ORDER BY sort_order, id`, [type]);
        for (const t of tpl) await q(`INSERT INTO checklist_items (run_id, title, sort_order) VALUES (?,?,?)`, [r.insertId, t.title, t.sort_order]);
        res.json({ success: true, id: r.insertId });
    }));
    app.get('/api/hr/checklists/:id', W('hr', async (req, res) => {
        const id = Number(req.params.id);
        const [run] = await q(`SELECT r.*, u.name, u.department, u.position FROM checklist_runs r JOIN users u ON u.staff_id = r.staff_id WHERE r.id = ?`, [id]);
        if (!run) return res.status(404).json({ success: false, error: 'Checklist not found.' });
        const items = await q(`SELECT i.id, i.title, i.done, i.done_at, i.note, d.name AS done_by_name FROM checklist_items i LEFT JOIN users d ON d.staff_id = i.done_by WHERE i.run_id = ? ORDER BY i.sort_order, i.id`, [id]);
        res.json({ success: true, run, items });
    }));
    app.put('/api/hr/checklists/items/:id', W('hr', async (req, res) => {
        const id = Number(req.params.id);
        const [it] = await q(`SELECT run_id FROM checklist_items WHERE id = ?`, [id]);
        if (!it) return res.status(404).json({ success: false, error: 'Item not found.' });
        const done = req.body.done ? 1 : 0;
        await q(`UPDATE checklist_items SET done = ?, done_by = ?, done_at = ?, note = COALESCE(?, note) WHERE id = ?`,
            [done, done ? req.user.staff_id : null, done ? new Date() : null, req.body.note === undefined ? null : String(req.body.note).slice(0, 255), id]);
        const [c] = await q(`SELECT COUNT(*) AS total, SUM(done) AS done FROM checklist_items WHERE run_id = ?`, [it.run_id]);
        const complete = Number(c.total) > 0 && Number(c.done) === Number(c.total);
        await q(`UPDATE checklist_runs SET status = ?, completed_at = ? WHERE id = ?`, [complete ? 'Done' : 'Open', complete ? new Date() : null, it.run_id]);
        res.json({ success: true, complete });
    }));
    app.post('/api/hr/checklists/:id/items', W('hr', async (req, res) => {
        const title = String(req.body.title || '').trim();
        if (!title) return res.status(400).json({ success: false, error: 'Item text is required.' });
        const id = Number(req.params.id);
        await q(`INSERT INTO checklist_items (run_id, title, sort_order) VALUES (?,?, COALESCE((SELECT m FROM (SELECT MAX(sort_order) + 1 AS m FROM checklist_items WHERE run_id = ?) x), 0))`, [id, title.slice(0, 150), id]);
        await q(`UPDATE checklist_runs SET status = 'Open', completed_at = NULL WHERE id = ?`, [id]);
        res.json({ success: true });
    }));
    app.delete('/api/hr/checklists/:id', W('hr', async (req, res) => {
        const id = Number(req.params.id);
        await q(`DELETE FROM checklist_items WHERE run_id = ?`, [id]);
        await q(`DELETE FROM checklist_runs WHERE id = ?`, [id]);
        res.json({ success: true });
    }));

    /* =========================================================
       KPI 目标 + 1 对 1
       ========================================================= */
    const periodOk = p => /^[0-9A-Za-z_\- ]{3,20}$/.test(p || '');
    const canManage = async (user, staffId) => isHr(user) || (isExec(user) && await inTeam(user, staffId));

    app.get('/api/goals/mine', W(null, async (req, res) => {
        const rows = await q(`SELECT id, period, title, description, target, progress, status, created_by, created_at FROM kpi_goals WHERE staff_id = ? ORDER BY period DESC, id`, [req.user.staff_id]);
        res.json({ success: true, goals: rows });
    }));
    app.post('/api/goals', W(null, async (req, res) => {
        const b = req.body || {};
        const target = String(b.staff_id || req.user.staff_id).trim();
        const period = String(b.period || '').trim(), title = String(b.title || '').trim();
        if (!periodOk(period) || !title) return res.status(400).json({ success: false, error: 'A period (e.g. 2026-H2) and a title are required.' });
        const own = target === req.user.staff_id;
        if (!own) {
            if (!(await canManage(req.user, target))) return res.status(403).json({ success: false, error: 'You can only set goals for people in your team.' });
            if (isExec(req.user) && !req.perms) req.perms = await px.effectivePerms(req.user);
            if (isExec(req.user) && !req.perms['oneonone.manage']) return res.status(403).json({ success: false, error: 'Goal setting for the team is turned off for your account.' });
        }
        const r = await q(`INSERT INTO kpi_goals (staff_id, period, title, description, target, status, created_by, agreed_by) VALUES (?,?,?,?,?,?,?,?)`,
            [target, period, title.slice(0, 150), String(b.description || '').slice(0, 500) || null, String(b.target || '').slice(0, 120) || null, own ? 'Draft' : 'Agreed', req.user.staff_id, own ? null : req.user.staff_id]);
        if (!own) notify(target, 'goal', 'New goal set for you', `${req.user.name} set the goal "${title.slice(0, 80)}" for ${period}.`, 'goals.html');
        else { const ap = await app.locals.approversFor(req.user.staff_id); ap.forEach(id => notify(id, 'goal', 'Goal proposed', `${req.user.name} proposed the goal "${title.slice(0, 80)}".`, 'exec-team-goals.html')); }
        res.json({ success: true, id: r.insertId });
    }));
    app.put('/api/goals/:id', W(null, async (req, res) => {
        const id = Number(req.params.id), b = req.body || {};
        const [g] = await q(`SELECT * FROM kpi_goals WHERE id = ?`, [id]);
        if (!g) return res.status(404).json({ success: false, error: 'Goal not found.' });
        const own = g.staff_id === req.user.staff_id, mgr = !own && await canManage(req.user, g.staff_id);
        if (!own && !mgr) return res.status(403).json({ success: false, error: 'Not allowed.' });
        const sets = [], p = [];
        const final = ['Achieved', 'Missed'].includes(g.status);
        if (b.progress !== undefined && (own || mgr)) { const n = num(b.progress); if (n === null || n < 0 || n > 100) return res.status(400).json({ success: false, error: 'Progress must be 0-100.' }); sets.push('progress = ?'); p.push(Math.round(n)); }
        if (own && !final && g.status === 'Draft') {
            if (b.title !== undefined) { sets.push('title = ?'); p.push(String(b.title).slice(0, 150)); }
            if (b.description !== undefined) { sets.push('description = ?'); p.push(String(b.description).slice(0, 500)); }
            if (b.target !== undefined) { sets.push('target = ?'); p.push(String(b.target).slice(0, 120)); }
        }
        if (b.status !== undefined) {
            if (!['Draft', 'Agreed', 'Achieved', 'Missed'].includes(b.status)) return res.status(400).json({ success: false, error: 'Unknown status.' });
            if (!mgr) return res.status(403).json({ success: false, error: 'Only a manager or HR can agree a goal or close it.' });
            sets.push('status = ?'); p.push(b.status);
            if (b.status === 'Agreed') { sets.push('agreed_by = ?'); p.push(req.user.staff_id); }
            if (b.status === 'Achieved') { sets.push('progress = 100'); }
            notify(g.staff_id, 'goal', `Goal ${b.status.toLowerCase()}`, `"${g.title.slice(0, 80)}" was marked ${b.status.toLowerCase()} by ${req.user.name}.`, 'goals.html');
        }
        if (!sets.length) return res.json({ success: true, unchanged: true });
        await q(`UPDATE kpi_goals SET ${sets.join(', ')} WHERE id = ?`, [...p, id]);
        res.json({ success: true });
    }));
    app.delete('/api/goals/:id', W(null, async (req, res) => {
        const id = Number(req.params.id);
        const [g] = await q(`SELECT * FROM kpi_goals WHERE id = ?`, [id]);
        if (!g) return res.status(404).json({ success: false, error: 'Goal not found.' });
        const ok = (g.staff_id === req.user.staff_id && g.status === 'Draft') || await canManage(req.user, g.staff_id);
        if (!ok) return res.status(403).json({ success: false, error: 'Only draft goals can be removed by their owner.' });
        await q(`DELETE FROM kpi_goals WHERE id = ?`, [id]);
        res.json({ success: true });
    }));
    // 主管 / HR 查看某位成员的目标
    app.get('/api/team/goals/:staffId', W(null, async (req, res) => {
        const id = String(req.params.staffId).trim();
        if (!(await canManage(req.user, id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        res.json({ success: true, goals: await q(`SELECT id, period, title, description, target, progress, status, created_by FROM kpi_goals WHERE staff_id = ? ORDER BY period DESC, id`, [id]) });
    }));

    app.get('/api/me/oneonones', W(null, async (req, res) => {   // 员工只看到纪要和行动项（不含主管的情绪评分）
        res.json({ success: true, meetings: await q(`SELECT o.id, o.meeting_date, o.summary, o.action_items, o.next_date, m.name AS manager_name
                                                   FROM one_on_ones o LEFT JOIN users m ON m.staff_id = o.manager_id WHERE o.staff_id = ? ORDER BY o.meeting_date DESC LIMIT 30`, [req.user.staff_id]) });
    }));
    app.get('/api/team/oneonones/:staffId', W(null, async (req, res) => {
        const id = String(req.params.staffId).trim();
        if (!(await canManage(req.user, id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        res.json({ success: true, meetings: await q(`SELECT o.id, o.meeting_date, o.mood, o.summary, o.action_items, o.next_date, m.name AS manager_name
                                                   FROM one_on_ones o LEFT JOIN users m ON m.staff_id = o.manager_id WHERE o.staff_id = ? ORDER BY o.meeting_date DESC LIMIT 50`, [id]) });
    }));
    app.post('/api/team/oneonones', W(null, async (req, res) => {
        const b = req.body || {}, id = String(b.staff_id || '').trim();
        if (!(await canManage(req.user, id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        if (isExec(req.user)) { const perms = await px.effectivePerms(req.user); if (!perms['oneonone.manage']) return res.status(403).json({ success: false, error: 'Team 1-on-1 notes are turned off for your account.' }); }
        const date = /^\d{4}-\d{2}-\d{2}$/.test(b.meeting_date || '') ? b.meeting_date : todayStr();
        const mood = b.mood === undefined || b.mood === '' || b.mood === null ? null : Math.round(num(b.mood));
        if (mood !== null && (mood < 1 || mood > 5)) return res.status(400).json({ success: false, error: 'Mood must be 1-5.' });
        const summary = String(b.summary || '').trim();
        if (!summary) return res.status(400).json({ success: false, error: 'Please write a short summary of the conversation.' });
        const next = /^\d{4}-\d{2}-\d{2}$/.test(b.next_date || '') ? b.next_date : null;
        const r = await q(`INSERT INTO one_on_ones (staff_id, manager_id, meeting_date, mood, summary, action_items, next_date) VALUES (?,?,?,?,?,?,?)`,
            [id, req.user.staff_id, date, mood, summary.slice(0, 4000), String(b.action_items || '').slice(0, 2000) || null, next]);
        notify(id, 'oneonone', '1-on-1 notes saved', `${req.user.name} saved notes from your 1-on-1 on ${date}.`, 'goals.html');
        res.json({ success: true, id: r.insertId });
    }));

    /* =========================================================
       考勤补卡
       ========================================================= */
    const timeOk = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t || '');
    app.post('/api/corrections', W(null, async (req, res) => {
        const b = req.body || {};
        if (!/^\d{4}-\d{2}-\d{2}$/.test(b.work_date || '')) return res.status(400).json({ success: false, error: 'Choose the date to correct.' });
        const today = todayStr(), min = new Date(Date.now() + 8 * 3600e3 - 30 * 864e5).toISOString().slice(0, 10);
        if (b.work_date > today || b.work_date < min) return res.status(400).json({ success: false, error: 'You can only correct the last 30 days.' });
        if (!timeOk(b.clock_in) && !timeOk(b.clock_out)) return res.status(400).json({ success: false, error: 'Enter the correct clock-in and/or clock-out time (HH:MM).' });
        const reason = String(b.reason || '').trim();
        if (reason.length < 5) return res.status(400).json({ success: false, error: 'Please give a reason (at least 5 characters).' });
        const [dup] = await q(`SELECT id FROM attendance_corrections WHERE staff_id = ? AND work_date = ? AND status = 'Pending'`, [req.user.staff_id, b.work_date]);
        if (dup) return res.status(409).json({ success: false, error: 'You already have a pending request for that date.' });
        const r = await q(`INSERT INTO attendance_corrections (staff_id, work_date, req_clock_in, req_clock_out, reason) VALUES (?,?,?,?,?)`,
            [req.user.staff_id, b.work_date, timeOk(b.clock_in) ? b.clock_in : null, timeOk(b.clock_out) ? b.clock_out : null, reason.slice(0, 300)]);
        (await app.locals.approversFor(req.user.staff_id)).forEach(id => notify(id, 'attendance', 'Attendance correction request', `${req.user.name} asked to correct ${b.work_date}.`, 'exec-approvals.html'));
        res.json({ success: true, id: r.insertId });
    }));
    app.get('/api/corrections/mine', W(null, async (req, res) => {
        res.json({ success: true, requests: await q(`SELECT id, work_date, req_clock_in, req_clock_out, reason, status, decision_note, created_at FROM attendance_corrections WHERE staff_id = ? ORDER BY id DESC LIMIT 50`, [req.user.staff_id]) });
    }));
    const corrList = async (scopeSql, params, status) => q(`SELECT c.id, c.staff_id, u.name, u.department, c.work_date, c.req_clock_in, c.req_clock_out, c.reason, c.status, c.decision_note, c.created_at,
                                                          a.clock_in AS cur_in, a.clock_out AS cur_out
                                                   FROM attendance_corrections c JOIN users u ON u.staff_id = c.staff_id
                                                   LEFT JOIN attendance a ON a.staff_id = c.staff_id AND a.work_date = c.work_date
                                                   WHERE ${scopeSql}${status ? ' AND c.status = ?' : ''} ORDER BY c.status = 'Pending' DESC, c.id DESC LIMIT 200`, status ? [...params, status] : params);
    app.get('/api/exec/corrections', W('exec', async (req, res) => {
        if (!req.perms['attendance.approve_corrections']) return res.status(403).json({ success: false, error: 'You do not have permission for this action. Ask HR to enable it.' });
        const t = teamWhere(req.user);
        res.json({ success: true, requests: await corrList(t.sql, t.params, ['Pending', 'Approved', 'Rejected'].includes(req.query.status) ? req.query.status : null) });
    }));
    app.get('/api/hr/corrections', W('hr', async (req, res) => {
        res.json({ success: true, requests: await corrList('1 = 1', [], ['Pending', 'Approved', 'Rejected'].includes(req.query.status) ? req.query.status : null) });
    }));
    async function decideCorrection(req, res, scoped) {
        const id = Number(req.params.id), status = req.body.status;
        if (!['Approved', 'Rejected'].includes(status)) return res.status(400).json({ success: false, error: 'Status must be Approved or Rejected.' });
        const [c] = await q(`SELECT * FROM attendance_corrections WHERE id = ?`, [id]);
        if (!c) return res.status(404).json({ success: false, error: 'Request not found.' });
        if (c.status !== 'Pending') return res.status(409).json({ success: false, error: 'This request was already decided.' });
        if (c.staff_id === req.user.staff_id) return res.status(403).json({ success: false, error: 'You cannot approve your own request.' });
        if (scoped && !(await inTeam(req.user, c.staff_id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        if (status === 'Approved') {
            const [a] = await q(`SELECT clock_in, clock_out FROM attendance WHERE staff_id = ? AND work_date = ?`, [c.staff_id, c.work_date]);
            const tin = c.req_clock_in ? String(c.req_clock_in).slice(0, 5) : (a && a.clock_in ? String(a.clock_in).slice(0, 5) : null);
            const tout = c.req_clock_out ? String(c.req_clock_out).slice(0, 5) : (a && a.clock_out ? String(a.clock_out).slice(0, 5) : null);
            const hours = tin && tout && app.locals.calcHours ? Number(app.locals.calcHours(tin, tout).toFixed(2)) : null;
            const st = tin && tin > '09:00' ? 'Late' : 'Present';
            if (a) await q(`UPDATE attendance SET clock_in = ?, clock_out = ?, total_hours = ?, status = ? WHERE staff_id = ? AND work_date = ?`, [tin, tout, hours, st, c.staff_id, c.work_date]);
            else await q(`INSERT INTO attendance (staff_id, work_date, clock_in, clock_out, total_hours, status) VALUES (?,?,?,?,?,?)`, [c.staff_id, c.work_date, tin, tout, hours, st]);
        }
        await q(`UPDATE attendance_corrections SET status = ?, decided_by = ?, decided_at = NOW(), decision_note = ? WHERE id = ?`, [status, req.user.staff_id, String(req.body.note || '').slice(0, 255) || null, id]);
        notify(c.staff_id, 'attendance', `Attendance correction ${status.toLowerCase()}`, `Your correction for ${String(c.work_date).slice(0, 10)} was ${status.toLowerCase()} by ${req.user.name}.`, 'corrections.html');
        res.json({ success: true, message: `Correction ${status.toLowerCase()}.` });
    }
    app.put('/api/exec/corrections/:id', W('exec', async (req, res) => {
        if (!req.perms['attendance.approve_corrections']) return res.status(403).json({ success: false, error: 'You do not have permission for this action. Ask HR to enable it.' });
        return decideCorrection(req, res, true);
    }));
    app.put('/api/hr/corrections/:id', W('hr', (req, res) => decideCorrection(req, res, false)));

    /* =========================================================
       报销 Claims：员工 -> 主管 -> HR -> 付款（可并入工资单津贴）
       ========================================================= */
    const claimDir = path.join(__dirname, '../uploads/claims');
    try { fs.mkdirSync(claimDir, { recursive: true }); } catch (e) { /* ignore */ }
    const claimUpload = multer({
        storage: multer.diskStorage({ destination: claimDir, filename: (r, f, cb) => cb(null, `claim-${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(f.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '')}`) }),
        limits: { fileSize: 5 * 1024 * 1024 },
        fileFilter: (r, f, cb) => cb(['application/pdf', 'image/jpeg', 'image/png'].includes(f.mimetype) ? null : new Error('Receipt must be a PDF, JPG or PNG file.'), ['application/pdf', 'image/jpeg', 'image/png'].includes(f.mimetype))
    });
    const CLAIM_TYPES = ['Travel', 'Meals', 'Medical', 'Training', 'Office supplies', 'Other'];
    app.post('/api/claims', (req, res) => {
        claimUpload.single('receipt')(req, res, async err => {
            try {
                await ready;
                const user = await px.authUser(req);
                if (!user) return res.status(401).json({ success: false, error: 'Please sign in again.' });
                if (err) return res.status(400).json({ success: false, error: err.message });
                const b = req.body || {};
                const amount = num(b.amount);
                const drop = () => req.file && fs.unlink(req.file.path, () => {});
                if (!CLAIM_TYPES.includes(b.claim_type)) { drop(); return res.status(400).json({ success: false, error: 'Choose a claim type.' }); }
                if (amount === null || amount <= 0 || amount > 50000) { drop(); return res.status(400).json({ success: false, error: 'Enter an amount between 0.01 and 50,000.' }); }
                if (!/^\d{4}-\d{2}-\d{2}$/.test(b.claim_date || '') || b.claim_date > todayStr()) { drop(); return res.status(400).json({ success: false, error: 'Choose the date of the expense (not in the future).' }); }
                if (!req.file) return res.status(400).json({ success: false, error: 'Please attach the receipt.' });
                const approvers = await app.locals.approversFor(user.staff_id);
                const roles = approvers.length ? await q(`SELECT LOWER(TRIM(role)) AS role FROM users WHERE staff_id IN (?)`, [approvers]) : [];
                const needsMgr = user.role === 'employee' && roles.some(r => r.role !== 'hr');
                const r = await q(`INSERT INTO claims (staff_id, claim_type, amount, claim_date, description, receipt_path, status) VALUES (?,?,?,?,?,?,?)`,
                    [user.staff_id, b.claim_type, Number(amount.toFixed(2)), b.claim_date, String(b.description || '').slice(0, 500) || null, 'uploads/claims/' + req.file.filename, needsMgr ? 'Pending Manager' : 'Pending HR']);
                if (needsMgr) approvers.forEach(id => notify(id, 'claim', 'Expense claim to approve', `${user.name} claimed RM ${amount.toFixed(2)} (${b.claim_type}).`, 'exec-approvals.html'));
                else app.locals.notifyRole('hr', 'claim', 'Expense claim to review', `${user.name} claimed RM ${amount.toFixed(2)} (${b.claim_type}).`, 'hr-requests.html');
                res.json({ success: true, id: r.insertId, status: needsMgr ? 'Pending Manager' : 'Pending HR' });
            } catch (e) { console.error('claim error:', e); res.status(500).json({ success: false, error: 'Unable to save the claim.' }); }
        });
    });
    app.get('/api/claims/mine', W(null, async (req, res) => {
        res.json({ success: true, claims: await q(`SELECT id, claim_type, amount, claim_date, description, receipt_path, status, mgr_note, hr_note, paid_month, created_at FROM claims WHERE staff_id = ? ORDER BY id DESC LIMIT 100`, [req.user.staff_id]), types: CLAIM_TYPES });
    }));
    const claimSelect = `SELECT c.id, c.staff_id, u.name, u.department, c.claim_type, c.amount, c.claim_date, c.description, c.receipt_path, c.status, c.mgr_note, c.hr_note, c.paid_month, c.created_at, m.name AS mgr_name
                         FROM claims c JOIN users u ON u.staff_id = c.staff_id LEFT JOIN users m ON m.staff_id = c.mgr_by`;
    app.get('/api/exec/claims', W('exec', async (req, res) => {
        if (!req.perms['claim.approve']) return res.status(403).json({ success: false, error: 'You do not have permission for this action. Ask HR to enable it.' });
        const t = teamWhere(req.user);
        const st = req.query.status;
        res.json({ success: true, claims: await q(`${claimSelect} WHERE ${t.sql}${st ? ' AND c.status = ?' : ''} ORDER BY c.status = 'Pending Manager' DESC, c.id DESC LIMIT 200`, st ? [...t.params, st] : t.params) });
    }));
    app.put('/api/exec/claims/:id', W('exec', async (req, res) => {
        if (!req.perms['claim.approve']) return res.status(403).json({ success: false, error: 'You do not have permission for this action. Ask HR to enable it.' });
        const id = Number(req.params.id), status = req.body.status;
        if (!['Approved', 'Rejected'].includes(status)) return res.status(400).json({ success: false, error: 'Status must be Approved or Rejected.' });
        const [c] = await q(`SELECT * FROM claims WHERE id = ?`, [id]);
        if (!c) return res.status(404).json({ success: false, error: 'Claim not found.' });
        if (c.staff_id === req.user.staff_id) return res.status(403).json({ success: false, error: 'You cannot approve your own claim.' });
        if (!(await inTeam(req.user, c.staff_id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        if (c.status !== 'Pending Manager') return res.status(409).json({ success: false, error: 'This claim is not waiting for a manager.' });
        const next = status === 'Approved' ? 'Pending HR' : 'Rejected';
        await q(`UPDATE claims SET status = ?, mgr_by = ?, mgr_at = NOW(), mgr_note = ? WHERE id = ?`, [next, req.user.staff_id, String(req.body.note || '').slice(0, 255) || null, id]);
        notify(c.staff_id, 'claim', status === 'Approved' ? 'Claim approved by manager' : 'Claim rejected', status === 'Approved' ? `Your RM ${Number(c.amount).toFixed(2)} claim now waits for HR.` : `Your RM ${Number(c.amount).toFixed(2)} claim was rejected by ${req.user.name}.`, 'claims.html');
        if (next === 'Pending HR') app.locals.notifyRole('hr', 'claim', 'Expense claim to review', `A manager approved a RM ${Number(c.amount).toFixed(2)} claim.`, 'hr-requests.html');
        res.json({ success: true, message: status === 'Approved' ? 'Approved. Waiting for HR to pay.' : 'Claim rejected.' });
    }));
    app.get('/api/hr/claims', W('hr', async (req, res) => {
        const st = req.query.status;
        res.json({ success: true, claims: await q(`${claimSelect} ${st ? 'WHERE c.status = ?' : ''} ORDER BY FIELD(c.status,'Pending HR','Pending Manager','Approved','Paid','Rejected'), c.id DESC LIMIT 300`, st ? [st] : []) });
    }));
    app.put('/api/hr/claims/:id', W('hr', async (req, res) => {
        const id = Number(req.params.id), action = req.body.action, note = String(req.body.note || '').slice(0, 255) || null;
        const [c] = await q(`SELECT * FROM claims WHERE id = ?`, [id]);
        if (!c) return res.status(404).json({ success: false, error: 'Claim not found.' });
        if (action === 'reject') {
            if (['Paid', 'Rejected'].includes(c.status)) return res.status(409).json({ success: false, error: 'This claim is already closed.' });
            await q(`UPDATE claims SET status = 'Rejected', hr_by = ?, hr_at = NOW(), hr_note = ? WHERE id = ?`, [req.user.staff_id, note, id]);
            notify(c.staff_id, 'claim', 'Claim rejected', `Your RM ${Number(c.amount).toFixed(2)} claim was rejected by HR.${note ? ' ' + note : ''}`, 'claims.html');
            return res.json({ success: true, message: 'Claim rejected.' });
        }
        if (action === 'approve') {
            if (!['Pending HR', 'Pending Manager'].includes(c.status)) return res.status(409).json({ success: false, error: 'This claim cannot be approved now.' });
            await q(`UPDATE claims SET status = 'Approved', hr_by = ?, hr_at = NOW(), hr_note = ? WHERE id = ?`, [req.user.staff_id, note, id]);
            notify(c.staff_id, 'claim', 'Claim approved', `Your RM ${Number(c.amount).toFixed(2)} claim was approved and will be paid.`, 'claims.html');
            return res.json({ success: true, message: 'Approved. You can mark it paid when reimbursed.' });
        }
        if (action === 'pay') {
            if (c.status !== 'Approved') return res.status(409).json({ success: false, error: 'Approve the claim before paying it.' });
            let synced = 0, month = null;
            if (req.body.add_to_payroll) {
                if (!/^\d{4}-\d{2}$/.test(req.body.pay_month || '')) return res.status(400).json({ success: false, error: 'Choose the payroll month (YYYY-MM).' });
                month = req.body.pay_month + '-01';
                const [p] = await q(`SELECT id, allowances, gross_salary, net_salary, status FROM payroll_records WHERE staff_id = ? AND DATE_FORMAT(pay_month, '%Y-%m') = ? LIMIT 1`, [c.staff_id, req.body.pay_month]);
                if (!p) return res.status(409).json({ success: false, error: 'No payroll record exists for that month. Create it first, or pay the claim outside payroll.' });
                if (String(p.status).toLowerCase() === 'paid') return res.status(409).json({ success: false, error: 'That month is already paid. Pick a draft month or pay outside payroll.' });
                const amt = Number(c.amount);
                await q(`UPDATE payroll_records SET allowances = allowances + ?, gross_salary = gross_salary + ?, net_salary = net_salary + ?, remarks = CONCAT(COALESCE(remarks,''), ?) WHERE id = ?`,
                    [amt, amt, amt, ` [Claim #${id} RM ${amt.toFixed(2)}]`, p.id]);
                synced = 1;
            }
            await q(`UPDATE claims SET status = 'Paid', paid_month = ?, payroll_synced = ?, hr_by = COALESCE(hr_by, ?), hr_at = COALESCE(hr_at, NOW()), hr_note = COALESCE(?, hr_note) WHERE id = ?`, [month, synced, req.user.staff_id, note, id]);
            notify(c.staff_id, 'claim', 'Claim paid', `Your RM ${Number(c.amount).toFixed(2)} claim has been paid${synced ? ' with your ' + req.body.pay_month + ' payroll' : ''}.`, 'claims.html');
            return res.json({ success: true, message: synced ? 'Marked paid and added to payroll allowances.' : 'Marked paid.' });
        }
        res.status(400).json({ success: false, error: 'Unknown action.' });
    }));

    /* =========================================================
       资料变更审核（HR）
       ========================================================= */
    app.get('/api/profile-requests/mine', W(null, async (req, res) => {
        res.json({ success: true, requests: await q(`SELECT id, field, old_value, new_value, status, decision_note, created_at FROM profile_change_requests WHERE staff_id = ? ORDER BY id DESC LIMIT 30`, [req.user.staff_id]) });
    }));
    app.get('/api/hr/profile-requests', W('hr', async (req, res) => {
        const st = req.query.status;
        res.json({ success: true, requests: await q(`SELECT r.*, u.name, u.department FROM profile_change_requests r JOIN users u ON u.staff_id = r.staff_id ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.status = 'Pending' DESC, r.id DESC LIMIT 300`, st ? [st] : []), labels: SENSITIVE });
    }));
    app.put('/api/hr/profile-requests/:id', W('hr', async (req, res) => {
        const id = Number(req.params.id), status = req.body.status;
        if (!['Approved', 'Rejected'].includes(status)) return res.status(400).json({ success: false, error: 'Status must be Approved or Rejected.' });
        const [r] = await q(`SELECT * FROM profile_change_requests WHERE id = ?`, [id]);
        if (!r) return res.status(404).json({ success: false, error: 'Request not found.' });
        if (r.status !== 'Pending') return res.status(409).json({ success: false, error: 'This request was already decided.' });
        if (!SENSITIVE[r.field]) return res.status(400).json({ success: false, error: 'Unknown field.' });
        if (status === 'Approved') await q(`UPDATE users SET \`${r.field}\` = ? WHERE staff_id = ?`, [r.new_value, r.staff_id]);
        await q(`UPDATE profile_change_requests SET status = ?, decided_by = ?, decided_at = NOW(), decision_note = ? WHERE id = ?`, [status, req.user.staff_id, String(req.body.note || '').slice(0, 255) || null, id]);
        notify(r.staff_id, 'request', `Profile change ${status.toLowerCase()}`, `Your change to ${SENSITIVE[r.field]} was ${status.toLowerCase()} by HR.`, 'profile.html');
        res.json({ success: true });
    }));

    /* =========================================================
       薪资公平性（HR，且需要二次密码：路径在 /api/hr/payroll 之下）
       ========================================================= */
    app.get('/api/hr/payroll/equity', W('hr', async (req, res) => {
        const rows = await q(`SELECT u.staff_id, u.name, u.department, COALESCE(NULLIF(TRIM(u.position),''),'(No position)') AS position, u.join_date, p.basic_salary
                              FROM users u JOIN payroll_records p ON p.staff_id = u.staff_id
                              JOIN (SELECT staff_id, MAX(pay_month) AS m FROM payroll_records GROUP BY staff_id) l ON l.staff_id = p.staff_id AND l.m = p.pay_month
                              WHERE ${ACTIVE} AND LOWER(TRIM(u.role)) IN ('employee','executive')`);
        const threshold = Math.max(1, Math.min(50, num(req.query.threshold) || 10));
        const now = Date.now();
        const band = y => y < 2 ? '0-2 yrs' : y < 5 ? '2-5 yrs' : '5+ yrs';
        const med = a => { const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
        const people = rows.map(r => ({ ...r, basic_salary: Number(r.basic_salary), years: r.join_date ? r1((now - new Date(r.join_date).getTime()) / (365.25 * 864e5)) : null }));
        people.forEach(p => { p.band = p.years === null ? 'unknown' : band(p.years); });
        const groups = new Map(), byPos = new Map(), byDept = new Map(), byDeptBand = new Map();
        const push = (m, k, p) => { if (!m.has(k)) m.set(k, []); m.get(k).push(p); };
        people.forEach(p => { push(groups, p.position + '|' + p.band, p); push(byPos, p.position, p); push(byDept, p.department || '-', p); push(byDeptBand, (p.department || '-') + '|' + p.band, p); });
        const out = people.map(p => {
            const g = groups.get(p.position + '|' + p.band), pos = byPos.get(p.position), dep = byDept.get(p.department || '-'), depBand = byDeptBand.get((p.department || '-') + '|' + p.band);
            let basis = null, peers = 0, median = null, broad = false;
            if (g.length >= 3) { basis = 'position + tenure'; peers = g.length; median = med(g.map(x => x.basic_salary)); }
            else if (pos.length >= 3) { basis = 'position only'; peers = pos.length; median = med(pos.map(x => x.basic_salary)); }
            else if (depBand.length >= 3) { basis = 'department + tenure'; broad = true; peers = depBand.length; median = med(depBand.map(x => x.basic_salary)); }
            else if (dep.length >= 3) { basis = 'department only'; broad = true; peers = dep.length; median = med(dep.map(x => x.basic_salary)); }
            const gap = median ? r1((p.basic_salary - median) / median * 100) : null;
            const reason = basis ? null : `Only ${pos.length} ${pos.length === 1 ? 'person holds' : 'people hold'} this position and the department has ${dep.length} ${dep.length === 1 ? 'person' : 'people'} (3 are needed).`;
            return { staff_id: p.staff_id, name: p.name, department: p.department, position: p.position, years: p.years, band: p.band, salary: p.basic_salary, median, gap_pct: gap, peers, basis, broad, reason, flagged: gap !== null && gap <= -threshold };
        }).sort((a, b) => (a.gap_pct === null) - (b.gap_pct === null) || (a.gap_pct ?? 0) - (b.gap_pct ?? 0));
        const gaps = out.filter(o => o.gap_pct !== null);
        res.json({ success: true, threshold, people: out, summary: { analysed: gaps.length, flagged: out.filter(o => o.flagged).length, not_comparable: out.length - gaps.length,
            avg_abs_gap: gaps.length ? r1(gaps.reduce((s, o) => s + Math.abs(o.gap_pct), 0) / gaps.length) : null } });
    }));

    /* =========================================================
       月度报告邮件
       ========================================================= */
    const monthRange = (ym) => { const [y, m] = ym.split('-').map(Number); return { from: `${ym}-01`, to: `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`, label: new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) }; };
    const prevMonth = () => { const d = new Date(Date.now() + 8 * 3600e3); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
    const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

    async function stats(whereSql, params, ym) {
        const { from, to } = monthRange(ym);
        const [a] = await q(`SELECT COUNT(*) AS days, SUM(LOWER(a.status) = 'late') AS late, AVG(a.total_hours) AS hrs FROM attendance a JOIN users u ON u.staff_id = a.staff_id WHERE ${whereSql} AND a.work_date BETWEEN ? AND ?`, [...params, from, to]);
        const [l] = await q(`SELECT COALESCE(SUM(la.days),0) AS d, COUNT(*) AS n FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id WHERE ${whereSql} AND LOWER(la.status) = 'approved' AND la.start_date BETWEEN ? AND ?`, [...params, from, to]);
        const [pend] = await q(`SELECT COUNT(*) AS n FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id WHERE ${whereSql} AND LOWER(la.status) = 'pending'`, params);
        const [h] = await q(`SELECT COUNT(*) AS n FROM users u WHERE ${whereSql}`, params);
        return { headcount: Number(h.n), leaveDays: Number(l.d), leaveRequests: Number(l.n), pendingLeaves: Number(pend.n),
                 lateRate: Number(a.days) ? r1(Number(a.late || 0) / Number(a.days) * 100) : null, avgHours: a.hrs === null ? null : r1(Number(a.hrs)) };
    }
    async function riskCounts(staffIds) {
        if (!app.locals.computeInsights) return null;
        try { const { rows } = await app.locals.computeInsights(); const set = staffIds ? new Set(staffIds) : null;
              const rs = rows.filter(r => !set || set.has(r.staff_id)); return { high: rs.filter(r => r.risk_level === 'High').length, medium: rs.filter(r => r.risk_level === 'Medium').length, names: rs.filter(r => r.risk_level === 'High').map(r => r.name).slice(0, 8) }; }
        catch (e) { return null; }
    }
    const card = (t, v) => `<td style="padding:12px 14px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc"><div style="font-size:12px;color:#64748b">${t}</div><div style="font-size:20px;font-weight:700;color:#0f172a">${v}</div></td>`;
    const wrapHtml = (title, label, body) => `<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#1e293b;line-height:1.6"><h2 style="color:#4f46e5;margin-bottom:2px">${esc(title)}</h2><div style="color:#64748b;margin-bottom:16px">${esc(label)}</div>${body}<p style="color:#94a3b8;font-size:12px;margin-top:24px">Sent automatically by PeopleHub on the 1st of each month.</p></div>`;
    const grid = cells => `<table cellspacing="8" style="width:100%;border-collapse:separate"><tr>${cells.slice(0, 3).join('')}</tr>${cells.length > 3 ? `<tr>${cells.slice(3, 6).join('')}</tr>` : ''}</table>`;
    const prevOf = ym => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); };
    const change = (cur, prev, goodWhenDown) => {
        if (cur === null || cur === undefined || prev === null || prev === undefined) return '';
        const d = r1(Number(cur) - Number(prev)); if (!d) return '<span style="color:#94a3b8;font-size:12px">no change</span>';
        const good = goodWhenDown ? d < 0 : d > 0;
        return `<span style="color:${good ? '#059669' : '#dc2626'};font-size:12px">${d > 0 ? '▲' : '▼'} ${Math.abs(d)} vs last month</span>`;
    };
    const cardC = (t, v, c) => `<td style="padding:12px 14px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;vertical-align:top"><div style="font-size:12px;color:#64748b">${t}</div><div style="font-size:20px;font-weight:700;color:#0f172a">${v}</div><div>${c || ''}</div></td>`;
    const tbl = (head, rows) => rows.length ? `<table style="width:100%;border-collapse:collapse;font-size:13px;margin:6px 0 4px"><tr>${head.map((h, i) => `<th style="text-align:${i ? 'right' : 'left'};padding:6px 8px;border-bottom:2px solid #e2e8f0;color:#64748b;font-weight:600">${h}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map((c, i) => `<td style="text-align:${i ? 'right' : 'left'};padding:6px 8px;border-bottom:1px solid #eef2f7">${c}</td>`).join('')}</tr>`).join('')}</table>` : '';
    const h3 = t => `<h3 style="margin:22px 0 4px;font-size:15px;color:#0f172a">${t}</h3>`;
    const RM = v => 'RM ' + Number(v || 0).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    async function buildHrReport(ym) {
        const { label, from, to } = monthRange(ym), pm = prevOf(ym), pr = monthRange(pm);
        const where = `LOWER(TRIM(u.role)) IN ('employee','executive') AND ${ACTIVE}`;
        const s = await stats(where, [], ym), sp = await stats(where, [], pm);
        const [j] = await q(`SELECT COUNT(*) AS n FROM users WHERE join_date BETWEEN ? AND ?`, [from, to]);
        const [lv] = await q(`SELECT COUNT(*) AS n FROM users WHERE resignation_date BETWEEN ? AND ?`, [from, to]);
        const risk = await riskCounts(null);
        // per department
        const dept = await q(`SELECT COALESCE(u.department,'Unassigned') AS d, COUNT(DISTINCT u.staff_id) AS hc,
                                COALESCE((SELECT SUM(la.days) FROM leave_applications la JOIN users x ON x.staff_id = la.staff_id WHERE COALESCE(x.department,'Unassigned') = COALESCE(u.department,'Unassigned') AND LOWER(la.status) = 'approved' AND la.start_date BETWEEN ? AND ?), 0) AS leave_days,
                                COALESCE((SELECT ROUND(100 * SUM(LOWER(a.status) = 'late') / NULLIF(COUNT(*), 0), 1) FROM attendance a JOIN users x ON x.staff_id = a.staff_id WHERE COALESCE(x.department,'Unassigned') = COALESCE(u.department,'Unassigned') AND a.work_date BETWEEN ? AND ?), NULL) AS late_rate
                              FROM users u WHERE ${where} GROUP BY COALESCE(u.department,'Unassigned') ORDER BY hc DESC`, [from, to, from, to]).catch(() => []);
        const byType = await q(`SELECT la.leave_type AS t, COUNT(*) AS n, SUM(la.days) AS d FROM leave_applications la WHERE LOWER(la.status) = 'approved' AND la.start_date BETWEEN ? AND ? GROUP BY la.leave_type ORDER BY d DESC`, [from, to]).catch(() => []);
        const lateTop = await q(`SELECT u.name, SUM(LOWER(a.status) = 'late') AS late FROM attendance a JOIN users u ON u.staff_id = a.staff_id WHERE ${where} AND a.work_date BETWEEN ? AND ? GROUP BY u.staff_id, u.name HAVING late > 0 ORDER BY late DESC LIMIT 3`, [from, to]).catch(() => []);
        const waiting = await q(`SELECT COUNT(*) AS n, COALESCE(MAX(DATEDIFF(CURDATE(), DATE(created_at))), 0) AS oldest FROM leave_applications WHERE LOWER(TRIM(status)) LIKE 'pending%'`).catch(() => [{ n: 0, oldest: 0 }]);
        const [claimsW] = await q(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amt FROM claims WHERE status IN ('Pending Manager','Pending HR','Approved')`).catch(() => [{ n: 0, amt: 0 }]);
        const [profW] = await q(`SELECT COUNT(*) AS n FROM profile_change_requests WHERE status = 'Pending'`).catch(() => [{ n: 0 }]);
        const [corrW] = await q(`SELECT COUNT(*) AS n FROM attendance_corrections WHERE status = 'Pending'`).catch(() => [{ n: 0 }]);
        const [mood] = await q(`SELECT ROUND(AVG(mood_score),1) AS avg, COUNT(*) AS n FROM sentiment_checkins WHERE checkin_date BETWEEN ? AND ?`, [from, to]).catch(() => [{}]);
        const [moodP] = await q(`SELECT ROUND(AVG(mood_score),1) AS avg FROM sentiment_checkins WHERE checkin_date BETWEEN ? AND ?`, [pr.from, pr.to]).catch(() => [{}]);
        const [ann] = await q(`SELECT COUNT(*) AS n FROM leave_balances b JOIN users u ON u.staff_id = b.staff_id WHERE ${where} AND b.leave_type = 'Annual Leave' AND b.leave_year = ? AND b.total_days - b.used_days >= 8`, [Number(ym.slice(0, 4))]).catch(() => [{ n: 0 }]);

        // plain-language "what needs attention"
        const todo = [];
        if (Number(waiting[0].n)) todo.push(`${waiting[0].n} leave request(s) are waiting for a decision${Number(waiting[0].oldest) >= 3 ? ` (the oldest has waited ${waiting[0].oldest} days)` : ''}.`);
        if (Number(claimsW.n)) todo.push(`${claimsW.n} expense claim(s) worth ${RM(claimsW.amt)} are not paid yet.`);
        if (Number(profW.n)) todo.push(`${profW.n} profile change request(s) need HR review.`);
        if (Number(corrW.n)) todo.push(`${corrW.n} attendance correction(s) are pending.`);
        if (risk && risk.high) todo.push(`${risk.high} employee(s) are high turnover risk: ${risk.names.join(', ')}. Plan a one-on-one with each.`);
        if (Number(ann.n)) todo.push(`${ann.n} employee(s) still have 8 or more annual leave days unused. Encourage them to plan leave.`);

        const html = wrapHtml('PeopleHub Monthly HR Summary', label,
            grid([cardC('Headcount', s.headcount, change(s.headcount, sp.headcount)), cardC('Joined', Number(j.n)), cardC('Left', Number(lv.n)),
                  cardC('Leave days taken', s.leaveDays, change(s.leaveDays, sp.leaveDays)), cardC('Late rate', s.lateRate === null ? '-' : s.lateRate + '%', change(s.lateRate, sp.lateRate, true)), cardC('Avg hours / day', s.avgHours === null ? '-' : s.avgHours, change(s.avgHours, sp.avgHours))]) +
            h3('Needs your attention') + (todo.length ? `<ul style="margin:6px 0 0 18px;padding:0">${todo.map(t => `<li style="margin-bottom:4px">${esc(t)}</li>`).join('')}</ul>` : '<p style="margin:6px 0 0">Nothing is waiting. Well done.</p>') +
            h3('By department') + tbl(['Department', 'People', 'Leave days', 'Late rate'], dept.map(d => [esc(d.d), d.hc, Number(d.leave_days), d.late_rate === null ? '-' : d.late_rate + '%'])) +
            (byType.length ? h3('Leave taken by type') + tbl(['Type', 'Requests', 'Days'], byType.map(t => [esc(t.t), t.n, Number(t.d)])) : '') +
            (lateTop.length ? h3('Most late arrivals') + `<p style="margin:6px 0 0">${lateTop.map(l => `${esc(l.name)} (${l.late})`).join(', ')}</p>` : '') +
            (mood && mood.avg ? h3('Employee mood') + `<p style="margin:6px 0 0">Average mood score ${mood.avg} / 5 from ${mood.n} check-in(s). ${change(mood.avg, moodP && moodP.avg)}</p>` : '') +
            (risk ? h3('Turnover risk') + `<p style="margin:6px 0 0">${risk.high} high-risk and ${risk.medium} medium-risk employee(s).${risk.names.length ? ' High risk: ' + esc(risk.names.join(', ')) + '.' : ''}</p>` : ''));
        return { html, summary: { ...s, joined: Number(j.n), left: Number(lv.n), risk, attention: todo } };
    }
    // Executive 的每月团队表现：每位员工的出勤、请假、KPI（不含任何薪资资料）
    async function buildExecReport(exec, ym) {
        const { label, from, to } = monthRange(ym);
        const t = teamWhere(exec);
        const perms = await px.effectivePerms(exec);
        const people = await q(`SELECT u.staff_id, u.name, u.position FROM users u WHERE ${t.sql} ORDER BY u.name`, t.params);
        const ids = people.map(p => p.staff_id);
        const [y, m] = ym.split('-').map(Number), qLabel = `${y}-H${m <= 6 ? 1 : 2}`;
        const att = ids.length ? await q(`SELECT staff_id, COUNT(*) AS days, SUM(LOWER(status) = 'late') AS late, AVG(total_hours) AS hrs FROM attendance WHERE staff_id IN (?) AND work_date BETWEEN ? AND ? GROUP BY staff_id`, [ids, from, to]) : [];
        const lv = ids.length ? await q(`SELECT staff_id, SUM(days) AS d, COUNT(*) AS n FROM leave_applications WHERE staff_id IN (?) AND LOWER(status) = 'approved' AND start_date BETWEEN ? AND ? GROUP BY staff_id`, [ids, from, to]) : [];
        const sc = ids.length ? await q(`SELECT s.staff_id, s.period, s.score, t.weight, t.max_score FROM employee_kpi_scores s JOIN position_kpi_templates t ON t.id = s.template_id WHERE s.staff_id IN (?) AND s.period <= ?`, [ids, qLabel]).catch(() => []) : [];
        const A = new Map(att.map(r => [r.staff_id, r])), L = new Map(lv.map(r => [r.staff_id, r]));
        const K = new Map();       // staff -> { period, overall } 取最新一个周期
        const byStaff = new Map(); sc.forEach(r => { if (!byStaff.has(r.staff_id)) byStaff.set(r.staff_id, []); byStaff.get(r.staff_id).push(r); });
        byStaff.forEach((rows, id) => { const per = rows.map(r => String(r.period)).sort().pop(); const rs = rows.filter(r => String(r.period) === per);
            const tw = rs.reduce((a, r) => a + Number(r.weight), 0);
            if (tw) K.set(id, { period: per, overall: r1(rs.reduce((a, r) => a + Math.min(1, Number(r.score) / Number(r.max_score || 100)) * 100 * Number(r.weight), 0) / tw) }); });
        const rows = people.map(p => { const a = A.get(p.staff_id), l = L.get(p.staff_id), k = K.get(p.staff_id);
            return { staff_id: p.staff_id, name: p.name, position: p.position || '', days: a ? Number(a.days) : 0, late: a ? Number(a.late || 0) : 0,
                lateRate: a && Number(a.days) ? r1(Number(a.late || 0) / Number(a.days) * 100) : null, hours: a && a.hrs !== null ? r1(Number(a.hrs)) : null,
                leaveDays: l ? Number(l.d) : 0, leaveReq: l ? Number(l.n) : 0, kpi: k ? k.overall : null, kpiPeriod: k ? k.period : null }; });
        const withDays = rows.filter(r => r.days), kp = rows.filter(r => r.kpi !== null);
        const sum = { team: rows.length, lateRate: withDays.length ? r1(withDays.reduce((a, r) => a + r.late, 0) / withDays.reduce((a, r) => a + r.days, 0) * 100) : null,
            leaveDays: rows.reduce((a, r) => a + r.leaveDays, 0), kpiAvg: kp.length ? r1(kp.reduce((a, r) => a + r.kpi, 0) / kp.length) : null };
        const showAtt = !!perms['attendance.view_team'], showLv = !!perms['leave.view_team'], showKpi = !!perms['kpi.view_team'];
        const head = ['Employee']; if (showAtt) head.push('Days worked', 'Late', 'Late rate', 'Avg hrs'); if (showLv) head.push('Leave days'); if (showKpi) head.push('KPI');
        const body = rows.map(r => { const c = [`<b>${esc(r.name)}</b><br><span style="color:#64748b;font-size:12px">${esc(r.position)}</span>`];
            if (showAtt) c.push(r.days, r.late, r.lateRate === null ? '-' : r.lateRate + '%', r.hours === null ? '-' : r.hours);
            if (showLv) c.push(r.leaveDays);
            if (showKpi) c.push(r.kpi === null ? '-' : `${r.kpi}<br><span style="color:#94a3b8;font-size:11px">${esc(r.kpiPeriod)}</span>`);
            return c; });
        const cards = [card('Team size', sum.team)]; if (showAtt) cards.push(card('Late rate', sum.lateRate === null ? '-' : sum.lateRate + '%')); if (showLv) cards.push(card('Leave days taken', sum.leaveDays)); if (showKpi) cards.push(card('Average KPI', sum.kpiAvg === null ? '-' : sum.kpiAvg));
        const html = wrapHtml(`Team performance - ${exec.name}`, label,
            grid(cards) + h3('Each team member') + (rows.length ? tbl(head, body) : '<p>No team members found.</p>') +
            '<p style="color:#94a3b8;font-size:12px;margin-top:10px">Attendance and leave are for this month. KPI is the latest half-year review scored up to this month. Salary information is not included.</p>');
        return { html, summary: sum, rows };
    }
    app.get('/api/exec/monthly-report', wrap('exec', async (req, res) => {
        const ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : prevMonth();
        res.json({ success: true, month: ym, ...(await buildExecReport(req.user, ym)) });
    }));
    app.get('/api/hr/reports/monthly/executives', W('hr', async (req, res) => {
        res.json({ success: true, executives: await q(`SELECT u.staff_id, u.name, u.department, u.position, (u.email IS NOT NULL AND u.email <> '') AS has_email FROM users u WHERE LOWER(TRIM(u.role)) IN ('executive','director') AND ${ACTIVE} ORDER BY u.department, u.name`) });
    }));
    app.get('/api/hr/reports/monthly/exec-preview', W('hr', async (req, res) => {
        const ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : prevMonth();
        const [e] = await q(`SELECT u.staff_id, u.name, u.department, u.role, u.position FROM users u WHERE u.staff_id = ? AND LOWER(TRIM(u.role)) IN ('executive','director')`, [String(req.query.staff_id || '')]);
        if (!e) return res.status(404).json({ success: false, error: 'Executive not found.' });
        res.json({ success: true, month: ym, ...(await buildExecReport({ ...e, role: String(e.role).toLowerCase().trim() }, ym)) });
    }));
    // 加班：公司上班时间 9am-6pm；6pm 之后满 1 小时才算 1 小时 OT（不足 1 小时不计）
    app.get('/api/hr/attendance/ot', W('hr', async (req, res) => {
        const id = String(req.query.staff_id || '').trim(), ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
        if (!id || !ym) return res.status(400).json({ success: false, error: 'staff_id and month (YYYY-MM) are required.' });
        const { from, to } = monthRange(ym);
        const [r] = await q(`SELECT COALESCE(SUM(GREATEST(FLOOR((TIME_TO_SEC(clock_out) - 64800) / 3600), 0)), 0) AS hrs, COALESCE(SUM(TIME_TO_SEC(clock_out) >= 68400), 0) AS days
                             FROM attendance WHERE staff_id = ? AND work_date BETWEEN ? AND ? AND clock_out IS NOT NULL`, [id, from, to]);
        const basic = Number(req.query.basic) || 0, rate = basic / 26 / 8 * 1.5;
        res.json({ success: true, hours: Number(r.hrs), days: Number(r.days), rate_per_hour: Math.round(rate * 100) / 100, amount: Math.round(Number(r.hrs) * rate * 100) / 100 });
    }));
    app.get('/api/hr/reports/monthly/preview', W('hr', async (req, res) => {
        const ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : prevMonth();
        res.json({ success: true, month: ym, ...(await buildHrReport(ym)) });
    }));
    async function sendMonthly(ym, onlyTo, sel) {
        const mailer = app.locals.mailer && app.locals.mailer();
        if (!mailer) return { sent: 0, error: 'Email service is not configured (EMAIL_USER / EMAIL_APP_PASSWORD).' };
        let sent = 0;
        const label = monthRange(ym).label, from = `"PeopleHub" <${app.locals.emailUser}>`;
        const send = async (to, subject, html) => { if (!to) return; try { await mailer.sendMail({ from, to, subject, html }); sent++; } catch (e) { console.error('monthly mail failed for', to, e.message); } };
        const hrHtml = (await buildHrReport(ym)).html;
        if (onlyTo) { await send(onlyTo, `[Test] PeopleHub monthly summary - ${label}`, hrHtml); return { sent }; }
        // sel = { hr: true/false, exec_ids: [...] }；不传 = 全部（每月自动发送用）
        const hrs = (!sel || sel.hr) ? await q(`SELECT email FROM users u WHERE LOWER(TRIM(role)) = 'hr' AND ${ACTIVE} AND email IS NOT NULL AND email <> ''`) : [];
        for (const h of hrs) await send(h.email, `PeopleHub monthly HR summary - ${label}`, hrHtml);
        let execs = await q(`SELECT u.staff_id, u.name, u.department, u.email, LOWER(TRIM(u.role)) AS role FROM users u WHERE LOWER(TRIM(role)) IN ('executive','director') AND ${ACTIVE} AND email IS NOT NULL AND email <> ''`);
        if (sel) { const want = new Set((sel.exec_ids || []).map(String)); execs = execs.filter(e => want.has(String(e.staff_id))); }
        for (const e of execs) { const r = await buildExecReport(e, ym); await send(e.email, `Your team performance - ${label}`, r.html); }
        return { sent };
    }
    app.post('/api/hr/reports/monthly/send', W('hr', async (req, res) => {
        const ym = /^\d{4}-\d{2}$/.test(req.body.month || '') ? req.body.month : prevMonth();
        const sel = req.body.test_only ? null : { hr: !!req.body.include_hr, exec_ids: Array.isArray(req.body.exec_ids) ? req.body.exec_ids : [] };
        if (sel && !sel.hr && !sel.exec_ids.length) return res.status(400).json({ success: false, error: 'Tick at least one recipient.' });
        const r = await sendMonthly(ym, req.body.test_only ? req.user.email : null, sel);
        if (r.error) return res.status(503).json({ success: false, error: r.error });
        if (!req.body.test_only) await q(`INSERT INTO report_log (period, recipients) VALUES (?, ?) ON DUPLICATE KEY UPDATE sent_at = NOW(), recipients = VALUES(recipients)`, [ym, r.sent]);
        res.json({ success: true, sent: r.sent });
    }));
    app.get('/api/hr/reports/monthly/log', W('hr', async (req, res) => {
        const [s] = await q(`SELECT v FROM app_settings WHERE k = 'monthly_report_enabled'`).catch(() => []);
        res.json({ success: true, log: await q(`SELECT period, sent_at, recipients FROM report_log ORDER BY period DESC LIMIT 24`), enabled: !s || Number(s.v) !== 0, emailConfigured: !!(app.locals.mailer && app.locals.mailer()) });
    }));
    // 每 30 分钟检查：每月 1 号 08:00（马来西亚时间）之后，上个月的报告还没发过就发
    setInterval(async () => {
        try {
            await ready;
            const d = new Date(Date.now() + 8 * 3600e3);
            if (d.getUTCDate() !== 1 || d.getUTCHours() < 8) return;
            const [s] = await q(`SELECT v FROM app_settings WHERE k = 'monthly_report_enabled'`).catch(() => []);
            if (s && Number(s.v) === 0) return;
            const ym = prevMonth();
            const [done] = await q(`SELECT period FROM report_log WHERE period = ?`, [ym]);
            if (done || !(app.locals.mailer && app.locals.mailer())) return;
            await q(`INSERT IGNORE INTO report_log (period, recipients) VALUES (?, 0)`, [ym]);     // 先占位，避免重复发送
            const r = await sendMonthly(ym, null);
            await q(`UPDATE report_log SET recipients = ?, sent_at = NOW() WHERE period = ?`, [r.sent, ym]);
            console.log(`Monthly report ${ym}: sent ${r.sent} email(s).`);
        } catch (e) { console.error('monthly report job error:', e.message); }
    }, 30 * 60 * 1000).unref();
};
module.exports.early = early;
