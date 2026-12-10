
require('dotenv').config();
const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const nodemailer = require('nodemailer');
const axios = require('axios');

const app = express();

app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Payroll-Unlock']
}));

app.use(express.json());

// 工资单接口需要「二次输入密码」后的解锁令牌（见 exec-portal.js）
const execPortal = require('./exec-portal');
execPortal.early(app, () => db);
const hrWorkflows = require('./hr-workflows');
const { statutory: estimateStatutory } = require('./hr-ops');
hrWorkflows.early(app, () => db);


function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    })[character]);
}


// Static files
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
app.use(express.static(path.join(__dirname, '..')));

// ==========================================
// DATABASE CONNECTION
// ==========================================

const db = mysql.createConnection({
    host: '127.0.0.1',
    port: 3307,
    user: 'root',
    password: '',
    database: 'peoplehub_db'
});

db.connect((err) => {
    if (err) {
        console.error('❌ Database connection failed:', err.message);
    } else {
        console.log('✅ Successfully connected to MySQL database!');
    }
});


function query(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.query(sql, params, (err, results) => {
            if (err) {
                reject(err);
            } else {
                resolve(results);
            }
        });
    });
}

// Determine turnover risk level
function getRiskLevel(score) {
    if (score === null || score === undefined ||
        !Number.isFinite(Number(score))) {
        return 'Not analysed';
    }

    const riskScore = Number(score);

    if (riskScore >= 60) {
        return 'High';
    }

    if (riskScore >= 30) {
        return 'Medium';
    }

    return 'Low';
}

// ==========================================
// EMAIL CONFIGURATION
// ==========================================

const emailUser = process.env.EMAIL_USER;
const emailAppPassword = process.env.EMAIL_APP_PASSWORD;

let transporter = null;

if (emailUser && emailAppPassword) {
    transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: emailUser,
            pass: emailAppPassword
        }
    });

    console.log('✅ Email service configured:', emailUser);
} else {
    console.warn('⚠️ Email service is not configured.');
}

// ==========================================
// FILE UPLOAD CONFIGURATION
// ==========================================

const uploadDir = path.join(__dirname, '../uploads');

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },

    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname);
        const prefix = req.params.staffId || 'applicant';

        cb(null, prefix + '-' + Date.now() + ext);
    }
});

const upload = multer({ storage: storage });

// ==========================================
// LEAVE SUPPORTING DOCUMENT UPLOAD
// ==========================================
// Separate folder for leave documents.
// The existing /uploads static route already serves this folder.
const leaveUploadDir = path.join(uploadDir, 'leave-documents');

if (!fs.existsSync(leaveUploadDir)) {
    fs.mkdirSync(leaveUploadDir, { recursive: true });
}

const leaveDocumentStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, leaveUploadDir);
    },

    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const safeStaffId = String(req.body.staffId || 'staff')
            .replace(/[^a-zA-Z0-9_-]/g, '');

        cb(null, `${safeStaffId}-${Date.now()}${ext}`);
    }
});

const leaveDocumentUpload = multer({
    storage: leaveDocumentStorage,
    limits: {
        fileSize: 5 * 1024 * 1024
    },
    fileFilter: (req, file, cb) => {
        const allowedMimeTypes = [
            'application/pdf',
            'image/jpeg',
            'image/png'
        ];

        if (!allowedMimeTypes.includes(file.mimetype)) {
            return cb(new Error('Only PDF, JPG and PNG files are allowed.'));
        }

        cb(null, true);
    }
});


// Employee training certificate uploads (PDF/JPG/PNG, max 5 MB).
const trainingUploadDir = path.join(uploadDir, 'training-certificates');
if (!fs.existsSync(trainingUploadDir)) {
    fs.mkdirSync(trainingUploadDir, { recursive: true });
}
const trainingCertificateStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, trainingUploadDir),
    filename: (req, file, cb) => {
        const safeStaffId = String(req.params.staffId || 'staff').replace(/[^a-zA-Z0-9_-]/g, '');
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `${safeStaffId}-${Date.now()}${ext}`);
    }
});
const trainingCertificateUpload = multer({
    storage: trainingCertificateStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ['application/pdf', 'image/jpeg', 'image/png'];
        if (!allowed.includes(file.mimetype)) {
            return cb(new Error('Only PDF, JPG and PNG files are allowed.'));
        }
        cb(null, true);
    }
});

// ==========================================
// 1. LOGIN AND REGISTRATION API
// ==========================================

app.post('/api/login', (req, res) => {
    const staffId = String(req.body.staffId || '').trim();
    const password = String(req.body.password || '');

    if (!staffId || !password) {
        return res.status(400).json({
            error: 'Please enter your Staff ID and password.'
        });
    }

    const sql = `
        SELECT * FROM users
        WHERE staff_id = ? AND password = ?
        LIMIT 1
    `;

    db.query(sql, [staffId, password], (err, results) => {
        if (err) {
            console.error('Login database error:', err);
            return res.status(500).json({ error: 'Database error. Please try again.' });
        }

        if (!results || results.length === 0) {
            return res.status(401).json({ error: 'Invalid Staff ID or Password.' });
        }

        const user = results[0];
        const role = String(user.role || '').trim().toLowerCase();
        const employmentStatus = String(user.employment_status || 'Active').trim().toLowerCase();

        // Resigned employees cannot sign in, but their historical HR records remain stored.
        if (role === 'employee' && employmentStatus === 'resigned') {
            return res.status(403).json({
                error: 'Your employment status is Resigned. Please contact HR if you believe this is incorrect.'
            });
        }

        // Select the destination from the database role. Users cannot choose their own portal.
        const dashboardByRole = {
            hr: 'hr-home.html',
            hr_admin: 'hr-home.html',
            director: 'director-home.html',
            executive: 'executive-home.html',
            employee: 'employee-home.html',
            staff: 'employee-home.html'
        };

        const redirect = dashboardByRole[role];

        if (!redirect) {
            console.warn(`Login blocked: unsupported role "${role}" for ${staffId}`);
            return res.status(403).json({
                error: 'Your account role is not configured. Please contact HR.'
            });
        }

        const sendLogin = (token) => res.json({
            message: 'Login successful',
            redirect,
            token: token || null,
            user: {
                staffId: user.staff_id,
                name: user.name,
                role: user.role
            }
        });

        // 新接口（主管端 / 角色权限）使用的 token；失败不影响旧页面登录
        if (typeof app.locals.issueToken === 'function') {
            return app.locals.issueToken(user.staff_id, (tokErr, token) => {
                if (tokErr) console.error('Issue token error:', tokErr.message);
                sendLogin(token);
            });
        }
        return sendLogin(null);
    });
});


// 注册：所有人（员工 / 主管 / HR / 总监）使用同一套编号 EMP1001, EMP1002 ...，角色只由 role 字段区分。
function generateNextStaffId(role, cb) {
    const prefix = 'EMP';
    // 取该前缀下最大的数字 +1，并保持现有位数（EMP1018 -> EMP1019）。
    // 纯数字账号（如 222）和其他前缀不受影响。
    const sql = `
        SELECT staff_id
        FROM users
        WHERE staff_id REGEXP ?
        ORDER BY CAST(SUBSTRING(staff_id, ${prefix.length + 1}) AS UNSIGNED) DESC
        LIMIT 1
    `;
    db.query(sql, ['^' + prefix + '[0-9]+$'], (err, rows) => {
        if (err) return cb(err);
        const last = rows.length ? rows[0].staff_id.slice(prefix.length) : '';
        const next = (last ? parseInt(last, 10) : 0) + 1;
        cb(null, prefix + String(next).padStart(Math.max(4, last.length), '0'));
    });
}

app.post('/api/register', (req, res) => {
    const { name, email, password } = req.body;
    const role = (req.body.role === 'hr') ? 'hr' : 'employee';

    if (!name || !email || !password) {
        return res.status(400).json({ error: "Name, email and password are required." });
    }

    db.query('SELECT 1 FROM users WHERE email = ?', [email], (err, results) => {
        if (err) return res.status(500).json({ error: "Database error" });
        if (results.length > 0) {
            return res.status(400).json({ error: "Email already exists!" });
        }

        const tryInsert = (attempt) => {
            generateNextStaffId(role, (idErr, staffId) => {
                if (idErr) return res.status(500).json({ error: "Failed to generate Staff ID" });

                db.query(
                    'INSERT INTO users (staff_id, name, email, password, role) VALUES (?, ?, ?, ?, ?)',
                    [staffId, name, email, password, role],
                    (insErr) => {
                        // 两个人同时注册撞到同一个编号 -> 重新取下一个
                        if (insErr && insErr.code === 'ER_DUP_ENTRY' && attempt < 5) {
                            return tryInsert(attempt + 1);
                        }
                        if (insErr) return res.status(500).json({ error: "Failed to register user" });
                        res.json({
                            message: "Registration successful!",
                            user: { staffId, name, role }
                        });
                    }
                );
            });
        };
        tryInsert(0);
    });
});

// ==========================================
// 忘记密码 / 重设密码（HR 和员工共用）
// ==========================================
db.query(`
    CREATE TABLE IF NOT EXISTS password_resets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        staff_id VARCHAR(50) NOT NULL,
        token_hash CHAR(64) NOT NULL,
        expires_at DATETIME NOT NULL,
        used TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX (token_hash)
    )
`, (err) => { if (err) console.error('password_resets table error:', err.message); });

const crypto = require('crypto');
const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost/FYP_System/ess-portal').replace(/\/$/, '');

app.post('/api/forgot-password', (req, res) => {
    const email = String(req.body.email || '').trim();
    const generic = { message: "If this email is registered, a reset link has been sent." };
    if (!email) return res.status(400).json({ error: "Email is required." });

    db.query('SELECT staff_id, name, email FROM users WHERE email = ? LIMIT 1', [email], (err, rows) => {
        if (err) return res.status(500).json({ error: "Database error" });
        if (rows.length === 0) return res.json(generic); // 不透露邮箱是否存在

        const user = rows[0];
        const token = crypto.randomBytes(32).toString('hex');
        const hash = crypto.createHash('sha256').update(token).digest('hex');

        db.query(
            'INSERT INTO password_resets (staff_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 MINUTE))',
            [user.staff_id, hash],
            (insErr) => {
                if (insErr) return res.status(500).json({ error: "Database error" });

                const link = `${FRONTEND_URL}/reset-password.html?token=${token}`;
                if (!transporter) {
                    // 没配置邮件时，把链接打印在服务器终端，开发/演示用
                    console.log(`🔑 [DEV] Password reset link for ${user.staff_id}: ${link}`);
                    return res.json(generic);
                }
                transporter.sendMail({
                    from: emailUser,
                    to: user.email,
                    subject: 'PeopleHub - Reset your password',
                    html: `<p>Hi ${user.name},</p>
                           <p>Click the link below to reset your password. It expires in 30 minutes.</p>
                           <p><a href="${link}">${link}</a></p>
                           <p>If you did not request this, you can ignore this email.</p>`
                }, (mailErr) => {
                    if (mailErr) console.error('Reset email error:', mailErr.message);
                    res.json(generic);
                });
            }
        );
    });
});

app.post('/api/reset-password', (req, res) => {
    const token = String(req.body.token || '');
    const password = String(req.body.password || '');
    if (!token) return res.status(400).json({ error: "Invalid reset link." });
    if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters." });

    const hash = crypto.createHash('sha256').update(token).digest('hex');
    db.query(
        'SELECT id, staff_id FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > NOW() LIMIT 1',
        [hash],
        (err, rows) => {
            if (err) return res.status(500).json({ error: "Database error" });
            if (rows.length === 0) return res.status(400).json({ error: "This reset link is invalid or has expired." });

            const reset = rows[0];
            db.query('UPDATE users SET password = ? WHERE staff_id = ?', [password, reset.staff_id], (uErr) => {
                if (uErr) return res.status(500).json({ error: "Failed to update password" });
                db.query('UPDATE password_resets SET used = 1 WHERE staff_id = ?', [reset.staff_id], () => {
                    res.json({ message: "Password updated. You can now sign in." });
                });
            });
        }
    );
});

// ==========================================
// 2. PROFILE API
// ==========================================

app.get('/api/profile/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ error: 'Staff ID is required.' });
    }

    // SELECT * avoids "Unknown column" errors when the live users table
    // differs slightly from an older SQL dump. Return only profile fields.
    const sql = `SELECT * FROM users WHERE staff_id = ? LIMIT 1`;

    db.query(sql, [staffId], (err, results) => {
        if (err) {
            console.error('[GET /api/profile/:staffId] Database error:', {
                code: err.code,
                message: err.message,
                sqlMessage: err.sqlMessage
            });

            return res.status(500).json({
                error: 'Database error while loading profile.',
                code: err.code || 'UNKNOWN_DATABASE_ERROR',
                details: err.sqlMessage || err.message || 'No database details available.'
            });
        }

        if (!results || results.length === 0) {
            return res.status(404).json({
                error: 'User not found. Please check the staff ID stored in your login session.'
            });
        }

        const user = results[0];

        // Do not send password or other unrelated columns to the browser.
        const profile = {
            staff_id: user.staff_id,
            name: user.name,
            email: user.email,
            role: user.role,
            department: user.department,
            position: user.position,
            phone: user.phone,
            address: user.address,
            bank_account: user.bank_account,
            bank_name: user.bank_name,
            ic_number: user.ic_number,
            profile_photo: user.profile_photo,
            cover_photo: user.cover_photo,
            guardian_name: user.guardian_name,
            guardian_phone: user.guardian_phone,
            gender: user.gender,
            date_of_birth: user.date_of_birth,
            nationality: user.nationality,
            join_date: user.join_date,
            employment_type: user.employment_type,
            emergency_contact_name: user.emergency_contact_name,
            emergency_contact_phone: user.emergency_contact_phone,
            emergency_contact_relationship: user.emergency_contact_relationship,
            update_status: user.update_status,
            employment_status: user.employment_status,
            resignation_date: user.resignation_date,
            resignation_reason: user.resignation_reason,
            manager_id: user.manager_id,
            created_at: user.created_at
        };

        return res.json(profile);
    });
});

app.put('/api/profile/:staffId', (req, res) => {

    const staffId = req.params.staffId;

    const {
        name,
        gender,
        phone,
        email,
        address,
        bank_account,
        bank_name,
        ic_number,
        newPassword,
        currentPassword,
        guardian_name,
        guardian_phone
    } = req.body;

    let updateFields = [];
    let updateValues = [];

    if (name !== undefined) {
        updateFields.push("name = ?");
        updateValues.push(name);
    }

    if (gender !== undefined) {
        updateFields.push("gender = ?");
        updateValues.push(gender);
    }

    if (phone !== undefined) {
        updateFields.push("phone = ?");
        updateValues.push(phone);
    }

    if (email !== undefined) {
        updateFields.push("email = ?");
        updateValues.push(email);
    }

    if (address !== undefined) {
        updateFields.push("address = ?");
        updateValues.push(address);
    }

    if (bank_account !== undefined) {
        updateFields.push("bank_account = ?");
        updateValues.push(bank_account);
    }

    if (bank_name !== undefined) {
        updateFields.push("bank_name = ?");
        updateValues.push(bank_name);
    }

    if (ic_number !== undefined) {
        updateFields.push("ic_number = ?");
        updateValues.push(ic_number);
    }

    if (guardian_name !== undefined) {
        updateFields.push("guardian_name = ?");
        updateValues.push(guardian_name);
    }

    if (guardian_phone !== undefined) {
        updateFields.push("guardian_phone = ?");
        updateValues.push(guardian_phone);
    }

    if (newPassword && newPassword.trim() !== '') {
        if (!currentPassword || !currentPassword.trim()) {
            return res.status(400).json({
                error: 'Please provide your current password.'
            });
        }

        db.query(
            'SELECT password FROM users WHERE staff_id = ? LIMIT 1',
            [staffId],
            (passwordErr, passwordRows) => {
                if (passwordErr) {
                    console.error('Current password check error:', passwordErr);
                    return res.status(500).json({ error: 'Unable to verify current password.' });
                }

                if (passwordRows.length === 0) {
                    return res.status(404).json({ error: 'User not found.' });
                }

                // This project currently stores passwords as plain text.
                // Keep the same storage format so existing login continues to work.
                if (String(passwordRows[0].password) !== String(currentPassword)) {
                    return res.status(400).json({ error: 'Current password is incorrect.' });
                }

                updateFields.push('password = ?');
                updateValues.push(newPassword);
                runProfileUpdate();
            }
        );
        return;
    }

    if (updateFields.length === 0) {
        return res.json({
            message: "No changes provided"
        });
    }

    runProfileUpdate();

    function runProfileUpdate() {
        if (updateFields.length === 0) {
            return res.json({ message: 'No changes provided' });
        }

        const values = [...updateValues, staffId];
        const sql = `
            UPDATE users
            SET ${updateFields.join(', ')}
            WHERE staff_id = ?
        `;

        db.query(sql, values, (err, result) => {
            if (err) {
                console.error('Profile update error:', err);
                if (err.code === 'ER_DUP_ENTRY') {
                    return res.status(409).json({ error: 'This email address is already in use.' });
                }
                return res.status(500).json({ error: err.message });
            }

            if (result.affectedRows === 0) {
                return db.query('SELECT staff_id FROM users WHERE staff_id = ? LIMIT 1', [staffId], (checkErr, rows) => {
                    if (checkErr) return res.status(500).json({ error: 'Unable to verify profile.' });
                    if (rows.length === 0) return res.status(404).json({ error: 'User not found.' });
                    return res.json({ message: 'No profile changes detected.' });
                });
            }

            return res.json({ message: 'Profile updated successfully!' });
        });
    }
});


// Upload Avatar
const avatarUpload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (/^image\/(png|jpe?g|webp)$/.test(file.mimetype)) return cb(null, true);
        cb(new Error('Please upload a JPG, PNG or WEBP image.'));
    }
});
app.post('/api/upload-avatar/:staffId',
    (req, res, next) => avatarUpload.single('avatar')(req, res, err => {
        if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The image is larger than 5MB.' : err.message });
        next();
    }),
    (req, res) => {

        if (!req.file) {
            return res.status(400).json({
                error: "No file uploaded"
            });
        }

        const photoPath = req.file.filename;

        const sql = `
            UPDATE users
            SET profile_photo = ?
            WHERE staff_id = ?
        `;

        db.query(sql, [photoPath, req.params.staffId], (err) => {

            if (err) {
                return res.status(500).json({
                    error: err.message
                });
            }

            res.json({
                message: "Avatar updated successfully!",
                photo: photoPath
            });
        });
    }
);


// Upload Cover
app.post('/api/upload-cover/:staffId',
    upload.single('cover'),
    (req, res) => {

        if (!req.file) {
            return res.status(400).json({
                error: "No file uploaded"
            });
        }

        const coverPath = req.file.filename;

        const sql = `
            UPDATE users
            SET cover_photo = ?
            WHERE staff_id = ?
        `;

        db.query(sql, [coverPath, req.params.staffId], (err) => {

            if (err) {
                return res.status(500).json({
                    error: err.message
                });
            }

            res.json({
                message: "Cover updated successfully!",
                photo: coverPath
            });
        });
    }
);

// Get a consistent Malaysia-local date and time for attendance records.
function getMalaysiaDateTimeParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kuala_Lumpur',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date());

    const values = {};
    parts.forEach(part => {
        if (part.type !== 'literal') values[part.type] = part.value;
    });

    return {
        date: `${values.year}-${values.month}-${values.day}`,
        time: `${values.hour}:${values.minute}:${values.second}`,
        timeShort: `${values.hour}:${values.minute}`
    };
}

// Company-wide working schedule: Monday-Friday, 09:00-18:00, with 13:00-14:00 lunch.
const WORK_START_TIME = '09:00';
const LUNCH_START_MINUTES = 13 * 60;
const LUNCH_END_MINUTES = 14 * 60;

function calculateNetWorkingHours(clockIn, clockOut) {
    const [inHour, inMinute] = String(clockIn).slice(0, 5).split(':').map(Number);
    const [outHour, outMinute] = String(clockOut).slice(0, 5).split(':').map(Number);
    const start = inHour * 60 + inMinute;
    const end = outHour * 60 + outMinute;
    if (end <= start) return 0;

    const elapsedMinutes = end - start;
    const lunchOverlap = Math.max(0,
        Math.min(end, LUNCH_END_MINUTES) - Math.max(start, LUNCH_START_MINUTES)
    );
    return Math.max(0, Math.min(480, elapsedMinutes - lunchOverlap)) / 60;
}

// ==========================================
// 3. ATTENDANCE API
// ==========================================

