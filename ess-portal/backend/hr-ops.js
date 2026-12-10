// PeopleHub: statutory payroll estimate (EPF / SOCSO / EIS / PCB), daily database backup, old-notification migration.
const fs = require('fs');
const path = require('path');

/* ======================================================================
   Malaysian statutory deductions - ESTIMATE ONLY (employee share, Malaysian citizen under 60)
   EPF  : 11% of wages, rounded up to the next ringgit
   SOCSO: 0.5% of wages, wage ceiling RM 6,000, rounded up to the next 5 sen
   EIS  : 0.2% of wages, wage ceiling RM 6,000, rounded up to the next 5 sen
   PCB  : simplified monthly tax = annual resident tax / 12 (single, no spouse or children),
          reliefs: individual RM 9,000, EPF up to RM 4,000, SOCSO + EIS up to RM 350, rebate RM 400 if chargeable income <= RM 35,000.
   The official EPF / SOCSO tables and the LHDN PCB formula give the exact amounts; HR should confirm before paying.
   ====================================================================== */
const BANDS = [[5000, 0], [20000, 0.01], [35000, 0.03], [50000, 0.06], [70000, 0.11], [100000, 0.19], [400000, 0.25], [600000, 0.26], [2000000, 0.28], [Infinity, 0.30]];
const up5 = v => Math.ceil(v * 20 - 1e-9) / 20;
const r2 = v => Math.round(v * 100) / 100;
function annualTax(chargeable) {
    let tax = 0, prev = 0;
    for (const [top, rate] of BANDS) {
        if (chargeable > prev) tax += (Math.min(chargeable, top) - prev) * rate;
        prev = top;
    }
    return tax;
}
function statutory(gross) {
    const wage = Math.max(0, Number(gross) || 0);
    const epf = Math.ceil(wage * 0.11 - 1e-9);
    const base = Math.min(wage, 6000);
    const socso = r2(up5(base * 0.005));
    const eis = r2(up5(base * 0.002));
    const chargeable = Math.max(0, wage * 12 - 9000 - Math.min(epf * 12, 4000) - Math.min((socso + eis) * 12, 350));
    let tax = annualTax(chargeable);
    if (chargeable <= 35000) tax = Math.max(0, tax - 400);
    const pcb = r2(tax / 12);
    return { epf: r2(epf), socso, eis, pcb, note: 'Estimate (EPF 11%, SOCSO 0.5%, EIS 0.2%, simplified PCB for a single resident). Confirm with the official tables.' };
}

