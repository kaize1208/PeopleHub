// PeopleHub 批次 A：站内收件箱、公告（可要求确认已读）、组织架构、请假日历、审计日志查询。
// 依赖 exec-portal.js 先注册（需要 app.locals.px 的登录与权限工具）。
module.exports = function register(app, db) {
    const px = app.locals.px;
    const { q, wrap, isHr } = px;
    const ACTIVE = `LOWER(COALESCE(TRIM(u.employment_status),'active')) <> 'resigned'`;

    /* ---------- 表 ---------- */
    const ready = (async () => {
        await app.locals.execReady;
        const stmts = [
            `CREATE TABLE IF NOT EXISTS user_notifications (id BIGINT AUTO_INCREMENT PRIMARY KEY, staff_id VARCHAR(50) NOT NULL,
                type VARCHAR(30) NOT NULL, title VARCHAR(150) NOT NULL, body VARCHAR(500) NULL, link VARCHAR(120) NULL,
                is_read TINYINT(1) NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX (staff_id, is_read), INDEX (created_at))`,
            `CREATE TABLE IF NOT EXISTS announcements (id INT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(150) NOT NULL, body TEXT NOT NULL,
                priority VARCHAR(12) NOT NULL DEFAULT 'normal', require_ack TINYINT(1) NOT NULL DEFAULT 0, audience VARCHAR(12) NOT NULL DEFAULT 'all',
                created_by VARCHAR(50) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, expires_at DATE NULL, is_active TINYINT(1) NOT NULL DEFAULT 1)`,
            `CREATE TABLE IF NOT EXISTS announcement_acks (announcement_id INT NOT NULL, staff_id VARCHAR(50) NOT NULL,
                acked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (announcement_id, staff_id))`
        ];
        for (const s of stmts) await q(s);
    })().catch(e => console.error('core-features migration error:', e.message));
    app.locals.coreReady = ready;

    /* ---------- 站内通知 helper（失败不影响业务） ---------- */
    app.locals.notify = (staffId, type, title, body, link) => {
        if (!staffId) return;
        q(`INSERT INTO user_notifications (staff_id, type, title, body, link) VALUES (?,?,?,?,?)`,
            [staffId, type, String(title).slice(0, 150), body ? String(body).slice(0, 500) : null, link || null]).catch(e => console.error('notify error:', e.message));
    };
    // 给某个角色的所有在职人员发通知
    app.locals.notifyRole = (role, type, title, body, link) => {
        q(`INSERT INTO user_notifications (staff_id, type, title, body, link)
           SELECT u.staff_id, ?, ?, ?, ? FROM users u WHERE LOWER(TRIM(u.role)) = ? AND ${ACTIVE}`,
            [type, String(title).slice(0, 150), body ? String(body).slice(0, 500) : null, link || null, role]).catch(e => console.error('notifyRole error:', e.message));
    };

    /* 申请人的审批链：employee -> 直属上级/同部门 executive（没有则 HR）；executive -> director（没有则 HR）；director -> HR */
    async function approversFor(staffId) {
        const [u] = await q(`SELECT staff_id, department, manager_id, LOWER(TRIM(role)) AS role FROM users WHERE staff_id = ?`, [staffId]);
        if (!u) return [];
        const pick = async (sql, p) => (await q(sql, p)).map(r => r.staff_id);
        let ids = [];
        if (u.role === 'employee') {
            if (u.manager_id) ids = [u.manager_id];
            else ids = await pick(`SELECT staff_id FROM users u WHERE LOWER(TRIM(role)) = 'executive' AND department = ? AND ${ACTIVE}`, [u.department || '']);
            if (!ids.length) ids = await pick(`SELECT staff_id FROM users u WHERE LOWER(TRIM(role)) = 'director' AND ${ACTIVE}`);
        } else if (u.role === 'executive') ids = await pick(`SELECT staff_id FROM users u WHERE LOWER(TRIM(role)) = 'director' AND ${ACTIVE}`);
        if (!ids.length) ids = await pick(`SELECT staff_id FROM users u WHERE LOWER(TRIM(role)) = 'hr' AND ${ACTIVE}`);
        return ids;
    }
    app.locals.approversFor = approversFor;

    /* ===== 收件箱 ===== */
    app.get('/api/me/notifications', wrap(null, async (req, res) => {
        await ready;
        const limit = Math.min(Number(req.query.limit) || 50, 200);
        const rows = await q(`SELECT id, type, title, body, link, is_read, created_at FROM user_notifications
                              WHERE staff_id = ? ${req.query.unread === '1' ? 'AND is_read = 0' : ''} ORDER BY id DESC LIMIT ${limit}`, [req.user.staff_id]);
        res.json({ success: true, notifications: rows });
    }));
    app.get('/api/me/notifications/count', wrap(null, async (req, res) => {
        await ready;
        const [r] = await q(`SELECT COUNT(*) AS n FROM user_notifications WHERE staff_id = ? AND is_read = 0`, [req.user.staff_id]);
        const [a] = await q(`SELECT COUNT(*) AS n FROM announcements a WHERE a.is_active = 1 AND a.require_ack = 1 AND (a.expires_at IS NULL OR a.expires_at >= CURDATE())
                             AND ${audienceSql('a', req.user.role)} AND NOT EXISTS (SELECT 1 FROM announcement_acks k WHERE k.announcement_id = a.id AND k.staff_id = ?)`, [req.user.staff_id]);
        res.json({ success: true, unread: Number(r.n), pendingAcks: Number(a.n) });
    }));
    app.put('/api/me/notifications/read', wrap(null, async (req, res) => {
        await ready;
        const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
        if (req.body.all) await q(`UPDATE user_notifications SET is_read = 1 WHERE staff_id = ?`, [req.user.staff_id]);
        else if (ids.length) await q(`UPDATE user_notifications SET is_read = 1 WHERE staff_id = ? AND id IN (?)`, [req.user.staff_id, ids]);
        res.json({ success: true });
    }));

    /* ===== 公告 ===== */
    function audienceSql(alias, role) {
        const group = role === 'employee' ? 'employees' : role === 'hr' ? 'hr' : 'managers';
        return `(${alias}.audience = 'all' OR ${alias}.audience = '${group}' OR (${alias}.audience = 'managers' AND '${role}' IN ('hr')))`;
    }
    const AUD_ROLES = { all: ['employee', 'executive', 'director', 'hr'], employees: ['employee'], managers: ['executive', 'director'] };

    app.get('/api/announcements', wrap(null, async (req, res) => {
        await ready;
        const rows = await q(`SELECT a.id, a.title, a.body, a.priority, a.require_ack, a.audience, a.created_at, a.expires_at, c.name AS created_by_name,
                                     (SELECT acked_at FROM announcement_acks k WHERE k.announcement_id = a.id AND k.staff_id = ?) AS acked_at
                              FROM announcements a LEFT JOIN users c ON c.staff_id = a.created_by
                              WHERE a.is_active = 1 AND (a.expires_at IS NULL OR a.expires_at >= CURDATE()) AND ${audienceSql('a', req.user.role)}
                              ORDER BY (a.priority = 'important') DESC, a.created_at DESC LIMIT 100`, [req.user.staff_id]);
        res.json({ success: true, announcements: rows });
    }));
    app.post('/api/announcements/:id/ack', wrap(null, async (req, res) => {
        await ready;
        const id = Number(req.params.id);
        await q(`INSERT IGNORE INTO announcement_acks (announcement_id, staff_id) VALUES (?, ?)`, [id, req.user.staff_id]);
        res.json({ success: true });
    }));

    app.get('/api/hr/announcements', wrap('hr', async (req, res) => {
        await ready;
        const rows = await q(`SELECT a.*, c.name AS created_by_name FROM announcements a LEFT JOIN users c ON c.staff_id = a.created_by ORDER BY a.id DESC LIMIT 100`);
        for (const a of rows) {
            const roles = AUD_ROLES[a.audience] || AUD_ROLES.all;
            const [t] = await q(`SELECT COUNT(*) AS n FROM users u WHERE LOWER(TRIM(u.role)) IN (?) AND ${ACTIVE}`, [roles]);
            const [k] = await q(`SELECT COUNT(*) AS n FROM announcement_acks k JOIN users u ON u.staff_id = k.staff_id
                                 WHERE k.announcement_id = ? AND LOWER(TRIM(u.role)) IN (?) AND ${ACTIVE}`, [a.id, roles]);
            a.audience_size = Number(t.n); a.acked = Number(k.n);
        }
        res.json({ success: true, announcements: rows });
    }));
    app.post('/api/hr/announcements', wrap('hr', async (req, res) => {
        await ready;
        const b = req.body || {};
        const title = String(b.title || '').trim(), body = String(b.body || '').trim();
        if (!title || !body) return res.status(400).json({ success: false, error: 'Title and message are required.' });
        const audience = AUD_ROLES[b.audience] ? b.audience : 'all';
        const priority = b.priority === 'important' ? 'important' : 'normal';
        const exp = /^\d{4}-\d{2}-\d{2}$/.test(b.expires_at || '') ? b.expires_at : null;
        const r = await q(`INSERT INTO announcements (title, body, priority, require_ack, audience, created_by, expires_at) VALUES (?,?,?,?,?,?,?)`,
            [title.slice(0, 150), body.slice(0, 5000), priority, b.require_ack ? 1 : 0, audience, req.user.staff_id, exp]);
        await q(`INSERT INTO user_notifications (staff_id, type, title, body, link)
                 SELECT u.staff_id, 'announcement', ?, ?, 'announcements.html' FROM users u WHERE LOWER(TRIM(u.role)) IN (?) AND ${ACTIVE}`,
            [(priority === 'important' ? '[Important] ' : '') + title.slice(0, 130), body.slice(0, 200), AUD_ROLES[audience]]);
        res.json({ success: true, id: r.insertId });
    }));
    app.put('/api/hr/announcements/:id', wrap('hr', async (req, res) => {
        await ready;
        await q(`UPDATE announcements SET is_active = ? WHERE id = ?`, [req.body.is_active ? 1 : 0, Number(req.params.id)]);
        res.json({ success: true });
    }));
    app.get('/api/hr/announcements/:id/acks', wrap('hr', async (req, res) => {
        await ready;
        const id = Number(req.params.id);
        const [a] = await q(`SELECT audience FROM announcements WHERE id = ?`, [id]);
        if (!a) return res.status(404).json({ success: false, error: 'Announcement not found.' });
        const rows = await q(`SELECT u.staff_id, u.name, u.department, k.acked_at FROM users u
                              LEFT JOIN announcement_acks k ON k.staff_id = u.staff_id AND k.announcement_id = ?
                              WHERE LOWER(TRIM(u.role)) IN (?) AND ${ACTIVE} ORDER BY (k.acked_at IS NULL) DESC, u.name`, [id, AUD_ROLES[a.audience] || AUD_ROLES.all]);
        res.json({ success: true, people: rows });
    }));

    /* ===== 组织架构 / 通讯录 ===== */
    app.get('/api/org/tree', wrap(null, async (req, res) => {
        const rows = await q(`SELECT u.staff_id, u.name, u.position, u.department, u.email, u.phone, u.profile_photo, u.manager_id, LOWER(TRIM(u.role)) AS role
                              FROM users u WHERE ${ACTIVE} ORDER BY u.name`);
        const by = new Map(rows.map(r => [r.staff_id, r]));
        const directors = rows.filter(r => r.role === 'director');
        const execByDept = new Map();
        rows.filter(r => r.role === 'executive').forEach(r => { if (!execByDept.has(r.department)) execByDept.set(r.department, r); });
        const root = directors[0] || null;
        const nodes = rows.map(r => {
            let parent = null, how = 'root';
            if (r.manager_id && by.has(r.manager_id) && r.manager_id !== r.staff_id) { parent = r.manager_id; how = 'direct'; }
            else if (r.role === 'employee') {
                const e = execByDept.get(r.department);
                if (e) { parent = e.staff_id; how = 'department'; } else if (root) { parent = root.staff_id; how = 'default'; }
            } else if (r.role !== 'director' && root) { parent = root.staff_id; how = 'default'; }
            if (r.role === 'director' && root && r.staff_id !== root.staff_id) { parent = root.staff_id; how = 'default'; }
            return { ...r, parent_id: parent, reporting: how };
        });
        res.json({ success: true, nodes });
    }));

    /* ===== 请假日历 ===== */
    app.get('/api/calendar/leaves', wrap(null, async (req, res) => {
        const m = /^(\d{4})-(\d{2})$/.exec(req.query.month || '');
        const now = new Date();
        const y = m ? Number(m[1]) : now.getFullYear(), mo = m ? Number(m[2]) : now.getMonth() + 1;
        const first = `${y}-${String(mo).padStart(2, '0')}-01`;
        const last = `${y}-${String(mo).padStart(2, '0')}-${String(new Date(y, mo, 0).getDate()).padStart(2, '0')}`;
        const u = req.user;
        let scope = '', params = [];
        if (isHr(u) || u.role === 'director') scope = `1 = 1`;
        else if (u.role === 'executive') { const t = px.teamWhere(u); scope = `(${t.sql} OR u.staff_id = ?)`; params = [...t.params, u.staff_id]; }
        else { scope = `(u.department = ? AND u.department IS NOT NULL)`; params = [u.department || '\u0000']; }
        const leaves = await q(`SELECT la.id, la.staff_id, u.name, u.department, la.leave_type, la.start_date, la.end_date, la.days, la.status
                                FROM leave_applications la JOIN users u ON u.staff_id = la.staff_id
                                WHERE ${scope} AND ${ACTIVE} AND la.start_date <= ? AND la.end_date >= ?
                                  AND (LOWER(la.status) = 'approved' OR (LOWER(la.status) = 'pending' AND (la.staff_id = ? OR ? <> 'employee')))
                                ORDER BY la.start_date`, [...params, last, first, u.staff_id, u.role]);
        const heads = await q(`SELECT u.department, COUNT(*) AS n FROM users u WHERE ${ACTIVE} AND LOWER(TRIM(u.role)) IN ('employee','executive') GROUP BY u.department`);
        res.json({ success: true, month: `${y}-${String(mo).padStart(2, '0')}`, leaves, headcount: heads,
            scope: isHr(u) || u.role === 'director' ? 'company' : u.role === 'executive' ? 'team' : 'department' });
    }));

    /* ===== 审计日志（仅 HR） ===== */
    app.get('/api/hr/audit', wrap('hr', async (req, res) => {
        const cond = ['1 = 1'], p = [];
        if (req.query.entity) { cond.push('entity = ?'); p.push(String(req.query.entity)); }
        if (req.query.actor) { cond.push('(actor_id = ? OR actor_name LIKE ?)'); p.push(String(req.query.actor), `%${req.query.actor}%`); }
        if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '')) { cond.push('at >= ?'); p.push(req.query.from); }
        if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '')) { cond.push('at < DATE_ADD(?, INTERVAL 1 DAY)'); p.push(req.query.to); }
        if (req.query.q) { cond.push('(entity_id LIKE ? OR path LIKE ? OR after_json LIKE ?)'); p.push(...Array(3).fill(`%${req.query.q}%`)); }
        const rows = await q(`SELECT id, at, actor_id, actor_name, actor_role, method, path, entity, entity_id, action, before_json, after_json, ip
                              FROM audit_log WHERE ${cond.join(' AND ')} ORDER BY id DESC LIMIT 500`, p);
        const ents = await q(`SELECT DISTINCT entity FROM audit_log ORDER BY entity`);
        res.json({ success: true, logs: rows, entities: ents.map(e => e.entity) });
    }));

    // 有请假提交时，通知审批人（由 server.js 的早期中间件调用）
    app.locals.onLeaveApplied = async (staffId, leaveId) => {
        try {
            const [u] = await q(`SELECT name FROM users WHERE staff_id = ?`, [staffId]);
            const ids = await approversFor(staffId);
            const roles = ids.length ? await q(`SELECT staff_id, LOWER(TRIM(role)) AS role FROM users WHERE staff_id IN (?)`, [ids]) : [];
            roles.forEach(r => app.locals.notify(r.staff_id, 'leave', 'New leave request', `${u ? u.name : staffId} submitted a leave request.`, r.role === 'hr' ? 'hr-leaves.html' : 'exec-leaves.html'));
        } catch (e) { console.error('onLeaveApplied error:', e.message); }
    };
};
