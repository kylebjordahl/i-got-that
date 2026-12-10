import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index.js';
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS_URL,
  type GithubOidcConfig,
  githubOidcConfig,
  resetGithubJwksCache,
  verifyGithubOidcToken,
  workflowRefAllowed,
} from '../src/lib/github-oidc.js';
import { login } from './helpers.js';

const REPO = 'kylebjordahl/i-got-that';
const WF = `${REPO}/.github/workflows`;

const vars = {
  GITHUB_OIDC_AUDIENCE: 'igt-smoke-staging',
  GITHUB_OIDC_REPOSITORY_ID: '1283609185',
  GITHUB_OIDC_ENVIRONMENT: 'smoke-staging',
  GITHUB_OIDC_WORKFLOW_REFS: [
    `${WF}/deploy.yml@refs/heads/main`,
    `${WF}/deploy.yml@refs/tags/v*`,
    `${WF}/prod-check.yml@refs/heads/main`,
  ].join(','),
};
const config = githubOidcConfig(vars) as GithubOidcConfig;

const b64u = (b: ArrayBuffer | Uint8Array | string): string => {
  const bytes = typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b);
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: Record<string, unknown>;
}

async function makeKey(kid: string): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kty: 'RSA', n: pub.n, e: pub.e, kid, use: 'sig', alg: 'RS256' },
  };
}

function goodClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: 'igt-smoke-staging',
    iat: now,
    nbf: now,
    exp: now + 300,
    repository: REPO,
    repository_id: '1283609185',
    environment: 'smoke-staging',
    job_workflow_ref: `${WF}/deploy.yml@refs/heads/main`,
    sha: 'abc123',
    run_id: '42',
    ...over,
  };
}

async function sign(
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header }));
  const p = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key.privateKey,
    new TextEncoder().encode(`${h}.${p}`),
  );
  return `${h}.${p}.${b64u(sig)}`;
}

/** fetch stub serving whichever key set `current()` returns; counts JWKS hits. */
function jwksFetch(current: () => TestKey[]) {
  const calls: string[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(url));
    // Workers reject redirect: 'error' unless the fetch_redirect_error compat
    // flag is set (which we deliberately don't enable), so a stub that accepts
    // it hides a production-only failure.
    if (init?.redirect !== undefined && init.redirect !== 'follow' && init.redirect !== 'manual') {
      throw new TypeError(`Invalid redirect value: ${String(init.redirect)}`);
    }
    if (String(url) !== GITHUB_OIDC_JWKS_URL) return new Response('nope', { status: 404 });
    return Response.json({ keys: current().map((k) => k.jwk) });
  }) as typeof fetch;
  return { impl, calls };
}

