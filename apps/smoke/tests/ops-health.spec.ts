import { api, cfg, expect, test } from '../support/fixtures.js';

type Check = {
  ok: boolean;
  severity: 'critical' | 'warning';
  value: unknown;
  threshold: unknown;
};
type OpsHealth = {
  ok: boolean;
  warnings: boolean;
  time: string;
  checks: Record<string, Check>;
};

/**
 * Checks that measure the cron rather than the version under test: they read
 * `families.last_tick_at`, stamped by whichever version runs the scheduled
 * handler. Same list as LIVENESS_CHECKS in tools/canary-gate.mjs.
 */
const LIVENESS_CHECKS = ['cronTick', 'staleFamilies'];

// /api/ops/* accepts the raw GitHub OIDC token as an alternative to the ops
// password (docs/AUTH.md § Probe auth). No smoke user is needed for this one.
test('ops health has no failing critical checks', async ({ oidcApi }, testInfo) => {
  const res = await oidcApi.get(api('/ops/health'));
  expect(res.status()).toBe(200);
  const health = (await res.json()) as OpsHealth;

  const failingNames = (severity: Check['severity']) =>
    Object.entries(health.checks ?? {})
      .filter(([, c]) => !c.ok && c.severity === severity)
      .map(([name]) => name);
  const failing = (severity: Check['severity']) =>
    Object.entries(health.checks ?? {})
      .filter(([, c]) => !c.ok && c.severity === severity)
      .map(([name, c]) => `${name} (value=${JSON.stringify(c.value)}, threshold=${JSON.stringify(c.threshold)})`);

  if (health.warnings) {
    testInfo.annotations.push({
      type: 'warning',
      description: `ops health warnings: ${failing('warning').join('; ') || 'see /api/ops/health'}`,
    });
  }

  const critical = failing('critical');
  if (cfg.skipLiveness) {
    const ignored = failingNames('critical').filter((n) => LIVENESS_CHECKS.includes(n));
    const others = failingNames('critical').filter((n) => !LIVENESS_CHECKS.includes(n));
    if (ignored.length > 0) {
      testInfo.annotations.push({
        type: 'warning',
        description: `SMOKE_SKIP_LIVENESS: ignoring failing ${ignored.join(', ')}`,
      });
    }
    expect(Object.keys(health.checks ?? {}).length, 'ops health returned no checks').toBeGreaterThan(0);
    expect(others, `ops health has failing critical checks: ${critical.join('; ')}`).toEqual([]);
    return;
  }

  expect(
    health.ok,
    `ops health is not ok; failing critical checks: ${critical.join('; ') || '(none listed)'}`,
  ).toBe(true);
});
