// 把这一段粘贴到 server.js 里，放在 app.get('/api/hr/sentiment-pulse', ...) 的上面。
// 员工端 sentiment.html 用它读取"自己的"打卡记录（旧版 /api/sentiment/:staffId 在你的 server.js 里不存在）。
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
