// Run with: node --test "tools/**/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIVENESS_CHECKS, evaluateGate } from './canary-gate.mjs';

const NEW = 'new-id';
const OLD = 'old-id';
const okHealth = { ok: true, warnings: false, checks: {} };
const row = (version, n, rate5xx, p95Ms) => ({ version, n, e5xx: Math.round(n * rate5xx), rate5xx, p95Ms });
const run = (rows, health = okHealth, extra = {}) =>
  evaluateGate({
    versions: { configured: true, minutes: 60, versions: rows },
    health,
    canaryId: NEW,
    baselineId: OLD,
    ...extra,
  });

test('passes when the canary matches the baseline', () => {
  const r = run([row(OLD, 900, 0.001, 200), row(NEW, 100, 0.001, 210)]);
  assert.equal(r.pass, true);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.warnings, []);
});

test('fails when health is not ok, naming the failing critical checks', () => {
  const r = run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 200)], {
    ok: false,
    checks: {
      cronStale: { ok: false, severity: 'critical', value: 99, threshold: 30 },
      slowish: { ok: false, severity: 'warning', value: 1, threshold: 0 },
    },
  });
  assert.equal(r.pass, false);
  assert.match(r.failures[0], /not ok \(failing: cronStale\)/);
});

test('fails when health is missing or ok is not literally true', () => {
  assert.equal(run([row(NEW, 100, 0, 1)], null).pass, false);
  assert.equal(run([row(NEW, 100, 0, 1)], { ok: 'yes' }).pass, false);
});

test('5xx boundary: baseline + 0.5pp passes, just over fails', () => {
  assert.equal(run([row(OLD, 900, 0.01, 200), row(NEW, 100, 0.015, 200)]).pass, true);
  const r = run([row(OLD, 900, 0.01, 200), row(NEW, 100, 0.0151, 200)]);
  assert.equal(r.pass, false);
  assert.match(r.failures[0], /5xx rate/);
});

test('5xx against a zero baseline: limit is 0.5pp', () => {
  assert.equal(run([row(OLD, 900, 0, 200), row(NEW, 100, 0.005, 200)]).pass, true);
  assert.equal(run([row(OLD, 900, 0, 200), row(NEW, 100, 0.006, 200)]).pass, false);
});

test('p95 boundary: 1.3x passes, over fails', () => {
  assert.equal(run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 260)]).pass, true);
  const r = run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 261)]);
  assert.equal(r.pass, false);
  assert.match(r.failures[0], /p95/);
});

test('reports both a 5xx and a latency failure together', () => {
  const r = run([row(OLD, 900, 0, 100), row(NEW, 100, 0.2, 500)]);
  assert.equal(r.failures.length, 2);
});

test('insufficient canary traffic passes with a warning (49 vs 50)', () => {
  const few = run([row(OLD, 900, 0, 200), row(NEW, 49, 0.9, 9999)]);
  assert.equal(few.pass, true);
  assert.match(few.warnings[0], /Insufficient traffic/);
  const enough = run([row(OLD, 900, 0, 200), row(NEW, 50, 0.9, 9999)]);
  assert.equal(enough.pass, false);
});

test('a canary absent from the window counts as zero traffic', () => {
  const r = run([row(OLD, 900, 0, 200)]);
  assert.equal(r.pass, true);
  assert.match(r.warnings[0], /0 request/);
});

test('insufficient traffic still fails when health is bad', () => {
  const r = run([row(NEW, 3, 0, 10)], { ok: false, checks: {} });
  assert.equal(r.pass, false);
  assert.equal(r.warnings.length, 1);
});

test('missing baseline: 5xx compared to 0 and p95 skipped, both with warnings', () => {
  const r = run([row(NEW, 100, 0.004, 5000)]);
  assert.equal(r.pass, true);
  assert.equal(r.warnings.length, 2);
  assert.equal(run([row(NEW, 100, 0.006, 5000)]).pass, false);
});

test('telemetry not configured passes with a warning, health still enforced', () => {
  const ok = evaluateGate({ versions: { configured: false }, health: okHealth, canaryId: NEW, baselineId: OLD });
  assert.equal(ok.pass, true);
  assert.match(ok.warnings[0], /not configured/);
  const bad = evaluateGate({ versions: { configured: false }, health: { ok: false }, canaryId: NEW, baselineId: OLD });
  assert.equal(bad.pass, false);
});

test('custom thresholds are honoured', () => {
  const rows = [row(OLD, 900, 0, 100), row(NEW, 10, 0.5, 100)];
  assert.equal(run(rows, okHealth, { minRequests: 5 }).pass, false);
  assert.equal(run(rows, okHealth, { minRequests: 5, maxRateDelta: 0.6 }).pass, true);
});

const livenessDown = {
  ok: false,
  checks: {
    cronTick: { ok: false, severity: 'critical', value: {}, threshold: {} },
    staleFamilies: { ok: false, severity: 'critical', value: {}, threshold: {} },
    kek: { ok: true, severity: 'critical', value: 'v1', threshold: 'usable' },
    failingFeeds: { ok: false, severity: 'warning', value: 1, threshold: 0 },
  },
};

test('ignoreChecks: failing liveness checks pass with a warning when skipped', () => {
  const r = run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 200)], livenessDown, {
    ignoreChecks: LIVENESS_CHECKS,
  });
  assert.equal(r.pass, true);
  assert.match(r.warnings.join('\n'), /Ignoring failing liveness check\(s\) for this run: cronTick, staleFamilies/);
});

test('ignoreChecks: the same health fails without the skip', () => {
  const r = run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 200)], livenessDown);
  assert.equal(r.pass, false);
  assert.match(r.failures[0], /failing: cronTick, staleFamilies/);
});

test('ignoreChecks: any other failing critical check still fails', () => {
  const health = {
    ...livenessDown,
    checks: { ...livenessDown.checks, kek: { ok: false, severity: 'critical', value: 'none', threshold: 'usable' } },
  };
  const r = run([row(OLD, 900, 0, 200), row(NEW, 100, 0, 200)], health, { ignoreChecks: LIVENESS_CHECKS });
  assert.equal(r.pass, false);
  assert.match(r.failures[0], /failing: kek\)/);
});

test('ignoreChecks: ok:false without a per-check breakdown still fails', () => {
  const r = run([row(NEW, 100, 0, 1)], { ok: false }, { ignoreChecks: LIVENESS_CHECKS });
  assert.equal(r.pass, false);
});
