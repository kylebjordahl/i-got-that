import { OIDC_ENV, SESSION_ENV, SKIP_REASON_ENV } from './support/auth.js';
import { smokeConfig, versionOverrideHeaders } from './support/env.js';

/**
 * Mint a GitHub Actions OIDC token and exchange it for a smoke session.
 *
 * Tokens are masked in the Actions log (`::add-mask::`) and handed to the specs
 * through the environment only. Neither is ever written to disk, the HTML report
 * or the JUnit file. If the OIDC env is absent (local run, fork PR) or the smoke
 * user isn't provisioned (smoke-session 404), authenticated specs skip with the
 * reason recorded in SMOKE_AUTH_SKIP_REASON; unauthenticated specs still run.
 */
export default async function globalSetup(): Promise<void> {
  delete process.env[OIDC_ENV];
  delete process.env[SESSION_ENV];
  delete process.env[SKIP_REASON_ENV];

  const cfg = smokeConfig();
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  if (!requestUrl || !requestToken) {
    process.env[SKIP_REASON_ENV] =
      'no GitHub OIDC environment (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN); ' +
      'the job needs `permissions: id-token: write`';
    return;
  }
  if (!cfg.oidcAudience) {
    process.env[SKIP_REASON_ENV] = 'SMOKE_OIDC_AUDIENCE is not set';
    return;
  }

  const tokenRes = await fetch(
    `${requestUrl}&audience=${encodeURIComponent(cfg.oidcAudience)}`,
    { headers: { Authorization: `Bearer ${requestToken}` } },
  );
  if (!tokenRes.ok) {
    throw new Error(`OIDC token request failed: HTTP ${tokenRes.status}`);
  }
  const { value: oidcToken } = (await tokenRes.json()) as { value?: string };
  if (!oidcToken) throw new Error('OIDC token response had no `value`');
  console.log(`::add-mask::${oidcToken}`);
  process.env[OIDC_ENV] = oidcToken;

  const sessionRes = await fetch(`${cfg.baseUrl}${cfg.apiPrefix}/auth/smoke-session`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${oidcToken}`,
      ...versionOverrideHeaders(cfg.workerName, cfg.versionId),
    },
  });
  if (sessionRes.status === 404) {
    process.env[SKIP_REASON_ENV] =
      'smoke-session returned 404: SMOKE_USER_ID is not set for this environment';
    return;
  }
  if (!sessionRes.ok) {
    throw new Error(`smoke-session failed: HTTP ${sessionRes.status}`);
  }
  const { sessionToken } = (await sessionRes.json()) as { sessionToken?: string };
  if (!sessionToken) throw new Error('smoke-session response had no sessionToken');
  console.log(`::add-mask::${sessionToken}`);
  process.env[SESSION_ENV] = sessionToken;
}