let key: TestKey;
let otherKey: TestKey;
beforeAll(async () => {
  key = await makeKey('kid-1');
  otherKey = await makeKey('kid-2');
});
beforeEach(async () => {
  await resetGithubJwksCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('verifyGithubOidcToken', () => {
  it('accepts a valid token and returns its claims', async () => {
    const { impl } = jwksFetch(() => [key]);
    const claims = await verifyGithubOidcToken(await sign(key, goodClaims()), config, {
      fetchImpl: impl,
    });
    expect(claims.repositoryId).toBe('1283609185');
    expect(claims.environment).toBe('smoke-staging');
    expect(claims.runId).toBe('42');
  });

  it('accepts aud as an array containing the audience, and a tag workflow ref', async () => {
    const { impl } = jwksFetch(() => [key]);
    const token = await sign(
      key,
      goodClaims({
        aud: ['other', 'igt-smoke-staging'],
        job_workflow_ref: `${WF}/deploy.yml@refs/tags/v1.2.3`,
      }),
    );
    await expect(verifyGithubOidcToken(token, config, { fetchImpl: impl })).resolves.toBeTruthy();
  });

  const rejects: [string, Record<string, unknown>][] = [
    ['wrong aud', { aud: 'igt-smoke-production' }],
    ['wrong iss', { iss: 'https://evil.example.com' }],
    ['wrong repository_id', { repository_id: '1' }],
    ['numeric repository_id', { repository_id: 1283609185 }],
    ['wrong environment', { environment: 'smoke-production' }],
    ['missing environment', { environment: undefined }],
    ['other workflow file', { job_workflow_ref: `${WF}/evil.yml@refs/heads/main` }],
    ['fork workflow', { job_workflow_ref: `evil/i-got-that/.github/workflows/deploy.yml@refs/heads/main` }],
    ['branch not allowed', { job_workflow_ref: `${WF}/deploy.yml@refs/heads/feature` }],
    ['tag-only workflow on tag', { job_workflow_ref: `${WF}/prod-check.yml@refs/tags/v1` }],
    ['path suffix trick', { job_workflow_ref: `${WF}/deploy.yml.evil@refs/heads/main` }],
    ['missing exp', { exp: undefined }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 120 }],
    ['not yet valid', { nbf: Math.floor(Date.now() / 1000) + 600 }],
    ['iat in future', { iat: Math.floor(Date.now() / 1000) + 600 }],
  ];
  for (const [name, over] of rejects) {
    it(`rejects ${name}`, async () => {
      const { impl } = jwksFetch(() => [key]);
      const token = await sign(key, goodClaims(over));
      await expect(verifyGithubOidcToken(token, config, { fetchImpl: impl })).rejects.toThrow();
    });
  }

  it('tolerates 60 s of clock skew on exp', async () => {
    const { impl } = jwksFetch(() => [key]);
    const token = await sign(key, goodClaims({ exp: Math.floor(Date.now() / 1000) - 30 }));
    await expect(verifyGithubOidcToken(token, config, { fetchImpl: impl })).resolves.toBeTruthy();
  });

  it('rejects a token signed by a key GitHub does not publish', async () => {
    const { impl } = jwksFetch(() => [key]);
    const forged = await sign({ ...otherKey, kid: 'kid-1' }, goodClaims());
    await expect(verifyGithubOidcToken(forged, config, { fetchImpl: impl })).rejects.toThrow();
  });

  it('rejects a tampered payload', async () => {
    const { impl } = jwksFetch(() => [key]);
    const [h, , s] = (await sign(key, goodClaims())).split('.');
    const p = b64u(JSON.stringify(goodClaims({ environment: 'smoke-production', aud: 'x' })));
    await expect(
      verifyGithubOidcToken(`${h}.${p}.${s}`, config, { fetchImpl: impl }),
    ).rejects.toThrow();
  });

  describe('algorithm confusion', () => {
    it('rejects alg none (unsigned)', async () => {
      const { impl, calls } = jwksFetch(() => [key]);
      const h = b64u(JSON.stringify({ alg: 'none', kid: 'kid-1' }));
      const p = b64u(JSON.stringify(goodClaims()));
      for (const t of [`${h}.${p}.`, `${h}.${p}.${b64u('x')}`]) {
        await expect(verifyGithubOidcToken(t, config, { fetchImpl: impl })).rejects.toThrow();
      }
      expect(calls).toHaveLength(0); // rejected before any key lookup
    });

    it('rejects HS256 even when MACed with the public key material', async () => {
      const { impl, calls } = jwksFetch(() => [key]);
      const h = b64u(JSON.stringify({ alg: 'HS256', kid: 'kid-1' }));
      const p = b64u(JSON.stringify(goodClaims()));
      const hmacKey = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(String(key.jwk.n)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      const mac = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(`${h}.${p}`));
      await expect(
        verifyGithubOidcToken(`${h}.${p}.${b64u(mac)}`, config, { fetchImpl: impl }),
      ).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });

    it.each(['rs256', 'RS384', 'ES256', 'PS256', ''])('rejects alg %j', async (alg) => {
      const { impl } = jwksFetch(() => [key]);
      const token = await sign(key, goodClaims(), { alg });
      await expect(verifyGithubOidcToken(token, config, { fetchImpl: impl })).rejects.toThrow();
    });

    it('rejects a missing kid and malformed tokens', async () => {
      const { impl } = jwksFetch(() => [key]);
      const noKid = await sign(key, goodClaims(), { kid: undefined });
      for (const t of [noKid, '', 'a.b', 'a.b.c.d', '!!.!!.!!']) {
        await expect(verifyGithubOidcToken(t, config, { fetchImpl: impl })).rejects.toThrow();
      }
    });
  });

  describe('JWKS caching and rotation', () => {
    it('serves repeat verifications from cache (one fetch)', async () => {
      const { impl, calls } = jwksFetch(() => [key]);
      for (let i = 0; i < 3; i++) {
        await verifyGithubOidcToken(await sign(key, goodClaims()), config, { fetchImpl: impl });
      }
      expect(calls).toHaveLength(1);
    });

    it('refetches on an unknown kid after rotation, throttled to once a minute', async () => {
      let keys = [key];
      const { impl, calls } = jwksFetch(() => keys);
      const t0 = Date.now();
      await verifyGithubOidcToken(await sign(key, goodClaims()), config, {
        fetchImpl: impl,
        now: t0,
      });
      expect(calls).toHaveLength(1);

      // GitHub rotates: kid-2 appears. Within a minute of the last fetch we
      // refuse to refetch, so the token is rejected (fail closed)...
      keys = [key, otherKey];
      const rotated = await sign(otherKey, goodClaims());
      await expect(
        verifyGithubOidcToken(rotated, config, { fetchImpl: impl, now: t0 + 30_000 }),
      ).rejects.toThrow();
      expect(calls).toHaveLength(1);

      // ...and after a minute the unknown kid triggers exactly one refetch.
      await expect(
        verifyGithubOidcToken(rotated, config, { fetchImpl: impl, now: t0 + 61_000 }),
      ).resolves.toBeTruthy();
      expect(calls).toHaveLength(2);
      // The old key still verifies from cache.
      await verifyGithubOidcToken(await sign(key, goodClaims()), config, {
        fetchImpl: impl,
        now: t0 + 62_000,
      });
      expect(calls).toHaveLength(2);
    });

    it('a retired key stops verifying once the JWKS is refreshed without it', async () => {
      let keys = [key, otherKey];
      const { impl } = jwksFetch(() => keys);
      const t0 = Date.now();
      await verifyGithubOidcToken(await sign(key, goodClaims()), config, { fetchImpl: impl, now: t0 });
      keys = [otherKey];
      // TTL (1h) lapses, cache refreshes and kid-1 is gone.
      await expect(
        verifyGithubOidcToken(await sign(key, goodClaims()), config, {
          fetchImpl: impl,
          now: t0 + 61 * 60_000,
        }),
      ).rejects.toThrow();
    });

    it('fails closed when the JWKS fetch fails', async () => {
      const impl = (async () => new Response('boom', { status: 500 })) as typeof fetch;
      await expect(
        verifyGithubOidcToken(await sign(key, goodClaims()), config, { fetchImpl: impl }),
      ).rejects.toThrow();
    });

    it('rejects a 3xx JWKS response instead of following it', async () => {
      const impl = (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/jwks' },
        })) as typeof fetch;
      await expect(
        verifyGithubOidcToken(await sign(key, goodClaims()), config, { fetchImpl: impl }),
      ).rejects.toThrow(/jwks fetch failed: 302/);
    });

    it("only uses a redirect mode Workers accepts ('follow' or 'manual')", async () => {
      const inits: (RequestInit | undefined)[] = [];
      const { impl } = jwksFetch(() => [key]);
      const spy = (async (url: RequestInfo | URL, init?: RequestInit) => {
        inits.push(init);
        return impl(url, init);
      }) as typeof fetch;
      await verifyGithubOidcToken(await sign(key, goodClaims()), config, { fetchImpl: spy });
      expect(inits).toHaveLength(1);
      expect(['follow', 'manual']).toContain(inits[0]?.redirect);
    });
  });
});

