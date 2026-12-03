import {
  test as base,
  expect,
  request as pwRequest,
  type APIRequestContext,
} from '@playwright/test';
import { OIDC_ENV, SESSION_ENV, SKIP_REASON_ENV } from './auth.js';
import { smokeConfig, versionOverrideHeaders } from './env.js';

export const cfg = smokeConfig();

/** Path under the API mount (`/api` on deployed hosts; override for a local worker). */
export const api = (path: string) => `${cfg.apiPrefix}${path}`;

type Fixtures = {
  /** API context carrying the smoke user's session bearer. Skips when unavailable. */
  smokeApi: APIRequestContext;
  /** API context carrying the raw OIDC bearer (for /api/ops). Skips when unavailable. */
  oidcApi: APIRequestContext;
};

async function bearerContext(envName: string, skip: (reason: string) => void) {
  const token = process.env[envName];
  if (!token) {
    skip(`authenticated spec skipped: ${process.env[SKIP_REASON_ENV] ?? 'no token available'}`);
  }
  return pwRequest.newContext({
    baseURL: cfg.baseUrl,
    extraHTTPHeaders: {
      ...versionOverrideHeaders(cfg.workerName, cfg.versionId),
      Authorization: `Bearer ${token}`,
    },
  });
}

export const test = base.extend<Fixtures>({
  smokeApi: async ({}, use, testInfo) => {
    const ctx = await bearerContext(SESSION_ENV, (r) => testInfo.skip(true, r));
    await use(ctx);
    await ctx.dispose();
  },
  oidcApi: async ({}, use, testInfo) => {
    const ctx = await bearerContext(OIDC_ENV, (r) => testInfo.skip(true, r));
    await use(ctx);
    await ctx.dispose();
  },
});

export { expect };
