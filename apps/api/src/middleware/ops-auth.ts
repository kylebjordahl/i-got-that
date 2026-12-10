import { getDb } from '@igt/db';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { HonoEnv } from '../env.js';
import {
  bearerToken,
  githubOidcConfig,
  verifyGithubOidcToken,
} from '../lib/github-oidc.js';
import { SESSION_COOKIE } from '../lib/session-cookie.js';
import { getUserBySessionToken } from '../services/auth.js';

/** Three non-empty base64url segments: the shape of a GitHub OIDC JWT. */
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Parse `OPS_OPERATOR_USER_IDS` (comma-separated users.id); empty ⇒ no one. */
function operatorIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Short page for a browser that opened `/ops/` without (operator) access. */
function signInPage(status: 401 | 403): string {
  const msg =
    status === 401
      ? 'Sign in to the app, then reload this page.'
      : 'You are signed in, but this account is not an ops operator.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>igt — ops</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#222}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#8ab4f8}}</style>
</head><body><h1>igt — ops</h1><p>${msg}</p><p><a href="/">Open the app</a></p></body></html>`;
}

/**
 * Gate for the cross-tenant `/ops` dashboard. Deliberately separate from
 * `authMiddleware`/`requireAdmin`: those check membership of one family,
 * this reads aggregates across every family.
 *
 * Two kinds of caller, never mixed:
 *
 * - CI probes: `Authorization: Bearer <GitHub Actions OIDC JWT>`, accepted only
 *   when the `GITHUB_OIDC_*` policy is fully configured and the token verifies
 *   against it (`lib/github-oidc.ts`).
 * - Humans: an ordinary app session (`Authorization: Bearer <session token>` or
 *   the `igt_session` cookie) whose user id is listed in `OPS_OPERATOR_USER_IDS`
 *   (comma-separated, non-secret; empty ⇒ no human access). Signed in but not
 *   listed ⇒ 403; no credentials ⇒ 401.
 *
 * A bearer is routed by shape: JWT-shaped (three dot-separated base64url
 * segments) goes to OIDC only, anything else (session tokens are hex, see
 * `randomToken`) to the session path only. Neither falls back to the other,
 * and when a bearer is present the cookie is not consulted.
 */
export const opsAuthMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
  const deny = (status: 401 | 403) => {
    const wantsPage =
      c.req.method === 'GET' &&
      /^\/ops\/?$/.test(c.req.path) &&
      (c.req.header('Accept') ?? '').includes('text/html');
    if (wantsPage) return c.html(signInPage(status), status);
    return c.text(status === 401 ? 'unauthorized' : 'forbidden', status);
  };

  const token = bearerToken(c.req.header('Authorization'));

  if (token && JWT_SHAPE.test(token)) {
    const config = githubOidcConfig(c.env);
    if (!config) return deny(401);
    try {
      await verifyGithubOidcToken(token, config);
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: 'ops_oidc_auth',
          outcome: 'denied',
          reason: err instanceof Error ? err.message : 'error',
        }),
      );
      return deny(401);
    }
    await next();
    return;
  }

  const sessionTokenValue = token ?? getCookie(c, SESSION_COOKIE);
  if (!sessionTokenValue) return deny(401);

  const user = await getUserBySessionToken(getDb(c.env.DB), sessionTokenValue);
  if (!user) return deny(401);
  if (!operatorIds(c.env.OPS_OPERATOR_USER_IDS).has(user.id)) return deny(403);

  await next();
});
