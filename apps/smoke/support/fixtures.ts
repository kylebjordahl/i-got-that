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

/** Origins (scheme + host) the Worker version override may be sent to. */
const targetOrigins = new Set([cfg.baseUrl, cfg.siteUrl].map((u) => new URL(u).origin));

export const test = base.extend<Fixtures>({
  // The `request` fixture is Node-side, so every request is ours: send the
  // override on all of them.
  request: async ({}, use) => {
    const ctx = await pwRequest.newContext({
      baseURL: cfg.baseUrl,
      extraHTTPHeaders: versionOverrideHeaders(cfg.workerName, cfg.versionId),
    });
    await use(ctx);
    await ctx.dispose();
  },
  // The browser also loads third-party assets (CanvasKit, fonts) whose servers
  // reject a CORS preflight for a non-safelisted header, so add the override
  // only to requests for the target origins.
  context: async ({ context }, use) => {
    const headers = versionOverrideHeaders(cfg.workerName, cfg.versionId);
    if (Object.keys(headers).length > 0) {
      await context.route(
        (url) => targetOrigins.has(url.origin),
        (route) => route.continue({ headers: { ...route.request().headers(), ...headers } }),
      );
    }
    await use(context);
  },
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
