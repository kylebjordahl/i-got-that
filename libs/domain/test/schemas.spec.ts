import { describe, expect, it } from 'vitest';
import {
  CreateAssignmentRuleInput,
  CreateLinkRuleInput,
  CreateFeedInput,
  CreateTaskRuleInput,
  derivedMemberColor,
  MEMBER_COLOR_PALETTE,
  pickMemberColor,
  parseEcmaRegex,
  ResolvePendingDecisionInput,
  SetTaskDefaultInput,
  TimeOfDay,
} from '../src/index.js';

describe('domain schemas', () => {
  it('applies the default refresh interval (~6h)', () => {
    const parsed = CreateFeedInput.parse({
      url: 'https://example.com/cal.ics',
      mode: 'exception',
    });
    expect(parsed.refreshMinutes).toBe(360);
    expect(parsed.kind).toBe('ics');
  });

  it('rejects an invalid feed mode', () => {
    expect(() =>
      CreateFeedInput.parse({ url: 'https://x/c.ics', mode: 'nope' }),
    ).toThrow();
  });

  it("restricts mode 'busy' to google-kind feeds", () => {
    expect(
      CreateFeedInput.safeParse({
        kind: 'google',
        mode: 'busy',
        externalAccountId: 'acct-1',
        sourceCalendarId: 'kyle@work.example',
      }).success,
    ).toBe(true);
    // The intervals-only guarantee comes from freebusy.query; no other
    // transport qualifies.
    expect(
      CreateFeedInput.safeParse({
        kind: 'ics',
        mode: 'busy',
        url: 'https://x/c.ics',
      }).success,
    ).toBe(false);
    expect(
      CreateFeedInput.safeParse({
        kind: 'caldav',
        mode: 'busy',
        externalAccountId: 'acct-1',
        sourceCalendarId: 'https://caldav.example/cal/',
      }).success,
    ).toBe(false);
  });

  it('validates HH:MM times', () => {
    expect(TimeOfDay.safeParse('08:00').success).toBe(true);
    expect(TimeOfDay.safeParse('24:00').success).toBe(false);
    expect(TimeOfDay.safeParse('8:00').success).toBe(false);
  });

  it('accepts a no-school cancel-day override rule', () => {
    const rule = CreateLinkRuleInput.parse({
      matchField: 'summary',
      matchOp: 'contains',
      matchValue: 'Closed',
      outcome: 'cancel_day',
    });
    expect(rule.outcome).toBe('cancel_day');
  });

  it('cross-validates matcher fields, ops, and params per outcome', () => {
    // Text field with a boolean op → invalid.
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'is_true',
        outcome: 'cancel_day',
      }).success,
    ).toBe(false);
    // duration needs a numeric matchValue.
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'duration',
        matchOp: 'gte',
        matchValue: 'ninety',
        outcome: 'cancel_day',
      }).success,
    ).toBe(false);
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'duration',
        matchOp: 'gte',
        matchValue: '90',
        outcome: 'cancel_day',
      }).success,
    ).toBe(true);
    // modify_day accepts new hours; cancel_day rejects unexpected params.
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'contains',
        matchValue: 'Early',
        outcome: 'modify_day',
        params: { dayEnd: '12:00' },
      }).success,
    ).toBe(true);
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'contains',
        matchValue: 'x',
        outcome: 'cancel_day',
        params: { dayEnd: '12:00' },
      }).success,
    ).toBe(false);
    // add_event takes no params either — it adds the event as the feed states it.
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'contains',
        matchValue: 'Community Dinner',
        outcome: 'add_event',
      }).success,
    ).toBe(true);
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'contains',
        matchValue: 'Community Dinner',
        outcome: 'add_event',
        params: { dayEnd: '12:00' },
      }).success,
    ).toBe(false);
    // Bad regex is rejected up front.
    expect(
      CreateLinkRuleInput.safeParse({
        matchField: 'summary',
        matchOp: 'regex',
        matchValue: '(',
        outcome: 'cancel_day',
      }).success,
    ).toBe(false);
  });

  it('parses ECMAScript regexes in both bare and /pattern/flags forms', () => {
    expect(parseEcmaRegex('/no school|closed/i').test('No School')).toBe(true);
    expect(parseEcmaRegex('no school').test('No School')).toBe(false);
    expect(() => parseEcmaRegex('(')).toThrow();
  });

  it('resolving a pending decision takes no task types (typing is via task rules)', () => {
    expect(ResolvePendingDecisionInput.safeParse({}).success).toBe(true);
    expect(
      ResolvePendingDecisionInput.safeParse({ startTime: '15:30', endTime: '16:15' }).success,
    ).toBe(true);
    expect(ResolvePendingDecisionInput.safeParse({ startTime: '25:00' }).success).toBe(false);
  });

  it('validates task rules (matcher + windows)', () => {
    expect(
      CreateTaskRuleInput.safeParse({ resultType: 'attendance', matchValue: '/field trip/i' }).success,
    ).toBe(true);
    // regex matcher with a bad pattern → invalid.
    expect(
      CreateTaskRuleInput.safeParse({ resultType: 'transition', matchOp: 'regex', matchValue: '(' }).success,
    ).toBe(false);
    // A rule may skip the event's tasks entirely; a calendar default may not.
    expect(CreateTaskRuleInput.safeParse({ resultType: 'none', matchValue: '/^Soccer$/i' }).success).toBe(true);
    expect(SetTaskDefaultInput.safeParse({ defaultResultType: 'none' }).success).toBe(false);
  });

  it('validates assignment rules (owner required, anchor required when biweekly)', () => {
    // Minimal rule: just an owner (defaults to any day, weekly).
    const ok = CreateAssignmentRuleInput.safeParse({ ownerMemberId: 'm1' });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.weekdayMask).toBe(0);
      expect(ok.data.cadenceWeeks).toBe(1);
    }
    // Owner is required.
    expect(CreateAssignmentRuleInput.safeParse({ weekdayMask: 1 }).success).toBe(false);
    // cadenceWeeks > 1 without an anchor → invalid.
    expect(
      CreateAssignmentRuleInput.safeParse({ ownerMemberId: 'm1', cadenceWeeks: 2 }).success,
    ).toBe(false);
    // cadenceWeeks > 1 with an anchor → valid.
    expect(
      CreateAssignmentRuleInput.safeParse({
        ownerMemberId: 'm1',
        cadenceWeeks: 2,
        anchorDate: Date.UTC(2026, 6, 6),
        weekdayMask: 5,
      }).success,
    ).toBe(true);
    // Out-of-range weekday mask is rejected.
    expect(
      CreateAssignmentRuleInput.safeParse({ ownerMemberId: 'm1', weekdayMask: 255 }).success,
    ).toBe(false);
  });
});

