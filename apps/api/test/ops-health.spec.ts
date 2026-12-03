import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { eq, families, feeds, getDb, memberCalendars } from '@igt/db';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/index.js';
import { runFamilyTick } from '../src/services/pipeline.js';
import { login, setupFamily } from './helpers.js';

const MIN = 60 * 1000;

type CheckName = 'cronTick' | 'staleFamilies' | 'failingFeeds' | 'mirrorFailures' | 'kek';
type Health = {
  ok: boolean;
  warnings: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: check values differ per check
  checks: Record<CheckName, { ok: boolean; severity: string; value: any; threshold: unknown }>;
};

// The operator session; requests run with OPS_OPERATOR_USER_IDS naming them.
const operator = { token: '', userId: '' };
beforeAll(async () => {
  Object.assign(operator, await login('ops-health-operator@test.dev'));
});

async function opsFetch(
  path: string,
  init: RequestInit = { headers: { Authorization: `Bearer ${operator.token}` } },
) {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`https://api.test${path}`, init),
    { ...env, OPS_OPERATOR_USER_IDS: operator.userId },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function health(): Promise<Health> {
  const res = await opsFetch('/ops/health');
  expect(res.status).toBe(200);
  return (await res.json()) as Health;
}

/** A family whose last cron tick finished `agoMs` ago (null ⇒ never ticked). */
async function family(email: string, agoMs: number | null) {
  const fam = await setupFamily(email);
  await getDb(env.DB)
    .update(families)
    .set({ lastTickAt: agoMs === null ? null : new Date(Date.now() - agoMs) })
    .where(eq(families.id, fam.familyId));
  return fam;
}

async function addFeed(familyId: string, consecutiveFailures: number, status: 'error' | 'paused' | 'active') {
  await getDb(env.DB)
    .insert(feeds)
    .values({
      familyId,
      mode: 'standard',
      url: `https://example.com/${crypto.randomUUID()}.ics`,
      consecutiveFailures,
      status,
    });
}

/** One target calendar per member, so each gets a fresh (recently ticked) family. */
let targetSeq = 0;
async function addTarget(mirrorFailures: number, attemptedAgoMs: number) {
  const fam = await family(`health-target-${targetSeq++}@test.dev`, 1 * MIN);
  await getDb(env.DB)
    .insert(memberCalendars)
    .values({
      familyId: fam.familyId,
      familyMemberId: fam.childId,
      targetMethod: 'caldav',
      targetCalendarId: 'https://caldav.example.com/cal/',
      mirrorAttemptedAt: new Date(Date.now() - attemptedAgoMs),
      mirrorFailures,
    });
}

