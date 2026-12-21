/** Smoke-suite configuration, read entirely from the environment. */

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required (see apps/smoke/README.md)`);
  return v;
}

function optional(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

const strip = (url: string) => url.replace(/\/+$/, '');

export type SmokeEnv = 'staging' | 'production' | 'development';

export function smokeConfig() {
  const env = required('SMOKE_ENV');
  if (env !== 'staging' && env !== 'production' && env !== 'development') {
    throw new Error(`SMOKE_ENV must be staging, production or development (local wrangler dev), got "${env}"`);
  }
  return {
    env: env as SmokeEnv,
    baseUrl: strip(required('SMOKE_BASE_URL')),
    siteUrl: strip(required('SMOKE_SITE_URL')),
    // Deployed hosts mount the API at /api; a bare `wrangler dev` serves it at
    // the root, so a local run sets SMOKE_API_PREFIX="" (empty allowed).
    apiPrefix: process.env.SMOKE_API_PREFIX ?? '/api',
    workerName: optional('SMOKE_WORKER_NAME'),
    versionId: optional('SMOKE_VERSION_ID'),
    oidcAudience: optional('SMOKE_OIDC_AUDIENCE'),
    // One-time escape hatch for the production canary (docs/DEPLOYMENT.md
    // § Canary ramp): ops-health ignores the cron-liveness checks.
    skipLiveness: process.env.SMOKE_SKIP_LIVENESS?.trim() === 'true',
  };
}

/**
 * The header that pins requests to one Worker version (only honoured while that
 * version is in the current deployment, even at 0%). Empty when no version is
 * requested.
 */
export function versionOverrideHeaders(
  workerName: string | undefined,
  versionId: string | undefined,
): Record<string, string> {
  if (!versionId) return {};
  if (!workerName) throw new Error('SMOKE_VERSION_ID requires SMOKE_WORKER_NAME');
  return { 'Cloudflare-Workers-Version-Overrides': `${workerName}="${versionId}"` };
}
