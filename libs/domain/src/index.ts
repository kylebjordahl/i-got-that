import { z } from 'zod';

/**
 * Shared domain types + Zod schemas — the single source of truth for the API
 * contract. The OpenAPI spec (and the generated Dart client) are derived from
 * these schemas. Keep this package free of runtime/platform dependencies.
 */

// --- Enums ---------------------------------------------------------------

/** Where an input feed's events come from: a public ICS URL, or a calendar in a connected account. */
export const FeedKind = z.enum(['ics', 'caldav', 'google']);
export type FeedKind = z.infer<typeof FeedKind>;

/** A user-owned external calendar connection. iCloud is CalDAV with a well-known URL. */
export const ExternalAccountKind = z.enum(['google', 'icloud', 'caldav']);
export type ExternalAccountKind = z.infer<typeof ExternalAccountKind>;

/**
 * `standard` = feed events mean what they say; `exception` = the feed is empty
 * on normal days and only carries deviations from a per-link baseline; `busy` =
 * the feed carries only opaque availability intervals (Google free/busy — the
 * "calendar firewall" input), synthesized as detail-free blocks.
 */
export const FeedMode = z.enum(['standard', 'exception', 'busy']);
export type FeedMode = z.infer<typeof FeedMode>;

export const FeedStatus = z.enum(['active', 'paused', 'error']);
export type FeedStatus = z.infer<typeof FeedStatus>;

export const TaskType = z.enum(['pickup', 'dropoff', 'attendance']);
export type TaskType = z.infer<typeof TaskType>;

/** Who must attend: a specific caretaker, any one, or all. */
export const AttendanceRequirement = z.enum(['specific', 'any', 'both']);
export type AttendanceRequirement = z.infer<typeof AttendanceRequirement>;

/** `dismissed` = manually marked unneeded (e.g. a bad feed event); not delivered. */
export const TaskStatus = z.enum(['unowned', 'owned', 'dismissed']);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** `generated` = produced by synthesis/task-gen; `manual` = user-converted (task-gen heals times only, never reclassifies). */
export const TaskCreatedVia = z.enum(['generated', 'manual']);
export type TaskCreatedVia = z.infer<typeof TaskCreatedVia>;

/**
 * Where a unified-calendar event came from: `synthesized` (feed/baseline via the
 * override pipeline), `human` (read back from the member's target calendar), or
 * `claimed_task` (the recursion — a claimed task on the claimer's calendar).
 */
export const EventProvenance = z.enum(['synthesized', 'human', 'claimed_task']);
export type EventProvenance = z.infer<typeof EventProvenance>;

/**
 * The rules that shape a member's calendar split into two pipelines:
 *
 *   Override rules  (feed → schedule): how an exception feed's events change the
 *     baseline day (cancel_day / modify_day / ignore) or join it (add_event) —
 *     purely the schedule; they never decide task types.
 *   Task rules  (per member+calendar → task typing): whether an event generates
 *     a transition (drop-off + pickup) or an attendance task, plus its window.
 *
 * Both share the matcher shape below.
 */

/**
 * Field a matcher inspects. `any_text` = summary + location + description.
 *
 * `description` is the SOURCE event's free-text body — the ICS `DESCRIPTION` or
 * Google `description`, unescaped and truncated to 2000 characters
 * (`MAX_DESCRIPTION_CHARS` in `@igt/ical`) at ingest — so a phrase buried
 * deeper than that never matches. It is matched but never shown or mirrored: a
 * feed event's description is not copied onto the member's calendar. An event
 * whose source gave no description (a baseline day, a busy block, a feed that
 * omits it) has an empty one, which only a rule that matches the empty string
 * can hit.
 */
export const OverrideMatchField = z.enum([
  'summary',
  'location',
  'description',
  'any_text',
  'all_day',
  'duration',
]);
export type OverrideMatchField = z.infer<typeof OverrideMatchField>;

/**
 * Matcher condition. Text ops apply to text fields; `is_true`/`is_false` to
 * `all_day`; `gte`/`lte` (minutes) to `duration`.
 */
export const OverrideMatchOp = z.enum([
  'contains',
  'starts_with',
  'equals',
  'regex',
  'is_true',
  'is_false',
  'gte',
  'lte',
]);
export type OverrideMatchOp = z.infer<typeof OverrideMatchOp>;

/**
 * What a matched link rule does. Four outcomes belong to an *exception* feed:
 * three shape the covered baseline day — `cancel_day` drops it, `modify_day`
 * patches its hours, `ignore` passes through (the baseline stands) — and
 * `add_event` puts the feed event itself on the calendar *in addition to* the
 * baseline day, leaving that day untouched (a school feed's "Community Dinner":
 * the family attends, the school day is unaffected).
 *
 * `keep` is the one outcome of a *routed* standard feed (a shared family
 * calendar): the matched event is routed onto this link's member calendar. On a
 * routed feed a link's rules are a filter, not a schedule override — an event
 * no link keeps is routed nowhere and raises a routing decision.
 *
 * Task typing is NOT decided here — that's the task-rule pipeline.
 */
export const OverrideOutcome = z.enum([
  'cancel_day',
  'modify_day',
  'ignore',
  'add_event',
  'keep',
]);
export type OverrideOutcome = z.infer<typeof OverrideOutcome>;

/** A task rule's scope: this one calendar, or every calendar of the member. */
export const TaskRuleScope = z.enum(['this_calendar', 'all_calendars']);
export type TaskRuleScope = z.infer<typeof TaskRuleScope>;

/** What tasks an event generates: a `transition` (drop-off + pickup) or `attendance`. */
export const TaskResultType = z.enum(['transition', 'attendance']);
export type TaskResultType = z.infer<typeof TaskResultType>;

/**
 * What a matched task RULE makes an event generate: either task result, or
 * `none` — the event stays on the calendar (and its mirror) but spawns nothing
 * to claim. Rules only: a calendar's terminal default is always a real result.
 */
export const TaskRuleResultType = z.enum(['transition', 'attendance', 'none']);
export type TaskRuleResultType = z.infer<typeof TaskRuleResultType>;

/** An unmatched exception-feed event awaiting a human decision — never guessed. */
export const PendingDecisionStatus = z.enum(['pending', 'resolved', 'dismissed']);
export type PendingDecisionStatus = z.infer<typeof PendingDecisionStatus>;

/**
 * What a pending decision is asking. `exception` — an exception-feed event that
 * matched no override rule: does this change the baseline day, and how?
 * (scoped to one feed↔member link). `routing` — an event on a routed shared
 * family calendar that no link's `keep` rules claimed: *whose* is it? (scoped to
 * the feed, since the answer is a set of that feed's member links).
 */
export const PendingDecisionKind = z.enum(['exception', 'routing']);
export type PendingDecisionKind = z.infer<typeof PendingDecisionKind>;

/**
 * An overlap on one member's unified calendar (they can't be in two places at
 * once). `pending` until an admin acts; `resolved` masks the lower-priority
 * event around the higher one (trim/split); `dismissed` leaves the double-book
 * acknowledged. Detected live, so a conflict auto-clears when the overlap goes.
 */
export const ConflictStatus = z.enum(['pending', 'resolved', 'dismissed']);
export type ConflictStatus = z.infer<typeof ConflictStatus>;

export const DeliveryMethod = z.enum(['email', 'caldav', 'google']);
export type DeliveryMethod = z.infer<typeof DeliveryMethod>;

