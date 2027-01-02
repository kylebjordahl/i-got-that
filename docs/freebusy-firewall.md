# Free/busy work-calendar feeds (the calendar-firewall input)

The first shipped slice of the **calendar "firewall"** feature anticipated in
[original-plan.md](original-plan.md) (§Context feature 2, and the v1.1
"block-only" fast-follows): a family member's **work Google Calendar**
availability appears on their unified calendar as opaque **"Busy" blocks**,
without any company event details ever reaching the platform.

## Mechanism & trust boundaries

```
┌─ Company Google Workspace ────────────────┐
│  work calendar (full detail)              │
│      │ share: "See only free/busy         │
│      │  (hide details)" → personal acct   │
└──────┼────────────────────────────────────┘
       │  Google-enforced ACL boundary: freeBusyReader
       ▼
personal Google account ── OAuth (calendar.freebusy scope) ──► platform Worker
       │                                                          │
       │  freebusy.query → busy intervals ONLY                    ▼
       │  (no titles, attendees, locations — stripped BY GOOGLE)  D1: source_events
       └──────────────────────────────────────────────────────────┘  → calendar_events ("Busy")
```

The load-bearing property: **detail-stripping is enforced by Google's ACL, not
by our code.** The platform authenticates as the member's *personal* account,
which holds only `freeBusyReader` access to the work calendar. Google's
`freebusy.query` endpoint returns start/end intervals and nothing else for such
calendars — there is no code path on our side that could leak details, because
the details never cross the Workspace boundary. No code is deployed inside the
company's Workspace, and the platform never holds a corporate credential.

**What the company exposes:** busy intervals (start/end pairs) for one
calendar, to one named external account, visible and revocable in standard
Google sharing controls that the Workspace admin can audit. The default
Workspace external-sharing policy ("Only free/busy information") permits
exactly this and nothing more.

**What the platform stores:** the intervals (`source_events` rows keyed
`fb:<start>/<end>`, all text fields null) and a user-chosen label for the
blocks (e.g. "Busy (work)", stored as the feed's `sourceCalendarName` —
editable any time after setup via `PATCH /feeds/:feedId`, which relabels
already-synthesized blocks immediately rather than waiting for the next
sync). Nothing else exists to store. The member may additionally *declare* where this
calendar's busy time is spent — a location (optionally geocoded) on their feed
link, e.g. "the office" — which is their own annotation, typed into this app;
it neither comes from nor is checked against the work calendar, and nothing new
crosses the Workspace boundary to obtain it.

**Kill switch:** unshare the calendar at work (or have the admin do it). The
next sync's `freebusy.query` fails per-calendar (`notFound` — Google
deliberately doesn't distinguish "unshared" from "nonexistent"), the feed flips
to `status: 'error'`, and nothing further is read from it: the cron still
retries on a backoff (see "feed health" in [AGENTS.md](../AGENTS.md)), but each
retry gets the same `notFound` and no intervals come back. To stop the retries
entirely, pause the feed (`status: 'paused'`) or delete it — deleting removes
all stored intervals (FK cascades), and the next mirror reconcile cancels any
mirrored copies.

## Setup (per member)

