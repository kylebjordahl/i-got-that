# Authentication

Three login methods (plus a CI-only probe path, see [Probe auth](#probe-auth-github-actions-oidc)) feed the same session model (a `sessions` row → bearer
token): magic link, Sign in with Apple, and Sign in with Google.

## Linking login methods (one user, many identities)

A user is a login account with one or more **identities** (`identities` rows,
`(provider, provider_ref)` unique). Sign-in resolves the identity → its `userId`,
so once several methods point at the same user, logging in with any of them lands
on the same account. This is how "Apple on one device, magic link on another"
threads together.

New logins create a fresh user; to make a *second* method resolve to an
*existing* account, the signed-in user links it. All linking routes require a
session (`authMiddleware`) and attach a **verified** credential to the current
user:

| Route | What it does |
| --- | --- |
| `GET /auth/identities` | List the caller's linked methods (`{ id, provider, providerRef }`). |
| `POST /auth/link/magic-link` `{ token }` | Request a magic link for the new email with `purpose: 'link'`, then post that token here (instead of `/magic-link/verify`) to attach the `magic_link` identity to the current user. A `link` token is refused by `/magic-link/verify` (without being spent), so opening it while signed out can't create a second account. The emailed link is `/app/#link-email=<token>`; the app posts it here when signed in, and otherwise asks the user to sign in and open it again. |
| `POST /auth/link/apple` `{ identityToken }` | Verify a native Apple token (same as `/apple`) and attach the `apple` identity. |
| `DELETE /auth/identities/:id` | Unlink a method. Blocked (`409 last_identity`) when it's the only one — removing it would orphan the account. |

Linking is **idempotent** for the caller (`already_linked`) and refuses to steal
an identity already threaded to a different user (`409
identity_linked_to_other_user`). On **web**, Apple can't produce a token in-page,
so `GET /auth/apple/start?link=1` reuses the redirect flow: the same-origin
`igt_session` cookie rides along, the callback threads Apple onto the current
user (no new session) and returns to `/app/#linked=apple`.

The Flutter client surfaces all of this on the **Me** tab under "Login methods"
(list + add email + link Apple on web + unlink), following the account-card UI
pattern.

## Deleting an account

`DELETE /auth/me` deletes the signed-in user (`services/auth.ts`'s
`deleteUserAccount`). FK cascades drop their `sessions`, `identities`, and
`external_accounts`. What happens to each family they belonged to
(`services/families.ts`'s `planAccountFamilies`) depends on whether anyone else
can still log in to it:

- **Someone else has a login** — the `family_members` row they held is kept but
  unlinked (`userId` → `null`) rather than removed: the person stays on the
  roster, just loses login capability.
- **No one else has a login** (they were the only member, or every other member
  has been unlinked) — the family is deleted with the account, cascading its
  feeds, events, tasks, and family-owned secrets. Otherwise it would be data
  nobody can reach, manage, or delete.

The same happens for the server-to-server `account-delete` case
(`handleAppleAccountEvent`). Families are deleted before the user row, so a
crash midway leaves a still-retryable account rather than a stranded family.

Anything in a surviving family wired to the user's calendar accounts is removed
too (`removeAccountAttachments`): feeds read through those accounts (cascading
their member links, rules, source events, and synthesized events), and member
mirror targets drawn from them, with their mirror bookkeeping and read-back
(`human`) events. The member's unified calendar stays, DB-only. Copies we
already wrote into the user's own calendar are not cancelled (the credentials
go with the account).

The account's login emails (magic-link identities, plus a `username` that is an
address) are also purged from `auth_tokens`, `invites.email`, and
`email_recipients`. A recipient row is kept if the address has unsubscribed (it
is the suppression record) or a surviving email output still targets it.
Known gap: `event_mirrors` has no FK, so remote calendar copies for a deleted
family are not cancelled (same as `DELETE /families/:familyId`).

Blocked with `409 last_admin` if the user is the sole admin of a family that
still has other members — deleting the account would leave that family with no
one able to manage it. The caller must promote a co-admin, leave the family
(`POST /families/:familyId/leave` — self-service, same `userId` → `null`
unlink as account deletion, blocked with the same `409 last_admin` guard), or
delete the family outright (`DELETE /families/:familyId`, admin-only —
cascades the whole family away), before deleting their own account.

