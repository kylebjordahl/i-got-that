import { api, expect, test } from '../support/fixtures.js';

type Member = { id: string; userId: string | null; isAdmin: boolean };
type MeResponse = {
  user: { id: string };
  families: { family: { id: string; name: string }; member: Member }[];
};

// Authenticated as the synthetic smoke user (session from /auth/smoke-session).
// These skip, with the reason, when the run has no OIDC token or the env has no
// smoke user (see global-setup.ts).
test.describe('smoke user API', () => {
  test('lists the smoke user\'s families and calendar events', async ({ smokeApi }) => {
    const meRes = await smokeApi.get(api('/me'));
    expect(meRes.status()).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    expect(me.families.length, 'smoke user belongs to at least one family').toBeGreaterThan(0);

    const familyId = me.families[0]!.family.id;
    const eventsRes = await smokeApi.get(api(`/families/${familyId}/calendar-events`));
    expect(eventsRes.status()).toBe(200);
    const { events } = (await eventsRes.json()) as { events: unknown[] };
    expect(Array.isArray(events)).toBe(true);
  });

  test('creates then deletes a task rule on the smoke family', async ({ smokeApi }) => {
    const me = (await (await smokeApi.get(api('/me'))).json()) as MeResponse;
    const mine = me.families.find((f) => f.member.isAdmin);
    expect(mine, 'smoke user is an admin of a family').toBeTruthy();
    const { family, member } = mine!;
    const base = api(`/families/${family.id}/members/${member.id}/task-rules`);

    let ruleId: string | undefined;
    try {
      // `none` + a unique, never-matching summary: exercises the write path
      // without generating tasks or touching anyone's calendar mirror.
      const createRes = await smokeApi.post(base, {
        data: {
          scope: 'all_calendars',
          matchField: 'summary',
          matchOp: 'equals',
          matchValue: `igt-smoke-${Date.now()}`,
          resultType: 'none',
        },
      });
      expect(createRes.status()).toBe(201);
      ruleId = ((await createRes.json()) as { rule: { id: string } }).rule.id;

      const listRes = await smokeApi.get(base);
      expect(listRes.status()).toBe(200);
      expect(JSON.stringify(await listRes.json())).toContain(ruleId);
    } finally {
      if (ruleId) {
        const delRes = await smokeApi.delete(`${base}/${ruleId}`);
        expect(delRes.status(), 'cleanup: delete the smoke task rule').toBe(200);
      }
    }
  });
});
