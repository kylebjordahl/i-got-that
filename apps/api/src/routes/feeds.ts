import {
  and,
  asc,
  calendarEvents,
  eq,
  externalAccounts,
  familyMemberFeeds,
  familyMembers,
  feeds,
  getDb,
  inArray,
  linkBaselineChanges,
  linkRules,
  isNotNull,
  memberCalendars,
  sourceEvents,
  tasks,
} from '@igt/db';
import {
  CreateBaselineChangeInput,
  CreateFeedInput,
  CreateLinkRuleInput,
  MemberFeedLinkInput,
  OverrideMatchField,
  OverrideMatchOp,
  OverrideOutcome,
  ReorderLinkRulesInput,
  ReorderMemberFeedLinksInput,
  UpdateBaselineChangeInput,
  UpdateFeedInput,
  UpdateLinkRuleInput,
  UpdateMemberFeedLinkInput,
  validateOverrideRuleShape,
} from '@igt/domain';
import { z } from 'zod';

/** Cross-field validation of a merged (PATCHed) rule shape. */
const MergedRuleShape = z
  .object({
    matchField: OverrideMatchField,
    matchOp: OverrideMatchOp,
    matchValue: z.string().nullable().optional(),
    outcome: OverrideOutcome,
    params: z.unknown().optional(),
  })
  .superRefine(validateOverrideRuleShape);
import { fetchGoogleFreeBusy } from '@igt/ical';
import { Hono } from 'hono';
import type { Bindings, HonoEnv } from '../env.js';
import { resolveAccountCredential } from '../lib/account-credentials.js';
import { runChunked } from '../lib/d1.js';
import { googleRefresherFor } from '../lib/google-oauth.js';
import { buildKekKeySet } from '../lib/secrets.js';
import {
  assertSafeOutboundUrl,
  createGuardedFetch,
  outboundPolicy,
  UnsafeOutboundUrlError,
} from '../lib/outbound-url.js';
import { requireAdmin, requireFamilyMember } from '../middleware/auth.js';
import { ingestFeed } from '../services/ingest.js';
import { enqueueReconcile } from '../services/mirror.js';
import {
  ingestSecrets,
  type PipelineResult,
  resynthesizeFeed,
  runPipeline,
} from '../services/pipeline.js';
import { isRouted } from '../services/synthesis.js';

/**
 * Creation-time probe for busy feeds: verify the target calendar actually
 * answers `freebusy.query` for this account BEFORE the feed row exists, so a
 * missing "share as see-only-free/busy" grant (or a pre-freebusy-scope token)
 * surfaces as an actionable setup error instead of a feed stuck in 'error'.
 * Returns null on success, else a short reason string.
 */
