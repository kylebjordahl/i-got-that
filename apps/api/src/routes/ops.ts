import { Hono } from 'hono';
import type { HonoEnv } from '../env.js';
import { analyticsConfig, num, queryAnalytics } from '../lib/analytics-sql.js';
import { opsDashboardHtml } from '../lib/ops-dashboard.js';
import { kekStatus, kekUsable } from '../lib/secrets.js';
import { opsAuthMiddleware } from '../middleware/ops-auth.js';

/**
 * Cross-tenant operator dashboard: platform-wide counts and trends, not
 * scoped to any one family. Deliberately outside `/families/:familyId` and
 * `authMiddleware` — gated by `opsAuthMiddleware` instead (see its docs).
 * Two data sources: D1 for platform state and processing volume (summary,
 * timeseries, clients), and Workers Analytics Engine for API traffic
 * (`/requests`, written by middleware/telemetry.ts).
 */
export const opsRoutes = new Hono<HonoEnv>();
opsRoutes.use('*', opsAuthMiddleware);

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// Thresholds for `GET /ops/health`. The cron fires every 15 minutes.
/** No family has finished a cron tick for this long ⇒ the cron/queue is down. */
export const HEALTH_TICK_MAX_AGE_MS = 30 * MINUTE_MS;
/** A family whose last tick finished longer ago than this is stuck. */
export const HEALTH_FAMILY_MAX_AGE_MS = 45 * MINUTE_MS;
/** A never-ticked family is only stale once it is older than this. */
export const HEALTH_NEW_FAMILY_GRACE_MS = 45 * MINUTE_MS;
/** Window for "recent" mirror failures. */
export const HEALTH_MIRROR_WINDOW_MS = 60 * MINUTE_MS;
/** A feed failing this many polls in a row counts as failing (`feeds.consecutiveFailures`). */
export const HEALTH_FEED_FAILURES = 3;
/** A warning check fails only when at least this many, and this share, are failing. */
export const HEALTH_WARN_MIN_COUNT = 2;
export const HEALTH_WARN_MIN_RATIO = 0.25;

/** Default 30, clamped to 1–90 (also Analytics Engine's retention). */
function clampDays(raw: string | undefined): number {
  return Math.min(90, Math.max(1, Math.floor(Number(raw ?? 30)) || 30));
}