app.post('/api/attendance/clock-in', (req, res) => {
    const staffId = String(req.body.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ error: 'Staff ID is required.' });
    }

    db.query(
        `SELECT staff_id, role, employment_status
         FROM users
         WHERE staff_id = ?
         LIMIT 1`,
        [staffId],
        (employeeErr, employeeRows) => {
            if (employeeErr) {
                console.error('Clock-in employee lookup error:', employeeErr);
                return res.status(500).json({ error: 'Unable to verify employee.', details: employeeErr.message });
            }

            if (!employeeRows.length) {
                return res.status(404).json({ error: 'Employee account not found.' });
            }

            const employee = employeeRows[0];
            if (String(employee.role || '').toLowerCase() === 'employee' &&
                String(employee.employment_status || 'Active').toLowerCase() === 'resigned') {
                return res.status(403).json({ error: 'Resigned employees cannot clock in.' });
            }

            const { date: today, timeShort: now } = getMalaysiaDateTimeParts();
            const status = now > WORK_START_TIME ? 'Late' : 'Present';

            const checkSql = `
                SELECT clock_in, clock_out
                FROM attendance
                WHERE staff_id = ? AND work_date = ?
                LIMIT 1
            `;

            db.query(checkSql, [staffId, today], (checkErr, rows) => {
                if (checkErr) {
                    console.error('Clock-in attendance lookup error:', checkErr);
                    return res.status(500).json({ error: "Unable to check today's attendance.", details: checkErr.message });
                }

                if (rows.length && rows[0].clock_in) {
                    return res.status(409).json({
                        error: 'You have already clocked in today.',
                        record: rows[0]
                    });
                }

                if (rows.length) {
                    const updateSql = `
                        UPDATE attendance
                        SET clock_in = ?, status = ?
                        WHERE staff_id = ? AND work_date = ?
                    `;
                    return db.query(updateSql, [now, status, staffId, today], (updateErr) => {
                        if (updateErr) {
                            console.error('Clock-in update error:', updateErr);
                            return res.status(500).json({ error: 'Unable to save clock-in.', details: updateErr.message });
                        }
                        return res.json({ success: true, message: `Clocked in successfully as ${status}.`, date: today, time: now, status });
                    });
                }

                const insertSql = `
                    INSERT INTO attendance (staff_id, work_date, clock_in, status)
                    VALUES (?, ?, ?, ?)
                `;

                db.query(insertSql, [staffId, today, now, status], (insertErr, result) => {
                    if (insertErr) {
                        console.error('Clock-in insert error:', insertErr);
                        if (insertErr.code === 'ER_DUP_ENTRY') {
                            return res.status(409).json({ error: 'Attendance for today already exists. Refresh and check your record.' });
                        }
                        return res.status(500).json({ error: 'Unable to save clock-in record.', details: insertErr.message });
                    }

                    return res.status(201).json({
                        success: true,
                        message: `Clocked in successfully as ${status}.`,
                        attendanceId: result.insertId,
                        date: today,
                        time: now,
                        status
                    });
                });
            });
        }
    );
});

app.post('/api/attendance/clock-out', (req, res) => {
    const staffId = String(req.body.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ error: 'Staff ID is required.' });
    }

    const { date: today, timeShort: now } = getMalaysiaDateTimeParts();

    const getSql = `
        SELECT clock_in, clock_out
        FROM attendance
        WHERE staff_id = ? AND work_date = ?
        LIMIT 1
    `;

    db.query(getSql, [staffId, today], (err, rows) => {
        if (err) {
            console.error('Clock-out lookup error:', err);
            return res.status(500).json({ error: "Unable to load today's attendance.", details: err.message });
        }

        if (!rows.length || !rows[0].clock_in) {
            return res.status(400).json({ error: "You haven't clocked in yet." });
        }

        if (rows[0].clock_out) {
            return res.status(409).json({ error: "You have already clocked out today." });
        }

        const totalHours = calculateNetWorkingHours(rows[0].clock_in, now);

        const updateSql = `
            UPDATE attendance
            SET clock_out = ?, total_hours = ?
            WHERE staff_id = ? AND work_date = ?
        `;

        db.query(updateSql, [now, totalHours.toFixed(2), staffId, today], (updateErr) => {
            if (updateErr) {
                console.error('Clock-out update error:', updateErr);
                return res.status(500).json({ error: 'Unable to save clock-out.', details: updateErr.message });
            }

            return res.json({
                success: true,
                message: 'Clocked out successfully.',
                date: today,
                time: now,
                total_hours: Number(totalHours.toFixed(2))
            });
        });
    });
});

app.get('/api/attendance/today/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const { date: today } = getMalaysiaDateTimeParts();

    if (!staffId) {
        return res.status(400).json({ error: 'Staff ID is required.' });
    }

    const sql = `
        SELECT *
        FROM attendance
        WHERE staff_id = ? AND work_date = ?
        LIMIT 1
    `;

    db.query(sql, [staffId, today], (err, rows) => {
        if (err) {
            console.error("Load today's attendance error:", err);
            return res.status(500).json({ error: 'Unable to load attendance.', details: err.message });
        }

        if (!rows.length) {
            return res.json({ success: true, status: 'Not Clocked In', record: null, work_date: today });
        }

        return res.json({
            success: true,
            status: rows[0].clock_out ? 'Clocked Out' : 'Clocked In',
            record: rows[0],
            work_date: today
        });
    });
});

// Employee attendance history used by attendance-standard-hours.html.
// Returns records newest first, with the same fixed Monday-Friday schedule for everyone.
app.get('/api/attendance/history/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ success: false, error: 'Staff ID is required.' });
    }

    const sql = `
        SELECT
            id,
            staff_id,
            work_date,
            clock_in,
            clock_out,
            total_hours,
            status
        FROM attendance
        WHERE staff_id = ?
        ORDER BY work_date DESC, id DESC
    `;

    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('Employee attendance history error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to load attendance history from database.',
                details: err.sqlMessage || err.message
            });
        }

        return res.json(rows);
    });
});

// ==========================================
// HR ATTENDANCE REPORT
// ==========================================

// Returns every saved attendance record with employee details.
// LEFT JOIN keeps historical attendance visible even if a user record is later removed.
app.get('/api/hr/attendance-report', (req, res) => {
    const fromDate = String(req.query.from || '').trim();
    const toDate = String(req.query.to || '').trim();

    const validDate = value => !value || /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (!validDate(fromDate) || !validDate(toDate)) {
        return res.status(400).json({ success: false, error: 'Date filters must use YYYY-MM-DD.' });
    }
    if (fromDate && toDate && fromDate > toDate) {
        return res.status(400).json({ success: false, error: 'Start date cannot be later than end date.' });
    }

    let sql = `
        SELECT
            a.id,
            a.staff_id,
            COALESCE(NULLIF(u.name, ''), a.staff_id) AS name,
            COALESCE(u.department, 'General') AS department,
            a.work_date,
            a.clock_in,
            a.clock_out,
            a.total_hours,
            COALESCE(a.status, 'Present') AS status
        FROM attendance a
        LEFT JOIN users u ON u.staff_id = a.staff_id
        WHERE 1 = 1
    `;
    const params = [];

    if (fromDate) {
        sql += ' AND a.work_date >= ?';
        params.push(fromDate);
    }
    if (toDate) {
        sql += ' AND a.work_date <= ?';
        params.push(toDate);
    }

    sql += ' ORDER BY a.work_date DESC, a.clock_in DESC, name ASC';

    db.query(sql, params, (err, rows) => {
        if (err) {
            console.error('HR attendance report error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to load attendance report from database.',
                details: err.sqlMessage || err.message
            });
        }

        return res.json(rows);
    });
});

// ==========================================
// 4. RECRUITMENT AND CANDIDATE API
// ==========================================

// Public Job Application
/* 岗位所需技能 -> 匹配分（技能命中比例 + 经验年数），取代随机分数 */
const ROLE_REQUIRED_SKILLS = {
 "Sales Executive": [
  "Sales & Negotiation",
  "Customer Service",
  "Communication",
  "Microsoft Excel",
  "Valid Driving Licence"
 ],
 "Sales Coordinator": [
  "Order Processing",
  "Microsoft Excel",
  "Customer Service",
  "Communication",
  "Data Entry"
 ],
 "Storekeeper": [
  "Inventory Management",
  "Stock Taking",
  "Microsoft Excel",
  "Forklift License",
  "OSH Awareness"
 ],
 "Forklift Operator": [
  "Forklift License",
  "OSH Awareness",
  "Inventory Management",
  "Stock Taking",
  "5S / Lean"
 ],
 "Delivery Driver": [
  "GDL (Goods Driving Licence)",
  "Valid Driving Licence",
  "Customer Service",
  "OSH Awareness",
  "Communication"
 ],
 "Delivery Assistant": [
  "Valid Driving Licence",
  "Customer Service",
  "OSH Awareness",
  "Communication",
  "Stock Taking"
 ],
 "Warehouse Assistant": [
  "Stock Taking",
  "Inventory Management",
  "OSH Awareness",
  "5S / Lean",
  "Forklift License"
 ],
 "Production Operator": [
  "Machine Operation",
  "5S / Lean",
  "OSH Awareness",
  "Quality Inspection (QC)",
  "Communication"
 ],
 "Machine Operator": [
  "Machine Operation",
  "OSH Awareness",
  "5S / Lean",
  "Quality Inspection (QC)",
  "Stock Taking"
 ],
 "QC Inspector": [
  "Quality Inspection (QC)",
  "5S / Lean",
  "Microsoft Excel",
  "OSH Awareness",
  "Data Entry"
 ],
 "Accounts Executive": [
  "Bookkeeping",
  "AutoCount / SQL Accounting",
  "Microsoft Excel",
  "Data Entry",
  "Communication"
 ],
 "Admin Clerk": [
  "Data Entry",
  "Microsoft Excel",
  "Communication",
  "Order Processing",
  "Customer Service"
 ],
 "Purchasing Executive": [
  "Procurement",
  "Microsoft Excel",
  "Sales & Negotiation",
  "Inventory Management",
  "Communication"
 ],
 "HR Admin Clerk": [
  "HR Administration",
  "Data Entry",
  "Microsoft Excel",
  "Communication",
  "Customer Service"
 ]
};
function computeMatchScore(position, skills, experience) {
    const need = ROLE_REQUIRED_SKILLS[position] || [];
    const have = String(skills || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!need.length) return 50;
    const hit = need.filter(n => have.includes(n)).length;
    const exp = Math.min(parseInt(experience) || 0, 5);
    return Math.max(40, Math.min(98, Math.round(35 + 45 * hit / need.length + exp * 4)));
}

app.post('/api/apply', upload.single('resume'), (req, res) => {

    const {
        name,
        email,
        phone,
        position,
        location,
        experience
    } = req.body;

    const resumePath = req.file ? req.file.filename : null;

    let skills = req.body.skills;

    if (Array.isArray(skills)) {
        skills = skills.join(', ');
    }

    const skillsValue = skills || '';

    const matchScore = computeMatchScore(position, skillsValue, experience);

    const expValue = experience ? parseInt(experience) : 0;
    const locValue = location || 'Not Set';

    const sql = `
        INSERT INTO candidates
        (name, email, phone, position, location, experience,
         skills, match_score, status, resume_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'New', ?)
    `;

    const insertValues = [
        name,
        email,
        phone,
        position,
        locValue,
        expValue,
        skillsValue,
        matchScore,
        resumePath
    ];

    db.query(sql, insertValues, (err) => {

        if (err) {
            console.error("Insert error:", err);

            return res.status(500).json({
                error: err.message
            });
        }

        const notifMsg =
            `New application received from ${name} for ${position}`;

        // Tell every HR user through the in-app inbox (user_notifications).
        if (app.locals.notifyRole) app.locals.notifyRole('hr', 'recruitment', 'New job application', notifMsg, 'hr-recruitment.html');
        res.json({
            message: "Application submitted successfully!"
        });
    });
});


// HR Manually Adds Candidate
app.post('/api/hr/add-candidate', (req, res) => {

    const {
        name,
        email,
        phone,
        position,
        location,
        experience,
        skills,
        matchScore
    } = req.body;

    const resumePath = null;

    const expValue = experience ? parseInt(experience) : 0;
    const skillsValue = skills || '';
    const scoreValue = matchScore ? parseInt(matchScore) : computeMatchScore(position, skillsValue, experience);
    const locValue = location || 'Not Set';

    const sql = `
        INSERT INTO candidates
        (name, email, phone, position, location, experience,
         skills, match_score, status, resume_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'New', ?)
    `;

    const insertValues = [
        name,
        email,
        phone,
        position,
        locValue,
        expValue,
        skillsValue,
        scoreValue,
        resumePath
    ];

    db.query(sql, insertValues, (err) => {

        if (err) {
            console.error("Add candidate error:", err);

            return res.status(500).json({
                error: err.message
            });
        }

        const notifMsg =
            `HR manually added a new candidate: ${name} for ${position}`;

        if (app.locals.notifyRole) app.locals.notifyRole('hr', 'recruitment', 'Candidate added', notifMsg, 'hr-recruitment.html');
        res.json({
            message: "Candidate added successfully!"
        });
    });
});


// Get Candidate List
app.get('/api/hr/candidates', (req, res) => {

    const sql = `
        SELECT * FROM candidates
        ORDER BY created_at DESC
    `;

    db.query(sql, (err, results) => {

        if (err) {
            return res.status(500).json({
                error: err.message
            });
        }

        res.json(results);
    });
});


// Schedule Interview
app.post('/api/hr/interviews', (req, res) => {

    const {
        candidate_id,
        interview_date,
        interview_time,
        interview_type,
        interviewer
    } = req.body;

    if (
        !candidate_id ||
        !interview_date ||
        !interview_time ||
        !interview_type ||
        !String(interviewer || '').trim()
    ) {
        return res.status(400).json({
            error: 'Please fill in all interview fields.'
        });
    }

    const allowedTypes = [
        'Screening',
        'Technical',
        'HR Round',
        'Final Round',
        'Culture Fit'
    ];

    if (!allowedTypes.includes(interview_type)) {
        return res.status(400).json({
            error: 'Invalid interview type.'
        });
    }

    const insertSql = `
        INSERT INTO interviews
        (candidate_id, interview_date, interview_time,
         interview_type, interviewer)
        VALUES (?, ?, ?, ?, ?)
    `;

    db.query(
        insertSql,
        [
            candidate_id,
            interview_date,
            interview_time,
            interview_type,
            String(interviewer).trim()
        ],
        (err, result) => {

            if (err) {
                console.error('Schedule interview error:', err);

                return res.status(500).json({
                    error: err.message
                });
            }

            db.query(
                "UPDATE candidates SET status = 'Interview' WHERE id = ?",
                [candidate_id],
                (updateErr) => {

                    if (updateErr) {
                        console.error('Candidate status update error:', updateErr);

                        return res.json({
                            message: 'Interview saved, but candidate status could not be updated.',
                            interviewId: result.insertId,
                            warning: updateErr.message
                        });
                    }

                    res.status(201).json({
                        message: 'Interview scheduled successfully!',
                        interviewId: result.insertId
                    });
                }
            );
        }
    );
});


// Get Interviews by Candidate
app.get('/api/hr/interviews/:candidateId', (req, res) => {

    const candidateId = Number(req.params.candidateId);

    if (!Number.isInteger(candidateId) || candidateId <= 0) {
        return res.status(400).json({
            error: 'Invalid candidate ID.'
        });
    }

    const sql = `
        SELECT id, candidate_id, interview_date, interview_time,
               interview_type, interviewer, created_at
        FROM interviews
        WHERE candidate_id = ?
        ORDER BY interview_date ASC, interview_time ASC
    `;

    db.query(sql, [candidateId], (err, results) => {

        if (err) {
            console.error('Get interviews error:', err);

            return res.status(500).json({
                error: err.message
            });
        }

        res.json(results);
    });
});


// Send Offer / Reject Email
app.post('/api/hr/send-email', (req, res) => {

    if (!transporter) {
        return res.status(503).json({
            error: 'Email is not configured. Please set EMAIL_USER and EMAIL_APP_PASSWORD in your .env file.'
        });
    }

    const {
        candidateEmail,
        candidateName,
        position,
        action
    } = req.body;

    if (!candidateEmail) {
        return res.status(400).json({
            error: "Candidate email is missing."
        });
    }

    let subject;
    let htmlContent;

    if (action === 'Offer') {

        subject = `Job Offer: ${position} at PeopleHub`;

        htmlContent = `
            <h2>Congratulations, ${candidateName}!</h2>
            <p>We are thrilled to offer you the position of <b>${position}</b> at PeopleHub.</p>
            <p>We were impressed by your skills and background and believe you will be a great addition to our team.</p>
            <p>Please reply to this email to confirm your acceptance.</p>
            <br>
            <p>Best regards,</p>
            <p><b>PeopleHub HR Team</b></p>
        `;

    } else {

        subject = `Application Update: ${position} at PeopleHub`;

        htmlContent = `
            <h2>Dear ${candidateName},</h2>
            <p>Thank you for applying for the position of <b>${position}</b> at PeopleHub.</p>
            <p>After careful consideration, we regret to inform you that we have decided to move forward with other candidates for this role.</p>
            <p>We appreciate your interest and wish you the best in your future endeavors.</p>
            <br>
            <p>Best regards,</p>
            <p><b>PeopleHub HR Team</b></p>
        `;
    }

    const mailOptions = {
        from: `"PeopleHub HR" <${emailUser}>`,
        to: candidateEmail,
        subject: subject,
        html: htmlContent
    };

    transporter.sendMail(mailOptions, (error) => {

        if (error) {
            console.error("Email sending failed:", error);

            return res.status(500).json({
                error: "Failed to send email: " + error.message
            });
        }

        const newStatus = action === 'Offer' ? 'Offered' : 'Rejected';

        db.query(
            "UPDATE candidates SET status = ? WHERE email = ?",
            [newStatus, candidateEmail],
            (err) => {

                if (err) {
                    console.error(err);
                }

                res.json({
                    message: `Email sent and status updated to ${newStatus}!`
                });
            }
        );
    });
});

// ==========================================
// 5. NOTIFICATION API
// ==========================================

// Old HR-wide bell endpoints kept for older pages; they now read the in-app inbox table (user_notifications).
app.get('/api/notifications/unread', (req, res) => {

    db.query(
        "SELECT COUNT(*) AS count FROM user_notifications WHERE is_read = 0 AND staff_id IN (SELECT staff_id FROM users WHERE LOWER(TRIM(role)) = 'hr')",
        (err, results) => {

            if (err) {
                return res.status(500).json({
                    error: err.message
                });
            }

            res.json({
                count: results[0].count
            });
        }
    );
});


app.put('/api/notifications/read', (req, res) => {

    db.query(
        "UPDATE user_notifications SET is_read = 1 WHERE is_read = 0 AND staff_id IN (SELECT staff_id FROM users WHERE LOWER(TRIM(role)) = 'hr')",
        (err) => {

            if (err) {
                return res.status(500).json({
                    error: err.message
                });
            }

            res.json({
                message: "Notifications marked as read"
            });
        }
    );
});


// ==========================================
// 6. AI EMPLOYEE TURNOVER PREDICTION API
// ==========================================

// Connect Node.js to Python Flask AI service.
// This endpoint is for local integration testing.
// Add server-side HR authentication before production use.

app.post('/api/hr/turnover/predict', async (req, res) => {

    try {

        const employeeData = req.body;

        if (
            !employeeData ||
            typeof employeeData !== 'object' ||
            Array.isArray(employeeData)
        ) {
            return res.status(400).json({
                success: false,
                error: 'Please provide employee data as a JSON object.'
            });
        }

        const response = await axios.post(
            'http://127.0.0.1:5000/predict',
            employeeData,
            {
                timeout: 10000
            }
        );

return res.json({
    success: true,
    prediction: response.data.prediction,
    risk_score: response.data.risk_score,

    // AI Explanation
    reasons: Array.isArray(response.data.reasons)
        ? response.data.reasons
        : [],

    decision_path: Array.isArray(response.data.decision_path)
        ? response.data.decision_path
        : []
});

    } catch (error) {

        console.error('AI Prediction Error:', error.message);

        res.status(502).json({
            success: false,
            error: 'Unable to connect to AI Prediction Service.'
        });
    }
});

// ==========================================
// START SERVER
// ==========================================


// ==========================================
// 6.1 AI TURNOVER PROFILE SUBMISSION WORKFLOW
// Hybrid workflow:
// Employee completes employee-owned fields -> HR reviews and completes
// HR-controlled fields -> Approved profile is copied to employee_ai_profiles.
// ==========================================

const TURNOVER_EMPLOYEE_FIELDS = [
    'BusinessTravel',
    'DistanceFromHome',
    'EnvironmentSatisfaction',
    'JobSatisfaction',
    'NumCompaniesWorked',
    'TotalWorkingYears',
    'WorkLifeBalance'
];

const TURNOVER_HR_FIELDS = [
    'JobInvolvement',
    'JobLevel',
    'MonthlyIncome',
    'OverTime',
    'PerformanceRating'
];

const TURNOVER_ALL_FIELDS = [
    'Age',
    'BusinessTravel',
    'Department',
    'DistanceFromHome',
    'EnvironmentSatisfaction',
    'JobInvolvement',
    'JobLevel',
    'JobSatisfaction',
    'MonthlyIncome',
    'NumCompaniesWorked',
    'OverTime',
    'PerformanceRating',
    'TotalWorkingYears',
    'WorkLifeBalance',
    'YearsAtCompany'
];

function calculateCompletedYears(startDate) {
    if (!startDate) return null;
    const start = new Date(startDate);
    if (Number.isNaN(start.getTime())) return null;

    const today = new Date();
    let years = today.getFullYear() - start.getFullYear();
    const monthDiff = today.getMonth() - start.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < start.getDate())) {
        years--;
    }
    return Math.max(0, years);
}

function calculateAge(dateOfBirth) {
    if (!dateOfBirth) return null;
    const dob = new Date(dateOfBirth);
    if (Number.isNaN(dob.getTime())) return null;

    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
        age--;
    }
    return age >= 0 ? age : null;
}

function validateTurnoverField(field, value) {
    if (value === null || value === undefined || value === '') return null;

    if (['BusinessTravel'].includes(field)) {
        const allowed = ['Non-Travel', 'Travel_Rarely', 'Travel_Frequently'];
        return allowed.includes(String(value)) ? String(value) : undefined;
    }

    if (field === 'Department') {
        return String(value).trim().slice(0, 100);
    }

    if (field === 'OverTime') {
        const normalized = String(value).trim().toLowerCase();
        if (normalized === 'yes') return 'Yes';
        if (normalized === 'no') return 'No';
        return undefined;
    }

    const number = Number(value);
    if (!Number.isInteger(number) || number < 0) return undefined;

    const ranges = {
        Age: [16, 100],
        DistanceFromHome: [0, 1000],
        EnvironmentSatisfaction: [1, 4],
        JobInvolvement: [1, 4],
        JobLevel: [1, 5],
        JobSatisfaction: [1, 4],
        MonthlyIncome: [0, 10000000],
        NumCompaniesWorked: [0, 50],
        PerformanceRating: [1, 5],
        TotalWorkingYears: [0, 60],
        WorkLifeBalance: [1, 4],
        YearsAtCompany: [0, 60]
    };

    const range = ranges[field];
    if (range && (number < range[0] || number > range[1])) return undefined;
    return number;
}

