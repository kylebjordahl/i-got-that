import type { familyMembers } from "@igt/db";
import type { SessionUser } from "./services/auth.js";
import type { DeliveryJob } from "./services/mirror.js";

/** Worker bindings (kept in sync with wrangler.jsonc + Terraform). */
export interface Bindings {
    DB: D1Database;
    ENVIRONMENT: string;
    /**
     * Public-facing origin this deployment is served on (scheme + host, no path),
     * e.g. `https://app.igt.fyi`. This is the app host: it serves the API under
     * `/api` and the web client at the root. Used to build absolute URLs the
     * outside world sees — notably the OAuth return URLs and emailed links.
     * Unset (local dev / tests) ⇒ features that need an absolute public URL are
     * off, and every host is treated as the app host (see index.ts#hostRole).
     */
    PUBLIC_ORIGIN?: string;
    /**
     * Origin of the public marketing site (scheme + host), e.g.
     * `https://www.igt.fyi`: the homepage and the `/legal/*` pages. The same
     * Worker serves it, routing on the request's host. Any other host routed to
     * the Worker (the legacy `igt.kylebjordahl.com`, the `igt.fyi` apex) keeps
     * serving `/api` for old app builds and redirects everything else here or to
     * PUBLIC_ORIGIN. Unset ⇒ the app host serves the legal pages itself.
     */
    SITE_ORIGIN?: string;
    /**
     * The original, unversioned key-encryption key — base64 of 32 random bytes.
     * Superseded by `KEK_V<n>` below, and read now only as the **version-1
     * fallback**: secrets written before that split are stamped
     * `key_version = 1` and wrapped with this value, so an env that has `KEK`
     * but no `KEK_V1` keeps working (see `lib/secrets.ts#buildKekKeySet`).
     *
     * Deliberately not removed. Worker secrets are write-only — nobody can read
     * `KEK`'s value back out of Cloudflare to re-set it as `KEK_V1` — so for a
     * deployment that predates the split, this binding is the *only* thing that
     * can still decrypt its stored credentials. Dropping it, or deleting the
     * secret, orphans every credential in that env permanently.
     */
    KEK?: string;
    /**
     * Versioned key-encryption keys for envelope-encrypted secrets
     * (`lib/secrets.ts`) — each `KEK_V<n>` is base64 of 32 random bytes, set
     * via `wrangler secret put KEK_V<n> [--env <env>]`. Every deployed env needs
     * the current version's key (or, for version 1, the legacy `KEK` above):
     * without it nothing can decrypt a stored credential, so connecting an
     * account fails (503) and every feed and mirror skips. `GET /health` reports
     * which of the two is in play as `config.secretsKek` (`ok` vs `legacy`).
     *
     * Add a `KEK_V<n>` field here (and set the matching secret) for each new
     * version as you rotate — `lib/secrets.ts#buildKekKeySet` looks versions up
     * by name, so no other code changes with each rotation. See
     * `docs/DEPLOYMENT.md` § KEK rotation.
     */
    KEK_V1?: string;
    /**
     * Which `KEK_V<n>` new secrets are encrypted with (`encryptSecret` stamps
     * `secrets.keyVersion` from this). Unset ⇒ version 1, matching today's
     * single-key deployments. Existing rows keep decrypting with whichever
     * version they were stamped with, as long as that `KEK_V<n>` stays
     * configured — bump this only after the new `KEK_V<n>` secret is set, then
     * run `tools/rotate-kek.ts` to re-encrypt rows still on the old version.
     */
    KEK_CURRENT_VERSION?: string;
    /**
     * base64 of 32 random bytes; the HMAC signing secret for the short-lived
     * Apple/Google OAuth `state` cookies (`routes/auth.ts`). Deliberately
     * distinct from the `KEK_V<n>` keys — signing the state cookie and wrapping
     * stored credentials are unrelated cryptographic purposes with different
     * rotation profiles, and the state cookie carries the link-mode session
     * reference used to graft an OAuth identity onto an account, so a shared
     * or predictable key would be a real account-takeover path. Unset ⇒ the
     * Apple/Google web start/callback routes fail closed with 501 rather than
     * falling back to any constant. Set via `wrangler secret put
     * COOKIE_SIGNING_KEY` per env; see docs/DEPLOYMENT.md.
     */
    COOKIE_SIGNING_KEY?: string;
    /**
     * Escape hatch for the outbound-URL (SSRF) policy in
     * `lib/outbound-url.ts`: comma-separated `host` or `host:port` entries that
     * user-supplied feed / CalDAV URLs may target even though the default
     * policy would reject them (a self-hosted CalDAV server on an odd port, a
     * local ICS fixture during development). Unset ⇒ public hosts on 80/443 only.
     */
    OUTBOUND_ALLOWED_HOSTS?: string;
    /** ORGANIZER email used on outbound iMIP invites (must be on the sending domain). */
    ORGANIZER_EMAIL?: string;
    /**
     * Return the raw magic-link token in the `POST /auth/magic-link/request`
     * response (`devToken`) so dev + tests can complete the login flow without a
     * mailbox. **Local development and tests ONLY** — anyone who can reach the
     * endpoint could then log in as any email address. Set to the string `'true'`
     * in the top-level `vars` of `wrangler.jsonc`; named envs don't inherit
     * top-level vars, so `staging`/`production` fail closed by construction.
     */
    ALLOW_DEV_TOKENS?: string;
    /** Cloudflare Email Service `send_email` binding (outbound iMIP). */
    EMAIL?: SendEmail;
    /**
     * Cloudflare Queue for durable, retry-backed calendar delivery. Bound in
     * deployed envs; unset locally/in tests (reconciles run inline instead).
     */
    DELIVERY_QUEUE?: Queue<DeliveryJob>;
    /**
     * Static-assets binding serving the Flutter web client at the app host's root. Present
     * only in deployed envs that host the web client on the same origin.
     */
    ASSETS?: Fetcher;
    /**
     * Comma-separated allowed Apple `aud` values for Sign in with Apple — your
     * iOS bundle id and/or web Services ID. Unset ⇒ Apple login disabled.
     */
    APPLE_CLIENT_IDS?: string;
    /**
     * The web **Services ID** used as `client_id` when redirecting to Apple's
     * authorize endpoint (the browser "Sign in with Apple" flow). Must also be
     * listed in APPLE_CLIENT_IDS. Unset (or PUBLIC_ORIGIN unset) ⇒ the web
     * redirect flow is disabled. The Return URL Apple form-POSTs back to is
     * derived from PUBLIC_ORIGIN: `<PUBLIC_ORIGIN>/api/auth/apple/callback`.
     */
    APPLE_WEB_CLIENT_ID?: string;
    /** Google OAuth client for the Calendar provider. Unset ⇒ Google OAuth off. */
    GOOGLE_OAUTH_CLIENT_ID?: string;
    GOOGLE_OAUTH_CLIENT_SECRET?: string;
    /**
     * Comma-separated allowed Google `aud` values for native Sign in with
     * Google. Unset ⇒ native Google login disabled (web flow is unaffected).
     *
     * The two platforms put *different* values here, which is the whole reason
     * this is a list:
     * - **iOS** mints the id_token against the flavor's own iOS OAuth client,
     *   so the `aud` is that client's id.
     * - **Android** has no such thing. Its client exists only so Google will
     *   trust the package name + signing fingerprint; the id_token's `aud` is
     *   the **Web** client id passed to `google_sign_in` as `serverClientId`
     *   — i.e. the same value as GOOGLE_OAUTH_CLIENT_ID for this env.
     *
     * So each env lists its iOS client id *and* its Web client id. Dropping the
     * Web one silently breaks Android sign-in with a 401 that looks like a
     * token problem rather than a config one.
     */
    GOOGLE_NATIVE_CLIENT_IDS?: string;
    /**
     * Custom URL scheme the native "connect a Google Calendar" wizard
     * (`accounts.ts`'s `/google/authorize-url` + the plain OAuth code-exchange
     * flow, distinct from Sign in with Google) registers in `Info.plist`.
     * Google's Web-application client type can't redirect straight to a
     * custom scheme, so `GET /auth/google/native-callback` is registered in
     * the Cloud Console as an ordinary HTTPS redirect URI instead, and just
     * 302s the `code`/`state` on to `<scheme>://google-oauth-callback`. Both
     * native platforms intercept that on-device — iOS via
     * `ASWebAuthenticationSession`, Android via `flutter_web_auth_2`'s
     * `CallbackActivity` (registered for this same scheme through a per-flavor
     * Gradle manifest placeholder). One scheme per env serves both.
     * Unset ⇒ that route 501s (the wizard still works via manual copy/paste).
     */
    GOOGLE_NATIVE_OAUTH_CALLBACK_SCHEME?: string;
    /**
     * Contents of the Apple `.p8` APNs auth key (the whole PEM, BEGIN/END lines
     * included), set via `wrangler secret put APNS_KEY_P8 [--env <env>]`. One
     * key signs for every bundle id and both APNs environments. Together with
     * APNS_KEY_ID + APNS_TEAM_ID this is what switches `lib/apns.ts` from the
     * capture-only `DevPusher` to real sends — any of the three missing and
     * digests are logged rather than pushed. See docs/DEPLOYMENT.md § Push
     * notifications.
     */
    APNS_KEY_P8?: string;
    /** The APNs auth key's 10-character Key ID (from the key's filename). */
    APNS_KEY_ID?: string;
    /** Apple Developer Team ID that owns the APNs key and the App IDs. */
    APNS_TEAM_ID?: string;
    /**
     * Comma-separated Apple App ID prefixes (`<TeamID>.<bundleId>`) for iOS
     * Universal Links, served in the apple-app-site-association file at
     * `/.well-known/apple-app-site-association`. List every bundle id that
     * should open invite links (e.g. staging + production). Unset/empty ⇒ the
     * AASA endpoint 404s and Universal Links are disabled (web fallback still
     * works).
     */
    APPLE_APP_ID_PREFIX?: string;
    /**
     * Shared password for the cross-tenant `/ops` dashboard (HTTP Basic,
     * username ignored — see `middleware/ops-auth.ts`). Unset ⇒ the
     * dashboard 401s unconditionally (fails closed). Set via `wrangler
     * secret put OPS_DASHBOARD_PASSWORD [--env <env>]` in deployed envs.
     */
    OPS_DASHBOARD_PASSWORD?: string;
    /**
     * Workers Analytics Engine dataset that `middleware/telemetry.ts` writes one
     * point per API request to. Bound in staging + production only; unbound
     * locally and in tests, where telemetry is a no-op.
     */
    ANALYTICS?: AnalyticsEngineDataset;
    /**
     * Name of the dataset bound as `ANALYTICS`, for the read-side SQL queries
     * (a Worker can't read its own binding's name back). Keep in sync with the
     * `analytics_engine_datasets` entry in `wrangler.jsonc`.
     */
    OPS_ANALYTICS_DATASET?: string;
    /**
     * Version metadata binding (`version_metadata` in `wrangler.jsonc`): the id
     * of the Worker version serving this request. Bound in staging + production
     * only; unbound locally and in tests, where the version reads as `unknown`.
     */
    CF_VERSION_METADATA?: WorkerVersionMetadata;
    /** Cloudflare account id — the SQL API path needs it. Set per env (`wrangler secret put`). */
    CF_ACCOUNT_ID?: string;
    /**
     * API token with Account › Account Analytics › Read, used only to query the
     * dataset for the `/ops` traffic charts. Any of the three read-side values
     * unset ⇒ `GET /ops/requests` reports `configured: false`.
     */
    CF_ANALYTICS_API_TOKEN?: string;
    /**
     * GitHub Actions OIDC trust policy for CI probes (`lib/github-oidc.ts`,
     * docs/AUTH.md § Probe auth). Non-secret. The four GITHUB_OIDC_* vars must
     * ALL be set or OIDC auth is disabled (fails closed).
     * `GITHUB_OIDC_AUDIENCE`: the `aud` the workflow requests (`igt-smoke-<env>`).
     */
    GITHUB_OIDC_AUDIENCE?: string;
    /** Numeric `repository_id` of the one repo allowed to mint tokens (compared as a string). */
    GITHUB_OIDC_REPOSITORY_ID?: string;
    /**
     * Comma-separated allowed `job_workflow_ref` values:
     * `owner/repo/.github/workflows/<file>@<ref>`, where `<ref>` may end in a
     * single `*` (e.g. `refs/tags/v*`).
     */
    GITHUB_OIDC_WORKFLOW_REFS?: string;
    /** Required value of the `environment` claim (the GitHub Environment the job ran in). */
    GITHUB_OIDC_ENVIRONMENT?: string;
    /**
     * `users.id` of the synthetic smoke account `POST /api/auth/smoke-session`
     * may mint a 15-minute session for. Empty/unset => that route 404s.
     */
    SMOKE_USER_ID?: string;
}

/** Per-request context set by middleware. */
export interface Variables {
    user: SessionUser;
    member: typeof familyMembers.$inferSelect;
}

export type HonoEnv = { Bindings: Bindings; Variables: Variables };
