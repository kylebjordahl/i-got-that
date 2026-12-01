import {
  and,
  calendarEvents,
  type Db,
  emailOutputMirrors,
  emailOutputs,
  emailRecipients,
  emailVerifications,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  memberCalendars,
} from '@igt/db';
import {
  buildHtmlEmailMime,
  type DeliveryEvent,
  type DeliveryTarget,
  EmailImipProvider,
  formatEventTime,
  unsubscribeHeaders,
} from '@igt/delivery';
import { geoKey, type EmailOutputEventKind, type EmailOutputFilters } from '@igt/domain';
import type { Outbox } from '../lib/email.js';
import { randomToken, sha256hex } from '../lib/crypto.js';
import { transactionalEmailHtml } from '../lib/email-template.js';
import {
  claimedTaskMeta,
  type ClaimedTaskMeta,
  eventTravelMinutes,
  linkTimezones,
  type TravelContext,
  travelContext,
  mirroredSummary,
  type SyncResult,
} from './mirror.js';
import { endsAtOrAfter } from './synthesis.js';

type CalendarEventRow = typeof calendarEvents.$inferSelect;
type EmailOutputRow = typeof emailOutputs.$inferSelect;

/**
 * Email invite outputs: iMIP invites for a filtered slice of a member's
 * unified calendar, mailed to an address that proved it wants them.
 *
 * Same reconcile shape as the calendar mirror (`mirror.ts`), with the
 * differences an inbox forces:
 * - every write is a mail someone reads, so the set is bounded in time — only
 *   events that haven't ended and start within `EMAIL_INVITE_HORIZON_DAYS` —
 *   and each run sends at most `EMAIL_INVITE_SENDS_PER_RUN` per output, the
 *   nearest events first, leaving the rest to the next tick;
 * - an event that has simply finished is forgotten, not cancelled;
 * - an unverified output sends nothing at all.
 */

export const EMAIL_INVITE_HORIZON_DAYS = 60;
export const EMAIL_INVITE_SENDS_PER_RUN = 25;
/** How many email outputs one member may have. */
export const EMAIL_OUTPUTS_PER_MEMBER = 10;
/**
 * Verification mails one user may cause per rolling 24 hours, across every
 * family and member. This is the anti-spam limit: it's the only way the app
 * mails an address nobody has vouched for, so it caps how many strangers one
 * account can reach in a day.
 */
export const EMAIL_VERIFICATION_DAILY_CAP = 5;
const VERIFICATION_TTL_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Which filter bucket an event on the unified calendar falls in, if any. */
export function emailOutputEventKind(event: CalendarEventRow): EmailOutputEventKind | null {
  if (event.provenance === 'claimed_task') return 'claimed_task';
  if (event.provenance !== 'synthesized') return null;
  return event.synthKey.startsWith('fb:') ? 'busy' : 'schedule';
}

export function matchesEmailOutputFilters(
  filters: EmailOutputFilters,
  event: CalendarEventRow,
  task: ClaimedTaskMeta | undefined,
): boolean {
  const kind = emailOutputEventKind(event);
  if (!kind || !filters.include.includes(kind)) return false;
  if (kind === 'claimed_task' && filters.taskTypes) {
    if (!task || !filters.taskTypes.includes(task.type as never)) return false;
  }
  if (filters.sourceLinkIds) {
    const source = kind === 'claimed_task' ? task?.sourceLinkId : event.linkId;
    if (!source || !filters.sourceLinkIds.includes(source)) return false;
  }
  return true;
}

function eventEnd(event: { dtstart: Date; dtend: Date | null }): Date {
  return event.dtend ?? event.dtstart;
}

function inviteUid(outputId: string, calendarEventId: string): string {
  // `igt-` prefix: if the invite is accepted onto a calendar we read back, the
  // read-back recursion guard skips it (see readback.ts).
  return `igt-em-${outputId}-${calendarEventId}`;
}

