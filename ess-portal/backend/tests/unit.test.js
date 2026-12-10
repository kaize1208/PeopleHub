// Unit tests: individual functions tested in isolation (no database, no web server).
// Run:  node --test tests/unit.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { behaviorRisk, composite, levelOf } = require('../risk-engine');
const { statutory } = require('../hr-ops');
const { load } = require('./extract');
const { calculateNetWorkingHours } = load(['calculateNetWorkingHours'], ['LUNCH_START_MINUTES', 'LUNCH_END_MINUTES']);
const { annualEntitlementFor } = load(['annualEntitlementFor']);
const { computeMatchScore } = load(['computeMatchScore'], ['ROLE_REQUIRED_SKILLS']);
const near = (a, b, tol = 0.011) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

// ---- Risk engine ----
test('UT01 levelOf: below 30 is Low', () => assert.equal(levelOf(29.9), 'Low'));
test('UT02 levelOf: 30 is Medium and 59.9 is Medium', () => { assert.equal(levelOf(30), 'Medium'); assert.equal(levelOf(59.9), 'Medium'); });
test('UT03 levelOf: 60 and above is High', () => { assert.equal(levelOf(60), 'High'); assert.equal(levelOf(100), 'High'); });
test('UT04 levelOf: missing score is Not analysed', () => { assert.equal(levelOf(null), 'Not analysed'); assert.equal(levelOf(undefined), 'Not analysed'); });
test('UT05 composite: 50% model + 50% behaviour', () => assert.equal(composite(80, { score: 40, confidence: 'High' }).score, 60));
test('UT06 composite: low behaviour confidence raises the model weight to 80%', () => {
    const r = composite(80, { score: 40, confidence: 'Low' });
    assert.equal(r.score, 72); assert.equal(r.model_weight, 0.8);
});
test('UT07 composite: without a model score the behaviour score is used', () => {
    const r = composite(null, { score: 33.3, confidence: 'High' });
    assert.equal(r.score, 33.3); assert.equal(r.model_used, false);
});
test('UT08 behaviorRisk: no data gives score 0 and Low confidence', () => {
    const r = behaviorRisk({});
    assert.equal(r.score, 0); assert.equal(r.confidence, 'Low');
});
test('UT09 behaviorRisk: 30% late days gives the full punctuality points', () => {
    const r = behaviorRisk({ att: { days: 20, late: 6, avgHours: 8, longDays: 0 } });
    assert.equal(r.factors.find(f => f.key === 'attendance').points, 15);
});
test('UT10 behaviorRisk: HR weight change scales the points', () => {
    const r = behaviorRisk({ att: { days: 20, late: 6, avgHours: 8, longDays: 0 } }, { weights: { attendance: 30 } });
    assert.equal(r.factors.find(f => f.key === 'attendance').points, 30);
});
test('UT11 behaviorRisk: KPI far below benchmark adds KPI points', () => {
    const r = behaviorRisk({ kpi: { latest: 50, previous: 50 } });
    assert.ok(r.factors.find(f => f.key === 'kpi').points > 0);
});
test('UT12 behaviorRisk: KPI above benchmark adds no KPI points', () => {
    const r = behaviorRisk({ kpi: { latest: 90, previous: 88 } });
    assert.equal(r.factors.find(f => f.key === 'kpi').points, 0);
});
test('UT13 behaviorRisk: first-year employee gets tenure points', () => {
    const r = behaviorRisk({ tenureYears: 0.5 });
    assert.ok(r.factors.find(f => f.key === 'tenure').points > 0);
});
test('UT14 behaviorRisk: total score never exceeds 100', () => {
    const r = behaviorRisk({ mood: { count: 5, avgRecent: 1, avgPrev: 4, lowCount: 5 }, att: { days: 60, late: 60, avgHours: 12, longDays: 60 }, leave: { days90: 30, days90prev: 0 }, kpi: { latest: 10, previous: 90 }, tenureYears: 0.3, oneonone: { count: 3, avgMood: 1, daysSinceLast: 400 } });
    assert.ok(r.score <= 100 && r.score > 0);
});
// ---- Payroll statutory contributions ----
test('UT15 statutory: RM 2,000 salary (EPF 220, SOCSO 10, EIS 4, PCB 0)', () => {
    const s = statutory(2000);
    assert.equal(s.epf, 220); assert.equal(s.socso, 10); assert.equal(s.eis, 4); assert.equal(s.pcb, 0);
});
test('UT16 statutory: RM 8,000 salary (EPF 880, SOCSO and EIS capped at RM 6,000 wage)', () => {
    const s = statutory(8000);
    assert.equal(s.epf, 880); assert.equal(s.socso, 30); assert.equal(s.eis, 12); near(s.pcb, 508.63);
});
test('UT17 statutory: zero, negative or invalid salary gives zero deductions', () => {
    for (const v of [0, -500, 'abc', null]) { const s = statutory(v); assert.ok([s.epf, s.socso, s.eis, s.pcb].every(x => x === 0)); }
});
// ---- Attendance hours ----
test('UT18 working hours: 09:00 to 18:00 is 8 hours (lunch excluded)', () => assert.equal(calculateNetWorkingHours('09:00', '18:00'), 8));
test('UT19 working hours: morning only 09:00 to 13:00 is 4 hours', () => assert.equal(calculateNetWorkingHours('09:00:00', '13:00:00'), 4));
test('UT20 working hours: overtime is capped at 8 hours', () => assert.equal(calculateNetWorkingHours('09:00', '19:30'), 8));
test('UT21 working hours: clock-out before clock-in gives 0', () => assert.equal(calculateNetWorkingHours('18:00', '09:00'), 0));
// ---- Leave entitlement ----
test('UT22 annual leave: 5 or more years of service is 12 days', () => assert.equal(annualEntitlementFor('2020-03-02', 2026), 12));
test('UT23 annual leave: 2 to under 5 years is 10 days', () => assert.equal(annualEntitlementFor('2023-02-01', 2026), 10));
test('UT24 annual leave: under 2 years is 8 days', () => assert.equal(annualEntitlementFor('2025-01-10', 2026), 8));
test('UT25 annual leave: join year is prorated by month (joined March = 7 days)', () => assert.equal(annualEntitlementFor('2026-03-02', 2026), 7));
test('UT26 annual leave: accepts a Date object from the database driver', () => assert.equal(annualEntitlementFor(new Date(2020, 2, 2), 2026), 12));
test('UT27 annual leave: missing join date falls back to 8 days, not 0', () => assert.equal(annualEntitlementFor(null, 2026), 8));
// ---- Candidate match score ----
test('UT28 match score: all required skills and 5 years gives the maximum', () => {
    const need = ['Sales & Negotiation', 'Customer Service', 'Communication', 'Microsoft Excel', 'Valid Driving Licence'];
    assert.equal(computeMatchScore('Sales Executive', need.join(', '), 5), 98);
});
test('UT29 match score: no matching skills gives the minimum of 40', () => assert.equal(computeMatchScore('Sales Executive', 'Welding', 0), 40));
test('UT30 match score: unknown position gives a neutral 50', () => assert.equal(computeMatchScore('Astronaut', 'Anything', 3), 50));