/* ====================== SQL dump without any extra package ====================== */
const pad = n => String(n).padStart(2, '0');
const fmtDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
function lit(v) {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (v instanceof Date) return isNaN(v) ? 'NULL' : `'${fmtDate(v)}'`;
    if (Buffer.isBuffer(v)) return v.length ? `X'${v.toString('hex')}'` : "''";
    return "'" + String(v).replace(/[\0\n\r\b\t\\'"\x1a]/g, c => ({ '\0': '\\0', '\n': '\\n', '\r': '\\r', '\b': '\\b', '\t': '\\t', '\\': '\\\\', "'": "\\'", '"': '\\"', '\x1a': '\\Z' })[c]) + "'";
}

module.exports = function register(app, db) {
    const px = app.locals.px;
    const { wrap } = px;
    const q = (sql, params = []) => new Promise((ok, no) => db.query(sql, params, (e, r) => e ? no(e) : ok(r)));
    const backupDir = path.join(__dirname, '../backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

    /* ---------- start-up migration ---------- */
    const ready = (async () => {
        try {
            const col = await q(`SHOW COLUMNS FROM payroll_records LIKE 'pcb'`).catch(() => null);
            if (col && !col.length) { await q(`ALTER TABLE payroll_records ADD COLUMN pcb DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER eis`); console.log('payroll_records: added column pcb'); }
        } catch (e) { console.error('pcb column check failed:', e.message); }
        try {
            // The old message-only `notifications` table is replaced by user_notifications. Copy what it holds to every HR user, then remove it.
            const old = await q(`SHOW TABLES LIKE 'notifications'`);
            if (old.length) {
                const rows = await q(`SELECT message, is_read, created_at FROM notifications`);
                const hrs = await q(`SELECT staff_id FROM users WHERE LOWER(TRIM(role)) = 'hr'`);
                for (const n of rows) for (const h of hrs)
                    await q(`INSERT INTO user_notifications (staff_id, type, title, body, link, is_read, created_at) VALUES (?,?,?,?,?,?,?)`,
                        [h.staff_id, 'system', 'Notification', String(n.message).slice(0, 500), null, n.is_read ? 1 : 0, n.created_at]);
                await q(`DROP TABLE notifications`);
                console.log(`Old notifications table migrated (${rows.length} row(s)) and removed.`);
            }
        } catch (e) { console.error('notification migration skipped:', e.message); }
    })();
    const W = (needs, fn) => wrap(needs, async (req, res) => { await ready; return fn(req, res); });

    /* ---------- statutory estimate ---------- */
    app.post('/api/hr/payroll/statutory', W('hr', async (req, res) => {
        const b = req.body || {};
        const n = v => Math.max(0, Number(v) || 0);
        const gross = n(b.basic_salary) + n(b.allowances) + n(b.overtime);
        res.json({ success: true, gross: r2(gross), ...statutory(gross) });
    }));

    /* ---------- backups ---------- */
    async function makeBackup(kind) {
        const now = new Date();
        const name = `peoplehub-${kind}-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.sql`;
        const tmp = path.join(backupDir, name + '.tmp'), file = path.join(backupDir, name);
        const out = fs.createWriteStream(tmp, { encoding: 'utf8' });
        const write = s => new Promise((ok, no) => out.write(s, e => e ? no(e) : ok()));
        try {
            const [{ db: dbName }] = await q('SELECT DATABASE() AS db');
            await write(`-- PeopleHub database backup\n-- Database: ${dbName}\n-- Created: ${now.toISOString()}\n\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n\n`);
            const tables = (await q(`SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'`)).map(r => Object.values(r)[0]);
            for (const t of tables) {
                const [c] = await q(`SHOW CREATE TABLE \`${t}\``);
                await write(`DROP TABLE IF EXISTS \`${t}\`;\n${c['Create Table']};\n\n`);
                let offset = 0;
                for (;;) {
                    const rows = await q(`SELECT * FROM \`${t}\` LIMIT 500 OFFSET ${offset}`);
                    if (!rows.length) break;
                    const cols = Object.keys(rows[0]).map(k => `\`${k}\``).join(', ');
                    await write(`INSERT INTO \`${t}\` (${cols}) VALUES\n${rows.map(r => '(' + Object.values(r).map(lit).join(', ') + ')').join(',\n')};\n`);
                    offset += rows.length;
                    if (rows.length < 500) break;
                }
                await write('\n');
            }
            await write('SET FOREIGN_KEY_CHECKS=1;\n');
            await new Promise((ok, no) => out.end(e => e ? no(e) : ok()));
            fs.renameSync(tmp, file);
        } catch (e) {
            try { out.destroy(); fs.unlinkSync(tmp); } catch (_) {}
            throw e;
        }
        // keep the latest 14 automatic backups
        const autos = fs.readdirSync(backupDir).filter(f => /^peoplehub-auto-.*\.sql$/.test(f)).sort();
        autos.slice(0, Math.max(0, autos.length - 14)).forEach(f => { try { fs.unlinkSync(path.join(backupDir, f)); } catch (_) {} });
        return { file: name, size: fs.statSync(file).size };
    }
    const listBackups = () => fs.readdirSync(backupDir).filter(f => /^peoplehub-.*\.sql$/.test(f)).sort().reverse()
        .map(f => { const st = fs.statSync(path.join(backupDir, f)); return { file: f, size: st.size, created_at: st.mtime, kind: f.startsWith('peoplehub-auto-') ? 'Automatic' : 'Manual' }; });

    app.get('/api/hr/backups', W('hr', async (req, res) => res.json({ success: true, backups: listBackups(), keep: 14, schedule: 'Every day after 02:00' })));
    app.post('/api/hr/backups', W('hr', async (req, res) => {
        try { res.json({ success: true, ...(await makeBackup('manual')) }); }
        catch (e) { console.error('manual backup failed:', e.message); res.status(500).json({ success: false, error: 'Backup failed: ' + e.message }); }
    }));
    app.get('/api/hr/backups/:file', W('hr', async (req, res) => {
        const f = String(req.params.file);
        if (!/^peoplehub-(auto|manual)-[\d-]+\.sql$/.test(f) || !fs.existsSync(path.join(backupDir, f))) return res.status(404).json({ success: false, error: 'Backup file not found.' });
        res.download(path.join(backupDir, f), f);
    }));

    // every 30 minutes: after 02:00 (Malaysia time) take today's automatic backup if it does not exist yet
    setInterval(async () => {
        try {
            await ready;
            const my = new Date(Date.now() + 8 * 3600e3);
            if (my.getUTCHours() < 2) return;
            const today = my.toISOString().slice(0, 10);
            if (listBackups().some(b => b.kind === 'Automatic' && new Date(b.created_at.getTime() + 8 * 3600e3).toISOString().slice(0, 10) === today)) return;
            const r = await makeBackup('auto');
            console.log(`Daily backup saved: ${r.file} (${Math.round(r.size / 1024)} KB)`);
        } catch (e) { console.error('daily backup failed:', e.message); }
    }, 30 * 60 * 1000).unref();
    // also take one shortly after start-up when none exists for today (so a first backup does not wait for 02:00)
    setTimeout(async () => {
        try {
            await ready;
            const today = new Date().toDateString();
            if (!listBackups().some(b => b.kind === 'Automatic' && new Date(b.created_at).toDateString() === today)) { const r = await makeBackup('auto'); console.log(`Start-up backup saved: ${r.file}`); }
        } catch (e) { console.error('start-up backup failed:', e.message); }
    }, 20000).unref();
};
module.exports.statutory = statutory;