`GET /auth/me/deletable` reports whether the signed-in user is currently free
to delete their account, backed by the same guard (`services/auth.ts`'s
`accountDeletionBlocked`), plus what deletion would do to each family:
`{ deletable, deletesFamilies: [{id, name}], keepsFamilies: [{id, name,
relationName}] }`. The delete-account sheet lists both so the user sees which
families go and which keep their role. The client checks this before
opening the delete-account speedbump so a block reads as the sheet's own
message ("Before you can delete your account, you must either leave or delete
all the families you are involved in.") instead of a toast raised after a
failed slide.

The Flutter client surfaces this on the **Me** tab as "Delete account", gated
behind a slide-to-confirm speedbump (`widgets/slide_to_confirm.dart`); "Leave
family" and "Delete family" on the **Family** tab use the same control, the
latter admin-only.

## Session persistence on web (surviving a page refresh)

The Flutter web SPA keeps its session token in memory only (`AuthState` in
`lib/state/auth.dart`) — it's never written to `localStorage`/`sessionStorage`,
which JS-side XSS could read. Instead, every route that issues a session
(`POST /auth/apple`, `POST /auth/apple/callback`, `POST /auth/magic-link/verify`)
also mirrors the token into an **`igt_session`** cookie — `HttpOnly` (invisible
to JS), `Secure`, `SameSite=Lax`, set in `apps/api/src/lib/session-cookie.ts`.
`authMiddleware` (`apps/api/src/middleware/auth.ts`) accepts either the
`Authorization: Bearer` header (native) or this cookie (web) — whichever is
present.

On startup, before falling back to the login screen, the web client calls
`GET /me` with the cookie attached (`credentials: 'include'`, wired via
`apps/mobile/lib/api/dio_credentials_html.dart`); a valid cookie restores the
session with no token ever touching JS. `POST /auth/logout` invalidates the
session server-side and clears the cookie.

`SameSite=Lax` is enough because deployed envs serve the SPA and API
same-origin (see below), and local dev (`flutter run` on one port, `wrangler
dev` on `:8787`) is still "same-site" (same `localhost` host, different port).
Cross-origin dev CORS (`apps/api/src/index.ts`) reflects the request `Origin`
and sets `credentials: true`, which a wildcard `origin: '*'` can't do.

## Session persistence on native (surviving an app relaunch)

Native has no cookie jar, so it persists the bearer token itself: on a
successful login, `AuthController` (`lib/state/auth.dart`) writes the
`sessionToken` to the platform Keychain/Keystore via
[`flutter_secure_storage`](https://pub.dev/packages/flutter_secure_storage)
(`pubspec.yaml`); `logout()` deletes it. On startup, before falling back to
the login screen, native reads that stored token and validates it against
`GET /me`, discarding it on any failure (missing, expired, revoked, Keychain
unreadable) rather than getting stuck. This mirrors the web cookie flow one
layer down the stack — same "never trust a token you can't currently verify"
shape, different storage primitive per platform.

| Method | State | Notes |
| --- | --- | --- |
| **Magic link** (email) | Fully implemented | Mailed through the `EMAIL` binding (see DEPLOYMENT.md §12) as `<PUBLIC_ORIGIN>/app/#magic=<token>`. The token rides in the URL **fragment**, like the Apple/Google `#session=` handoff, so it never reaches a server log or `Referer`. The web app (and iOS, via Universal Links on `/app/*`) consumes it on launch: signed out, it signs in; already signed in, it attaches the address to the current account instead of switching accounts. Tokens work once and expire in 15 minutes. Without a mail binding, the request returns `503 email_disabled`, except in **local dev**, where the token comes back as `devToken` (gated on `ALLOW_DEV_TOKENS`, see below). |
| **Sign in with Apple** | Server + web redirect flow **implemented + tested**; native (iOS) client wiring + Apple config required | The primary login for deployed environments (works without email). |
| **Sign in with Google** | Server + web redirect flow **implemented + tested**; native (iOS) route + client wired (CI passes `GOOGLE_SERVER_CLIENT_ID` per flavor), needs an iOS OAuth client per flavor in the Cloud Console before it'll actually run | Also **auto-connects the user's Google Calendar** as part of logging in (the same consent grants calendar access). |

### `ALLOW_DEV_TOKENS` (local dev only)

`POST /auth/magic-link/request` returns the raw token as `devToken` **only** when
the `ALLOW_DEV_TOKENS` binding is exactly `'true'`; the same flag is what lets
`DevMailer` echo the token to the console. That response field is an
unauthenticated *log in as any email address* primitive — request a token for
someone else's address, post it to `/magic-link/verify`, and you have their
session (and, since the first verify creates the user, their account) — so it
must never be on in a deployed environment.

It is set in the **top-level `vars`** of `apps/api/wrangler.jsonc`, which covers
`wrangler dev` and the vitest workers pool (both read the top-level config).
Wrangler's named envs do **not** inherit top-level vars, so `env.staging` and
`env.production` fail closed by construction — leave the flag out of them.
`tools/seed-dev.zsh` depends on `devToken` and therefore only works against
local dev (its default `BASE` is already `http://localhost:8787`).

Deployed envs sign in with the emailed link, or with **Sign in with Apple /
Google**.

## Sign in with Google

Google login reuses the calendar OAuth client (`GOOGLE_OAUTH_CLIENT_ID/SECRET`)
and adds the OpenID scopes, so **one consent both identifies the user and grants
calendar access**. On any Google sign-in we exchange the code for an id_token
(identity) *and* a refresh token, then auto-connect that Google account's
calendar as a user-owned `external_accounts` row (`kind='google'`) — the
"automatically connect Google Calendar when a user logs in with Google" flow.

Because it's a browser redirect flow, it works regardless of how the user
originally signed in: the connect-account **wizard** (and the "Login methods"
card on the **Me** tab) drive the same `?link=1` flow to let an Apple- or
magic-link-authenticated user link a Google Calendar (threading a `google`
identity onto their account when that Google login isn't already someone else's).

### Web redirect flow

Mirrors the Apple web flow, but Google uses `response_type=code` (a **GET**
redirect back, not a form-POST):

1. **`GET /auth/google/start`** — the browser navigates here (the "Continue with
   Google" button). The server mints a `state`, stores it in a short-lived
   signed cookie (`igt_google_oauth`, `SameSite=None; Secure; HttpOnly`), and
   302-redirects to Google's consent screen with `access_type=offline`,
   `prompt=consent` (both required to receive a refresh token), and the OpenID +
   `calendar.events` + `calendar.readonly` scopes (the latter needed for the
   "list a user's calendars" picker, `calendarList.list`). `?link=1` with a live
   session (the same-origin `igt_session` cookie rides along) records the
   current user id in the cookie so the callback threads Google onto them
   instead of starting a new session.
2. The user consents; Google redirects to **`GET /auth/google/callback`** (the
   registered redirect URI) with `?code=…&state=…`. The `SameSite=None` cookie
   rides along.
3. The callback checks `state` against the cookie (login-CSRF guard), exchanges
   the code for tokens over TLS (client-secret-authenticated, so the returned
   id_token is trusted without a JWKS check — same trust model as the exchange),
   reads `sub` + `email` from the id_token, finds/creates the user (or threads
   the identity in link mode), **auto-connects their Google Calendar** from the
   refresh token, issues a session, and 302-redirects to **`/app/#session=…`**
   (login) or **`/app/#connected=google`** (link/connect). Failures redirect to
   **`/app/#auth_error=…`**. A calendar-connect failure never blocks login — it's
   logged and the session still issues.

The redirect URI isn't its own config value — it's derived from **`PUBLIC_ORIGIN`**
as `<PUBLIC_ORIGIN>/api/auth/google/callback`. If `GOOGLE_OAUTH_CLIENT_ID`,
`GOOGLE_OAUTH_CLIENT_SECRET`, or `PUBLIC_ORIGIN` is unset, `/auth/google/start`
and `/auth/google/callback` return **501** (Google login disabled).

### What you need to configure

**Google Cloud Console** (APIs & Services → Credentials, same project as the
Web client below):
1. **Web application** client (created for both staging and production) — used
   for the web redirect flow *and* to redeem native's `serverAuthCode` (see
   below):
   - Add the **Authorized redirect URI** `<PUBLIC_ORIGIN>/api/auth/google/callback`
     (e.g. `https://app.staging.igt.fyi/api/auth/google/callback`).
2. **iOS** client, one per flavor (native login needs its own client — a Web
   client can't be used as the native `aud`):
   - `Create Credentials → OAuth client ID → iOS`, Bundle ID
     `com.kylebjordahl.igt.staging` (staging) / `com.kylebjordahl.igt` (prod).
   - No client secret — iOS clients are public. Note the **Client ID**
     (`…apps.googleusercontent.com`) and the **reversed client ID**
     (`com.googleusercontent.apps.…`, on the credential's detail page) for the
     Flutter config below.
3. Enable the **Google Calendar API** and add the `openid`, `email`, `profile`,
   `.../auth/calendar.events`, `.../auth/calendar.readonly`, and
   `.../auth/calendar.freebusy` scopes to the consent screen (shared by both
   client types — no per-client scope config). If the consent screen is still
   in "Testing" publish status, add your test Google accounts as test users.
4. On the consent screen's **branding** page, set the app links to the pages
   this Worker serves publicly (no session) on the site host, and list the
   apex domain (`igt.fyi`, verified in Google Search Console) as an authorized
   domain:
   - Application home page: `<SITE_ORIGIN>/` (`lib/home.ts`)
   - Privacy policy: `<SITE_ORIGIN>/legal/privacy`
   - Terms of service: `<SITE_ORIGIN>/legal/terms`

   Keep `kylebjordahl.com` listed and its redirect URIs registered while
   anything could still start a flow there.

   Their text is `apps/api/legal/*.md` (see `apps/api/legal/README.md`).
   Publishing the app out of "Testing" sends it through Google's verification,
   which reviews those pages.

**This API:**
```bash
cd apps/api
#   GOOGLE_OAUTH_CLIENT_ID  = <the Web client id>   (var in wrangler.jsonc per env)
pnpm wrangler secret put GOOGLE_OAUTH_CLIENT_SECRET --env staging
#   PUBLIC_ORIGIN           = https://app.staging.igt.fyi
#   → derived redirect URI to register in the Cloud Console:
#     https://app.staging.igt.fyi/api/auth/google/callback
#   GOOGLE_NATIVE_CLIENT_IDS = <this env's iOS client id AND its Web client id,
#     comma-separated>  (var in wrangler.jsonc per env — see the native app ids
#     table below). Both, because the two platforms mint against different
#     clients — see "Why two audiences" below.
```

**Flutter client:** `lib/state/auth.dart` wires every platform now:
- **Web** navigates to the redirect endpoints (`loginWithGoogle`,
  `connectGoogleCalendar`) as before.
- **Native (iOS and Android)** uses the `google_sign_in` package
  (`loginWithGoogleNative`/`linkWithGoogleNative`) to obtain an ID token — and,
  when `GOOGLE_SERVER_CLIENT_ID` (a `--dart-define`, set to the **Web** client
  id) is configured, a `serverAuthCode` too — and posts them to
  `POST /auth/google` / `POST /auth/link/google`. Requires `GIDClientID` +
  the reversed-client-id URL scheme in `ios/Runner/Info.plist` (wired via
  per-flavor xcconfig — see the placeholders in `ios/Flutter/{staging,prod}*.xcconfig`,
  fill in once the iOS OAuth clients above exist). CI (`.github/workflows/deploy.yml`'s
  `testflight` job) passes `GOOGLE_SERVER_CLIENT_ID` per environment automatically
  — it's the same (non-secret) value as that env's `GOOGLE_OAUTH_CLIENT_ID`, so
  there's no separate secret to provision.

  On **Android** there is no per-flavor client id to wire into the app at all:
  `serverClientId` is the whole configuration, and the Android OAuth clients
  registered in the Cloud Console (one per package name, carrying the signing
  fingerprints) are never referenced by the app or the Worker. No
  `google-services.json` is needed either — that file exists to supply the same
  `serverClientId` the `--dart-define` already provides.

### Why two audiences (`GOOGLE_NATIVE_CLIENT_IDS`)

The platforms disagree about what an id_token's `aud` is, and the list exists
to hold both:

| Platform | `aud` of the id_token | What the OAuth client is for |
| --- | --- | --- |
| iOS | that flavor's **iOS** client id | is itself the audience |
| Android | that env's **Web** client id (the `serverClientId`) | only registers package name + SHA-1 fingerprints; never an audience |

So each env lists its iOS client id **and** its Web client id — the latter
being the same string as that env's `GOOGLE_OAUTH_CLIENT_ID`. Dropping the Web
id breaks Android sign-in with a `401` that reads like a bad token rather than
a missing config entry; `test/auth-google-native.spec.ts` pins both cases.

**Android signing fingerprints.** Google trusts an Android app by package name
+ signing certificate, and a Cloud Console Android OAuth client holds exactly
**one** such pair — so every certificate that will ever produce a build needs
its *own* client, all sharing that package name: your local **debug** key, the
**Play App Signing** key, and the **upload** key if you sideload locally built
release APKs. The Play App Signing one is the easiest to miss and the one that
matters most — Play re-signs every artifact it distributes, so that is the
certificate a tester's device presents, and omitting it gives the classic
"works over USB, `ApiException: 10` from the internal track" failure. (A
package + SHA-1 pair must also be unique across *all* Cloud and Firebase
projects, so "an OAuth2 client already exists for this package name and SHA-1"
means it's registered somewhere else, not that you did it wrong.)

## Sign in with Apple

There are two client shapes, both landing on the same verifier + session model:

- **Native (iOS)** posts an identity token directly — `POST /auth/apple`.
- **Web** can't obtain a token in-page, so it uses Apple's browser **redirect**
  flow through a server-hosted **Return URL**: `/auth/apple/start` → Apple →
  `/auth/apple/callback` → back to the SPA. See "Web redirect flow" below.

### How token verification works
Whichever path supplies it, the Apple **identity token** (an RS256 JWT) is
verified by `apps/api/src/lib/apple.ts`:
1. fetches Apple's JWKS (`https://appleid.apple.com/auth/keys`), selects the key
   by the token's `kid`, and RS256-verifies the signature (WebCrypto);
2. checks `iss == https://appleid.apple.com`, `aud ∈ APPLE_CLIENT_IDS`, `exp`,
   and — when supplied (web flow) — the `nonce`;
3. maps the token's `sub` to an `identity(provider='apple')` → user → session.

If `APPLE_CLIENT_IDS` is unset `POST /auth/apple` returns **501** (Apple disabled).

### Web redirect flow (the Return URL)
The web client has no native Apple SDK, so it drives the OAuth redirect flow.
The **Return URL** — the value you asked about — is this API's own callback:

```
<PUBLIC_ORIGIN>/api/auth/apple/callback
```

(e.g. `https://app.staging.igt.fyi/api/auth/apple/callback`). Register
this exact URL on the web **Services ID**. It's derived from the `PUBLIC_ORIGIN`
env var (below) — you don't configure the Return URL separately. The flow:

1. **`GET /auth/apple/start`** — the browser navigates here (the "Continue with
   Apple" button). The server mints a `state` + `nonce`, stores them in a
   short-lived signed cookie (`igt_apple_oauth`, `SameSite=None; Secure; HttpOnly`),
   and 302-redirects to `https://appleid.apple.com/auth/authorize` with
   `client_id=<Services ID>`, `redirect_uri=<Return URL>` (derived as
   `<PUBLIC_ORIGIN>/api/auth/apple/callback`),
   `response_type=code id_token`, `response_mode=form_post`, `scope=name email`,
   and the `state`/`nonce`.
2. The user authenticates at Apple; Apple **form-POSTs** the `id_token` (+ echoed
   `state`) to **`POST /auth/apple/callback`** (the Return URL). The SameSite=None
   cookie rides along on this cross-site POST.
3. The callback checks `state` against the cookie (login-CSRF guard), verifies the
   `id_token` (incl. the round-tripped `nonce`), issues a session, and
   302-redirects the browser to **`/#session=<token>`** on `PUBLIC_ORIGIN`. The token is in the
   URL **fragment** (never sent to a server / logged); the Flutter SPA reads it on
   load (`lib/util/web_auth.dart`), stores it, and strips the fragment.
   Failures redirect to `/#auth_error=<code>` instead.

The Return URL isn't its own config value — it's derived from **`PUBLIC_ORIGIN`**
(the public scheme+host this deployment is served on) as
`<PUBLIC_ORIGIN>/api/auth/apple/callback`. If `APPLE_WEB_CLIENT_ID` or
`PUBLIC_ORIGIN` is unset, `/auth/apple/start` and `/auth/apple/callback` return
**501** (web flow disabled); native `/auth/apple` still works.

### What you need to configure

**Apple Developer (developer.apple.com):**
1. Enable the **Sign in with Apple** capability on your App ID (the iOS bundle
   id, e.g. `com.yourco.caretaker`).
2. For the **web** client, create a **Services ID** (e.g. `com.yourco.caretaker.web`).
   Under its Sign in with Apple config, register the **domain** and the **Return
   URL** `<PUBLIC_ORIGIN>/api/auth/apple/callback` (see "Web redirect flow" above).
   Web needs a verified domain + an associated private key.
3. The token's `aud` is the **bundle id** (native) or the **Services ID** (web).

**This API:** set `APPLE_CLIENT_IDS` to the allowed `aud`(s), comma-separated.
For web, also set `PUBLIC_ORIGIN` (the public origin — the Return URL is derived
from it) and the Services ID as `APPLE_WEB_CLIENT_ID` (plain per-env vars in
`wrangler.jsonc`; `APPLE_CLIENT_IDS` can be a var or a secret):
```bash
cd apps/api
echo "com.yourco.caretaker,com.yourco.caretaker.web" \
  | pnpm wrangler secret put APPLE_CLIENT_IDS --env staging
# Web redirect flow (edit these in wrangler.jsonc per env):
#   PUBLIC_ORIGIN       = https://app.staging.igt.fyi
#   APPLE_WEB_CLIENT_ID = com.yourco.caretaker.web   # must also be in APPLE_CLIENT_IDS
#   → derived Return URL to register at Apple:
#     https://app.staging.igt.fyi/api/auth/apple/callback
```

**Flutter client (not yet wired):**
1. Add the [`sign_in_with_apple`](https://pub.dev/packages/sign_in_with_apple)
   package and, in Xcode, add the **Sign in with Apple** capability/entitlement.
2. On the login screen:
   ```dart
   final cred = await SignInWithApple.getAppleIDCredential(
     scopes: [AppleIDAuthorizationScopes.email, AppleIDAuthorizationScopes.fullName],
     nonce: sha256Hex(rawNonce), // recommended — see below
   );
   // POST { identityToken: cred.identityToken } to /auth/apple → { sessionToken }
   ```
3. Store the returned `sessionToken` the same way the magic-link flow does.

### Native app IDs (flavors)
The native bundle id **is** the Apple `aud` for the native flow, and it differs
per environment so staging and prod installs can coexist and use separate Apple
configs. Android uses the same two identifiers as its `applicationId`, so one
device can hold both installs there too:

| Flavor | iOS bundle id (Apple native `aud`) | Android applicationId | Web Services ID |
| --- | --- | --- | --- |
| `staging` | `com.kylebjordahl.igt.staging` | `com.kylebjordahl.igt.staging` | `com.kylebjordahl.igt.web.staging` |
| `prod` | `com.kylebjordahl.igt` | `com.kylebjordahl.igt` | `com.kylebjordahl.igt.web` |

These are wired as Flutter **flavors** (`apps/mobile/ios/` — build configs +
`prod`/`staging` schemes, generated by [`flutter_flavorizr`](https://pub.dev/packages/flutter_flavorizr)
from the `flavorizr:` block in `pubspec.yaml`). Build a flavor with
`flutter build ipa --flavor staging` (or `prod`); regenerate native config after
editing flavors with `dart run flutter_flavorizr -p ios:xcconfig,ios:buildTargets,ios:schema`.
Android's half is the hand-written `productFlavors` block in
`apps/mobile/android/app/build.gradle.kts` — deliberately *not* generated from
the `flavorizr:` block, which stays iOS-only (its Android processors rewrite
`build.gradle` wholesale and would clobber the signing config and manifest
placeholders that live in the same file). Keep the two flavor names and the two
app ids in sync by hand.

Each env's `APPLE_CLIENT_IDS` lists that flavor's bundle id **and** its web
Services ID. (Web has no bundle id, and **Sign in with Apple is not offered on
Android** — the package needs an Apple Services ID plus a server callback that
302s to an `intent://` URL, neither of which exists, so the button is hidden
behind `appleSignInAvailable` in `lib/state/auth.dart`.)

### Nonce (replay protection)
The **web** flow already binds a `nonce`: `/auth/apple/start` mints it, round-trips
it through Apple, and `/auth/apple/callback` passes it to `verifyAppleIdentityToken`,
which asserts `payload.nonce == nonce`.

The **native** `POST /auth/apple` path does **not** yet — to harden it, have the
client generate a random nonce, send its SHA-256 to Apple
(`getAppleIDCredential(nonce: sha256(rawNonce))`), send the **raw** nonce to the
API alongside the token, add `nonce` to `AppleSignInInput`, and pass
`nonce: sha256(rawNonce)` into `verifyAppleIdentityToken`.

### Server-to-Server Notification Endpoint (Apple → us)
When you configure Sign in with Apple on the **primary App ID**, Apple offers a
**"Server-to-Server Notification Endpoint"** field. This is **not** part of the
login handshake and is **not** where the identity token is sent — it's a separate
HTTPS URL Apple calls, out of band, to tell us about **account-lifecycle changes
the user makes on Apple's side** (in iOS Settings → their Apple ID → *Apps Using
Apple ID*), long after they've signed in. It's configured once and covers **all**
sign-in surfaces (native and web) — despite living under the App ID it isn't
native-only.

Why it matters: without it, we never learn that a user revoked access or deleted
their Apple ID, so their `identities(provider='apple')` row and any relay email we
cached would silently go stale.

**How it works.** Apple sends an HTTP POST whose body is `{ "payload": "<JWS>" }`
— a JWT signed by Apple. We verify it against the same JWKS + issuer as the
identity token (with `aud ∈ APPLE_CLIENT_IDS`) and decode its `events` claim (a
JSON *string* nesting one event):

| `type` | Meaning | What we do |
| --- | --- | --- |
| `email-disabled` / `email-enabled` | User toggled forwarding of their private-relay address | Nothing today — no stored data depends on it (no-op) |
| `consent-revoked` | User revoked our app's access | Sign out: delete the Apple identity + all the user's sessions |
| `account-delete` | User deleted their Apple ID | Delete the user (FK-cascades identities + sessions) |

The endpoint returns `200` on any valid (or unknown-subject) event so Apple
doesn't retry; only signature/shape failures return 4xx. It's unauthenticated at
the transport level — trust comes from **verifying the JWS signature**, not the
caller.

**Status: implemented** at `POST /auth/apple/notifications`
(public `<PUBLIC_ORIGIN>/api/auth/apple/notifications`) — register that URL in the
App ID's Sign in with Apple config. Verification lives in
`verifyAppleNotificationToken` (`apps/api/src/lib/apple.ts`) and the account
mutations in `handleAppleAccountEvent` (`apps/api/src/services/auth.ts`). Requires
`APPLE_CLIENT_IDS` set (else 501).

## Google Calendar — OAuth (delivery / ingest target)

The Google Calendar delivery provider needs an OAuth token. A pasted access
token still works but expires in ~1h; the proper flow stores a **refresh token**
and exchanges it for a fresh access token at delivery time. (Signing in with
Google connects an account this same way automatically — see "Sign in with
Google" above; this section covers connecting a calendar directly — the
`ConnectAccountWizard`'s Google option, used to attach a calendar that isn't
necessarily the one behind the user's login.)

### Configure
1. In **Google Cloud Console** → APIs & Services → Credentials, create an
   **OAuth client ID** (Web application) — this can be the same Web client
   used by "Sign in with Google" above. Add your **redirect URI(s)**: the web
   client's own callback page, plus (for native) `<PUBLIC_ORIGIN>/api/auth/google/native-callback`
   — see "Native flow" below. Enable the **Google Calendar API**.
2. Set the client on the API:
   ```bash
   cd apps/api
   # ID can be a plain var (wrangler.jsonc) or a secret; secret for the secret:
   echo "<client-id>"     | pnpm wrangler secret put GOOGLE_OAUTH_CLIENT_ID --env staging
   echo "<client-secret>" | pnpm wrangler secret put GOOGLE_OAUTH_CLIENT_SECRET --env staging
   ```
   Unset ⇒ `POST /families/:id/google/authorize-url` returns 501 and the OAuth
   path is disabled (paste-token still works).

### Flow (web)
1. Client calls `POST /families/:id/google/authorize-url { redirectUri }` →
   consent URL (requests `access_type=offline` + `prompt=consent` so Google
   returns a refresh token).
2. The user approves; the client captures the `code` from the redirect and sends
   it on the target credential as `{ authCode, redirectUri }`.
3. The server exchanges the code for a **refresh token** (stored encrypted). At
   delivery, `GoogleCalendarProvider` gets a fresh access token via the
   server-held client secret. Re-authorizing on edit replaces the stored token.

> Note: `prompt=consent` is required to receive a refresh token; without it
> Google may return only an access token (the API responds `google_no_refresh_token`).

### Native flow (iOS and Android)

Google's **Web application** client type can only redirect to an `https://` URI
— it can't be pointed straight at a custom URL scheme, which is what a native
app needs to catch the result without a page to land on. So the native
`ConnectAccountWizard` (`connect_account_wizard.dart`'s `_connectGoogleNative`)
uses a small server-side bounce instead of a manual copy/paste:

1. The client passes `<PUBLIC_ORIGIN>/api/auth/google/native-callback` — a
   fixed, non-secret URL, no typing required — as `redirectUri` when calling
   `POST /families/:id/google/authorize-url`, then opens the returned consent
   URL via [`flutter_web_auth_2`](https://pub.dev/packages/flutter_web_auth_2)
   (`ASWebAuthenticationSession` on iOS, a Chrome Custom Tab on Android).
2. The user approves; Google redirects to `GET /auth/google/native-callback`
   (`apps/api/src/routes/auth.ts`), which 302s the untouched `code`/`state`
   query string on to `<GOOGLE_NATIVE_OAUTH_CALLBACK_SCHEME>://google-oauth-callback`.
   The custom-scheme redirect is intercepted on-device — by
   `ASWebAuthenticationSession` on iOS, by `flutter_web_auth_2`'s
   `CallbackActivity` on Android — and handed back to the caller. The browser
   sheet closes automatically: no app switch, no copy/paste. The Worker side is
   identical for both platforms; only the interception differs.
3. The client parses `code` from that callback URL and posts it (`{ authCode,
   redirectUri }`, same `redirectUri` as step 1) to `POST /accounts` as normal —
   from here on it's the same code-exchange-for-a-refresh-token flow as web.

**What you need to configure:**
- **Google Cloud Console**: add `<PUBLIC_ORIGIN>/api/auth/google/native-callback`
  as an additional **Authorized redirect URI** on the Web client, for both
  staging and production (alongside the Sign-in-with-Google callback already
  registered there). The app builds this URI from its compiled-in
  `API_BASE_URL`, so builds from before the move to `igt.fyi` still send
  `https://igt.kylebjordahl.com/api/auth/google/native-callback` (staging:
  `https://staging.igt.kylebjordahl.com/…`). Keep those registered, next to the
  `app.igt.fyi` ones, for as long as such builds are in use.
- **This API**: set `GOOGLE_NATIVE_OAUTH_CALLBACK_SCHEME` per env (a plain var
  in `wrangler.jsonc`) to the custom scheme registered in that flavor's
  `Info.plist`/xcconfig and Android manifest (see below). Unset ⇒
  `/auth/google/native-callback`
  returns 501 and the wizard falls back to being unusable on native until it's
  set — there's no manual-paste fallback UI anymore, since the whole point was
  removing it.
- **Flutter client**, per flavor, in three places that must agree:
  - **iOS** — `GOOGLE_OAUTH_CALLBACK_SCHEME` in
    `ios/Flutter/{staging,prod}*.xcconfig`, registered as a second
    `CFBundleURLTypes` entry in `ios/Runner/Info.plist` (alongside
    `google_sign_in`'s own reversed-client-id scheme).
  - **Android** — the `oauthCallbackScheme` manifest placeholder in each
    `productFlavors` block (`android/app/build.gradle.kts`), consumed by the
    `com.linusu.flutter_web_auth_2.CallbackActivity` intent filter in
    `android/app/src/main/AndroidManifest.xml`.
  - **Dart** — `lib/env.dart`'s `googleOAuthCallbackScheme`, keyed off
    `APP_ENV` rather than a separate dart-define.

  Keep all of those plus `wrangler.jsonc` in sync per flavor. A mismatch has no
  error path: the Worker redirects to a scheme nothing is listening for, and
  the user is left on a blank browser sheet.

## Ops access

The cross-tenant `/ops` dashboard has no password. `middleware/ops-auth.ts`
accepts exactly two kinds of caller:

- **Humans**: an ordinary app session, from the `igt_session` cookie (the web
  app is same-origin, so the dashboard's `fetch` calls carry it) or
  `Authorization: Bearer <session token>`, resolved by the same
  `getUserBySessionToken` as `authMiddleware`. The user's `users.id` must be in
  the non-secret var `OPS_OPERATOR_USER_IDS` (comma-separated; empty ⇒ no human
  access). No credentials ⇒ 401; signed in but not listed ⇒ 403. A browser
  opening `/ops/` (Accept: text/html) gets a short page linking to the app
  instead of a prompt.
- **CI probes**: a GitHub OIDC bearer (next section).

A bearer is routed by shape: three dot-separated base64url segments ⇒ OIDC
only; anything else (session tokens are hex, `randomToken`) ⇒ session only.
Neither path falls back to the other, and when a bearer is present the cookie
is ignored. Owner setup: `docs/DEPLOYMENT.md` (OPS_OPERATOR_USER_IDS).

## Probe auth (GitHub Actions OIDC)

CI probes (the post-deploy smoke suite, the production health check, the
canary gate) authenticate with a short-lived **GitHub Actions OIDC token**
instead of a shared secret. No private key or password for this exists
anywhere; the Worker holds only a non-secret trust policy.

The workflow requests a token with `permissions: id-token: write` and the
audience `igt-smoke-<env>`. The Worker (`lib/github-oidc.ts`) accepts it in
two places, and nowhere else:

1. `Authorization: Bearer <jwt>` on `/ops/*`, as an alternative to an operator
   session (see "Ops access" below; `middleware/ops-auth.ts`). A JWT-shaped
   Bearer that fails verification never falls back to the session path.
2. `POST /api/auth/smoke-session` (Bearer jwt) returns an ordinary session for
   the single user in `SMOKE_USER_ID`, valid 15 minutes. `SMOKE_USER_ID` empty
   => 404. Any verification failure => a bare `401 {"error":"unauthorized"}`;
   the reason is logged, never returned. Each call logs one JSON line
   (`event: "smoke_session"`, `outcome: "issued" | "denied"`).

### What is verified

RS256 only (any other `alg`, including `none` and `HS*`, is rejected before a
key is looked up). The signing key is picked by `kid` from
`https://token.actions.githubusercontent.com/.well-known/jwks`, cached in
memory and the Cache API for 1 hour. An unknown `kid` refetches the JWKS, but
network fetches are throttled to one per minute per isolate. Then, all of:

| Claim | Must equal (var) |
|---|---|
| `iss` | `https://token.actions.githubusercontent.com` |
| `aud` | `GITHUB_OIDC_AUDIENCE` (`igt-smoke-staging` / `igt-smoke-production`) |
| `exp`, `iat`, `nbf` | present/valid, 60 s clock skew |
| `repository_id` | `GITHUB_OIDC_REPOSITORY_ID` (`1283609185`; the id, not the name, so a renamed or recreated repo can't inherit trust) |
| `environment` | `GITHUB_OIDC_ENVIRONMENT` (`smoke-staging` / `smoke-production`: dedicated, reviewer-free GitHub Environments used only by probe jobs) |
| `job_workflow_ref` | one of `GITHUB_OIDC_WORKFLOW_REFS` |

All four `GITHUB_OIDC_*` vars must be non-empty or OIDC auth is **disabled**
(fail closed); so is an empty `GITHUB_OIDC_WORKFLOW_REFS` after malformed
entries are dropped.

### The `job_workflow_ref` rule

`job_workflow_ref` is `owner/repo/.github/workflows/<file>@<ref>` and names
the workflow file that *contains the running job*. For a reusable workflow
that is the **called** file, not the caller, and `<ref>` is the ref that file
was loaded at: `refs/heads/main` for branch-triggered runs, `refs/tags/v1.2.3`
for a production deploy triggered by a release tag.

`GITHUB_OIDC_WORKFLOW_REFS` is a comma-separated list of entries in exactly
that shape. Matching is exact string equality, except that an entry may end in
a single `*` **in the ref part only**, meaning a prefix match (`...@refs/tags/v*`).
An entry with a `*` anywhere else (or no `@ref`) is ignored, so a typo narrows
trust rather than widening it. Policy is least-privilege per environment,
matching how the workflows actually run:

- **staging**: `deploy.yml@refs/heads/main` and `deploy-staging.yml@refs/heads/main`
  (the staging deploy runs from `deploy-staging.yml` on main and calls
  `deploy.yml`). Nothing else: no tags, no production workflows.
- **production**: `deploy.yml@refs/tags/v*` and `deploy-production.yml@refs/tags/v*`
  (a release deploy runs from a release tag), plus `prod-check.yml@refs/heads/main`
  (the scheduled check) and `prod-check.yml@refs/tags/v*` (the check called by
  the production deploy). The deploy workflows are not trusted from main, and
  `deploy-staging.yml` is not trusted at all.

If a new workflow needs probe access, add its file and ref here.

### Threat model

- **A fork or another repo**: fails `repository_id` and the repo path inside
  `job_workflow_ref`.
- **A pull request or other branch in this repo**: its `job_workflow_ref`
  carries a different ref, and `environment` requires a job that was allowed to
  enter the protected GitHub Environment. Run the probe jobs only in that
  Environment (`smoke-staging` / `smoke-production`), and keep its deployment
  rules limited to `main` (plus `v*` tags for `smoke-production`).
- **A stolen token**: it is only valid for the audience of one env (a staging
  token is useless on production), for minutes, and grants only what the two
  endpoints above allow. Smoke-session authority is one synthetic account;
  keep that account low-value (a throwaway family with no real calendar
  credentials).
- **Anyone with write access to the repo** can push a `v*` tag or edit
  `main`, and so can run an allowed workflow. OIDC doesn't change that trust
  boundary; the Environment's protection rules are the control on it.
- **Forged or downgraded tokens** (`alg: none`, HS256 with the public key as
  secret, unknown `kid`): rejected by the RS256-only check and the JWKS
  lookup. An attacker spamming unknown `kid`s cannot cause more than one JWKS
  fetch a minute per isolate.
- **JWKS outage**: fails closed. Already-cached keys keep working for up to an
  hour.

### Rotating trust

- **GitHub rotates its signing keys**: nothing to do; keys are selected by
  `kid` and refetched when an unknown one appears.
- **Change which workflows/refs are trusted**: edit
  `GITHUB_OIDC_WORKFLOW_REFS` in `apps/api/wrangler.jsonc` and deploy.
- **Revoke probe access immediately**: set `SMOKE_USER_ID` to `""` (disables
  the session endpoint) and/or blank any `GITHUB_OIDC_*` var (disables OIDC
  everywhere), then deploy. Sessions already minted expire within 15 minutes;
  delete the smoke user's `sessions` rows to cut them sooner.
- **Rename/recreate the repo**: update `GITHUB_OIDC_REPOSITORY_ID` and the
  repo path in the workflow refs.

## Onboarding a caretaker
Add caretakers with the **invite/share-link** flow (see the Family tab): an
admin creates the member, then shares a link, and the invitee signs in (Apple,
Google or an emailed magic link) and is linked to
that member — the second-caretaker join flow (`JoinFlow`) then walks them
through connecting one calendar. See the `/invites` endpoints.

### Invite deep link

`POST /families/:familyId/members/:memberId/invite` returns
`{ id, token, expiresAt, url }`. When `PUBLIC_ORIGIN` is set, `url` is a
shareable deep link:

```
<PUBLIC_ORIGIN>/app/#invite=<token>
```

The token rides in the URL **fragment**, not a query param — fragments never
leave the browser (no `Referer` header on outbound links from the landing
page, never logged server-side), unlike `?invite=`.

One URL serves both surfaces:

- **Web** — the Flutter web client reads `#invite=` (or, for back-compat,
  `?invite=`) from the launch URL and renders the join flow
  (`onboarding/onboarding_entry.dart`).
- **iOS** — the same URL is a **Universal Link**: with the app installed,
  tapping it opens the app straight into the join flow (`app_links` captures the
  link and seeds `activeInviteTokenProvider` in `main.dart`); without the app,
  it falls back to the web flow above.

The invitee never pastes a code. The manual **Redeem invite code** path (Me tab)
stays as a fallback — the URL still contains the raw token.

Without `PUBLIC_ORIGIN` (local dev / tests), `url` is `null` and the client
shows the bare token with the paste-the-code instructions.

Like `sessions`/`auth_tokens`, only a SHA-256 hash of the token is persisted
(`invites.tokenHash`) — the raw value is returned once, at creation, and never
stored. Invites expire after **48 hours** (`INVITE_TTL_MS`,
`services/invites.ts`) — short enough that a stale link stops being a usable
credential quickly, since the flow is normally completed within minutes. An
admin can see and cancel outstanding invites via `GET
/families/:familyId/invites` and `DELETE /families/:familyId/invites/:id`
(soft-delete: sets `status = 'revoked'`, so the row — and audit trail —
survives).

### iOS Universal Links setup

The Worker serves the association file at
`/.well-known/apple-app-site-association` (apex path, **not** under `/api`),
built from the `APPLE_APP_ID_PREFIX` env var — a comma-separated list of
`<TeamID>.<bundleId>` (list staging + production bundle ids). Empty ⇒ the
endpoint 404s and Universal Links are off (web fallback still works), mirroring
how empty `APPLE_CLIENT_IDS` disables Apple login.

```jsonc
// wrangler.jsonc, per env
"APPLE_APP_ID_PREFIX": "ABCDE12345.com.kylebjordahl.igt.staging"
```

The iOS app declares the domains in `ios/Runner/Runner.entitlements`
(`com.apple.developer.associated-domains` → `applinks:<host>`).

**Manual steps you own (Apple side):**

1. Set `APPLE_APP_ID_PREFIX` per env (your 10-char Apple **Team ID** +
   bundle id). Verify it's live:
   `curl https://app.staging.igt.fyi/.well-known/apple-app-site-association`.
2. Enable the **Associated Domains** capability on each App ID in the Apple
   Developer portal, and regenerate provisioning profiles so the entitlement
   ships in the build.
3. The native leg can only be verified on a **real device / TestFlight**
   against a deployed env (the Simulator + AASA don't cooperate) — tap the
   invite link from Messages and confirm the app opens into the join flow.