async function scalar(db: D1Database, sql: string, ...binds: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function grouped(
  db: D1Database,
  sql: string,
  ...binds: unknown[]
): Promise<{ key: string; n: number }[]> {
  const res = await db
    .prepare(sql)
    .bind(...binds)
    .all<{ key: string; n: number }>();
  return res.results ?? [];
}

type Severity = 'critical' | 'warning';
type Check = { ok: boolean; severity: Severity; value: unknown; threshold: unknown };

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** A warning check over "count of total are failing": fails on both a count and a ratio floor. */
function ratioCheck(count: number, total: number, extraThreshold: object): Check {
  const ratio = total === 0 ? 0 : count / total;
  return {
    ok: !(count >= HEALTH_WARN_MIN_COUNT && ratio > HEALTH_WARN_MIN_RATIO),
    severity: 'warning',
    value: { count, total, ratio },
    threshold: { minCount: HEALTH_WARN_MIN_COUNT, minRatio: HEALTH_WARN_MIN_RATIO, ...extraThreshold },
  };
}

/**
 * Machine-readable health for external probes (the production check, the
 * canary gate). Always HTTP 200 — a failing check is data, the caller decides.
 *
 * Checks are `critical` (the platform itself is broken: cron not ticking,
 * families stuck, KEK unusable) or `warning` (some user's feed / target is
 * broken, which a large installation always has a few of). Top-level `ok` is
 * every critical check; `warnings` is true if any warning check fails.
 *
 * Liveness is `families.lastTickAt`, stamped by `runFamilyTick` at the end of
 * every non-skipped tick. One row per family, so the queries are bounded by the
 * number of families, never by history (AGENTS.md "active horizon").
 */
opsRoutes.get('/health', async (c) => {
  const db = c.env.DB;
  const now = Date.now();

  const [latest, staleCount, staleRows, feedsTotal, feedsFailing, targetsTotal, targetsFailing] =
    await Promise.all([
      db.prepare('select max(last_tick_at) as t from families').first<{ t: number | null }>(),
      scalar(
        db,
        `select count(*) as n from families
         where coalesce(last_tick_at, 0) < ? and (last_tick_at is not null or created_at < ?)`,
        now - HEALTH_FAMILY_MAX_AGE_MS,
        now - HEALTH_NEW_FAMILY_GRACE_MS,
      ),
      db
        .prepare(
          `select id, last_tick_at as last from families
           where coalesce(last_tick_at, 0) < ? and (last_tick_at is not null or created_at < ?)
           order by coalesce(last_tick_at, 0) limit 20`,
        )
        .bind(now - HEALTH_FAMILY_MAX_AGE_MS, now - HEALTH_NEW_FAMILY_GRACE_MS)
        .all<{ id: string; last: number | null }>(),
      scalar(db, "select count(*) as n from feeds where status != 'paused'"),
      scalar(
        db,
        "select count(*) as n from feeds where status != 'paused' and consecutive_failures >= ?",
        HEALTH_FEED_FAILURES,
      ),
      scalar(db, 'select count(*) as n from member_calendars'),
      scalar(
        db,
        'select count(*) as n from member_calendars where mirror_failures > 0 and mirror_attempted_at >= ?',
        now - HEALTH_MIRROR_WINDOW_MS,
      ),
    ]);

  const lastTickAt = latest?.t ?? null;
  const tickAgeMs = lastTickAt === null ? null : Math.max(0, now - lastTickAt);
  const kek = kekStatus(c.env);

  const checks: Record<string, Check> = {
    cronTick: {
      // Null (no family has ticked yet) is not itself a failure: a family that
      // *should* have ticked by now is caught by `staleFamilies`.
      ok: tickAgeMs === null || tickAgeMs <= HEALTH_TICK_MAX_AGE_MS,
      severity: 'critical',
      value: { lastTickAt: iso(lastTickAt), ageMs: tickAgeMs },
      threshold: { maxAgeMs: HEALTH_TICK_MAX_AGE_MS },
    },
    staleFamilies: {
      ok: staleCount === 0,
      severity: 'critical',
      // `count` is the total; `families` lists at most 20, stalest first.
      value: {
        count: staleCount,
        families: (staleRows.results ?? []).map((r) => ({
          familyId: r.id,
          lastTickAt: iso(r.last),
        })),
      },
      threshold: { maxAgeMs: HEALTH_FAMILY_MAX_AGE_MS, newFamilyGraceMs: HEALTH_NEW_FAMILY_GRACE_MS },
    },
    kek: { ok: kekUsable(kek), severity: 'critical', value: kek, threshold: 'usable' },
    failingFeeds: ratioCheck(feedsFailing, feedsTotal, { consecutiveFailures: HEALTH_FEED_FAILURES }),
    mirrorFailures: ratioCheck(targetsFailing, targetsTotal, { windowMs: HEALTH_MIRROR_WINDOW_MS }),
  };

  const all = Object.values(checks);
  return c.json({
    ok: all.filter((k) => k.severity === 'critical').every((k) => k.ok),
    warnings: all.filter((k) => k.severity === 'warning').some((k) => !k.ok),
    time: new Date(now).toISOString(),
    checks,
  });
});

opsRoutes.get('/summary', async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const since7d = now - 7 * DAY_MS;
  const since30d = now - 30 * DAY_MS;

  const [
    users,
    families,
    members,
    activeFeeds,
    pausedFeeds,
    erroredFeeds,
    targetCalendars,
    readBackFailing,
    mirrorFailing,
    calendarEvents7d,
    calendarEvents30d,
    sourceEvents30d,
    tasksByStatus,
  ] = await Promise.all([
    scalar(db, 'select count(*) as n from users'),
    scalar(db, 'select count(*) as n from families'),
    scalar(db, 'select count(*) as n from family_members'),
    scalar(db, "select count(*) as n from feeds where status = 'active'"),
    scalar(db, "select count(*) as n from feeds where status = 'paused'"),
    scalar(db, "select count(*) as n from feeds where status = 'error'"),
    scalar(db, 'select count(*) as n from member_calendars'),
    scalar(db, 'select count(*) as n from member_calendars where read_back_failures > 0'),
    scalar(db, 'select count(*) as n from member_calendars where mirror_failures > 0'),
    scalar(db, 'select count(*) as n from calendar_events where created_at >= ?', since7d),
    scalar(db, 'select count(*) as n from calendar_events where created_at >= ?', since30d),
    scalar(db, 'select count(*) as n from source_events where created_at >= ?', since30d),
    grouped(db, 'select status as key, count(*) as n from tasks group by status'),
  ]);

  return c.json({
    users,
    families,
    members,
    feeds: { active: activeFeeds, paused: pausedFeeds, error: erroredFeeds },
    // Target calendars with a failed last attempt in either direction — the
    // counterpart of `feeds.error`, which these would otherwise never show up in.
    targets: { total: targetCalendars, readBackFailing, mirrorFailing },
    calendarEvents: { last7d: calendarEvents7d, last30d: calendarEvents30d },
    sourceEvents: { last30d: sourceEvents30d },
    tasksByStatus,
  });
});