describe('member colors', () => {
  it('has 12 distinct, valid swatches', () => {
    expect(new Set(MEMBER_COLOR_PALETTE).size).toBe(12);
    for (const c of MEMBER_COLOR_PALETTE) expect(c).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('picks the least-used swatch, earliest first, ignoring case and nulls', () => {
    expect(pickMemberColor([])).toBe('#8E9BFF');
    expect(pickMemberColor(['#8e9bff', null, undefined])).toBe('#5FA8FF');
    expect(pickMemberColor([...MEMBER_COLOR_PALETTE])).toBe('#8E9BFF');
    expect(pickMemberColor([...MEMBER_COLOR_PALETTE, '#8E9BFF'])).toBe('#5FA8FF');
    // Off-palette colors don't take a swatch.
    expect(pickMemberColor(['#123456'])).toBe('#8E9BFF');
  });

  it('derives a no-color member\'s swatch the same way the app does', () => {
    // Expected values computed with the Dart `personColor` hash.
    expect(derivedMemberColor('dad')).toBe('#C08CFF');
    expect(derivedMemberColor('0b8f9c2e-5d1a-4c3e-9f7b-2a6d8e4c1f30')).toBe('#8E9BFF');
    expect(derivedMemberColor('a')).toBe('#5FA8FF');
    expect(derivedMemberColor('mom')).toBe('#E8A44D');
  });
});