function hashInvite(
  summary: string,
  event: CalendarEventRow,
  alertMinutes: number[],
  timezone: string | undefined,
  paddedMinutes: number,
  masked: boolean,
): string {
  const parts = [
    summary,
    masked ? 'm' : '',
    String(paddedMinutes),
    event.dtstart.toISOString(),
    event.dtend ? event.dtend.toISOString() : '',
    event.allDay ? '1' : '0',
    event.location ?? '',
    geoKey(event.locationGeo),
    event.description ?? '',
    alertMinutes.join(','),
    timezone ?? '',
    // Bump when the invite's .ics shape changes in a way recipients should
    // pick up (ics2: embedded VTIMEZONE), so live invites are re-sent once.
    'ics2',
  ].join('|');
  let h = 5381;
  for (let i = 0; i < parts.length; i++) h = ((h << 5) + h) ^ parts.charCodeAt(i);
  return (h >>> 0).toString(16);
}

function emptyResult(): SyncResult {
  return { targets: 0, created: 0, updated: 0, removed: 0, errors: [] };
}

function target(email: string, unsubscribeUrl: string): DeliveryTarget {
  return { method: 'email', addressOrUrl: email, unsubscribeUrl };
}

// --- Recipients & opting out ---------------------------------------------------

type EmailRecipientRow = typeof emailRecipients.$inferSelect;

/** The recipient row for `email`, created (with its unsubscribe token) on first use. */
export async function recipientFor(db: Db, email: string): Promise<EmailRecipientRow> {
  await db
    .insert(emailRecipients)
    .values({ email, unsubscribeToken: randomToken() })
    .onConflictDoNothing();
  return (
    await db.select().from(emailRecipients).where(eq(emailRecipients.email, email)).limit(1)
  )[0]!;
}

/**
 * Padding for travel: when the output asks for it and the event is a trip
 * (see `eventTravelMinutes` — claimed drop-offs, pickups and attendance, or a
 * human override), start the invite that much earlier and say so in the
 * title and description. The recipient's calendar then blocks the drive as
 * well as the event, which most calendars have no field for. All-day events
 * are never padded.
 */
function padForTravel(
  event: CalendarEventRow,
  summary: string,
  minutes: number,
  timezone: string | undefined,
  masked: boolean,
): { start: Date; summary: string; description: string | undefined } {
  const body = masked ? undefined : (event.description ?? undefined);
  if (minutes <= 0 || event.allDay) {
    return { start: event.dtstart, summary, description: body };
  }
  const note =
    `Includes ${minutes} min travel. ${summary} itself starts at ` +
    `${formatEventTime(event.dtstart, timezone)}.`;
  return {
    start: new Date(event.dtstart.getTime() - minutes * 60_000),
    summary: `🚗 ${summary}`,
    description: body ? `${note}\n\n${body}` : note,
  };
}

/** The link in every mail to a recipient; `linkBase` as for verification links. */
export function unsubscribeUrl(linkBase: string, recipient: EmailRecipientRow): string {
  return `${linkBase}/email/unsubscribe/${recipient.unsubscribeToken}`;
}

/**
 * Opt the address behind `token` out (or back in). Returns the address, or
 * null for an unknown token. Opting back in only lifts the block: nothing is
 * re-sent until the next reconcile, and outputs keep their own verification.
 */
export async function setUnsubscribed(
  db: Db,
  token: string,
  unsubscribed: boolean,
  now = new Date(),
): Promise<string | null> {
  const row = (
    await db
      .update(emailRecipients)
      .set({ unsubscribedAt: unsubscribed ? now : null })
      .where(eq(emailRecipients.unsubscribeToken, token))
      .returning({ email: emailRecipients.email })
  )[0];
  return row?.email ?? null;
}

export async function recipientByToken(
  db: Db,
  token: string,
): Promise<EmailRecipientRow | undefined> {
  return (
    await db
      .select()
      .from(emailRecipients)
      .where(eq(emailRecipients.unsubscribeToken, token))
      .limit(1)
  )[0];
}