describe('githubOidcConfig / workflowRefAllowed', () => {
  it('is disabled (null) when any var is empty or missing', () => {
    expect(githubOidcConfig({})).toBeNull();
    for (const k of Object.keys(vars) as (keyof typeof vars)[]) {
      expect(githubOidcConfig({ ...vars, [k]: '' })).toBeNull();
    }
  });

  it('drops malformed / over-broad workflow ref entries', () => {
    const cfg = githubOidcConfig({
      ...vars,
      GITHUB_OIDC_WORKFLOW_REFS: `*,${WF}/*@refs/heads/main,${WF}/a.yml@*,${WF}/b.yml,${WF}/c.yml@refs/*/x,${WF}/ok.yml@refs/tags/v*`,
    });
    expect(cfg?.workflowRefs).toEqual([`${WF}/ok.yml@refs/tags/v*`]);
    expect(githubOidcConfig({ ...vars, GITHUB_OIDC_WORKFLOW_REFS: `${WF}/a.yml@*` })).toBeNull();
  });

  it('matches exactly, with a trailing wildcard only on the ref', () => {
    const allowed = [`${WF}/a.yml@refs/heads/main`, `${WF}/b.yml@refs/tags/v*`];
    expect(workflowRefAllowed(`${WF}/a.yml@refs/heads/main`, allowed)).toBe(true);
    expect(workflowRefAllowed(`${WF}/a.yml@refs/heads/main2`, allowed)).toBe(false);
    expect(workflowRefAllowed(`${WF}/b.yml@refs/tags/v1.0.0`, allowed)).toBe(true);
    expect(workflowRefAllowed(`${WF}/b.yml@refs/heads/v1`, allowed)).toBe(false);
  });
});