async function probeFreeBusy(
  db: ReturnType<typeof getDb>,
  env: Bindings,
  accountId: string,
  calendarId: string,
): Promise<string | null> {
  try {
    const credential = await resolveAccountCredential(db, buildKekKeySet(env), accountId);
    if (!credential || credential.kind !== 'oauth') return 'no_account_credential';
    const refresh = googleRefresherFor(env);
    const accessToken =
      credential.accessToken ??
      (credential.refreshToken && refresh
        ? await refresh(credential.refreshToken)
        : undefined);
    if (!accessToken) return 'no_access_token';
    const now = new Date();
    await fetchGoogleFreeBusy(accessToken, calendarId, {
      windowStart: now,
      windowEnd: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'freebusy_probe_failed';
  }
}

/**
 * A timezone some calendar in the family has reported, for a feed that has none
 * of its own (free/busy never says). The linked members' target calendars come
 * first, then any other target calendar, then any other feed.
 */
async function familyTimezone(
  db: ReturnType<typeof getDb>,
  familyId: string,
  feedId: string,
): Promise<string | null> {
  const linked = await db
    .select({ memberId: familyMemberFeeds.familyMemberId })
    .from(familyMemberFeeds)
    .where(eq(familyMemberFeeds.feedId, feedId));
  const calendars = await db
    .select({ memberId: memberCalendars.familyMemberId, timezone: memberCalendars.timezone })
    .from(memberCalendars)
    .where(and(eq(memberCalendars.familyId, familyId), isNotNull(memberCalendars.timezone)));
  const own = calendars.find((cal) => linked.some((l) => l.memberId === cal.memberId));
  if (own ?? calendars[0]) return (own ?? calendars[0])!.timezone;
  const other = await db
    .select({ timezone: feeds.timezone })
    .from(feeds)
    .where(and(eq(feeds.familyId, familyId), isNotNull(feeds.timezone)))
    .limit(1);
  return other[0]?.timezone ?? null;
}

/** Mounted under /families/:familyId/feeds (auth applied by parent router). */
export const feedRoutes = new Hono<HonoEnv>();
feedRoutes.use('*', requireFamilyMember);

/**
 * Create an input feed (admin). A public ICS URL (`kind: 'ics'`), or a calendar
 * from a connected external account (`kind: 'caldav' | 'google'`). Account-backed
 * feeds require the caller to be the account's owner, and the account kind must
 * match (google account → google feed; caldav/icloud account → caldav feed).
 */
feedRoutes.post('/', requireAdmin, async (c) => {
  const parsed = CreateFeedInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const d = parsed.data;

  const values: typeof feeds.$inferInsert = {
    familyId,
    kind: d.kind,
    mode: d.mode,
    routed: d.routed,
    refreshMinutes: d.refreshMinutes,
    url: null,
    externalAccountId: null,
    sourceCalendarId: null,
    sourceCalendarName: null,
  };

  // Both the ICS url and a CalDAV collection url are dereferenced server-side,
  // so they have to clear the outbound policy before the row exists. (The
  // guarded fetch re-checks at request time; this is what makes the failure a
  // 400 at setup instead of a feed silently stuck in 'error'.) A Google
  // `sourceCalendarId` is a calendar id, not a URL — nothing to vet.
  const unsafe = (err: UnsafeOutboundUrlError, path: string) =>
    c.json({ error: 'unsafe_url', reason: err.reason, path }, 400);

  if (d.kind === 'ics') {
    try {
      assertSafeOutboundUrl(d.url!, outboundPolicy(c.env));
    } catch (err) {
      if (err instanceof UnsafeOutboundUrlError) return unsafe(err, 'url');
      throw err;
    }
    values.url = d.url ?? null;
    // Optional display title; blank ⇒ backfilled from X-WR-CALNAME on first sync.
    values.sourceCalendarName = d.name ?? null;
  } else {
    // Owner-only: only the account's owner may draw its calendars into a feed.
    const account = (
      await db
        .select()
        .from(externalAccounts)
        .where(
          and(
            eq(externalAccounts.id, d.externalAccountId!),
            eq(externalAccounts.userId, c.get('user').id),
          ),
        )
        .limit(1)
    )[0];
    if (!account) return c.json({ error: 'account_not_found' }, 404);
    const expectedKind = account.kind === 'google' ? 'google' : 'caldav';
    if (d.kind !== expectedKind) return c.json({ error: 'account_kind_mismatch' }, 400);
    if (d.kind === 'caldav') {
      try {
        assertSafeOutboundUrl(d.sourceCalendarId!, outboundPolicy(c.env));
      } catch (err) {
        if (err instanceof UnsafeOutboundUrlError) return unsafe(err, 'sourceCalendarId');
        throw err;
      }
    }
    // Busy feeds point at a calendar shared to this account as free/busy-only
    // (it won't appear in the account's own calendarList) — probe the grant now
    // so a mis-set share fails the creation with guidance, not the first sync.
    if (d.mode === 'busy') {
      const probeError = await probeFreeBusy(db, c.env, account.id, d.sourceCalendarId!);
      if (probeError) {
        return c.json({ error: 'freebusy_unavailable', detail: probeError }, 400);
      }
    }
    values.externalAccountId = account.id;
    values.sourceCalendarId = d.sourceCalendarId ?? null;
    values.sourceCalendarName = d.sourceCalendarName ?? null;
  }

  const feed = (await db.insert(feeds).values(values).returning())[0]!;
  return c.json({ feed }, 201);
});

/**
 * Update an input feed's config (admin). Only `mode` / `routed` /
 * `ignoreFullDays` / `refreshMinutes` / `status` / `timezone` / `sourceCalendarName` are
 * editable — the source (ICS url or the account's target calendar) is
 * immutable; change it by deleting and recreating the feed. A mode or
 * routing change resynthesizes the feed (both drive the whole pipeline
 * shape); a timezone change re-ingests it (source_events' own dtstart/dtend
 * may need reinterpreting, not just resynthesizing); a name change
 * resynthesizes so already-generated baseline/busy events pick up the new
 * label right away, as does an `ignoreFullDays` change.
 */
feedRoutes.patch('/:feedId', requireAdmin, async (c) => {
  const parsed = UpdateFeedInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const feed = (
    await db
      .select()
      .from(feeds)
      .where(and(eq(feeds.id, feedId), eq(feeds.familyId, familyId)))
      .limit(1)
  )[0];
  if (!feed) return c.json({ error: 'not_found' }, 404);

  const d = parsed.data;
  // The busy keyspace (interval-derived source events, `fb:` synthKeys) is
  // incompatible with the UID-keyed standard/exception pipelines — a mode
  // transition would strand rows on both sides. Recreate the feed instead.
  if (
    d.mode !== undefined &&
    d.mode !== feed.mode &&
    (d.mode === 'busy' || feed.mode === 'busy')
  ) {
    return c.json({ error: 'busy_mode_immutable' }, 400);
  }
  // Routing only means anything on a standard feed. Asking for both at once is
  // a contradiction and gets a 400; moving an already-routed feed off standard
  // just clears the flag (its `keep` rules stay, so switching back restores the
  // routing rather than making the admin rebuild it).
  const mode = d.mode ?? feed.mode;
  if (d.routed === true && mode !== 'standard') {
    return c.json({ error: 'routing_requires_standard_feed' }, 400);
  }
  const routed = mode === 'standard' ? (d.routed ?? feed.routed) : false;
  const routingChanged = routed !== feed.routed;

  if (d.ignoreFullDays === true && mode !== 'busy') {
    return c.json({ error: 'ignore_full_days_requires_busy_feed' }, 400);
  }
  const ignoreFullDaysChanged =
    d.ignoreFullDays !== undefined && d.ignoreFullDays !== feed.ignoreFullDays;
  // "Midnight to midnight" is meaningless without a zone, and guessing UTC would
  // look like a switch that does nothing, so refuse to turn it on without one.
  let timezone = d.timezone;
  if (ignoreFullDaysChanged && d.ignoreFullDays && !(timezone ?? feed.timezone)) {
    timezone = await familyTimezone(db, familyId, feed.id);
    if (!timezone) return c.json({ error: 'timezone_required' }, 400);
  }

  const timezoneChanged = timezone !== undefined && timezone !== feed.timezone;
  const set: Partial<typeof feeds.$inferInsert> = {};
  if (d.mode !== undefined) set.mode = d.mode;
  if (routingChanged) set.routed = routed;
  if (d.refreshMinutes !== undefined) set.refreshMinutes = d.refreshMinutes;
  if (d.status !== undefined) {
    set.status = d.status;
    // Taking a feed out of 'error' by hand is a fresh start: leaving the
    // failure count behind would have the cron's backoff still pacing the next
    // poll off a fault the admin has just declared fixed.
    if (d.status !== 'error') {
      set.consecutiveFailures = 0;
      set.lastErrorMessage = null;
      set.suspiciousSweepCount = 0;
      set.suspiciousSince = null;
    }
  }
  if (timezone !== undefined) set.timezone = timezone;
  if (ignoreFullDaysChanged) set.ignoreFullDays = d.ignoreFullDays;
  const nameChanged =
    d.sourceCalendarName !== undefined && d.sourceCalendarName !== feed.sourceCalendarName;
  if (nameChanged) set.sourceCalendarName = d.sourceCalendarName;
  if (timezoneChanged) {
    // The ICS document itself may be byte-for-byte unchanged (this is a
    // manual correction, not a source-side edit) — clear the etag so the
    // re-ingest below can't 304 its way out of reinterpreting the feed's
    // already-stored (wrong) floating-time occurrences.
    set.etag = null;
  }
  if (Object.keys(set).length > 0) {
    await db.update(feeds).set(set).where(eq(feeds.id, feed.id));
  }

  let updated = (await db.select().from(feeds).where(eq(feeds.id, feed.id)).limit(1))[0]!;
  if (timezoneChanged) {
    try {
      await ingestFeed(db, updated, ingestSecrets(c.env));
    } catch {
      // swallow — ingestFeed already marked the feed 'error'; admin can retry via /refresh.
    }
    updated = (await db.select().from(feeds).where(eq(feeds.id, feed.id)).limit(1))[0]!;
  }
  if (
    (d.mode !== undefined && d.mode !== feed.mode) ||
    routingChanged ||
    timezoneChanged ||
    ignoreFullDaysChanged ||
    nameChanged
  ) {
    await resynthesizeFeed(c, db, updated);
  }
  return c.json({ feed: updated });
});

/** List a family's feeds. */
feedRoutes.get('/', async (c) => {
  const rows = await getDb(c.env.DB)
    .select({
      id: feeds.id,
      familyId: feeds.familyId,
      kind: feeds.kind,
      url: feeds.url,
      externalAccountId: feeds.externalAccountId,
      sourceCalendarId: feeds.sourceCalendarId,
      sourceCalendarName: feeds.sourceCalendarName,
      mode: feeds.mode,
      routed: feeds.routed,
      ignoreFullDays: feeds.ignoreFullDays,
      timezone: feeds.timezone,
      refreshMinutes: feeds.refreshMinutes,
      etag: feeds.etag,
      lastSyncedAt: feeds.lastSyncedAt,
      lastRefreshRequestedAt: feeds.lastRefreshRequestedAt,
      status: feeds.status,
      // Why a feed is in 'error'. Without it a feed that has quietly stopped
      // ingesting is indistinguishable from one with nothing new to report.
      lastErrorMessage: feeds.lastErrorMessage,
      createdAt: feeds.createdAt,
      // Account-backed feeds only: the connected account's kind, so the
      // client can distinguish "iCloud Calendar" from a generic "CalDAV
      // Calendar" (both collapse to feed kind 'caldav').
      accountKind: externalAccounts.kind,
    })
    .from(feeds)
    .leftJoin(externalAccounts, eq(externalAccounts.id, feeds.externalAccountId))
    .where(eq(feeds.familyId, c.get('member').familyId));
  return c.json({ feeds: rows });
});

/**
 * Reorder one member's feed links by priority (admin): every link id of that
 * member exactly once, in the new order (index 0 = highest priority). Priority
 * breaks conflict ties on that member's unified calendar — the earlier link
 * wins and the later one is masked (manual events always outrank feeds).
 * Persist-only for now; conflict resolution keys off these positions once it
 * lands.
 */
feedRoutes.put('/member-links/order', requireAdmin, async (c) => {
  const parsed = ReorderMemberFeedLinksInput.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const { familyMemberId, linkIds } = parsed.data;

  const existing = await db
    .select({ id: familyMemberFeeds.id })
    .from(familyMemberFeeds)
    .where(
      and(
        eq(familyMemberFeeds.familyId, familyId),
        eq(familyMemberFeeds.familyMemberId, familyMemberId),
      ),
    );
  const existingIds = new Set(existing.map((l) => l.id));
  if (
    linkIds.length !== existing.length ||
    !linkIds.every((id) => existingIds.has(id)) ||
    new Set(linkIds).size !== linkIds.length
  ) {
    return c.json({ error: 'order_mismatch' }, 400);
  }

  for (let i = 0; i < linkIds.length; i++) {
    await db
      .update(familyMemberFeeds)
      .set({ position: i })
      .where(
        and(
          eq(familyMemberFeeds.id, linkIds[i]!),
          eq(familyMemberFeeds.familyId, familyId),
        ),
      );
  }

  const rows = await db
    .select({ id: familyMemberFeeds.id, position: familyMemberFeeds.position })
    .from(familyMemberFeeds)
    .where(
      and(
        eq(familyMemberFeeds.familyId, familyId),
        eq(familyMemberFeeds.familyMemberId, familyMemberId),
      ),
    )
    .orderBy(asc(familyMemberFeeds.position));
  return c.json({ links: rows });
});

/** Link a member to a feed, with an optional baseline for exception feeds (admin). */
feedRoutes.post('/:feedId/member-links', requireAdmin, async (c) => {
  const parsed = MemberFeedLinkInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');

  // Tenancy: both the feed and the member must belong to this family.
  const feed = (
    await db
      .select()
      .from(feeds)
      .where(and(eq(feeds.id, feedId), eq(feeds.familyId, familyId)))
      .limit(1)
  )[0];
  const member = (
    await db
      .select()
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.id, parsed.data.familyMemberId),
          eq(familyMembers.familyId, familyId),
        ),
      )
      .limit(1)
  )[0];
  if (!feed || !member) return c.json({ error: 'not_found' }, 404);

  // Append the new link at the end of this member's priority order (lowest
  // priority) — admins reorder afterwards via PUT /feeds/member-links/order.
  const memberLinks = await db
    .select({ position: familyMemberFeeds.position })
    .from(familyMemberFeeds)
    .where(eq(familyMemberFeeds.familyMemberId, parsed.data.familyMemberId));
  const nextPosition = memberLinks.reduce((m, l) => Math.max(m, l.position + 1), 0);

  const link = (
    await db
      .insert(familyMemberFeeds)
      .values({
        familyId,
        feedId,
        familyMemberId: parsed.data.familyMemberId,
        position: nextPosition,
        weekdayMask: parsed.data.weekdayMask ?? null,
        dayStart: parsed.data.dayStart ?? null,
        dayEnd: parsed.data.dayEnd ?? null,
        location: parsed.data.location ?? null,
        locationGeo: parsed.data.locationGeo ?? null,
      })
      .returning()
  )[0]!;

  // Synthesize the new link's events right away (its rules can refine later).
  await resynthesizeFeed(c, db, feed);
  return c.json({ link }, 201);
});