/** Writable protocols for a member's unified-calendar mirror target (email is parked). */
export const MirrorMethod = z.enum(['caldav', 'google']);
export type MirrorMethod = z.infer<typeof MirrorMethod>;

export const MirrorStatus = z.enum(['sent', 'updated', 'failed']);
export type MirrorStatus = z.infer<typeof MirrorStatus>;

export const RsvpStatus = z.enum(['none', 'accepted', 'declined']);
export type RsvpStatus = z.infer<typeof RsvpStatus>;

export const IdentityProvider = z.enum(['apple', 'magic_link', 'google']);
export type IdentityProvider = z.infer<typeof IdentityProvider>;

/** `claim_member` links an accepting user to a pre-created family member. */
export const InviteType = z.enum(['new_family', 'join_family', 'claim_member']);
export type InviteType = z.infer<typeof InviteType>;

export const InviteStatus = z.enum([
  'pending',
  'accepted',
  'revoked',
  'expired',
]);
export type InviteStatus = z.infer<typeof InviteStatus>;

/**
 * A bucket of outstanding work a notification schedule can report on. These
 * mirror Home's sections, and the digest keeps Home's priority order:
 * `conflicts` rank above everything (a member can't be in two places at once),
 * then `pending_decisions` (they block the pipeline until a human answers),
 * then `unclaimed_tasks` (the claim queue). `my_tasks` is the reminder of what
 * you've already taken on — not a gap, so it always sorts last.
 */
export const NotificationCategory = z.enum([
  'conflicts',
  'pending_decisions',
  'unclaimed_tasks',
  'my_tasks',
  'absence_notices',
]);
export type NotificationCategory = z.infer<typeof NotificationCategory>;

/**
 * Which APNs host a device token is routable through. A token minted by a build
 * signed with a `development` aps-environment entitlement only works against
 * `api.sandbox.push.apple.com`, and a distribution one only against
 * `api.push.apple.com` — sending to the wrong host is a `BadDeviceToken`. The
 * client reports it from the same xcconfig value the entitlement is built from,
 * so the two can't drift.
 */
export const ApnsEnvironment = z.enum(['development', 'production']);
export type ApnsEnvironment = z.infer<typeof ApnsEnvironment>;

/** Push transport a device is registered for. iOS/APNs is the only one today. */
export const PushPlatform = z.enum(['ios']);
export type PushPlatform = z.infer<typeof PushPlatform>;

// --- Reusable fragments --------------------------------------------------

/** Bitmask of weekdays, Mon=1 (bit 0) … Sun=64 (bit 6). */
export const WeekdayMask = z.number().int().min(0).max(127);
export type WeekdayMask = z.infer<typeof WeekdayMask>;

/** "HH:MM" 24h local time. */
export const TimeOfDay = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');
export type TimeOfDay = z.infer<typeof TimeOfDay>;

export const Id = z.string().min(1);

/**
 * A validated/geocoded location. `lat`/`lon` are what let calendar clients
 * (notably Apple Calendar) compute travel time without re-geocoding the free
 * text — we emit them as `GEO` + `X-APPLE-STRUCTURED-LOCATION`. `title` is the
 * human label (defaults to the display `location` string when absent) and
 * `address` the postal string. `radius` (metres) is Apple's geofence hint.
 * Provider-agnostic on purpose: iOS MapKit fills it today; an OpenStreetMap /
 * Photon server provider can fill the identical shape later.
 */
export const GeoLocation = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  title: z.string().max(256).optional(),
  address: z.string().max(512).optional(),
  radius: z.number().positive().max(100_000).optional(),
});
export type GeoLocation = z.infer<typeof GeoLocation>;

/**
 * A geocode's comparable/hashable form — every content hash that covers a
 * location has to fold this in, so a place that keeps its display text but
 * gains, loses, or moves its coordinates still counts as changed (and
 * resynthesizes / re-heals / re-mirrors instead of being skipped as a no-op).
 */
export function geoKey(geo: GeoLocation | null | undefined): string {
  if (!geo) return '';
  return `${geo.lat},${geo.lon},${geo.title ?? ''},${geo.address ?? ''},${geo.radius ?? ''}`;
}

// --- API input schemas (v1 subset) --------------------------------------

/**
 * What an emailed magic link is for. `sign_in` (the default) finds or creates
 * the account for the address. `link` only attaches the address to an account
 * that's already signed in ("Add a login method"): its token is refused by
 * `/magic-link/verify`, so opening it signed-out can't mint a second account.
 */
export const MagicLinkPurpose = z.enum(['sign_in', 'link']);
export type MagicLinkPurpose = z.infer<typeof MagicLinkPurpose>;

export const MagicLinkRequestInput = z.object({
  email: z.string().email(),
  purpose: MagicLinkPurpose.default('sign_in'),
});
export type MagicLinkRequestInput = z.infer<typeof MagicLinkRequestInput>;

export const MagicLinkVerifyInput = z.object({
  token: z.string().min(1),
});
export type MagicLinkVerifyInput = z.infer<typeof MagicLinkVerifyInput>;

/** Sign in with Apple: the identity token the native/web flow returns. */
export const AppleSignInInput = z.object({
  identityToken: z.string().min(1),
  /**
   * The client's original (unhashed) nonce for this sign-in attempt — the
   * client sends `sha256(nonce)` to Apple as the authorize-request `nonce`,
   * and Apple echoes that digest verbatim into the identity token's `nonce`
   * claim, so the server can recompute the digest here and assert it matches
   * (replay protection: a captured identity token can't be redeemed without
   * also knowing the raw value the *client* generated for that attempt).
   *
   * Optional and only validated when present — this is an interim step, not
   * the full fix: the mobile client isn't wired up to generate/send a nonce
   * yet, so today every request omits it and skips this check entirely. Once
   * the client change lands, this should become required.
   */
  nonce: z.string().min(1).optional(),
});
export type AppleSignInInput = z.infer<typeof AppleSignInInput>;

/**
 * Sign in with Google (native): the identity token from the `google_sign_in`
 * SDK, plus an optional one-time `serverAuthCode` (requested alongside it via
 * `serverClientId`) redeemable for a refresh token — the native counterpart
 * of the web redirect flow's "one consent, two outcomes" (identifies the user
 * *and* auto-connects their Google Calendar).
 */
export const GoogleSignInInput = z.object({
  idToken: z.string().min(1),
  serverAuthCode: z.string().min(1).optional(),
});
export type GoogleSignInInput = z.infer<typeof GoogleSignInInput>;

export const CreateFamilyInput = z.object({
  name: z.string().min(1).max(120),
  /** The creator's relation label within the new family (e.g. "mom"). */
  relationName: z.string().min(1).max(64).default('parent'),
});
export type CreateFamilyInput = z.infer<typeof CreateFamilyInput>;

const RefreshMinutes = z.number().int().min(15).max(10080).default(360);

/**
 * A manual IANA timezone override (e.g. "America/Los_Angeles") for a feed or
 * target calendar whose events don't all carry their own timezone info —
 * some sources (booking-software ICS exports, imported invites) send bare
 * local wall-clock times with no TZID/Z at all (RFC 5545 "floating" time).
 * Auto-detection on sync still takes priority whenever a document/event does
 * carry a timezone; this is only the fallback for the ones that don't.
 */
export const IanaTimezone = z
  .string()
  .min(1)
  .max(100)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'invalid IANA timezone');