/** Daily counts for the last `days` (default 30, max 90) — one row per day that had any activity. */
opsRoutes.get('/timeseries', async (c) => {
  const db = c.env.DB;
  const days = clampDays(c.req.query('days'));
  const since = Date.now() - days * DAY_MS;

  const dailyCounts = (table: string) =>
    grouped(
      db,
      `select strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') as key, count(*) as n
       from ${table} where created_at >= ? group by key order by key`,
      since,
    );

  const [signups, calendarEventsCreated, sourceEventsIngested, tasksCreated] = await Promise.all([
    dailyCounts('users'),
    dailyCounts('calendar_events'),
    dailyCounts('source_events'),
    dailyCounts('tasks'),
  ]);

  return c.json({
    days,
    series: { signups, calendarEventsCreated, sourceEventsIngested, tasksCreated },
  });
});

opsRoutes.get('/clients', async (c) => {
  const db = c.env.DB;
  const [loginProviders, calendarTargets, externalAccountKinds] = await Promise.all([
    grouped(db, 'select provider as key, count(*) as n from identities group by provider'),
    grouped(
      db,
      'select target_method as key, count(*) as n from member_calendars group by target_method',
    ),
    grouped(db, 'select kind as key, count(*) as n from external_accounts group by kind'),
  ]);

  return c.json({ loginProviders, calendarTargets, externalAccountKinds });
});

type DayRow = { day: string; n: unknown };

/**
 * API traffic from Analytics Engine: requests per day by client kind, per day
 * by status class, and per-route volume / p95 latency / error counts. Counts
 * are `SUM(_sample_interval)` — AE samples under load, and that column is the
 * weight that undoes it. Column layout is defined in middleware/telemetry.ts.
 *
 * `configured: false` (not an error) until the account id, token and dataset
 * are set, so the dashboard can say so instead of failing the page.
 */