/** Call the app with the OIDC vars (and any overrides) layered over the test env. */
async function callWith(
  path: string,
  init: RequestInit,
  over: Record<string, string | undefined> = {},
) {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`https://api.test${path}`, init),
    { ...env, ...vars, ...over },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const post = (token?: string): RequestInit => ({
  method: 'POST',
  headers: token ? { Authorization: `Bearer ${token}` } : {},
});

describe('POST /api/auth/smoke-session', () => {
  let smokeUserId: string;
  let otherUserId: string;
  beforeAll(async () => {
    smokeUserId = (await login('smoke-user@example.com')).userId;
    otherUserId = (await login('not-the-smoke-user@example.com')).userId;
  });
  beforeEach(() => {
    const { impl } = jwksFetch(() => [key]);
    vi.stubGlobal('fetch', impl);
  });

  it('404s when SMOKE_USER_ID is empty, even with a valid token', async () => {
    const res = await callWith('/auth/smoke-session', post(await sign(key, goodClaims())), {
      SMOKE_USER_ID: '',
    });
    expect(res.status).toBe(404);
  });

  it('issues a 15-minute session for the configured user only', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = Date.now();
    const res = await callWith('/auth/smoke-session', post(await sign(key, goodClaims())), {
      SMOKE_USER_ID: smokeUserId,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionToken: string;
      expiresAt: string;
      user: { id: string };
    };
    expect(body.user.id).toBe(smokeUserId);
    expect(body.user.id).not.toBe(otherUserId);
    const ttl = Date.parse(body.expiresAt) - before;
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000 + 5_000);

    // It is a normal session: /me resolves to the smoke user.
    const me = await callWith('/me', { headers: { Authorization: `Bearer ${body.sessionToken}` } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { id: string } }).user.id).toBe(smokeUserId);

    // The body cannot select another user.
    const res2 = await callWith(
      '/auth/smoke-session',
      {
        ...post(await sign(key, goodClaims())),
        headers: {
          Authorization: `Bearer ${await sign(key, goodClaims())}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ userId: otherUserId }),
      },
      { SMOKE_USER_ID: smokeUserId },
    );
    expect(((await res2.json()) as { user: { id: string } }).user.id).toBe(smokeUserId);

    const line = logs.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('"smoke_session"') && l.includes('"issued"'));
    expect(line).toBeTruthy();
    expect(line).not.toContain(body.sessionToken);
    logs.mockRestore();
  });

  it('401s with a bare body on every verification failure and logs it', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const bad = [
      undefined,
      'garbage',
      await sign(key, goodClaims({ aud: 'nope' })),
      await sign(key, goodClaims({ repository_id: '2' })),
      await sign(key, goodClaims({ environment: 'smoke-production' })),
      await sign(key, goodClaims({ job_workflow_ref: `${WF}/x.yml@refs/heads/main` })),
      await sign(key, goodClaims({ exp: 1 })),
      await sign(otherKey, goodClaims()), // kid-2 not in JWKS
    ];
    for (const t of bad) {
      const res = await callWith('/auth/smoke-session', post(t), { SMOKE_USER_ID: smokeUserId });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    expect(logs.mock.calls.filter((c) => String(c[0]).includes('"denied"'))).toHaveLength(
      bad.length,
    );
    logs.mockRestore();
  });

  it('401s when OIDC is disabled by empty config', async () => {
    const res = await callWith('/auth/smoke-session', post(await sign(key, goodClaims())), {
      SMOKE_USER_ID: smokeUserId,
      GITHUB_OIDC_WORKFLOW_REFS: '',
    });
    expect(res.status).toBe(401);
  });

  it('401s when SMOKE_USER_ID names no user', async () => {
    const res = await callWith('/auth/smoke-session', post(await sign(key, goodClaims())), {
      SMOKE_USER_ID: '00000000-0000-0000-0000-000000000000',
    });
    expect(res.status).toBe(401);
  });
});

describe('opsAuthMiddleware with OIDC', () => {
  beforeEach(() => {
    const { impl } = jwksFetch(() => [key]);
    vi.stubGlobal('fetch', impl);
  });
  const get = (token: string): RequestInit => ({ headers: { Authorization: `Bearer ${token}` } });

  it('accepts a valid OIDC bearer', async () => {
    const res = await callWith('/ops/summary', get(await sign(key, goodClaims())));
    expect(res.status).toBe(200);
  });

  it('rejects an invalid OIDC bearer, and never falls back to the session path', async () => {
    const operator = await login('oidc-ops-operator@test.dev');
    const bad = await callWith('/ops/summary', get(await sign(key, goodClaims({ aud: 'x' }))), {
      OPS_OPERATOR_USER_IDS: operator.userId,
    });
    expect(bad.status).toBe(401);
    // A JWT-shaped bearer that fails verification is not retried as a session,
    // even with a valid operator session cookie alongside it.
    const withCookie = await callWith(
      '/ops/summary',
      {
        headers: {
          Authorization: `Bearer ${await sign(key, goodClaims({ aud: 'x' }))}`,
          Cookie: `igt_session=${operator.token}`,
        },
      },
      { OPS_OPERATOR_USER_IDS: operator.userId },
    );
    expect(withCookie.status).toBe(401);
  });

  it('routes a session token to the session path, not OIDC', async () => {
    // Session tokens are hex, not JWT-shaped: a non-operator's is a 403 from the
    // session path, never an OIDC pass or an OIDC verification failure.
    const other = await login('oidc-ops-other@test.dev');
    const res = await callWith('/ops/summary', get(other.token));
    expect(res.status).toBe(403);
  });

  it('rejects an OIDC bearer when OIDC is not configured', async () => {
    const res = await callWith('/ops/summary', get(await sign(key, goodClaims())), {
      GITHUB_OIDC_ENVIRONMENT: '',
    });
    expect(res.status).toBe(401);
  });
});