/** List a feed's member links (with each member's name). */
feedRoutes.get('/:feedId/member-links', async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .select({
      id: familyMemberFeeds.id,
      familyMemberId: familyMemberFeeds.familyMemberId,
      memberRelation: familyMembers.relationName,
      position: familyMemberFeeds.position,
      weekdayMask: familyMemberFeeds.weekdayMask,
      dayStart: familyMemberFeeds.dayStart,
      dayEnd: familyMemberFeeds.dayEnd,
      location: familyMemberFeeds.location,
      locationGeo: familyMemberFeeds.locationGeo,
      defaultTaskType: familyMemberFeeds.defaultTaskType,
      defaultDropoffWindowMin: familyMemberFeeds.defaultDropoffWindowMin,
      defaultPickupWindowMin: familyMemberFeeds.defaultPickupWindowMin,
      active: familyMemberFeeds.active,
    })
    .from(familyMemberFeeds)
    .innerJoin(familyMembers, eq(familyMembers.id, familyMemberFeeds.familyMemberId))
    .where(
      and(
        eq(familyMemberFeeds.feedId, c.req.param('feedId')),
        eq(familyMemberFeeds.familyId, c.get('member').familyId),
      ),
    );
  return c.json({ links: rows });
});

/** Helper: load a link scoped to the feed + family. */
async function loadLink(
  db: ReturnType<typeof getDb>,
  familyId: string,
  feedId: string,
  linkId: string,
) {
  return (
    await db
      .select()
      .from(familyMemberFeeds)
      .where(
        and(
          eq(familyMemberFeeds.id, linkId),
          eq(familyMemberFeeds.feedId, feedId),
          eq(familyMemberFeeds.familyId, familyId),
        ),
      )
      .limit(1)
  )[0];
}

