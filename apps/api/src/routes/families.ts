import { and, eq, families, familyMembers, getDb } from '@igt/db';
import {
  CreateFamilyInput,
  CreateFamilyMemberInput,
  derivedMemberColor,
  pickMemberColor,
  UpdateFamilyInput,
  UpdateFamilyMemberInput,
} from '@igt/domain';
import { Hono } from 'hono';
import type { HonoEnv } from '../env.js';
import { appLinkBase } from '../lib/hosts.js';
import {
  authMiddleware,
  requireAdmin,
  requireFamilyMember,
} from '../middleware/auth.js';
import { wouldOrphanFamily } from '../services/families.js';
import { enqueueReconcile } from '../services/mirror.js';
import { rebuildMemberTasks } from '../services/task-gen.js';
import {
  createMemberClaimInvite,
  listFamilyInvites,
  revokeInvite,
} from '../services/invites.js';
import { assignmentRuleRoutes } from './assignment-rules.js';
import { absenceNoticeRoutes } from './absence-notices.js';
import { feedRoutes } from './feeds.js';
import { emailOutputRoutes } from './email-outputs.js';
import { memberCalendarRoutes } from './member-calendars.js';
import { taskRoutes } from './tasks.js';
import { taskRuleRoutes } from './task-rules.js';

export const familyRoutes = new Hono<HonoEnv>();

// Caretakers default to NOT generating claimable logistics tasks from their
// own events (they're the ones claiming, not the ones tasks get generated
// for); dependents default to generating them. Independent of claim
// eligibility, which stays gated on `isCaretaker` alone (see tasks.ts).
const defaultGeneratesFamilyTasks = (isCaretaker: boolean): boolean => !isCaretaker;

// Every family route requires a session.
familyRoutes.use('*', authMiddleware);

// Feed ingest routes live under /families/:familyId/feeds.
familyRoutes.route('/:familyId/feeds', feedRoutes);

// Tasks + pending decisions + calendar events under /families/:familyId/...
familyRoutes.route('/:familyId', taskRoutes);
familyRoutes.route('/:familyId', absenceNoticeRoutes);

// Per-member unified-calendar targets under /families/:familyId/members/...
familyRoutes.route('/:familyId', memberCalendarRoutes);
familyRoutes.route('/:familyId', emailOutputRoutes);

// Per-member task-rule pipeline under /families/:familyId/members/:memberId/task-rules.
familyRoutes.route('/:familyId', taskRuleRoutes);

// Family-wide auto-assignment pipeline under /families/:familyId/assignment-rules.
familyRoutes.route('/:familyId', assignmentRuleRoutes);

/**
 * The least-worn palette color in a family, counting members with no saved
 * color by the color the app derives for them.
 */
async function nextMemberColor(db: ReturnType<typeof getDb>, familyId: string): Promise<string> {
  const rows = await db
    .select({ id: familyMembers.id, color: familyMembers.color })
    .from(familyMembers)
    .where(eq(familyMembers.familyId, familyId));
  return pickMemberColor(rows.map((r) => r.color ?? derivedMemberColor(r.id)));
}

/**
 * Create a family and seed the creator as an admin caretaker. (Prototype:
 * open creation; v1.1 gates this behind operator-issued `new_family` invites.)
 */
familyRoutes.post('/', async (c) => {
  const parsed = CreateFamilyInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }

  const db = getDb(c.env.DB);
  const user = c.get('user');
  const family = (
    await db.insert(families).values({ name: parsed.data.name }).returning()
  )[0]!;
  const member = (
    await db
      .insert(familyMembers)
      .values({
        familyId: family.id,
        userId: user.id,
        relationName: parsed.data.relationName,
        isCaretaker: true,
        isAdmin: true,
        requiresCaretaker: false,
        generatesFamilyTasks: defaultGeneratesFamilyTasks(true),
        color: pickMemberColor([]),
      })
      .returning()
  )[0]!;

  return c.json({ family, member }, 201);
});

/** Fetch the family row (any member) — carries the threading threshold. */
familyRoutes.get('/:familyId', requireFamilyMember, async (c) => {
  const db = getDb(c.env.DB);
  const family = (
    await db
      .select()
      .from(families)
      .where(eq(families.id, c.get('member').familyId))
      .limit(1)
  )[0];
  if (!family) return c.json({ error: 'not_found' }, 404);
  return c.json({ family });
});

/** Update family settings — name, threading threshold (admin). */
familyRoutes.patch('/:familyId', requireFamilyMember, requireAdmin, async (c) => {
  const parsed = UpdateFamilyInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const familyId = c.get('member').familyId;
  const set: Partial<typeof families.$inferInsert> = {};
  if (parsed.data.name !== undefined) set.name = parsed.data.name;
  if (parsed.data.threadingThresholdMinutes !== undefined) {
    set.threadingThresholdMinutes = parsed.data.threadingThresholdMinutes;
  }
  if (Object.keys(set).length > 0) {
    await db.update(families).set(set).where(eq(families.id, familyId));
  }
  const family = (
    await db.select().from(families).where(eq(families.id, familyId)).limit(1)
  )[0]!;
  return c.json({ family });
});