// Employee: load their own AI questionnaire and current review status.
app.get('/api/employee/turnover-profile/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) {
        return res.status(400).json({ success: false, message: 'Staff ID is required.' });
    }

    const sql = `
        SELECT
            u.staff_id, u.name, u.department, u.date_of_birth, u.join_date,
            s.id AS submission_id, s.Age, s.BusinessTravel, s.Department AS profile_department,
            s.DistanceFromHome, s.EnvironmentSatisfaction, s.JobInvolvement,
            s.JobLevel, s.JobSatisfaction, s.MonthlyIncome, s.NumCompaniesWorked,
            s.OverTime, s.PerformanceRating, s.TotalWorkingYears, s.WorkLifeBalance,
            s.YearsAtCompany, s.status, s.employee_submitted_at, s.reviewed_by,
            s.reviewed_at, s.revision_notes, s.updated_at
        FROM users u
        LEFT JOIN turnover_profile_submissions s ON s.staff_id = u.staff_id
        WHERE u.staff_id = ?
          AND LOWER(TRIM(u.role)) = 'employee'
        LIMIT 1
    `;

    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('[GET employee turnover profile] Error:', err);
            return res.status(500).json({
                success: false,
                message: 'Unable to load AI profile questionnaire.',
                details: err.sqlMessage || err.message
            });
        }
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Employee not found.' });
        }

        const row = rows[0];
        const autoAge = calculateAge(row.date_of_birth);
        const autoYears = calculateCompletedYears(row.join_date);
        return res.json({
            success: true,
            employee: {
                staff_id: row.staff_id,
                name: row.name,
                department: row.department,
                Age: autoAge,
                Department: row.department,
                YearsAtCompany: autoYears
            },
            submission: row.submission_id ? {
                id: row.submission_id,
                Age: row.Age,
                BusinessTravel: row.BusinessTravel,
                Department: row.profile_department,
                DistanceFromHome: row.DistanceFromHome,
                EnvironmentSatisfaction: row.EnvironmentSatisfaction,
                JobInvolvement: row.JobInvolvement,
                JobLevel: row.JobLevel,
                JobSatisfaction: row.JobSatisfaction,
                MonthlyIncome: row.MonthlyIncome,
                NumCompaniesWorked: row.NumCompaniesWorked,
                OverTime: row.OverTime,
                PerformanceRating: row.PerformanceRating,
                TotalWorkingYears: row.TotalWorkingYears,
                WorkLifeBalance: row.WorkLifeBalance,
                YearsAtCompany: row.YearsAtCompany,
                status: row.status,
                employee_submitted_at: row.employee_submitted_at,
                reviewed_by: row.reviewed_by,
                reviewed_at: row.reviewed_at,
                revision_notes: row.revision_notes,
                updated_at: row.updated_at
            } : {
                status: 'Incomplete',
                Age: autoAge,
                Department: row.department,
                YearsAtCompany: autoYears
            }
        });
    });
});

// Employee: save a draft or submit the questionnaire for HR review.
// Only employee-owned fields are accepted from this endpoint.
app.post('/api/employee/turnover-profile/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const action = String(req.body.action || 'draft').trim().toLowerCase();
    if (!staffId) {
        return res.status(400).json({ success: false, message: 'Staff ID is required.' });
    }
    if (!['draft', 'submit'].includes(action)) {
        return res.status(400).json({ success: false, message: 'Action must be draft or submit.' });
    }

    db.query(
        `SELECT staff_id, department, date_of_birth, join_date
         FROM users
         WHERE staff_id = ? AND LOWER(TRIM(role)) = 'employee'
         LIMIT 1`,
        [staffId],
        (userErr, userRows) => {
            if (userErr) {
                console.error('[POST employee turnover profile] User lookup error:', userErr);
                return res.status(500).json({ success: false, message: 'Unable to verify employee.' });
            }
            if (!userRows.length) {
                return res.status(404).json({ success: false, message: 'Employee not found.' });
            }

            const user = userRows[0];
            const data = req.body || {};
            const values = {};
            for (const field of TURNOVER_EMPLOYEE_FIELDS) {
                const validated = validateTurnoverField(field, data[field]);
                if (validated === undefined) {
                    return res.status(400).json({
                        success: false,
                        message: `Invalid value for ${field}.`
                    });
                }
                values[field] = validated;
            }

            const autoAge = calculateAge(user.date_of_birth);
            const autoYears = calculateCompletedYears(user.join_date);

            const selectExisting = `SELECT * FROM turnover_profile_submissions WHERE staff_id = ? LIMIT 1`;
            db.query(selectExisting, [staffId], (existingErr, existingRows) => {
                if (existingErr) {
                    console.error('[POST employee turnover profile] Existing submission lookup error:', existingErr);
                    return res.status(500).json({ success: false, message: 'Unable to load existing questionnaire.' });
                }

                const existing = existingRows[0] || {};
                const record = {
                    Age: autoAge,
                    BusinessTravel: values.BusinessTravel ?? existing.BusinessTravel ?? null,
                    Department: user.department || null,
                    DistanceFromHome: values.DistanceFromHome ?? existing.DistanceFromHome ?? null,
                    EnvironmentSatisfaction: values.EnvironmentSatisfaction ?? existing.EnvironmentSatisfaction ?? null,
                    JobInvolvement: existing.JobInvolvement ?? null,
                    JobLevel: existing.JobLevel ?? null,
                    JobSatisfaction: values.JobSatisfaction ?? existing.JobSatisfaction ?? null,
                    MonthlyIncome: existing.MonthlyIncome ?? null,
                    NumCompaniesWorked: values.NumCompaniesWorked ?? existing.NumCompaniesWorked ?? null,
                    OverTime: existing.OverTime ?? null,
                    PerformanceRating: existing.PerformanceRating ?? null,
                    TotalWorkingYears: values.TotalWorkingYears ?? existing.TotalWorkingYears ?? null,
                    WorkLifeBalance: values.WorkLifeBalance ?? existing.WorkLifeBalance ?? null,
                    YearsAtCompany: autoYears
                };

                const employeeRequired = [
                    'BusinessTravel', 'DistanceFromHome', 'EnvironmentSatisfaction',
                    'JobSatisfaction', 'NumCompaniesWorked', 'TotalWorkingYears', 'WorkLifeBalance'
                ];

                if (action === 'submit') {
                    const missing = employeeRequired.filter(field =>
                        record[field] === null || record[field] === undefined
                    );
                    if (missing.length) {
                        return res.status(400).json({
                            success: false,
                            message: 'Please complete all employee questionnaire fields before submitting.',
                            missing_fields: missing
                        });
                    }
                }

                const status = action === 'submit' ? 'Pending Review' : 'Incomplete';
                const submittedAt = action === 'submit'
                    ? new Date()
                    : (existing.employee_submitted_at || null);

                const sql = `
                    INSERT INTO turnover_profile_submissions (
                        staff_id, Age, BusinessTravel, Department, DistanceFromHome,
                        EnvironmentSatisfaction, JobInvolvement, JobLevel, JobSatisfaction,
                        MonthlyIncome, NumCompaniesWorked, OverTime, PerformanceRating,
                        TotalWorkingYears, WorkLifeBalance, YearsAtCompany, status,
                        employee_submitted_at, reviewed_by, reviewed_at, revision_notes
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
                    ON DUPLICATE KEY UPDATE
                        Age = VALUES(Age),
                        BusinessTravel = VALUES(BusinessTravel),
                        Department = VALUES(Department),
                        DistanceFromHome = VALUES(DistanceFromHome),
                        EnvironmentSatisfaction = VALUES(EnvironmentSatisfaction),
                        JobSatisfaction = VALUES(JobSatisfaction),
                        NumCompaniesWorked = VALUES(NumCompaniesWorked),
                        TotalWorkingYears = VALUES(TotalWorkingYears),
                        WorkLifeBalance = VALUES(WorkLifeBalance),
                        status = VALUES(status),
                        employee_submitted_at = VALUES(employee_submitted_at),
                        reviewed_by = NULL,
                        reviewed_at = NULL,
                        revision_notes = NULL
                `;

                const params = [
                    staffId, record.Age, record.BusinessTravel, record.Department,
                    record.DistanceFromHome, record.EnvironmentSatisfaction,
                    record.JobInvolvement, record.JobLevel, record.JobSatisfaction,
                    record.MonthlyIncome, record.NumCompaniesWorked, record.OverTime,
                    record.PerformanceRating, record.TotalWorkingYears,
                    record.WorkLifeBalance, record.YearsAtCompany, status, submittedAt
                ];

                db.query(sql, params, (saveErr) => {
                    if (saveErr) {
                        console.error('[POST employee turnover profile] Save error:', saveErr);
                        return res.status(500).json({
                            success: false,
                            message: 'Unable to save AI profile questionnaire.',
                            details: saveErr.sqlMessage || saveErr.message
                        });
                    }
                    return res.json({
                        success: true,
                        status,
                        message: action === 'submit'
                            ? 'AI profile submitted to HR for review.'
                            : 'AI profile draft saved successfully.'
                    });
                });
            });
        }
    );
});

// HR: list employees and their AI profile submission/review status.
app.get('/api/hr/turnover/profile-submissions', (req, res) => {
    const sql = `
        SELECT
            u.staff_id, u.name, u.department, u.position,
            s.id AS submission_id, s.status, s.employee_submitted_at,
            s.reviewed_by, s.reviewed_at, s.revision_notes, s.updated_at,
            s.Age, s.BusinessTravel, s.Department AS profile_department,
            s.DistanceFromHome, s.EnvironmentSatisfaction, s.JobInvolvement,
            s.JobLevel, s.JobSatisfaction, s.MonthlyIncome, s.NumCompaniesWorked,
            s.OverTime, s.PerformanceRating, s.TotalWorkingYears,
            s.WorkLifeBalance, s.YearsAtCompany
        FROM users u
        LEFT JOIN turnover_profile_submissions s ON s.staff_id = u.staff_id
        WHERE LOWER(TRIM(u.role)) = 'employee'
          AND LOWER(COALESCE(TRIM(u.employment_status), 'active')) <> 'resigned'
        ORDER BY
            CASE s.status
                WHEN 'Pending Review' THEN 1
                WHEN 'Revision Requested' THEN 2
                WHEN 'Incomplete' THEN 3
                WHEN 'Approved' THEN 4
                ELSE 5
            END,
            u.name ASC
    `;

    db.query(sql, (err, rows) => {
        if (err) {
            console.error('[GET turnover profile submissions] Error:', err);
            return res.status(500).json({
                success: false,
                message: 'Unable to load AI profile submissions.',
                details: err.sqlMessage || err.message
            });
        }
        return res.json(rows.map(row => ({
            ...row,
            status: row.status || 'Incomplete',
            profile_available: row.submission_id !== null
        })));
    });
});

