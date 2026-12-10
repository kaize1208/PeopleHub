// PeopleHub 离职风险引擎（纯函数，不碰数据库，方便单独测试）。
// 综合风险 = 模型分数(Decision Tree) 与 行为信号分数(真实考勤/请假/情绪/KPI/年资) 的加权。

const DEFAULTS = {
    high: 60,            // >= high  => High
    medium: 30,          // >= medium => Medium
    modelWeight: 0.5,    // 综合分数里模型的占比（有模型分数时）
    kpiBenchmark: 80
};

// 7 个行为因素的满分（合计 100）。HR 可在 Turnover 页调整，存在 app_settings（w_xxx）。
const FACTOR_KEYS = ['sentiment', 'attendance', 'overtime', 'leave', 'kpi', 'tenure', 'oneonone'];
const DEFAULT_WEIGHTS = { sentiment: 20, attendance: 15, overtime: 15, leave: 10, kpi: 20, tenure: 10, oneonone: 10 };   // 合计 100
// 各因素内部公式是按这些满分写的；HR 设定的满分只是等比例缩放
const BASE_MAX = { sentiment: 25, attendance: 20, overtime: 15, leave: 10, kpi: 20, tenure: 10, oneonone: 10 };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = v => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));

/**
 * signals = {
 *   att:   { days, late, avgHours, longDays }      近 90 天考勤（longDays = 单日工时 > 9h 的天数）
 *   leave: { days90, days90prev, medicalDays90 }   近 90 天 / 之前 90 天已批准请假天数
 *   mood:  { count, avgRecent, avgPrev, lowCount } 近期情绪打卡（1-5）
 *   kpi:   { latest, previous }                    加权 KPI 总分（0-100）
 *   tenureYears
 * }
 * 每个因素最多贡献 max 分，合计 100。没有数据的因素不扣分，只会降低 confidence。
 */
function behaviorRisk(signals, cfg = {}) {
    const c = { ...DEFAULTS, ...cfg };
    const W = { ...DEFAULT_WEIGHTS, ...(cfg.weights || {}) };
    const factors = [];
    let known = 0;
    // 各因素内部先按默认满分计算，再按 HR 设定的满分等比例缩放
    const add = (key, label, points, max, detail) => {
        const mx = Number(W[key]), dm = BASE_MAX[key];
        const scaled = dm ? points * mx / dm : points;
        factors.push({ key, label, points: Math.round(scaled * 10) / 10, max: mx, detail });
    };

    // 1. 情绪 (max 25)：均分低、持续下滑、多次低分
    const m = signals.mood || {};
    if (num(m.count) >= 2) {
        known++;
        let p = 0;
        const avg = num(m.avgRecent);
        if (avg !== null) p += clamp((3.5 - avg) / 2.5, 0, 1) * 15;            // 3.5 分以下开始加分，1 分封顶
        const prev = num(m.avgPrev);
        if (avg !== null && prev !== null && prev - avg >= 0.5) p += clamp((prev - avg) / 2, 0, 1) * 6; // 明显下滑
        p += clamp(num(m.lowCount) || 0, 0, 4) / 4 * 4;                        // 低分(<=2)次数
        const parts = [`avg mood ${avg === null ? '-' : avg.toFixed(1)}/5`];
        if (prev !== null && avg !== null && prev - avg >= 0.5) parts.push(`down ${(prev - avg).toFixed(1)} vs earlier`);
        if (m.lowCount) parts.push(`${m.lowCount} low check-in(s)`);
        add('sentiment', 'Mood / sentiment', Math.min(p, 25), 25, parts.join(', '));
    } else add('sentiment', 'Mood / sentiment', 0, 25, 'Not enough check-ins');

    // 2. 出勤 (max 20)：迟到率
    const a = signals.att || {};
    if (num(a.days) >= 10) {
        known++;
        const lateRate = (num(a.late) || 0) / a.days;
        add('attendance', 'Punctuality', clamp(lateRate / 0.3, 0, 1) * 20, 20,
            `${a.late || 0} late of ${a.days} days (${(lateRate * 100).toFixed(0)}%)`);
    } else add('attendance', 'Punctuality', 0, 20, 'Not enough attendance records');

    // 3. 加班 / 过劳 (max 15)
    if (num(a.days) >= 10) {
        const longRate = (num(a.longDays) || 0) / a.days;
        const avgH = num(a.avgHours);
        let p = clamp(longRate / 0.4, 0, 1) * 10;
        if (avgH !== null) p += clamp((avgH - 8.5) / 2, 0, 1) * 5;
        add('overtime', 'Workload / overtime', p, 15,
            `${a.longDays || 0} overtime days (after 7pm), avg ${avgH === null ? '-' : avgH.toFixed(1)}h/day`);
    } else add('overtime', 'Workload / overtime', 0, 15, 'Not enough attendance records');

    // 4. 请假 (max 10)：近 90 天请假偏多，或比之前明显增加
    const l = signals.leave || {};
    if (l.days90 !== undefined && l.days90 !== null) {
        known++;
        const d = num(l.days90) || 0, prev = num(l.days90prev) || 0;
        let p = clamp((d - 6) / 12, 0, 1) * 6;                      // 90 天超过 6 天开始加分
        if (d >= 4 && d >= prev * 2 && d - prev >= 3) p += 4;        // 突然增加
        add('leave', 'Leave pattern', Math.min(p, 10), 10, `${d} days in last 90 (${prev} in previous 90)`);
    } else add('leave', 'Leave pattern', 0, 10, 'No leave data');

    // 5. KPI (max 20)：低于基准、或下降
    const k = signals.kpi || {};
    if (num(k.latest) !== null) {
        known++;
        let p = clamp((c.kpiBenchmark - k.latest) / 30, 0, 1) * 12;
        const prev = num(k.previous);
        if (prev !== null && prev - k.latest >= 5) p += clamp((prev - k.latest) / 20, 0, 1) * 8;
        const parts = [`KPI ${k.latest.toFixed(1)}`];
        if (prev !== null) parts.push(`${k.latest - prev >= 0 ? '+' : ''}${(k.latest - prev).toFixed(1)} vs previous`);
        add('kpi', 'KPI performance', Math.min(p, 20), 20, parts.join(', '));
    } else add('kpi', 'KPI performance', 0, 20, 'No KPI score yet');

    // 6. 年资 (max 10)：不到 1 年（早期流失）或 2-3 年（常见跳槽期）
    const t = num(signals.tenureYears);
    if (t !== null) {
        known++;
        const p = t < 1 ? 8 : (t >= 2 && t < 3.5 ? 5 : 0);
        add('tenure', 'Tenure', p, 10, `${t.toFixed(1)} year(s) at company`);
    } else add('tenure', 'Tenure', 0, 10, 'Join date missing');

    // 7. 1 对 1 面谈 (max 10)：主管记录的情绪偏低 / 很久没有面谈（仅在有记录时计入）
    const o = signals.oneonone || {};
    if (num(o.count) >= 1) {
        known++;
        let p = 0;
        const mm = num(o.avgMood);
        if (mm !== null) p += clamp((3.3 - mm) / 2.3, 0, 1) * 7;
        const gap = num(o.daysSinceLast);
        if (gap !== null && gap > 120) p += clamp((gap - 120) / 180, 0, 1) * 3;
        const parts = [`${o.count} meeting(s) in 6 months`];
        if (mm !== null) parts.push(`manager-rated mood ${mm.toFixed(1)}/5`);
        if (gap !== null) parts.push(`last ${gap} days ago`);
        add('oneonone', '1-on-1 meetings', Math.min(p, 10), 10, parts.join(', '));
    }

    const score = Math.round(clamp(factors.reduce((s, f) => s + f.points, 0), 0, 100) * 10) / 10;
    const confidence = known >= 5 ? 'High' : known >= 3 ? 'Medium' : 'Low';
    return { score, factors, confidence, signalsUsed: known };
}