opsRoutes.get('/requests', async (c) => {
  const days = clampDays(c.req.query('days'));
  const cfg = analyticsConfig(c.env);
  if (!cfg) return c.json({ configured: false, days });

  const since = `timestamp > NOW() - INTERVAL '${days}' DAY`;
  const day = "toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day";
  const run = <T>(sql: string) => queryAnalytics<T>(cfg, sql);

  try {
    const [byClient, byStatus, routeStats, routeStatus] = await Promise.all([
      run<DayRow & { client: string }>(
        `SELECT ${day}, blob3 AS client, SUM(_sample_interval) AS n
         FROM ${cfg.dataset} WHERE ${since} GROUP BY day, client ORDER BY day`,
      ),
      run<DayRow & { cls: string }>(
        `SELECT ${day}, blob4 AS cls, SUM(_sample_interval) AS n
         FROM ${cfg.dataset} WHERE ${since} GROUP BY day, cls ORDER BY day`,
      ),
      run<{ route: string; n: unknown; p95: unknown }>(
        `SELECT blob1 AS route, SUM(_sample_interval) AS n,
                quantileWeighted(0.95)(double2, _sample_interval) AS p95
         FROM ${cfg.dataset} WHERE ${since} GROUP BY route ORDER BY n DESC LIMIT 25`,
      ),
      run<{ route: string; cls: string; n: unknown }>(
        `SELECT blob1 AS route, blob4 AS cls, SUM(_sample_interval) AS n
         FROM ${cfg.dataset} WHERE ${since} GROUP BY route, cls LIMIT 500`,
      ),
    ]);

    const errors = new Map<string, { e4xx: number; e5xx: number }>();
    for (const r of routeStatus) {
      const entry = errors.get(r.route) ?? { e4xx: 0, e5xx: 0 };
      if (r.cls === '4xx') entry.e4xx += num(r.n);
      if (r.cls === '5xx') entry.e5xx += num(r.n);
      errors.set(r.route, entry);
    }

    return c.json({
      configured: true,
      days,
      byClient: byClient.map((r) => ({ day: r.day.slice(0, 10), client: r.client, n: num(r.n) })),
      byStatus: byStatus.map((r) => ({ day: r.day.slice(0, 10), cls: r.cls, n: num(r.n) })),
      routes: routeStats.map((r) => ({
        route: r.route,
        n: num(r.n),
        p95Ms: Math.round(num(r.p95)),
        e4xx: errors.get(r.route)?.e4xx ?? 0,
        e5xx: errors.get(r.route)?.e5xx ?? 0,
      })),
    });
  } catch (err) {
    console.error('ops requests query failed', err);
    return c.json(
      { configured: true, days, error: err instanceof Error ? err.message : 'query_failed' },
      502,
    );
  }
});

/** Default 60, clamped to 5–1440 (24h). */
function clampMinutes(raw: string | undefined): number {
  return Math.min(1440, Math.max(5, Math.floor(Number(raw ?? 60)) || 60));
}

/**
 * Per Worker version over the last `minutes`: requests, 5xx rate and p95
 * latency, for comparing a canary against the version it replaces. Same
 * weighting as `/requests` (`_sample_interval`); version id is blob5.
 * Points written before the column existed have no blob5 and group as 'unknown'.
 */
opsRoutes.get('/versions', async (c) => {
  const minutes = clampMinutes(c.req.query('minutes'));
  const cfg = analyticsConfig(c.env);
  if (!cfg) return c.json({ configured: false, minutes });

  try {
    const rows = await queryAnalytics<{
      version: string;
      n: unknown;
      e5xx: unknown;
      p95: unknown;
    }>(
      cfg,
      `SELECT blob5 AS version, SUM(_sample_interval) AS n,
              sumIf(_sample_interval, blob4 = '5xx') AS e5xx,
              quantileWeighted(0.95)(double2, _sample_interval) AS p95
       FROM ${cfg.dataset} WHERE timestamp > NOW() - INTERVAL '${minutes}' MINUTE
       GROUP BY version ORDER BY n DESC LIMIT 50`,
    );
    return c.json({
      configured: true,
      minutes,
      versions: rows.map((r) => {
        const n = num(r.n);
        const e5xx = num(r.e5xx);
        return {
          version: r.version || 'unknown',
          n,
          e5xx,
          rate5xx: n > 0 ? e5xx / n : 0,
          p95Ms: Math.round(num(r.p95)),
        };
      }),
    });
  } catch (err) {
    console.error('ops versions query failed', err);
    return c.json(
      { configured: true, minutes, error: err instanceof Error ? err.message : 'query_failed' },
      502,
    );
  }
});

opsRoutes.get('/', (c) => c.html(opsDashboardHtml));
