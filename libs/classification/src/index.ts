import {
  parseEcmaRegex,
  type AttendanceRequirement,
  type GeoLocation,
  type OverrideMatchField,
  type OverrideMatchOp,
  type OverrideOutcome,
  type TaskResultType,
  type TaskRuleResultType,
  type TaskRuleScope,
  type TaskType,
} from '@igt/domain';

/**
 * Pure synthesis + task-generation engine. Two decoupled stages, no I/O, and —
 * per the round-6 review — two independent rule pipelines:
 *
 *  Stage A — synthesis: feed occurrences + a link's rule pipeline decide the
 *  SCHEDULE of events on the member's unified calendar (cancel / modify /
 *  ignore the covered baseline day, or add the event alongside it; on a routed
 *  shared family calendar, whether to keep the event for that member at all).
 *  Events the pipeline can't place become pending decisions — an unmatched
 *  exception event, or an event no member's routing rules claimed. The system
 *  never guesses.
 *
 *  Stage B — task generation: a member's TASK-RULE pipeline decides what
 *  claimable tasks each event spawns (a transition = drop-off + pickup, or an
 *  attendance block, with drop-off/pickup windows). Task typing is fully
 *  separate from the schedule.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

// --- Timezone / day helpers (host-independent; anchored via Intl) ----------

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Mon=bit0 … Sun=bit6. */
export function weekdayBit(d: Date): number {
  return (d.getUTCDay() + 6) % 7;
}

/** Offset (ms) of `tz` from UTC at the given instant; 0 for UTC/unknown zones. */
export function tzOffsetMs(tz: string, utcMs: number): number {
  if (tz === 'UTC') return 0;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const m: Record<string, number> = {};
    for (const p of dtf.formatToParts(new Date(utcMs))) {
      if (p.type !== 'literal') m[p.type] = Number(p.value);
    }
    const asUtc = Date.UTC(m.year!, m.month! - 1, m.day!, m.hour!, m.minute!, m.second!);
    return asUtc - utcMs;
  } catch {
    return 0; // unknown timezone → treat as UTC
  }
}

/** Interpret `hhmm` as a wall-clock time in `tz` on `day`'s calendar date → UTC. */
export function wallTimeToUtc(
  day: Date,
  hhmm: string | null | undefined,
  fallbackHour: number,
  tz: string,
): Date {
  const [h, m] = (hhmm ?? '').split(':');
  const hour = h !== undefined && m !== undefined ? Number(h) : fallbackHour;
  const min = h !== undefined && m !== undefined ? Number(m) : 0;
  const guess = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, min);
  return new Date(guess - tzOffsetMs(tz, guess));
}

/** The wall-clock `HH:MM` that `instant` reads in `tz` — `wallTimeToUtc`'s inverse. */
export function wallTimeOf(instant: Date, tz: string): string {
  return new Date(instant.getTime() + tzOffsetMs(tz, instant.getTime()))
    .toISOString()
    .slice(11, 16);
}

/**
 * The calendar date `instant` falls on in `tz`, as this engine's representation
 * of a local date: that date's UTC midnight. Baseline days, all-day events and
 * `bl:` keys are all dates in that form, so a TIMED instant has to go through
 * here before it is compared with one — reading its UTC date (`startOfUtcDay`,
 * `weekdayBit`) lands on the neighbouring day whenever local time and UTC
 * straddle midnight (a 6:30pm Pacific event is already tomorrow in UTC). Uses
 * the offset at `instant` itself, so DST days need no special-casing.
 */
export function localDay(instant: Date, tz: string): Date {
  return startOfUtcDay(new Date(instant.getTime() + tzOffsetMs(tz, instant.getTime())));
}

/**
 * The calendar date an event starts on, in the same UTC-midnight form as
 * `localDay`. An all-day event's `dtstart` already IS its date (UTC midnight),
 * so it is taken as-is; a timed one is read in `tz`.
 */
export function eventLocalDay(e: { dtstart: Date; allDay: boolean }, tz: string): Date {
  return e.allDay ? startOfUtcDay(e.dtstart) : localDay(e.dtstart, tz);
}

/** A baseline day's synthKey: `bl:<linkId>:<YYYY-MM-DD>` (the feed-local date). */
export function baselineKey(linkId: string, date: string): string {
  return `bl:${linkId}:${date}`;
}

/**
 * The link and local date a `bl:` baseline-day key names; null for any other
 * key (a `cf:` segment cut from a day included). Link ids are UUIDs, so they
 * hold no colon.
 */
export function parseBaselineKey(key: string): { linkId: string; date: string } | null {
  const m = /^bl:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(key);
  return m ? { linkId: m[1]!, date: m[2]! } : null;
}