// HR: load one employee's full AI profile submission.
app.get('/api/hr/turnover/profile-submissions/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const sql = `
        SELECT
            u.staff_id, u.name, u.department, u.position,
            u.date_of_birth, u.join_date,
            s.id AS submission_id, s.Age, s.BusinessTravel,
            s.Department AS profile_department, s.DistanceFromHome,
            s.EnvironmentSatisfaction, s.JobInvolvement, s.JobLevel,
            s.JobSatisfaction, s.MonthlyIncome, s.NumCompaniesWorked,
            s.OverTime, s.PerformanceRating, s.TotalWorkingYears,
            s.WorkLifeBalance, s.YearsAtCompany, s.status,
            s.employee_submitted_at, s.reviewed_by, s.reviewed_at,
            s.revision_notes, s.updated_at
        FROM users u
        LEFT JOIN turnover_profile_submissions s ON s.staff_id = u.staff_id
        WHERE u.staff_id = ? AND LOWER(TRIM(u.role)) = 'employee'
        LIMIT 1
    `;
    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('[GET turnover profile submission] Error:', err);
            return res.status(500).json({ success: false, message: 'Unable to load submission.', details: err.message });
        }
        if (!rows.length) return res.status(404).json({ success: false, message: 'Employee not found.' });
        return res.json({
            success: true,
            employee: rows[0],
            auto_filled: {
                Age: calculateAge(rows[0].date_of_birth),
                Department: rows[0].department,
                YearsAtCompany: calculateCompletedYears(rows[0].join_date)
            }
        });
    });
});

// HR: complete HR-controlled fields, request revision, or approve the profile.
// On approval, all 15 fields must be present and are copied to employee_ai_profiles.
app.put('/api/hr/turnover/profile-submissions/:staffId/review', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const body = req.body || {};
    const action = String(body.action || '').trim();
    const reviewerId = String(body.reviewed_by || '').trim();
    const notes = String(body.revision_notes || '').trim();

    if (!['Approved', 'Revision Requested'].includes(action)) {
        return res.status(400).json({ success: false, message: 'Action must be Approved or Revision Requested.' });
    }
    if (!reviewerId) {
        return res.status(400).json({ success: false, message: 'HR reviewer Staff ID is required.' });
    }
    if (notes.length > 5000) {
        return res.status(400).json({ success: false, message: 'Review notes must be 5,000 characters or fewer.' });
    }

    db.query(
        `SELECT staff_id FROM users
         WHERE staff_id = ? AND LOWER(TRIM(role)) IN ('hr', 'hr_admin', 'director')
         LIMIT 1`,
        [reviewerId],
        (reviewerErr, reviewerRows) => {
            if (reviewerErr) {
                console.error('[PUT turnover profile review] Reviewer lookup error:', reviewerErr);
                return res.status(500).json({ success: false, message: 'Unable to verify HR reviewer.' });
            }
            if (!reviewerRows.length) {
                return res.status(403).json({ success: false, message: 'The reviewer must have an HR or Director account.' });
            }

            db.query(
                `SELECT * FROM turnover_profile_submissions WHERE staff_id = ? LIMIT 1`,
                [staffId],
                (submissionErr, submissionRows) => {
                    if (submissionErr) {
                        console.error('[PUT turnover profile review] Submission lookup error:', submissionErr);
                        return res.status(500).json({ success: false, message: 'Unable to load profile submission.' });
                    }
                    if (!submissionRows.length) {
                        return res.status(404).json({ success: false, message: 'AI profile submission not found.' });
                    }

                    const current = submissionRows[0];
                    const updates = {};
                    for (const field of TURNOVER_HR_FIELDS) {
                        if (Object.prototype.hasOwnProperty.call(body, field)) {
                            const validated = validateTurnoverField(field, body[field]);
                            if (validated === undefined) {
                                return res.status(400).json({ success: false, message: `Invalid value for ${field}.` });
                            }
                            updates[field] = validated;
                        } else {
                            updates[field] = current[field];
                        }
                    }

                    const profile = { ...current, ...updates };
                    if (action === 'Approved') {
                        const missing = TURNOVER_ALL_FIELDS.filter(field =>
                            profile[field] === null || profile[field] === undefined || profile[field] === ''
                        );
                        if (missing.length) {
                            return res.status(400).json({
                                success: false,
                                message: 'Complete all 15 AI profile fields before approval.',
                                missing_fields: missing
                            });
                        }
                    }

                    const updateSql = `
                        UPDATE turnover_profile_submissions
                        SET JobInvolvement = ?, JobLevel = ?, MonthlyIncome = ?,
                            OverTime = ?, PerformanceRating = ?, status = ?,
                            reviewed_by = ?, reviewed_at = NOW(), revision_notes = ?
                        WHERE staff_id = ?
                    `;
                    const updateParams = [
                        updates.JobInvolvement, updates.JobLevel, updates.MonthlyIncome,
                        updates.OverTime, updates.PerformanceRating, action,
                        reviewerId, notes || null, staffId
                    ];

                    db.query(updateSql, updateParams, (updateErr) => {
                        if (updateErr) {
                            console.error('[PUT turnover profile review] Update error:', updateErr);
                            return res.status(500).json({
                                success: false,
                                message: 'Unable to save HR review.',
                                details: updateErr.sqlMessage || updateErr.message
                            });
                        }

                        if (action === 'Revision Requested') {
                            return res.json({
                                success: true,
                                status: action,
                                message: 'Revision request saved successfully.'
                            });
                        }

                        const insertProfileSql = `
                            INSERT INTO employee_ai_profiles (
                                staff_id, Age, BusinessTravel, Department, DistanceFromHome,
                                EnvironmentSatisfaction, JobInvolvement, JobLevel, JobSatisfaction,
                                MonthlyIncome, NumCompaniesWorked, OverTime, PerformanceRating,
                                TotalWorkingYears, WorkLifeBalance, YearsAtCompany
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON DUPLICATE KEY UPDATE
                                Age = VALUES(Age),
                                BusinessTravel = VALUES(BusinessTravel),
                                Department = VALUES(Department),
                                DistanceFromHome = VALUES(DistanceFromHome),
                                EnvironmentSatisfaction = VALUES(EnvironmentSatisfaction),
                                JobInvolvement = VALUES(JobInvolvement),
                                JobLevel = VALUES(JobLevel),
                                JobSatisfaction = VALUES(JobSatisfaction),
                                MonthlyIncome = VALUES(MonthlyIncome),
                                NumCompaniesWorked = VALUES(NumCompaniesWorked),
                                OverTime = VALUES(OverTime),
                                PerformanceRating = VALUES(PerformanceRating),
                                TotalWorkingYears = VALUES(TotalWorkingYears),
                                WorkLifeBalance = VALUES(WorkLifeBalance),
                                YearsAtCompany = VALUES(YearsAtCompany)
                        `;
                        const insertParams = [
                            staffId, profile.Age, profile.BusinessTravel, profile.Department,
                            profile.DistanceFromHome, profile.EnvironmentSatisfaction,
                            profile.JobInvolvement, profile.JobLevel, profile.JobSatisfaction,
                            profile.MonthlyIncome, profile.NumCompaniesWorked, profile.OverTime,
                            profile.PerformanceRating, profile.TotalWorkingYears,
                            profile.WorkLifeBalance, profile.YearsAtCompany
                        ];

                        db.query(insertProfileSql, insertParams, (profileErr) => {
                            if (profileErr) {
                                console.error('[PUT turnover profile review] Approved profile sync error:', profileErr);
                                return res.status(500).json({
                                    success: false,
                                    message: 'Review was saved, but the approved AI profile could not be synchronized.',
                                    details: profileErr.sqlMessage || profileErr.message
                                });
                            }
                            return res.json({
                                success: true,
                                status: 'Approved',
                                message: 'AI profile approved and made available for turnover prediction.'
                            });
                        });
                    });
                }
            );
        }
    );
});


// ==========================================
// 7. TURNOVER AI - GET EMPLOYEE LIST
// ==========================================

app.get('/api/hr/turnover/employees', (req, res) => {

    // Start from users so every active employee is listed.
    // AI profile data is optional until HR has completed the profile setup.
    const sql = `
        SELECT
            u.staff_id,
            u.name,
            u.department,
            u.position,

            (p.staff_id IS NOT NULL) AS profile_available,
            s.status AS submission_status,
            s.employee_submitted_at,
            s.reviewed_at,
            p.Age,
            p.BusinessTravel,
            p.Department AS profile_department,
            p.DistanceFromHome,
            p.EnvironmentSatisfaction,
            p.JobInvolvement,
            p.JobLevel,
            p.JobSatisfaction,
            p.MonthlyIncome,
            p.NumCompaniesWorked,
            p.OverTime,
            p.PerformanceRating,
            p.TotalWorkingYears,
            p.WorkLifeBalance,
            p.YearsAtCompany,

            t.prediction,
            t.risk_score,
            t.predicted_at

        FROM users u

        LEFT JOIN employee_ai_profiles p
            ON u.staff_id = p.staff_id

        LEFT JOIN turnover_profile_submissions s
            ON u.staff_id = s.staff_id

        LEFT JOIN turnover_predictions t
            ON t.id = (
                SELECT t2.id
                FROM turnover_predictions t2
                WHERE t2.staff_id = u.staff_id
                ORDER BY t2.predicted_at DESC, t2.id DESC
                LIMIT 1
            )

        WHERE LOWER(TRIM(u.role)) = 'employee'
          AND LOWER(COALESCE(TRIM(u.employment_status), 'active')) <> 'resigned'

        ORDER BY u.staff_id ASC
    `;

    db.query(sql, (err, results) => {

        if (err) {
            console.error('Turnover employee list error:', err);

            return res.status(500).json({
                success: false,
                error: 'Unable to load turnover employee list.',
                details: err.sqlMessage || err.message
            });
        }

        const employees = results.map(row => {

            const score = row.risk_score === null || row.risk_score === undefined
                ? null
                : Number(row.risk_score);

            let riskLevel = 'Not analysed';

            if (score !== null && Number.isFinite(score)) {
                if (score >= 60) {
                    riskLevel = 'High';
                } else if (score >= 30) {
                    riskLevel = 'Medium';
                } else {
                    riskLevel = 'Low';
                }
            }

            const profileAvailable = Boolean(row.profile_available);

            return {
                staff_id: row.staff_id,
                name: row.name,
                department: row.department,
                position: row.position,

                profile_available: profileAvailable,
                profile_status: row.submission_status || (profileAvailable ? 'Approved' : 'Incomplete'),
                submission_status: row.submission_status || 'Incomplete',
                employee_submitted_at: row.employee_submitted_at,
                reviewed_at: row.reviewed_at,

                risk_score: score,
                risk_level: riskLevel,

                prediction: row.prediction,
                predicted_at: row.predicted_at,

                profile: profileAvailable ? {
                    Age: row.Age,
                    BusinessTravel: row.BusinessTravel,
                    Department: row.profile_department,
                    DistanceFromHome: row.DistanceFromHome,
                    EnvironmentSatisfaction: row.EnvironmentSatisfaction,
                    JobInvolvement: row.JobInvolvement,
                    JobLevel: row.JobLevel,
                    JobSatisfaction: row.JobSatisfaction,
                    MonthlyIncome: row.MonthlyIncome,
                    NumCompaniesWorked: row.NumCompaniesWorked,
                    OverTime: row.OverTime,
                    PerformanceRating: row.PerformanceRating,
                    TotalWorkingYears: row.TotalWorkingYears,
                    WorkLifeBalance: row.WorkLifeBalance,
                    YearsAtCompany: row.YearsAtCompany
                } : null
            };
        });

        return res.json(employees);
    });
});


// ==========================================
// 8. TURNOVER AI - PREDICT EMPLOYEE
// ==========================================

app.post('/api/hr/turnover/predict/:staffId', (req, res) => {

    const staffId = req.params.staffId;

    const sql = `
        SELECT
            p.Age,
            p.BusinessTravel,
            p.Department,
            p.DistanceFromHome,
            p.EnvironmentSatisfaction,
            p.JobInvolvement,
            p.JobLevel,
            p.JobSatisfaction,
            p.MonthlyIncome,
            p.NumCompaniesWorked,
            p.OverTime,
            p.PerformanceRating,
            p.TotalWorkingYears,
            p.WorkLifeBalance,
            p.YearsAtCompany
        FROM employee_ai_profiles p
        INNER JOIN users u
            ON p.staff_id = u.staff_id
        INNER JOIN turnover_profile_submissions s
            ON s.staff_id = p.staff_id
           AND s.status = 'Approved'
        WHERE p.staff_id = ?
        AND LOWER(TRIM(u.role)) = 'employee'
    `;

    db.query(sql, [staffId], async (err, results) => {

        if (err) {
            console.error('Employee profile error:', err);

            return res.status(500).json({
                success: false,
                error: err.message
            });
        }

        if (results.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'This employee does not have an approved AI profile. Please complete the questionnaire and wait for HR approval before running a prediction.'
            });
        }

        try {

            const employeeData = results[0];

            // Send employee profile to Python Flask AI
            const aiResponse = await axios.post(
                'http://127.0.0.1:5000/predict',
                employeeData,
                {
                    timeout: 15000
                }
            );

            const prediction = aiResponse.data.prediction;
            const riskScore = Number(aiResponse.data.risk_score);

            // Receive AI explanation
            const reasons = Array.isArray(aiResponse.data.reasons)
                ? aiResponse.data.reasons
                : [];

            const decisionPath = Array.isArray(aiResponse.data.decision_path)
                ? aiResponse.data.decision_path
                : [];

            // Validate AI response
            if (
                !['Yes', 'No'].includes(prediction) ||
                !Number.isFinite(riskScore) ||
                riskScore < 0 ||
                riskScore > 100
            ) {
                return res.status(502).json({
                    success: false,
                    error: 'Invalid prediction returned by AI service.'
                });
            }

            // Save prediction to MySQL
            const insertSql = `
                INSERT INTO turnover_predictions
                (
                    staff_id,
                    prediction,
                    risk_score,
                    model_name,
                    model_version
                )
                VALUES (?, ?, ?, ?, ?)
            `;

            db.query(
                insertSql,
                [
                    staffId,
                    prediction,
                    riskScore,
                    'Decision Tree',
                    '1.0'
                ],
                (insertErr, insertResult) => {

                    if (insertErr) {
                        console.error(
                            'Save turnover prediction error:',
                            insertErr
                        );

                        return res.status(500).json({
                            success: false,
                            error: 'Prediction completed but saving failed: ' +
                                insertErr.message
                        });
                    }

                    // Determine risk level
                    let riskLevel = 'Low';

                    if (riskScore >= 60) {
                        riskLevel = 'High';
                    } else if (riskScore >= 30) {
                        riskLevel = 'Medium';
                    }

                    // Return complete prediction result
                    return res.json({
                        success: true,
                        staff_id: staffId,
                        prediction: prediction,
                        risk_score: riskScore,
                        risk_level: riskLevel,

                        // AI Explanation
                        reasons: reasons,
                        decision_path: decisionPath,

                        prediction_id: insertResult.insertId,
                        message: 'Prediction completed and saved successfully.'
                    });

                }
            );

        } catch (error) {

            console.error(
                'Python Turnover AI error:',
                error.response?.data || error.message
            );

            return res.status(502).json({
                success: false,
                error: error.response?.data?.error ||
                    'Unable to connect to Python AI service.'
            });

        }

    });

});


// ==========================================
// 8.1 HR-FRIENDLY TURNOVER EXPLANATION
// ==========================================

app.get('/api/hr/turnover/hr-explanation/:staffId', async (req, res) => {

    const staffId = req.params.staffId;

    // Convert db.query into Promise so we can use async/await
    const runQuery = (sql, params = []) => {
        return new Promise((resolve, reject) => {
            db.query(sql, params, (err, results) => {
                if (err) reject(err);
                else resolve(results);
            });
        });
    };

    try {

        // 1. Get employee information and AI profile
        const employeeRows = await runQuery(`
            SELECT
                u.staff_id,
                u.name,
                u.department,
                u.position,
                p.Age,
                p.OverTime,
                p.JobSatisfaction,
                p.EnvironmentSatisfaction,
                p.WorkLifeBalance,
                p.JobInvolvement,
                p.TotalWorkingYears,
                p.YearsAtCompany,
                p.JobLevel
            FROM users u
            LEFT JOIN employee_ai_profiles p
                ON u.staff_id = p.staff_id
            WHERE u.staff_id = ?
              AND LOWER(u.role) = 'employee'
        `, [staffId]);

        if (employeeRows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Employee not found.'
            });
        }

        const employee = employeeRows[0];

        if (employee.Age === null || employee.Age === undefined) {
            return res.status(404).json({
                success: false,
                message: 'Employee AI profile not found.'
            });
        }

        // 2. Get latest AI turnover prediction
        const predictionRows = await runQuery(`
            SELECT
                prediction,
                risk_score,
                model_name,
                model_version,
                predicted_at
            FROM turnover_predictions
            WHERE staff_id = ?
            ORDER BY predicted_at DESC, id DESC
            LIMIT 1
        `, [staffId]);

        if (predictionRows.length === 0) {
            return res.status(409).json({
                success: false,
                message: 'No turnover prediction found. Please run AI prediction first.'
            });
        }

        const prediction = predictionRows[0];
        const riskScore = Number(prediction.risk_score);

        let riskLevel = 'Low';

        if (riskScore >= 60) {
            riskLevel = 'High';
        } else if (riskScore >= 30) {
            riskLevel = 'Medium';
        }

        // 3. Get attendance records from the last 90 days
        const attendanceRows = await runQuery(`
            SELECT
                COUNT(*) AS total_days,
                SUM(
                    CASE
                        WHEN LOWER(status) = 'late' THEN 1
                        ELSE 0
                    END
                ) AS late_days
            FROM attendance
            WHERE staff_id = ?
              AND work_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY)
        `, [staffId]);

        const attendance = attendanceRows[0] || {
            total_days: 0,
            late_days: 0
        };

        const totalDays = Number(attendance.total_days || 0);
        const lateDays = Number(attendance.late_days || 0);

        const lateRate = totalDays > 0
            ? (lateDays / totalDays) * 100
            : 0;

        // 4. Get latest performance record
        const performanceRows = await runQuery(`
            SELECT
                period,
                code_quality,
                delivery,
                collaboration,
                innovation,
                learning,
                overall_score
            FROM performance
            WHERE staff_id = ?
            ORDER BY period DESC, id DESC
            LIMIT 1
        `, [staffId]);

        const performance = performanceRows.length > 0
            ? performanceRows[0]
            : null;

        // 5. Build HR-friendly risk factors
        const riskFactors = [];
        const positiveIndicators = [];
        const observations = [];
        const recommendedActions = [];

        // Employee profile
        if (String(employee.OverTime).toLowerCase() === 'yes') {
            riskFactors.push({
                category: 'Overtime',
                detail: 'The employee is recorded as working overtime.',
                reason: 'Frequent overtime may indicate workload pressure.'
            });
        }

        if (Number(employee.JobSatisfaction) <= 2) {
            riskFactors.push({
                category: 'Job Satisfaction',
                detail: 'Job satisfaction score is low.',
                reason: 'Low satisfaction may indicate dissatisfaction with work.'
            });
        }

        if (Number(employee.EnvironmentSatisfaction) <= 2) {
            riskFactors.push({
                category: 'Work Environment',
                detail: 'Work environment satisfaction score is low.',
                reason: 'The employee may be uncomfortable with the working environment.'
            });
        }

        if (Number(employee.WorkLifeBalance) <= 2) {
            riskFactors.push({
                category: 'Work-Life Balance',
                detail: 'Work-life balance score is low.',
                reason: 'The employee may be experiencing difficulty balancing work and personal life.'
            });
        }

        if (Number(employee.JobInvolvement) <= 2) {
            riskFactors.push({
                category: 'Job Involvement',
                detail: 'Job involvement score is low.',
                reason: 'The employee may have lower involvement in their work.'
            });
        }

        // Attendance
        if (totalDays >= 5) {

            if (lateDays >= 3 && lateRate >= 20) {
                riskFactors.push({
                    category: 'Attendance',
                    detail: `${lateDays} late attendance records out of ${totalDays} working days.`,
                    reason: 'Repeated late attendance should be reviewed by HR.'
                });
            } else if (lateDays === 0) {
                positiveIndicators.push({
                    category: 'Attendance',
                    detail: 'No late attendance records were found in the last 90 days.'
                });
            } else {
                observations.push({
                    category: 'Attendance',
                    detail: `${lateDays} late attendance records were found in the last 90 days.`
                });
            }

        } else {
            observations.push({
                category: 'Attendance',
                detail: 'Not enough attendance records are available for a reliable review.'
            });
        }

        // Performance
        if (performance) {

            const overallScore = Number(performance.overall_score);

            if (overallScore < 60) {
                riskFactors.push({
                    category: 'Performance',
                    detail: `Latest overall performance score is ${overallScore}.`,
                    reason: 'The score is below 60 and may require HR follow-up.'
                });
            } else if (overallScore >= 80) {
                positiveIndicators.push({
                    category: 'Performance',
                    detail: `Latest overall performance score is ${overallScore}.`
                });
            } else {
                observations.push({
                    category: 'Performance',
                    detail: `Latest overall performance score is ${overallScore}.`
                });
            }

        } else {
            observations.push({
                category: 'Performance',
                detail: 'No performance evaluation record is available.'
            });
        }

        // 6. Recommended HR actions
        if (riskFactors.length > 0) {
            recommendedActions.push(
                'Arrange a one-to-one meeting with the employee.',
                'Discuss workload, job satisfaction and possible workplace concerns.',
                'Review the employee attendance and performance records.'
            );
        } else {
            recommendedActions.push(
                'Continue regular employee engagement and performance monitoring.',
                'Maintain communication with the employee.'
            );
        }

        // 7. Return explanation
        return res.json({

            success: true,

            employee: {
                staff_id: employee.staff_id,
                name: employee.name,
                department: employee.department,
                position: employee.position
            },

            prediction: {
                result: prediction.prediction,
                risk_score: riskScore,
                risk_level: riskLevel,
                model_name: prediction.model_name,
                model_version: prediction.model_version,
                predicted_at: prediction.predicted_at
            },

            data_periods: {
                attendance: 'Last 90 days',
                performance: performance ? performance.period : 'No record'
            },

            summary: {
                total_risk_factors: riskFactors.length,
                total_positive_indicators: positiveIndicators.length,
                total_observations: observations.length,
                explanation:
                    `The AI model predicts ${prediction.prediction} turnover ` +
                    `with a risk score of ${riskScore}%.`
            },

            risk_factors: riskFactors,
            positive_indicators: positiveIndicators,
            observations: observations,
            recommended_actions: recommendedActions,

            data_availability: {
                employee_profile: true,
                attendance: totalDays > 0,
                performance: performance !== null,
                ai_prediction: true
            },

            note: 'These indicators support HR review. They do not prove that an employee will resign or explain the actual cause of resignation.'

        });

    } catch (error) {

        console.error('HR Turnover Explanation Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to generate HR turnover explanation.',
            error: error.message
        });

    }

});


// ==========================================
// 9. HR ANALYTICS API
// ==========================================


// ==========================================
// 9.1 HEADCOUNT GROWTH
// Monthly new employee accounts
// ==========================================

app.get('/api/hr/analytics/headcount', (req, res) => {

    const sql = `
        SELECT
            DATE_FORMAT(created_at, '%Y-%m') AS month,
            COUNT(*) AS total
        FROM users
        WHERE LOWER(role) = 'employee'
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
        ORDER BY month ASC
    `;

    db.query(sql, (err, results) => {

        if (err) {
            console.error('Headcount Analytics Error:', err);

            return res.status(500).json({
                success: false,
                error: 'Unable to load headcount data.'
            });
        }

        res.json({
            success: true,
            labels: results.map(row => row.month),
            data: results.map(row => Number(row.total))
        });

    });

});


// ==========================================
// 9.2 DEPARTMENT DISTRIBUTION
// Employee count by department
// ==========================================

app.get('/api/hr/analytics/departments', (req, res) => {

    const sql = `
        SELECT
            COALESCE(NULLIF(TRIM(department), ''), 'Unassigned')
                AS department,
            COUNT(*) AS total
        FROM users
        WHERE LOWER(role) = 'employee'
        GROUP BY COALESCE(NULLIF(TRIM(department), ''), 'Unassigned')
        ORDER BY total DESC
    `;

    db.query(sql, (err, results) => {

        if (err) {
            console.error('Department Analytics Error:', err);

            return res.status(500).json({
                success: false,
                error: 'Unable to load department data.'
            });
        }

        res.json({
            success: true,
            labels: results.map(row => row.department),
            data: results.map(row => Number(row.total))
        });

    });

});


// ==========================================
// 9.3 TURNOVER PREDICTION TREND
// Monthly AI prediction records
// ==========================================

app.get('/api/hr/analytics/turnover-trend', (req, res) => {

    const sql = `
        SELECT
            DATE_FORMAT(predicted_at, '%Y-%m') AS month,

            COUNT(*) AS total_predictions,

            SUM(
                CASE
                    WHEN LOWER(prediction) = 'yes' THEN 1
                    ELSE 0
                END
            ) AS predicted_yes,

            SUM(
                CASE
                    WHEN LOWER(prediction) = 'no' THEN 1
                    ELSE 0
                END
            ) AS predicted_no

        FROM turnover_predictions

        INNER JOIN users
            ON turnover_predictions.staff_id = users.staff_id

        WHERE LOWER(users.role) = 'employee'

        GROUP BY DATE_FORMAT(predicted_at, '%Y-%m')

        ORDER BY month ASC
    `;

    db.query(sql, (err, results) => {

        if (err) {
            console.error('Turnover Analytics Error:', err);

            return res.status(500).json({
                success: false,
                error: 'Unable to load turnover prediction data.'
            });
        }

        res.json({
            success: true,

            labels: results.map(row => row.month),

            predicted_yes: results.map(
                row => Number(row.predicted_yes)
            ),

            predicted_no: results.map(
                row => Number(row.predicted_no)
            ),

            prediction_rate: results.map(row => {

                const total = Number(row.total_predictions);
                const yes = Number(row.predicted_yes);

                return total > 0
                    ? Number((yes / total * 100).toFixed(2))
                    : 0;

            })
        });

    });

});


// ==========================================
// 10. HR DASHBOARD API
// ==========================================

app.get('/api/hr/dashboard', (req, res) => {

    const queries = {
        // Total employee accounts
        totalEmployees: `
            SELECT COUNT(*) AS total
            FROM users
            WHERE LOWER(role) = 'employee'
              AND LOWER(COALESCE(employment_status, 'Active')) <> 'resigned'
        `,

        // Employees who clocked in today
        activeToday: `
            SELECT COUNT(DISTINCT a.staff_id) AS total
            FROM attendance a
            INNER JOIN users u ON a.staff_id = u.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND LOWER(COALESCE(u.employment_status, 'Active')) <> 'resigned'
              AND a.work_date = CURDATE()
              AND a.status IN ('Present', 'Late')
        `,

        // Employees currently on approved leave
        onLeave: `
            SELECT COUNT(DISTINCT la.staff_id) AS total
            FROM leave_applications la
            INNER JOIN users u ON la.staff_id = u.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND LOWER(COALESCE(u.employment_status, 'Active')) <> 'resigned'
              AND la.status = 'Approved'
              AND CURDATE() BETWEEN la.start_date AND la.end_date
        `,

        // Pending leave applications
        pendingLeaves: `
            SELECT COUNT(*) AS total
            FROM leave_applications la
            INNER JOIN users u ON la.staff_id = u.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND LOWER(COALESCE(u.employment_status, 'Active')) <> 'resigned'
              AND la.status = 'Pending'
        `,

        // Average employee mood score (1-5 converted to 0-100)
        pulseScore: `
            SELECT ROUND(AVG(sc.mood_score) * 20, 1) AS score
            FROM sentiment_checkins sc
            INNER JOIN users u ON sc.staff_id = u.staff_id
            WHERE LOWER(u.role) = 'employee'
        `,

        // Latest AI high-risk predictions
        highRiskEmployees: `
            SELECT
                u.staff_id,
                u.name,
                u.department,
                u.position,
                tp.risk_score,
                tp.prediction,
                tp.predicted_at
            FROM turnover_predictions tp
            INNER JOIN (
                SELECT staff_id, MAX(id) AS latest_id
                FROM turnover_predictions
                GROUP BY staff_id
            ) latest ON tp.id = latest.latest_id
            INNER JOIN users u ON u.staff_id = tp.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND tp.prediction = 'Yes'
              AND tp.risk_score >= 60
            ORDER BY tp.risk_score DESC
            LIMIT 5
        `,

        // Count of employees with latest high-risk predictions
        highRiskCount: `
            SELECT COUNT(*) AS total
            FROM turnover_predictions tp
            INNER JOIN (
                SELECT staff_id, MAX(id) AS latest_id
                FROM turnover_predictions
                GROUP BY staff_id
            ) latest ON tp.id = latest.latest_id
            INNER JOIN users u ON u.staff_id = tp.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND tp.prediction = 'Yes'
              AND tp.risk_score >= 60
        `,

        // Leave overview by department
        leaveOverview: `
            SELECT
                u.department,
                COUNT(DISTINCT u.staff_id) AS total_employees,

                COUNT(DISTINCT CASE
                    WHEN la.status = 'Approved'
                     AND CURDATE() BETWEEN la.start_date AND la.end_date
                    THEN u.staff_id
                END) AS on_leave,

                SUM(CASE
                    WHEN la.status = 'Pending' THEN 1
                    ELSE 0
                END) AS pending

            FROM users u
            LEFT JOIN leave_applications la
                ON u.staff_id = la.staff_id
            WHERE LOWER(u.role) = 'employee'
            GROUP BY u.department
            ORDER BY u.department
        `,

        // Latest system notifications
        recentActivities: `
            SELECT
                COALESCE(body, title) AS message,
                MIN(is_read) AS is_read,
                MAX(created_at) AS created_at
            FROM user_notifications
            WHERE staff_id IN (SELECT staff_id FROM users WHERE LOWER(TRIM(role)) = 'hr')
            GROUP BY title, body, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i')
            ORDER BY MAX(created_at) DESC
            LIMIT 5
        `
    };

    const results = {};

    const queryEntries = Object.entries(queries);

    let completed = 0;
    let hasError = false;

    queryEntries.forEach(([key, sql]) => {

        db.query(sql, (err, rows) => {

            if (hasError) return;

            if (err) {
                hasError = true;

                console.error(
                    `HR Dashboard ${key} Error:`,
                    err.message
                );

                return res.status(500).json({
                    success: false,
                    error: `Unable to load ${key}: ${err.message}`
                });
            }

            results[key] = rows;
            completed++;

            if (completed === queryEntries.length) {

                const totalEmployees =
                    Number(results.totalEmployees[0].total || 0);

                const activeToday =
                    Number(results.activeToday[0].total || 0);

                const onLeave =
                    Number(results.onLeave[0].total || 0);

                const pendingLeaves =
                    Number(results.pendingLeaves[0].total || 0);

                const pulseValue =
                    results.pulseScore[0].score;

                const highRiskEmployees =
                    results.highRiskEmployees;

                const highRiskCount =
                    Number(results.highRiskCount[0].total || 0);

                const leaveOverview =
                    results.leaveOverview.map(row => ({
                        department: row.department || 'Unassigned',
                        total_employees: Number(row.total_employees || 0),
                        on_leave: Number(row.on_leave || 0),
                        pending: Number(row.pending || 0)
                    }));

                const recentActivities =
                    results.recentActivities;

                return res.json({
                    success: true,

                    totalEmployees,
                    activeToday,
                    onLeave,
                    pendingLeaves,

                    pulseScore: pulseValue === null
                        ? null
                        : Number(pulseValue),

                    highRiskCount,
                    highRiskEmployees,

                    leaveOverview,
                    recentActivities
                });
            }

        });

    });

});


// ==========================================
// HR KPI & PERFORMANCE API
// ==========================================

app.get('/api/hr/kpi', (req, res) => {

    // Get the latest performance period
    const latestPeriodSQL = `
        SELECT MAX(period) AS latest_period
        FROM performance
    `;

    db.query(latestPeriodSQL, (err, periodRows) => {

        if (err) {
            console.error('KPI Period Error:', err.message);
            return res.status(500).json({
                success: false,
                error: err.message
            });
        }

        const latestPeriod = periodRows[0].latest_period;

        if (!latestPeriod) {
            return res.json({
                success: true,
                period: null,
                employeeCount: 0,
                overallAverage: 0,
                aboveBenchmark: 0,
                improvementAreas: [],
                kpis: [],
                records: []
            });
        }

        // Get employee performance records for the latest period
        const performanceSQL = `
            SELECT
                p.staff_id,
                u.name,
                u.department,
                p.period,
                p.code_quality,
                p.delivery,
                p.collaboration,
                p.innovation,
                p.learning,
                p.overall_score
            FROM performance p
            INNER JOIN users u
                ON p.staff_id = u.staff_id
            WHERE LOWER(u.role) = 'employee'
              AND p.period = ?
            ORDER BY u.name ASC
        `;

        db.query(performanceSQL, [latestPeriod], (err, rows) => {

            if (err) {
                console.error('KPI Performance Error:', err.message);
                return res.status(500).json({
                    success: false,
                    error: err.message
                });
            }

            if (rows.length === 0) {
                return res.json({
                    success: true,
                    period: latestPeriod,
                    employeeCount: 0,
                    overallAverage: 0,
                    aboveBenchmark: 0,
                    improvementAreas: [],
                    kpis: [],
                    records: []
                });
            }

            const fields = [
                { key: 'delivery', label: 'Delivery' },
                { key: 'code_quality', label: 'Code Quality' },
                { key: 'collaboration', label: 'Collaboration' },
                { key: 'innovation', label: 'Innovation' },
                { key: 'learning', label: 'Learning' }
            ];

            const kpis = fields.map(field => {

                const validValues = rows
                    .map(row => Number(row[field.key]))
                    .filter(value => Number.isFinite(value));

                const average = validValues.length
                    ? validValues.reduce((sum, value) => sum + value, 0)
                        / validValues.length
                    : 0;

                return {
                    key: field.key,
                    label: field.label,
                    average: Number(average.toFixed(2))
                };
            });

            const overallValues = rows
                .map(row => Number(row.overall_score))
                .filter(value => Number.isFinite(value));

            const overallAverage = overallValues.length
                ? overallValues.reduce((sum, value) => sum + value, 0)
                    / overallValues.length
                : 0;

            const aboveBenchmark = rows.filter(
                row => Number(row.overall_score) >= 80
            ).length;

            const improvementAreas = kpis.filter(
                item => item.average < 80
            );

            res.json({
                success: true,
                period: latestPeriod,
                employeeCount: rows.length,
                overallAverage: Number(overallAverage.toFixed(2)),
                aboveBenchmark,
                improvementAreas,
                kpis,
                records: rows
            });
        });
    });
});


// ==========================================
// HR - GET ALL EMPLOYEES
// ==========================================

app.get('/api/hr/employees', (req, res) => {
    const sql = `
        SELECT
            u.staff_id,
            u.name,
            u.email,
            u.department,
            u.position,
            u.phone,
            u.profile_photo,
            u.created_at,
            u.join_date,
            u.employment_status,
            LOWER(TRIM(u.role)) AS role,
            u.resignation_date,
            u.resignation_reason,
            CASE
                WHEN LOWER(COALESCE(u.employment_status, 'Active')) = 'resigned'
                    THEN 'Resigned'
                WHEN EXISTS (
                    SELECT 1
                    FROM leave_applications l
                    WHERE l.staff_id = u.staff_id
                      AND LOWER(l.status) = 'approved'
                      AND CURDATE() BETWEEN l.start_date AND l.end_date
                )
                    THEN 'On Leave'
                ELSE 'Active'
            END AS employee_status
        FROM users u
        WHERE LOWER(TRIM(u.role)) IN (${req.query.include === 'all' ? "'employee', 'executive', 'director', 'hr'" : req.query.include === 'executive' ? "'employee', 'executive'" : "'employee'"})
        ORDER BY
            CASE WHEN LOWER(COALESCE(u.employment_status, 'Active')) = 'resigned'
                 THEN 1 ELSE 0 END,
            u.name ASC
    `;

    db.query(sql, (err, results) => {
        if (err) {
            console.error('Error loading employees:', err);
            return res.status(500).json({
                success: false,
                message: 'Failed to load employees',
                error: err.message
            });
        }

        return res.json({ success: true, employees: results });
    });
});


// ==========================================
// GET EMPLOYEE DETAILS
// ==========================================

app.get('/api/hr/employees/:staffId', (req, res) => {

    const staffId = req.params.staffId;

    const sql = `
        SELECT
            staff_id,
            name,
            email,
            role,
            department,
            position,
            phone,
            address,
            bank_account,
            bank_name,
            gender,
            ic_number,
            date_of_birth,
            nationality,
            join_date,
            employment_type,
            emergency_contact_name,
            emergency_contact_phone,
            emergency_contact_relationship,
            update_status,
            profile_photo,
            created_at,
            employment_status,
            resignation_date,
            resignation_reason
        FROM users
        WHERE staff_id = ?
          AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')
        LIMIT 1
    `;

    db.query(sql, [staffId], (err, results) => {

        if (err) {
            console.error('Get employee details error:', err);

            return res.status(500).json({
                success: false,
                message: err.message
            });
        }

        if (results.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Employee not found.'
            });
        }

        return res.json({
            success: true,
            employee: results[0]
        });

    });

});


// ==========================================
// UPDATE EMPLOYEE DETAILS
// ==========================================

app.put('/api/hr/employees/:staffId', (req, res) => {

    const staffId = req.params.staffId;

    const {
        name,
        email,
        department,
        position,
        phone,
        address,
        bank_account,
        bank_name,
        gender,
        ic_number,
        date_of_birth,
        nationality,
        join_date,
        employment_type,
        emergency_contact_name,
        emergency_contact_phone,
        emergency_contact_relationship,
        update_status
    } = req.body;

    const fields = {
        name,
        email,
        department,
        position,
        phone,
        address,
        bank_account,
        bank_name,
        gender,
        ic_number,
        date_of_birth,
        nationality,
        join_date,
        employment_type,
        emergency_contact_name,
        emergency_contact_phone,
        emergency_contact_relationship,
        update_status
    };

    const updateFields = [];
    const updateValues = [];

    Object.entries(fields).forEach(([key, value]) => {

        if (value !== undefined) {

            updateFields.push(`${key} = ?`);

            updateValues.push(
                typeof value === 'string'
                    ? value.trim()
                    : value
            );

        }

    });

    if (updateFields.length === 0) {
        return res.status(400).json({
            success: false,
            message: 'No changes provided.'
        });
    }

    if (
        fields.name !== undefined &&
        !String(name).trim()
    ) {
        return res.status(400).json({
            success: false,
            message: 'Employee name is required.'
        });
    }

    if (
        fields.email !== undefined &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())
    ) {
        return res.status(400).json({
            success: false,
            message: 'Please enter a valid email address.'
        });
    }

    if (date_of_birth !== undefined && date_of_birth !== null && date_of_birth !== '' &&
        Number.isNaN(new Date(`${date_of_birth}T00:00:00`).getTime())) {
        return res.status(400).json({ success: false, message: 'Please provide a valid Date of Birth.' });
    }

    if (join_date !== undefined && join_date !== null && join_date !== '' &&
        Number.isNaN(new Date(`${join_date}T00:00:00`).getTime())) {
        return res.status(400).json({ success: false, message: 'Please provide a valid Join Date.' });
    }

    updateValues.push(staffId);

    const sql = `
        UPDATE users
        SET ${updateFields.join(', ')}
        WHERE staff_id = ?
          AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')
    `;

    db.query(sql, updateValues, (err, result) => {

        if (err) {

            console.error('Update employee error:', err);

            if (err.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({
                    success: false,
                    message: 'This email address is already being used.'
                });
            }

            return res.status(500).json({
                success: false,
                message: err.message
            });

        }

        if (result.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: 'Employee not found or no changes made.'
            });
        }

        return res.json({
            success: true,
            message: 'Employee details updated successfully.'
        });

    });

});


// =====================================================
// HR - ADD NEW EMPLOYEE + SEND WELCOME EMAIL
// Place this route AFTER the existing GET/PUT
// /api/hr/employees routes and BEFORE app.listen().
// Requires the existing `db`, `transporter`, and `emailUser`.
// =====================================================

app.post('/api/hr/employees', (req, res) => {

    // Only create employee accounts from this HR endpoint.
    const {
        staff_id,
        name,
        email,
        department,
        position,
        phone,
        address,
        bank_account,
        bank_name,
        gender,
        ic_number,
        date_of_birth,
        nationality,
        join_date,
        employment_type,
        emergency_contact_name,
        emergency_contact_phone,
        emergency_contact_relationship
    } = req.body;

    const staffId = String(staff_id || '').trim();
    const employeeName = String(name || '').trim();
    const employeeEmail = String(email || '').trim().toLowerCase();
    const employeeJoinDate = String(join_date || new Date().toISOString().slice(0, 10)).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(employeeJoinDate) || Number.isNaN(new Date(`${employeeJoinDate}T00:00:00`).getTime())) {
        return res.status(400).json({ success: false, message: 'Please provide a valid Join Date (YYYY-MM-DD).' });
    }

    if (!staffId || !employeeName || !employeeEmail) {
        return res.status(400).json({
            success: false,
            message: 'Staff ID, employee name and email are required.'
        });
    }

    if (staffId.length > 20 || employeeName.length > 100 ||
        employeeEmail.length > 100) {
        return res.status(400).json({
            success: false,
            message: 'One or more fields exceed the allowed length.'
        });
    }

    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailPattern.test(employeeEmail)) {
        return res.status(400).json({
            success: false,
            message: 'Please enter a valid email address.'
        });
    }

    if (!transporter) {
        return res.status(503).json({
            success: false,
            message: 'Email is not configured. Please configure EMAIL_USER and EMAIL_APP_PASSWORD in the backend .env file before adding employees.'
        });
    }

    // This project currently checks passwords as plain text in /api/login.
    // Generate a random temporary password compatible with that existing login.
    // For production, migrate login/storage to bcrypt and use a password-reset link.
    const temporaryPassword = require('crypto')
        .randomBytes(9)
        .toString('base64url');

    const checkSql = `
        SELECT staff_id, email
        FROM users
        WHERE staff_id = ? OR LOWER(email) = LOWER(?)
        LIMIT 1
    `;

    db.query(checkSql, [staffId, employeeEmail], (checkErr, existingRows) => {

        if (checkErr) {
            console.error('Check employee duplicate error:', checkErr);

            return res.status(500).json({
                success: false,
                message: 'Unable to check existing employee records.'
            });
        }

        if (existingRows.length > 0) {
            const duplicate = existingRows[0];

            return res.status(409).json({
                success: false,
                message: duplicate.staff_id === staffId
                    ? 'This Staff ID already exists.'
                    : 'This email address is already registered.'
            });
        }

        const insertSql = `
            INSERT INTO users
            (
                staff_id,
                name,
                email,
                password,
                role,
                department,
                position,
                phone,
                address,
                bank_account,
                bank_name,
                gender,
                ic_number,
                date_of_birth,
                nationality,
                join_date,
                employment_type,
                emergency_contact_name,
                emergency_contact_phone,
                emergency_contact_relationship,
                update_status
            )
            VALUES (?, ?, ?, ?, 'employee', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved')
        `;

        const values = [
            staffId,
            employeeName,
            employeeEmail,
            temporaryPassword,
            String(department || '').trim() || null,
            String(position || '').trim() || null,
            String(phone || '').trim() || null,
            String(address || '').trim() || null,
            String(bank_account || '').trim() || null,
            String(bank_name || '').trim() || null,
            String(gender || '').trim() || null,
            String(ic_number || '').trim() || null,
            date_of_birth || null,
            String(nationality || '').trim() || null,
            employeeJoinDate,
            String(employment_type || '').trim() || null,
            String(emergency_contact_name || '').trim() || null,
            String(emergency_contact_phone || '').trim() || null,
            String(emergency_contact_relationship || '').trim() || null
        ];

        db.query(insertSql, values, (insertErr) => {

            if (insertErr) {
                console.error('Create employee error:', insertErr);

                if (insertErr.code === 'ER_DUP_ENTRY') {
                    return res.status(409).json({
                        success: false,
                        message: 'The Staff ID or email address already exists.'
                    });
                }

                return res.status(500).json({
                    success: false,
                    message: 'Failed to create employee account.',
                    error: insertErr.message
                });
            }

            ensureCurrentYearLeaveBalances(staffId, employeeJoinDate, balanceErr => {
                if (balanceErr) {
                    console.error('Create initial leave balances error:', balanceErr);
                    // Keep the created account, but report that leave setup needs attention.
                    return res.status(500).json({
                        success: false,
                        accountCreated: true,
                        message: 'Employee account was created, but leave balances could not be initialized. Check the database columns and try again.',
                        error: balanceErr.sqlMessage || balanceErr.message
                    });
                }

                const safeName = employeeName
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');

            const safeStaffId = staffId
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');

            const mailOptions = {
                from: `"PeopleHub HR" <${emailUser}>`,
                to: employeeEmail,
                subject: 'Welcome to PeopleHub - Your Employee Account',
                text:
                    `Dear ${employeeName},\n\n` +
                    `Your PeopleHub employee account has been created.\n\n` +
                    `Staff ID: ${staffId}\n` +
                    `Temporary password: ${temporaryPassword}\n\n` +
                    `Please sign in to the PeopleHub Employee Portal and change your temporary password as soon as possible.\n\n` +
                    `If you did not expect this account, please contact the HR team.\n\n` +
                    `Regards,\nPeopleHub HR Team`,
                html: `
                    <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1e293b;line-height:1.6;">
                        <h2 style="color:#4f46e5;">Welcome to PeopleHub, ${safeName}!</h2>
                        <p>Your employee account has been created by the HR team.</p>
                        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:18px;">
                            <p><b>Staff ID:</b> ${safeStaffId}</p>
                            <p><b>Temporary password:</b> ${temporaryPassword}</p>
                        </div>
                        <p>Please sign in to the PeopleHub Employee Portal and change your temporary password as soon as possible.</p>
                        <p>If you did not expect this account, please contact the HR team.</p>
                        <p>Regards,<br><b>PeopleHub HR Team</b></p>
                    </div>
                `
            };

            transporter.sendMail(mailOptions, (mailErr) => {

                if (mailErr) {
                    console.error('Employee welcome email failed:', mailErr);

                    // The employee account exists, but the email did not go out.
                    return res.status(201).json({
                        success: true,
                        emailSent: false,
                        emailWarning: mailErr.message,
                        message: 'Employee account was created, but the welcome email could not be sent. Please check the email configuration and server log.'
                    });
                }

                return res.status(201).json({
                    success: true,
                    emailSent: true,
                    message: 'Employee account created and welcome email sent successfully.'
                });

            });
            }); // end ensureCurrentYearLeaveBalances

        });

    });

});

// =====================================================
// LEAVE ENTITLEMENT POLICY (Calendar Year)
// Medical Leave: 14 days for everyone.
// Annual Leave: <2 years = 8; 2-<5 years = 10; 5+ years = 12.
// First calendar year is prorated by remaining calendar months,
// rounded to the nearest whole day. Balances are kept per leave year.
// Requires users.join_date and leave_balances.leave_year columns.
// =====================================================
function annualEntitlementFor(joinDate, leaveYear) {
    // join_date 可能是 JS Date（mysql 驱动）或 'YYYY-MM-DD' 字符串，统一成本地日期
    let joined;
    if (joinDate instanceof Date) joined = new Date(joinDate.getFullYear(), joinDate.getMonth(), joinDate.getDate());
    else joined = new Date(`${String(joinDate || '').slice(0, 10)}T00:00:00`);
    if (Number.isNaN(joined.getTime())) return 8;   // 缺少入职日期时按最低标准，而不是 0

    const yearStart = new Date(Number(leaveYear), 0, 1);
    const serviceYears = (yearStart - joined) / (365.2425 * 24 * 60 * 60 * 1000);
    const fullEntitlement = serviceYears >= 5 ? 12 : serviceYears >= 2 ? 10 : 8;

    // Only prorate the employee's first calendar year.
    if (joined.getFullYear() === Number(leaveYear)) {
        const eligibleMonths = 12 - joined.getMonth(); // joining month is included
        return Math.round(fullEntitlement * eligibleMonths / 12);
    }
    return fullEntitlement;
}

function ensureCurrentYearLeaveBalances(staffId, joinDate, callback) {
    const leaveYear = new Date().getFullYear();
    const annualDays = annualEntitlementFor(joinDate, leaveYear);
    const expected = [
        { leave_type: 'Annual Leave', total_days: annualDays },
        { leave_type: 'Medical Leave', total_days: 14 }
    ];

    db.query(
        `SELECT id, leave_type, total_days, used_days
         FROM leave_balances WHERE staff_id = ? AND leave_year = ?`,
        [staffId, leaveYear],
        (selectErr, rows) => {
            if (selectErr) return callback(selectErr);
            let index = 0;
            const next = () => {
                if (index >= expected.length) return callback(null);
                const item = expected[index++];
                const existing = rows.find(row => row.leave_type === item.leave_type);
                if (existing) {
                    // Refresh entitlement but never reset used_days.
                    return db.query(
                        `UPDATE leave_balances SET total_days = ? WHERE id = ?`,
                        [item.total_days, existing.id],
                        err => err ? callback(err) : next()
                    );
                }
                db.query(
                    `INSERT INTO leave_balances (staff_id, leave_type, total_days, used_days, leave_year)
                     VALUES (?, ?, ?, 0, ?)`,
                    [staffId, item.leave_type, item.total_days, leaveYear],
                    err => err ? callback(err) : next()
                );
            };
            next();
        }
    );
}

// =====================================================
// HR LEAVE MANAGEMENT API
// Paste these routes into server.js BEFORE app.listen().
// Uses the existing leave_applications and users tables.
// =====================================================

app.get('/api/leave/balances/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ success: false, error: 'Staff ID is required.' });
    }

    const employeeSql = `
        SELECT staff_id, join_date
        FROM users
        WHERE staff_id = ?
          AND LOWER(TRIM(role)) IN ('employee', 'executive')
          AND LOWER(COALESCE(employment_status, 'Active')) <> 'resigned'
        LIMIT 1
    `;

    db.query(employeeSql, [staffId], (employeeErr, employeeRows) => {
        if (employeeErr) {
            console.error('Check leave balance employee error:', employeeErr);
            return res.status(500).json({
                success: false,
                error: 'Unable to verify employee.',
                details: employeeErr.sqlMessage || employeeErr.message
            });
        }

        if (!employeeRows.length) {
            return res.status(404).json({
                success: false,
                error: 'Active employee account not found.'
            });
        }

        ensureCurrentYearLeaveBalances(staffId, employeeRows[0].join_date, balanceErr => {
            if (balanceErr) {
                console.error('Ensure leave balances error:', balanceErr);
                return res.status(500).json({ success: false, error: 'Unable to initialize leave balances.', details: balanceErr.sqlMessage || balanceErr.message });
            }

            const sql = `
                SELECT leave_type, total_days, used_days,
                       GREATEST(total_days - used_days, 0) AS remaining_days
                FROM leave_balances
                WHERE staff_id = ? AND leave_year = ?
                ORDER BY leave_type ASC
            `;

            db.query(sql, [staffId, new Date().getFullYear()], (err, rows) => {
            if (err) {
                console.error('Get employee leave balances error:', err);
                return res.status(500).json({
                    success: false,
                    error: 'Unable to load leave balances.',
                    details: err.sqlMessage || err.message
                });
            }

            return res.json({
                success: true,
                staffId,
                balances: rows.map(row => ({
                    leave_type: row.leave_type,
                    total_days: Number(row.total_days || 0),
                    used_days: Number(row.used_days || 0),
                    remaining_days: Number(row.remaining_days || 0)
                }))
            });
            }); // end ensureCurrentYearLeaveBalances
        });
    });
});

// Get the employee's own leave application history.
app.get('/api/leave/history/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({ success: false, error: 'Staff ID is required.' });
    }

    const sql = `
        SELECT
            id,
            staff_id,
            leave_type,
            start_date,
            end_date,
            days,
            reason,
            document_path,
            status,
            created_at
        FROM leave_applications
        WHERE staff_id = ?
        ORDER BY created_at DESC, id DESC
    `;

    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('Get employee leave history error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to load leave history.',
                details: err.sqlMessage || err.message
            });
        }

        return res.json({ success: true, records: rows });
    });
});

// Submit a leave application. Supporting document is optional.
app.post('/api/leave/apply', (req, res) => {
    leaveDocumentUpload.single('document')(req, res, uploadErr => {
        if (uploadErr) {
            return res.status(400).json({
                success: false,
                error: uploadErr.message
            });
        }

        const staffId = String(req.body.staffId || '').trim();
        const leaveType = String(req.body.leaveType || '').trim();
        const startDate = String(req.body.startDate || '').trim();
        const endDate = String(req.body.endDate || '').trim();
        const reason = String(req.body.reason || '').trim();

        const removeUploadedFile = () => {
            if (req.file) {
                fs.unlink(req.file.path, unlinkErr => {
                    if (unlinkErr) console.error('Remove unused leave document error:', unlinkErr);
                });
            }
        };

        if (!staffId || !leaveType || !startDate || !endDate || !reason) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'Please complete all required fields.'
            });
        }

        const allowedLeaveTypes = [
            'Annual Leave',
            'Medical Leave',
            'Unpaid Leave',
            'Hospitalization Leave',
            'Maternity Leave',
            'Paternity Leave',
            'Compassionate Leave'
        ];

        if (!allowedLeaveTypes.includes(leaveType)) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'Invalid leave type selected.'
            });
        }

        const datePattern = /^\d{4}-\d{2}-\d{2}$/;
        if (!datePattern.test(startDate) || !datePattern.test(endDate)) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'Please provide valid leave dates.'
            });
        }

        if (endDate < startDate) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'End date cannot be earlier than start date.'
            });
        }

        // Count weekdays only (Monday-Friday). Public holidays are not excluded.
        const start = new Date(`${startDate}T00:00:00`);
        const end = new Date(`${endDate}T00:00:00`);

        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'Invalid leave date.'
            });
        }

        let leaveDays = 0;
        const cursor = new Date(start);

        while (cursor <= end) {
            const day = cursor.getDay();
            if (day !== 0 && day !== 6) leaveDays++;
            cursor.setDate(cursor.getDate() + 1);
        }

        if (leaveDays < 1) {
            removeUploadedFile();
            return res.status(400).json({
                success: false,
                error: 'Please select at least one working day (Monday-Friday).'
            });
        }

        const employeeSql = `
            SELECT staff_id, join_date
            FROM users
            WHERE staff_id = ?
              AND LOWER(TRIM(role)) IN ('employee', 'executive')
              AND LOWER(COALESCE(employment_status, 'Active')) <> 'resigned'
            LIMIT 1
        `;

        db.query(employeeSql, [staffId], (employeeErr, employeeRows) => {
            if (employeeErr) {
                console.error('Verify leave applicant error:', employeeErr);
                removeUploadedFile();
                return res.status(500).json({
                    success: false,
                    error: 'Unable to verify employee account.',
                    details: employeeErr.sqlMessage || employeeErr.message
                });
            }

            if (!employeeRows.length) {
                removeUploadedFile();
                return res.status(404).json({
                    success: false,
                    error: 'Active employee account not found.'
                });
            }

            const documentPath = req.file
                ? `uploads/leave-documents/${req.file.filename}`
                : null;

            const insertSql = `
                INSERT INTO leave_applications
                    (staff_id, leave_type, start_date, end_date, days,
                     reason, document_path, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')
            `;

            // Rule 1: the new dates must not overlap another pending/approved application.
            // Rule 2: the days asked for cannot be more than the balance left
            //         (entitlement - used - days already waiting for approval) for that leave type.
            const overlapSql = `
                SELECT id FROM leave_applications
                WHERE staff_id = ? AND LOWER(TRIM(status)) IN ('pending', 'approved', 'pending hr', 'pending manager')
                  AND start_date <= ? AND end_date >= ? LIMIT 1
            `;
            db.query(overlapSql, [staffId, endDate, startDate], (ovErr, ovRows) => {
            if (ovErr) {
                removeUploadedFile();
                return res.status(500).json({ success: false, error: 'Unable to check existing leave.', details: ovErr.sqlMessage || ovErr.message });
            }
            if (ovRows.length) {
                removeUploadedFile();
                return res.status(409).json({ success: false, error: 'You already have a leave application that covers some of these dates.' });
            }

            const leaveYear = Number(startDate.slice(0, 4));
            const needsBalance = leaveType !== 'Unpaid Leave';
            const checkBalance = cb => {
                if (!needsBalance) return cb(null);
                ensureCurrentYearLeaveBalances(staffId, employeeRows[0].join_date, ensureErr => {
                    if (ensureErr) return cb(ensureErr);
                    db.query(`SELECT total_days, used_days FROM leave_balances WHERE staff_id = ? AND leave_type = ? AND leave_year = ? LIMIT 1`,
                        [staffId, leaveType, leaveYear], (bErr, bRows) => {
                        if (bErr) return cb(bErr);
                        if (!bRows.length) return cb(null);          // no entitlement row for that year: HR rules decide
                        db.query(`SELECT COALESCE(SUM(days), 0) AS waiting FROM leave_applications
                                  WHERE staff_id = ? AND leave_type = ? AND LOWER(TRIM(status)) IN ('pending', 'pending hr', 'pending manager')
                                    AND YEAR(start_date) = ?`, [staffId, leaveType, leaveYear], (wErr, wRows) => {
                            if (wErr) return cb(wErr);
                            const total = Number(bRows[0].total_days || 0), used = Number(bRows[0].used_days || 0), waiting = Number(wRows[0].waiting || 0);
                            const left = Math.max(0, total - used - waiting);
                            if (leaveDays > left) {
                                return cb({ userMessage: left === 0
                                    ? `You have no ${leaveType} left (${total} day${total === 1 ? '' : 's'} per year, ${used} used${waiting ? `, ${waiting} waiting for approval` : ''}).`
                                    : `You asked for ${leaveDays} day${leaveDays === 1 ? '' : 's'} but only ${left} ${leaveType} day${left === 1 ? ' is' : 's are'} left${waiting ? ` (${waiting} more waiting for approval)` : ''}.` });
                            }
                            cb(null);
                        });
                    });
                });
            };
            checkBalance(balanceCheckErr => {
            if (balanceCheckErr) {
                removeUploadedFile();
                if (balanceCheckErr.userMessage) return res.status(400).json({ success: false, error: balanceCheckErr.userMessage });
                return res.status(500).json({ success: false, error: 'Unable to check leave balance.', details: balanceCheckErr.sqlMessage || balanceCheckErr.message });
            }

            db.query(
                insertSql,
                [staffId, leaveType, startDate, endDate, leaveDays, reason, documentPath],
                (insertErr, result) => {
                    if (insertErr) {
                        console.error('Submit leave application error:', insertErr);
                        removeUploadedFile();
                        return res.status(500).json({
                            success: false,
                            error: 'Unable to save leave application.',
                            details: insertErr.sqlMessage || insertErr.message
                        });
                    }

                    if (app.locals.onLeaveApplied) app.locals.onLeaveApplied(staffId, result.insertId);

                    return res.status(201).json({
                        success: true,
                        message: 'Leave application submitted successfully.',
                        applicationId: result.insertId,
                        days: leaveDays,
                        documentPath
                    });
                }
            );
            });   // end balance check
            });   // end overlap check
        });
    });
});


// =====================================================
// HR LEAVE MANAGEMENT API
// Paste these routes into server.js BEFORE app.listen().
// Uses the existing leave_applications and users tables.
// =====================================================

app.get('/api/hr/leaves', (req, res) => {
    const audit = !!app.locals.leaveAuditReady;
    const sql = `
        SELECT
            la.id,
            la.staff_id,
            u.name,
            u.department,
            la.leave_type,
            la.start_date,
            la.end_date,
            la.days,
            la.reason,
            la.document_path,
            la.status,
            la.created_at${audit ? `,
            la.approved_by, la.approved_role, la.decided_at, la.decision_note,
            ap.name AS approver_name,
            la.exec_approved_by, la.exec_approved_at, la.exec_note, ea.name AS exec_approver_name,
            LOWER(TRIM(u.role)) AS applicant_role` : ''}
        FROM leave_applications la
        INNER JOIN users u ON u.staff_id = la.staff_id${audit ? `
        LEFT JOIN users ap ON ap.staff_id = la.approved_by
        LEFT JOIN users ea ON ea.staff_id = la.exec_approved_by` : ''}
        WHERE LOWER(TRIM(u.role)) IN ('employee', 'executive', 'director')
        ORDER BY
            CASE WHEN LOWER(la.status) = 'pending' THEN 0 ELSE 1 END,
            la.created_at DESC,
            la.id DESC
    `;

    db.query(sql, (err, rows) => {
        if (err) {
            console.error('Get HR leave requests error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }

        return res.json({ success: true, leaves: rows });
    });
});


/*
 * PEOPLEHUB POLICY Q&A - DATABASE-DRIVEN API
 *
 * 1. Run the SQL below once in phpMyAdmin.
 * 2. Replace the old app.post('/api/chat', ...) route with these routes.
 * 3. Keep these routes BEFORE app.listen().
 *
 * This implementation reads actual active policy records.
 * It does not invent policy details and is not an LLM/AI model.
 */

// GET active policy topics for the Quick Questions panel.
app.get('/api/policies/suggestions', (req, res) => {
    const sql = `
        SELECT id, title, category
        FROM hr_policies
        WHERE status = 'Active'
        ORDER BY category ASC, title ASC
    `;

    db.query(sql, (err, rows) => {
        if (err) {
            console.error('Load policy topics error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to load policy topics. Check that the hr_policies table exists.',
                details: err.message
            });
        }

        return res.json({
            success: true,
            policies: rows
        });
    });
});

// Ask a question using active policy content stored in the database.
app.post('/api/chat', (req, res) => {
    const message = String(req.body.message || '').trim();

    if (!message) {
        return res.status(400).json({
            success: false,
            error: 'Please enter a policy question.'
        });
    }

    if (message.length > 1000) {
        return res.status(400).json({
            success: false,
            error: 'Question is too long. Please keep it under 1000 characters.'
        });
    }

    const sql = `
        SELECT id, title, category, content, updated_at
        FROM hr_policies
        WHERE status = 'Active'
    `;

    db.query(sql, (err, policies) => {
        if (err) {
            console.error('Policy search error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to search policy records.',
                details: err.message
            });
        }

        if (!policies.length) {
            return res.json({
                success: true,
                reply: 'There are currently no active HR policies in the policy database. Please contact HR or ask the HR administrator to add the relevant policy.',
                matched: false
            });
        }

        // Basic database keyword relevance ranking.
        // Answers are taken only from policy content stored in MySQL.
        const stopWords = new Set([
            'the', 'is', 'are', 'a', 'an', 'and', 'or', 'to', 'of', 'for',
            'in', 'on', 'at', 'do', 'does', 'how', 'what', 'when', 'where',
            'can', 'i', 'we', 'my', 'me', 'you', 'your', 'per', 'about',
            'please', 'tell', 'explain', 'much', 'many'
        ]);

        const terms = [...new Set(
            message.toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter(word => word.length > 1 && !stopWords.has(word))
        )];

        const ranked = policies.map(policy => {
            const titleText = String(policy.title || '').toLowerCase();
            const categoryText = String(policy.category || '').toLowerCase();
            const contentText = String(policy.content || '').toLowerCase();

            let score = 0;

            terms.forEach(term => {
                if (titleText.includes(term)) score += 5;
                if (categoryText.includes(term)) score += 3;
                if (contentText.includes(term)) score += 1;
            });

            return { policy, score };
        }).sort((a, b) => b.score - a.score);

        if (!ranked.length || ranked[0].score === 0) {
            return res.json({
                success: true,
                reply: 'I could not find a matching answer in the active HR policy records. Please try using a policy title or related keyword, or contact HR for confirmation.',
                matched: false
            });
        }

        const bestScore = ranked[0].score;
        const matches = ranked
            .filter(item => item.score > 0 && item.score >= bestScore * 0.6)
            .slice(0, 3)
            .map(item => item.policy);

        const reply = matches.map(policy => {
            return `${policy.title}${policy.category ? ` (${policy.category})` : ''}\n\n${policy.content}`;
        }).join('\n\n---\n\n');

        return res.json({
            success: true,
            reply,
            matched: true,
            sources: matches.map(policy => ({
                id: policy.id,
                title: policy.title,
                category: policy.category,
                updated_at: policy.updated_at
            }))
        });
    });
});

/*
 * SQL - run once in phpMyAdmin (peoplehub_db):
 *
 * CREATE TABLE IF NOT EXISTS hr_policies (
 *     id INT AUTO_INCREMENT PRIMARY KEY,
 *     title VARCHAR(200) NOT NULL,
 *     category VARCHAR(100) DEFAULT 'General',
 *     content TEXT NOT NULL,
 *     status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
 *     created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
 *     updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
 *         ON UPDATE CURRENT_TIMESTAMP,
 *     INDEX idx_hr_policies_status (status),
 *     INDEX idx_hr_policies_category (category)
 * );
 *
 * No sample policy content is inserted. Add your real company policies
 * through phpMyAdmin so the bot only answers from your actual records.
 */


 /*
 * SENTIMENT PULSE API ROUTES
 * Uses the existing PeopleHub schema:
 * sentiment_checkins(id, staff_id, mood_score, mood_label, note, checkin_date, created_at)
 * users(staff_id, department, role, ...)
 * Paste before app.listen(3001, ...).
 */

app.post('/api/sentiment/checkin', (req, res) => {
    const staffId = String(req.body.staff_id || '').trim();
    const moodScore = Number(req.body.mood_score);
    const moodLabel = String(req.body.mood_label || '').trim();
    const labels = {1:'Bad',2:'Not great',3:'Okay',4:'Good',5:'Great'};

    if (!staffId || !Number.isInteger(moodScore) || moodScore < 1 ||
        moodScore > 5 || labels[moodScore] !== moodLabel) {
        return res.status(400).json({success:false,error:'Invalid staff ID or mood selection.'});
    }

    const sql = `
        INSERT INTO sentiment_checkins (staff_id, mood_score, mood_label, checkin_date)
        SELECT u.staff_id, ?, ?, CURDATE()
        FROM users u
        WHERE u.staff_id = ?
        LIMIT 1
    `;

    db.query(sql, [moodScore, moodLabel, staffId], (err, result) => {
        if (err) {
            console.error('Sentiment check-in error:', err);
            return res.status(500).json({success:false,error:err.message});
        }
        if (!result.affectedRows) {
            return res.status(404).json({success:false,error:'Employee account was not found.'});
        }
        return res.status(201).json({success:true,message:'Your check-in has been submitted.'});
    });
});

app.get('/api/sentiment/history/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) return res.status(400).json({ success: false, error: 'Staff ID is required.' });

    const sql = `
        SELECT mood_score, mood_label, checkin_date
        FROM sentiment_checkins
        WHERE staff_id = ?
        ORDER BY checkin_date DESC
        LIMIT 12
    `;
    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('Sentiment history error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }
        res.json({ success: true, history: rows });
    });
});

app.get('/api/hr/sentiment-pulse', async (req, res) => {
    const runQuery = (sql, params = []) => new Promise((resolve, reject) => {
        db.query(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
    });

    try {
        const [currentRows, totalRows, previousRows, trend, departments, deptComparison, distRows, deptHeadcount] =
            await Promise.all([
                runQuery(`
                    SELECT ROUND(AVG(sc.mood_score),2) AS average_mood,
                           COUNT(DISTINCT sc.staff_id) AS participants
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date BETWEEN DATE_SUB(CURDATE(),INTERVAL 6 DAY) AND CURDATE()
                `),
                runQuery(`SELECT COUNT(*) AS total FROM users WHERE LOWER(TRIM(role))='employee'`),
                runQuery(`
                    SELECT ROUND(AVG(sc.mood_score),2) AS average_mood
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 13 DAY)
                      AND sc.checkin_date < DATE_SUB(CURDATE(),INTERVAL 6 DAY)
                `),
                runQuery(`
                    SELECT DATE_FORMAT(DATE_SUB(sc.checkin_date,INTERVAL WEEKDAY(sc.checkin_date) DAY),'%d %b') AS week_label,
                           ROUND(AVG(sc.mood_score),2) AS average_mood,
                           COUNT(*) AS responses
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 41 DAY)
                      AND sc.checkin_date <= CURDATE()
                    GROUP BY YEARWEEK(sc.checkin_date,1),
                             DATE_SUB(sc.checkin_date,INTERVAL WEEKDAY(sc.checkin_date) DAY)
                    ORDER BY YEARWEEK(sc.checkin_date,1)
                `),
                runQuery(`
                    SELECT COALESCE(NULLIF(u.department,''),'Unassigned') AS department,
                           ROUND(AVG(sc.mood_score),2) AS average_mood,
                           COUNT(*) AS responses,
                           COUNT(DISTINCT sc.staff_id) AS participants
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date BETWEEN DATE_SUB(CURDATE(),INTERVAL 6 DAY) AND CURDATE()
                    GROUP BY COALESCE(NULLIF(u.department,''),'Unassigned')
                    ORDER BY department
                `),
                runQuery(`
                    SELECT COALESCE(NULLIF(u.department,''),'Unassigned') AS department,
                           ROUND(AVG(CASE WHEN sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 6 DAY)
                                          THEN sc.mood_score END),2) AS current_mood,
                           ROUND(AVG(CASE WHEN sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 13 DAY)
                                               AND sc.checkin_date < DATE_SUB(CURDATE(),INTERVAL 6 DAY)
                                          THEN sc.mood_score END),2) AS previous_mood
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 13 DAY)
                      AND sc.checkin_date <= CURDATE()
                    GROUP BY COALESCE(NULLIF(u.department,''),'Unassigned')
                    HAVING current_mood IS NOT NULL AND previous_mood IS NOT NULL
                `),
                runQuery(`
                    SELECT sc.mood_score AS score, COUNT(*) AS n
                    FROM sentiment_checkins sc
                    INNER JOIN users u ON u.staff_id=sc.staff_id
                    WHERE LOWER(TRIM(u.role))='employee'
                      AND sc.checkin_date >= DATE_SUB(CURDATE(),INTERVAL 29 DAY)
                    GROUP BY sc.mood_score
                `),
                runQuery(`
                    SELECT COALESCE(NULLIF(department,''),'Unassigned') AS department, COUNT(*) AS headcount
                    FROM users
                    WHERE LOWER(TRIM(role))='employee'
                      AND LOWER(COALESCE(TRIM(employment_status),'active')) <> 'resigned'
                    GROUP BY COALESCE(NULLIF(department,''),'Unassigned')
                `)
            ]);

        const prevByDept = new Map(deptComparison.map(r => [r.department, r.previous_mood == null ? null : Number(r.previous_mood)]));
        const headByDept = new Map(deptHeadcount.map(r => [r.department, Number(r.headcount)]));
        departments.forEach(d => {
            d.headcount = headByDept.get(d.department) || 0;
            d.participation = d.headcount ? Number((Number(d.participants) / d.headcount * 100).toFixed(0)) : null;
            const pm = prevByDept.get(d.department);
            d.change = pm == null || d.average_mood == null ? null : Number((Number(d.average_mood) - pm).toFixed(2));
        });
        const distribution = [5, 4, 3, 2, 1].map(score => ({ score, count: Number((distRows.find(r => Number(r.score) === score) || {}).n || 0) }));
        const rated = departments.filter(d => d.average_mood != null);
        const lowest = rated.length ? rated.reduce((m, d) => Number(d.average_mood) < Number(m.average_mood) ? d : m) : null;

        const current = currentRows[0] || {};
        const total = Number(totalRows[0]?.total || 0);
        const participants = Number(current.participants || 0);
        const currentMood = current.average_mood == null ? null : Number(current.average_mood);
        const previousMood = previousRows[0]?.average_mood == null ? null : Number(previousRows[0].average_mood);
        const declining = deptComparison.filter(row => Number(row.current_mood) < Number(row.previous_mood));

        const insights = [];
        declining.forEach(row => {
            const change = Number(row.previous_mood) - Number(row.current_mood);
            insights.push({
                type:'red',
                title:`${row.department} sentiment has decreased`,
                description:`Average mood decreased by ${change.toFixed(1)} point(s) compared with the previous week. Consider a team check-in.`
            });
        });

        if (total > 0 && participants / total < 0.5) {
            insights.push({
                type:'blue',
                title:'Low overall participation',
                description:`${participants} of ${total} employees submitted a check-in during the last 7 days. Consider sending a reminder.`
            });
        }

        if (currentMood !== null && currentMood >= 4) {
            insights.push({
                type:'green',
                title:'Positive overall employee sentiment',
                description:`The average mood during the last 7 days is ${currentMood.toFixed(1)} out of 5. Continue monitoring employee wellbeing.`
            });
        }

        if (!insights.length) {
            insights.push({
                type:'blue',
                title:'More check-ins are needed',
                description:'There is not enough recent data to identify a reliable sentiment trend.'
            });
        }

        return res.json({
            success:true,
            summary:{
                average_mood:currentMood,
                mood_change:currentMood !== null && previousMood !== null
                    ? Number((currentMood-previousMood).toFixed(2)) : null,
                participation_rate:total > 0 ? Number((participants/total*100).toFixed(1)) : 0,
                declining_teams:declining.length,
                responses_7d: departments.reduce((sum, d) => sum + Number(d.responses || 0), 0),
                headcount: total,
                lowest_department: lowest ? { department: lowest.department, average_mood: Number(lowest.average_mood) } : null
            },
            distribution,
            trend,
            departments,
            insights
        });
    } catch (err) {
        console.error('HR sentiment pulse error:',err);
        return res.status(500).json({
            success:false,
            error:'Unable to load sentiment pulse data.',
            details:err.message
        });
    }
});

// Helper: calculate completed service years as at a date.
function getCompletedServiceYears(joinDate, asAtDate) {
    const joined = new Date(joinDate);
    const asAt = new Date(asAtDate);

    let years = asAt.getFullYear() - joined.getFullYear();
    const anniversaryPassed =
        asAt.getMonth() > joined.getMonth() ||
        (asAt.getMonth() === joined.getMonth() &&
         asAt.getDate() >= joined.getDate());

    if (!anniversaryPassed) years--;
    return Math.max(0, years);
}

// Helper: normalize old and new annual-leave names.
function normalizePolicyLeaveType(value) {
    const type = String(value || '').trim().toLowerCase();

    if (type === 'sick leave' || type === 'medical leave') return 'Medical Leave';
    if (type === 'annual leave' || type === 'earned leave') return 'Annual Leave';

    return null;
}

// Helper: calculate entitlement from the user's policy.
function getLeaveEntitlement(policyType, serviceYears) {
    if (policyType === 'Medical Leave') return 14;

    if (policyType === 'Annual Leave') {
        if (serviceYears >= 5) return 12;
        if (serviceYears >= 2) return 10;
        return 8;
    }

    return 0;
}

// GET all leave records for the HR Leave Report.
app.get('/api/hr/leave-report', (req, res) => {
    const sql = `
        SELECT
            la.id,
            la.staff_id,
            u.name,
            u.department,
            la.leave_type,
            la.start_date,
            la.end_date,
            la.days,
            la.reason,
            la.status,
            la.created_at,
            CASE
                WHEN LOWER(la.status) = 'pending' THEN NULL
                ELSE 'HR'
            END AS approved_by
        FROM leave_applications la
        INNER JOIN users u ON u.staff_id = la.staff_id
        WHERE LOWER(TRIM(u.role)) = 'employee'
        ORDER BY la.created_at DESC, la.id DESC
    `;

    db.query(sql, (err, rows) => {
        if (err) {
            console.error('Leave report error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to load leave report.',
                details: err.message
            });
        }

        return res.json({ success: true, leaves: rows });
    });
});

// GET dynamically calculated current-year balances for each employee.
// No manual used_days updates are required.
app.get('/api/hr/leave-balances', (req, res) => {
    // One result row per employee.
    // Annual Leave: under 2 years = 8 days; 2 to under 5 years = 10 days; 5+ years = 12 days.
    // Medical Leave: 14 days per calendar year.
    // OT is calculated as recorded attendance duration exceeding 9 hours per workday (8 working hours plus a 1-hour break).
const sql = `
        SELECT
            u.staff_id,
            u.name,
            COALESCE(u.department, 'General') AS department,

            CASE
                WHEN TIMESTAMPDIFF(YEAR, DATE(u.created_at), CURDATE()) >= 5 THEN 12
                WHEN TIMESTAMPDIFF(YEAR, DATE(u.created_at), CURDATE()) >= 2 THEN 10
                ELSE 8
            END AS annual_entitlement,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) IN ('annual leave', 'earned leave')
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS annual_taken,

            14 AS medical_entitlement,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) IN ('medical leave', 'sick leave')
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS medical_taken,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) = 'unpaid leave'
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS unpaid_taken,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) = 'hospitalization leave'
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS hospitalization_taken,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) = 'maternity leave'
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS maternity_taken,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) = 'paternity leave'
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS paternity_taken,

            COALESCE((
                SELECT SUM(la.days)
                FROM leave_applications la
                WHERE la.staff_id = u.staff_id
                  AND LOWER(TRIM(la.status)) = 'approved'
                  AND LOWER(TRIM(la.leave_type)) = 'compassionate leave'
                  AND YEAR(la.start_date) = YEAR(CURDATE())
            ), 0) AS compassionate_taken,

            COALESCE((
                SELECT SUM(GREATEST(FLOOR((TIME_TO_SEC(a.clock_out) - 64800) / 3600), 0))
                FROM attendance a
                WHERE a.staff_id = u.staff_id
                  AND YEAR(a.work_date) = YEAR(CURDATE())
            ), 0) AS ot_hours

        FROM users u
        WHERE LOWER(TRIM(u.role)) = 'employee'
        ORDER BY u.staff_id ASC
    `;

    db.query(sql, (err, rows) => {
        if (err) {
            console.error('Leave balances error:', err);
            return res.status(500).json({
                success: false,
                error: 'Unable to calculate leave balances.',
                details: err.sqlMessage || err.message
            });
        }

        const balances = rows.map(row => {
            const annualEntitlement = Number(row.annual_entitlement || 0);
            const annualTaken = Number(row.annual_taken || 0);
            const medicalEntitlement = Number(row.medical_entitlement || 0);
            const medicalTaken = Number(row.medical_taken || 0);

            return {
                ...row,
                annual_entitlement: annualEntitlement,
                annual_taken: annualTaken,
                annual_remaining: Math.max(0, annualEntitlement - annualTaken),
                medical_entitlement: medicalEntitlement,
                medical_taken: medicalTaken,
                medical_remaining: Math.max(0, medicalEntitlement - medicalTaken),
                unpaid_taken: Number(row.unpaid_taken || 0),
                hospitalization_taken: Number(row.hospitalization_taken || 0),
                maternity_taken: Number(row.maternity_taken || 0),
                paternity_taken: Number(row.paternity_taken || 0),
                compassionate_taken: Number(row.compassionate_taken || 0),
                ot_hours: Number(Number(row.ot_hours || 0).toFixed(1))
            };
        });

        return res.json({
            success: true,
            year: new Date().getFullYear(),
            balances
        });
    });
});


// Replace the existing app.put('/api/hr/leaves/:id', ...) route with this version.
// It locks the pending request and checks available entitlement before approving.
function leaveDecisionHandler(req, res) {
    const leaveId = Number(req.params.id);
    // 审批人信息：HR 页面传 decided_by；主管端由 exec-portal 注入 req.decider
    const decider = req.decider || {
        staffId: String((req.body && req.body.decided_by) || '').trim().slice(0, 50) || null,
        role: 'hr',
        label: 'HR',
        note: String((req.body && req.body.note) || '').trim().slice(0, 500) || null
    };
    const status = String(req.body.status || '');

    if (!Number.isInteger(leaveId) || leaveId <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid leave request ID.' });
    }

    if (!['Approved', 'Rejected'].includes(status)) {
        return res.status(400).json({
            success: false,
            error: 'Status must be Approved or Rejected.'
        });
    }

    db.beginTransaction(err => {
        if (err) {
            console.error('Begin leave approval transaction error:', err);
            return res.status(500).json({ success: false, error: 'Unable to process leave decision.' });
        }

        const rollback = (httpCode, message) => {
            return db.rollback(() => res.status(httpCode).json({
                success: false,
                error: message
            }));
        };

        const getRequestSql = `
            SELECT
                la.id, la.staff_id, la.leave_type, la.start_date,
                la.end_date, la.days, la.reason, la.status,
                u.created_at, u.name AS employee_name,
                u.email AS employee_email
            FROM leave_applications la
            INNER JOIN users u ON u.staff_id = la.staff_id
            WHERE la.id = ?
            FOR UPDATE
        `;

        db.query(getRequestSql, [leaveId], (requestErr, rows) => {
            if (requestErr) {
                console.error('Get leave request for approval error:', requestErr);
                return rollback(500, 'Unable to read the leave request.');
            }

            if (!rows.length) return rollback(404, 'Leave request not found.');

            const leave = rows[0];

            if (String(leave.status).toLowerCase() !== 'pending') {
                return rollback(409, 'This leave request has already been processed.');
            }

            const policyType = normalizePolicyLeaveType(leave.leave_type);

            if (status === 'Approved' && policyType) {
                const serviceYears = getCompletedServiceYears(
                    leave.created_at,
                    leave.start_date
                );
                const entitlement = getLeaveEntitlement(policyType, serviceYears);

                const usageSql = `
                    SELECT COALESCE(SUM(days), 0) AS used_days
                    FROM leave_applications
                    WHERE staff_id = ?
                      AND LOWER(status) = 'approved'
                      AND YEAR(start_date) = YEAR(?)
                      AND (
                        (? = 'Medical Leave' AND LOWER(TRIM(leave_type)) IN ('medical leave', 'sick leave'))
                        OR
                        (? = 'Annual Leave' AND LOWER(TRIM(leave_type)) IN ('annual leave', 'earned leave'))
                      )
                `;

                db.query(
                    usageSql,
                    [leave.staff_id, leave.start_date, policyType, policyType],
                    (usageErr, usageRows) => {
                        if (usageErr) {
                            console.error('Check leave balance error:', usageErr);
                            return rollback(500, 'Unable to check the employee leave balance.');
                        }

                        const usedDays = Number(usageRows[0].used_days || 0);
                        const requestedDays = Number(leave.days || 0);
                        const remaining = entitlement - usedDays;

                        if (requestedDays <= 0) {
                            return rollback(400, 'The leave request has an invalid number of days.');
                        }

                        if (requestedDays > remaining) {
                            return rollback(
                                409,
                                `Insufficient ${policyType} balance. Entitlement: ${entitlement} days; already taken: ${usedDays} days; remaining: ${Math.max(0, remaining)} days; requested: ${requestedDays} days.`
                            );
                        }

                        updateLeaveRequestStatus();
                    }
                );
            } else {
                // Rejected requests, and leave types outside this policy, do not deduct these balances.
                updateLeaveRequestStatus();
            }

            function updateLeaveRequestStatus() {
                const auditOn = !!app.locals.leaveAuditReady;
                db.query(
                    auditOn
                        ? `UPDATE leave_applications SET status = ?, approved_by = ?, approved_role = ?, decided_at = NOW(), decision_note = ? WHERE id = ? AND LOWER(status) = 'pending'`
                        : `UPDATE leave_applications SET status = ? WHERE id = ? AND LOWER(status) = 'pending'`,
                    auditOn ? [status, decider.staffId, decider.role, decider.note, leaveId] : [status, leaveId],
                    (updateErr, result) => {
                        if (updateErr) {
                            console.error('Update leave status error:', updateErr);
                            return rollback(500, 'Unable to update leave request status.');
                        }

                        if (!result.affectedRows) {
                            return rollback(409, 'This leave request has already been processed.');
                        }

                        db.commit(commitErr => {
                            if (commitErr) {
                                console.error('Commit leave approval error:', commitErr);
                                return db.rollback(() => res.status(500).json({
                                    success: false,
                                    error: 'Unable to save the leave decision.'
                                }));
                            }

                            // 站内收件箱通知（不弹窗，员工在 Inbox 页面查看）
                            if (app.locals.notify) {
                                app.locals.notify(leave.staff_id, 'leave', `Leave ${status}`,
                                    `Your ${leave.leave_type || 'leave'} request (${leave.days} day(s)) was ${status.toLowerCase()} by ${decider.label || 'HR'}.${decider.note ? ' Note: ' + decider.note : ''}`, 'leave.html');
                            }

                            // Send the employee an email only after the database decision is committed.
                            // Email failure must not undo a successfully saved HR decision.
                            if (!transporter || !leave.employee_email) {
                                console.warn('Leave decision saved, but email was not sent: email service or employee email unavailable.');
                                return res.json({
                                    success: true,
                                    emailSent: false,
                                    message: `Leave ${status.toLowerCase()} successfully, but email notification was not sent.`,
                                    balanceUpdated: status === 'Approved' && !!normalizePolicyLeaveType(leave.leave_type)
                                });
                            }

                            const safeEmployeeName = escapeHtml(leave.employee_name || leave.staff_id);
                            const safeLeaveType = escapeHtml(leave.leave_type || 'Leave');
                            const safeStartDate = escapeHtml(leave.start_date || '-');
                            const safeEndDate = escapeHtml(leave.end_date || '-');
                            const safeDays = escapeHtml(leave.days || 0);
                            const statusColor = status === 'Approved' ? '#16a34a' : '#dc2626';
                            const decisionMessage = status === 'Approved'
                                ? 'Your leave application has been approved. Please take note of your leave dates.'
                                : 'Your leave application has been rejected. Please contact HR if you need further clarification.';

                            transporter.sendMail({
                                from: `"PeopleHub HR" <${emailUser}>`,
                                to: leave.employee_email,
                                subject: `Leave Application ${status} - PeopleHub`,
                                text: `Dear ${leave.employee_name || leave.staff_id},\n\nYour ${leave.leave_type} application from ${leave.start_date} to ${leave.end_date} (${leave.days} day(s)) has been ${status.toLowerCase()}.\n\n${decisionMessage}\n\nRegards,\nPeopleHub HR Team`,
                                html: `
                                    <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1e293b;line-height:1.6;">
                                        <h2 style="color:#4f46e5;">PeopleHub Leave Notification</h2>
                                        <p>Dear ${safeEmployeeName},</p>
                                        <p>Your leave application has been reviewed by ${escapeHtml(decider.label || 'HR')}.</p>
                                        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:18px;">
                                            <p><b>Leave Type:</b> ${safeLeaveType}</p>
                                            <p><b>From:</b> ${safeStartDate}</p>
                                            <p><b>To:</b> ${safeEndDate}</p>
                                            <p><b>Duration:</b> ${safeDays} day(s)</p>
                                            <p><b>Status:</b> <strong style="color:${statusColor};">${status}</strong></p>
                                        </div>
                                        <p>${decisionMessage}</p>
                                        <p>Regards,<br><b>PeopleHub HR Team</b></p>
                                    </div>
                                `
                            }, (mailErr) => {
                                if (mailErr) {
                                    console.error('Leave decision email failed:', mailErr);
                                    return res.json({
                                        success: true,
                                        emailSent: false,
                                        message: `Leave ${status.toLowerCase()} successfully, but email notification failed.`,
                                        balanceUpdated: status === 'Approved' && !!normalizePolicyLeaveType(leave.leave_type)
                                    });
                                }

                                return res.json({
                                    success: true,
                                    emailSent: true,
                                    message: `Leave ${status.toLowerCase()} successfully. Email notification sent to employee.`,
                                    balanceUpdated: status === 'Approved' && !!normalizePolicyLeaveType(leave.leave_type)
                                });
                            });
                        });
                    }
                );
            }
        });
    });
}
app.put('/api/hr/leaves/:id', leaveDecisionHandler);
app.locals.leaveDecision = leaveDecisionHandler;


app.patch('/api/hr/employees/:staffId/employment-status', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const employmentStatus = String(req.body.employment_status || '').trim();

    if (!staffId) {
        return res.status(400).json({
            success: false,
            message: 'Staff ID is required.'
        });
    }

    if (!['Active', 'Resigned'].includes(employmentStatus)) {
        return res.status(400).json({
            success: false,
            message: 'Employment status must be Active or Resigned.'
        });
    }

    const sql = employmentStatus === 'Resigned'
        ? `UPDATE users
           SET employment_status = 'Resigned',
               resignation_date = COALESCE(resignation_date, CURDATE())
           WHERE staff_id = ? AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')`
        : `UPDATE users
           SET employment_status = 'Active',
               resignation_date = NULL,
               resignation_reason = NULL
           WHERE staff_id = ? AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')`;

    db.query(sql, [staffId], (err, result) => {
        if (err) {
            console.error('Update employment status error:', err);
            return res.status(500).json({
                success: false,
                message: 'Failed to update employment status.',
                error: err.message
            });
        }

        // affectedRows may be 0 when the requested value is already saved.
        if (result.affectedRows === 0) {
            return db.query(
                `SELECT staff_id FROM users
                 WHERE staff_id = ? AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')
                 LIMIT 1`,
                [staffId],
                (checkErr, rows) => {
                    if (checkErr) {
                        return res.status(500).json({
                            success: false,
                            message: 'Unable to verify employee record.'
                        });
                    }

                    if (rows.length === 0) {
                        return res.status(404).json({
                            success: false,
                            message: 'Employee not found.'
                        });
                    }

                    return res.json({
                        success: true,
                        message: `Employee status is already ${employmentStatus}.`,
                        employment_status: employmentStatus
                    });
                }
            );
        }

        return res.json({
            success: true,
            message: employmentStatus === 'Resigned'
                ? 'Employee archived as resigned. HR records were retained.'
                : 'Employee restored to active status.',
            employment_status: employmentStatus
        });
    });
});