/**
 * Reconcile every email output on one member. Call only when `emailEnabled`:
 * with a capture-only outbox this would record invites as sent that never
 * left, and nothing would re-send them once mail is switched on.
 */
export async function syncMemberEmailOutputs(
  db: Db,
  outbox: Outbox,
  memberId: string,
  now: Date = new Date(),
  linkBase = '',
): Promise<SyncResult> {
  const result = emptyResult();
  const outputs = await db
    .select()
    .from(emailOutputs)
    .where(eq(emailOutputs.familyMemberId, memberId));
  const verified = outputs.filter((o) => o.verifiedAt != null);
  if (verified.length === 0) return result;

  const horizon = new Date(now.getTime() + EMAIL_INVITE_HORIZON_DAYS * DAY_MS);
  const candidates = (
    await db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.familyMemberId, memberId),
          inArray(calendarEvents.provenance, ['synthesized', 'claimed_task']),
          isNull(calendarEvents.maskedAt),
          lte(calendarEvents.dtstart, horizon),
          // Only what hasn't ended: a finished event is forgotten, so there's no
          // reason to load a member's whole history just to drop it.
          endsAtOrAfter(calendarEvents.dtstart, calendarEvents.dtend, now),
        ),
      )
  ).sort((a, b) => a.dtstart.getTime() - b.dtstart.getTime());
  const familyId = verified[0]!.familyId;
  const timezones = await linkTimezones(db, familyId);
  // Last resort for events with no feed zone (a feed that advertises none, a
  // claimed task whose source event is gone): the zone the member's own target
  // calendar is in, rather than bare UTC.
  const [memberCal] = await db
    .select({ timezone: memberCalendars.timezone })
    .from(memberCalendars)
    .where(eq(memberCalendars.familyMemberId, memberId))
    .limit(1);
  const fallbackTimezone = memberCal?.timezone ?? undefined;
  const claimedTasks = await claimedTaskMeta(
    db,
    candidates.flatMap((e) => (e.taskId ? [e.taskId] : [])),
  );
  const provider = new EmailImipProvider(outbox.send, outbox.from);
  // Only loaded when some output pads for travel: it reads the stretch of the
  // member's calendar that can precede the trips being invited.
  let travel: TravelContext | null = null;

  for (const output of verified) {
    result.targets++;
    const recipient = await recipientFor(db, output.email);
    // Opted out: nothing at all, not even cancellations. Mirror rows are kept
    // so opting back in resumes by updating rather than re-inviting.
    if (recipient.unsubscribedAt) continue;
    const to = target(output.email, unsubscribeUrl(linkBase, recipient));
    const desired = output.active
      ? candidates.filter((e) =>
          matchesEmailOutputFilters(
            output.filters,
            e,
            e.taskId ? claimedTasks.get(e.taskId) : undefined,
          ),
        )
      : [];
    const desiredIds = new Set(desired.map((e) => e.id));
    const existing = await db
      .select()
      .from(emailOutputMirrors)
      .where(eq(emailOutputMirrors.emailOutputId, output.id));
    const existingByEvent = new Map(existing.map((m) => [m.calendarEventId, m]));
    let budget = EMAIL_INVITE_SENDS_PER_RUN;

    for (const m of existing) {
      if (desiredIds.has(m.calendarEventId)) continue;
      if (m.eventEndsAt.getTime() < now.getTime()) {
        // It happened; there's nothing to take back.
        await db.delete(emailOutputMirrors).where(eq(emailOutputMirrors.id, m.id));
        continue;
      }
      if (budget <= 0) break;
      budget--;
      try {
        await provider.cancel(
          {
            uid: m.icalUid,
            sequence: m.sequence + 1,
            start: m.eventStartsAt,
            end: m.eventEndsAt,
            summary: m.summary,
            timezone: m.timezone ?? undefined,
          },
          to,
        );
        await db.delete(emailOutputMirrors).where(eq(emailOutputMirrors.id, m.id));
        result.removed++;
      } catch (err) {
        // Keep the row: the next run retries the cancellation.
        result.errors.push({ memberId, calendarEventId: m.calendarEventId, error: String(err) });
      }
    }

    const alertMinutes = output.alertMinutes ?? [];
    if (output.padTravelTime && !travel) {
      travel = await travelContext(db, memberId, { start: now, end: horizon });
    }
    for (const event of desired) {
      const task = event.taskId ? claimedTasks.get(event.taskId) : undefined;
      const timezone =
        (event.linkId ? timezones.get(event.linkId) : task?.timezone) ?? fallbackTimezone;
      const travelMinutes =
        output.padTravelTime && travel ? eventTravelMinutes(travel, event, task?.type) : 0;
      const masked = output.maskTitle != null && output.maskTitle.trim() !== '';
      const padded = padForTravel(
        event,
        masked ? output.maskTitle! : mirroredSummary(event),
        travelMinutes,
        timezone,
        masked,
      );
      const summary = padded.summary;
      const hash = hashInvite(summary, event, alertMinutes, timezone, travelMinutes, masked);
      const prior = existingByEvent.get(event.id);
      if (prior && prior.payloadHash === hash) continue;
      if (budget <= 0) break;
      budget--;

      const uid = prior?.icalUid ?? inviteUid(output.id, event.id);
      const sequence = prior ? prior.sequence + 1 : 0;
      const invite: DeliveryEvent = {
        uid,
        sequence,
        start: padded.start,
        end: event.dtend,
        summary,
        description: padded.description,
        location: masked ? undefined : (event.location ?? undefined),
        locationGeo: masked ? undefined : (event.locationGeo ?? undefined),
        alertMinutes: alertMinutes.length > 0 ? alertMinutes : undefined,
        timezone,
      };
      try {
        await provider.upsert(invite, to);
      } catch (err) {
        result.errors.push({ memberId, calendarEventId: event.id, error: String(err) });
        continue;
      }
      const row = {
        sequence,
        payloadHash: hash,
        summary,
        eventStartsAt: padded.start,
        eventEndsAt: eventEnd(event),
        timezone: timezone ?? null,
        sentAt: now,
      };
      if (prior) {
        await db.update(emailOutputMirrors).set(row).where(eq(emailOutputMirrors.id, prior.id));
        result.updated++;
      } else {
        await db
          .insert(emailOutputMirrors)
          .values({ emailOutputId: output.id, calendarEventId: event.id, icalUid: uid, ...row });
        result.created++;
      }
    }

    await db
      .update(emailOutputs)
      .set({ lastMirroredAt: now })
      .where(eq(emailOutputs.id, output.id));
  }
  return result;
}