/** Update a link's baseline/config (admin), then resynthesize. */
feedRoutes.patch('/:feedId/member-links/:linkId', requireAdmin, async (c) => {
  const parsed = UpdateMemberFeedLinkInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);

  const d = parsed.data;
  const set: Partial<typeof familyMemberFeeds.$inferInsert> = {};
  if (d.weekdayMask !== undefined) set.weekdayMask = d.weekdayMask;
  if (d.dayStart !== undefined) set.dayStart = d.dayStart;
  if (d.dayEnd !== undefined) set.dayEnd = d.dayEnd;
  if (d.location !== undefined) set.location = d.location;
  if (d.locationGeo !== undefined) set.locationGeo = d.locationGeo;
  if (d.active !== undefined) set.active = d.active;
  if (Object.keys(set).length > 0) {
    await db.update(familyMemberFeeds).set(set).where(eq(familyMemberFeeds.id, link.id));
  }

  // A deactivated link's synthesized events are no longer desired.
  if (d.active === false) {
    await db
      .delete(calendarEvents)
      .where(
        and(
          eq(calendarEvents.linkId, link.id),
          eq(calendarEvents.provenance, 'synthesized'),
        ),
      );
  }

  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
  if (feed) await resynthesizeFeed(c, db, feed);

  const updated = await loadLink(db, familyId, feedId, link.id);
  return c.json({ link: updated });
});

