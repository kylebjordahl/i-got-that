import { api, expect, test } from '../support/fixtures.js';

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

// /api/ops/* accepts the raw GitHub OIDC token as an alternative to the ops
// password (docs/AUTH.md § Probe auth). No smoke user is needed for this one.
test('ops health has no failing critical checks', async ({ oidcApi }, testInfo) => {
  const res = await oidcApi.get(api('/ops/health'));
  expect(res.status()).toBe(200);
  const health = (await res.json()) as OpsHealth;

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
  expect(
    health.ok,
    `ops health is not ok; failing critical checks: ${critical.join('; ') || '(none listed)'}`,
  ).toBe(true);
});