export type IanaTimezone = z.infer<typeof IanaTimezone>;

/**
 * Create an input feed. Either a public ICS URL (`kind: 'ics'`, the default) or a
 * calendar drawn from a connected external account (`kind: 'caldav' | 'google'`,
 * with `externalAccountId` + the immutable `sourceCalendarId`). `sourceCalendarId`
 * is the CalDAV collection URL or the Google calendar id.
 */
export const CreateFeedInput = z
  .object({
    kind: FeedKind.default('ics'),
    mode: FeedMode,
    /** Shared family calendar: route events per member via the links' `keep` rules. */
    routed: z.boolean().default(false),
    refreshMinutes: RefreshMinutes,
    // ics
    url: z.string().url().optional(),
    /** Optional display name. ICS: blank ⇒ backfilled from the feed's X-WR-CALNAME on first sync. */
    name: z.string().min(1).max(256).optional(),
    // account-backed
    externalAccountId: Id.optional(),
    sourceCalendarId: z.string().min(1).optional(),
    sourceCalendarName: z.string().max(256).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'ics') {
      if (!v.url) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url is required for ics feeds' });
      }
    } else {
      if (!v.externalAccountId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['externalAccountId'], message: 'externalAccountId is required for account feeds' });
      }
      if (!v.sourceCalendarId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sourceCalendarId'], message: 'sourceCalendarId is required for account feeds' });
      } else if (v.kind === 'caldav' && !z.string().url().safeParse(v.sourceCalendarId).success) {
        // A CalDAV sourceCalendarId is a collection URL the server dereferences
        // (a Google one is an opaque calendar id, so it stays a plain string).
        // Shape only — whether that URL is a *permitted* outbound target is the
        // API's call, since the policy depends on the deployment environment.
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sourceCalendarId'], message: 'sourceCalendarId must be a URL for caldav feeds' });
      }
    }
    // Free/busy reads go through the Google freebusy API; no other transport
    // carries the intervals-only guarantee.
    if (v.mode === 'busy' && v.kind !== 'google') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mode'], message: "mode 'busy' requires kind 'google'" });
    }
    // Routing filters a feed whose events mean what they say; an exception
    // feed's events are already schedule overrides and a busy feed's are opaque.
    if (v.routed && v.mode !== 'standard') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['routed'], message: "routing requires mode 'standard'" });
    }
  });
export type CreateFeedInput = z.infer<typeof CreateFeedInput>;

/**
 * Partial update for an input feed (admin). The feed's source — its `url` or the
 * external account's target calendar — is immutable; change it by recreating.
 */
export const UpdateFeedInput = z.object({
  mode: FeedMode.optional(),
  /**
   * Turn this feed into a **shared family calendar** (or back). Routing is a
   * property of the feed, not of one member's link: flip it once, from any
   * member's copy of the calendar, and every member linked to the feed routes
   * through their link's `keep` rules. Only valid on `standard` feeds; changing
   * the mode away from `standard` clears it.
   */
  routed: z.boolean().optional(),
  /**
   * Busy feeds only: leave out blocks that cover whole days, midnight to
   * midnight in the feed's timezone (free/busy never says "all day", only when
   * a block starts and ends). Turning it on needs a timezone: `timezone` here,
   * else the feed's own, else one a calendar in the family has reported.
   */
  ignoreFullDays: z.boolean().optional(),
  refreshMinutes: z.number().int().min(15).max(10080).optional(),
  status: FeedStatus.optional(),
  /** See `IanaTimezone`. `null` clears an existing manual override. */
  timezone: IanaTimezone.nullable().optional(),
  /**
   * The feed's display name (e.g. a busy feed's user-chosen block label, "Busy
   * (work)"). Feeds a member is linked to are relabeled immediately, not just
   * on the next sync.
   */
  sourceCalendarName: z.string().min(1).max(256).optional(),
});
export type UpdateFeedInput = z.infer<typeof UpdateFeedInput>;

/**
 * Connect an external calendar account (owned by the calling user, reusable
 * across their families). Google runs the OAuth consent flow client-side and
 * sends the `authCode` + `redirectUri` (exchanged for a stored refresh token);
 * iCloud/CalDAV use basic auth (`username` + app-specific `password`). iCloud
 * defaults to the well-known CalDAV URL when `serverUrl` is omitted.
 */
export const CreateExternalAccountInput = z
  .object({
    kind: ExternalAccountKind,
    name: z.string().min(1).max(120),
    // google
    authCode: z.string().min(1).optional(),
    redirectUri: z.string().url().optional(),
    // caldav / icloud
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    serverUrl: z.string().url().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'google') {
      if (!v.authCode || !v.redirectUri) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['authCode'], message: 'authCode + redirectUri are required for google accounts' });
      }
    } else {
      if (!v.username || !v.password) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['password'], message: 'username + password are required for caldav/icloud accounts' });
      }
      if (v.kind === 'caldav' && !v.serverUrl) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['serverUrl'], message: 'serverUrl is required for generic caldav accounts' });
      }
    }
  });
export type CreateExternalAccountInput = z.infer<typeof CreateExternalAccountInput>;

/** A persistent per-person accent color as a hex string (`#RRGGBB`). */
export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a #RRGGBB hex color');
export type HexColor = z.infer<typeof HexColor>;

/**
 * The member-color palette, in picker order. Mirrors `AppColors.palette` in the
 * Flutter app — keep the two in step. The first six are the original swatches.
 */
export const MEMBER_COLOR_PALETTE = [
  '#8E9BFF', // indigo
  '#5FA8FF', // blue
  '#4FD9A8', // green
  '#C08CFF', // purple
  '#FF7A6B', // coral
  '#E8A44D', // amber
  '#FF85C8', // pink
  '#3CCFD6', // teal
  '#B4E05C', // lime
  '#F5D65B', // yellow
  '#D4B896', // sand
  '#A3B4C9', // slate
] as const;

/**
 * The color a member with no saved color is shown in: a hash of their id into
 * the original six swatches. Mirrors `personColor` in the Flutter app's
 * `person_colors.dart` — keep the two in step.
 */
export function derivedMemberColor(memberId: string): string {
  let hash = 0;
  for (let i = 0; i < memberId.length; i++) {
    // Same as Dart's `(hash * 31 + unit) & 0x7fffffff` on a 64-bit int: only
    // the low 31 bits survive, so 32-bit wraparound gives the same answer.
    hash = (Math.imul(hash, 31) + memberId.charCodeAt(i)) & 0x7fffffff;
  }
  return MEMBER_COLOR_PALETTE[hash % 6]!;
}

/**
 * The palette color worn by the fewest of `inUse` (hexes, any case; nulls are
 * ignored). Ties go to the earliest in picker order, so a family under 12
 * never repeats and a bigger one spreads out evenly.
 */
