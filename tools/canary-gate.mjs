#!/usr/bin/env node
// Canary gate for the production ramp (.github/workflows/deploy.yml, #328).
//
// Compares the canary Worker version against the version it replaces using
// `GET /api/ops/versions` and requires `GET /api/ops/health` to be clean. No
// dependencies; `evaluateGate` is pure and unit-tested (canary-gate.test.mjs).
//
// Rules (docs/DEPLOYMENT.md § Canary ramp):
//   - health `ok` must be true                       -> else FAIL
//   - canary has < MIN_REQUESTS in the window        -> PASS with a warning
//     (not enough traffic to judge; the smoke test is the signal)
//   - canary 5xx rate <= baseline 5xx rate + 0.005   -> else FAIL
//   - canary p95 <= 1.3 x baseline p95               -> else FAIL
//     (skipped with a warning if the baseline has no latency to compare to)
//
// CLI (all from the environment; the token is minted here and never printed):
//   GATE_BASE_URL        https://app.igt.fyi
//   GATE_WORKER_NAME     igt-api-production
//   GATE_OIDC_AUDIENCE   igt-smoke-production
//   GATE_CANARY_VERSION  new Worker version id
//   GATE_BASELINE_VERSION previous Worker version id
//   GATE_MINUTES         window, default 60
//   GATE_SKIP_LIVENESS   "true" to ignore the cron-liveness health checks
//                        (LIVENESS_CHECKS) for this run; see evaluateGate
// Requests are pinned to the canary version with the
// `Cloudflare-Workers-Version-Overrides` header: only the new version trusts
// the smoke-production OIDC environment and serves /ops/versions, so letting
// the traffic split route the call could land on the old version.

export const MIN_REQUESTS = 50;
export const MAX_RATE_DELTA = 0.005; // 0.5 percentage points
export const MAX_P95_RATIO = 1.3;

/**
 * /ops/health checks that measure the cron, not the canary: `families.last_tick_at`
 * is stamped by whichever version runs the scheduled handler. A one-time escape
 * hatch skips them (repo variable DEPLOY_SKIP_LIVENESS_CHECKS, docs/DEPLOYMENT.md
 * § Canary ramp) for a baseline that never stamps the column, e.g. v0.19.0.
 */
export const LIVENESS_CHECKS = ['cronTick', 'staleFamilies'];

/**
 * @typedef {{ version: string, n: number, rate5xx: number, p95Ms: number }} VersionRow
 * @typedef {{ pass: boolean, failures: string[], warnings: string[], notes: string[] }} GateResult
 */

const pct = (r) => `${(r * 100).toFixed(2)}%`;

/**
 * Pure gate decision.
 * @param {{
 *   versions: { configured?: boolean, versions?: VersionRow[] } | null | undefined,
 *   health: { ok?: unknown, checks?: unknown } | null | undefined,
 *   canaryId: string,
 *   baselineId: string,
 *   minRequests?: number,
 *   maxRateDelta?: number,
 *   maxP95Ratio?: number,
 *   ignoreChecks?: string[],
 * }} input
 * @returns {GateResult}
 */