describe('GET /ops/health', () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('delete from member_calendars'),
      env.DB.prepare('delete from feeds'),
      env.DB.prepare('update families set last_tick_at = ?').bind(Date.now()),
    ]);
  });

  it('requires ops auth', async () => {
    expect((await opsFetch('/ops/health', {})).status).toBe(401);
  });

  it('is healthy with recent ticks, and with nothing to observe', async () => {
    await env.DB.prepare('delete from families').run();
    let h = await health();
    expect(h.ok).toBe(true);
    expect(h.warnings).toBe(false);
    expect(h.checks.cronTick.value.ageMs).toBeNull();

    await family('health-ok@test.dev', 5 * MIN);
    h = await health();
    expect(h.ok).toBe(true);
    expect(h.warnings).toBe(false);
    expect(h.checks.cronTick.value.ageMs).toBeLessThan(10 * MIN);
  });

  it('fails cronTick and staleFamilies (critical) when nothing has ticked for an hour', async () => {
    const fam = await family('health-stale@test.dev', 60 * MIN);
    const h = await health();
    expect(h.ok).toBe(false);
    expect(h.checks.cronTick.ok).toBe(false);
    expect(h.checks.cronTick.severity).toBe('critical');
    expect(h.checks.staleFamilies.ok).toBe(false);
    expect(h.checks.staleFamilies.value.families[0].familyId).toBe(fam.familyId);
  });

  it('flags only the stale family when another is fresh', async () => {
    await family('health-fresh@test.dev', 2 * MIN);
    const stale = await family('health-stale2@test.dev', 50 * MIN);
    const h = await health();
    expect(h.checks.cronTick.ok).toBe(true);
    expect(h.checks.staleFamilies.value.count).toBe(1);
    expect(h.checks.staleFamilies.value.families[0].familyId).toBe(stale.familyId);
    expect(h.ok).toBe(false);
  });

  it('gives a never-ticked family a grace period from its creation', async () => {
    const fam = await family('health-new@test.dev', null);
    expect((await health()).checks.staleFamilies.ok).toBe(true);
    await getDb(env.DB)
      .update(families)
      .set({ createdAt: new Date(Date.now() - 2 * 60 * MIN) })
      .where(eq(families.id, fam.familyId));
    const h = await health();
    expect(h.checks.staleFamilies.ok).toBe(false);
    expect(h.checks.staleFamilies.value.families[0].lastTickAt).toBeNull();
  });

  it('runFamilyTick stamps lastTickAt', async () => {
    const fam = await family('health-tick@test.dev', 120 * MIN);
    await runFamilyTick(env, fam.familyId);
    const row = await getDb(env.DB).select().from(families).where(eq(families.id, fam.familyId));
    expect(Date.now() - row[0]!.lastTickAt!.getTime()).toBeLessThan(MIN);
    expect((await health()).ok).toBe(true);
  });

  it('one failing feed or target is only noise: ok stays true, warnings stays false', async () => {
    const fam = await family('health-noise@test.dev', 1 * MIN);
    await addFeed(fam.familyId, 9, 'error');
    for (let i = 0; i < 3; i++) await addFeed(fam.familyId, 0, 'active');
    await addTarget(2, 1 * MIN);
    for (let i = 0; i < 3; i++) await addTarget(0, 1 * MIN);
    const h = await health();
    expect(h.ok).toBe(true);
    expect(h.warnings).toBe(false);
    expect(h.checks.failingFeeds.value).toEqual({ count: 1, total: 4, ratio: 0.25 });
    expect(h.checks.mirrorFailures.value.count).toBe(1);
  });

  it('warns (without failing ok) when feeds fail in count and ratio', async () => {
    const fam = await family('health-feeds@test.dev', 1 * MIN);
    await addFeed(fam.familyId, 3, 'error');
    await addFeed(fam.familyId, 4, 'error');
    await addFeed(fam.familyId, 0, 'active');
    await addFeed(fam.familyId, 9, 'paused'); // paused: not counted at all
    const h = await health();
    expect(h.checks.failingFeeds.severity).toBe('warning');
    expect(h.checks.failingFeeds.ok).toBe(false);
    expect(h.checks.failingFeeds.value).toMatchObject({ count: 2, total: 3 });
    expect(h.warnings).toBe(true);
    expect(h.ok).toBe(true);
  });

  it('warns on recent mirror failures but not old ones', async () => {
    const fam = await family('health-mirror@test.dev', 1 * MIN);
    await addTarget(4, 90 * MIN);
    await addTarget(4, 90 * MIN);
    expect((await health()).checks.mirrorFailures.ok).toBe(true);
    await addTarget(1, 5 * MIN);
    await addTarget(1, 5 * MIN);
    const h = await health();
    expect(h.checks.mirrorFailures.ok).toBe(false);
    expect(h.checks.mirrorFailures.value).toMatchObject({ count: 2, total: 4 });
    expect(h.warnings).toBe(true);
    expect(h.ok).toBe(true);
  });

  it('fails critically when the KEK is unusable, still with HTTP 200', async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('https://api.test/ops/health', { headers: { Authorization: `Bearer ${operator.token}` } }),
      { ...env, OPS_OPERATOR_USER_IDS: operator.userId, KEK_V1: 'not-a-32-byte-key' },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const h = (await res.json()) as Health;
    expect(h.checks.kek.ok).toBe(false);
    expect(h.checks.kek.severity).toBe('critical');
    expect(h.checks.kek.value).toBe('invalid');
    expect(h.ok).toBe(false);
  });
});