/** Periodic true-up across every member in a family that has an email output. */
export async function syncFamilyEmailOutputs(
  db: Db,
  outbox: Outbox,
  familyId: string,
  now: Date = new Date(),
  linkBase = '',
): Promise<SyncResult> {
  const result = emptyResult();
  const rows = await db
    .selectDistinct({ memberId: emailOutputs.familyMemberId })
    .from(emailOutputs)
    .where(eq(emailOutputs.familyId, familyId));
  for (const { memberId } of rows) {
    const r = await syncMemberEmailOutputs(db, outbox, memberId, now, linkBase);
    result.targets += r.targets;
    result.created += r.created;
    result.updated += r.updated;
    result.removed += r.removed;
    result.errors.push(...r.errors);
  }
  return result;
}

type EmailOutputMirrorRow = typeof emailOutputMirrors.$inferSelect;

/** An output's invites for events that haven't ended yet. */
export async function upcomingInvites(
  db: Db,
  outputId: string,
  now: Date = new Date(),
): Promise<EmailOutputMirrorRow[]> {
  return db
    .select()
    .from(emailOutputMirrors)
    .where(
      and(eq(emailOutputMirrors.emailOutputId, outputId), gt(emailOutputMirrors.eventEndsAt, now)),
    );
}

/**
 * Mail a cancellation for each of `rows` (an output being deleted). Takes the
 * rows rather than the output id because the delete cascades them away.
 * Best-effort per invite.
 */