/**
 * Remove a link (admin). Its synthesized events + pending decisions cascade;
 * that member's event-derived tasks (any status) are removed explicitly, and
 * the family mirror reconcile cancels the remote copies.
 *
 * Removing the feed's *last* link deletes the feed too (its source events and
 * any remaining decisions cascade). Unlinking is the app's only way to remove
 * a calendar, and a feed nobody is linked to has no purpose — but it used to
 * stay behind, re-ingested every tick (and for an account feed whose account
 * is gone, failing every tick) forever.
 */
feedRoutes.delete('/:feedId/member-links/:linkId', requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);

  // Collect the link's event ids before the cascade removes them.
  const linkEvents = await db
    .select({ id: calendarEvents.id })
    .from(calendarEvents)
    .where(eq(calendarEvents.linkId, link.id));
  const eventIds = linkEvents.map((e) => e.id);

  await db.delete(familyMemberFeeds).where(eq(familyMemberFeeds.id, link.id));
  const remaining = await db
    .select({ id: familyMemberFeeds.id })
    .from(familyMemberFeeds)
    .where(eq(familyMemberFeeds.feedId, feedId))
    .limit(1);
  if (remaining.length === 0) {
    await db.delete(feeds).where(and(eq(feeds.id, feedId), eq(feeds.familyId, familyId)));
  }
  if (eventIds.length > 0) {
    // Deleting the tasks also cascades their claimed events off the owners'
    // calendars; the family reconcile then cancels every remote copy. Chunked
    // because a link's window holds far more events than D1 will bind at once.
    await runChunked(eventIds, (chunk) =>
      db.delete(tasks).where(inArray(tasks.calendarEventId, chunk)),
    );
  }
  enqueueReconcile(c, { kind: 'family', familyId });
  return c.json({ ok: true });
});

// --- Dated baseline changes (exception links) --------------------------------

/** HH:MM strings compare correctly as text. */
function hoursInvalid(dayStart: string, dayEnd: string) {
  return dayEnd <= dayStart
    ? ({ error: 'day_end_before_start' } as const)
    : null;
}

/** List a link's scheduled baseline-hour changes, earliest first. */
feedRoutes.get('/:feedId/member-links/:linkId/baseline-changes', async (c) => {
  const db = getDb(c.env.DB);
  const link = await loadLink(
    db,
    c.get('member').familyId,
    c.req.param('feedId'),
    c.req.param('linkId'),
  );
  if (!link) return c.json({ error: 'not_found' }, 404);
  const rows = await db
    .select()
    .from(linkBaselineChanges)
    .where(eq(linkBaselineChanges.linkId, link.id))
    .orderBy(asc(linkBaselineChanges.effectiveFrom));
  return c.json({ changes: rows });
});

/** Schedule a baseline-hours change from a date on (admin), then resynthesize. */
feedRoutes.post('/:feedId/member-links/:linkId/baseline-changes', requireAdmin, async (c) => {
  const parsed = CreateBaselineChangeInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);
  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0]!;
  if (feed.mode !== 'exception') {
    return c.json({ error: 'baseline_requires_exception_feed' }, 400);
  }

  const d = parsed.data;
  const bad = hoursInvalid(d.dayStart, d.dayEnd);
  if (bad) return c.json(bad, 400);
  const clash = (
    await db
      .select({ id: linkBaselineChanges.id })
      .from(linkBaselineChanges)
      .where(
        and(
          eq(linkBaselineChanges.linkId, link.id),
          eq(linkBaselineChanges.effectiveFrom, d.effectiveFrom),
        ),
      )
      .limit(1)
  )[0];
  if (clash) return c.json({ error: 'date_taken' }, 409);

  const change = (
    await db
      .insert(linkBaselineChanges)
      .values({ familyId, linkId: link.id, ...d })
      .returning()
  )[0]!;

  await resynthesizeFeed(c, db, feed);
  return c.json({ change }, 201);
});

/** Update a scheduled baseline change (admin); the merged hours are re-checked. */
feedRoutes.patch(
  '/:feedId/member-links/:linkId/baseline-changes/:changeId',
  requireAdmin,
  async (c) => {
    const parsed = UpdateBaselineChangeInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
    }
    const db = getDb(c.env.DB);
    const familyId = c.get('member').familyId;
    const feedId = c.req.param('feedId');
    const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
    if (!link) return c.json({ error: 'not_found' }, 404);

    const change = (
      await db
        .select()
        .from(linkBaselineChanges)
        .where(
          and(
            eq(linkBaselineChanges.id, c.req.param('changeId')),
            eq(linkBaselineChanges.linkId, link.id),
          ),
        )
        .limit(1)
    )[0];
    if (!change) return c.json({ error: 'change_not_found' }, 404);

    const merged = { ...change, ...parsed.data };
    const bad = hoursInvalid(merged.dayStart, merged.dayEnd);
    if (bad) return c.json(bad, 400);
    if (merged.effectiveFrom !== change.effectiveFrom) {
      const clash = (
        await db
          .select({ id: linkBaselineChanges.id })
          .from(linkBaselineChanges)
          .where(
            and(
              eq(linkBaselineChanges.linkId, link.id),
              eq(linkBaselineChanges.effectiveFrom, merged.effectiveFrom),
            ),
          )
          .limit(1)
      )[0];
      if (clash) return c.json({ error: 'date_taken' }, 409);
    }

    const updated = (
      await db
        .update(linkBaselineChanges)
        .set({
          effectiveFrom: merged.effectiveFrom,
          dayStart: merged.dayStart,
          dayEnd: merged.dayEnd,
        })
        .where(eq(linkBaselineChanges.id, change.id))
        .returning()
    )[0]!;

    const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
    if (feed) await resynthesizeFeed(c, db, feed);
    return c.json({ change: updated });
  },
);

