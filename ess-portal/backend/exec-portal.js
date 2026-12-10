// PeopleHub：Executive / Director 主管端 + HR 角色与权限面板。
// server.js 里只需要：require('./exec-portal')(app, db);
// 新接口使用 Bearer token（登录时返回），旧接口保持不变。
const crypto = require('crypto');

/* ---------- 共用：模块级数据库访问 / token 用户 ---------- */
let getDb = () => { throw new Error('Database not ready'); };
const Q = (sql, params = []) => new Promise((ok, no) => getDb().query(sql, params, (e, r) => e ? no(e) : ok(r)));
async function tokenUser(req) {
    const m = /^Bearer\s+([0-9a-f]{48})$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    const rows = await Q(`SELECT u.staff_id, u.name, u.department, u.position, u.email, LOWER(TRIM(u.role)) AS role,
                                 LOWER(COALESCE(TRIM(u.employment_status),'active')) AS status
                          FROM auth_tokens t JOIN users u ON u.staff_id = t.staff_id
                          WHERE t.token = ? AND t.expires_at > NOW()`, [m[1].toLowerCase()]);
    const u = rows[0];
    return (!u || u.status === 'resigned') ? null : u;
}

/* ---------- 操作审计：所有写操作（POST/PUT/PATCH/DELETE）记录谁、何时、改了什么 ---------- */
const AUDIT_SKIP = [/^\/api\/(login|register|forgot|reset)/, /^\/api\/sentiment/, /^\/api\/me\/notifications/, /^\/api\/attendance\/clock/,
                    /^\/api\/announcements\/\d+\/ack/, /^\/api\/hr\/turnover\/predict/, /^\/api\/hr\/payroll\/statutory/];
const BEFORE_SQL = [
    [/^\/api\/hr\/payroll\/(\d+)$/, 'SELECT * FROM payroll_records WHERE id = ?'],
    [/^\/api\/hr\/employees\/([^/]+)$/, 'SELECT staff_id, name, email, department, position, phone, employment_status, role FROM users WHERE staff_id = ?'],
    [/^\/api\/hr\/leaves\/(\d+)$/, 'SELECT staff_id, status, days FROM leave_applications WHERE id = ?'],
    [/^\/api\/profile\/([^/]+)$/, 'SELECT name, email, phone, address, bank_name, bank_account, guardian_name, guardian_phone FROM users WHERE staff_id = ?']
];
const ENTITIES = [[/payroll/, 'payroll'], [/leave/, 'leave'], [/kpi/, 'kpi'], [/roles|permissions/, 'role/permission'], [/employees|profile/, 'employee'],
                  [/settings/, 'settings'], [/turnover/, 'turnover'], [/security/, 'security'], [/claims?/, 'claim'], [/corrections?/, 'attendance correction'],
                  [/announcements/, 'announcement'], [/checklists?/, 'checklist'], [/goals|oneonone/, 'goal / 1:1'], [/candidates/, 'recruitment']];