// Archive an employee instead of permanently deleting the users row.
// This keeps attendance, leave, payslip and performance records linked.
app.delete('/api/hr/employees/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({
            success: false,
            message: 'Staff ID is required.'
        });
    }

    const sql = `
        UPDATE users
        SET employment_status = 'Resigned',
            resignation_date = COALESCE(resignation_date, CURDATE())
        WHERE staff_id = ?
          AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')
    `;

    db.query(sql, [staffId], (err, result) => {
        if (err) {
            console.error('Archive employee error:', err);
            return res.status(500).json({
                success: false,
                message: 'Failed to archive employee.',
                error: err.sqlMessage || err.message
            });
        }

        if (result.affectedRows === 0) {
            return db.query(
                `SELECT staff_id, employment_status
                 FROM users
                 WHERE staff_id = ?
                   AND LOWER(TRIM(role)) IN ('employee','executive','director','hr')
                 LIMIT 1`,
                [staffId],
                (checkErr, rows) => {
                    if (checkErr) {
                        console.error('Verify archived employee error:', checkErr);
                        return res.status(500).json({
                            success: false,
                            message: 'Unable to verify employee record.'
                        });
                    }

                    if (!rows.length) {
                        return res.status(404).json({
                            success: false,
                            message: 'Employee not found.'
                        });
                    }

                    return res.json({
                        success: true,
                        message: 'Employee is already archived. Historical HR records were retained.',
                        employment_status: rows[0].employment_status
                    });
                }
            );
        }

        return res.json({
            success: true,
            message: 'Employee archived successfully. Attendance, leave, payslip and performance records were retained.',
            employment_status: 'Resigned'
        });
    });
});



