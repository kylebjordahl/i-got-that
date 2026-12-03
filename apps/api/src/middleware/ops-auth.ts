import { createMiddleware } from 'hono/factory';
import type { HonoEnv } from '../env.js';
import { sha256hex } from '../lib/crypto.js';
import {
  bearerToken,
  githubOidcConfig,
  verifyGithubOidcToken,
} from '../lib/github-oidc.js';

/**
 * Gate for the cross-tenant `/ops` dashboard. Deliberately separate from
 * `authMiddleware`/`requireAdmin`: those check membership of one family,
 * this reads aggregates across every family, so it can't reuse the family
 * admin role. A single shared operator password (HTTP Basic, username
 * ignored) is the whole model — good enough for one operator, not meant to
 * grow into a real role system.
 *
 * `OPS_DASHBOARD_PASSWORD` unset ⇒ no candidate can match ⇒ always 401
 * (fails closed rather than needing its own "not configured" branch).
 *
 * Alternative credential for CI probes: `Authorization: Bearer <GitHub Actions
 * OIDC JWT>`, accepted only when the `GITHUB_OIDC_*` policy is fully
 * configured and the token verifies against it (`lib/github-oidc.ts`). A
 * Bearer header never falls through to the password path, and the password
 * path is unchanged.
 */
export const opsAuthMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
  const unauthorized = () =>
    c.text('unauthorized', 401, { 'WWW-Authenticate': 'Basic realm="ops"' });

  const header = c.req.header('Authorization');

  const jwt = bearerToken(header);
  if (jwt) {
    const config = githubOidcConfig(c.env);
    if (!config) return unauthorized();
    try {
      await verifyGithubOidcToken(jwt, config);
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: 'ops_oidc_auth',
          outcome: 'denied',
          reason: err instanceof Error ? err.message : 'error',
        }),
      );
      return unauthorized();
    }
    await next();
    return;
  }

  const expected = c.env.OPS_DASHBOARD_PASSWORD;
  if (!expected) return unauthorized();

  if (!header?.startsWith('Basic ')) return unauthorized();

  let password: string;
  try {
    const decoded = atob(header.slice('Basic '.length));
    password = decoded.slice(decoded.indexOf(':') + 1);
  } catch {
    return unauthorized();
  }

  // Compare digests rather than the raw strings so a mismatch's timing
  // doesn't leak how many leading characters were right.
  if ((await sha256hex(password)) !== (await sha256hex(expected))) {
    return unauthorized();
  }

  await next();
});
