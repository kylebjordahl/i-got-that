import {
  createExecutionContext,
  env,
  fetchMock,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { getDb, memberCalendars } from '@igt/db';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import app from '../src/index.js';
import { login, setupFamily } from './helpers.js';

// The one operator, created once; every authed request below is made as them.
const operator = { token: '', userId: '' };
beforeAll(async () => {
  Object.assign(operator, await login('ops-operator@test.dev'));
});

function operatorInit(): RequestInit {
  return { headers: { Authorization: `Bearer ${operator.token}` } };
}

/** Request `path` against the worker with `OPS_OPERATOR_USER_IDS` set. */
async function opsFetch(
  path: string,
  init: RequestInit = operatorInit(),
  over: Record<string, string | undefined> = {},
) {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`https://api.test${path}`, init),
    { ...env, OPS_OPERATOR_USER_IDS: operator.userId, ...over },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
const opsCall = (path: string) => opsFetch(path);

describe('ops dashboard auth', () => {
  it('401s with no credentials', async () => {
    const res = await opsFetch('/ops/summary', {});
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBeNull();
  });

  it('gates the analytics endpoint too', async () => {
    expect((await opsFetch('/ops/requests', {})).status).toBe(401);
    expect((await opsFetch('/ops/versions', {})).status).toBe(401);
  });

  it('200s for an operator session via bearer', async () => {
    expect((await opsFetch('/ops/summary')).status).toBe(200);
  });

  it('200s for an operator session via the igt_session cookie', async () => {
    const res = await opsFetch('/ops/summary', {
      headers: { Cookie: `igt_session=${operator.token}` },
    });
    expect(res.status).toBe(200);
  });

  it('403s a signed-in user who is not an operator', async () => {
    const other = await login('ops-not-operator@test.dev');
    const bearer = await opsFetch('/ops/summary', {
      headers: { Authorization: `Bearer ${other.token}` },
    });
    expect(bearer.status).toBe(403);
    const cookie = await opsFetch('/ops/summary', {
      headers: { Cookie: `igt_session=${other.token}` },
    });
    expect(cookie.status).toBe(403);
  });

  it('403s everyone when OPS_OPERATOR_USER_IDS is empty or unset', async () => {
    expect((await opsFetch('/ops/summary', undefined, { OPS_OPERATOR_USER_IDS: '' })).status).toBe(
      403,
    );
    expect(
      (await opsFetch('/ops/summary', undefined, { OPS_OPERATOR_USER_IDS: undefined })).status,
    ).toBe(403);
  });

  it('accepts any id in a comma-separated list', async () => {
    const res = await opsFetch('/ops/summary', undefined, {
      OPS_OPERATOR_USER_IDS: ` someone-else , ${operator.userId} `,
    });
    expect(res.status).toBe(200);
  });

  it('401s a garbage or unknown session bearer', async () => {
    for (const t of ['garbage', 'deadbeef'.repeat(8), 'not a token']) {
      const res = await opsFetch('/ops/summary', { headers: { Authorization: `Bearer ${t}` } });
      expect(res.status).toBe(401);
    }
  });

  it('401s a JWT-shaped bearer that does not verify, and never tries it as a session', async () => {
    const res = await opsFetch('/ops/summary', {
      headers: { Authorization: 'Bearer aaaa.bbbb.cccc', Cookie: `igt_session=${operator.token}` },
    });
    expect(res.status).toBe(401);
  });

  it('401s the old Basic password header', async () => {
    const res = await opsFetch('/ops/summary', {
      headers: { Authorization: 'Basic ' + btoa('ops:dev-ops-password') },
    });
    expect(res.status).toBe(401);
  });

  it('serves the dashboard page to an operator', async () => {
    const res = await opsCall('/ops');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('ops dashboard');
  });

  it('shows a sign-in page (no Basic prompt) to a browser without a session', async () => {
    const res = await opsFetch('/ops/', { headers: { Accept: 'text/html' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBeNull();
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('href="/"');
  });
});

describe('ops dashboard data', () => {
  it('summary reflects seeded families/members', async () => {
    const before = await (
      await opsCall('/ops/summary')
    ).json() as { users: number; families: number; members: number };

    await setupFamily('ops-summary@test.dev');

    const after = await (
      await opsCall('/ops/summary')
    ).json() as { users: number; families: number; members: number };

    expect(after.users).toBe(before.users + 1);
    expect(after.families).toBe(before.families + 1);
    // setupFamily creates an admin caretaker + one dependent child.
    expect(after.members).toBe(before.members + 2);
  });

  it('summary counts target calendars failing in either direction', async () => {
    type Targets = { total: number; readBackFailing: number; mirrorFailing: number };
    const targets = async () =>
      ((await (await opsCall('/ops/summary')).json()) as {
        targets: Targets;
      }).targets;
    const before = await targets();

    const fam = await setupFamily('ops-targets@test.dev');
    const db = getDb(env.DB);
    await db.insert(memberCalendars).values({
      familyId: fam.familyId,
      familyMemberId: fam.childId,
      targetMethod: 'caldav',
      targetCalendarId: 'https://caldav.example.com/cal/',
      readBackFailures: 2,
      lastReadBackError: 'boom',
    });

    expect(await targets()).toEqual({
      total: before.total + 1,
      readBackFailing: before.readBackFailing + 1,
      mirrorFailing: before.mirrorFailing,
    });
  });

  it('timeseries buckets by day and respects the days param', async () => {
    await login('ops-timeseries@test.dev');

    const res = await opsCall('/ops/timeseries?days=7');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      days: number;
      series: { signups: { key: string; n: number }[] };
    };
    expect(body.days).toBe(7);
    const today = new Date().toISOString().slice(0, 10);
    expect(body.series.signups.some((row) => row.key === today && row.n >= 1)).toBe(true);
  });

  it('timeseries clamps days to the 1-90 range', async () => {
    const res = await opsCall('/ops/timeseries?days=500');
    expect(((await res.json()) as { days: number }).days).toBe(90);
  });

  it('clients reports the login-provider mix', async () => {
    await login('ops-clients@test.dev');

    const res = await opsCall('/ops/clients');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      loginProviders: { key: string; n: number }[];
    };
    const magicLink = body.loginProviders.find((row) => row.key === 'magic_link');
    expect(magicLink && magicLink.n).toBeGreaterThan(0);
  });
});

describe('ops traffic (Analytics Engine)', () => {
  const configured = {
    CF_ACCOUNT_ID: 'acct-1',
    CF_ANALYTICS_API_TOKEN: 'tok-1',
    OPS_ANALYTICS_DATASET: 'igt_ops_test',
  };

  async function requests(path = '/ops/requests', extra: Record<string, string> = {}) {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`https://api.test${path}`, operatorInit()),
      { ...env, OPS_OPERATOR_USER_IDS: operator.userId, ...extra },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });
  afterEach(() => fetchMock.assertNoPendingInterceptors());

  /** One stub per query, told apart by a column only that query selects. */
  function stubSql(marker: string, rows: unknown[], seen = new Set<string>()) {
    fetchMock
      .get('https://api.cloudflare.com')
      .intercept({
        path: '/client/v4/accounts/acct-1/analytics_engine/sql',
        method: 'POST',
        headers: { authorization: 'Bearer tok-1' },
        body: (body: string) => {
          const hit = body.includes(marker);
          // undici may evaluate a matcher more than once per request; a Set dedupes.
          if (hit) seen.add(body);
          return hit;
        },
      })
      .reply(200, JSON.stringify({ data: rows }), {
        headers: { 'content-type': 'application/json' },
      });
  }

  it('reports configured:false until the account id, token and dataset are set', async () => {
    const res = await requests();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, days: 30 });
  });

  it('reports /ops/versions configured:false when unconfigured, clamping minutes', async () => {
    const res = await requests('/ops/versions');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, minutes: 60 });
    expect(await (await requests('/ops/versions?minutes=1')).json()).toEqual({
      configured: false,
      minutes: 5,
    });
    expect(await (await requests('/ops/versions?minutes=99999')).json()).toEqual({
      configured: false,
      minutes: 1440,
    });
  });

  it('treats a dataset name that is not a bare identifier as unconfigured', async () => {
    // Interpolated into SQL as the table name; disableNetConnect would fail any fetch.
    const res = await requests('/ops/requests', {
      ...configured,
      OPS_ANALYTICS_DATASET: 'igt_ops; DROP TABLE x',
    });
    expect(((await res.json()) as { configured: boolean }).configured).toBe(false);
  });

  it('shapes the four queries into per-day, per-status and per-route series', async () => {
    const seen = new Set<string>();
    // The SQL API returns 64-bit aggregates as strings.
    stubSql('GROUP BY day, client', [
      { day: '2026-09-29 00:00:00', client: 'web', n: '40' },
      { day: '2026-09-29 00:00:00', client: 'native', n: '12' },
    ], seen);
    stubSql('GROUP BY day, cls', [
      { day: '2026-09-29 00:00:00', cls: '2xx', n: '50' },
      { day: '2026-09-29 00:00:00', cls: '5xx', n: '2' },
    ], seen);
    stubSql('quantileWeighted(0.95)(double2, _sample_interval)', [
      { route: '/tasks', n: '30', p95: '181.7' },
      { route: '/me', n: '22', p95: '40' },
    ], seen);
    stubSql('GROUP BY route, cls', [
      { route: '/tasks', cls: '5xx', n: '2' },
      { route: '/tasks', cls: '4xx', n: '1' },
      { route: '/me', cls: '2xx', n: '22' },
    ], seen);

    const res = await requests('/ops/requests?days=7', configured);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      days: 7,
      byClient: [
        { day: '2026-09-29', client: 'web', n: 40 },
        { day: '2026-09-29', client: 'native', n: 12 },
      ],
      byStatus: [
        { day: '2026-09-29', cls: '2xx', n: 50 },
        { day: '2026-09-29', cls: '5xx', n: 2 },
      ],
      routes: [
        { route: '/tasks', n: 30, p95Ms: 182, e4xx: 1, e5xx: 2 },
        { route: '/me', n: 22, p95Ms: 40, e4xx: 0, e5xx: 0 },
      ],
    });
    expect(seen.size).toBe(4);
    for (const sql of seen) {
      expect(sql).toContain('FROM igt_ops_test');
      expect(sql).toContain("INTERVAL '7' DAY");
    }
  });

  it('surfaces an upstream failure as a 502 the dashboard can display', async () => {
    for (let i = 0; i < 4; i++) {
      fetchMock
        .get('https://api.cloudflare.com')
        .intercept({ path: '/client/v4/accounts/acct-1/analytics_engine/sql', method: 'POST' })
        .reply(403, 'invalid token');
    }

    const res = await requests('/ops/requests', configured);

    expect(res.status).toBe(502);
    const body = (await res.json()) as { configured: boolean; error: string };
    expect(body.configured).toBe(true);
    expect(body.error).toContain('403');
  });
});