const clean = o => { try { const c = JSON.parse(JSON.stringify(o || {}), (k, v) => /pass|token|secret/i.test(k) ? undefined : v); return JSON.stringify(c).slice(0, 3000); } catch (e) { return null; } };
function auditMiddleware(app) {
    app.use(async (req, res, next) => {
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !req.path.startsWith('/api/') || AUDIT_SKIP.some(r => r.test(req.path))) return next();
        let before = null;
        try {
            const rule = BEFORE_SQL.find(([re]) => re.test(req.path));
            if (rule) { const id = rule[0].exec(req.path)[1]; const rows = await Q(rule[1], [decodeURIComponent(id)]); before = rows[0] ? JSON.stringify(rows[0]).slice(0, 3000) : null; }
        } catch (e) { /* 审计失败不影响业务 */ }
        res.on('finish', async () => {
            if (res.statusCode >= 400) return;
            try {
                const u = await tokenUser(req).catch(() => null);
                const seg = req.path.replace(/^\/api\//, '');
                const ent = (ENTITIES.find(([re]) => re.test(seg)) || [0, 'other'])[1];
                const idm = /\/([A-Za-z]*\d+[A-Za-z0-9]*)(?:\/|$)/.exec(req.path);
                const action = { POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' }[req.method] + (req.body && req.body.status ? ` (${String(req.body.status).slice(0, 30)})` : '');
                await Q(`INSERT INTO audit_log (actor_id, actor_name, actor_role, method, path, entity, entity_id, action, before_json, after_json, ip)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
                    [u ? u.staff_id : null, u ? u.name : null, u ? u.role : null, req.method, req.path.slice(0, 250), ent, idm ? idm[1].slice(0, 60) : null,
                     action.slice(0, 80), before, clean(req.body), String(req.ip || '').slice(0, 60)]);
            } catch (e) { console.error('audit log error:', e.message); }
        });
        next();
    });
}
function early(app, dbGetter) {
    getDb = dbGetter;
    payrollGuard(app);
    auditMiddleware(app);
}

/* ---------- 工资单二次验证：解锁令牌（内存，10 分钟） ---------- */
const unlocks = new Map();            // token -> { staffId, exp }
const failures = new Map();           // staffId -> { n, until }
const UNLOCK_MS = 10 * 60 * 1000;
function payrollGuard(app) {
    app.use('/api/hr/payroll', (req, res, next) => {
        if (req.method === 'OPTIONS') return next();
        const t = String(req.headers['x-payroll-unlock'] || '');
        const u = unlocks.get(t);
        if (u && u.exp > Date.now()) return next();
        unlocks.delete(t);
        res.status(403).json({ success: false, code: 'PAYROLL_LOCKED', message: 'Please re-enter your password to open payroll.' });
    });
}

module.exports = function register(app, db) {
    const q = (sql, params = []) => new Promise((ok, no) => db.query(sql, params, (e, r) => e ? no(e) : ok(r)));
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const r1 = v => Math.round(v * 10) / 10;
    const ROLES = ['employee', 'executive', 'director', 'hr'];
    const TOKEN_HOURS = 12;

    /* ---------- 权限目录 ----------
       def: 各角色默认值；locked: 只有 HR 才有，不能给主管开启（界面显示红色锁） */
    const CATALOG = [
        { key: 'leave.view_team',     group: 'Leave',      label: 'View team leave requests',        desc: 'See leave applications of people in their team.',            def: { executive: 1, director: 1 } },
        { key: 'leave.approve',       group: 'Leave',      label: 'Approve / reject team leave',     desc: 'Decision is synced to HR and emailed to the employee.',      def: { executive: 1, director: 1 } },
        { key: 'attendance.view_team',group: 'Attendance', label: 'View team attendance',            desc: 'Clock-in/out, late and hours of team members.',              def: { executive: 1, director: 1 } },
        { key: 'kpi.view_team',       group: 'Performance',label: 'View team KPI scores',            desc: 'Overall and per-KPI scores of team members.',                def: { executive: 1, director: 1 } },
        { key: 'kpi.score_team',      group: 'Performance',label: 'Enter / edit team KPI scores',    desc: 'Saved scores are visible to HR immediately.',                def: { executive: 0, director: 1 } },
        { key: 'risk.view_team',      group: 'Insights',   label: 'View team turnover risk',         desc: 'Latest risk level from HR snapshots (no AI details).',       def: { executive: 0, director: 1 } },
        { key: 'payslip.view_status', group: 'Payroll',    label: 'View team payslip status',        desc: 'Only whether the month is Paid/Pending. Never amounts.',     def: { executive: 1, director: 1 } },
        { key: 'salary.view_amounts', group: 'Locked',     label: 'See salary amounts',              desc: 'Reserved for HR.',                                           def: {}, locked: true },
        { key: 'role.change',         group: 'Locked',     label: 'Change roles / promote people',   desc: 'Reserved for HR.',                                           def: {}, locked: true },
        { key: 'settings.manage',     group: 'Locked',     label: 'Change system settings',          desc: 'Reserved for HR.',                                           def: {}, locked: true },
        { key: 'employee.delete',     group: 'Locked',     label: 'Delete or resign employees',      desc: 'Reserved for HR.',                                           def: {}, locked: true }
    ];
    const CAT = new Map(CATALOG.map(c => [c.key, c]));

    /* ---------- 表 / 迁移 ---------- */
    async function migrate() {
        const stmts = [
            `CREATE TABLE IF NOT EXISTS auth_tokens (token CHAR(48) PRIMARY KEY, staff_id VARCHAR(50) NOT NULL,
                expires_at DATETIME NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id))`,
            `CREATE TABLE IF NOT EXISTS role_permissions (role VARCHAR(30) NOT NULL, perm_key VARCHAR(60) NOT NULL,
                allowed TINYINT(1) NOT NULL, PRIMARY KEY (role, perm_key))`,
            `CREATE TABLE IF NOT EXISTS user_permissions (staff_id VARCHAR(50) NOT NULL, perm_key VARCHAR(60) NOT NULL,
                allowed TINYINT(1) NOT NULL, updated_by VARCHAR(50) NULL, PRIMARY KEY (staff_id, perm_key))`,
            `CREATE TABLE IF NOT EXISTS role_changes (id INT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL,
                old_role VARCHAR(30), new_role VARCHAR(30), changed_by VARCHAR(50), note VARCHAR(255) NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id))`
        ];
        stmts.push(`CREATE TABLE IF NOT EXISTS audit_log (id BIGINT AUTO_INCREMENT PRIMARY KEY, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                actor_id VARCHAR(50) NULL, actor_name VARCHAR(100) NULL, actor_role VARCHAR(30) NULL, method VARCHAR(8), path VARCHAR(250),
                entity VARCHAR(40), entity_id VARCHAR(60) NULL, action VARCHAR(80), before_json TEXT NULL, after_json TEXT NULL, ip VARCHAR(60) NULL,
                INDEX (at), INDEX (actor_id), INDEX (entity))`);
        for (const s of stmts) await q(s);
        // MariaDB / MySQL 通用：用 information_schema 判断列是否存在
        const cols = [['approved_by', 'VARCHAR(50) NULL'], ['approved_role', 'VARCHAR(30) NULL'],
                      ['decided_at', 'DATETIME NULL'], ['decision_note', 'VARCHAR(500) NULL'],
                      ['exec_approved_by', 'VARCHAR(50) NULL'], ['exec_approved_at', 'DATETIME NULL'], ['exec_note', 'VARCHAR(500) NULL']];
        for (const [c, def] of cols) {
            const r = await q(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
                               AND TABLE_NAME = 'leave_applications' AND COLUMN_NAME = ?`, [c]);
            if (!Number(r[0].n)) await q(`ALTER TABLE leave_applications ADD COLUMN ${c} ${def}`);
        }
        app.locals.leaveAuditReady = true;
    }
    app.locals.execReady = migrate().catch(e => console.error('exec-portal migration error:', e.message));

    /* ---------- Token ---------- */
    app.locals.issueToken = (staffId, cb) => {
        const token = crypto.randomBytes(24).toString('hex');
        db.query(`INSERT INTO auth_tokens (token, staff_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
            [token, staffId, TOKEN_HOURS], err => cb(err, err ? null : token));
        db.query(`DELETE FROM auth_tokens WHERE expires_at < NOW()`, () => {});
    };

    const authUser = req => tokenUser(req);
    const isHr = u => u.role === 'hr' || u.role === 'hr_admin';
    const isExec = u => u.role === 'executive' || u.role === 'director';

    // 有效权限：目录默认值 -> 角色覆盖 -> 个人覆盖；locked 一律关闭（HR 全部开启）
    async function effectivePerms(user) {
        const out = {};
        if (isHr(user)) { CATALOG.forEach(c => out[c.key] = true); return out; }
        const [rr, ur] = await Promise.all([
            q(`SELECT perm_key, allowed FROM role_permissions WHERE role = ?`, [user.role]),
            q(`SELECT perm_key, allowed FROM user_permissions WHERE staff_id = ?`, [user.staff_id])
        ]);
        const rm = new Map(rr.map(r => [r.perm_key, !!r.allowed]));
        const um = new Map(ur.map(r => [r.perm_key, !!r.allowed]));
        for (const c of CATALOG) {
            if (c.locked) { out[c.key] = false; continue; }
            out[c.key] = um.has(c.key) ? um.get(c.key) : rm.has(c.key) ? rm.get(c.key) : !!(c.def[user.role]);
        }
        return out;
    }

    const wrap = (needs, fn) => async (req, res) => {
        try {
            await app.locals.execReady;
            const user = await authUser(req);
            if (!user) return res.status(401).json({ success: false, error: 'Please sign in again.' });
            if (needs === 'hr' && !isHr(user)) return res.status(403).json({ success: false, error: 'HR access only.' });
            if (needs === 'exec' && !isExec(user)) return res.status(403).json({ success: false, error: 'Executive access only.' });
            req.user = user;
            if (needs === 'exec') req.perms = await effectivePerms(user);
            await fn(req, res);
        } catch (e) {
            console.error('exec-portal error:', e);
            res.status(500).json({ success: false, error: 'Server error.', details: e.sqlMessage || e.message });
        }
    };
    const need = (req, res, key) => {
        if (req.perms[key]) return true;
        res.status(403).json({ success: false, error: 'You do not have permission for this action. Ask HR to enable it.' });
        return false;
    };

    // 团队范围：manager_id = 我；或未指定上级、同部门的普通员工。director 看全公司（不含自己）。
    function teamWhere(user, a = 'u') {
        if (user.role === 'director')
            return { sql: `${a}.staff_id <> ? AND LOWER(TRIM(${a}.role)) IN ('employee','executive') AND LOWER(COALESCE(TRIM(${a}.employment_status),'active')) <> 'resigned'`, params: [user.staff_id] };
        return {
            sql: `${a}.staff_id <> ? AND LOWER(COALESCE(TRIM(${a}.employment_status),'active')) <> 'resigned'
                  AND (${a}.manager_id = ? OR (${a}.manager_id IS NULL AND ${a}.department = ? AND LOWER(TRIM(${a}.role)) = 'employee'))`,
            params: [user.staff_id, user.staff_id, user.department || '\u0000']
        };
    }
    async function inTeam(user, staffId) {
        const t = teamWhere(user);
        const r = await q(`SELECT u.staff_id FROM users u WHERE u.staff_id = ? AND ${t.sql}`, [staffId, ...t.params]);
        return r.length > 0;
    }

    /* =========================================================
       主管端
       ========================================================= */
    app.get('/api/exec/me', wrap('exec', async (req, res) => {
        const t = teamWhere(req.user);
        const [{ n }] = await q(`SELECT COUNT(*) AS n FROM users u WHERE ${t.sql}`, t.params);
        res.json({ success: true, user: { staffId: req.user.staff_id, name: req.user.name, role: req.user.role,
            department: req.user.department, position: req.user.position }, permissions: req.perms, teamSize: Number(n) });
    }));

    app.get('/api/exec/team', wrap('exec', async (req, res) => {
        const t = teamWhere(req.user);
        const rows = await q(`SELECT u.staff_id, u.name, u.department, u.position, u.email, LOWER(TRIM(u.role)) AS role, u.join_date
                              FROM users u WHERE ${t.sql} ORDER BY u.department, u.name`, t.params);
        res.json({ success: true, team: rows });
    }));

    app.get('/api/exec/dashboard', wrap('exec', async (req, res) => {
        const t = teamWhere(req.user);
        const base = `FROM users u WHERE ${t.sql}`;
        const out = { success: true, permissions: req.perms };
        const [{ n }] = await q(`SELECT COUNT(*) AS n ${base}`, t.params);
        out.teamSize = Number(n);
        if (req.perms['leave.view_team']) {
            const [p] = await q(`SELECT COUNT(*) AS n FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                                 WHERE LOWER(la.status) = 'pending' AND ${t.sql}`, t.params);
            const [o] = await q(`SELECT COUNT(*) AS n FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                                 WHERE LOWER(la.status) = 'approved' AND CURDATE() BETWEEN la.start_date AND la.end_date AND ${t.sql}`, t.params);
            out.pendingLeaves = Number(p.n); out.onLeaveToday = Number(o.n);
        }
        if (req.perms['attendance.view_team']) {
            const [a] = await q(`SELECT COUNT(*) AS days, SUM(LOWER(a.status) = 'late') AS late
                                 FROM attendance a JOIN users u ON u.staff_id = a.staff_id
                                 WHERE a.work_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01') AND ${t.sql}`, t.params);
            out.lateRateMonth = Number(a.days) ? r1(Number(a.late || 0) / Number(a.days) * 100) : null;
        }
        if (req.perms['kpi.view_team']) {
            const k = await teamKpi(req.user);
            const vals = k.filter(x => x.overall !== null).map(x => x.overall);
            out.avgKpi = vals.length ? r1(vals.reduce((s, v) => s + v, 0) / vals.length) : null;
        }
        res.json(out);
    }));

    /* ----- 请假 ----- */
    app.get('/api/exec/leaves', wrap('exec', async (req, res) => {
        if (!need(req, res, 'leave.view_team')) return;
        const t = teamWhere(req.user);
        const status = String(req.query.status || '').toLowerCase();
        const filter = ['pending', 'approved', 'rejected'].includes(status) ? ` AND LOWER(la.status) = '${status}'` : '';
        const rows = await q(`SELECT la.id, la.staff_id, u.name, u.department, u.position, la.leave_type, la.start_date, la.end_date,
                                     la.days, la.reason, la.document_path, la.status, la.created_at,
                                     la.approved_by, la.approved_role, la.decided_at, la.decision_note, ap.name AS approver_name,
                                     la.exec_approved_by, la.exec_approved_at, la.exec_note, ea.name AS exec_approver_name, LOWER(TRIM(u.role)) AS applicant_role
                              FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                              LEFT JOIN users ap ON ap.staff_id = la.approved_by
                              LEFT JOIN users ea ON ea.staff_id = la.exec_approved_by
                              WHERE ${t.sql}${filter}
                              ORDER BY CASE WHEN LOWER(la.status) = 'pending' THEN 0 ELSE 1 END, la.created_at DESC, la.id DESC`, t.params);
        res.json({ success: true, leaves: rows, canApprove: !!req.perms['leave.approve'] });
    }));

    app.put('/api/exec/leaves/:id', wrap('exec', async (req, res) => {
        if (!need(req, res, 'leave.approve')) return;
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Invalid leave request ID.' });
        const [lv] = await q(`SELECT la.staff_id, la.days, la.status, la.exec_approved_by, LOWER(TRIM(u.role)) AS applicant_role
                              FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id WHERE la.id = ?`, [id]);
        if (!lv) return res.status(404).json({ success: false, error: 'Leave request not found.' });
        if (lv.staff_id === req.user.staff_id) return res.status(403).json({ success: false, error: 'You cannot approve your own leave.' });
        if (!(await inTeam(req.user, lv.staff_id)))
            return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        if (String(lv.status).toLowerCase() !== 'pending') return res.status(409).json({ success: false, error: 'This leave request has already been processed.' });
        if (lv.applicant_role !== 'employee' && req.user.role !== 'director')
            return res.status(403).json({ success: false, error: 'Executive and director leave is approved by a director or HR.' });
        if (lv.exec_approved_by) return res.status(409).json({ success: false, error: 'Already recommended by a manager and waiting for HR.' });
        const decision = String((req.body && req.body.status) || '');
        // 多级审批：超过阈值天数的批准，先记录主管意见，转 HR 复核；拒绝则直接生效
        const [setting] = await q(`SELECT v FROM app_settings WHERE k = 'leave_hr_review_days'`).catch(() => []);
        const threshold = setting && Number.isFinite(Number(setting.v)) ? Number(setting.v) : 3;
        if (decision === 'Approved' && Number(lv.days) > threshold) {
            const note = String((req.body && req.body.note) || '').trim().slice(0, 500) || null;
            await q(`UPDATE leave_applications SET exec_approved_by = ?, exec_approved_at = NOW(), exec_note = ? WHERE id = ? AND LOWER(status) = 'pending'`, [req.user.staff_id, note, id]);
            if (app.locals.notifyRole) app.locals.notifyRole('hr', 'leave', 'Leave needs HR review', `${req.user.name} recommended a ${Number(lv.days)}-day leave for ${lv.staff_id}.`, 'hr-leaves.html');
            if (app.locals.notify) app.locals.notify(lv.staff_id, 'leave', 'Leave recommended by your manager', `Your ${Number(lv.days)}-day leave was recommended and is waiting for HR's final approval.`, 'leave.html');
            return res.json({ success: true, forwarded: true, message: `Recommended. Leave over ${threshold} days needs final approval from HR.` });
        }
        // 复用 HR 同一个审批逻辑（余额检查、事务、邮件），只是记录不同的审批人
        req.decider = {
            staffId: req.user.staff_id, role: req.user.role,
            label: `${req.user.name} (${req.user.role === 'director' ? 'Director' : 'Executive'})`,
            note: String((req.body && req.body.note) || '').trim().slice(0, 500) || null
        };
        app.locals.leaveDecision(req, res);
    }));

    /* ----- 考勤 ----- */
    app.get('/api/exec/attendance', wrap('exec', async (req, res) => {
        if (!need(req, res, 'attendance.view_team')) return;
        const t = teamWhere(req.user);
        const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
        const from = ok(req.query.from) ? req.query.from : null;
        const to = ok(req.query.to) ? req.query.to : null;
        let sql = `SELECT a.id, a.staff_id, u.name, u.department, a.work_date, a.clock_in, a.clock_out, a.total_hours, a.status
                   FROM attendance a JOIN users u ON u.staff_id = a.staff_id WHERE ${t.sql}`;
        const params = [...t.params];
        if (from) { sql += ` AND a.work_date >= ?`; params.push(from); }
        else sql += ` AND a.work_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)`;
        if (to) { sql += ` AND a.work_date <= ?`; params.push(to); }
        sql += ` ORDER BY a.work_date DESC, u.name LIMIT 2000`;
        res.json({ success: true, records: await q(sql, params) });
    }));

    /* ----- KPI ----- */
    async function teamKpi(user) {
        const t = teamWhere(user);
        const emps = await q(`SELECT u.staff_id, u.name, u.department, u.position FROM users u WHERE ${t.sql} ORDER BY u.name`, t.params);
        if (!emps.length) return [];
        const ids = emps.map(e => e.staff_id);
        const rows = await q(`SELECT s.staff_id, s.period, s.score, t.weight, t.max_score
                              FROM employee_kpi_scores s JOIN position_kpi_templates t ON t.id = s.template_id
                              WHERE s.staff_id IN (?)`, [ids]).catch(() => []);
        const latest = new Map();
        rows.forEach(r => { const p = String(r.period); if (!latest.has(r.staff_id) || p > latest.get(r.staff_id)) latest.set(r.staff_id, p); });
        return emps.map(e => {
            const p = latest.get(e.staff_id) || null;
            const mine = rows.filter(r => r.staff_id === e.staff_id && String(r.period) === p);
            const tw = mine.reduce((s, r) => s + Number(r.weight), 0);
            const overall = tw ? r1(mine.reduce((s, r) => s + Math.max(0, Math.min(Number(r.score) / Number(r.max_score || 100), 1)) * 100 * Number(r.weight), 0) / tw) : null;
            return { ...e, period: p, overall };
        });
    }
    app.get('/api/exec/kpi', wrap('exec', async (req, res) => {
        if (!need(req, res, 'kpi.view_team')) return;
        res.json({ success: true, team: await teamKpi(req.user), canScore: !!req.perms['kpi.score_team'] });
    }));
    app.get('/api/exec/kpi/:staffId', wrap('exec', async (req, res) => {
        if (!need(req, res, 'kpi.view_team')) return;
        const id = String(req.params.staffId).trim();
        if (!(await inTeam(req.user, id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        const [emp] = await q(`SELECT staff_id, name, department, position FROM users WHERE staff_id = ?`, [id]);
        const tpl = await q(`SELECT id, kpi_name, description, weight, max_score FROM position_kpi_templates
                             WHERE LOWER(TRIM(position)) = LOWER(TRIM(?)) AND is_active = 1 ORDER BY display_order, id`, [emp.position || '']);
        const periods = (await q(`SELECT DISTINCT period FROM employee_kpi_scores WHERE staff_id = ? ORDER BY period DESC`, [id]).catch(() => [])).map(r => String(r.period));
        const period = String(req.query.period || periods[0] || '');
        const sc = period ? await q(`SELECT template_id, score, comments FROM employee_kpi_scores WHERE staff_id = ? AND period = ?`, [id, period]) : [];
        const sm = new Map(sc.map(s => [s.template_id, s]));
        res.json({ success: true, employee: emp, period, periods, canScore: !!req.perms['kpi.score_team'],
            kpis: tpl.map(x => ({ template_id: x.id, name: x.kpi_name, description: x.description, weight: Number(x.weight), max: Number(x.max_score || 100),
                score: sm.has(x.id) ? Number(sm.get(x.id).score) : null, comments: sm.has(x.id) ? sm.get(x.id).comments || '' : '' })) });
    }));
    app.post('/api/exec/kpi/:staffId', wrap('exec', async (req, res) => {
        if (!need(req, res, 'kpi.score_team')) return;
        const id = String(req.params.staffId).trim();
        const period = String(req.body.period || '').trim();
        const items = Array.isArray(req.body.scores) ? req.body.scores : [];
        if (!/^[0-9A-Za-z_\- ]{3,20}$/.test(period) || !items.length)
            return res.status(400).json({ success: false, error: 'A valid period (e.g. 2026-H2) and at least one score are required.' });
        if (!(await inTeam(req.user, id))) return res.status(403).json({ success: false, error: 'This employee is not in your team.' });
        const [emp] = await q(`SELECT position FROM users WHERE staff_id = ?`, [id]);
        const tpl = await q(`SELECT id, max_score FROM position_kpi_templates WHERE LOWER(TRIM(position)) = LOWER(TRIM(?)) AND is_active = 1`, [emp.position || '']);
        const tm = new Map(tpl.map(x => [x.id, Number(x.max_score || 100)]));
        const clean = [];
        for (const it of items) {
            if (it.score === '' || it.score === null || it.score === undefined) continue;
            const tid = Number(it.template_id), sc = num(it.score);
            if (!tm.has(tid)) return res.status(400).json({ success: false, error: 'A KPI does not belong to this employee\'s position.' });
            if (sc === null || sc < 0 || sc > tm.get(tid)) return res.status(400).json({ success: false, error: `Score must be between 0 and ${tm.get(tid)}.` });
            clean.push([id, tid, period, sc, String(it.comments || '').slice(0, 500) || null, req.user.staff_id]);
        }
        if (!clean.length) return res.status(400).json({ success: false, error: 'Enter at least one score.' });
        for (const row of clean)
            await q(`INSERT INTO employee_kpi_scores (staff_id, template_id, period, score, comments, evaluated_by) VALUES (?,?,?,?,?,?)
                     ON DUPLICATE KEY UPDATE score = VALUES(score), comments = VALUES(comments), evaluated_by = VALUES(evaluated_by), evaluated_at = CURRENT_TIMESTAMP`, row);
        res.json({ success: true, saved: clean.length });
    }));

    /* ----- 工资单（只给状态，不给金额）& 离职风险（只给等级） ----- */
    app.get('/api/exec/payslips', wrap('exec', async (req, res) => {
        if (!need(req, res, 'payslip.view_status')) return;
        const t = teamWhere(req.user);
        const rows = await q(`SELECT p.staff_id, u.name, p.pay_month, p.status
                              FROM payroll_records p JOIN users u ON u.staff_id = p.staff_id
                              WHERE ${t.sql} AND p.pay_month >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
                              ORDER BY p.pay_month DESC, u.name`, t.params);
        res.json({ success: true, records: rows });
    }));
    app.get('/api/exec/risk', wrap('exec', async (req, res) => {
        if (!need(req, res, 'risk.view_team')) return;
        const t = teamWhere(req.user);
        const rows = await q(`SELECT u.staff_id, u.name, u.department, s.risk_level, s.snap_date
                              FROM users u JOIN turnover_risk_snapshots s ON s.staff_id = u.staff_id
                              JOIN (SELECT staff_id, MAX(snap_date) AS d FROM turnover_risk_snapshots GROUP BY staff_id) l
                                ON l.staff_id = s.staff_id AND l.d = s.snap_date
                              WHERE ${t.sql} ORDER BY s.composite_score DESC`, t.params).catch(() => []);
        res.json({ success: true, records: rows });
    }));

    // 工资单二次验证：需要 Bearer(HR) + 再输一次密码
    app.post('/api/hr/security/unlock', wrap('hr', async (req, res) => {
        const id = req.user.staff_id;
        const f = failures.get(id) || { n: 0, until: 0 };
        if (f.until > Date.now())
            return res.status(429).json({ success: false, error: `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} minute(s).` });
        const pw = String((req.body && req.body.password) || '');
        const rows = pw ? await q(`SELECT 1 FROM users WHERE staff_id = ? AND password = ?`, [id, pw]) : [];
        if (!rows.length) {
            f.n += 1; if (f.n >= 5) { f.until = Date.now() + 5 * 60000; f.n = 0; }
            failures.set(id, f);
            return res.status(403).json({ success: false, error: 'Incorrect password.' });
        }
        failures.delete(id);
        for (const [k, v] of unlocks) if (v.exp < Date.now()) unlocks.delete(k);
        const token = crypto.randomBytes(24).toString('hex');
        unlocks.set(token, { staffId: id, exp: Date.now() + UNLOCK_MS });
        res.json({ success: true, unlockToken: token, expiresInSeconds: UNLOCK_MS / 1000 });
    }));

    /* =========================================================
       HR：角色 / 晋升 / 权限面板
       ========================================================= */
    app.get('/api/hr/roles/people', wrap('hr', async (req, res) => {
        const rows = await q(`SELECT u.staff_id, u.name, u.department, u.position, LOWER(TRIM(u.role)) AS role, u.manager_id,
                                     m.name AS manager_name, LOWER(COALESCE(TRIM(u.employment_status),'active')) AS status
                              FROM users u LEFT JOIN users m ON m.staff_id = u.manager_id
                              ORDER BY FIELD(LOWER(TRIM(u.role)),'hr','director','executive','employee'), u.department, u.name`);
        const depts = (await q(`SELECT DISTINCT department FROM users WHERE department IS NOT NULL AND department <> '' ORDER BY department`)).map(r => r.department);
        res.json({ success: true, people: rows, departments: depts, roles: ROLES });
    }));

    app.put('/api/hr/roles/:staffId', wrap('hr', async (req, res) => {
        const id = String(req.params.staffId).trim();
        const role = String(req.body.role || '').trim().toLowerCase();
        const note = String(req.body.note || '').trim().slice(0, 255) || null;
        if (!ROLES.includes(role)) return res.status(400).json({ success: false, error: 'Role must be employee, executive, director or hr.' });
        if (id === req.user.staff_id) return res.status(400).json({ success: false, error: 'You cannot change your own role.' });
        const [u] = await q(`SELECT staff_id, LOWER(TRIM(role)) AS role FROM users WHERE staff_id = ?`, [id]);
        if (!u) return res.status(404).json({ success: false, error: 'Person not found.' });
        if (u.role === role) return res.status(400).json({ success: false, error: 'Already has this role.' });
        if (u.role === 'hr') {
            const [{ n }] = await q(`SELECT COUNT(*) AS n FROM users WHERE LOWER(TRIM(role)) = 'hr' AND staff_id <> ?`, [id]);
            if (!Number(n)) return res.status(409).json({ success: false, error: 'At least one HR account must remain.' });
        }
        await q(`UPDATE users SET role = ? WHERE staff_id = ?`, [role, id]);
        await q(`INSERT INTO role_changes (staff_id, old_role, new_role, changed_by, note) VALUES (?,?,?,?,?)`, [id, u.role, role, req.user.staff_id, note]);
        await q(`DELETE FROM auth_tokens WHERE staff_id = ?`, [id]);           // 强制重新登录，进入新角色首页
        if (role === 'employee' || role === 'hr') await q(`DELETE FROM user_permissions WHERE staff_id = ?`, [id]);
        // 降级后，原来挂在他名下的下属回到「按部门」归属
        if (u.role === 'executive' || u.role === 'director') await q(`UPDATE users SET manager_id = NULL WHERE manager_id = ?`, [id]);
        res.json({ success: true, message: `Role changed: ${u.role} → ${role}. The person must sign in again.` });
    }));

    app.put('/api/hr/roles/:staffId/manager', wrap('hr', async (req, res) => {
        const id = String(req.params.staffId).trim();
        const mid = req.body.manager_id ? String(req.body.manager_id).trim() : null;
        if (mid) {
            if (mid === id) return res.status(400).json({ success: false, error: 'A person cannot report to themselves.' });
            const [m] = await q(`SELECT LOWER(TRIM(role)) AS role FROM users WHERE staff_id = ?`, [mid]);
            if (!m || !['executive', 'director'].includes(m.role)) return res.status(400).json({ success: false, error: 'Manager must be an executive or director.' });
        }
        const r = await q(`UPDATE users SET manager_id = ? WHERE staff_id = ?`, [mid, id]);
        if (!r.affectedRows) return res.status(404).json({ success: false, error: 'Person not found.' });
        res.json({ success: true });
    }));

    app.get('/api/hr/role-changes', wrap('hr', async (req, res) => {
        const rows = await q(`SELECT c.id, c.staff_id, u.name, c.old_role, c.new_role, c.changed_by, c.note, c.created_at
                              FROM role_changes c LEFT JOIN users u ON u.staff_id = c.staff_id ORDER BY c.id DESC LIMIT 100`);
        res.json({ success: true, changes: rows });
    }));

    // 面板数据：某个人的每项权限 + 来源
    app.get('/api/hr/permissions/user/:staffId', wrap('hr', async (req, res) => {
        const id = String(req.params.staffId).trim();
        const [u] = await q(`SELECT staff_id, name, department, position, LOWER(TRIM(role)) AS role FROM users WHERE staff_id = ?`, [id]);
        if (!u) return res.status(404).json({ success: false, error: 'Person not found.' });
        const [rr, ur] = await Promise.all([
            q(`SELECT perm_key, allowed FROM role_permissions WHERE role = ?`, [u.role]),
            q(`SELECT perm_key, allowed FROM user_permissions WHERE staff_id = ?`, [id])
        ]);
        const rm = new Map(rr.map(r => [r.perm_key, !!r.allowed])), um = new Map(ur.map(r => [r.perm_key, !!r.allowed]));
        const items = CATALOG.map(c => {
            let allowed, source;
            if (isHr(u)) { allowed = true; source = 'hr'; }
            else if (c.locked) { allowed = false; source = 'locked'; }
            else if (um.has(c.key)) { allowed = um.get(c.key); source = 'person'; }
            else if (rm.has(c.key)) { allowed = rm.get(c.key); source = 'role'; }
            else { allowed = !!c.def[u.role]; source = 'default'; }
            return { key: c.key, group: c.group, label: c.label, desc: c.desc, locked: !!c.locked || isHr(u), allowed, source };
        });
        res.json({ success: true, person: u, editable: isExec(u), items });
    }));

    // 个人开关；allowed 为 null = 恢复为角色默认
    app.put('/api/hr/permissions/user/:staffId', wrap('hr', async (req, res) => {
        const id = String(req.params.staffId).trim();
        const key = String(req.body.key || '');
        const c = CAT.get(key);
        if (!c) return res.status(400).json({ success: false, error: 'Unknown permission.' });
        if (c.locked) return res.status(403).json({ success: false, error: 'This permission is locked and reserved for HR.' });
        const [u] = await q(`SELECT LOWER(TRIM(role)) AS role FROM users WHERE staff_id = ?`, [id]);
        if (!u) return res.status(404).json({ success: false, error: 'Person not found.' });
        if (!['executive', 'director'].includes(u.role)) return res.status(400).json({ success: false, error: 'Only executives and directors have configurable permissions.' });
        if (req.body.allowed === null) await q(`DELETE FROM user_permissions WHERE staff_id = ? AND perm_key = ?`, [id, key]);
        else await q(`INSERT INTO user_permissions (staff_id, perm_key, allowed, updated_by) VALUES (?,?,?,?)
                      ON DUPLICATE KEY UPDATE allowed = VALUES(allowed), updated_by = VALUES(updated_by)`, [id, key, req.body.allowed ? 1 : 0, req.user.staff_id]);
        res.json({ success: true });
    }));

    // 角色默认（对该角色所有没有个人覆盖的人生效）
    app.get('/api/hr/permissions/role/:role', wrap('hr', async (req, res) => {
        const role = String(req.params.role).toLowerCase();
        if (!['executive', 'director'].includes(role)) return res.status(400).json({ success: false, error: 'Role must be executive or director.' });
        const rr = await q(`SELECT perm_key, allowed FROM role_permissions WHERE role = ?`, [role]);
        const rm = new Map(rr.map(r => [r.perm_key, !!r.allowed]));
        res.json({ success: true, role, items: CATALOG.map(c => ({ key: c.key, group: c.group, label: c.label, desc: c.desc, locked: !!c.locked,
            allowed: c.locked ? false : rm.has(c.key) ? rm.get(c.key) : !!c.def[role] })) });
    }));
    app.put('/api/hr/permissions/role/:role', wrap('hr', async (req, res) => {
        const role = String(req.params.role).toLowerCase();
        const key = String(req.body.key || '');
        const c = CAT.get(key);
        if (!['executive', 'director'].includes(role)) return res.status(400).json({ success: false, error: 'Role must be executive or director.' });
        if (!c) return res.status(400).json({ success: false, error: 'Unknown permission.' });
        if (c.locked) return res.status(403).json({ success: false, error: 'This permission is locked and reserved for HR.' });
        await q(`INSERT INTO role_permissions (role, perm_key, allowed) VALUES (?,?,?) ON DUPLICATE KEY UPDATE allowed = VALUES(allowed)`,
            [role, key, req.body.allowed ? 1 : 0]);
        res.json({ success: true });
    }));

    app.locals.exec = { CATALOG, teamWhere, effectivePerms };
    app.locals.px = { q, wrap, authUser, isHr, isExec, teamWhere, inTeam, effectivePerms, CATALOG };
};
module.exports.payrollGuard = payrollGuard;
module.exports.early = early;
