/**
 * Verify a GitHub Actions OIDC JWT (the credential CI probes present instead of
 * a shared secret). Fails closed everywhere: any missing config, malformed
 * token, unexpected header, bad signature or claim mismatch throws
 * {@link GithubOidcError}; callers must answer a generic 401 and never echo
 * `reason` to the client.
 *
 * - RS256 only (WebCrypto `RSASSA-PKCS1-v1_5`/SHA-256). `alg` is never used to
 *   pick an algorithm: anything other than the literal `RS256` (none, HS*,
 *   ES*, ...) is rejected before any key is touched.
 * - Keys come from GitHub's JWKS, selected by `kid`, cached in memory and in
 *   the Cache API for ~1h. An unknown `kid` triggers a refetch, but network
 *   fetches are throttled to one per minute per isolate so unauthenticated
 *   callers can't turn this into an amplifier against GitHub.
 * - Claims: `iss`, `aud`, `exp`/`nbf`/`iat` (60 s skew), `repository_id`,
 *   `environment` and `job_workflow_ref` are all checked against non-secret
 *   config. See docs/AUTH.md § Probe auth for the threat model.
 */

export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

const JWKS_TTL_MS = 60 * 60 * 1000;
const REFETCH_MIN_INTERVAL_MS = 60 * 1000;
const CLOCK_SKEW_S = 60;
const MAX_TOKEN_LENGTH = 8192;
/** Synthetic Cache API key; never fetched, only a stable name for the entry. */
const CACHE_KEY = 'https://github-oidc-jwks.cache.invalid/jwks';

/** Why verification failed. For logs only; never send to the client. */
export class GithubOidcError extends Error {}

export interface GithubOidcConfig {
  audience: string;
  repositoryId: string;
  /** Parsed `GITHUB_OIDC_WORKFLOW_REFS` entries. */
  workflowRefs: string[];
  environment: string;
}

export interface GithubOidcClaims {
  repository: string;
  repositoryId: string;
  environment: string;
  jobWorkflowRef: string;
  sha?: string;
  runId?: string;
}

interface GithubJwk {
  kty?: string;
  kid?: string;
  n?: string;
  e?: string;
  use?: string;
  alg?: string;
}

interface JwksEntry {
  keys: GithubJwk[];
  fetchedAt: number;
}

export interface VerifyGithubOidcOptions {
  fetchImpl?: typeof fetch;
  /** Clock override (ms) for tests. */
  now?: number;
}

/**
 * Parse the four `GITHUB_OIDC_*` vars. Any one empty/missing ⇒ `null` (OIDC
 * auth disabled): a half-configured policy must never be treated as "allow".
 */
export function githubOidcConfig(env: {
  GITHUB_OIDC_AUDIENCE?: string;
  GITHUB_OIDC_REPOSITORY_ID?: string;
  GITHUB_OIDC_WORKFLOW_REFS?: string;
  GITHUB_OIDC_ENVIRONMENT?: string;
}): GithubOidcConfig | null {
  const audience = env.GITHUB_OIDC_AUDIENCE?.trim();
  const repositoryId = env.GITHUB_OIDC_REPOSITORY_ID?.trim();
  const environment = env.GITHUB_OIDC_ENVIRONMENT?.trim();
  const workflowRefs = parseWorkflowRefs(env.GITHUB_OIDC_WORKFLOW_REFS);
  if (!audience || !repositoryId || !environment || workflowRefs.length === 0) return null;
  return { audience, repositoryId, environment, workflowRefs };
}

/**
 * Entries are `owner/repo/.github/workflows/<file>@<ref>`. The only wildcard
 * is a single trailing `*` in the `<ref>` part (`refs/tags/v*`); an entry with
 * a `*` anywhere else is dropped rather than guessed at.
 */
function parseWorkflowRefs(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((entry) => {
      const at = entry.indexOf('@');
      if (at <= 0 || at === entry.length - 1) return false;
      const star = entry.indexOf('*');
      return star === -1 || (star === entry.length - 1 && star > at + 1);
    });
}

/** Exact match, or prefix match for an entry ending in `*` (see parseWorkflowRefs). */
export function workflowRefAllowed(jobWorkflowRef: string, allowed: string[]): boolean {
  return allowed.some((entry) =>
    entry.endsWith('*') ? jobWorkflowRef.startsWith(entry.slice(0, -1)) : jobWorkflowRef === entry,
  );
}

function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new GithubOidcError('bad base64url');
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseJson(b64: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(base64UrlToBytes(b64)));
  } catch {
    throw new GithubOidcError('malformed json');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new GithubOidcError('malformed json');
  }
  return v as Record<string, unknown>;
}

// --- JWKS cache -----------------------------------------------------------

let memory: JwksEntry | null = null;
let lastNetworkFetchAt = 0;

/** Test hook: drop all cached JWKS state (memory + Cache API entry). */
export async function resetGithubJwksCache(): Promise<void> {
  memory = null;
  lastNetworkFetchAt = 0;
  try {
    await caches.default.delete(CACHE_KEY);
  } catch {
    // Cache API unavailable: nothing to reset.
  }
}