function levelOf(score, cfg = {}) {
    const c = { ...DEFAULTS, ...cfg };
    if (score === null || score === undefined || !Number.isFinite(Number(score))) return 'Not analysed';
    return score >= c.high ? 'High' : score >= c.medium ? 'Medium' : 'Low';
}

/** 合成：有模型分数时按权重混合；行为数据太少(Low confidence)时降低行为权重 */
function composite(modelScore, behavior, cfg = {}) {
    const c = { ...DEFAULTS, ...cfg };
    const m = num(modelScore);
    if (m === null) return { score: behavior.score, model_used: false };
    let wModel = c.modelWeight;
    if (behavior.confidence === 'Low') wModel = Math.max(wModel, 0.8);
    const score = Math.round((m * wModel + behavior.score * (1 - wModel)) * 10) / 10;
    return { score, model_used: true, model_weight: wModel };
}

const ACTIONS = {
    sentiment: 'Schedule a 1-on-1 conversation to understand how the employee is feeling; check workload and team dynamics.',
    attendance: 'Have a supportive check-in about repeated lateness (commute, health, schedule fit); consider flexible hours.',
    overtime: 'Review workload and overtime; redistribute tasks or approve time-off in lieu to prevent burnout.',
    leave: 'Follow up gently on the recent leave pattern; offer wellbeing support if appropriate.',
    kpi: 'Agree a development plan with the manager: clear targets, coaching and relevant training.',
    oneonone: 'Follow up on the concerns raised in recent 1-on-1s and book the next conversation soon.',
    tenure: 'Run a stay interview / career-path discussion; confirm the employee sees a future here.'
};

/** 取贡献最高的因素生成建议动作 */
function recommend(level, factors, modelScore) {
    const ranked = [...factors].filter(f => f.points > 0).sort((a, b) => b.points - a.points);
    const actions = ranked.slice(0, 3).map(f => ({ factor: f.label, action: ACTIONS[f.key] }));
    if (!actions.length && num(modelScore) !== null && modelScore >= 60) {
        actions.push({ factor: 'AI profile', action: 'The AI model flags this profile (e.g. income, tenure, overtime in questionnaire) even though recent behaviour looks normal - hold a stay interview to confirm.' });
    }
    const urgency = level === 'High' ? 'Act within 1 week' : level === 'Medium' ? 'Review within 1 month' : 'No action needed - keep monitoring';
    return { urgency, actions };
}

module.exports = { DEFAULTS, DEFAULT_WEIGHTS, FACTOR_KEYS, behaviorRisk, composite, levelOf, recommend };