export function pickMemberColor(inUse: Iterable<string | null | undefined>): string {
  const counts = new Map<string, number>();
  for (const c of inUse) {
    if (!c) continue;
    const k = c.toUpperCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best: string = MEMBER_COLOR_PALETTE[0];
  let bestCount = Infinity;
  for (const c of MEMBER_COLOR_PALETTE) {
    const n = counts.get(c) ?? 0;
    if (n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}

export const CreateFamilyMemberInput = z.object({
  relationName: z.string().min(1).max(64),
  isCaretaker: z.boolean().default(false),
  isAdmin: z.boolean().default(false),
  requiresCaretaker: z.boolean().default(false),
  // No flat default: caretakers default to not generating family tasks (their
  // events aren't logistics for someone else to claim), dependents default to
  // generating them. Resolved from `isCaretaker` server-side when omitted.
  generatesFamilyTasks: z.boolean().optional(),
  color: HexColor.optional(),
});
export type CreateFamilyMemberInput = z.infer<typeof CreateFamilyMemberInput>;

/**
 * Partial update for a family member. Flag changes are admin-only (enforced
 * server-side); `relationName`/`color` may be edited by the member themselves.
 */
export const UpdateFamilyMemberInput = z.object({
  relationName: z.string().min(1).max(64).optional(),
  isCaretaker: z.boolean().optional(),
  isAdmin: z.boolean().optional(),
  requiresCaretaker: z.boolean().optional(),
  generatesFamilyTasks: z.boolean().optional(),
  color: HexColor.optional(),
  /** Where this person's day starts and ends. Pass `null` to clear it. */
  homeLocation: z.string().max(256).nullable().optional(),
  /**
   * Home's coordinates, geocoded client-side like a feed's location. This is
   * the origin travel time is measured from when a trip has no earlier event to
   * leave from — without it we can only fall back to a nominal allowance.
   * Pass `null` to clear (e.g. the address was edited back to free text).
   */
  homeLocationGeo: GeoLocation.nullable().optional(),
});
export type UpdateFamilyMemberInput = z.infer<typeof UpdateFamilyMemberInput>;

/**
 * Link a member to a feed. For exception feeds the link carries the baseline
 * (weekday mask + day start/end + default location); task typing lives in the
 * separate task-rule pipeline, not here. feedId comes from the path.
 */
export const MemberFeedLinkInput = z.object({
  familyMemberId: Id,
  weekdayMask: WeekdayMask.optional(),
  dayStart: TimeOfDay.optional(),
  dayEnd: TimeOfDay.optional(),
  location: z.string().max(256).optional(),
  /** Geocoded coordinates for the display `location` (enables travel time). */
  locationGeo: GeoLocation.nullable().optional(),
});
export type MemberFeedLinkInput = z.infer<typeof MemberFeedLinkInput>;

/** Partial update for a feed↔member link (baseline). */
export const UpdateMemberFeedLinkInput = z.object({
  weekdayMask: WeekdayMask.optional(),
  dayStart: TimeOfDay.optional(),
  dayEnd: TimeOfDay.optional(),
  location: z.string().max(256).optional(),
  /** Pass `null` to clear the geocode (e.g. location edited back to free text). */
  locationGeo: GeoLocation.nullable().optional(),
  active: z.boolean().optional(),
});
export type UpdateMemberFeedLinkInput = z.infer<typeof UpdateMemberFeedLinkInput>;

/** A calendar date, `YYYY-MM-DD` (local to whatever it's scheduled against). */
export const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine((d) => {
    const parsed = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(d);
  }, 'not a real date');
export type LocalDate = z.infer<typeof LocalDate>;

/**
 * Schedule a change to an exception link's baseline hours from a date on
 * (e.g. after-care starting Oct 1: 08:30–17:00). The hours hold until the next
 * change; weekday mask and location stay on the link. `effectiveFrom` is a
 * date in the feed's timezone, unique per link.
 */
export const CreateBaselineChangeInput = z.object({
  effectiveFrom: LocalDate,
  dayStart: TimeOfDay,
  dayEnd: TimeOfDay,
});
export type CreateBaselineChangeInput = z.infer<typeof CreateBaselineChangeInput>;

/** Partial update of a scheduled baseline change. */
export const UpdateBaselineChangeInput = CreateBaselineChangeInput.partial();
export type UpdateBaselineChangeInput = z.infer<typeof UpdateBaselineChangeInput>;

/**
 * One baseline day's hours, for that date only — "Tuesday I'm picking her up at
 * 1:00" — set from the day's own event (`PUT /calendar-events/:id/day-hours`).
 * Wall-clock in the feed's timezone, like the link's hours, and they replace
 * whatever the day would otherwise run (a `modify_day` rule, a dated change).
 */
export const SetBaselineDayHoursInput = z.object({
  dayStart: TimeOfDay,
  dayEnd: TimeOfDay,
});
export type SetBaselineDayHoursInput = z.infer<typeof SetBaselineDayHoursInput>;

/**
 * Reorder one member's feed links by priority — every link id of that member
 * exactly once, in the new order (index 0 = highest priority). Priority breaks
 * ties when feed-derived events overlap on that member's unified calendar: the
 * earlier link wins and the later one is masked. Manual (human) events always
 * outrank feeds.
 */
export const ReorderMemberFeedLinksInput = z.object({
  familyMemberId: Id,
  linkIds: z.array(Id).min(1),
});
export type ReorderMemberFeedLinksInput = z.infer<
  typeof ReorderMemberFeedLinksInput
>;

/**
 * Assign a task to caretakers — its owner set becomes exactly these members.
 *
 * `memberIds` is the multi-caretaker form and wins when both are given: an
 * attendance task is regularly several people's (both parents at the recital),
 * while a drop-off or pickup is one person's trip and the API rejects more than
 * one owner for it. `memberId` is the single-owner shorthand, and with neither
 * the calling member claims it for themselves.
 */
export const AssignTaskInput = z.object({
  memberId: Id.optional(),
  memberIds: z.array(Id).min(1).max(16).optional(),
});
export type AssignTaskInput = z.infer<typeof AssignTaskInput>;

/**
 * Release a task. With `memberId` only that caretaker steps off (the others
 * keep covering it); omitted, the whole owner set is released back to the
 * unowned pool.
 */
export const UnassignTaskInput = z.object({
  memberId: Id.optional(),
});
export type UnassignTaskInput = z.infer<typeof UnassignTaskInput>;

/**
 * Convert a feed-generated task into a chosen set of types (attendance, pickup,
 * and/or drop-off). The event's tasks for that dependent become exactly these
 * types; at least one is required.
 */
export const ConvertTaskInput = z.object({
  types: z.array(TaskType).min(1),
});
export type ConvertTaskInput = z.infer<typeof ConvertTaskInput>;

/**
 * Set a transition task's (pickup / drop-off) window length, in minutes from
 * its anchor — the parent event's start for a drop-off, its end for a pickup.
 * A positive value extends the window forward from the anchor; a negative value
 * reverses it, extending backward from the anchor (the opposite direction); 0
 * collapses it to a point in time. Capped at ±24h.
 */
export const SetTaskDurationInput = z.object({
  durationMinutes: z.number().int().gte(-1440).lte(1440),
});
export type SetTaskDurationInput = z.infer<typeof SetTaskDurationInput>;

/**
 * Set (or clear) how much travel time a calendar event carries out to the
 * member's target calendar — Apple's travel block. An explicit value wins over
 * everything the mirror would work out on its own, `0` says this trip needs no
 * travel time at all, and `null` hands it back to the estimate. Capped at 4h.
 */
export const SetEventTravelTimeInput = z.object({
  travelMinutes: z.number().int().min(0).max(240).nullable(),
});
export type SetEventTravelTimeInput = z.infer<typeof SetEventTravelTimeInput>;

/**
 * How to resolve a conflict's split (design §8b). Every field is optional — an
 * empty body is the plain split: the lower-priority loser trimmed flush around
 * the higher-priority winner, both halves kept, no travel buffer.
 *
 *  - `travelBeforeMin` / `travelAfterMin`: widen the cut around the winner so the
 *    trimmed halves pull back, leaving a gap the spawned pick-up / drop-off then
 *    sits in (persisted as travel-time buffer). Minutes, 0–720 (12h).
 *  - `beforeNeeded` / `afterNeeded`: drop the leading / trailing half of the
 *    loser entirely — a `cancel_day` for that side ("skip the morning" /
 *    "skip the afternoon").
 */
export const ResolveConflictInput = z.object({
  travelBeforeMin: z.number().int().min(0).max(720).default(0),
  travelAfterMin: z.number().int().min(0).max(720).default(0),
  beforeNeeded: z.boolean().default(true),
  afterNeeded: z.boolean().default(true),
});
export type ResolveConflictInput = z.infer<typeof ResolveConflictInput>;

// --- Override rules (the feed's schedule pipeline) ------------------------

/** `cancel_day` / `ignore` / `add_event` / `keep`: no parameters. */
export const EmptyOutcomeParams = z.object({}).strict();
export type EmptyOutcomeParams = z.infer<typeof EmptyOutcomeParams>;

/** `modify_day`: override the covered baseline day's hours (e.g. early release). */
export const ModifyDayParams = z
  .object({
    dayStart: TimeOfDay.optional(),
    dayEnd: TimeOfDay.optional(),
  })
  .strict();
export type ModifyDayParams = z.infer<typeof ModifyDayParams>;

export const OverrideRuleParams = z.union([EmptyOutcomeParams, ModifyDayParams]);
export type OverrideRuleParams = z.infer<typeof OverrideRuleParams>;

const paramsSchemaFor: Record<OverrideOutcome, z.ZodTypeAny> = {
  cancel_day: EmptyOutcomeParams,
  modify_day: ModifyDayParams,
  ignore: EmptyOutcomeParams,
  add_event: EmptyOutcomeParams,
  keep: EmptyOutcomeParams,
};

/**
 * Parse an ECMAScript regex matcher value: either `/pattern/flags` (the form
 * the rule editor documents — flags after the closing slash) or a bare,
 * flagless pattern. Throws on invalid patterns/flags.
 */
export function parseEcmaRegex(value: string): RegExp {
  const slashForm = /^\/(.*)\/([a-z]*)$/s.exec(value);
  if (slashForm) return new RegExp(slashForm[1]!, slashForm[2]);
  return new RegExp(value);
}

const TEXT_FIELDS = new Set<OverrideMatchField>([
  'summary',
  'location',
  'description',
  'any_text',
]);
const TEXT_OPS = new Set<OverrideMatchOp>(['contains', 'starts_with', 'equals', 'regex']);
const BOOL_OPS = new Set<OverrideMatchOp>(['is_true', 'is_false']);
const NUM_OPS = new Set<OverrideMatchOp>(['gte', 'lte']);

/** Matcher (field/op/value) cross-field checks, shared by both rule kinds. */
function refineMatcher(
  v: { matchField: OverrideMatchField; matchOp: OverrideMatchOp; matchValue?: string | null },
  ctx: z.RefinementCtx,
) {
  if (TEXT_FIELDS.has(v.matchField)) {
    if (!TEXT_OPS.has(v.matchOp)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchOp'], message: `text fields require one of: contains, starts_with, equals, regex` });
    }
    if (!v.matchValue) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchValue'], message: 'matchValue is required for text matchers' });
    }
  } else if (v.matchField === 'all_day') {
    if (!BOOL_OPS.has(v.matchOp)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchOp'], message: 'all_day requires is_true or is_false' });
    }
  } else if (v.matchField === 'duration') {
    if (!NUM_OPS.has(v.matchOp)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchOp'], message: 'duration requires gte or lte' });
    }
    if (!v.matchValue || !/^\d+$/.test(v.matchValue)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchValue'], message: 'matchValue must be a whole number of minutes' });
    }
  }
  if (v.matchOp === 'regex' && v.matchValue) {
    try {
      // ECMAScript flavor, same as the client help copy.
      parseEcmaRegex(v.matchValue);
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matchValue'], message: 'invalid ECMAScript regular expression' });
    }
  }
}

/** Full override-rule checks: the matcher, plus per-outcome params. */
function refineOverrideRule(
  v: {
    matchField: OverrideMatchField;
    matchOp: OverrideMatchOp;
    matchValue?: string | null;
    outcome: OverrideOutcome;
    params?: unknown;
  },
  ctx: z.RefinementCtx,
) {
  refineMatcher(v, ctx);
  const parsed = paramsSchemaFor[v.outcome].safeParse(v.params ?? {});
  if (!parsed.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['params'], message: `invalid params for outcome '${v.outcome}': ${parsed.error.issues[0]?.message ?? 'invalid'}` });
  }
}