export async function cancelInvites(
  db: Db,
  outbox: Outbox,
  email: string,
  rows: EmailOutputMirrorRow[],
  linkBase = '',
): Promise<void> {
  const recipient = await recipientFor(db, email);
  if (recipient.unsubscribedAt) return;
  const to = target(email, unsubscribeUrl(linkBase, recipient));
  const provider = new EmailImipProvider(outbox.send, outbox.from);
  for (const m of rows) {
    try {
      await provider.cancel(
        {
          uid: m.icalUid,
          sequence: m.sequence + 1,
          start: m.eventStartsAt,
          end: m.eventEndsAt,
          summary: m.summary,
          timezone: m.timezone ?? undefined,
        },
        to,
      );
    } catch {
      // best-effort
    }
  }
}

// --- Verification ------------------------------------------------------------

/** The address opted out of everything email outputs send. */
export class RecipientUnsubscribedError extends Error {
  constructor() {
    super('recipient has unsubscribed');
    this.name = 'RecipientUnsubscribedError';
  }
}

export class VerificationCapExceededError extends Error {
  constructor() {
    super('too many verification emails in the last 24 hours');
    this.name = 'VerificationCapExceededError';
  }
}

/**
 * Has `userId` already proven they can read `email` — i.e. do they own a
 * verified output to that address? Then a new output to it (another member,
 * a different filter) needs no fresh mail.
 */
export async function userHasVerified(db: Db, userId: string, email: string): Promise<boolean> {
  const row = await db
    .select({ id: emailOutputs.id })
    .from(emailOutputs)
    .innerJoin(emailVerifications, eq(emailVerifications.emailOutputId, emailOutputs.id))
    .where(
      and(
        eq(emailOutputs.email, email),
        eq(emailVerifications.userId, userId),
        eq(emailVerifications.email, email),
        // consumed ⇒ the link was opened for this very address
        isNotNull(emailVerifications.consumedAt),
      ),
    )
    .limit(1);
  return row.length > 0;
}

/** Verification mails `userId` has caused in the last 24 hours. */
export async function verificationsSentToday(db: Db, userId: string, now = new Date()) {
  const rows = await db
    .select({ id: emailVerifications.id })
    .from(emailVerifications)
    .where(
      and(
        eq(emailVerifications.userId, userId),
        gt(emailVerifications.createdAt, new Date(now.getTime() - DAY_MS)),
      ),
    )
    .limit(EMAIL_VERIFICATION_DAILY_CAP);
  return rows.length;
}

/**
 * Mail `output.email` a one-time link that verifies it. Throws
 * `VerificationCapExceededError` when the user is out of budget. Returns the
 * raw token (the route hands it back only where dev tokens are allowed).
 */