// ============================================================
// POSITION-BASED PERFORMANCE & TRAINING APIs
// KPI names, weights, max scores and career path are stored in
// the database. No position/KPI values are hardcoded in HTML.
// ============================================================

// Employee: load their KPI template based on the current users.position.
// The latest evaluation period is selected from saved KPI scores.
app.get('/api/performance/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) {
        return res.status(400).json({ success: false, error: 'Staff ID is required.' });
    }

    const employeeSql = `
        SELECT staff_id, name, department, position
        FROM users
        WHERE staff_id = ?
        LIMIT 1
    `;

    db.query(employeeSql, [staffId], (employeeErr, employeeRows) => {
        if (employeeErr) {
            console.error('[GET performance] Employee query error:', employeeErr);
            return res.status(500).json({ success: false, error: 'Unable to load employee information.' });
        }
        if (!employeeRows.length) {
            return res.status(404).json({ success: false, error: 'Employee not found.' });
        }

        const employee = employeeRows[0];
        const position = String(employee.position || '').trim();
        if (!position) {
            return res.json({
                success: true,
                staff_id: staffId,
                position: null,
                period: null,
                overall_score: null,
                kpis: [],
                career_path: [],
                tips: []
            });
        }

        const kpiSql = `
            SELECT
                t.id AS template_id,
                t.kpi_name AS name,
                t.description,
                t.weight,
                t.max_score,
                t.development_action,
                s.score,
                s.period,
                s.comments
            FROM position_kpi_templates t
            LEFT JOIN employee_kpi_scores s
                ON s.template_id = t.id
                AND s.staff_id = ?
                AND s.period = (
                    SELECT MAX(s2.period)
                    FROM employee_kpi_scores s2
                    WHERE s2.staff_id = ?
                      AND s2.template_id IN (
                          SELECT t2.id
                          FROM position_kpi_templates t2
                          WHERE LOWER(TRIM(t2.position)) = LOWER(TRIM(?))
                            AND t2.is_active = 1
                      )
                )
            WHERE LOWER(TRIM(t.position)) = LOWER(TRIM(?))
              AND t.is_active = 1
            ORDER BY t.display_order ASC, t.id ASC
        `;

        db.query(kpiSql, [staffId, staffId, position, position], (kpiErr, kpiRows) => {
            if (kpiErr) {
                console.error('[GET performance] KPI query error:', kpiErr);
                return res.status(500).json({
                    success: false,
                    error: 'Unable to load position KPI template. Run the performance database SQL first.',
                    details: kpiErr.sqlMessage || kpiErr.message
                });
            }

            const periods = kpiRows.map(row => row.period).filter(Boolean).sort();
            const period = periods.length ? periods[periods.length - 1] : null;
            const kpis = kpiRows.map(row => ({
                template_id: row.template_id,
                name: row.name,
                description: row.description,
                weight: Number(row.weight || 0),
                max_score: Number(row.max_score || 100),
                score: row.score === null ? 0 : Number(row.score),
                development_action: row.development_action || '',
                comments: row.comments || ''
            }));

            const totalWeight = kpis.reduce((sum, item) => sum + item.weight, 0);
            const overallScore = totalWeight > 0
                ? kpis.reduce((sum, item) => {
                    const ratio = item.max_score > 0
                        ? Math.max(0, Math.min(item.score / item.max_score, 1))
                        : 0;
                    return sum + ratio * 100 * item.weight;
                }, 0) / totalWeight
                : null;

            const careerSql = `
                SELECT position, sequence_no, target_years, description
                FROM position_career_paths
                WHERE LOWER(TRIM(base_position)) = LOWER(TRIM(?))
                  AND is_active = 1
                ORDER BY sequence_no ASC, id ASC
            `;

            db.query(careerSql, [position], (careerErr, careerRows) => {
                if (careerErr) {
                    console.error('[GET performance] Career path query error:', careerErr);
                    return res.status(500).json({
                        success: false,
                        error: 'Unable to load career path.',
                        details: careerErr.sqlMessage || careerErr.message
                    });
                }

                const careerPath = careerRows.map((row, index) => ({
                    position: row.position,
                    period: row.target_years ? `Target: ${row.target_years} year(s)` : '',
                    is_current: index === 0 && String(row.position).toLowerCase() === position.toLowerCase(),
                    description: row.description || ''
                }));

                const tips = kpis
                    .filter(item => item.development_action)
                    .sort((a, b) => {
                        const aPct = a.max_score ? a.score / a.max_score : 0;
                        const bPct = b.max_score ? b.score / b.max_score : 0;
                        return aPct - bPct;
                    })
                    .slice(0, 3)
                    .map(item => ({
                        title: item.name,
                        description: item.development_action
                    }));

                return res.json({
                    success: true,
                    staff_id: employee.staff_id,
                    name: employee.name,
                    department: employee.department,
                    position,
                    period,
                    overall_score: overallScore === null ? null : Number(overallScore.toFixed(2)),
                    kpis,
                    career_path: careerPath,
                    tips
                });
            });
        });
    });
});

