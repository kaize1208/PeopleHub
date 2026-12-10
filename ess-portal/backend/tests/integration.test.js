// Integration tests: Node.js side <-> Flask AI service <-> trained Decision Tree model.
// The Flask service is started for real (dataset/app.py) and called over HTTP with axios,
// the same way hr-insights.js calls it. The risk engine then uses the returned score.
// Run:  node --test tests/integration.test.js     (needs Python with flask, pandas, scikit-learn, joblib)
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const axios = require('axios');
const { behaviorRisk, composite, levelOf } = require('../risk-engine');

const BASE = 'http://127.0.0.1:5000';
const DATASET = path.join(__dirname, '..', '..', 'dataset');
let flask;
const profile = (o = {}) => ({ Age: 30, BusinessTravel: 'Travel_Rarely', Department: 'Sales', DistanceFromHome: 10, EnvironmentSatisfaction: 3, JobInvolvement: 3, JobLevel: 2, JobSatisfaction: 3, MonthlyIncome: 5000, NumCompaniesWorked: 2, OverTime: 'No', PerformanceRating: 3, TotalWorkingYears: 8, WorkLifeBalance: 3, YearsAtCompany: 5, ...o });
const wait = ms => new Promise(r => setTimeout(r, ms));

test.before(async () => {
    flask = spawn(process.env.PYTHON || 'python3', ['-c', 'from app import app; app.run(host="127.0.0.1", port=5000)'], { cwd: DATASET, stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
        try { await axios.get(BASE + '/', { timeout: 500 }); return; } catch { await wait(500); }
    }
    throw new Error('Flask service did not start');
});
test.after(() => flask && flask.kill());

test('IT01 Flask service is running and answers the health route', async () => {
    const r = await axios.get(BASE + '/');
    assert.equal(r.status, 200); assert.match(r.data.message, /running/i);
});
test('IT02 Node sends an employee profile and receives a valid prediction', async () => {
    const r = await axios.post(BASE + '/predict', profile());
    assert.ok(['Yes', 'No'].includes(r.data.prediction));
    assert.ok(r.data.risk_score >= 0 && r.data.risk_score <= 100);
    assert.ok(Array.isArray(r.data.decision_path) && r.data.decision_path.length > 0);
});
test('IT03 Flask returns the same result for the same input (model is deterministic)', async () => {
    const a = (await axios.post(BASE + '/predict', profile())).data.risk_score;
    const b = (await axios.post(BASE + '/predict', profile())).data.risk_score;
    assert.equal(a, b);
});
test('IT04 a higher-risk profile scores higher than a lower-risk profile', async () => {
    const low = (await axios.post(BASE + '/predict', profile({ OverTime: 'No', MonthlyIncome: 12000, JobLevel: 4, TotalWorkingYears: 20, Age: 45, YearsAtCompany: 15 }))).data.risk_score;
    const high = (await axios.post(BASE + '/predict', profile({ OverTime: 'Yes', MonthlyIncome: 1800, JobLevel: 1, TotalWorkingYears: 2, Age: 24, YearsAtCompany: 1, NumCompaniesWorked: 5 }))).data.risk_score;
    assert.ok(high > low, `high ${high} should be above low ${low}`);
});
test('IT05 an empty request is rejected with HTTP 400', async () => {
    await assert.rejects(axios.post(BASE + '/predict', {}), e => e.response.status === 400 && !!e.response.data.error);
});
test('IT06 a profile with a missing attribute is rejected (no invalid prediction)', async () => {
    const p = profile(); delete p.MonthlyIncome;
    await assert.rejects(axios.post(BASE + '/predict', p), e => e.response.status === 400 && !!e.response.data.error);
});
test('IT07 model score from Flask is combined with behaviour data by the risk engine', async () => {
    const model = (await axios.post(BASE + '/predict', profile({ OverTime: 'Yes' }))).data.risk_score;
    const beh = behaviorRisk({ att: { days: 60, late: 9, avgHours: 8.5, longDays: 16 }, kpi: { latest: 76.9, previous: 71.2 }, mood: { count: 4, avgRecent: 4, avgPrev: 4, lowCount: 1 }, leave: { days90: 2, days90prev: 2 }, tenureYears: 4 });
    const c = composite(model, beh);
    assert.equal(c.model_used, true);
    assert.equal(c.score, Math.round((model * 0.5 + beh.score * 0.5) * 10) / 10);
    assert.ok(['Low', 'Medium', 'High'].includes(levelOf(c.score)));
});
test('IT08 if the AI service cannot be reached, the risk engine falls back to behaviour data only', async () => {
    await assert.rejects(axios.post('http://127.0.0.1:59999/predict', profile(), { timeout: 1500 }));
    const beh = behaviorRisk({ att: { days: 60, late: 18, avgHours: 9, longDays: 20 } });
    const c = composite(null, beh);
    assert.equal(c.model_used, false); assert.equal(c.score, beh.score);
});