/**
 * Delete the family (admin). FKs cascade: members, feeds, tasks, calendar
 * events, and calendar targets all go with it. `event_mirrors` rows
 * deliberately have no FK (see schema note) and are left behind — same
 * best-effort gap as member removal today; a future reconcile would need to
 * run before the cascade to cancel remote copies.
 */
familyRoutes.delete('/:familyId', requireFamilyMember, requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  await db.delete(families).where(eq(families.id, c.get('member').familyId));
  return c.body(null, 204);
});

/**
 * Leave a family (self-service): unlink the caller's `userId` from their
 * `family_members` row. The row (and their history/tasks) stays — same
 * unlink-not-remove outcome as `deleteUserAccount`, just for one family
 * instead of all of them. Blocked (`last_admin`) if the caller is the sole
 * admin of a family that still has other members.
 */
familyRoutes.post('/:familyId/leave', requireFamilyMember, async (c) => {
  const db = getDb(c.env.DB);
  const me = c.get('member');
  if (me.isAdmin && (await wouldOrphanFamily(db, me.familyId, me.id))) {
    return c.json({ error: 'last_admin' }, 409);
  }
  await db.update(familyMembers).set({ userId: null }).where(eq(familyMembers.id, me.id));
  return c.body(null, 204);
});

/** List members of a family (any member). */
familyRoutes.get('/:familyId/members', requireFamilyMember, async (c) => {
  const db = getDb(c.env.DB);
  const members = await db
    .select()
    .from(familyMembers)
    .where(eq(familyMembers.familyId, c.req.param('familyId')));
  return c.json({ members });
});

/** Add a member — caretaker or dependent (admin only). */
familyRoutes.post(
  '/:familyId/members',
  requireFamilyMember,
  requireAdmin,
  async (c) => {
    const parsed = CreateFamilyMemberInput.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
    }

    const db = getDb(c.env.DB);
    const member = (
      await db
        .insert(familyMembers)
        .values({
          familyId: c.req.param('familyId'),
          // Members are always created unlinked — linking a user happens only
          // through the invite-accept consent flow (see the `/invite` route
          // below), never by an admin's say-so at creation time.
          userId: null,
          relationName: parsed.data.relationName,
          isCaretaker: parsed.data.isCaretaker,
          isAdmin: parsed.data.isAdmin,
          requiresCaretaker: parsed.data.requiresCaretaker,
          generatesFamilyTasks:
            parsed.data.generatesFamilyTasks ??
            defaultGeneratesFamilyTasks(parsed.data.isCaretaker),
          // Saved at creation so a member's color is never left to the
          // client-side hash (which only knows six colors).
          color: parsed.data.color ?? (await nextMemberColor(db, c.req.param('familyId'))),
        })
        .returning()
    )[0]!;

    return c.json({ member }, 201);
  },
);

/**
 * Issue a member-claim invite (admin) — a share token that links whoever
 * accepts it (after logging in) to this pre-created member. Returns the token
 * plus an absolute deep-link `url` (when PUBLIC_ORIGIN is set) the client can
 * share directly. Works for users who already have an account (no new user is
 * created on accept).
 */
familyRoutes.post(
  '/:familyId/members/:memberId/invite',
  requireFamilyMember,
  requireAdmin,
  async (c) => {
    const db = getDb(c.env.DB);
    const me = c.get('member');
    const memberId = c.req.param('memberId');

    const member = (
      await db
        .select()
        .from(familyMembers)
        .where(and(eq(familyMembers.id, memberId), eq(familyMembers.familyId, me.familyId)))
        .limit(1)
    )[0];
    if (!member) return c.json({ error: 'not_found' }, 404);
    if (member.userId) return c.json({ error: 'already_linked' }, 409);

    const invite = await createMemberClaimInvite(db, me.familyId, memberId, me.id);
    // Compose the shareable deep-link URL from the deployment's public origin.
    // On iOS this opens the app (Universal Links); on web it drives the same
    // join flow via the existing `#invite=` parser. Local dev / tests have no
    // public origin ⇒ `url` is null and the client falls back to the raw token.
    // The token rides in the URL FRAGMENT, not a query param — fragments never
    // leave the browser (no Referer header, not logged server-side), unlike a
    // `?invite=` query string.
    // On a request from an older app build (an alias host) the link stays on
    // that host so the build still opens it — see lib/hosts.ts#appLinkBase.
    const base = appLinkBase(c.env, c.req.url);
    const url = base ? `${base}#invite=${invite.token}` : null;
    return c.json(
      { id: invite.id, token: invite.token, expiresAt: invite.expiresAt, url },
      201,
    );
  },
);

/**
 * List outstanding + historical member-claim invites for the family (admin).
 * Never exposes the token itself — only the client that created the invite
 * ever sees the raw value (`POST .../invite`'s response).
 */