// HR: list KPI templates. Optional ?position=Software%20Engineer filter.
app.get('/api/hr/kpi-templates', (req, res) => {
    const position = String(req.query.position || '').trim();
    let sql = `
        SELECT id, position, kpi_name, description, weight, max_score,
               development_action, display_order, is_active, created_at
        FROM position_kpi_templates
    `;
    const params = [];
    if (position) {
        sql += ` WHERE LOWER(TRIM(position)) = LOWER(TRIM(?))`;
        params.push(position);
    }
    sql += ` ORDER BY position ASC, display_order ASC, id ASC`;

    db.query(sql, params, (err, rows) => {
        if (err) {
            console.error('[GET KPI templates] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to load KPI templates.', details: err.sqlMessage || err.message });
        }
        return res.json({ success: true, templates: rows });
    });
});

// HR: create a KPI template for a particular position.
app.post('/api/hr/kpi-templates', (req, res) => {
    const position = String(req.body.position || '').trim();
    const kpiName = String(req.body.kpi_name || '').trim();
    const description = String(req.body.description || '').trim();
    const weight = Number(req.body.weight);
    const maxScore = Number(req.body.max_score || 100);
    const developmentAction = String(req.body.development_action || '').trim();
    const displayOrder = Number(req.body.display_order || 0);

    if (!position || !kpiName || !Number.isFinite(weight) || weight <= 0 || weight > 100 ||
        !Number.isFinite(maxScore) || maxScore <= 0) {
        return res.status(400).json({
            success: false,
            error: 'Position, KPI name, weight (1-100) and a positive maximum score are required.'
        });
    }

    const sql = `
        INSERT INTO position_kpi_templates
            (position, kpi_name, description, weight, max_score, development_action, display_order)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    db.query(sql, [position, kpiName, description || null, weight, maxScore, developmentAction || null, displayOrder],
        (err, result) => {
            if (err) {
                console.error('[POST KPI template] Error:', err);
                return res.status(500).json({ success: false, error: 'Unable to create KPI template.', details: err.sqlMessage || err.message });
            }
            return res.status(201).json({ success: true, message: 'KPI template created.', id: result.insertId });
        });
});

// HR: update a KPI template.
app.put('/api/hr/kpi-templates/:id', (req, res) => {
    const id = Number(req.params.id);
    const { position, kpi_name, description, weight, max_score, development_action, display_order, is_active } = req.body;

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid KPI template ID.' });
    }

    const fields = [];
    const values = [];
    const allowed = {
        position: value => String(value).trim(),
        kpi_name: value => String(value).trim(),
        description: value => value === null ? null : String(value),
        weight: value => Number(value),
        max_score: value => Number(value),
        development_action: value => value === null ? null : String(value),
        display_order: value => Number(value),
        is_active: value => Number(value) ? 1 : 0
    };
    const body = { position, kpi_name, description, weight, max_score, development_action, display_order, is_active };

    Object.entries(body).forEach(([key, value]) => {
        if (value !== undefined && allowed[key]) {
            fields.push(`${key} = ?`);
            values.push(allowed[key](value));
        }
    });

    if (!fields.length) {
        return res.status(400).json({ success: false, error: 'No fields supplied to update.' });
    }
    if (body.weight !== undefined && (!Number.isFinite(Number(body.weight)) || Number(body.weight) <= 0 || Number(body.weight) > 100)) {
        return res.status(400).json({ success: false, error: 'Weight must be between 1 and 100.' });
    }
    if (body.max_score !== undefined && (!Number.isFinite(Number(body.max_score)) || Number(body.max_score) <= 0)) {
        return res.status(400).json({ success: false, error: 'Maximum score must be greater than zero.' });
    }

    values.push(id);
    db.query(`UPDATE position_kpi_templates SET ${fields.join(', ')} WHERE id = ?`, values, (err, result) => {
        if (err) {
            console.error('[PUT KPI template] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to update KPI template.', details: err.sqlMessage || err.message });
        }
        if (!result.affectedRows) {
            return res.status(404).json({ success: false, error: 'KPI template not found.' });
        }
        return res.json({ success: true, message: 'KPI template updated.' });
    });
});

// HR: save an employee's score for one KPI and evaluation period.
app.post('/api/hr/performance/scores', (req, res) => {
    const staffId = String(req.body.staff_id || '').trim();
    const templateId = Number(req.body.template_id);
    const period = String(req.body.period || '').trim();
    const score = Number(req.body.score);
    const comments = String(req.body.comments || '').trim();
    const evaluatedBy = String(req.body.evaluated_by || '').trim();

    if (!staffId || !Number.isInteger(templateId) || templateId <= 0 || !period ||
        !Number.isFinite(score) || score < 0) {
        return res.status(400).json({ success: false, error: 'Staff ID, KPI template, period and a non-negative score are required.' });
    }

    const validateSql = `
        SELECT t.max_score
        FROM users u
        INNER JOIN position_kpi_templates t
            ON LOWER(TRIM(t.position)) = LOWER(TRIM(u.position))
        WHERE u.staff_id = ? AND t.id = ? AND t.is_active = 1
        LIMIT 1
    `;
    db.query(validateSql, [staffId, templateId], (validateErr, rows) => {
        if (validateErr) {
            console.error('[POST performance score] Validation error:', validateErr);
            return res.status(500).json({ success: false, error: 'Unable to validate KPI assignment.', details: validateErr.sqlMessage || validateErr.message });
        }
        if (!rows.length) {
            return res.status(400).json({ success: false, error: 'This KPI template is not assigned to the employee position.' });
        }
        if (score > Number(rows[0].max_score)) {
            return res.status(400).json({ success: false, error: `Score cannot exceed ${rows[0].max_score}.` });
        }

        const saveSql = `
            INSERT INTO employee_kpi_scores
                (staff_id, template_id, period, score, comments, evaluated_by)
            VALUES (?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                score = VALUES(score),
                comments = VALUES(comments),
                evaluated_by = VALUES(evaluated_by),
                evaluated_at = CURRENT_TIMESTAMP
        `;
        db.query(saveSql, [staffId, templateId, period, score, comments || null, evaluatedBy || null], (saveErr, result) => {
            if (saveErr) {
                console.error('[POST performance score] Save error:', saveErr);
                return res.status(500).json({ success: false, error: 'Unable to save performance score.', details: saveErr.sqlMessage || saveErr.message });
            }
            return res.json({ success: true, message: 'Performance score saved.' });
        });
    });
});

// Employee: list their training and certification records.
app.get('/api/trainings/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) {
        return res.status(400).json({ success: false, error: 'Staff ID is required.' });
    }

    const sql = `
        SELECT id, title, provider, status, points,
               completion_date, description, certificate_path, created_at
        FROM employee_trainings
        WHERE staff_id = ?
        ORDER BY COALESCE(completion_date, DATE(created_at)) DESC, id DESC
    `;
    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('[GET trainings] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to load training records.', details: err.sqlMessage || err.message });
        }
        return res.json(rows);
    });
});

// HR: add an employee training record.
app.post('/api/hr/trainings', (req, res) => {
    const staffId = String(req.body.staff_id || '').trim();
    const title = String(req.body.title || '').trim();
    const provider = String(req.body.provider || '').trim();
    const status = String(req.body.status || 'In Progress').trim();
    const points = Number(req.body.points || 0);
    const completionDate = req.body.completion_date || null;

    if (!staffId || !title || !['Completed', 'In Progress'].includes(status) ||
        !Number.isFinite(points) || points < 0) {
        return res.status(400).json({ success: false, error: 'Staff ID, training title, valid status and non-negative points are required.' });
    }

    const sql = `
        INSERT INTO employee_trainings
            (staff_id, title, provider, status, points, completion_date)
        SELECT staff_id, ?, ?, ?, ?, ?
        FROM users
        WHERE staff_id = ?
        LIMIT 1
    `;
    db.query(sql, [title, provider || null, status, points, completionDate, staffId], (err, result) => {
        if (err) {
            console.error('[POST training] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to save training record.', details: err.sqlMessage || err.message });
        }
        if (!result.affectedRows) {
            return res.status(404).json({ success: false, error: 'Employee not found.' });
        }
        return res.status(201).json({ success: true, message: 'Training record added.', id: result.insertId });
    });
});




// ============================================================
// EMPLOYEE SELF-ASSESSMENT
// Employee ratings are stored separately from official HR scores.
// They do not modify employee_kpi_scores or the official overall score.
// ============================================================

app.get('/api/self-assessments/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) return res.status(400).json({ success: false, error: 'Staff ID is required.' });

    const sql = `
        SELECT a.id, a.staff_id, a.template_id, a.period,
               a.self_rating, a.employee_comments, a.submitted_at,
               t.kpi_name AS kpi_name
        FROM employee_self_assessments a
        INNER JOIN position_kpi_templates t ON t.id = a.template_id
        WHERE a.staff_id = ?
        ORDER BY a.period DESC, t.display_order ASC, a.id DESC
    `;
    db.query(sql, [staffId], (err, rows) => {
        if (err) {
            console.error('[GET self-assessments] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to load self-assessment.', details: err.sqlMessage || err.message });
        }
        return res.json({ success: true, assessments: rows });
    });
});

app.post('/api/self-assessments/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const period = String(req.body.period || '').trim();
    const assessments = Array.isArray(req.body.assessments) ? req.body.assessments : [];

    if (!staffId || !period || !assessments.length) {
        return res.status(400).json({ success: false, error: 'Staff ID, evaluation period and KPI ratings are required.' });
    }
    if (period.length > 30 || assessments.length > 100) {
        return res.status(400).json({ success: false, error: 'Invalid evaluation period or too many KPI items.' });
    }

    db.query('SELECT staff_id, position FROM users WHERE staff_id = ? LIMIT 1', [staffId], (userErr, users) => {
        if (userErr) return res.status(500).json({ success: false, error: 'Unable to verify employee.' });
        if (!users.length) return res.status(404).json({ success: false, error: 'Employee not found.' });

        const position = String(users[0].position || '').trim();
        const ids = assessments.map(item => Number(item.template_id));
        if (ids.some(id => !Number.isInteger(id) || id <= 0)) {
            return res.status(400).json({ success: false, error: 'Invalid KPI template ID.' });
        }

        const placeholders = ids.map(() => '?').join(',');
        const verifySql = `
            SELECT id FROM position_kpi_templates
            WHERE id IN (${placeholders})
              AND LOWER(TRIM(position)) = LOWER(TRIM(?))
              AND is_active = 1
        `;
        db.query(verifySql, [...ids, position], (verifyErr, templates) => {
            if (verifyErr) return res.status(500).json({ success: false, error: 'Unable to verify KPI templates.' });
            if (templates.length !== new Set(ids).size) {
                return res.status(400).json({ success: false, error: 'One or more KPIs do not belong to your current position.' });
            }

            const values = [];
            for (const item of assessments) {
                const rating = Number(item.self_rating);
                const comments = String(item.employee_comments || '').trim();
                if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comments.length > 2000) {
                    return res.status(400).json({ success: false, error: 'Each KPI must have a rating from 1 to 5. Comments must be 2,000 characters or fewer.' });
                }
                values.push([staffId, Number(item.template_id), period, rating, comments || null]);
            }

            const insertSql = `
                INSERT INTO employee_self_assessments
                    (staff_id, template_id, period, self_rating, employee_comments)
                VALUES ?
                ON DUPLICATE KEY UPDATE
                    self_rating = VALUES(self_rating),
                    employee_comments = VALUES(employee_comments),
                    submitted_at = CURRENT_TIMESTAMP
            `;
            db.query(insertSql, [values], (saveErr) => {
                if (saveErr) {
                    console.error('[POST self-assessment] Error:', saveErr);
                    return res.status(500).json({ success: false, error: 'Unable to save self-assessment.', details: saveErr.sqlMessage || saveErr.message });
                }
                return res.json({ success: true, message: 'Self-assessment submitted to HR / manager.' });
            });
        });
    });
});

// Employee: upload training details and optional certificate attachment.
app.post('/api/trainings/:staffId/upload', trainingCertificateUpload.single('certificate'), (req, res) => {
    const staffId = String(req.params.staffId || '').trim();
    const title = String(req.body.title || '').trim();
    const provider = String(req.body.provider || '').trim();
    const status = String(req.body.status || 'Completed').trim();
    const completionDate = req.body.completion_date || null;
    const description = String(req.body.description || '').trim();
    const certificatePath = req.file
        ? `/uploads/training-certificates/${req.file.filename}`
        : null;

    if (!staffId || !title || !['Completed', 'In Progress'].includes(status) ||
        title.length > 200 || provider.length > 150 || description.length > 3000) {
        return res.status(400).json({ success: false, error: 'Please provide valid training details.' });
    }

    const sql = `
        INSERT INTO employee_trainings
            (staff_id, title, provider, status, points, completion_date, description, certificate_path)
        SELECT staff_id, ?, ?, ?, 0, ?, ?, ?
        FROM users
        WHERE staff_id = ?
        LIMIT 1
    `;
    db.query(sql, [title, provider || null, status, completionDate || null, description || null, certificatePath, staffId], (err, result) => {
        if (err) {
            console.error('[POST training upload] Error:', err);
            return res.status(500).json({ success: false, error: 'Unable to save training record.', details: err.sqlMessage || err.message });
        }
        if (!result.affectedRows) return res.status(404).json({ success: false, error: 'Employee not found.' });
        return res.status(201).json({ success: true, message: 'Training record submitted.', id: result.insertId, certificate_path: certificatePath });
    });
});



// ==========================================
// HR PAYROLL AND PAYSLIP API
// ==========================================
// Basic payroll record management.
// Gross Salary = Basic Salary + Allowances + Overtime
// Net Salary = Gross Salary - Deductions - EPF - SOCSO - EIS - PCB
// EPF/SOCSO/EIS/PCB can be typed by HR, or filled in automatically (send auto_statutory: true, or use the
// "Auto-calculate" button). The automatic values are an estimate; see hr-ops.js for the rules used.

function calculatePayrollAmounts(data) {
    const fields = ['basic_salary', 'allowances', 'overtime', 'deductions', 'epf', 'socso', 'eis', 'pcb'];
    const amounts = {};
    if (data.auto_statutory === true || data.auto_statutory === 'true') {
        const g = (Number(data.basic_salary) || 0) + (Number(data.allowances) || 0) + (Number(data.overtime) || 0);
        const est = estimateStatutory(g);
        data = { ...data, epf: est.epf, socso: est.socso, eis: est.eis, pcb: est.pcb };
    }

    for (const field of fields) {
        const value = data[field] === undefined || data[field] === null || data[field] === ''
            ? 0
            : Number(data[field]);

        if (!Number.isFinite(value) || value < 0) {
            return { error: `Invalid amount for ${field.replace(/_/g, ' ')}.` };
        }

        amounts[field] = Number(value.toFixed(2));
    }

    const gross_salary = Number((
        amounts.basic_salary + amounts.allowances + amounts.overtime
    ).toFixed(2));

    const net_salary = Number((
        gross_salary - amounts.deductions - amounts.epf - amounts.socso - amounts.eis - amounts.pcb
    ).toFixed(2));

    if (net_salary < 0) {
        return { error: 'Total deductions cannot be higher than gross salary.' };
    }

    return { ...amounts, gross_salary, net_salary };
}

function validatePayrollMonth(value) {
    const month = String(value || '').trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
    return `${month}-01`;
}

// HR: Get all payroll records.
app.get('/api/hr/payroll', (req, res) => {
    const sql = `
        SELECT
            p.*,
            u.name AS employee_name,
            u.department,
            u.position
        FROM payroll_records p
        INNER JOIN users u ON u.staff_id = p.staff_id
        ORDER BY p.pay_month DESC, u.name ASC
    `;

    db.query(sql, (err, results) => {
        if (err) {
            console.error('[GET /api/hr/payroll] Error:', err);
            return res.status(500).json({
                success: false,
                message: 'Unable to load payroll records.',
                details: err.sqlMessage || err.message
            });
        }

        return res.json({ success: true, records: results });
    });
});

// HR: Create a payroll record.
app.post('/api/hr/payroll', (req, res) => {
    const data = req.body || {};
    const staffId = String(data.staff_id || '').trim();
    const payMonth = validatePayrollMonth(data.pay_month);
    const amounts = calculatePayrollAmounts(data);

    if (!staffId || !payMonth) {
        return res.status(400).json({
            success: false,
            message: 'Please select an employee and a valid payroll month.'
        });
    }

    if (amounts.error) {
        return res.status(400).json({ success: false, message: amounts.error });
    }

    const status = data.status === 'Paid' ? 'Paid' : 'Draft';
    const remarks = String(data.remarks || '').trim();

    if (remarks.length > 2000) {
        return res.status(400).json({ success: false, message: 'Remarks must be 2,000 characters or fewer.' });
    }

    const sql = `
        INSERT INTO payroll_records (
            staff_id, pay_month, basic_salary, allowances, overtime,
            deductions, epf, socso, eis, pcb, gross_salary, net_salary, status, remarks
        )
        SELECT
            u.staff_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM users u
        WHERE u.staff_id = ?
          AND LOWER(TRIM(u.role)) IN ('employee', 'executive')
        LIMIT 1
    `;

    const values = [
        payMonth,
        amounts.basic_salary,
        amounts.allowances,
        amounts.overtime,
        amounts.deductions,
        amounts.epf,
        amounts.socso,
        amounts.eis,
        amounts.pcb,
        amounts.gross_salary,
        amounts.net_salary,
        status,
        remarks || null,
        staffId
    ];

    db.query(sql, values, (err, result) => {
        if (err) {
            console.error('[POST /api/hr/payroll] Error:', err);

            if (err.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({
                    success: false,
                    message: 'A payroll record already exists for this employee and month.'
                });
            }

            return res.status(500).json({
                success: false,
                message: 'Unable to create payroll record.',
                details: err.sqlMessage || err.message
            });
        }

        if (!result.affectedRows) {
            return res.status(404).json({ success: false, message: 'Employee not found.' });
        }

        return res.status(201).json({
            success: true,
            id: result.insertId,
            message: 'Payroll record created successfully.'
        });
    });
});

// HR: Update a payroll record.
app.put('/api/hr/payroll/:id', (req, res) => {
    const recordId = Number(req.params.id);
    const data = req.body || {};
    const staffId = String(data.staff_id || '').trim();
    const payMonth = validatePayrollMonth(data.pay_month);
    const amounts = calculatePayrollAmounts(data);

    if (!Number.isInteger(recordId) || recordId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid payroll record ID.' });
    }

    if (!staffId || !payMonth) {
        return res.status(400).json({
            success: false,
            message: 'Please select an employee and a valid payroll month.'
        });
    }

    if (amounts.error) {
        return res.status(400).json({ success: false, message: amounts.error });
    }

    const status = data.status === 'Paid' ? 'Paid' : 'Draft';
    const remarks = String(data.remarks || '').trim();

    if (remarks.length > 2000) {
        return res.status(400).json({ success: false, message: 'Remarks must be 2,000 characters or fewer.' });
    }

    const sql = `
        UPDATE payroll_records p
        INNER JOIN users u ON u.staff_id = ?
        SET
            p.staff_id = u.staff_id,
            p.pay_month = ?,
            p.basic_salary = ?,
            p.allowances = ?,
            p.overtime = ?,
            p.deductions = ?,
            p.epf = ?,
            p.socso = ?,
            p.eis = ?,
            p.pcb = ?,
            p.gross_salary = ?,
            p.net_salary = ?,
            p.status = ?,
            p.remarks = ?
        WHERE p.id = ?
          AND LOWER(TRIM(u.role)) IN ('employee', 'executive')
    `;

    const values = [
        staffId,
        payMonth,
        amounts.basic_salary,
        amounts.allowances,
        amounts.overtime,
        amounts.deductions,
        amounts.epf,
        amounts.socso,
        amounts.eis,
        amounts.pcb,
        amounts.gross_salary,
        amounts.net_salary,
        status,
        remarks || null,
        recordId
    ];

    db.query(sql, values, (err, result) => {
        if (err) {
            console.error('[PUT /api/hr/payroll/:id] Error:', err);

            if (err.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({
                    success: false,
                    message: 'This employee already has a payroll record for that month.'
                });
            }

            return res.status(500).json({
                success: false,
                message: 'Unable to update payroll record.',
                details: err.sqlMessage || err.message
            });
        }

        if (!result.affectedRows) {
            return res.status(404).json({
                success: false,
                message: 'Payroll record or employee not found, or no changes were made.'
            });
        }

        return res.json({ success: true, message: 'Payroll record updated successfully.' });
    });
});

// HR: Delete a payroll record.
app.delete('/api/hr/payroll/:id', (req, res) => {
    const recordId = Number(req.params.id);

    if (!Number.isInteger(recordId) || recordId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid payroll record ID.' });
    }

    db.query('DELETE FROM payroll_records WHERE id = ?', [recordId], (err, result) => {
        if (err) {
            console.error('[DELETE /api/hr/payroll/:id] Error:', err);
            return res.status(500).json({
                success: false,
                message: 'Unable to delete payroll record.',
                details: err.sqlMessage || err.message
            });
        }

        if (!result.affectedRows) {
            return res.status(404).json({ success: false, message: 'Payroll record not found.' });
        }

        return res.json({ success: true, message: 'Payroll record deleted successfully.' });
    });
});



// ==========================================
// EMPLOYEE PAYSLIPS API
// ==========================================
// Returns payroll records for one employee from the same payroll_records
// table used by the HR Payroll module.
// Only records marked as Paid are visible in the Employee Portal.
app.get('/api/payslips/:staffId', (req, res) => {
    const staffId = String(req.params.staffId || '').trim();

    if (!staffId) {
        return res.status(400).json({
            success: false,
            message: 'Staff ID is required.'
        });
    }

    const sql = `
        SELECT
            p.id,
            p.staff_id,
            u.name AS employee_name,
            p.pay_month,
            p.basic_salary,
            p.allowances,
            p.overtime,
            p.deductions,
            p.epf,
            p.socso,
            p.eis,
            p.pcb,
            p.gross_salary,
            p.net_salary,
            p.status,
            p.remarks
        FROM payroll_records p
        INNER JOIN users u ON u.staff_id = p.staff_id
        WHERE p.staff_id = ?
          AND LOWER(TRIM(u.role)) IN ('employee', 'staff', 'executive')
          AND LOWER(TRIM(p.status)) = 'paid'
        ORDER BY p.pay_month DESC, p.id DESC
    `;

    db.query(sql, [staffId], (err, records) => {
        if (err) {
            console.error('[GET /api/payslips/:staffId] Error:', err);
            return res.status(500).json({
                success: false,
                message: 'Unable to load employee payslips.',
                details: err.sqlMessage || err.message
            });
        }

        return res.json({
            success: true,
            records
        });
    });
});

app.get('/api/health', (req, res) => {
    db.query('SELECT 1 AS database_ok', (err) => {
        if (err) {
            return res.status(503).json({ success: false, database: 'disconnected', error: err.message });
        }
        return res.json({ success: true, database: 'connected', message: 'PeopleHub API is running.' });
    });
});

// KPI v2 / Turnover insights / Settings (see hr-insights.js, risk-engine.js)
require('./hr-insights')(app, db);
execPortal(app, db);
require('./core-features')(app, db);
app.locals.mailer = () => transporter;
app.locals.emailUser = emailUser;
app.locals.calcHours = calculateNetWorkingHours;
hrWorkflows(app, db);
require('./hr-ops')(app, db);     // statutory estimate, daily backup, old-notification migration

app.listen(3001, () => {

    console.log('🚀 Backend server running at http://localhost:3001');
    console.log('👉 Recruitment page: http://localhost:3001/apply.html');
    console.log('👉 HR dashboard: http://localhost:3001/hr-profile.html');

});