/** `YYYY-MM-DD` for a UTC-day key (used in `bl:` synthKeys). */
export function utcDayString(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

/**
 * Every local-day key (UTC-midnight ms of the date, see `localDay`) an
 * occurrence covers in `tz`, so a multi-day span (e.g. a week-long closure)
 * affects the baseline on *all* its days, not just the first. All-day `dtend`
 * is exclusive (the midnight after the last covered day) and needs no zone; a
 * timed event covers every local day from the one it starts on through the one
 * its last instant falls on. A missing or non-positive-length end covers only
 * the start day.
 */
export function coveredLocalDays(
  e: {
    dtstart: Date;
    dtend: Date | null;
    allDay: boolean;
  },
  tz: string,
): number[] {
  const first = eventLocalDay(e, tz).getTime();
  if (!e.dtend || e.dtend.getTime() <= e.dtstart.getTime()) return [first];
  const endExclusive = e.allDay
    ? startOfUtcDay(e.dtend).getTime()
    : localDay(new Date(e.dtend.getTime() - 1), tz).getTime() + DAY_MS;
  const days: number[] = [];
  for (let d = first; d < endExclusive; d += DAY_MS) days.push(d);
  return days.length > 0 ? days : [first];
}

// --- Matchers (shared by both pipelines) -----------------------------------

/** The occurrence fields a matcher can inspect. */
export interface OccurrenceLike {
  summary: string | null;
  location: string | null;
  description?: string | null;
  allDay: boolean;
  dtstart: Date;
  dtend: Date | null;
}

/** The matcher fields common to override rules and task rules. */
export interface MatcherLike {
  matchField: OverrideMatchField;
  matchOp: OverrideMatchOp;
  matchValue: string | null;
}

function textValue(occ: OccurrenceLike, field: OverrideMatchField): string {
  switch (field) {
    case 'summary':
      return occ.summary ?? '';
    case 'location':
      return occ.location ?? '';
    case 'description':
      return occ.description ?? '';
    case 'any_text':
      return [occ.summary, occ.location, occ.description]
        .filter((v): v is string => !!v)
        .join('\n');
    default:
      return '';
  }
}

function durationMinutes(occ: OccurrenceLike): number {
  if (!occ.dtend) return 0;
  return Math.max(0, (occ.dtend.getTime() - occ.dtstart.getTime()) / 60_000);
}

export function ruleMatches(occ: OccurrenceLike, rule: MatcherLike): boolean {
  if (rule.matchField === 'all_day') {
    if (rule.matchOp === 'is_true') return occ.allDay;
    if (rule.matchOp === 'is_false') return !occ.allDay;
    return false;
  }
  if (rule.matchField === 'duration') {
    const minutes = Number(rule.matchValue);
    if (!Number.isFinite(minutes)) return false;
    if (rule.matchOp === 'gte') return durationMinutes(occ) >= minutes;
    if (rule.matchOp === 'lte') return durationMinutes(occ) <= minutes;
    return false;
  }
  const value = textValue(occ, rule.matchField);
  const pattern = rule.matchValue ?? '';
  switch (rule.matchOp) {
    case 'contains':
      return value.toLowerCase().includes(pattern.toLowerCase());
    case 'starts_with':
      return value.toLowerCase().startsWith(pattern.toLowerCase());
    case 'equals':
      return value === pattern;
    case 'regex':
      try {
        // Supports `/pattern/flags` (as the rule editor documents) or a bare pattern.
        return parseEcmaRegex(pattern).test(value);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/** First matching rule in `position` order (first match wins), or null. */
export function firstMatch<R extends MatcherLike & { position: number }>(
  occ: OccurrenceLike,
  rules: R[],
): R | null {
  const sorted = [...rules].sort((a, b) => a.position - b.position);
  for (const rule of sorted) {
    if (ruleMatches(occ, rule)) return rule;
  }
  return null;
}

// --- Stage A: synthesis (schedule only) ------------------------------------

/** One override rule (schedule pipeline). */
export interface OverrideRuleLike extends MatcherLike {
  id: string;
  position: number;
  outcome: OverrideOutcome;
  params?: Record<string, unknown> | null;
}

/** A source-event occurrence as fed into synthesis (id = source_events.id). */
export interface SourceOccurrence extends OccurrenceLike {
  id: string;
  contentHash: string;
  /** Coordinates the source event carried for `location`, if any. */
  locationGeo?: GeoLocation | null;
}

/** The link config synthesis needs (a `family_member_feeds` row shape). */
export interface LinkConfigLike {
  id: string;
  weekdayMask: number | null;
  dayStart: string | null;
  dayEnd: string | null;
  location: string | null;
  /** Geocoded coords for `location`; stamped onto generated baseline events. */
  locationGeo?: GeoLocation | null;
  /** Summary for generated baseline-day events (e.g. the feed's name). */
  baselineSummary?: string | null;
  /**
   * Dated changes to the baseline hours (exception feeds). Each holds from its
   * `effectiveFrom` until the next one's; days before the earliest use
   * `dayStart`/`dayEnd` above. Order doesn't matter.
   */
  baselineChanges?: BaselineChangeLike[];
  /**
   * One-off hours for single baseline days (exception feeds), at most one per
   * date. The most specific thing that shapes a day: it beats a `modify_day`
   * rule and `baselineChanges` on its date. A `cancel_day` still cancels.
   */
  dayOverrides?: DayOverrideLike[];
}

/** One baseline day's hand-set hours (a `link_day_overrides` row). */
export interface DayOverrideLike {
  /** The baseline day's local date, `YYYY-MM-DD` (its `bl:` key's date). */
  date: string;
  dayStart: string;
  dayEnd: string;
}

/** A dated change to a link's baseline hours (a `link_baseline_changes` row). */
export interface BaselineChangeLike {
  /** Local calendar date the hours start on, `YYYY-MM-DD`. */
  effectiveFrom: string;
  dayStart: string;
  dayEnd: string;
}

/**
 * The baseline hours in force on `day` (a `YYYY-MM-DD` local date): the latest
 * change on or before it, else the link's own hours.
 */
export function baselineHoursOn(
  link: Pick<LinkConfigLike, 'dayStart' | 'dayEnd' | 'baselineChanges'>,
  day: string,
): { dayStart: string | null; dayEnd: string | null } {
  let current: BaselineChangeLike | null = null;
  for (const change of link.baselineChanges ?? []) {
    if (change.effectiveFrom > day) continue;
    if (!current || change.effectiveFrom > current.effectiveFrom) current = change;
  }
  return current
    ? { dayStart: current.dayStart, dayEnd: current.dayEnd }
    : { dayStart: link.dayStart, dayEnd: link.dayEnd };
}

/** A desired event on the member's unified calendar. */
export interface EventIntent {
  synthKey: string;
  /**
   * The source event this intent *is* (an `ev:`/`fb:` event), which the DB ties
   * to its lifetime: `calendar_events.source_event_id` is ON DELETE CASCADE, so
   * the event goes when its source does. Null on a `bl:` baseline day, which
   * outlives any one feed event — see `synthesizeException`.
   */
  sourceEventId: string | null;
  /** The rule that shaped the event (a `bl:` day's `modify_day`, an `add_event`'s match). */
  matchedRuleId: string | null;
  dtstart: Date;
  dtend: Date | null;
  allDay: boolean;
  summary: string | null;
  location: string | null;
  /**
   * Geocoded coords for `location`: the link's on a baseline day, the source
   * event's own on a feed event (see `occurrenceGeo`). Null when nobody had
   * coordinates — the event still carries its free text.
   */
  locationGeo: GeoLocation | null;
  description: string | null;
}

/** An occurrence the pipeline couldn't decide — a human must resolve it. */
export interface PendingIntent {
  sourceEventId: string;
  contentHash: string;
}

export interface SynthesisResult {
  events: EventIntent[];
  pending: PendingIntent[];
}

interface ModifyDayParamsLike {
  dayStart?: string;
  dayEnd?: string;
}

/**
 * All a feed event needs to know about the link it came through: which link it
 * is, and the place that link declares (if any). Both the full `LinkConfigLike`
 * and a routed feed's lighter link satisfy it.
 */
interface EventLinkPlace {
  id: string;
  location?: string | null;
  locationGeo?: GeoLocation | null;
}

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * A feed event's geocode: the coordinates the source event itself carried,
 * else the link's — but only when the two name the same place in text, so the
 * displayed location and the coordinates can never disagree. That fallback is
 * what covers the common case of a feed that writes its venue as plain text
 * while the family has pinned that same venue on the link.
 */
function occurrenceGeo(
  link: EventLinkPlace,
  occ: SourceOccurrence,
): GeoLocation | null {
  if (occ.locationGeo) return occ.locationGeo;
  if (link.locationGeo && sameText(occ.location, link.location)) return link.locationGeo;
  return null;
}

function occurrenceEvent(
  link: EventLinkPlace,
  occ: SourceOccurrence,
  matchedRuleId: string | null = null,
): EventIntent {
  return {
    synthKey: `ev:${link.id}:${occ.id}`,
    sourceEventId: occ.id,
    matchedRuleId,
    dtstart: occ.dtstart,
    dtend: occ.dtend,
    allDay: occ.allDay,
    summary: occ.summary,
    location: occ.location,
    locationGeo: occurrenceGeo(link, occ),
    // The source's DESCRIPTION is for RULE MATCHING (`occ.description` is what
    // `ruleMatches` read above us) and stops here: `calendar_events.description`
    // is what the mirror writes to a member's calendar and what an email invite
    // carries, and a feed's body (often a newsletter) shouldn't land there
    // without its own decision. Task rules get the source text separately
    // (task-gen looks it up off `sourceEventId`).
    description: null,
  };
}

export interface SynthesisWindow {
  start: Date;
  end: Date;
}

/**
 * Standard feed: every occurrence lands on the unified calendar as-is. A
 * standard feed's events mean what they say, so there are no schedule overrides
 * to apply and nothing ever pends. Task typing is decided later by task rules.
 * (A standard feed marked `routed` goes through `synthesizeRouted` instead —
 * see there for the shared-family-calendar case.)
 */
export function synthesizeStandard(
  link: LinkConfigLike,
  occurrences: SourceOccurrence[],
): SynthesisResult {
  return { events: occurrences.map((o) => occurrenceEvent(link, o)), pending: [] };
}

/** One link of a routed feed, with the `keep` pipeline that filters it. */
export interface RoutedLink extends EventLinkPlace {
  id: string;
  rules: OverrideRuleLike[];
}

export interface RoutedSynthesisResult {
  /** Link id → the occurrences routed onto that member's calendar. */
  byLink: Map<string, EventIntent[]>;
  /** Occurrences no link kept — one routing decision per link of the feed. */
  unrouted: PendingIntent[];
}

/**
 * Routed feed — the shared family calendar: ONE calendar carrying events for
 * several members, split back out per member. Each link's `keep` rules are a
 * filter over the same occurrence set (not a schedule override), so unlike
 * every other mode this runs across all of a feed's links at once: an
 * occurrence lands on the calendar of every member whose link keeps it, and an
 * occurrence NO link keeps is unrouted — the system won't guess whose it is, so
 * it becomes a routing decision instead (raised on each link, answered once).
 *
 * Keeping is per link and independent: two siblings' rules can both match the
 * same "Swim practice" and both get it. Rule order within a link still decides
 * which rule is credited (`matchedRuleId`), but with one outcome the answer is
 * binary — kept or not.
 */
export function synthesizeRouted(
  links: RoutedLink[],
  occurrences: SourceOccurrence[],
): RoutedSynthesisResult {
  const byLink = new Map<string, EventIntent[]>(links.map((l) => [l.id, []]));
  const unrouted: PendingIntent[] = [];
  for (const occ of occurrences) {
    let kept = false;
    for (const link of links) {
      const rule = firstMatch(
        occ,
        link.rules.filter((r) => r.outcome === 'keep'),
      );
      if (!rule) continue;
      byLink.get(link.id)!.push(occurrenceEvent(link, occ, rule.id));
      kept = true;
    }
    if (!kept) unrouted.push({ sourceEventId: occ.id, contentHash: occ.contentHash });
  }
  return { byLink, unrouted };
}

/**
 * The instant `instant`'s calendar day begins in `tz`: local midnight, or the
 * first instant after it where a DST change skips midnight.
 */
export function startOfLocalDay(instant: Date, tz: string): Date {
  const day = localDay(instant, tz);
  // The offset in force at UTC midnight can be the wrong side of that day's DST
  // change, so take it again at the first answer.
  const first = day.getTime() - tzOffsetMs(tz, day.getTime());
  const second = new Date(day.getTime() - tzOffsetMs(tz, first));
  return localDay(second, tz).getTime() === day.getTime() ? second : new Date(first);
}

/**
 * Does this span cover whole days and nothing else, i.e. start and end on a day
 * boundary in `tz`? This is how an all-day event looks through free/busy, which
 * reports only instants. Judged on boundaries, not length: a DST day is 23 or
 * 25 hours, and a noon-to-noon block is 24.
 */
export function spansFullDays(
  e: Pick<SourceOccurrence, 'dtstart' | 'dtend' | 'allDay'>,
  tz: string,
): boolean {
  if (e.allDay) return true;
  if (!e.dtend || e.dtend <= e.dtstart) return false;
  return [e.dtstart, e.dtend].every((t) => startOfLocalDay(t, tz).getTime() === t.getTime());
}

/**
 * Busy feed (the calendar-firewall input): occurrences are opaque availability
 * intervals read via Google free/busy — they carry no titles or locations by
 * construction. Each lands on the unified calendar as a detail-free block
 * labeled with the link's summary ("Busy" when unnamed). No override rules
 * apply and nothing ever pends; the interval itself is the whole payload.
 *
 * The one thing a busy block can say about *place* is what the family declared
 * on the link — "this calendar's busy time happens at the office". That's their
 * own annotation, never anything read from the source calendar (nothing of the
 * sort ever crosses Google's ACL boundary), and it's what lets a busy block
 * stand in as the place a following drop-off/pickup is driven from. Left unset,
 * blocks stay exactly as detail-free as before.
 */
export function synthesizeBusy(
  link: LinkConfigLike,
  occurrences: SourceOccurrence[],
): SynthesisResult {
  return {
    events: occurrences.map((occ) => ({
      synthKey: `fb:${link.id}:${occ.id}`,
      sourceEventId: occ.id,
      matchedRuleId: null,
      dtstart: occ.dtstart,
      dtend: occ.dtend,
      allDay: occ.allDay,
      summary: link.baselineSummary ?? 'Busy',
      location: link.location ?? null,
      locationGeo: link.locationGeo ?? null,
      description: null,
    })),
    pending: [],
  };
}

/**
 * Exception-only feed: normal days come from the link's baseline (weekday mask
 * + day start/end, or the dated `baselineChanges` in force that day), feed
 * events apply schedule overrides. Per covered day the winning (lowest-position)
 * rule decides: `cancel_day` drops the day's baseline event, `modify_day`
 * patches its hours, `ignore` keeps the baseline. A hand-set `dayOverrides`
 * entry for the date replaces whichever hours that leaves (but can't bring
 * back a cancelled day). An
 * occurrence matching NO rule becomes a pending decision — the baseline still
 * stands until a human resolves it.
 *
 * A baseline day never carries the winning occurrence's id as its
 * `sourceEventId`, only the winning rule's id as `matchedRuleId`. The day is the
 * link's own schedule, not a copy of the exception event: it exists whether or
 * not the exception does, and `calendar_events.source_event_id` cascades on
 * delete, so tying the day to the exception would delete it (and orphan the
 * drop-off/pickup tasks anyone had claimed on it) the moment the feed dropped
 * that event, only for the next synthesis to re-create it under a new id.
 * `matchedRuleId` has no such problem — its FK is SET NULL, and the next
 * synthesis re-stamps it.
 *
 * `add_event` is the one outcome that isn't about the baseline day: the
 * occurrence lands on the calendar as its own event (an `ev:` key, exactly as a
 * standard feed's events do), *in addition to* whatever the day's baseline
 * does. A school feed's "Community Dinner" is the case — the family attends the
 * dinner and the school day is untouched — so these occurrences sit out the
 * per-day ruling entirely (they neither win a day nor block another
 * occurrence's cancel/modify), and they're emitted whether or not the day is a
 * baseline day at all (a Saturday event still shows up). What the added event
 * generates — an attendance block, or a drop-off/pickup pair — is the task-rule
 * pipeline's call, like any other event.
 */
export function synthesizeException(
  link: LinkConfigLike,
  occurrences: SourceOccurrence[],
  rules: OverrideRuleLike[],
  window: SynthesisWindow,
  tz: string,
): SynthesisResult {
  const events: EventIntent[] = [];
  const pending: PendingIntent[] = [];

  interface DayRuling {
    rule: OverrideRuleLike;
  }
  const dayRulings = new Map<number, DayRuling[]>();
  for (const occ of occurrences) {
    const rule = firstMatch(occ, rules);
    if (!rule) {
      pending.push({ sourceEventId: occ.id, contentHash: occ.contentHash });
      continue;
    }
    if (rule.outcome === 'add_event') {
      events.push(occurrenceEvent(link, occ, rule.id));
      continue;
    }
    for (const day of coveredLocalDays(occ, tz)) {
      (dayRulings.get(day) ?? dayRulings.set(day, []).get(day)!).push({ rule });
    }
  }

  const dayOverrides = new Map((link.dayOverrides ?? []).map((o) => [o.date, o]));

  if (link.weekdayMask != null) {
    const windowStart = startOfUtcDay(window.start);
    for (
      let day = windowStart;
      day < window.end;
      day = new Date(day.getTime() + DAY_MS)
    ) {
      if ((link.weekdayMask & (1 << weekdayBit(day))) === 0) continue;

      const rulings = dayRulings.get(day.getTime()) ?? [];
      rulings.sort((a, b) => a.rule.position - b.rule.position);
      const winner = rulings[0] ?? null;

      if (winner?.rule.outcome === 'cancel_day') continue;

      const modify =
        winner?.rule.outcome === 'modify_day'
          ? ((winner.rule.params ?? {}) as ModifyDayParamsLike)
          : null;
      const dayKey = utcDayString(day.getTime());
      const hours = baselineHoursOn(link, dayKey);
      const override = dayOverrides.get(dayKey);
      const dtstart = wallTimeToUtc(
        day,
        override?.dayStart ?? modify?.dayStart ?? hours.dayStart,
        8,
        tz,
      );
      const dtend = wallTimeToUtc(
        day,
        override?.dayEnd ?? modify?.dayEnd ?? hours.dayEnd,
        15,
        tz,
      );

      events.push({
        synthKey: baselineKey(link.id, dayKey),
        sourceEventId: null,
        matchedRuleId: winner?.rule.id ?? null,
        dtstart,
        dtend,
        allDay: false,
        summary: link.baselineSummary ?? null,
        location: link.location ?? null,
        locationGeo: link.locationGeo ?? null,
        description: null,
      });
    }
  }

  return { events, pending };
}

// --- Stage B: task generation (typing pipeline) ----------------------------

/** One task rule (typing pipeline). */
export interface TaskRuleLike extends MatcherLike {
  id: string;
  position: number;
  scope: TaskRuleScope;
  /** Which source calendar it lives on; null = the member's unified/direct calendar. */
  linkId: string | null;
  resultType: TaskRuleResultType;
  dropoffWindowMin?: number | null;
  pickupWindowMin?: number | null;
}

/** A calendar's terminal default when no task rule matches. */
export interface TaskDefault {
  resultType: TaskResultType;
  dropoffWindowMin: number;
  pickupWindowMin: number;
}

/** The resolved task shape for an event (from a rule, or the calendar default). */
export interface TaskResolution {
  resultType: TaskRuleResultType;
  dropoffWindowMin: number;
  pickupWindowMin: number;
}

/**
 * The subset of a member's task rules that governs one calendar, in evaluation
 * order: every `all_calendars` rule plus the `this_calendar` rules whose
 * `linkId` matches (null = the unified/direct calendar), sorted by shared
 * `position`. Used both to evaluate task typing and to render the 6k pipeline.
 */
export function taskRulesForCalendar(
  rules: TaskRuleLike[],
  calendarLinkId: string | null,
): TaskRuleLike[] {
  return rules
    .filter(
      (r) =>
        r.scope === 'all_calendars' ||
        (r.scope === 'this_calendar' && (r.linkId ?? null) === calendarLinkId),
    )
    .sort((a, b) => a.position - b.position);
}

/**
 * Resolve what an event on a given calendar should generate: the first matching
 * rule in that calendar's applicable subset, else the calendar's default.
 * `omittedRuleIds` are rules this one event has been excepted from — they're
 * skipped, so the event falls through as if they didn't match it.
 */
export function resolveTaskResult(
  occ: OccurrenceLike,
  rules: TaskRuleLike[],
  calendarLinkId: string | null,
  fallback: TaskDefault,
  omittedRuleIds?: ReadonlySet<string>,
): TaskResolution & { ruleId: string | null } {
  const applicable = taskRulesForCalendar(rules, calendarLinkId).filter(
    (r) => !omittedRuleIds?.has(r.id),
  );
  const match = firstMatch(occ, applicable);
  if (match) {
    return {
      ruleId: match.id,
      resultType: match.resultType,
      dropoffWindowMin: match.dropoffWindowMin ?? fallback.dropoffWindowMin,
      pickupWindowMin: match.pickupWindowMin ?? fallback.pickupWindowMin,
    };
  }
  return {
    ruleId: null,
    resultType: fallback.resultType,
    dropoffWindowMin: fallback.dropoffWindowMin,
    pickupWindowMin: fallback.pickupWindowMin,
  };
}

// --- Stage C: assignment (auto-claim a task's owner) -----------------------

/** Start of the Monday-anchored week containing the calendar day `d` (UTC-midnight form). */
export function startOfUtcWeek(d: Date): Date {
  const day = startOfUtcDay(d);
  return new Date(day.getTime() - weekdayBit(day) * DAY_MS);
}

/**
 * Whether `occ` falls on an "on" week of a cadence anchored to `anchorDate`'s
 * week. cadence 1 ⇒ always; cadence 2 ⇒ every other week starting the anchor's
 * week; etc. Weeks are Monday-anchored, consistent with `weekdayBit`. Both
 * dates are read as CALENDAR DAYS (their UTC date, the engine's local-date
 * representation, as synthesis's baseline `weekdayMask` does) — an instant must
 * go through `localDay` first, as `assignmentRuleMatches` does, or an evening
 * event near a week boundary lands in the neighbouring week.
 */
export function weekParityMatches(
  anchorDate: Date | null,
  occ: Date,
  cadenceWeeks: number,
): boolean {
  if (cadenceWeeks <= 1) return true;
  if (!anchorDate) return true; // no anchor ⇒ fall back to weekly (defensive)
  const weeks = Math.round(
    (startOfUtcWeek(occ).getTime() - startOfUtcWeek(anchorDate).getTime()) /
      (7 * DAY_MS),
  );
  return ((weeks % cadenceWeeks) + cadenceWeeks) % cadenceWeeks === 0;
}

/** One assignment rule (auto-claim pipeline). */
export interface AssignmentRuleLike {
  id: string;
  position: number;
  ownerMemberId: string;
  aboutMemberId: string | null;
  linkId: string | null;
  taskType: TaskType | null;
  weekdayMask: number;
  cadenceWeeks: number;
  anchorDate: Date | null;
}

/** The task facts an assignment rule matches against. */
export interface AssignmentCandidate {
  aboutMemberId: string;
  linkId: string | null;
  type: TaskType;
  dtstart: Date;
  /** The event is all-day: `dtstart` is already its date (UTC midnight), not an instant. */
  allDay?: boolean;
  /**
   * IANA zone the event's wall clock is in (its feed's, else the member's
   * calendar's). The weekday mask and cadence week are judged on the local date
   * `dtstart` falls on in this zone, not its UTC date. Default `'UTC'`.
   */
  tz?: string;
  /**
   * Rules this task has been omitted from (one-off exceptions): they're
   * skipped, so the task falls to the next matching rule or stays unclaimed.
   */
  omittedRuleIds?: ReadonlySet<string>;
}

/** A rule matches when every present filter matches and the cadence is "on". */
export function assignmentRuleMatches(
  rule: AssignmentRuleLike,
  cand: AssignmentCandidate,
): boolean {
  if (rule.aboutMemberId && rule.aboutMemberId !== cand.aboutMemberId) return false;
  if (rule.linkId && rule.linkId !== cand.linkId) return false;
  if (rule.taskType && rule.taskType !== cand.type) return false;
  // Weekday and cadence week are about the day the family lives the event on, so
  // read the event's start in its own zone (see `localDay`).
  const day = eventLocalDay(
    { dtstart: cand.dtstart, allDay: cand.allDay ?? false },
    cand.tz ?? 'UTC',
  );
  if (rule.weekdayMask && (rule.weekdayMask & (1 << weekdayBit(day))) === 0) {
    return false;
  }
  return weekParityMatches(rule.anchorDate, day, rule.cadenceWeeks);
}

/**
 * The first assignment rule (by `position`) that claims a task, or null.
 * First-match-wins gives deterministic conflict resolution when several rules
 * could apply. Owner validity (still a caretaker) is enforced by the caller.
 */
export function resolveTaskOwner(
  cand: AssignmentCandidate,
  rules: AssignmentRuleLike[],
): AssignmentRuleLike | null {
  const sorted = [...rules].sort((a, b) => a.position - b.position);
  for (const rule of sorted) {
    if (cand.omittedRuleIds?.has(rule.id)) continue;
    if (assignmentRuleMatches(rule, cand)) return rule;
  }
  return null;
}

export interface TaskIntent {
  type: TaskType;
  attendanceRequirement: AttendanceRequirement | null;
  dtstart: Date;
  dtend: Date | null;
  location: string | null;
  /**
   * Geocoded coords for `location`, carried straight from the event. A task is
   * always about being *at* the event's place, so the geocode travels with the
   * text — it's what lets the claimed event drive Apple's travel time.
   */
  locationGeo: GeoLocation | null;
}

/** Pad an anchor instant into a claimable window of `windowMin` minutes. */
function windowEnd(anchor: Date, windowMin: number): Date | null {
  return windowMin > 0 ? new Date(anchor.getTime() + windowMin * 60_000) : null;
}

/**
 * Resolve a transition task's `[dtstart, dtend]` around its anchor for a signed
 * window length (minutes). A positive length extends the window forward from the
 * anchor (`dtstart` at the anchor); a negative length reverses it, placing the
 * window before the anchor (`dtend` at the anchor) so the stored interval stays
 * ordered; 0 collapses to a point (`dtend: null`). Used for user-set duration
 * overrides — the anchor stays fixed to the event while the window flips sides.
 */
export function transitionWindow(
  anchor: Date,
  durationMin: number,
): { dtstart: Date; dtend: Date | null } {
  if (durationMin === 0) return { dtstart: anchor, dtend: null };
  if (durationMin > 0) {
    return { dtstart: anchor, dtend: new Date(anchor.getTime() + durationMin * 60_000) };
  }
  return { dtstart: new Date(anchor.getTime() + durationMin * 60_000), dtend: anchor };
}

/**
 * What claimable tasks an event spawns, given its resolved result type. A
 * `transition` yields a drop-off (padded from the event start) and a pickup
 * (padded from the event end); `attendance` yields one task spanning the event;
 * `none` (a rule that ignores the event) yields nothing.
 */
export function generateTaskIntents(
  event: {
    dtstart: Date;
    dtend: Date | null;
    location?: string | null;
    locationGeo?: GeoLocation | null;
  },
  resolution: TaskResolution,
): TaskIntent[] {
  const location = event.location ?? null;
  const locationGeo = event.locationGeo ?? null;
  if (resolution.resultType === 'none') return [];
  if (resolution.resultType === 'attendance') {
    return [
      {
        type: 'attendance',
        attendanceRequirement: 'any',
        dtstart: event.dtstart,
        dtend: event.dtend,
        location,
        locationGeo,
      },
    ];
  }
  const pickupAnchor = event.dtend ?? event.dtstart;
  return [
    {
      type: 'dropoff',
      attendanceRequirement: null,
      dtstart: event.dtstart,
      dtend: windowEnd(event.dtstart, resolution.dropoffWindowMin),
      location,
      locationGeo,
    },
    {
      type: 'pickup',
      attendanceRequirement: null,
      dtstart: pickupAnchor,
      dtend: windowEnd(pickupAnchor, resolution.pickupWindowMin),
      location,
      locationGeo,
    },
  ];
}

// --- Stage C: conflict detection & masking (a member's unified calendar) -----

/**
 * A member can't be in two places at once. When events on one unified calendar
 * overlap, the higher-priority one wins and the lower-priority *maskable* one is
 * trimmed or split around it. Priority is a plain number, lower wins — the
 * caller maps manual (human) events above every feed, and feeds by their
 * per-member link position (see the conflict service). This stage is pure: it
 * finds the overlaps and computes the split geometry; whether a split is applied
 * is an admin decision recorded outside the engine.
 */

/** An event on a member's calendar as the conflict engine sees it. */
export interface PriorityInterval {
  /** Stable identity — the calendar_event synthKey. */
  key: string;
  dtstart: Date;
  dtend: Date | null;
  /** Lower wins; manual/human events rank above every feed. */
  priority: number;
  /** Only maskable events (synthesized feed events) can be trimmed/split. */
  maskable: boolean;
}

/** A half-open interval [dtstart, dtend). */
export interface Interval {
  dtstart: Date;
  dtend: Date;
}

/**
 * Do two events occupy a common instant? Half-open [start, end): touching
 * edges (one ends exactly as the other starts) don't overlap, and a point event
 * (no end) can't double-book anything.
 */
export function intervalsOverlap(
  a: { dtstart: Date; dtend: Date | null },
  b: { dtstart: Date; dtend: Date | null },
): boolean {
  const ae = a.dtend?.getTime();
  const be = b.dtend?.getTime();
  if (ae == null || be == null) return false;
  return a.dtstart.getTime() < be && b.dtstart.getTime() < ae;
}

/** One detected conflict: a maskable loser overlapped by a higher-priority winner. */
export interface ConflictPair {
  loserKey: string;
  winnerKey: string;
}

/**
 * Every (loser, winner) pair where a maskable event is overlapped by a strictly
 * higher-priority one. Returned in a deterministic order (loser key, then winner
 * key) so the caller can diff against stored conflicts and reconcile.
 */
export function detectConflicts(events: PriorityInterval[]): ConflictPair[] {
  const pairs: ConflictPair[] = [];
  for (const loser of events) {
    if (!loser.maskable || loser.dtend == null) continue;
    for (const winner of events) {
      if (winner.key === loser.key) continue;
      if (winner.priority >= loser.priority) continue; // only a strictly higher event wins
      if (!intervalsOverlap(loser, winner)) continue;
      pairs.push({ loserKey: loser.key, winnerKey: winner.key });
    }
  }
  pairs.sort((a, b) =>
    a.loserKey === b.loserKey
      ? a.winnerKey.localeCompare(b.winnerKey)
      : a.loserKey.localeCompare(b.loserKey),
  );
  return pairs;
}

/**
 * Subtract a set of cut intervals from a base interval, yielding the surviving
 * segments in order. A cut covering the whole base yields none (fully
 * displaced); a cut in the middle splits the base in two (leave + return); a cut
 * at an edge trims it (attend part). Cuts are clamped to the base and merged, so
 * overlapping or adjacent winners collapse into one gap.
 */
export function subtractIntervals(base: Interval, cuts: Interval[]): Interval[] {
  const bs = base.dtstart.getTime();
  const be = base.dtend.getTime();
  if (be <= bs) return [];
  const clamped = cuts
    .map((c) => ({
      s: Math.max(bs, c.dtstart.getTime()),
      e: Math.min(be, c.dtend.getTime()),
    }))
    .filter((c) => c.e > c.s)
    .sort((a, b) => a.s - b.s);
  const out: Interval[] = [];
  let cursor = bs;
  for (const c of clamped) {
    if (c.s > cursor) out.push({ dtstart: new Date(cursor), dtend: new Date(c.s) });
    cursor = Math.max(cursor, c.e);
  }
  if (cursor < be) out.push({ dtstart: new Date(cursor), dtend: new Date(be) });
  return out;
}

// --- Stage D: travel estimation (how long the trip there takes) --------------

/**
 * Distance in kilometres between two points, great-circle (haversine).
 * Exported for testing; callers want `estimateTravelMinutes`.
 */
export function haversineKm(from: GeoLocation, to: GeoLocation): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(to.lat - from.lat);
  const dLon = rad(to.lon - from.lon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Roads aren't straight lines. A 1.3 multiplier on the great-circle distance is
 * the usual planning-grade approximation of real road distance.
 */
const ROAD_FACTOR = 1.3;
/**
 * Door-to-door overhead every trip pays regardless of distance: getting to the
 * car, parking, walking in with a child.
 */
const OVERHEAD_MIN = 4;
/** Rounded to this step, the way Apple's own travel-time picker offers values. */
const STEP_MIN = 5;
const MIN_TRAVEL_MIN = 5;
const MAX_TRAVEL_MIN = 120;

/**
 * Average door-to-door speed (km/h) for a trip of `km` road kilometres. Short
 * hops are dominated by stop signs and school zones; long ones are mostly
 * highway, so the effective speed climbs with distance.
 */
function averageSpeedKmh(km: number): number {
  if (km <= 3) return 24;
  if (km <= 15) return 40;
  if (km <= 50) return 65;
  return 85;
}

/**
 * Estimate the minutes it takes to get from one place to another.
 *
 * This is deliberately a *seed*, not a routing result: we have no routing
 * service (and no traffic) server-side, so it's distance, a road factor, a
 * distance-dependent average speed, and a fixed door-to-door overhead, rounded
 * to a 5-minute step. Apple re-derives the real leave-by time from live traffic
 * against the event's coordinates — what it needs from us is a travel block of
 * roughly the right size, which is what makes it show travel time at all.
 */
export function estimateTravelMinutes(from: GeoLocation, to: GeoLocation): number {
  const km = haversineKm(from, to) * ROAD_FACTOR;
  const minutes = (km / averageSpeedKmh(km)) * 60 + OVERHEAD_MIN;
  const rounded = Math.ceil(minutes / STEP_MIN) * STEP_MIN;
  return Math.min(MAX_TRAVEL_MIN, Math.max(MIN_TRAVEL_MIN, rounded));
}