familyRoutes.get('/:familyId/invites', requireFamilyMember, requireAdmin, async (c) => {
  const db = getDb(c.env.DB);
  const me = c.get('member');
  const invites = await listFamilyInvites(db, me.familyId);
  return c.json({ invites });
});

/**
 * Revoke an invite (admin) — soft-delete via `status = 'revoked'` so the
 * audit trail survives; the token can no longer be previewed/accepted.
 */
familyRoutes.delete(
  '/:familyId/invites/:id',
  requireFamilyMember,
  requireAdmin,
  async (c) => {
    const db = getDb(c.env.DB);
    const me = c.get('member');
    const ok = await revokeInvite(db, me.familyId, c.req.param('id'));
    if (!ok) return c.json({ error: 'not_found' }, 404);
    return c.body(null, 204);
  },
);

/**
 * Update a member. Admins may edit anyone (incl. role flags); a non-admin may
 * edit only their own display name — role/structure changes are admin-only.
 */
familyRoutes.patch('/:familyId/members/:memberId', requireFamilyMember, async (c) => {
  const parsed = UpdateFamilyMemberInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }
  const db = getDb(c.env.DB);
  const me = c.get('member');
  const memberId = c.req.param('memberId');

  const target = (
    await db
      .select()
      .from(familyMembers)
      .where(and(eq(familyMembers.id, memberId), eq(familyMembers.familyId, me.familyId)))
      .limit(1)
  )[0];
  if (!target) return c.json({ error: 'not_found' }, 404);

  const d = parsed.data;
  const changingFlags =
    d.isCaretaker !== undefined ||
    d.isAdmin !== undefined ||
    d.requiresCaretaker !== undefined ||
    d.generatesFamilyTasks !== undefined;
  if (!me.isAdmin) {
    if (memberId !== me.id) return c.json({ error: 'forbidden' }, 403);
    if (changingFlags) return c.json({ error: 'forbidden_roles' }, 403);
  }

  const set: Partial<typeof familyMembers.$inferInsert> = {};
  if (d.relationName !== undefined) set.relationName = d.relationName;
  // Accent color isn't a role flag — the member (or an admin) may set their own.
  if (d.color !== undefined) set.color = d.color;
  // Neither is home: it's personal detail, editable by the member themselves
  // (or an admin, who is the one filling in a child's slot anyway).
  if (d.homeLocation !== undefined) set.homeLocation = d.homeLocation;
  if (d.homeLocationGeo !== undefined) set.homeLocationGeo = d.homeLocationGeo;
  if (me.isAdmin) {
    if (d.isCaretaker !== undefined) set.isCaretaker = d.isCaretaker;
    if (d.isAdmin !== undefined) set.isAdmin = d.isAdmin;
    if (d.requiresCaretaker !== undefined) set.requiresCaretaker = d.requiresCaretaker;
    if (d.generatesFamilyTasks !== undefined) set.generatesFamilyTasks = d.generatesFamilyTasks;
  }
  if (Object.keys(set).length > 0) {
    await db.update(familyMembers).set(set).where(eq(familyMembers.id, memberId));
  }
  const updated = (
    await db.select().from(familyMembers).where(eq(familyMembers.id, memberId)).limit(1)
  )[0]!;

  // Toggling generation on/off changes the member's tasks; rebuild them.
  if (d.generatesFamilyTasks !== undefined) {
    await rebuildMemberTasks(db, memberId);
  }

  // The child's name appears in event titles — reconcile calendars off the
  // request path (queue when deployed) so the edit doesn't block on slow writes.
  enqueueReconcile(c, { kind: 'family', familyId: me.familyId });
  return c.json({ member: updated });
});

/**
 * Remove a member from the family (admin). Member FKs cascade, so their tasks,
 * calendar targets, and feed links are cleaned up. You can't remove yourself,
 * and the last remaining admin can't be removed (avoid orphaning the family).
 */
familyRoutes.delete(
  '/:familyId/members/:memberId',
  requireFamilyMember,
  requireAdmin,
  async (c) => {
    const db = getDb(c.env.DB);
    const me = c.get('member');
    const memberId = c.req.param('memberId');
    if (memberId === me.id) return c.json({ error: 'cannot_remove_self' }, 409);

    const target = (
      await db
        .select()
        .from(familyMembers)
        .where(and(eq(familyMembers.id, memberId), eq(familyMembers.familyId, me.familyId)))
        .limit(1)
    )[0];
    if (!target) return c.json({ error: 'not_found' }, 404);

    if (target.isAdmin && (await wouldOrphanFamily(db, me.familyId, memberId))) {
      return c.json({ error: 'last_admin' }, 409);
    }

    await db.delete(familyMembers).where(eq(familyMembers.id, memberId));
    // Their claimed tasks are gone — reconcile the family's calendars.
    enqueueReconcile(c, { kind: 'family', familyId: me.familyId });
    return c.body(null, 204);
  },
);