/** Remove a scheduled baseline change (admin); those days fall back a step. */
feedRoutes.delete(
  '/:feedId/member-links/:linkId/baseline-changes/:changeId',
  requireAdmin,
  async (c) => {
    const db = getDb(c.env.DB);
    const familyId = c.get('member').familyId;
    const feedId = c.req.param('feedId');
    const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
    if (!link) return c.json({ error: 'not_found' }, 404);

    const deleted = (
      await db
        .delete(linkBaselineChanges)
        .where(
          and(
            eq(linkBaselineChanges.id, c.req.param('changeId')),
            eq(linkBaselineChanges.linkId, link.id),
          ),
        )
        .returning()
    )[0];
    if (!deleted) return c.json({ error: 'change_not_found' }, 404);

    const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
    if (feed) await resynthesizeFeed(c, db, feed);
    return c.json({ ok: true });
  },
);

// --- Override rules (the link's event pipeline) ------------------------------

/**
 * Which outcomes a feed's links accept. An exception feed's rules shape its
 * baseline day (or add an event alongside it); a routed feed's rules only
 * `keep` — they decide which member a shared calendar's event belongs to. A
 * plain standard feed passes everything through and has no rules at all.
 */
function outcomeAllowed(
  feed: Pick<typeof feeds.$inferSelect, 'mode' | 'routed'>,
  outcome: OverrideOutcome,
): boolean {
  return outcome === 'keep' ? isRouted(feed) : feed.mode === 'exception';
}

/** The 400 for a rule whose outcome doesn't belong on this feed. */
function outcomeRejection(outcome: OverrideOutcome) {
  return outcome === 'keep'
    ? ({ error: 'outcome_requires_routed_feed' } as const)
    : ({ error: 'outcome_requires_exception_feed' } as const);
}

/** List a link's rules in pipeline order. */
feedRoutes.get('/:feedId/member-links/:linkId/rules', async (c) => {
  const db = getDb(c.env.DB);
  const link = await loadLink(
    db,
    c.get('member').familyId,
    c.req.param('feedId'),
    c.req.param('linkId'),
  );
  if (!link) return c.json({ error: 'not_found' }, 404);
  const rows = await db
    .select()
    .from(linkRules)
    .where(eq(linkRules.linkId, link.id))
    .orderBy(asc(linkRules.position));
  return c.json({ rules: rows });
});

/** Insert a rule into the pipeline (admin); omitted position appends. */
feedRoutes.post('/:feedId/member-links/:linkId/rules', requireAdmin, async (c) => {
  const parsed = CreateLinkRuleInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);
  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0]!;

  const d = parsed.data;
  if (!outcomeAllowed(feed, d.outcome)) {
    return c.json(outcomeRejection(d.outcome), 400);
  }

  const existing = await db
    .select()
    .from(linkRules)
    .where(eq(linkRules.linkId, link.id))
    .orderBy(asc(linkRules.position));
  const position = Math.min(d.position ?? existing.length, existing.length);

  // Shift everything at/after the insert position down one.
  for (let i = existing.length - 1; i >= position; i--) {
    await db
      .update(linkRules)
      .set({ position: i + 1 })
      .where(eq(linkRules.id, existing[i]!.id));
  }
  const rule = (
    await db
      .insert(linkRules)
      .values({
        familyId,
        linkId: link.id,
        position,
        matchField: d.matchField,
        matchOp: d.matchOp,
        matchValue: d.matchValue ?? null,
        outcome: d.outcome,
        params: (d.params as Record<string, unknown> | undefined) ?? null,
      })
      .returning()
  )[0]!;

  await resynthesizeFeed(c, db, feed);
  return c.json({ rule }, 201);
});