export async function sendVerification(
  db: Db,
  outbox: Outbox,
  opts: {
    userId: string;
    output: EmailOutputRow;
    /** The member whose calendar the invites come from. */
    memberName: string;
    /**
     * Who set it up, as the family knows them: the requester's own member
     * name in this family, never the account's display name (for a Sign in
     * with Apple account that's a Hide My Email relay alias).
     */
    requesterName: string;
    /** The requester is setting up invites for their own calendar. */
    requesterIsMember: boolean;
    /** Absolute base for the link, e.g. `https://host/api`; empty ⇒ relative. */
    linkBase: string;
  },
  now = new Date(),
): Promise<string> {
  const recipient = await recipientFor(db, opts.output.email);
  // Checked before the cap, so a refused address doesn't spend the budget.
  if (recipient.unsubscribedAt) throw new RecipientUnsubscribedError();
  if ((await verificationsSentToday(db, opts.userId, now)) >= EMAIL_VERIFICATION_DAILY_CAP) {
    throw new VerificationCapExceededError();
  }
  const optOut = unsubscribeUrl(opts.linkBase, recipient);
  const raw = randomToken();
  await db.insert(emailVerifications).values({
    userId: opts.userId,
    emailOutputId: opts.output.id,
    email: opts.output.email,
    tokenHash: await sha256hex(raw),
    expiresAt: new Date(now.getTime() + VERIFICATION_TTL_MS),
    createdAt: now,
  });
  const link = `${opts.linkBase}/email-outputs/verify/${raw}`;
  const who = opts.requesterIsMember
    ? `${opts.requesterName} wants to send you calendar invites for their schedule.`
    : `${opts.requesterName} wants to send you calendar invites for ${opts.memberName}'s schedule.`;
  const heading = `Confirm invites for ${opts.memberName}`;
  const expiry = "Didn't expect this? Ignore it. The link expires in 48 hours.";
  await outbox.send(
    buildHtmlEmailMime({
      from: outbox.from,
      to: opts.output.email,
      subject: `Confirm calendar invites for ${opts.memberName}`,
      text: [
        who,
        '',
        'Nothing will be sent unless you confirm here:',
        link,
        '',
        expiry,
        '',
        `Never get calendar invites or confirmation requests at this address: ${optOut}`,
      ].join('\n'),
      html: transactionalEmailHtml({
        preheader: who,
        logoUrl: opts.linkBase ? `${opts.linkBase}/email/logo.png` : undefined,
        heading,
        paragraphs: [who, 'Nothing is sent unless you confirm.'],
        button: { label: 'Confirm', url: link },
        footnote: expiry,
        footerLink: { label: 'Never get these at this address', url: optOut },
      }),
      headers: unsubscribeHeaders(optOut),
    }),
    opts.output.email,
  );
  return raw;
}

/** Why a verification link can't be used. */
export type VerifyOutcome =
  | { ok: true; output: EmailOutputRow }
  | { ok: false; reason: 'invalid' | 'expired' | 'gone' };

/** Look a link's token up without consuming it (the GET confirmation page). */
export async function peekVerification(db: Db, raw: string, now = new Date()): Promise<VerifyOutcome> {
  const row = (
    await db
      .select()
      .from(emailVerifications)
      .where(eq(emailVerifications.tokenHash, await sha256hex(raw)))
      .limit(1)
  )[0];
  if (!row || row.consumedAt) return { ok: false, reason: 'invalid' };
  if (row.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired' };
  const output = (
    await db.select().from(emailOutputs).where(eq(emailOutputs.id, row.emailOutputId)).limit(1)
  )[0];
  // The output was deleted, or re-pointed at another address since the mail went out.
  if (!output || output.email !== row.email) return { ok: false, reason: 'gone' };
  return { ok: true, output };
}

/** Consume a link's token and mark its output verified. */
export async function consumeVerification(
  db: Db,
  raw: string,
  now = new Date(),
): Promise<VerifyOutcome> {
  const peeked = await peekVerification(db, raw, now);
  if (!peeked.ok) return peeked;
  const consumed = await db
    .update(emailVerifications)
    .set({ consumedAt: now })
    .where(
      and(
        eq(emailVerifications.tokenHash, await sha256hex(raw)),
        isNull(emailVerifications.consumedAt),
      ),
    )
    .returning({ id: emailVerifications.id });
  if (consumed.length === 0) return { ok: false, reason: 'invalid' };
  const output = (
    await db
      .update(emailOutputs)
      .set({ verifiedAt: peeked.output.verifiedAt ?? now })
      .where(eq(emailOutputs.id, peeked.output.id))
      .returning()
  )[0]!;
  return { ok: true, output };
}