export function evaluateGate({
  versions,
  health,
  canaryId,
  baselineId,
  minRequests = MIN_REQUESTS,
  maxRateDelta = MAX_RATE_DELTA,
  maxP95Ratio = MAX_P95_RATIO,
  ignoreChecks = [],
}) {
  /** @type {string[]} */ const failures = [];
  /** @type {string[]} */ const warnings = [];
  /** @type {string[]} */ const notes = [];

  // Health is judged first and always: a canary that is serving traffic but
  // reports itself unhealthy fails regardless of how little traffic it has.
  // `checks` is { <name>: { ok, severity, value, threshold } }.
  const checks = health?.checks && typeof health.checks === 'object' ? health.checks : {};
  const failingCritical = Object.entries(checks)
    .filter(([, c]) => c && typeof c === 'object' && c.ok === false && c.severity === 'critical')
    .map(([name]) => name);
  const ignored = failingCritical.filter((name) => ignoreChecks.includes(name));
  const failing = failingCritical.filter((name) => !ignoreChecks.includes(name));
  // With checks to ignore, `ok` is recomputed from the rest; that needs the
  // per-check breakdown, so a response without it still fails on `ok`.
  const healthy =
    !!health &&
    (health.ok === true || (ignored.length > 0 && failing.length === 0 && Object.keys(checks).length > 0));
  if (!healthy) {
    failures.push(
      `/ops/health is not ok${failing.length ? ` (failing: ${failing.join(', ')})` : ''}`,
    );
  } else {
    notes.push('/ops/health ok');
  }
  if (ignored.length > 0) {
    warnings.push(`Ignoring failing liveness check(s) for this run: ${ignored.join(', ')}.`);
  }

  if (!versions || versions.configured === false) {
    warnings.push(
      'Request telemetry is not configured (/ops/versions configured:false): no canary comparison possible; the smoke test is the signal.',
    );
    return { pass: failures.length === 0, failures, warnings, notes };
  }

  const rows = Array.isArray(versions.versions) ? versions.versions : [];
  const canary = rows.find((r) => r.version === canaryId);
  const baseline = rows.find((r) => r.version === baselineId);
  const canaryN = canary?.n ?? 0;

  if (canaryN < minRequests) {
    warnings.push(
      `Insufficient traffic: canary ${canaryId} has ${canaryN} request(s) in the window (< ${minRequests}); skipping the error-rate and latency comparison. The smoke test is the signal.`,
    );
    return { pass: failures.length === 0, failures, warnings, notes };
  }

  const baseRate = baseline && baseline.n > 0 ? baseline.rate5xx : 0;
  if (!baseline || baseline.n === 0) {
    warnings.push(
      `Baseline ${baselineId} has no requests in the window; comparing the canary's 5xx rate against 0.`,
    );
  }
  const limit = baseRate + maxRateDelta;
  if (canary.rate5xx > limit) {
    failures.push(
      `canary 5xx rate ${pct(canary.rate5xx)} exceeds baseline ${pct(baseRate)} + ${pct(maxRateDelta)} (limit ${pct(limit)}; ${canaryN} requests)`,
    );
  } else {
    notes.push(`5xx rate ok: canary ${pct(canary.rate5xx)} vs baseline ${pct(baseRate)} (${canaryN} requests)`);
  }

  if (baseline && baseline.n > 0 && baseline.p95Ms > 0) {
    const latencyLimit = baseline.p95Ms * maxP95Ratio;
    if (canary.p95Ms > latencyLimit) {
      failures.push(
        `canary p95 ${canary.p95Ms} ms exceeds ${maxP95Ratio}x baseline p95 ${baseline.p95Ms} ms (limit ${Math.round(latencyLimit)} ms)`,
      );
    } else {
      notes.push(`p95 ok: canary ${canary.p95Ms} ms vs baseline ${baseline.p95Ms} ms`);
    }
  } else {
    warnings.push('No baseline latency in the window; skipping the p95 comparison.');
  }

  return { pass: failures.length === 0, failures, warnings, notes };
}

// ---------------------------------------------------------------------------
// CLI

async function mintOidcToken(audience) {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    throw new Error('No GitHub OIDC environment (needs `permissions: id-token: write`).');
  }
  const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}audience=${encodeURIComponent(audience)}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  if (!res.ok) throw new Error(`OIDC token request failed: HTTP ${res.status}`);
  const { value } = await res.json();
  if (!value) throw new Error('OIDC token response had no value');
  // Mask before anything else can print it.
  console.log(`::add-mask::${value}`);
  return value;
}

/** GET with a few retries on network errors / 5xx (the gate must not flap on a blip). */
async function getJson(url, headers, attempts = 4) {
  let last = '';
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return await res.json();
      last = `HTTP ${res.status}`;
      if (res.status < 500) break; // 4xx: retrying won't help
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`GET ${new URL(url).pathname} failed: ${last}`);
}

async function main() {
  const need = (k) => {
    const v = process.env[k]?.trim();
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const base = need('GATE_BASE_URL').replace(/\/+$/, '');
  const worker = need('GATE_WORKER_NAME');
  const canaryId = need('GATE_CANARY_VERSION');
  const baselineId = need('GATE_BASELINE_VERSION');
  const minutes = Number(process.env.GATE_MINUTES || 60);

  const token = await mintOidcToken(need('GATE_OIDC_AUDIENCE'));
  const headers = {
    Authorization: `Bearer ${token}`,
    'Cloudflare-Workers-Version-Overrides': `${worker}="${canaryId}"`,
  };

  const [versions, health] = await Promise.all([
    getJson(`${base}/api/ops/versions?minutes=${minutes}`, headers),
    getJson(`${base}/api/ops/health`, headers),
  ]);

  const ignoreChecks = process.env.GATE_SKIP_LIVENESS === 'true' ? LIVENESS_CHECKS : [];
  if (ignoreChecks.length > 0) {
    console.log(`::warning::GATE_SKIP_LIVENESS is set: ignoring ${ignoreChecks.join(', ')} for this run.`);
  }

  const result = evaluateGate({ versions, health, canaryId, baselineId, ignoreChecks });
  for (const n of result.notes) console.log(n);
  for (const w of result.warnings) console.log(`::warning::${w}`);
  for (const f of result.failures) console.log(`::error::${f}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import('node:fs');
    const lines = [
      `### Canary gate: ${result.pass ? 'pass' : 'FAIL'}`,
      '',
      `Canary \`${canaryId}\` vs baseline \`${baselineId}\` (last ${minutes} min)`,
      '',
      ...result.failures.map((f) => `- FAIL: ${f}`),
      ...result.warnings.map((w) => `- warning: ${w}`),
      ...result.notes.map((n) => `- ${n}`),
      '',
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  }
  process.exit(result.pass ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.log(`::error::canary gate could not run: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
