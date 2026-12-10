import {
  authTokens,
  calendarEvents,
  emailRecipients,
  eventMirrors,
  eq,
  externalAccounts,
  families,
  familyMemberFeeds,
  familyMembers,
  feeds,
  getDb,
  invites as invitesTable,
  memberCalendars,
  secrets,
} from '@igt/db';
import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { derivedMemberColor, MEMBER_COLOR_PALETTE } from '@igt/domain';
import { describe, expect, it } from 'vitest';
import app from '../src/index.js';
import { sha256hex } from '../src/lib/crypto.js';
import { INVITE_TTL_MS } from '../src/services/invites.js';

async function call(path: string, init?: RequestInit) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`https://api.test${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

function authed(token: string, body?: unknown): RequestInit {
  return {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

/** Run the magic-link flow and return a session token + user id. */
async function login(email: string): Promise<{ token: string; userId: string }> {
  const reqRes = await call('/auth/magic-link/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  expect(reqRes.status).toBe(200);
  const { devToken } = (await reqRes.json()) as { devToken: string };
  expect(devToken).toBeTruthy();

  const verifyRes = await call('/auth/magic-link/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: devToken }),
  });
  expect(verifyRes.status).toBe(200);
  const { sessionToken, user } = (await verifyRes.json()) as {
    sessionToken: string;
    user: { id: string };
  };
  return { token: sessionToken, userId: user.id };
}

/**
 * Link a user to an existing (unlinked) family member the only sanctioned
 * way: an admin issues a member-claim invite and the user accepts it
 * (`POST /families/:familyId/members` never links a `userId` — see #147).
 */
async function linkMember(
  adminToken: string,
  familyId: string,
  memberId: string,
  userToken: string,
): Promise<void> {
  const issued = await call(
    `/families/${familyId}/members/${memberId}/invite`,
    authed(adminToken),
  );
  expect(issued.status).toBe(201);
  const { token } = (await issued.json()) as { token: string };
  const accepted = await call(`/invites/${token}/accept`, authed(userToken));
  expect(accepted.status).toBe(200);
}

describe('identity & tenancy', () => {
  it('rejects unauthenticated /me', async () => {
    const res = await call('/me');
    expect(res.status).toBe(401);
  });

  it('rejects an invalid magic-link token', async () => {
    const res = await call('/auth/magic-link/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'not-a-real-token' }),
    });
    expect(res.status).toBe(401);
  });

  it('logs in, creates a family, and seeds the creator as admin', async () => {
    const alice = await login('alice@example.com');

    const me = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { user: { id: string }; families: unknown[] };
    expect(meBody.user.id).toBe(alice.userId);
    expect(meBody.families).toHaveLength(0);

    const created = await call('/families', authed(alice.token, { name: 'Smith', relationName: 'mom' }));
    expect(created.status).toBe(201);
    const { family, member } = (await created.json()) as {
      family: { id: string };
      member: { isAdmin: boolean; isCaretaker: boolean };
    };
    expect(member.isAdmin).toBe(true);
    expect(member.isCaretaker).toBe(true);

    // A dependent (child) — admin adds it.
    const child = await call(
      `/families/${family.id}/members`,
      authed(alice.token, { relationName: 'child', requiresCaretaker: true }),
    );
    expect(child.status).toBe(201);

    const list = await call(`/families/${family.id}/members`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    const { members } = (await list.json()) as { members: unknown[] };
    expect(members).toHaveLength(2);
  });

  it('ignores a caller-supplied userId on member creation — new members are always unlinked (#147)', async () => {
    const alice = await login('nolinkid-alice@example.com');
    const bob = await login('nolinkid-bob@example.com');

    const created = await call('/families', authed(alice.token, { name: 'No Link Id' }));
    const { family } = (await created.json()) as { family: { id: string } };

    // Alice tries to attach Bob's userId directly at creation time — this
    // must be silently ignored, not honored, however Bob's id was obtained.
    const res = await call(
      `/families/${family.id}/members`,
      authed(alice.token, {
        relationName: 'uncle',
        isCaretaker: true,
        userId: bob.userId,
      }),
    );
    expect(res.status).toBe(201);
    const { member } = (await res.json()) as { member: { id: string; userId: string | null } };
    expect(member.userId).toBeNull();

    // Bob was never actually linked — he still has no access to the family.
    const bobList = await call(`/families/${family.id}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(bobList.status).toBe(403);

    // ...and Bob's own /me doesn't show this family either.
    const bobMe = await call('/me', { headers: { Authorization: `Bearer ${bob.token}` } });
    const { families: bobFamilies } = (await bobMe.json()) as { families: unknown[] };
    expect(bobFamilies).toHaveLength(0);
  });

  it('defaults generatesFamilyTasks from role: off for caretakers, on for dependents', async () => {
    const alice = await login('roles-alice@example.com');

    const created = await call('/families', authed(alice.token, { name: 'Roles', relationName: 'mom' }));
    const { family, member: creator } = (await created.json()) as {
      family: { id: string };
      member: { generatesFamilyTasks: boolean };
    };
    // The creator is seeded as a caretaker — defaults to not generating tasks.
    expect(creator.generatesFamilyTasks).toBe(false);

    const dependent = await call(
      `/families/${family.id}/members`,
      authed(alice.token, { relationName: 'child', requiresCaretaker: true }),
    );
    const { member: dependentMember } = (await dependent.json()) as {
      member: { generatesFamilyTasks: boolean };
    };
    expect(dependentMember.generatesFamilyTasks).toBe(true);

    const caretaker = await call(
      `/families/${family.id}/members`,
      authed(alice.token, { relationName: 'dad', isCaretaker: true }),
    );
    const { member: caretakerMember } = (await caretaker.json()) as {
      member: { generatesFamilyTasks: boolean };
    };
    expect(caretakerMember.generatesFamilyTasks).toBe(false);

    // An explicit value always wins over the role-based default.
    const explicit = await call(
      `/families/${family.id}/members`,
      authed(alice.token, {
        relationName: 'grandma',
        isCaretaker: true,
        generatesFamilyTasks: true,
      }),
    );
    const { member: explicitMember } = (await explicit.json()) as {
      member: { generatesFamilyTasks: boolean };
    };
    expect(explicitMember.generatesFamilyTasks).toBe(true);
  });

  it('enforces tenant isolation and admin-only member creation', async () => {
    const alice = await login('alice2@example.com');
    const bob = await login('bob@example.com');

    const created = await call('/families', authed(alice.token, { name: 'Jones' }));
    const { family } = (await created.json()) as { family: { id: string } };

    // Bob is not a member → cannot read the family's members.
    const bobList = await call(`/families/${family.id}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(bobList.status).toBe(403);

    // Alice (admin) adds Bob as a non-admin caretaker (unlinked), and Bob
    // links himself by accepting the invite — creation alone never links a
    // userId (#147).
    const addBob = await call(
      `/families/${family.id}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: false }),
    );
    expect(addBob.status).toBe(201);
    const addBobBody = (await addBob.json()) as { member: { id: string; userId: string | null } };
    expect(addBobBody.member.userId).toBeNull();
    await linkMember(alice.token, family.id, addBobBody.member.id, bob.token);

    // Now Bob can read members...
    const bobListAfter = await call(`/families/${family.id}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(bobListAfter.status).toBe(200);

    // ...but cannot add members (not an admin).
    const bobAdd = await call(
      `/families/${family.id}/members`,
      authed(bob.token, { relationName: 'friend', isCaretaker: true }),
    );
    expect(bobAdd.status).toBe(403);
  });
});

describe('member editing & permissions', () => {
  function patch(token: string, body: unknown): RequestInit {
    return {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    };
  }

  it('lets self rename, admins change roles, and blocks the rest', async () => {
    const alice = await login('memedit-alice@example.com');
    const bob = await login('memedit-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Edit Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;

    // Alice (admin) adds Bob as a non-admin caretaker, then Bob links himself
    // via invite-accept.
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: false }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    // Bob renames himself — allowed.
    const rename = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { relationName: 'Uncle Bob' }),
    );
    expect(rename.status).toBe(200);
    expect(((await rename.json()) as { member: { relationName: string } }).member.relationName).toBe('Uncle Bob');

    // Bob cannot grant himself admin.
    const escalate = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { isAdmin: true }),
    );
    expect(escalate.status).toBe(403);

    // Find Alice's member id via /me.
    const aliceMe = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    const aliceMemberId = ((await aliceMe.json()) as {
      families: { member: { id: string } }[];
    }).families[0]!.member.id;

    // Bob cannot edit Alice.
    const editOther = await call(
      `/families/${familyId}/members/${aliceMemberId}`,
      patch(bob.token, { relationName: 'hacked' }),
    );
    expect(editOther.status).toBe(403);

    // Alice (admin) can flip Bob's flags.
    const adminEdit = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(alice.token, { isCaretaker: false }),
    );
    expect(adminEdit.status).toBe(200);
    expect(((await adminEdit.json()) as { member: { isCaretaker: boolean } }).member.isCaretaker).toBe(false);
  });

  it('lets a member set their own accent color and validates the hex', async () => {
    const alice = await login('color-alice@example.com');
    const bob = await login('color-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Color Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;

    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    // Bob sets his own color (not a role flag) — allowed.
    const setColor = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { color: '#C08CFF' }),
    );
    expect(setColor.status).toBe(200);
    expect(((await setColor.json()) as { member: { color: string } }).member.color).toBe('#C08CFF');

    // A malformed hex is rejected.
    const bad = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { color: 'purple' }),
    );
    expect(bad.status).toBe(400);
  });

  it('saves a distinct palette color for each new member, then spreads out once all 12 are used', async () => {
    const alice = await login('memcolor-alice@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Big Fam' }));
    const created = (await fam.json()) as { family: { id: string }; member: { id: string; color: string | null } };
    const familyId = created.family.id;
    // The creator is saved with the first swatch.
    expect(created.member.color).toBe(MEMBER_COLOR_PALETTE[0]);

    const add = async (body: Record<string, unknown>) => {
      const res = await call(`/families/${familyId}/members`, authed(alice.token, { relationName: 'kid', ...body }));
      expect(res.status).toBe(201);
      return ((await res.json()) as { member: { id: string; color: string | null } }).member;
    };

    // An explicit color is kept as given.
    const pinned = await add({ color: '#123456' });
    expect(pinned.color).toBe('#123456');

    // The next 11 take the rest of the palette, in order, with no repeats.
    const colors: (string | null)[] = [];
    for (let i = 0; i < 11; i++) colors.push((await add({})).color);
    expect(colors).toEqual(MEMBER_COLOR_PALETTE.slice(1));

    // The 13th (12 palette members + the pinned one) wraps to the least-used,
    // earliest swatch rather than a fixed default.
    expect((await add({})).color).toBe(MEMBER_COLOR_PALETTE[0]);
    expect((await add({})).color).toBe(MEMBER_COLOR_PALETTE[1]);
  });

  it('counts a member with no saved color by the color the app derives for them', async () => {
    const alice = await login('memcolor-legacy@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Legacy Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const db = getDb(env.DB);
    // A pre-existing member from before colors were saved at creation.
    const legacy = (
      await db
        .insert(familyMembers)
        .values({ familyId, relationName: 'old', isCaretaker: false, isAdmin: false, requiresCaretaker: true, color: null })
        .returning()
    )[0]!;
    const derived = derivedMemberColor(legacy.id);

    // The legacy member may happen to derive the creator's color.
    const seen = new Set<string>([MEMBER_COLOR_PALETTE[0], derived]);
    const toAdd = 12 - seen.size;
    for (let i = 0; i < toAdd; i++) {
      const res = await call(`/families/${familyId}/members`, authed(alice.token, { relationName: `k${i}` }));
      const color = ((await res.json()) as { member: { color: string } }).member.color;
      expect(seen.has(color)).toBe(false);
      seen.add(color);
    }
    expect(seen.size).toBe(12);
  });

  it('lets a member set (and clear) their own home address', async () => {
    const alice = await login('home-alice@example.com');
    const bob = await login('home-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Home Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    type HomeMember = {
      member: { homeLocation: string | null; homeLocationGeo: { lat: number } | null };
    };
    const geo = { lat: 37.4419, lon: -122.143, title: 'Home', address: '1 Elm St' };

    // Home isn't a role flag: Bob sets his own, coordinates and all.
    const set = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { homeLocation: '1 Elm St', homeLocationGeo: geo }),
    );
    expect(set.status).toBe(200);
    const saved = (await set.json()) as HomeMember;
    expect(saved.member.homeLocation).toBe('1 Elm St');
    expect(saved.member.homeLocationGeo).toEqual(geo);

    // An explicit null clears it (address edited back to nothing).
    const cleared = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { homeLocation: null, homeLocationGeo: null }),
    );
    expect(((await cleared.json()) as HomeMember).member.homeLocationGeo).toBeNull();

    // Out-of-range coordinates are rejected outright.
    const bad = await call(
      `/families/${familyId}/members/${bobMemberId}`,
      patch(bob.token, { homeLocationGeo: { lat: 999, lon: 0 } }),
    );
    expect(bad.status).toBe(400);

    // Still someone else's member: Bob can't set Alice's home.
    const aliceMe = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    const aliceMemberId = ((await aliceMe.json()) as {
      families: { member: { id: string } }[];
    }).families[0]!.member.id;
    const other = await call(
      `/families/${familyId}/members/${aliceMemberId}`,
      patch(bob.token, { homeLocation: 'not yours' }),
    );
    expect(other.status).toBe(403);
  });

  it('removes a member (admin), but not self or the last admin', async () => {
    const alice = await login('rm-alice@example.com');
    const bob = await login('rm-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Remove Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const aliceMe = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    const aliceMemberId = ((await aliceMe.json()) as {
      families: { member: { id: string } }[];
    }).families[0]!.member.id;

    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    const del = (token: string): RequestInit => ({
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    // Bob (non-admin) can't remove anyone.
    expect((await call(`/families/${familyId}/members/${bobMemberId}`, del(bob.token))).status).toBe(403);
    // Alice can't remove herself...
    expect((await call(`/families/${familyId}/members/${aliceMemberId}`, del(alice.token))).status).toBe(409);
    // ...but can remove Bob.
    expect((await call(`/families/${familyId}/members/${bobMemberId}`, del(alice.token))).status).toBe(204);

    const list = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    expect(((await list.json()) as { members: unknown[] }).members).toHaveLength(1);
  });
});

describe('delete family', () => {
  function del(token: string): RequestInit {
    return { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } };
  }

  it('lets an admin delete the family; blocks non-admins', async () => {
    const alice = await login('delfam-alice@example.com');
    const bob = await login('delfam-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Doomed Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    // Bob (non-admin) can't delete the family.
    expect((await call(`/families/${familyId}`, del(bob.token))).status).toBe(403);

    // Alice (admin) can.
    expect((await call(`/families/${familyId}`, del(alice.token))).status).toBe(204);

    // The family (and its members) are gone — Bob is no longer tenant-scoped in.
    const membersAfter = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(membersAfter.status).toBe(403);
  });
});

describe('delete account', () => {
  function delMe(token: string): RequestInit {
    return { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } };
  }

  it('deletes the user; the session no longer works', async () => {
    const alice = await login('delacct-alice@example.com');
    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    const me = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    expect(me.status).toBe(401);
  });

  it('blocks deleting the sole admin of a family with other members', async () => {
    const alice = await login('delacct-solo-admin@example.com');
    const bob = await login('delacct-solo-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Guarded Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(409);

    // The block didn't half-apply — Alice's session still works.
    const me = await call('/me', { headers: { Authorization: `Bearer ${alice.token}` } });
    expect(me.status).toBe(200);
  });

  it('allows deleting an admin account when a co-admin remains', async () => {
    const alice = await login('delacct-coadmin-alice@example.com');
    const bob = await login('delacct-coadmin-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Co-admin Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    // Bob (the remaining admin) still has access.
    const members = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(members.status).toBe(200);
  });

  it('allows deleting the sole admin when they are the only member (nothing to orphan)', async () => {
    const alice = await login('delacct-alone@example.com');
    await call('/families', authed(alice.token, { name: 'Solo Fam' }));

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);
  });

  it('removes the now-orphaned secret behind a deleted user’s connected account', async () => {
    const alice = await login('delacct-secrets@example.com');
    const created = await call(
      '/accounts',
      authed(alice.token, {
        kind: 'caldav',
        name: 'My CalDAV',
        serverUrl: 'https://dav.example.com',
        username: 'u',
        password: 'p',
      }),
    );
    expect(created.status).toBe(201);

    const db = getDb(env.DB);
    const accountRows = await db
      .select({ credentialsRef: externalAccounts.credentialsRef })
      .from(externalAccounts)
      .where(eq(externalAccounts.userId, alice.userId));
    const credentialsRef = accountRows[0]?.credentialsRef;
    expect(credentialsRef).toBeTruthy();

    // Sanity: the secret exists before the account is deleted.
    const before = await db
      .select({ id: secrets.id })
      .from(secrets)
      .where(eq(secrets.id, credentialsRef!));
    expect(before).toHaveLength(1);

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    // The FK cascade drops `external_accounts` with the user, but the
    // user-owned secret (family_id is null) isn't reachable by any cascade —
    // it must be explicitly cleaned up rather than left orphaned.
    const after = await db
      .select({ id: secrets.id })
      .from(secrets)
      .where(eq(secrets.id, credentialsRef!));
    expect(after).toHaveLength(0);
  });
});

describe('delete account: what is erased', () => {
  function delMe(token: string): RequestInit {
    return { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } };
  }

  it('deletes a family whose other members have all lost their login', async () => {
    const alice = await login('erase-dead-alice@example.com');
    const bob = await login('erase-dead-bob@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Dead Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    // Bob leaves: his admin row stays but no longer has a login.
    const left = await call(`/families/${familyId}/leave`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bob.token}` },
      body: '{}',
    });
    expect(left.status).toBe(204);

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    const db = getDb(env.DB);
    expect(await db.select().from(families).where(eq(families.id, familyId))).toHaveLength(0);
  });

  it('deletes a sole-member family and its data with the account', async () => {
    const alice = await login('erase-solo@example.com');
    const bob = await login('erase-solo-bob@example.com');
    const solo = await call('/families', authed(alice.token, { name: 'Erased Fam 2' }));
    const soloId = ((await solo.json()) as { family: { id: string } }).family.id;

    const shared = await call('/families', authed(alice.token, { name: 'Kept Fam 2' }));
    const sharedId = ((await shared.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${sharedId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, sharedId, bobMemberId, bob.token);

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    const db = getDb(env.DB);
    expect(await db.select().from(families).where(eq(families.id, soloId))).toHaveLength(0);
    expect(
      await db.select().from(familyMembers).where(eq(familyMembers.familyId, soloId)),
    ).toHaveLength(0);

    // The shared family survives, with Alice's role unlinked.
    expect(await db.select().from(families).where(eq(families.id, sharedId))).toHaveLength(1);
    const kept = await db
      .select()
      .from(familyMembers)
      .where(eq(familyMembers.familyId, sharedId));
    expect(kept).toHaveLength(2);
    expect(kept.filter((m) => m.userId === null)).toHaveLength(1);
  });

  it('detaches feeds and mirror targets that ran through the deleted user’s calendar account', async () => {
    const alice = await login('erase-cal-alice@example.com');
    const bob = await login('erase-cal-bob@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Cal Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    const created = await call(
      '/accounts',
      authed(alice.token, {
        kind: 'caldav',
        name: 'Alice CalDAV',
        serverUrl: 'https://dav.example.com',
        username: 'u',
        password: 'p',
      }),
    );
    const accountId = ((await created.json()) as { account: { id: string } }).account.id;

    const db = getDb(env.DB);
    const aliceMember = (
      await db.select().from(familyMembers).where(eq(familyMembers.userId, alice.userId))
    )[0]!;
    const feed = (
      await db
        .insert(feeds)
        .values({
          familyId,
          kind: 'caldav',
          externalAccountId: accountId,
          sourceCalendarId: 'cal-1',
          mode: 'standard',
        })
        .returning()
    )[0]!;
    await db.insert(familyMemberFeeds).values({ familyId, feedId: feed.id, familyMemberId: bobMemberId });
    // Bob keeps a feed of his own that must be untouched.
    const bobFeed = (
      await db
        .insert(feeds)
        .values({ familyId, kind: 'ics', url: 'https://example.com/b.ics', mode: 'standard' })
        .returning()
    )[0]!;

    // Bob's mirror target is drawn from Alice's account, with read-back history.
    await db.insert(memberCalendars).values({
      familyId,
      familyMemberId: bobMemberId,
      targetExternalAccountId: accountId,
      targetMethod: 'caldav',
      targetCalendarId: 'https://dav.example.com/cal/',
    });
    const human = (
      await db
        .insert(calendarEvents)
        .values({
          familyId,
          familyMemberId: bobMemberId,
          provenance: 'human',
          synthKey: 'ext:abc:',
          dtstart: new Date('2026-07-06T15:00:00Z'),
          contentHash: 'h',
        })
        .returning()
    )[0]!;
    await db.insert(eventMirrors).values({
      familyMemberId: bobMemberId,
      calendarEventId: human.id,
      icalUid: `igt-${human.id}`,
    });

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    expect(await db.select().from(externalAccounts).where(eq(externalAccounts.id, accountId))).toHaveLength(0);
    expect(await db.select().from(feeds).where(eq(feeds.id, feed.id))).toHaveLength(0);
    expect(
      await db.select().from(familyMemberFeeds).where(eq(familyMemberFeeds.feedId, feed.id)),
    ).toHaveLength(0);
    expect(await db.select().from(feeds).where(eq(feeds.id, bobFeed.id))).toHaveLength(1);
    expect(
      await db.select().from(memberCalendars).where(eq(memberCalendars.familyMemberId, bobMemberId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(eventMirrors).where(eq(eventMirrors.familyMemberId, bobMemberId)),
    ).toHaveLength(0);
    expect(await db.select().from(calendarEvents).where(eq(calendarEvents.id, human.id))).toHaveLength(0);

    // Both members, and the family, remain; Alice's role is unlinked.
    const members = await db.select().from(familyMembers).where(eq(familyMembers.familyId, familyId));
    expect(members).toHaveLength(2);
    expect(members.find((m) => m.id === aliceMember.id)?.userId).toBeNull();
  });

  it('purges login tokens, invites, and recipient rows for the deleted account’s email', async () => {
    const email = 'erase-traces@example.com';
    const alice = await login(email);
    const db = getDb(env.DB);

    await db.insert(invitesTable).values({
      type: 'new_family',
      email,
      tokenHash: await sha256hex('erase-traces-invite'),
    });
    await db
      .insert(emailRecipients)
      .values({ email, unsubscribeToken: 'erase-traces-token' });
    expect(await db.select().from(authTokens).where(eq(authTokens.email, email))).not.toHaveLength(
      0,
    );

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    expect(await db.select().from(authTokens).where(eq(authTokens.email, email))).toHaveLength(0);
    expect(
      await db.select().from(invitesTable).where(eq(invitesTable.email, email)),
    ).toHaveLength(0);
    expect(
      await db.select().from(emailRecipients).where(eq(emailRecipients.email, email)),
    ).toHaveLength(0);
  });

  it('keeps an unsubscribed recipient row so the opt-out still holds', async () => {
    const email = 'erase-optout@example.com';
    const alice = await login(email);
    const db = getDb(env.DB);
    await db.insert(emailRecipients).values({
      email,
      unsubscribeToken: 'erase-optout-token',
      unsubscribedAt: new Date(),
    });

    expect((await call('/auth/me', delMe(alice.token))).status).toBe(204);

    expect(
      await db.select().from(emailRecipients).where(eq(emailRecipients.email, email)),
    ).toHaveLength(1);
  });
});

describe('leave family', () => {
  function leave(token: string): RequestInit {
    return { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' };
  }

  it('lets a non-admin leave; the member row stays but unlinked', async () => {
    const alice = await login('leave-alice@example.com');
    const bob = await login('leave-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Leave Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    expect((await call(`/families/${familyId}/leave`, leave(bob.token))).status).toBe(204);

    // Bob is no longer tenant-scoped into the family...
    const bobList = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(bobList.status).toBe(403);

    // ...but the member row (and Alice's view of it) is untouched.
    const aliceList = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    const { members } = (await aliceList.json()) as { members: { id: string }[] };
    expect(members.some((m) => m.id === bobMemberId)).toBe(true);
  });

  it('blocks the sole admin from leaving a family with other members', async () => {
    const alice = await login('leave-solo-admin@example.com');
    const bob = await login('leave-solo-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Guarded Leave Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    expect((await call(`/families/${familyId}/leave`, leave(alice.token))).status).toBe(409);

    // The block didn't half-apply — Alice is still in.
    const list = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    expect(list.status).toBe(200);
  });

  it('allows an admin to leave when a co-admin remains', async () => {
    const alice = await login('leave-coadmin-alice@example.com');
    const bob = await login('leave-coadmin-bob@example.com');

    const fam = await call('/families', authed(alice.token, { name: 'Co-admin Leave Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    expect((await call(`/families/${familyId}/leave`, leave(alice.token))).status).toBe(204);

    const bobList = await call(`/families/${familyId}/members`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    expect(bobList.status).toBe(200);
  });

  it('allows the sole admin to leave when they are the only member', async () => {
    const alice = await login('leave-alone@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Solo Leave Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;

    expect((await call(`/families/${familyId}/leave`, leave(alice.token))).status).toBe(204);
  });
});

describe('account deletion eligibility', () => {
  function deletable(token: string): RequestInit {
    return { headers: { Authorization: `Bearer ${token}` } };
  }

  it('is deletable with no families, and after leaving a blocking family', async () => {
    const alice = await login('elig-alice@example.com');

    // No families at all — trivially deletable.
    const before = await call('/auth/me/deletable', deletable(alice.token));
    expect((await before.json()) as unknown).toEqual({
      deletable: true,
      deletesFamilies: [],
      keepsFamilies: [],
    });

    const bob = await login('elig-bob@example.com');
    const fam = await call('/families', authed(alice.token, { name: 'Elig Fam' }));
    const familyId = ((await fam.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, familyId, bobMemberId, bob.token);

    // Sole admin of a family with another member — blocked.
    const blocked = await call('/auth/me/deletable', deletable(alice.token));
    expect(((await blocked.json()) as { deletable: boolean }).deletable).toBe(false);

    // Promote Bob so Alice is no longer the *sole* admin — she can now leave.
    await call(
      `/families/${familyId}/members/${bobMemberId}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ isAdmin: true }),
      },
    );

    // Leaving the family clears the block.
    await call(`/families/${familyId}/leave`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: '{}',
    });
    const after = await call('/auth/me/deletable', deletable(alice.token));
    expect(((await after.json()) as { deletable: boolean }).deletable).toBe(true);
  });

  it('previews which families the deletion removes and which keep a role', async () => {
    const alice = await login('plan-alice@example.com');
    const bob = await login('plan-bob@example.com');

    // Alice alone in one family; shared with Bob (co-admin) in another.
    const solo = await call('/families', authed(alice.token, { name: 'Solo' }));
    const soloId = ((await solo.json()) as { family: { id: string } }).family.id;
    const shared = await call('/families', authed(alice.token, { name: 'Shared' }));
    const sharedId = ((await shared.json()) as { family: { id: string } }).family.id;
    const addBob = await call(
      `/families/${sharedId}/members`,
      authed(alice.token, { relationName: 'uncle', isCaretaker: true, isAdmin: true }),
    );
    const bobMemberId = ((await addBob.json()) as { member: { id: string } }).member.id;
    await linkMember(alice.token, sharedId, bobMemberId, bob.token);

    const res = await call('/auth/me/deletable', deletable(alice.token));
    const plan = (await res.json()) as {
      deletable: boolean;
      deletesFamilies: { id: string; name: string }[];
      keepsFamilies: { id: string; name: string }[];
    };
    expect(plan.deletable).toBe(true);
    expect(plan.deletesFamilies).toEqual([{ id: soloId, name: 'Solo' }]);
    expect(plan.keepsFamilies.map((f) => f.id)).toEqual([sharedId]);
  });
});

describe('member-claim invites', () => {
  it('links an accepting user to a pre-created member (idempotent, single-claim)', async () => {
    const alice = await login('inv-alice@example.com');
    const famRes = await call('/families', authed(alice.token, { name: 'Invite Fam' }));
    const familyId = ((await famRes.json()) as { family: { id: string } }).family.id;

    // Admin pre-creates a caretaker with no login.
    const memberRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Grandma', isCaretaker: true }),
    );
    const grandmaId = ((await memberRes.json()) as { member: { id: string } }).member.id;

    // Issue the share token.
    const issued = await call(
      `/families/${familyId}/members/${grandmaId}/invite`,
      authed(alice.token),
    );
    expect(issued.status).toBe(201);
    const { token, url } = (await issued.json()) as { token: string; url: string | null };
    expect(token).toBeTruthy();
    // No PUBLIC_ORIGIN in the default test env ⇒ no composed deep link.
    expect(url).toBeNull();

    // Public preview shows what you're joining.
    const preview = await call(`/invites/${token}`);
    expect(preview.status).toBe(200);
    expect((await preview.json()) as unknown).toMatchObject({
      invite: { familyName: 'Invite Fam', relationName: 'Grandma', status: 'pending' },
    });

    // Bob (a different, already-registered user) accepts → linked to Grandma.
    const bob = await login('inv-bob@example.com');
    const accept = await call(`/invites/${token}/accept`, authed(bob.token));
    expect(accept.status).toBe(200);
    expect((await accept.json()) as unknown).toMatchObject({ ok: true, familyId, memberId: grandmaId });

    // Bob's /me now includes the family as Grandma.
    const bobMe = await call('/me', { headers: { Authorization: `Bearer ${bob.token}` } });
    const fams = ((await bobMe.json()) as {
      families: { family: { id: string }; member: { id: string } }[];
    }).families;
    expect(fams.find((f) => f.family.id === familyId)?.member.id).toBe(grandmaId);

    // Re-accepting by Bob is idempotent.
    const reaccept = await call(`/invites/${token}/accept`, authed(bob.token));
    expect(reaccept.status).toBe(200);

    // A third user cannot claim an already-claimed member.
    const carol = await login('inv-carol@example.com');
    const taken = await call(`/invites/${token}/accept`, authed(carol.token));
    expect(taken.status).toBe(409);
  });

  it('only admins can issue invites; preview 404s for bad tokens', async () => {
    const alice = await login('inv-admin2@example.com');
    const famRes = await call('/families', authed(alice.token, { name: 'Fam2' }));
    const familyId = ((await famRes.json()) as { family: { id: string } }).family.id;
    const memberRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Helper', isCaretaker: true }),
    );
    const helperId = ((await memberRes.json()) as { member: { id: string } }).member.id;

    // Bob claims Helper (a non-admin member), then cannot issue invites himself.
    const issued = await call(`/families/${familyId}/members/${helperId}/invite`, authed(alice.token));
    const { token } = (await issued.json()) as { token: string };
    const bob = await login('inv-bob2@example.com');
    await call(`/invites/${token}/accept`, authed(bob.token));
    const bobIssue = await call(
      `/families/${familyId}/members/${helperId}/invite`,
      authed(bob.token),
    );
    expect(bobIssue.status).toBe(403);

    expect((await call('/invites/does-not-exist')).status).toBe(404);
  });

  it('composes a shareable deep-link URL from PUBLIC_ORIGIN', async () => {
    const alice = await login('inv-url@example.com');
    const famRes = await call('/families', authed(alice.token, { name: 'URL Fam' }));
    const familyId = ((await famRes.json()) as { family: { id: string } }).family.id;
    const memberRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Uncle', isCaretaker: true }),
    );
    const uncleId = ((await memberRes.json()) as { member: { id: string } }).member.id;

    // Same DB (env.DB), but issue the invite through an env that has a public
    // origin set — the response should carry the composed `/#invite=` link
    // (the token rides in the URL fragment so it never hits Referer/server logs).
    const issue = async (host: string) => {
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request(`${host}/families/${familyId}/members/${uncleId}/invite`, authed(alice.token)),
        { ...env, PUBLIC_ORIGIN: 'https://staging.igt.example' },
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(201);
      return (await res.json()) as { token: string; url: string };
    };
    const onApp = await issue('https://staging.igt.example');
    expect(onApp.url).toBe(`https://staging.igt.example/#invite=${onApp.token}`);
    // From an older app build (a legacy alias host): stay on that host's
    // /app/, the only path that build claims for Universal Links.
    const onLegacy = await issue('https://staging.igt.legacy.example');
    expect(onLegacy.url).toBe(`https://staging.igt.legacy.example/app/#invite=${onLegacy.token}`);
  });

  it('stores only a token hash (never the raw token) and enforces the 48h TTL', async () => {
    const alice = await login('inv-hash@example.com');
    const famRes = await call('/families', authed(alice.token, { name: 'Hash Fam' }));
    const familyId = ((await famRes.json()) as { family: { id: string } }).family.id;
    const memberRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Aunt', isCaretaker: true }),
    );
    const auntId = ((await memberRes.json()) as { member: { id: string } }).member.id;

    expect(INVITE_TTL_MS).toBe(48 * 60 * 60 * 1000);

    const before = Date.now();
    const issued = await call(`/families/${familyId}/members/${auntId}/invite`, authed(alice.token));
    expect(issued.status).toBe(201);
    const { id: inviteId, token, expiresAt } = (await issued.json()) as {
      id: string;
      token: string;
      expiresAt: string;
    };

    // TTL is 48h (matched to the flow), not the old 14 days.
    const ttl = new Date(expiresAt).getTime() - before;
    expect(ttl).toBeGreaterThan(47 * 60 * 60 * 1000);
    expect(ttl).toBeLessThan(49 * 60 * 60 * 1000);

    // Only a SHA-256 hash of the token is persisted — `token` isn't even a
    // column any more, and the stored hash is what `sha256hex(token)` yields.
    const db = getDb(env.DB);
    const row = (
      await db.select().from(invitesTable).where(eq(invitesTable.id, inviteId)).limit(1)
    )[0]!;
    expect(row).not.toHaveProperty('token');
    expect(row.tokenHash).toBe(await sha256hex(token));
    expect(row.tokenHash).not.toBe(token);

    // Lookup by the raw token still works end-to-end (hashed under the hood).
    expect((await call(`/invites/${token}`)).status).toBe(200);

    // Backdate expiresAt directly (simulating the TTL elapsing) and confirm
    // both the preview and accept paths treat it as expired.
    await db
      .update(invitesTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitesTable.id, inviteId));

    const expiredPreview = await call(`/invites/${token}`);
    expect(expiredPreview.status).toBe(200);
    expect((await expiredPreview.json()) as unknown).toMatchObject({
      invite: { status: 'expired' },
    });

    const bob = await login('inv-hash-bob@example.com');
    const expiredAccept = await call(`/invites/${token}/accept`, authed(bob.token));
    expect(expiredAccept.status).toBe(410);
    expect((await expiredAccept.json()) as { error: string }).toMatchObject({
      error: 'invite_expired',
    });
  });

  it('lists and revokes invites (admin-only); a revoked invite is unusable', async () => {
    const alice = await login('inv-revoke-alice@example.com');
    const famRes = await call('/families', authed(alice.token, { name: 'Revoke Fam' }));
    const familyId = ((await famRes.json()) as { family: { id: string } }).family.id;

    const cousinRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Cousin', isCaretaker: true }),
    );
    const cousinId = ((await cousinRes.json()) as { member: { id: string } }).member.id;
    const issued = await call(`/families/${familyId}/members/${cousinId}/invite`, authed(alice.token));
    const { id: inviteId, token } = (await issued.json()) as { id: string; token: string };

    // A non-admin family member (Bob, linked via his own invite) can't list or revoke.
    const neighborRes = await call(
      `/families/${familyId}/members`,
      authed(alice.token, { relationName: 'Neighbor', isCaretaker: true }),
    );
    const neighborId = ((await neighborRes.json()) as { member: { id: string } }).member.id;
    const neighborInvite = await call(
      `/families/${familyId}/members/${neighborId}/invite`,
      authed(alice.token),
    );
    const { token: neighborToken } = (await neighborInvite.json()) as { token: string };
    const bob = await login('inv-revoke-bob@example.com');
    await call(`/invites/${neighborToken}/accept`, authed(bob.token));

    const bobHeaders = { headers: { Authorization: `Bearer ${bob.token}` } };
    expect((await call(`/families/${familyId}/invites`, bobHeaders)).status).toBe(403);
    expect(
      (
        await call(`/families/${familyId}/invites/${inviteId}`, {
          method: 'DELETE',
          headers: bobHeaders.headers,
        })
      ).status,
    ).toBe(403);

    // Unauthenticated is rejected too.
    expect((await call(`/families/${familyId}/invites`)).status).toBe(401);

    // Admin lists outstanding invites; the token itself is never exposed.
    const aliceHeaders = { headers: { Authorization: `Bearer ${alice.token}` } };
    const list = await call(`/families/${familyId}/invites`, aliceHeaders);
    expect(list.status).toBe(200);
    const { invites: listed } = (await list.json()) as {
      invites: { id: string; status: string }[];
    };
    expect(listed.find((i) => i.id === inviteId)?.status).toBe('pending');
    expect(JSON.stringify(listed)).not.toContain(token);

    // Revoking an unknown id 404s.
    expect(
      (
        await call(`/families/${familyId}/invites/does-not-exist`, {
          method: 'DELETE',
          headers: aliceHeaders.headers,
        })
      ).status,
    ).toBe(404);

    // Admin revokes the invite (soft-delete: status flips to 'revoked').
    const revoke = await call(`/families/${familyId}/invites/${inviteId}`, {
      method: 'DELETE',
      headers: aliceHeaders.headers,
    });
    expect(revoke.status).toBe(204);

    const list2 = await call(`/families/${familyId}/invites`, aliceHeaders);
    const { invites: listed2 } = (await list2.json()) as {
      invites: { id: string; status: string }[];
    };
    expect(listed2.find((i) => i.id === inviteId)?.status).toBe('revoked');

    // The revoked token can no longer be accepted…
    const carol = await login('inv-revoke-carol@example.com');
    const accept = await call(`/invites/${token}/accept`, authed(carol.token));
    expect(accept.status).toBe(410);
    expect((await accept.json()) as { error: string }).toMatchObject({
      error: 'invite_not_pending',
    });

    // …though preview still resolves (revoked, not "not found") so the UI can
    // show a clear message rather than a generic 404.
    const preview = await call(`/invites/${token}`);
    expect(preview.status).toBe(200);
    expect((await preview.json()) as unknown).toMatchObject({
      invite: { status: 'revoked' },
    });
  });
});

describe('apple-app-site-association (iOS Universal Links)', () => {
  async function fetchWith(path: string, bindings: typeof env) {
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request(`https://api.test${path}`), bindings, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('404s when no APPLE_APP_ID_PREFIX is configured', async () => {
    const res = await fetchWith('/.well-known/apple-app-site-association', env);
    expect(res.status).toBe(404);
  });

  it('serves the configured appIDs matching every app-host path but the API', async () => {
    const configured = {
      ...env,
      APPLE_APP_ID_PREFIX: 'ABCDE12345.com.kylebjordahl.igt, ABCDE12345.com.kylebjordahl.igt.staging',
    };
    const res = await fetchWith('/.well-known/apple-app-site-association', configured);
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({
      applinks: {
        details: [
          {
            appIDs: ['ABCDE12345.com.kylebjordahl.igt', 'ABCDE12345.com.kylebjordahl.igt.staging'],
            components: [
              { '/': '/api', exclude: true, comment: 'API + emailed links' },
              { '/': '/api/*', exclude: true, comment: 'API + emailed links' },
              { '/': '/legal/*', exclude: true, comment: 'redirects to the site' },
              { '/': '/*', comment: 'invite + web app' },
            ],
          },
        ],
      },
    });
  });

  it('keeps the old /app/* match on a legacy host', async () => {
    const legacy = {
      ...env,
      APPLE_APP_ID_PREFIX: 'ABCDE12345.com.kylebjordahl.igt',
      PUBLIC_ORIGIN: 'https://app.igt.example',
    };
    const res = await fetchWith('/.well-known/apple-app-site-association', legacy);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { applinks: { details: { components: unknown }[] } };
    expect(body.applinks.details[0]!.components).toEqual([
      { '/': '/app/*', comment: 'invite + web app (legacy host)' },
    ]);
  });

  it('reaches the app (not the web client) at the root when ASSETS is bound', async () => {
    // With an ASSETS binding present the single-origin handler kicks in; the
    // root .well-known path must route to the API, not the web client. A stub ASSETS Fetcher stands in for the deployed web client.
    const singleOrigin = {
      ...env,
      APPLE_APP_ID_PREFIX: 'ABCDE12345.com.kylebjordahl.igt',
      ASSETS: { fetch: async () => new Response('nope', { status: 404 }) } as unknown as Fetcher,
    };
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('https://api.test/.well-known/apple-app-site-association'),
      singleOrigin,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200); // 404 would mean it fell through to the assets stub
    expect((await res.json()) as { applinks: unknown }).toHaveProperty('applinks');
  });
});
