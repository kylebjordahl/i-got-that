import { eq, getDb, users } from '@igt/db';
import {
  AppleSignInInput,
  GoogleSignInInput,
  MagicLinkRequestInput,
  MagicLinkVerifyInput,
} from '@igt/domain';
import { Hono } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import type { HonoEnv } from '../env.js';
import { verifyAppleIdentityToken, verifyAppleNotificationToken } from '../lib/apple.js';
import { randomToken, sha256hex } from '../lib/crypto.js';
import { connectGoogleAccount, GoogleAccountMismatchError } from '../lib/google-account.js';
import { bearerToken, githubOidcConfig, verifyGithubOidcToken } from '../lib/github-oidc.js';
import { verifyGoogleIdentityToken } from '../lib/google-identity.js';
import { buildKekKeySet } from '../lib/secrets.js';
import {
  buildGoogleAuthorizeUrl,
  decodeGoogleIdToken,
  exchangeGoogleCode,
  googleOAuthConfigured,
  missingGoogleScopes,
  revokeGoogleToken,
} from '../lib/google-oauth.js';
import { emailEnabled } from '../lib/email.js';
import { appLinkBase } from '../lib/hosts.js';
import { getMailer } from '../lib/mailer.js';
import { clearSessionCookie, sessionToken, setSessionCookie } from '../lib/session-cookie.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  type AccountCleanupOptions,
  accountDeletionBlocked,
  createSession,
  deleteSession,
  deleteUserAccount,
  findOrCreateUserByApple,
  findOrCreateUserByGoogle,
  getUserBySessionToken,
  handleAppleAccountEvent,
  linkAppleIdentity,
  linkGoogleIdentity,
  linkMagicLinkIdentity,
  listIdentities,
  MagicLinkCapExceededError,
  recordAppleNotificationOnce,
  requestMagicLink,
  unlinkIdentity,
  verifyMagicLink,
} from '../services/auth.js';
import { planAccountFamilies } from '../services/families.js';

export const authRoutes = new Hono<HonoEnv>();

/** Short-lived cookie carrying the `state.nonce` we minted for an Apple flow. */
const APPLE_OAUTH_COOKIE = 'igt_apple_oauth';
const APPLE_OAUTH_TTL_S = 10 * 60; // 10 minutes to complete the round-trip
const APPLE_AUTHORIZE_URL = 'https://appleid.apple.com/auth/authorize';
/** Public path Apple form-POSTs the identity token to (behind the `/api` prefix). */
const APPLE_CALLBACK_PATH = '/api/auth/apple/callback';

/** Short-lived cookie carrying the `state` + link-user we minted for a Google flow. */
const GOOGLE_OAUTH_COOKIE = 'igt_google_oauth';
const GOOGLE_OAUTH_TTL_S = 10 * 60; // 10 minutes to complete the round-trip

/** A row id (`crypto.randomUUID()`), the only thing accepted as `?account=`. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Public path Google redirects the auth code back to (behind the `/api` prefix). */
const GOOGLE_CALLBACK_PATH = '/api/auth/google/callback';

authRoutes.post('/magic-link/request', async (c) => {
  const parsed = MagicLinkRequestInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'invalid', issues: parsed.error.issues }, 400);
  }

  // With no way to mail the link (and no dev token to hand back instead), a
  // request would claim "sent" and deliver nothing. Say so instead.
  if (!emailEnabled(c.env) && c.env.ALLOW_DEV_TOKENS !== 'true') {
    return c.json({ error: 'email_disabled' }, 503);
  }

  let rawToken: string;
  try {
    rawToken = await requestMagicLink(
      getDb(c.env.DB),
      parsed.data.email,
      parsed.data.purpose,
    );
  } catch (err) {
    if (err instanceof MagicLinkCapExceededError) {
      return c.json({ error: 'too_many_requests' }, 429);
    }
    throw err;
  }
  await getMailer(c.env, appLinkBase(c.env, c.req.url)).sendMagicLink({
    to: parsed.data.email,
    token: rawToken,
    purpose: parsed.data.purpose,
  });

  // Explicit opt-in binding, defaulting to off: returning the raw token is
  // unauthenticated login-as-anyone, so it's for local dev + tests only. Named
  // wrangler envs don't inherit top-level vars, so deployed envs fail closed
  // unless someone deliberately sets ALLOW_DEV_TOKENS there.
  const devToken = c.env.ALLOW_DEV_TOKENS === 'true' ? rawToken : undefined;
  return c.json({ sent: true, ...(devToken ? { devToken } : {}) });
});