/** Update a rule (admin); the merged shape is re-validated. */
feedRoutes.patch('/:feedId/member-links/:linkId/rules/:ruleId', requireAdmin, async (c) => {
  const parsed = UpdateLinkRuleInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);
  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0]!;

  const rule = (
    await db
      .select()
      .from(linkRules)
      .where(
        and(eq(linkRules.id, c.req.param('ruleId')), eq(linkRules.linkId, link.id)),
      )
      .limit(1)
  )[0];
  if (!rule) return c.json({ error: 'rule_not_found' }, 404);

  const d = parsed.data;
  const merged = {
    matchField: d.matchField ?? rule.matchField,
    matchOp: d.matchOp ?? rule.matchOp,
    matchValue: 'matchValue' in d ? (d.matchValue ?? null) : rule.matchValue,
    outcome: d.outcome ?? rule.outcome,
    params: 'params' in d ? (d.params ?? undefined) : (rule.params ?? undefined),
  };
  if (!outcomeAllowed(feed, merged.outcome)) {
    return c.json(outcomeRejection(merged.outcome), 400);
  }
  // Re-run the cross-field checks against the merged rule shape.
  const mergedCheck = MergedRuleShape.safeParse(merged);
  if (!mergedCheck.success) {
    return c.json({ error: 'invalid', issues: mergedCheck.error.issues }, 400);
  }

  const set: Partial<typeof linkRules.$inferInsert> = {};
  if ('matchField' in d) set.matchField = d.matchField;
  if ('matchOp' in d) set.matchOp = d.matchOp;
  if ('matchValue' in d) set.matchValue = d.matchValue ?? null;
  if ('outcome' in d) set.outcome = d.outcome;
  if ('params' in d) set.params = (d.params as Record<string, unknown> | null) ?? null;
  const updated = (
    await db.update(linkRules).set(set).where(eq(linkRules.id, rule.id)).returning()
  )[0]!;

  await resynthesizeFeed(c, db, feed);
  return c.json({ rule: updated });
});

/** Delete a rule (admin) and close the pipeline gap. */
feedRoutes.delete('/:feedId/member-links/:linkId/rules/:ruleId', requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);

  const deleted = (
    await db
      .delete(linkRules)
      .where(
        and(eq(linkRules.id, c.req.param('ruleId')), eq(linkRules.linkId, link.id)),
      )
      .returning()
  )[0];
  if (!deleted) return c.json({ error: 'rule_not_found' }, 404);

  const remaining = await db
    .select()
    .from(linkRules)
    .where(eq(linkRules.linkId, link.id))
    .orderBy(asc(linkRules.position));
  for (let i = 0; i < remaining.length; i++) {
    if (remaining[i]!.position !== i) {
      await db.update(linkRules).set({ position: i }).where(eq(linkRules.id, remaining[i]!.id));
    }
  }

  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
  if (feed) await resynthesizeFeed(c, db, feed);
  return c.json({ ok: true });
});

/** Reorder the whole pipeline (admin): every rule id exactly once, new order. */
feedRoutes.put('/:feedId/member-links/:linkId/rules/order', requireAdmin, async (c) => {
  const parsed = ReorderLinkRulesInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const link = await loadLink(db, familyId, feedId, c.req.param('linkId'));
  if (!link) return c.json({ error: 'not_found' }, 404);

  const existing = await db
    .select()
    .from(linkRules)
    .where(eq(linkRules.linkId, link.id));
  const existingIds = new Set(existing.map((r) => r.id));
  const requested = parsed.data.ruleIds;
  if (
    requested.length !== existing.length ||
    !requested.every((id) => existingIds.has(id)) ||
    new Set(requested).size !== requested.length
  ) {
    return c.json({ error: 'order_mismatch' }, 400);
  }

  for (let i = 0; i < requested.length; i++) {
    await db.update(linkRules).set({ position: i }).where(eq(linkRules.id, requested[i]!));
  }

  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
  if (feed) await resynthesizeFeed(c, db, feed);

  const rules = await db
    .select()
    .from(linkRules)
    .where(eq(linkRules.linkId, link.id))
    .orderBy(asc(linkRules.position));
  return c.json({ rules });
});

// --- Source events (dismiss / restore) ---------------------------------------

/** Load a source event scoped to its feed + family. */
async function loadEvent(
  db: ReturnType<typeof getDb>,
  familyId: string,
  feedId: string,
  eventId: string,
) {
  return (
    await db
      .select()
      .from(sourceEvents)
      .where(
        and(
          eq(sourceEvents.id, eventId),
          eq(sourceEvents.feedId, feedId),
          eq(sourceEvents.familyId, familyId),
        ),
      )
      .limit(1)
  )[0];
}

/**
 * Mark a feed event unneeded (admin) — e.g. an erroneous closure. The
 * resynthesis removes anything it produced (its synthesized events cascade
 * their tasks; a cancel-day it caused is undone; its pending decision goes).
 */
feedRoutes.post('/:feedId/events/:eventId/dismiss', requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const eventId = c.req.param('eventId');
  const event = await loadEvent(db, familyId, feedId, eventId);
  if (!event) return c.json({ error: 'not_found' }, 404);

  await db.update(sourceEvents).set({ dismissedAt: new Date() }).where(eq(sourceEvents.id, eventId));

  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
  if (feed) await resynthesizeFeed(c, db, feed);
  return c.json({ ok: true });
});

/** Restore a previously-dismissed feed event (admin) + resynthesize. */
feedRoutes.post('/:feedId/events/:eventId/restore', requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');
  const eventId = c.req.param('eventId');
  const event = await loadEvent(db, familyId, feedId, eventId);
  if (!event) return c.json({ error: 'not_found' }, 404);

  await db
    .update(sourceEvents)
    .set({ dismissedAt: null })
    .where(eq(sourceEvents.id, eventId));

  const feed = (await db.select().from(feeds).where(eq(feeds.id, feedId)).limit(1))[0];
  if (feed) await resynthesizeFeed(c, db, feed);
  return c.json({ ok: true });
});

// --- Refresh ------------------------------------------------------------------