/**
 * Create a rule on a feed↔member link. Rules run in `position` order, first
 * match wins, and only shape the SCHEDULE. On an *exception* feed that means
 * the baseline day the event covers (`cancel_day`/`modify_day`/`ignore`), or —
 * with `add_event` — the event itself joining the calendar alongside that day.
 * On a *routed* standard feed the one outcome is `keep`: the matched event is
 * routed onto this link's member calendar. Which outcomes a feed accepts is
 * enforced server-side, where the feed's mode + routing flag are known.
 */
export const CreateLinkRuleInput = z
  .object({
    /** Insert position (0-based); appended when omitted. */
    position: z.number().int().min(0).optional(),
    matchField: OverrideMatchField,
    matchOp: OverrideMatchOp,
    matchValue: z.string().min(1).optional(),
    outcome: OverrideOutcome,
    params: OverrideRuleParams.optional(),
  })
  .superRefine(refineOverrideRule);
export type CreateLinkRuleInput = z.infer<typeof CreateLinkRuleInput>;

/** Partial update for an override rule; nullable fields clear with `null`. */
export const UpdateLinkRuleInput = z
  .object({
    matchField: OverrideMatchField.optional(),
    matchOp: OverrideMatchOp.optional(),
    matchValue: z.string().min(1).nullable().optional(),
    outcome: OverrideOutcome.optional(),
    params: OverrideRuleParams.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' });
export type UpdateLinkRuleInput = z.infer<typeof UpdateLinkRuleInput>;

/** Full ordering of a link's rules — every rule id exactly once, new order. */
export const ReorderLinkRulesInput = z.object({
  ruleIds: z.array(Id).min(1),
});
export type ReorderLinkRulesInput = z.infer<typeof ReorderLinkRulesInput>;

/** The rule-shape validator, exported so routes can re-check merged updates. */
export const validateOverrideRuleShape = refineOverrideRule;

// --- Task rules (per member, per source calendar) -------------------------

/** Drop-off / pickup window paddings (minutes) for a transition task. */
const WindowMinutes = z.number().int().min(0).max(240);

/**
 * Create a task rule for a member. `linkId` names the source calendar the rule
 * lives on (null = the member's own unified/direct calendar); `scope` decides
 * whether it applies only there (`this_calendar`) or across every calendar of
 * the member (`all_calendars`). First match in `position` order wins, falling
 * through to the calendar's default. Windows apply only to `transition`.
 */
export const CreateTaskRuleInput = z
  .object({
    linkId: Id.nullable().optional(),
    scope: TaskRuleScope.default('this_calendar'),
    position: z.number().int().min(0).optional(),
    matchField: OverrideMatchField.default('summary'),
    matchOp: OverrideMatchOp.default('regex'),
    matchValue: z.string().min(1).optional(),
    resultType: TaskRuleResultType,
    dropoffWindowMin: WindowMinutes.optional(),
    pickupWindowMin: WindowMinutes.optional(),
  })
  .superRefine((v, ctx) => refineMatcher(v, ctx));
export type CreateTaskRuleInput = z.infer<typeof CreateTaskRuleInput>;

export const UpdateTaskRuleInput = z
  .object({
    scope: TaskRuleScope.optional(),
    matchField: OverrideMatchField.optional(),
    matchOp: OverrideMatchOp.optional(),
    matchValue: z.string().min(1).nullable().optional(),
    resultType: TaskRuleResultType.optional(),
    dropoffWindowMin: WindowMinutes.nullable().optional(),
    pickupWindowMin: WindowMinutes.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' });
export type UpdateTaskRuleInput = z.infer<typeof UpdateTaskRuleInput>;

/**
 * The window a rule's match list covers — by default the past and next 30 days
 * (`from`/`to` are ISO instants; `to` exclusive). Either bound may be left to
 * its default; the RESOLVED window is what's capped (`resolveMatchWindow` in
 * the API), so a request can't ask for a member's whole history with one bound.
 */
export const RULE_MATCH_WINDOW_MAX_DAYS = 120;
export const RuleMatchWindowInput = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
export type RuleMatchWindowInput = z.infer<typeof RuleMatchWindowInput>;

/**
 * Dry-run a task rule the editor hasn't saved: which events in the window it
 * would catch, and which of those it would actually decide. `ruleId` names the
 * rule being edited (the draft stands in for it, keeping its place and its
 * omissions); without it the draft is a new rule at `rule.position` (default:
 * appended, as a create would).
 */
export const PreviewTaskRuleInput = z.object({
  ruleId: Id.optional(),
  rule: CreateTaskRuleInput,
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
export type PreviewTaskRuleInput = z.infer<typeof PreviewTaskRuleInput>;

/** Omit one calendar event from a task rule (a one-off exception). */
export const TaskRuleExceptionInput = z.object({ calendarEventId: Id });
export type TaskRuleExceptionInput = z.infer<typeof TaskRuleExceptionInput>;

/** Reorder a member's task rules within one calendar view (visible ids in order). */
export const ReorderTaskRulesInput = z.object({
  ruleIds: z.array(Id).min(1),
});
export type ReorderTaskRulesInput = z.infer<typeof ReorderTaskRulesInput>;

/**
 * Set a calendar's terminal default (what an unmatched event generates).
 * `linkId` null = the member's unified/direct calendar.
 */
export const SetTaskDefaultInput = z.object({
  linkId: Id.nullable().optional(),
  defaultResultType: TaskResultType,
  dropoffWindowMin: WindowMinutes.optional(),
  pickupWindowMin: WindowMinutes.optional(),
});
export type SetTaskDefaultInput = z.infer<typeof SetTaskDefaultInput>;

// --- Assignment rules (per family: auto-assign an owner to matching tasks) --

/**
 * How often a rule's weekdays recur: 1 = every week, 2 = every other week, etc.
 * Anchored to `anchorDate`'s week (see CreateAssignmentRuleInput).
 */
const CadenceWeeks = z.number().int().min(1).max(4);

/**
 * Create an assignment rule for a family. When a generated task matches, the
 * task is auto-claimed for `ownerMemberId` (a caretaker). First match in
 * `position` order wins; a human touching a task's ownership afterwards opts it
 * out of the rules for good (`manualOwnerOverride`).
 *
 * The targeting filters are ANDed and each is optional (null = "any"):
 *  - `aboutMemberId` — only tasks about this dependent ("all Child B events").
 *  - `linkId`        — only tasks from this source calendar/feed (the per-feed layer).
 *  - `taskType`      — only pickup / dropoff / attendance ("I do pickup").
 *
 * The recurrence pattern is inline (never a separately-managed resource):
 *  - `weekdayMask` — which days-of-week fire (0 = any day).
 *  - `cadenceWeeks` + `anchorDate` — "every other week" and friends; `anchorDate`
 *    is required whenever `cadenceWeeks > 1` (it fixes which week the cycle starts).
 */
export const CreateAssignmentRuleInput = z
  .object({
    ownerMemberId: Id,
    aboutMemberId: Id.nullable().optional(),
    linkId: Id.nullable().optional(),
    taskType: TaskType.nullable().optional(),
    weekdayMask: WeekdayMask.default(0),
    cadenceWeeks: CadenceWeeks.default(1),
    /** Epoch ms of any date in the week the cycle starts. Required if cadenceWeeks > 1. */
    anchorDate: z.number().int().nonnegative().nullable().optional(),
    position: z.number().int().min(0).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.cadenceWeeks > 1 && (v.anchorDate === undefined || v.anchorDate === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['anchorDate'],
        message: 'anchorDate is required when cadenceWeeks > 1',
      });
    }
  });
export type CreateAssignmentRuleInput = z.infer<typeof CreateAssignmentRuleInput>;

/** Partial update for an assignment rule; nullable fields clear with `null`. */
export const UpdateAssignmentRuleInput = z
  .object({
    ownerMemberId: Id.optional(),
    aboutMemberId: Id.nullable().optional(),
    linkId: Id.nullable().optional(),
    taskType: TaskType.nullable().optional(),
    weekdayMask: WeekdayMask.optional(),
    cadenceWeeks: CadenceWeeks.optional(),
    anchorDate: z.number().int().nonnegative().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' });
export type UpdateAssignmentRuleInput = z.infer<typeof UpdateAssignmentRuleInput>;

/**
 * Dry-run an assignment rule the editor hasn't saved: which tasks in the window
 * its filters match and which of those it would claim. `ruleId` names the rule
 * being edited (the draft takes its place and keeps its omissions); without it
 * the draft is a new rule at `rule.position` (default: appended).
 */
export const PreviewAssignmentRuleInput = z.object({
  ruleId: Id.optional(),
  rule: CreateAssignmentRuleInput,
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
export type PreviewAssignmentRuleInput = z.infer<typeof PreviewAssignmentRuleInput>;

/** Omit one event's task of `taskType` from an assignment rule (a one-off). */
export const AssignmentRuleExceptionInput = z.object({
  calendarEventId: Id,
  taskType: TaskType,
});
export type AssignmentRuleExceptionInput = z.infer<typeof AssignmentRuleExceptionInput>;

/** Full ordering of a family's assignment rules — every rule id once, new order. */
export const ReorderAssignmentRulesInput = z.object({
  ruleIds: z.array(Id).min(1),
});
export type ReorderAssignmentRulesInput = z.infer<typeof ReorderAssignmentRulesInput>;

// --- Pending decisions -----------------------------------------------------

/**
 * The `keep` rule a routing decision may leave behind ("do this every time"):
 * the matcher only — the outcome is always `keep`, and the rule is written onto
 * every link the event was routed to. Server-side it must match the event being
 * resolved, so "make it recurring" can't silently route nothing.
 */
export const RoutingRuleInput = z
  .object({
    matchField: OverrideMatchField.default('summary'),
    matchOp: OverrideMatchOp.default('contains'),
    matchValue: z.string().min(1).optional(),
  })
  .superRefine(refineMatcher);
export type RoutingRuleInput = z.infer<typeof RoutingRuleInput>;

/**
 * Resolve a pending decision.
 *
 * `exception` decisions: accept the unmatched exception event onto the member's
 * calendar as a normal scheduled day; task typing then flows through their task
 * rules like any other event. Optional time adjustments override the source
 * event's own times.
 *
 * `routing` decisions (a shared family calendar): `routeToLinkIds` names which
 * of the feed's member links the event belongs to — one or many. Without `rule`
 * that's a one-off routing of this event only; with `rule` a `keep` rule is
 * written onto each chosen link as well, so events like it route themselves
 * from now on. A rule routes future events at their own times, so the time
 * adjustments are one-off-only.
 */
export const ResolvePendingDecisionInput = z
  .object({
    startTime: TimeOfDay.optional(),
    endTime: TimeOfDay.optional(),
    routeToLinkIds: z.array(Id).min(1).optional(),
    rule: RoutingRuleInput.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.rule && (v.startTime || v.endTime)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rule'],
        message: 'time adjustments are one-off only; a routing rule keeps each event’s own times',
      });
    }
  });
export type ResolvePendingDecisionInput = z.infer<typeof ResolvePendingDecisionInput>;

// --- Family settings -------------------------------------------------------

/** Partial family update; threading threshold governs client-side task stitching. */
export const UpdateFamilyInput = z.object({
  name: z.string().min(1).max(120).optional(),
  threadingThresholdMinutes: z.number().int().min(0).max(240).optional(),
});
export type UpdateFamilyInput = z.infer<typeof UpdateFamilyInput>;

/** Build a Google OAuth consent URL for the given redirect URI. */
export const GoogleAuthorizeUrlInput = z.object({
  redirectUri: z.string().url(),
});
export type GoogleAuthorizeUrlInput = z.infer<typeof GoogleAuthorizeUrlInput>;

/** The user's notification switches beyond the digest schedules. */
export const UpdateNotificationSettingsInput = z.object({
  reauthAlerts: z.boolean(),
});
export type UpdateNotificationSettingsInput = z.infer<typeof UpdateNotificationSettingsInput>;

/** Renew an existing Google account's grant with a fresh consent code. */
export const GoogleReconnectInput = z.object({
  authCode: z.string().min(1),
  redirectUri: z.string().url(),
});
export type GoogleReconnectInput = z.infer<typeof GoogleReconnectInput>;

/**
 * Default alerts for a mirror target: minutes before the event start, at most
 * two. An empty array clears alerts. Capped at 4 weeks (40320 min).
 */
export const AlertMinutes = z.array(z.number().int().min(0).max(40320)).max(2);
export type AlertMinutes = z.infer<typeof AlertMinutes>;

/**
 * Designate a member's unified-calendar target: one writable calendar drawn
 * from a connected external account. Synthesized + claimed events are mirrored
 * there and human events on it are read back. Only the account owner may attach
 * it, and only to a member linked to their own user (enforced server-side).
 * `targetCalendarId` is the CalDAV collection URL or the Google calendar id.
 */
export const SetMemberCalendarTargetInput = z.object({
  externalAccountId: Id,
  /**
   * The CalDAV collection URL, or the Google calendar id — which one depends on
   * the account's kind, so the "must be a URL" check (and the outbound-URL
   * policy behind it) lives in the route, where the account has been loaded.
   */
  targetCalendarId: z.string().min(1),
  targetCalendarName: z.string().max(256).optional(),
  alertMinutes: AlertMinutes.optional(),
  /**
   * See `IanaTimezone`. This PUT fully replaces the target row, so — like
   * `alertMinutes` — omitting it clears any previously-set value rather than
   * preserving it.
   */
  timezone: IanaTimezone.optional(),
});
export type SetMemberCalendarTargetInput = z.infer<typeof SetMemberCalendarTargetInput>;

// --- Email invite outputs --------------------------------------------------

/**
 * What an email invite output sends, by the kind of event on the member's
 * unified calendar:
 * - `claimed_task` — a drop-off/pickup/attendance the member claimed;
 * - `schedule` — a synthesized event from one of their linked calendars;
 * - `busy` — an opaque free/busy block from a work calendar.
 * Human (read-back) events are never sent: they came from the member's own
 * calendar in the first place.
 */
export const EmailOutputEventKind = z.enum(['claimed_task', 'schedule', 'busy']);
export type EmailOutputEventKind = z.infer<typeof EmailOutputEventKind>;

/**
 * Which of a member's events an email output invites the recipient to. All
 * three clauses must pass. `taskTypes` narrows only `claimed_task` events;
 * `sourceLinkIds` narrows by the linked calendar an event came from (for a
 * claim, the calendar of the event the task was generated from), and an event
 * with no source calendar never matches a non-null list. Null ⇒ no narrowing.
 */
export const EmailOutputFilters = z.object({
  include: z.array(EmailOutputEventKind).min(1),
  taskTypes: z.array(TaskType).min(1).nullable().default(null),
  sourceLinkIds: z.array(Id).min(1).max(50).nullable().default(null),
});
export type EmailOutputFilters = z.infer<typeof EmailOutputFilters>;

/** A new output's default: claimed tasks only — the case email invites are for. */
export const DEFAULT_EMAIL_OUTPUT_FILTERS: EmailOutputFilters = {
  include: ['claimed_task'],
  taskTypes: null,
  sourceLinkIds: null,
};

const MaskTitle = z.string().trim().min(1).max(120);

/**
 * Add an email invite output to a member. The address receives nothing until
 * someone opens the verification link mailed to it.
 */
export const CreateEmailOutputInput = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  label: z.string().trim().min(1).max(80).optional(),
  filters: EmailOutputFilters.optional(),
  alertMinutes: AlertMinutes.optional(),
  /** Start invites earlier by the estimated travel time, marked with 🚗. */
  padTravelTime: z.boolean().optional(),
  /** Replace every invite's title with this and strip all other non-time properties. */
  maskTitle: MaskTitle.optional(),
});
export type CreateEmailOutputInput = z.infer<typeof CreateEmailOutputInput>;

/** Change an output's label/filters/alerts or pause it. The address is fixed. */
export const UpdateEmailOutputInput = z.object({
  label: z.string().trim().min(1).max(80).nullable().optional(),
  filters: EmailOutputFilters.optional(),
  alertMinutes: AlertMinutes.optional(),
  padTravelTime: z.boolean().optional(),
  /** Null (or blank) turns masking off. */
  maskTitle: MaskTitle.nullable().optional(),
  active: z.boolean().optional(),
});
export type UpdateEmailOutputInput = z.infer<typeof UpdateEmailOutputInput>;

// --- Push notifications ----------------------------------------------------

/**
 * Register (or refresh) this device's APNs token for the signed-in user.
 * Idempotent on `deviceToken`: re-posting the same token updates the row and
 * re-points it at the caller, so signing a second account into one phone moves
 * the device rather than duplicating it.
 */
export const RegisterPushDeviceInput = z.object({
  /** Lowercase hex APNs device token. Apple doesn't fix the length; 64 is today's. */
  deviceToken: z
    .string()
    .regex(/^[0-9a-f]{32,200}$/, 'expected a lowercase hex APNs device token'),
  /** The app's bundle id — becomes the `apns-topic` header for this device. */
  bundleId: z.string().min(1).max(200),
  environment: ApnsEnvironment,
  platform: PushPlatform.default('ios'),
  /**
   * The device's current IANA zone. Seeds the timezone of schedules created from
   * this device — there's no user- or family-level timezone anywhere else in the
   * model, so this is where the digest's idea of "a day" comes from.
   */
  timezone: IanaTimezone.optional(),
});
export type RegisterPushDeviceInput = z.infer<typeof RegisterPushDeviceInput>;

/** Drop this device's registration (sign-out, or the user turning push off). */
export const UnregisterPushDeviceInput = z.object({
  deviceToken: z.string().min(1),
});
export type UnregisterPushDeviceInput = z.infer<typeof UnregisterPushDeviceInput>;

/**
 * How far ahead a digest looks, in whole local days:
 *
 *   from = startOfLocalDay(now) + startOffsetDays          (clamped to `now` when 0)
 *   to   = from's anchor        + startOffsetDays + horizonDays
 *
 * So an evening "what's outstanding for tomorrow" brief is `(1, 1)`, a morning
 * "rest of today" is `(0, 1)`, and "today and tomorrow" is `(0, 2)`.
 */
const StartOffsetDays = z.number().int().min(0).max(7);
const HorizonDays = z.number().int().min(1).max(7);

/** At least one bucket, each at most once — an empty digest can't say anything. */
const NotificationCategories = z
  .array(NotificationCategory)
  .min(1)
  .max(NotificationCategory.options.length)
  .refine(
    (cats) => new Set(cats).size === cats.length,
    'duplicate notification category',
  );

/**
 * A recurring digest of outstanding items, delivered as one push per firing and
 * aggregated across every family the user belongs to.
 *
 * `sendAt` + the day window are read in `timezone`; `weekdayMask` uses the same
 * Mon=bit0 convention as `assignment_rules`. The cron that dispatches these
 * ticks every 15 minutes, so a send time is honoured to the quarter hour.
 */
export const CreateNotificationScheduleInput = z.object({
  label: z.string().min(1).max(60).default('Daily brief'),
  enabled: z.boolean().default(true),
  sendAt: TimeOfDay,
  timezone: IanaTimezone,
  weekdayMask: WeekdayMask.default(127),
  startOffsetDays: StartOffsetDays.default(1),
  horizonDays: HorizonDays.default(1),
  categories: NotificationCategories,
  /** Stay silent when the window turns up nothing, rather than pushing a zero. */
  skipWhenEmpty: z.boolean().default(true),
});
export type CreateNotificationScheduleInput = z.infer<
  typeof CreateNotificationScheduleInput
>;

/** Partial update; omitted fields keep their current value. */
export const UpdateNotificationScheduleInput = z
  .object({
    label: z.string().min(1).max(60),
    enabled: z.boolean(),
    sendAt: TimeOfDay,
    timezone: IanaTimezone,
    weekdayMask: WeekdayMask,
    startOffsetDays: StartOffsetDays,
    horizonDays: HorizonDays,
    categories: NotificationCategories,
    skipWhenEmpty: z.boolean(),
  })
  .partial();
export type UpdateNotificationScheduleInput = z.infer<
  typeof UpdateNotificationScheduleInput
>;

// --- Absence email notices ------------------------------------------------

/**
 * Placeholders a notice template may use. `{schedule}` is the natural-language
 * phrase for the whole day ("leaving at 10:00 AM and returning at 11:30 AM",
 * "arriving at 11:30 AM", "absent all day") and is what the default body uses;
 * `{leaveTime}` / `{returnTime}` are the raw times for custom wording.
 */
export const ABSENCE_NOTICE_PLACEHOLDERS = [
  'child',
  'date',
  'leaveTime',
  'returnTime',
  'reason',
  'parent',
  'schedule',
] as const;

export const DEFAULT_ABSENCE_SUBJECT = 'Absence notice for {child} on {date}';
export const DEFAULT_ABSENCE_BODY = [
  'Hello,',
  '',
  'Please note that {child} will be {schedule} on {date} because of {reason}.',
  '',
  'Thank you,',
  '{parent}',
].join('\n');

const AbsenceAddress = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/, 'invalid email address');

const AbsenceAddressList = z
  .array(AbsenceAddress)
  .max(10)
  .transform((l) => [...new Set(l.map((a) => a.toLowerCase()))]);

/**
 * Per child-to-school-calendar link: who the "Email school" notice goes to and
 * how it is worded. Nothing is sent by the server; the phone's Mail app does
 * it. No recipients means the feature is off for that link.
 */
export const AbsenceNoticeSettingsInput = z.object({
  to: AbsenceAddressList.default([]),
  cc: AbsenceAddressList.default([]),
  subjectTemplate: z.string().trim().max(200).default(DEFAULT_ABSENCE_SUBJECT),
  bodyTemplate: z.string().max(4000).default(DEFAULT_ABSENCE_BODY),
  includeReason: z.boolean().default(false),
});
export type AbsenceNoticeSettingsInput = z.infer<typeof AbsenceNoticeSettingsInput>;

/** A notice has gone out for these times (`sent`), changed since (`needs_update`), or never (`outstanding`). */
export const AbsenceNoticeState = z.enum(['outstanding', 'sent', 'needs_update']);
export type AbsenceNoticeState = z.infer<typeof AbsenceNoticeState>;

/** Why an event has no notice: not a resolved school-day conflict, or no recipients configured. */
export const AbsenceNoticeUnavailableReason = z.enum(['not_eligible']);
export type AbsenceNoticeUnavailableReason = z.infer<
  typeof AbsenceNoticeUnavailableReason
>;

export const AbsenceNotice = z.object({
  familyMemberId: z.string(),
  linkId: z.string(),
  /** School date, `YYYY-MM-DD` in the school feed's timezone. */
  date: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  body: z.string(),
  state: AbsenceNoticeState,
  /** relationName of the member who marked it sent. */
  sentBy: z.string().nullable(),
  sentAt: z.coerce.date().nullable(),
  /** Snapshot of the gaps this composition describes; echo it to `/sent`. */
  gapStamp: z.string(),
  /** The child's relationName. */
  child: z.string(),
  /** Plain-language times, e.g. "leaving at 10:00 AM and returning at 11:30 AM". */
  schedule: z.string(),
  /** An event (the appointment) the notice can be opened from. */
  eventId: z.string(),
});
export type AbsenceNotice = z.infer<typeof AbsenceNotice>;

/** Body of `POST .../absence-notice/sent`. `gapStamp` guards against a stale compose. */
export const MarkAbsenceNoticeSentInput = z.object({
  gapStamp: z.string().max(2000).optional(),
});
export type MarkAbsenceNoticeSentInput = z.infer<typeof MarkAbsenceNoticeSentInput>;
// --- Voice assistant (Siri App Intents) -----------------------------------

/**
 * "Who's picking up Felix tomorrow?" — one member's tasks on one local day.
 *
 * The date and zone come from the device, not the family: "tomorrow" is the
 * asker's tomorrow, and Siri has already resolved it to a calendar date by the
 * time the intent runs. `type` narrows to one kind of task (`any` ⇒ all three);
 * `q` is optional free text matched against the event title ("doctor").
 */
export const AssistantCoverageQuery = z.object({
  memberId: z.string().min(1),
  date: LocalDate,
  tz: IanaTimezone,
  type: z.enum(['any', ...TaskType.options]).default('any'),
  q: z.string().trim().max(100).optional(),
});
export type AssistantCoverageQuery = z.infer<typeof AssistantCoverageQuery>;