function parseJwks(json: unknown): GithubJwk[] {
  const keys = (json as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new GithubOidcError('bad jwks');
  return keys as GithubJwk[];
}

async function readEdgeCache(now: number): Promise<JwksEntry | null> {
  try {
    const hit = await caches.default.match(CACHE_KEY);
    if (!hit) return null;
    const body = (await hit.json()) as { keys?: unknown; fetchedAt?: unknown };
    if (typeof body.fetchedAt !== 'number' || now - body.fetchedAt > JWKS_TTL_MS) return null;
    return { keys: parseJwks(body), fetchedAt: body.fetchedAt };
  } catch {
    return null;
  }
}

async function writeEdgeCache(entry: JwksEntry): Promise<void> {
  try {
    await caches.default.put(
      CACHE_KEY,
      new Response(JSON.stringify(entry), {
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      }),
    );
  } catch {
    // Best effort; the in-memory copy still serves this isolate.
  }
}

async function findKey(kid: string, fetchImpl: typeof fetch, now: number): Promise<GithubJwk> {
  const isFresh = (e: JwksEntry | null): e is JwksEntry =>
    e !== null && now - e.fetchedAt <= JWKS_TTL_MS;

  if (!isFresh(memory)) memory = await readEdgeCache(now);
  if (isFresh(memory)) {
    const hit = memory.keys.find((k) => k.kid === kid);
    if (hit) return hit;
  }

  // Unknown kid, or nothing fresh cached: refetch, but at most once a minute.
  if (now - lastNetworkFetchAt < REFETCH_MIN_INTERVAL_MS) {
    throw new GithubOidcError('no matching key (refetch throttled)');
  }
  lastNetworkFetchAt = now;
  // `redirect: 'error'` throws on Workers without the `fetch_redirect_error`
  // compat flag, so use 'manual' and treat any non-2xx (3xx included) as a
  // failure: a redirect to a different key source is never followed.
  const res = await fetchImpl(GITHUB_OIDC_JWKS_URL, { redirect: 'manual' });
  if (!res.ok) throw new GithubOidcError(`jwks fetch failed: ${res.status}`);
  const entry: JwksEntry = { keys: parseJwks(await res.json()), fetchedAt: now };
  memory = entry;
  await writeEdgeCache(entry);

  const found = entry.keys.find((k) => k.kid === kid);
  if (!found) throw new GithubOidcError('no matching key');
  return found;
}

// --- verification ---------------------------------------------------------

function numClaim(p: Record<string, unknown>, name: string, required: boolean): number | null {
  const v = p[name];
  if (v === undefined && !required) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new GithubOidcError(`bad ${name}`);
  return v;
}

function strClaim(p: Record<string, unknown>, name: string): string {
  const v = p[name];
  if (typeof v !== 'string' || v === '') throw new GithubOidcError(`missing ${name}`);
  return v;
}

/**
 * Verify `token` against `config`. Resolves with the verified claims, or
 * throws {@link GithubOidcError}.
 */
export async function verifyGithubOidcToken(
  token: string,
  config: GithubOidcConfig,
  opts: VerifyGithubOidcOptions = {},
): Promise<GithubOidcClaims> {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new GithubOidcError('bad length');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new GithubOidcError('malformed token');
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const header = parseJson(headerB64);
  if (header.alg !== 'RS256') throw new GithubOidcError('unexpected alg');
  if (typeof header.kid !== 'string' || header.kid === '') throw new GithubOidcError('missing kid');

  const now = opts.now ?? Date.now();
  const jwk = await findKey(header.kid, opts.fetchImpl ?? fetch, now);
  if (
    jwk.kty !== 'RSA' ||
    typeof jwk.n !== 'string' ||
    typeof jwk.e !== 'string' ||
    (jwk.use !== undefined && jwk.use !== 'sig')
  ) {
    throw new GithubOidcError('unusable key');
  }

  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlToBytes(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
  } catch {
    throw new GithubOidcError('signature check failed');
  }
  if (!valid) throw new GithubOidcError('bad signature');

  // Signature is good: GitHub minted this. Now decide whether *we* accept it.
  const p = parseJson(payloadB64);
  if (p.iss !== GITHUB_OIDC_ISSUER) throw new GithubOidcError('bad iss');
  const aud = p.aud;
  if (!(aud === config.audience || (Array.isArray(aud) && aud.includes(config.audience)))) {
    throw new GithubOidcError('bad aud');
  }

  const nowS = now / 1000;
  const exp = numClaim(p, 'exp', true)!;
  const iat = numClaim(p, 'iat', true)!;
  const nbf = numClaim(p, 'nbf', false);
  if (exp + CLOCK_SKEW_S < nowS) throw new GithubOidcError('expired');
  if (iat - CLOCK_SKEW_S > nowS) throw new GithubOidcError('iat in future');
  if (nbf !== null && nbf - CLOCK_SKEW_S > nowS) throw new GithubOidcError('not yet valid');

  const repositoryId = strClaim(p, 'repository_id');
  if (repositoryId !== config.repositoryId) throw new GithubOidcError('bad repository_id');
  const environment = strClaim(p, 'environment');
  if (environment !== config.environment) throw new GithubOidcError('bad environment');
  const jobWorkflowRef = strClaim(p, 'job_workflow_ref');
  if (!workflowRefAllowed(jobWorkflowRef, config.workflowRefs)) {
    throw new GithubOidcError('bad job_workflow_ref');
  }

  return {
    repository: typeof p.repository === 'string' ? p.repository : '',
    repositoryId,
    environment,
    jobWorkflowRef,
    sha: typeof p.sha === 'string' ? p.sha : undefined,
    runId: typeof p.run_id === 'string' ? p.run_id : undefined,
  };
}

/** `Authorization: Bearer <jwt>` ⇒ the jwt, else null. */
export function bearerToken(header: string | undefined | null): string | null {
  if (!header || !/^Bearer /i.test(header)) return null;
  const t = header.slice(7).trim();
  return t || null;
}