1. **At work** (once): work calendar → Settings and sharing → *Share with
   specific people* → add your personal Gmail address with permission **"See
   only free/busy (hide details)"**. If this is blocked, your Workspace's
   external-sharing policy is stricter than Google's default — see
   [Fallback](#fallback-if-external-sharing-is-fully-blocked).
2. **In the app**: connect your personal Google account (accounts connected
   before the freebusy scope was added must be **reconnected once** — the old
   refresh token lacks `calendar.freebusy`), then add a calendar with mode
   **busy**, entering your **work email address** as the calendar id. The work
   calendar never appears in your personal account's calendar list, so it is
   typed, not picked. Creation probes `freebusy.query` immediately and fails
   with `freebusy_unavailable` + the Google reason if the share isn't in place,
   so a mis-setup surfaces at creation, not at the first sync.

## How it flows through the pipeline

Busy feeds are ordinary input feeds (`kind: 'google'`, `mode: 'busy'`) and ride
the existing cron/refresh machinery. The differences, end to end:

- **Read** — `fetchGoogleFreeBusy` (libs/ical) POSTs `freebusy.query` over a
  ~35-day window (synthesis consumes 30) instead of `events.list`.
- **Window anchoring** (`busyIngestWindow` in `apps/api/src/services/ingest.ts`)
  — the window is floored to the **UTC day**, never taken from the clock.
  `freebusy.query` clips its intervals to `[timeMin, timeMax]`, so a block
  already in progress — an ongoing all-day "out of office" is the case that
  bit us — comes back starting at `timeMin` exactly. With the interval as the
  identity (below), a `new Date()` timeMin minted a *new* key on every sync:
  each refresh added another busy block starting at the moment that sync ran,
  and they stacked up. Anchoring makes the clipped bound stable, so repeated
  syncs within a day produce the identical key and simply upsert. The trade-off
  is that an in-progress block reports the window's start rather than its true
  start — free/busy can't reveal the latter without reading further into the
  past than an availability mirror should store.
  When the feed has a timezone, both bounds are then moved back to that zone's
  midnight, so an in-progress all-day block is still clipped to a whole day.
- **Full-day blocks** (`feeds.ignoreFullDays`, off by default; `PATCH
  /feeds/:feedId`, or the switch on the feed's screen): leaves out blocks that
  start and end at midnight in the feed's timezone (`spansFullDays`). Free/busy
  never marks a block as all-day, so the boundaries are the only evidence. The
  zone comes from the request, else the feed, else another calendar in the
  family; with none the switch is refused (`timezone_required`). It filters at
  synthesis, so the intervals stay stored and turning it off restores the blocks
  without a re-read. **Limit:** an interval is all we get, so if Google reports
  an all-day event and the meetings inside it as one block, those meetings go
  with it. Likewise a block that starts partway through a day and ends at a
  midnight shows until its first day is behind the read window, then drops off:
  Google clips it to the window, and what is left of it is whole days.
- **Ingest** (`apps/api/src/services/ingest.ts`) — intervals upsert into
  `source_events` with `icalUid = 'fb:<startISO>/<endISO>'`. Free/busy carries
  no event identity, so the interval *is* the identity — a moved/merged/split
  block simply arrives under a fresh key, and the old key reads as stale.
  Ingest **delete-reconciles** the fetched window (all feed kinds do, but busy
  feeds depend on it): any row *overlapping* the window whose key isn't in the
  fresh set is removed, which cascades its synthesized event. Overlap rather
  than "starts inside the window" is what catches the ongoing block at a UTC-day
  rollover, when its clipped start moves forward a day and the previous row —
  which begins *before* the new window — becomes the stale one.
- **Synthesis** — `synthesizeBusy` (libs/classification) emits intents keyed
  `fb:<linkId>:<sourceEventId>`, labeled with the feed's name (`'Busy'`
  fallback), description always null. Location comes solely from the link's
  declared place (null when unset, which is the default and leaves blocks
  exactly as detail-free as before) — never from the source, which has none to
  give. No override rules, no pending decisions.
- **Task-gen** — `fb:` events are explicitly skipped: availability is not
  family logistics, so busy blocks never spawn claimable tasks, even for
  members with `generatesFamilyTasks` on.
- **Mirror** — busy blocks are `provenance: 'synthesized'` like any other
  generated event, so they mirror to the member's target calendar (the point:
  a spouse sees the opaque block). Mirrored copies use `igt-` UIDs, which
  read-back skips, so there is no echo loop. A geocoded block also serves as
  the **origin** for a drop-off/pickup claimed straight after it: the mirror
  measures that trip's travel time from the declared place rather than from
  home (see the travel-time note in AGENTS.md). Declaring a place does put that
  place on the mirrored block for anyone who can see that calendar — that's the
  trade, and it's opt-in per link.
- **Immutability** — a feed cannot change mode into or out of `busy`
  (`busy_mode_immutable`): the interval-derived keyspace is incompatible with
  the UID-keyed pipelines. Recreate the feed instead.

## Alternatives considered (and why not)

- **Secret iCal address**: Google's per-calendar secret ICS URL is full-detail
  — every title/attendee/location would leave the Workspace and reach our
  servers, relying on *our* code to strip after the fact. It is also disabled
  by default in Workspace and commonly kept that way. Weakest privacy posture;
  rejected.
- **Workspace add-on / Apps Script web app**: a small script inside the
  Workspace serving a token-protected busy-only ICS. Auditable (short script,
  execution logs) and it works even when external sharing is fully blocked —
  but the stripping is enforced by script code running under a broad
  `calendar.readonly` grant, not by Google, and the token lives in a URL.
  Strictly weaker guarantees than the ACL approach; kept as the fallback.

### Fallback if external sharing is fully blocked

Some Workspaces prohibit even free/busy sharing to external addresses. The
documented fallback is the Apps Script web app above: deployed *by the
employee* (or IT) inside the Workspace, code-reviewed by the admin, emitting
only busy intervals as ICS behind a high-entropy token, consumed by the
platform as a plain `ics` feed in `busy`-like fashion. Not implemented; design
notes live here so the trade-off (our-code-enforced stripping vs.
Google-enforced) is on record.

## Future extensions

- **VFREEBUSY / tokened ICS export** — the outbound half of the firewall: the
  platform *serving* a member's availability as a secret-URL feed (v1.1
  "per-caretaker ICS-feed delivery provider"; token-hash pattern already
  established by `invites.token` / `authTokens`).
- **`detail_level` + travel buffers** on mirror targets (v1.1) — stripped
  *output*, the mirror-side sibling of this feature.
- **General bidirectional busy-block sync** with per-direction privacy policy
  (v2) — this feature's ingest/synthesis path is the one-way foundation.
- **An `availability`/`transparency` column** on `calendar_events`, deferred
  until something consumes it; today the `fb:` synthKey prefix identifies busy
  blocks.