/** Allowed Apple `aud` values (bundle id / Services ID), from APPLE_CLIENT_IDS. */
function appleAudience(env: HonoEnv['Bindings']): string[] {
  return (env.APPLE_CLIENT_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Allowed native Google `aud` values, from GOOGLE_NATIVE_CLIENT_IDS — each
 * env's iOS OAuth client id *and* its Web client id, because Android's
 * id_token is minted against the Web client (see env.ts).
 */
function googleNativeAudience(env: HonoEnv['Bindings']): string[] {
  return (env.GOOGLE_NATIVE_CLIENT_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Redeem a native `serverAuthCode` for a refresh token and auto-connect the
 * user's Google Calendar, mirroring the web redirect flow's behavior. A
 * missing code, unconfigured Calendar OAuth, or a failed exchange is a no-op
 * — calendar-connect never blocks the native login/link itself.
 */
async function autoConnectGoogleCalendarNative(
  env: HonoEnv['Bindings'],
  db: ReturnType<typeof getDb>,
  opts: { userId: string; serverAuthCode?: string; email?: string },
): Promise<void> {
  const keys = buildKekKeySet(env);
  if (!opts.serverAuthCode || !keys || !googleOAuthConfigured(env)) return;
  try {
    const tokens = await exchangeGoogleCode(env, { code: opts.serverAuthCode });
    // A sign-in that granted less calendar access than we need must not
    // replace the token of an account it matches by email (see
    // missingGoogleScopes); the sign-in itself still goes ahead.
    const missingScopes = missingGoogleScopes(tokens);
    if (missingScopes.length > 0) {
      console.warn(`google calendar auto-connect (native) skipped: missing ${missingScopes.join(' ')}`);
      return;
    }
    if (tokens.refreshToken) {
      await connectGoogleAccount(db, keys, {
        userId: opts.userId,
        refreshToken: tokens.refreshToken,
        email: opts.email,
      });
    }
  } catch (err) {
    console.error('google calendar auto-connect (native) failed', err);
  }
}

/**
 * Config for the web redirect flow, derived from PUBLIC_ORIGIN + the Services ID.
 * Null when any of those — including the dedicated `COOKIE_SIGNING_KEY` — is
 * unset (⇒ the web routes report 501; **never** fall back to a constant signing
 * secret). `redirectUri` is the Apple Return URL (must be registered on the
 * Services ID); `appBase` is where we send the browser back with the session.
 */
function appleWebConfig(
  env: HonoEnv['Bindings'],
): { clientId: string; redirectUri: string; appBase: URL; cookieSigningKey: string } | null {
  if (!env.APPLE_WEB_CLIENT_ID || !env.PUBLIC_ORIGIN || !env.COOKIE_SIGNING_KEY) return null;
  return {
    clientId: env.APPLE_WEB_CLIENT_ID,
    redirectUri: new URL(APPLE_CALLBACK_PATH, env.PUBLIC_ORIGIN).toString(),
    appBase: new URL('/', env.PUBLIC_ORIGIN),
    cookieSigningKey: env.COOKIE_SIGNING_KEY,
  };
}

/**
 * Config for the Google login / connect redirect flow, derived from the OAuth
 * client credentials + PUBLIC_ORIGIN. Null when Google OAuth is unconfigured,
 * PUBLIC_ORIGIN is unset, or `COOKIE_SIGNING_KEY` is unset (⇒ the routes report
 * 501; **never** fall back to a constant signing secret). `redirectUri` is the
 * Google Authorized redirect URI (register it in the Cloud Console); `appBase`
 * is where we send the browser back with the session / connect result.
 */
function googleWebConfig(
  env: HonoEnv['Bindings'],
): { redirectUri: string; appBase: URL; cookieSigningKey: string } | null {
  if (!googleOAuthConfigured(env) || !env.PUBLIC_ORIGIN || !env.COOKIE_SIGNING_KEY) return null;
  return {
    redirectUri: new URL(GOOGLE_CALLBACK_PATH, env.PUBLIC_ORIGIN).toString(),
    appBase: new URL('/', env.PUBLIC_ORIGIN),
    cookieSigningKey: env.COOKIE_SIGNING_KEY,
  };
}

/**
 * Options threaded into account-deletion paths (`DELETE /me`, the Apple
 * `account-delete` S2S notification) so they best-effort revoke a connected
 * Google account's refresh token upstream before cleaning up orphaned
 * credentials. `revokeGoogleToken` itself never throws-through (see
 * `deleteUserAndCleanupCredentials`), so this is safe to pass unconditionally.
 */
function accountCleanupOptions(env: HonoEnv['Bindings']): AccountCleanupOptions {
  return {
    kek: buildKekKeySet(env),
    revokeGoogleToken: googleOAuthConfigured(env)
      ? (refreshToken: string) => revokeGoogleToken(env, refreshToken)
      : undefined,
  };
}

/**
 * Sign in with Apple (native). The iOS client obtains an identity token from
 * Apple and posts it here; we verify it against Apple's JWKS and the configured
 * audience(s), then issue a session. Works without outbound email, so it's the
 * primary login for deployed environments. (Web uses the redirect flow below.)
 */
authRoutes.post('/apple', async (c) => {
  const audience = appleAudience(c.env);
  if (audience.length === 0) {
    return c.json({ error: 'apple_not_configured' }, 501);
  }
  const parsed = AppleSignInInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  let identity;
  try {
    identity = await verifyAppleIdentityToken(parsed.data.identityToken, {
      audience,
      rawNonce: parsed.data.nonce,
    });
  } catch (err) {
    return c.json({ error: 'invalid_apple_token', message: String(err) }, 401);
  }

  const db = getDb(c.env.DB);
  const user = await findOrCreateUserByApple(db, identity.sub, identity.email);
  const token = await createSession(db, user.id);
  setSessionCookie(c, token);
  return c.json({
    sessionToken: token,
    user: { id: user.id, username: user.username, displayName: user.displayName },
  });
});

/** Lifetime of a session minted for the CI smoke probe. */
const SMOKE_SESSION_TTL_MS = 15 * 60 * 1000;

/**
 * CI smoke probe login. The caller presents a GitHub Actions OIDC JWT (bearer);
 * if it satisfies the `GITHUB_OIDC_*` policy we mint an ordinary session
 * (15-minute TTL) for the single account named by `SMOKE_USER_ID`, and for no
 * one else (the body is ignored; there is no way to pick a user). `SMOKE_USER_ID`
 * unset/empty => 404 (feature off). Every verification failure is the same bare
 * 401; the reason goes to the log only. One structured log line per call.
 */
authRoutes.post('/smoke-session', async (c) => {
  const smokeUserId = c.env.SMOKE_USER_ID?.trim();
  if (!smokeUserId) return c.json({ error: 'not_found' }, 404);

  const log = (outcome: 'issued' | 'denied', fields: Record<string, unknown>) =>
    console.log(JSON.stringify({ event: 'smoke_session', outcome, ...fields }));
  const deny = (reason: string) => {
    log('denied', { reason });
    return c.json({ error: 'unauthorized' }, 401);
  };

  const jwt = bearerToken(c.req.header('Authorization'));
  if (!jwt) return deny('no_bearer');
  const config = githubOidcConfig(c.env);
  if (!config) return deny('oidc_disabled');

  let claims;
  try {
    claims = await verifyGithubOidcToken(jwt, config);
  } catch (err) {
    return deny(err instanceof Error ? err.message : 'error');
  }

  const db = getDb(c.env.DB);
  const user = (await db.select().from(users).where(eq(users.id, smokeUserId)).limit(1))[0];
  if (!user) return deny('smoke_user_missing');

  const token = await createSession(db, user.id, SMOKE_SESSION_TTL_MS);
  log('issued', {
    userId: user.id,
    environment: claims.environment,
    workflowRef: claims.jobWorkflowRef,
    runId: claims.runId,
    sha: claims.sha,
  });
  return c.json({
    sessionToken: token,
    expiresAt: new Date(Date.now() + SMOKE_SESSION_TTL_MS).toISOString(),
    user: { id: user.id, username: user.username, displayName: user.displayName },
  });
});

/**
 * Web Sign in with Apple — step 1. The browser navigates here (full-page); we
 * mint a `state` + `nonce`, stash them in a short-lived signed cookie, and 302
 * to Apple's authorize endpoint. Apple then form-POSTs back to `/apple/callback`
 * (the registered Return URL) with the identity token. `state`/`nonce` guard
 * against login-CSRF and token replay.
 *
 * Requires APPLE_WEB_CLIENT_ID (the Services ID) + PUBLIC_ORIGIN; unset ⇒ 501
 * (web Apple login disabled), matching the native `/apple` route.
 */
authRoutes.get('/apple/start', async (c) => {
  const web = appleWebConfig(c.env);
  if (!web) {
    return c.json({ error: 'apple_web_not_configured' }, 501);
  }

  // Optional link mode: when `?link=1` and a valid session rides along (the web
  // SPA is same-origin, so the `igt_session` cookie is sent on this navigation),
  // the callback threads Apple onto the current user instead of starting a fresh
  // session. Without a session it degrades to a normal login.
  //
  // We stash the *live session token itself* (not a pre-resolved user id) in
  // the OAuth cookie: the `igt_session` cookie is SameSite=Lax, which browsers
  // won't deliver on Apple's cross-site top-level POST callback, so it can't be
  // re-read there directly. Embedding the token here — inside the cookie that's
  // already proven to survive that transport — lets the callback independently
  // re-resolve the session (defense in depth: a compromised COOKIE_SIGNING_KEY
  // alone isn't enough to forge a link target, since the embedded value also has
  // to resolve to a real, still-valid session via a DB lookup).
  let linkSessionToken = '';
  if (c.req.query('link') === '1') {
    const token = sessionToken(c);
    const user = token ? await getUserBySessionToken(getDb(c.env.DB), token) : null;
    if (user && token) linkSessionToken = token;
  }

  const state = randomToken();
  const nonce = randomToken();
  await setSignedCookie(
    c,
    APPLE_OAUTH_COOKIE,
    `${state}.${nonce}.${linkSessionToken}`,
    web.cookieSigningKey,
    {
      httpOnly: true,
      secure: true,
      // Apple's form-POST is a cross-site top-level navigation, so the cookie must
      // be SameSite=None to ride along on the callback.
      sameSite: 'None',
      path: '/',
      maxAge: APPLE_OAUTH_TTL_S,
    },
  );

  const authorize = new URL(APPLE_AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    client_id: web.clientId,
    redirect_uri: web.redirectUri,
    // `id_token` in the response + `form_post` are both required when we ask for
    // name/email scope.
    response_type: 'code id_token',
    response_mode: 'form_post',
    scope: 'name email',
    state,
    nonce,
  }).toString();
  return c.redirect(authorize.toString(), 302);
});

/**
 * Web Sign in with Apple — step 2. Apple form-POSTs the identity token here. We
 * validate the `state` against the cookie, verify the token (audience + the
 * round-tripped `nonce`), issue a session, and hand it to the SPA via the URL
 * fragment (`/#session=…`) — fragments aren't sent to servers or logged.
 * Failures redirect to `/#auth_error=…` so the client can surface them.
 */
authRoutes.post('/apple/callback', async (c) => {
  const web = appleWebConfig(c.env);
  const audience = appleAudience(c.env);
  if (!web || audience.length === 0) {
    return c.json({ error: 'apple_web_not_configured' }, 501);
  }
  const back = (fragment: string) => {
    // The SPA is served at the root of PUBLIC_ORIGIN; hand it the result via fragment.
    const to = new URL(web.appBase);
    to.hash = fragment;
    return c.redirect(to.toString(), 302);
  };

  const cookie = await getSignedCookie(c, web.cookieSigningKey, APPLE_OAUTH_COOKIE);
  deleteCookie(c, APPLE_OAUTH_COOKIE, { path: '/' });

  const form = await c.req.parseBody();
  const errorParam = typeof form.error === 'string' ? form.error : undefined;
  const state = typeof form.state === 'string' ? form.state : undefined;
  const idToken = typeof form.id_token === 'string' ? form.id_token : undefined;

  // The user cancelled at Apple, or Apple reported a problem.
  if (errorParam) return back(`auth_error=${encodeURIComponent(errorParam)}`);

  // CSRF guard: the echoed `state` must match the one bound to this browser.
  // A third segment (possibly empty) carries the live session token for link mode.
  const [expectedState, nonce, linkSessionToken] = (cookie || '').split('.');
  if (!cookie || !state || !expectedState || state !== expectedState) {
    return back('auth_error=state_mismatch');
  }
  if (!idToken) return back('auth_error=missing_token');

  let identity;
  try {
    identity = await verifyAppleIdentityToken(idToken, { audience, nonce });
  } catch {
    return back('auth_error=invalid_token');
  }

  const db = getDb(c.env.DB);

  // Link mode: never trust a cached user id — re-resolve the embedded session
  // token live against the DB, and thread Apple onto whichever user it
  // currently (still) belongs to. A stale/expired/revoked session (or a
  // tampered cookie, though the HMAC would already have rejected that) simply
  // fails to resolve here.
  if (linkSessionToken) {
    const linkUser = await getUserBySessionToken(db, linkSessionToken);
    if (!linkUser) return back('auth_error=link_session_expired');
    const result = await linkAppleIdentity(db, linkUser.id, identity.sub);
    if (!result.ok) return back(`auth_error=${result.error}`);
    return back('linked=apple');
  }

  const user = await findOrCreateUserByApple(db, identity.sub, identity.email);
  const token = await createSession(db, user.id);
  setSessionCookie(c, token);
  return back(`session=${encodeURIComponent(token)}`);
});

/**
 * Sign in with Google (native). The iOS client (`google_sign_in`) obtains an
 * identity token and posts it here; we verify it against Google's JWKS and
 * the configured iOS OAuth client id(s), then issue a session — the native
 * counterpart of `/apple`. An optional `serverAuthCode` (requested alongside
 * the identity token via `serverClientId` = the Web OAuth client) is redeemed
 * for a refresh token and used to auto-connect the user's Google Calendar,
 * mirroring the web redirect flow's "one consent, two outcomes" behavior — a
 * calendar-connect failure never blocks login.
 */
authRoutes.post('/google', async (c) => {
  const audience = googleNativeAudience(c.env);
  if (audience.length === 0) {
    return c.json({ error: 'google_native_not_configured' }, 501);
  }
  const parsed = GoogleSignInInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  let identity;
  try {
    identity = await verifyGoogleIdentityToken(parsed.data.idToken, { audience });
  } catch (err) {
    return c.json({ error: 'invalid_google_token', message: String(err) }, 401);
  }

  const db = getDb(c.env.DB);
  const user = await findOrCreateUserByGoogle(db, identity.sub, identity.email);
  await autoConnectGoogleCalendarNative(c.env, db, {
    userId: user.id,
    serverAuthCode: parsed.data.serverAuthCode,
    email: identity.email,
  });

  const token = await createSession(db, user.id);
  setSessionCookie(c, token);
  return c.json({
    sessionToken: token,
    user: { id: user.id, username: user.username, displayName: user.displayName },
  });
});

/**
 * Sign in with Google — step 1. The browser navigates here (full-page); we mint
 * a `state`, stash it in a short-lived signed cookie, and 302 to Google's
 * consent screen requesting the OpenID scopes (to identify the user) *and* the
 * calendar scope with offline access (so the same grant yields a refresh token
 * we can store — "automatically connect Google Calendar on Google login").
 * Google redirects back to `/google/callback` (the registered redirect URI).
 *
 * `?link=1` with a live session (the same-origin `igt_session` cookie rides
 * along) threads Google onto the current user and connects their calendar
 * without starting a new session — the wizard's "connect Google" for users who
 * signed in another way. Requires GOOGLE_OAUTH_CLIENT_ID/SECRET + PUBLIC_ORIGIN;
 * unset ⇒ 501.
 */
authRoutes.get('/google/start', async (c) => {
  const web = googleWebConfig(c.env);
  if (!web) return c.json({ error: 'google_web_not_configured' }, 501);

  // See the matching comment in /apple/start: we embed the live session token
  // itself (not a pre-resolved user id), and the callback independently
  // re-resolves it against the DB before trusting it for link mode.
  let linkSessionToken = '';
  if (c.req.query('link') === '1') {
    const token = sessionToken(c);
    const user = token ? await getUserBySessionToken(getDb(c.env.DB), token) : null;
    if (user && token) linkSessionToken = token;
  }
  // `&account=<id>` (link mode only): renew that Google account's grant rather
  // than whichever row the consent's email matches — see connectGoogleAccount.
  // Ownership is checked at the callback, against the re-resolved user.
  const reconnectAccountId =
    linkSessionToken && UUID_RE.test(c.req.query('account') ?? '') ? c.req.query('account')! : '';

  const state = randomToken();
  await setSignedCookie(
    c,
    GOOGLE_OAUTH_COOKIE,
    `${state}.${linkSessionToken}.${reconnectAccountId}`,
    web.cookieSigningKey,
    {
      httpOnly: true,
      secure: true,
      // Google's redirect back is a cross-site top-level navigation, so the cookie
      // must be SameSite=None to ride along on the callback.
      sameSite: 'None',
      path: '/',
      maxAge: GOOGLE_OAUTH_TTL_S,
    },
  );

  return c.redirect(
    buildGoogleAuthorizeUrl(c.env, { redirectUri: web.redirectUri, state, identity: true }),
    302,
  );
});

/**
 * Sign in with Google — step 2. Google redirects here with the auth `code` (+
 * echoed `state`). We validate `state` against the cookie, exchange the code for
 * tokens (incl. an id_token identifying the user and a refresh token), find or
 * create the user, auto-connect their Google Calendar, issue a session, and hand
 * it to the SPA via the URL fragment (`/#session=…`). In link mode we thread
 * the identity onto the signed-in user (best-effort — a calendar still connects
 * even if that Google login already belongs to someone else) and return
 * `#connected=google`. Failures redirect to `/#auth_error=…`.
 */
authRoutes.get('/google/callback', async (c) => {
  const web = googleWebConfig(c.env);
  if (!web) return c.json({ error: 'google_web_not_configured' }, 501);

  const back = (fragment: string) => {
    const to = new URL(web.appBase);
    to.hash = fragment;
    return c.redirect(to.toString(), 302);
  };

  const cookie = await getSignedCookie(c, web.cookieSigningKey, GOOGLE_OAUTH_COOKIE);
  deleteCookie(c, GOOGLE_OAUTH_COOKIE, { path: '/' });

  const errorParam = c.req.query('error');
  const state = c.req.query('state');
  const code = c.req.query('code');
  if (errorParam) return back(`auth_error=${encodeURIComponent(errorParam)}`);

  // CSRF guard: the echoed `state` must match the one bound to this browser.
  // A second segment (possibly empty) carries the live session token for link mode.
  const [expectedState, linkSessionToken, reconnectAccountId] = (cookie || '').split('.');
  if (!cookie || !state || !expectedState || state !== expectedState) {
    return back('auth_error=state_mismatch');
  }
  if (!code) return back('auth_error=missing_code');

  let tokens;
  try {
    tokens = await exchangeGoogleCode(c.env, { code, redirectUri: web.redirectUri });
  } catch (err) {
    console.error('google code exchange failed', err);
    return back('auth_error=exchange_failed');
  }
  if (!tokens.idToken) return back('auth_error=missing_token');

  let identity;
  try {
    identity = decodeGoogleIdToken(tokens.idToken);
  } catch {
    return back('auth_error=invalid_token');
  }

  const db = getDb(c.env.DB);

  // Resolve the user: thread onto the signed-in user (link mode, re-resolved
  // live from the embedded session token — never trust a cached id) or
  // find/create.
  let userId: string;
  if (linkSessionToken) {
    const linkUser = await getUserBySessionToken(db, linkSessionToken);
    if (!linkUser) return back('auth_error=link_session_expired');
    // Best-effort identity threading — a `conflict` (this Google login already
    // belongs to someone else) or `already_linked` is fine; the calendar still
    // connects for the current user below.
    await linkGoogleIdentity(db, linkUser.id, identity.sub);
    userId = linkUser.id;
  } else {
    const user = await findOrCreateUserByGoogle(db, identity.sub, identity.email);
    userId = user.id;
  }

  // Auto-connect the Google Calendar from the refresh token this consent yielded.
  const kekKeys = buildKekKeySet(c.env);
  const missingScopes = missingGoogleScopes(tokens);
  if (missingScopes.length > 0) {
    // Same rule as the native path: don't store a grant that can't do the
    // calendar reads. Asked-for in link mode, so the person hears why; a
    // plain sign-in carries on without the calendar.
    if (linkSessionToken) return back('auth_error=google_scopes_missing');
    console.warn(`google calendar auto-connect skipped: missing ${missingScopes.join(' ')}`);
  } else if (tokens.refreshToken && kekKeys) {
    try {
      await connectGoogleAccount(db, kekKeys, {
        userId,
        refreshToken: tokens.refreshToken,
        email: identity.email,
        accountId: (linkSessionToken && reconnectAccountId) || undefined,
      });
    } catch (err) {
      // A reconnect the person asked for and we refused is theirs to see; any
      // other calendar-connect failure shouldn't block login — log and carry on.
      if (err instanceof GoogleAccountMismatchError && linkSessionToken) {
        return back('auth_error=google_account_mismatch');
      }
      console.error('google calendar auto-connect failed', err);
    }
  }

  if (linkSessionToken) return back('connected=google');

  const token = await createSession(db, userId);
  setSessionCookie(c, token);
  return back(`session=${encodeURIComponent(token)}`);
});

/**
 * Native OAuth bounce for the "connect a Google Calendar" wizard
 * (`accounts.ts`'s plain `authCode`/`redirectUri` exchange — distinct from
 * Sign in with Google above). Google's Web-application client type only
 * accepts an HTTPS `redirect_uri`, so the native app can't point Google
 * straight at a custom URL scheme the way `flutter_web_auth_2` needs; instead
 * the app passes *this* HTTPS route as its `redirectUri`, and we immediately
 * 302 the untouched `code`/`state`/`error` query string on to
 * `<scheme>://google-oauth-callback`, which `ASWebAuthenticationSession`
 * (iOS) or `flutter_web_auth_2`'s `CallbackActivity` (Android) intercepts
 * on-device and hands back to the app — no server-side state, no
 * session, nothing sensitive touches this hop. Requires
 * GOOGLE_NATIVE_OAUTH_CALLBACK_SCHEME; unset ⇒ 501 (the wizard's manual
 * copy/paste path still works).
 */
authRoutes.get('/google/native-callback', (c) => {
  const scheme = c.env.GOOGLE_NATIVE_OAUTH_CALLBACK_SCHEME;
  if (!scheme) return c.json({ error: 'google_native_callback_not_configured' }, 501);
  const qs = new URL(c.req.url).search;
  return c.redirect(`${scheme}://google-oauth-callback${qs}`, 302);
});

/**
 * Apple **server-to-server notifications** (configured on the primary App ID).
 * Apple POSTs `{ payload: <JWS> }` out-of-band when a user disables their relay
 * email, revokes our app's access, or deletes their Apple ID. We verify the JWS
 * (signature + issuer + audience) and apply the event to our identity/session
 * tables. Trust is the signature, not the caller — the endpoint is public.
 *
 * Always answer 200 on a valid (or unknown-subject) event so Apple doesn't retry;
 * only signature/shape failures return 4xx.
 */
authRoutes.post('/apple/notifications', async (c) => {
  const audience = appleAudience(c.env);
  if (audience.length === 0) {
    return c.json({ error: 'apple_not_configured' }, 501);
  }
  const body = (await c.req.json().catch(() => null)) as { payload?: unknown } | null;
  if (!body || typeof body.payload !== 'string') {
    return c.json({ error: 'invalid' }, 400);
  }

  let event;
  try {
    event = await verifyAppleNotificationToken(body.payload, { audience });
  } catch (err) {
    return c.json({ error: 'invalid_notification', message: String(err) }, 401);
  }

  const db = getDb(c.env.DB);

  // Replay dedupe: `verifyAppleNotificationToken`'s `iat`/`event_time`
  // freshness checks bound the window, but Apple retries redelivery on
  // anything but a 200 — so a fresh, legitimately-signed redelivery must
  // still no-op rather than re-apply a destructive event a second time.
  const digest = await sha256hex(body.payload);
  const firstTime = await recordAppleNotificationOnce(db, digest);
  if (!firstTime) return c.body(null, 200);

  await handleAppleAccountEvent(db, event, accountCleanupOptions(c.env));
  return c.body(null, 200);
});

authRoutes.post('/magic-link/verify', async (c) => {
  const parsed = MagicLinkVerifyInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  const result = await verifyMagicLink(getDb(c.env.DB), parsed.data.token);
  if (!result) return c.json({ error: 'invalid_token' }, 401);

  setSessionCookie(c, result.sessionToken);
  return c.json({
    sessionToken: result.sessionToken,
    user: {
      id: result.user.id,
      username: result.user.username,
      displayName: result.user.displayName,
    },
  });
});

/**
 * Log out: invalidate the session (whichever way it was presented — bearer
 * header or the web session cookie) and clear the cookie. Always 200, even if
 * the token was already gone.
 */
authRoutes.post('/logout', async (c) => {
  const token = sessionToken(c);
  if (token) await deleteSession(getDb(c.env.DB), token);
  clearSessionCookie(c);
  return c.json({ ok: true });
});

/**
 * Delete the signed-in user's own account. Family memberships are kept but
 * unlinked (see `deleteUserAccount`), not removed; blocked with 409 if the
 * user is the sole admin of a family that has other members — promote another
 * admin or delete the family first.
 */
authRoutes.delete('/me', authMiddleware, async (c) => {
  const user = c.get('user');
  const result = await deleteUserAccount(getDb(c.env.DB), user.id, accountCleanupOptions(c.env));
  if (result === 'last_admin') return c.json({ error: 'last_admin' }, 409);
  clearSessionCookie(c);
  return c.body(null, 204);
});

/**
 * Whether the signed-in user is currently free to delete their account, and
 * what deleting it would do to each of their families (`deletesFamilies` go
 * away entirely; `keepsFamilies` keep the member row, unlinked). Lets
 * the client warn before the delete-confirm sheet's slide control is even
 * shown, instead of letting the user slide and then surfacing the same
 * `last_admin` block as a failed-action toast.
 */
authRoutes.get('/me/deletable', authMiddleware, async (c) => {
  const user = c.get('user');
  const db = getDb(c.env.DB);
  const [blocked, plan] = await Promise.all([
    accountDeletionBlocked(db, user.id),
    planAccountFamilies(db, user.id),
  ]);
  return c.json({ deletable: !blocked, deletesFamilies: plan.deleted, keepsFamilies: plan.kept });
});

// --- Identity linking (thread multiple login methods into one user) -------

/** The login methods threaded to the current user (Apple + magic-link emails). */
authRoutes.get('/identities', authMiddleware, async (c) => {
  const user = c.get('user');
  const identityList = await listIdentities(getDb(c.env.DB), user.id);
  return c.json({ identities: identityList });
});

/**
 * Link a magic-link email to the current user. The client requests a magic link
 * for the new email as usual, then posts that token here (instead of to
 * `/magic-link/verify`) so it attaches to the signed-in user rather than
 * starting a new account.
 */
authRoutes.post('/link/magic-link', authMiddleware, async (c) => {
  const user = c.get('user');
  const parsed = MagicLinkVerifyInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  const result = await linkMagicLinkIdentity(getDb(c.env.DB), user.id, parsed.data.token);
  if (!result.ok) {
    return c.json({ error: result.error }, result.error === 'invalid_token' ? 401 : 409);
  }
  return c.json({ ok: true, status: result.status });
});

/**
 * Link a native Sign in with Apple identity to the current user. Same token
 * verification as `/apple`, but attaches to the signed-in user. (Web links via
 * the `/apple/start?link=1` redirect.)
 */
authRoutes.post('/link/apple', authMiddleware, async (c) => {
  const audience = appleAudience(c.env);
  if (audience.length === 0) {
    return c.json({ error: 'apple_not_configured' }, 501);
  }
  const user = c.get('user');
  const parsed = AppleSignInInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  let identity;
  try {
    identity = await verifyAppleIdentityToken(parsed.data.identityToken, {
      audience,
      rawNonce: parsed.data.nonce,
    });
  } catch (err) {
    return c.json({ error: 'invalid_apple_token', message: String(err) }, 401);
  }

  const result = await linkAppleIdentity(getDb(c.env.DB), user.id, identity.sub);
  if (!result.ok) return c.json({ error: result.error }, 409);
  return c.json({ ok: true, status: result.status });
});

/**
 * Link a native Sign in with Google identity to the current user. Same token
 * verification as `/google`, but attaches to the signed-in user instead of
 * starting a session; an optional `serverAuthCode` still auto-connects the
 * calendar. (Web links via the `/google/start?link=1` redirect.)
 */
authRoutes.post('/link/google', authMiddleware, async (c) => {
  const audience = googleNativeAudience(c.env);
  if (audience.length === 0) {
    return c.json({ error: 'google_native_not_configured' }, 501);
  }
  const user = c.get('user');
  const parsed = GoogleSignInInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid' }, 400);

  let identity;
  try {
    identity = await verifyGoogleIdentityToken(parsed.data.idToken, { audience });
  } catch (err) {
    return c.json({ error: 'invalid_google_token', message: String(err) }, 401);
  }

  const db = getDb(c.env.DB);
  const result = await linkGoogleIdentity(db, user.id, identity.sub);
  if (!result.ok) return c.json({ error: result.error }, 409);

  await autoConnectGoogleCalendarNative(c.env, db, {
    userId: user.id,
    serverAuthCode: parsed.data.serverAuthCode,
    email: identity.email,
  });

  return c.json({ ok: true, status: result.status });
});

/** Unlink a login method (can't remove the last one — that would orphan you). */
authRoutes.delete('/identities/:id', authMiddleware, async (c) => {
  const user = c.get('user');
  const result = await unlinkIdentity(getDb(c.env.DB), user.id, c.req.param('id'));
  if (result === 'not_found') return c.json({ error: 'identity_not_found' }, 404);
  if (result === 'last_identity') return c.json({ error: 'last_identity' }, 409);
  return c.json({ ok: true });
});