/**
 * Debounce window for *manual* (user-pressed) refreshes.
 *
 * Deliberately NOT `feed.refreshMinutes`: that column is the background poll
 * cadence the cron tick uses (`scheduled.ts`, keyed on `lastSyncedAt`) and
 * defaults to 360 — gating the refresh button on it left the button dead for
 * six hours after a single press. This is only here to stop the expensive
 * synchronous pipeline (ingest every feed → synthesize → read back every
 * member target calendar → task-gen → mirror) from being run in a loop, so a
 * short window is enough; it matches the ~2/min edge-layer budget in #142.
 */
const MANUAL_REFRESH_COOLDOWN_SECONDS = 60;

/**
 * Seconds remaining in the manual-refresh cooldown that started at
 * `lastRefreshRequestedAt`, or 0 if it's already clear (including a feed
 * that's never been refresh-requested).
 */
function refreshCooldownRemainingSeconds(
  lastRefreshRequestedAt: Date | null,
  now: Date,
): number {
  if (!lastRefreshRequestedAt) return 0;
  const cooldownMs = MANUAL_REFRESH_COOLDOWN_SECONDS * 1000;
  const elapsedMs = now.getTime() - lastRefreshRequestedAt.getTime();
  return Math.max(0, Math.ceil((cooldownMs - elapsedMs) / 1000));
}

/**
 * What a refresh response adds to its `{ ingest, synthesis }` when a stage other
 * than a feed's own ingest threw: the stages' names, so a half-done refresh
 * doesn't read as a clean one. Absent on a clean run, so the shape is unchanged.
 */
function refreshDegradation(result: PipelineResult): { failedStages?: string[] } {
  return result.failedStages.length > 0 ? { failedStages: result.failedStages } : {};
}

/**
 * Force-refresh a single feed now: `runPipeline` scoped to the feed, ingesting
 * it unconditionally and reading back the family's target calendars (so human
 * edits on them aren't left stale between cron ticks) — the full stage order is
 * in its docblock.
 *
 * An ingest that fails is reported, not thrown: the response is a 200 whose
 * `ingest` carries the `error` (the shape `/refresh-all` returns per feed;
 * `ingestFeed` has already recorded why on the row). Everything after ingest
 * works off the rows already in `source_events`, and synthesis in particular
 * is what rolls the 30-day window — a person pressing Refresh on a feed that
 * can't be read must still get that, and the read-back / task-gen for the
 * rest of what they were refreshing, rather than a 500 that skips it all. A
 * later stage that throws is isolated the same way and named in `failedStages`.
 */
feedRoutes.post('/:feedId/refresh', async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const feedId = c.req.param('feedId');

  const feed = (
    await db
      .select()
      .from(feeds)
      .where(and(eq(feeds.id, feedId), eq(feeds.familyId, familyId)))
      .limit(1)
  )[0];
  if (!feed) return c.json({ error: 'not_found' }, 404);

  const now = new Date();
  const retryAfterSeconds = refreshCooldownRemainingSeconds(feed.lastRefreshRequestedAt, now);
  if (retryAfterSeconds > 0) {
    c.header('Retry-After', String(retryAfterSeconds));
    return c.json({ error: 'refresh_cooldown', retryAfterSeconds }, 429);
  }

  await db
    .update(feeds)
    .set({ lastRefreshRequestedAt: now })
    .where(eq(feeds.id, feed.id));

  const result = await runPipeline(
    c,
    db,
    { familyId, feedIds: [feed.id] },
    { ingest: 'force', readBack: true, mirror: 'enqueue' },
  );
  return c.json({
    ingest: result.ingest[0],
    synthesis: result.synthesis[0],
    ...refreshDegradation(result),
  });
});

/**
 * Force-refresh all of a family's feeds now — `runPipeline` over the whole
 * family, so it runs the cron tick's stage order. A paused feed is left alone
 * (neither read nor synthesized): reading it would flip it back to 'active' and
 * silently undo the pause. Without the read-back step, human edits made directly
 * on a member's target calendar wouldn't show up until the next cron tick.
 */
feedRoutes.post('/refresh-all', async (c) => {
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;

  // The pipeline below is family-wide, so gate it on when the family last ran
  // one: the most recent stamp across its feeds. (Taking the *soonest* feed to
  // clear instead would let anyone bypass the cooldown by adding a feed —
  // creation leaves `lastRefreshRequestedAt` null, which reads as "due now".)
  const now = new Date();
  const existingFeeds = await db.select().from(feeds).where(eq(feeds.familyId, familyId));
  const lastRequestedAt = existingFeeds.reduce<Date | null>(
    (latest, feed) =>
      feed.lastRefreshRequestedAt && (!latest || feed.lastRefreshRequestedAt > latest)
        ? feed.lastRefreshRequestedAt
        : latest,
    null,
  );
  const retryAfterSeconds = refreshCooldownRemainingSeconds(lastRequestedAt, now);
  if (retryAfterSeconds > 0) {
    c.header('Retry-After', String(retryAfterSeconds));
    return c.json({ error: 'refresh_cooldown', retryAfterSeconds }, 429);
  }
  if (existingFeeds.length) {
    await db
      .update(feeds)
      .set({ lastRefreshRequestedAt: now })
      .where(eq(feeds.familyId, familyId));
  }

  const result = await runPipeline(
    c,
    db,
    { familyId },
    { ingest: 'force', readBack: true, mirror: 'enqueue' },
  );
  return c.json({
    ingest: result.ingest,
    synthesis: result.synthesis,
    ...refreshDegradation(result),
  });
});
