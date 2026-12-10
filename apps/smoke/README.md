# @igt/smoke: Playwright smoke suite

Post-deploy checks against a **live** environment (staging or production). It
is deliberately **not** part of `nx run-many -t test`: its only target is
`smoke` (plus `typecheck`), because it needs a deployed Worker.

```bash
pnpm exec playwright install chromium          # once, from apps/smoke
SMOKE_ENV=staging \
SMOKE_BASE_URL=https://app.staging.igt.fyi \
SMOKE_SITE_URL=https://www.staging.igt.fyi \
  pnpm nx run @igt/smoke:smoke
```

## Configuration (environment only)

| Variable | Required | Meaning |
|---|---|---|
| `SMOKE_ENV` | yes | `staging` or `production` (`development` is accepted for a local `wrangler dev`). `/api/health` must report this environment. |
| `SMOKE_BASE_URL` | yes | App host, e.g. `https://app.staging.igt.fyi` |
| `SMOKE_SITE_URL` | yes | Public site host, e.g. `https://www.staging.igt.fyi` |
| `SMOKE_WORKER_NAME` | with a version id | `igt-api-staging` / `igt-api-production` |
| `SMOKE_VERSION_ID` | no | Pin requests to one Worker version via `Cloudflare-Workers-Version-Overrides: <worker>="<id>"`. Sent on every API-context request, and in the browser only on requests to the `SMOKE_BASE_URL` / `SMOKE_SITE_URL` origins (see below). Only honoured while that version is in the current deployment, even at 0%. |
| `SMOKE_OIDC_AUDIENCE` | for auth specs | `igt-smoke-staging` / `igt-smoke-production` |
| `SMOKE_API_PREFIX` | no | Defaults to `/api`. Set to the empty string for a bare `wrangler dev`, which serves the API at the root. |

The override is deliberately **not** set via Playwright's `extraHTTPHeaders`:
that would add a non-safelisted header to every browser request, including
third-party ones (Flutter's CanvasKit and fonts from gstatic), whose CORS
preflight fails and keeps the app from booting. `support/fixtures.ts` sends it
on the `request` / bearer API contexts, and routes it onto browser requests
for the target origins only.

Chromium only. CI retries once; reports are `test-results/junit.xml` and
`playwright-report/` (both gitignored).

## What it checks

1. `/api/health` is ok, names the expected environment, `config.secretsKek` is `ok` or `legacy`; `/api/health/db` is `up`.
2. The site host's `/` returns 200.
3. The web client loads signed out with no console errors and shows the welcome screen's buttons (found by role and name via Flutter's always-on semantics tree).
4. As the smoke user: list families and calendar events; create then delete a task rule (cleanup in `finally`).
5. `/api/ops/health` with the OIDC bearer: fails when `ok` is false (listing the failing critical checks); `warnings: true` only adds a test annotation.

The legacy `kylebjordahl.com` hosts are never probed (Bot Fight Mode there
cannot be bypassed).

## Authentication

`global-setup.ts`, when `ACTIONS_ID_TOKEN_REQUEST_URL` and
`ACTIONS_ID_TOKEN_REQUEST_TOKEN` exist, requests an OIDC token for
`SMOKE_OIDC_AUDIENCE`, masks it with `::add-mask::`, exchanges it at
`/api/auth/smoke-session`, and masks the returned session token too. Both live
only in the process environment: never on disk, in the HTML report or in JUnit.

If there is no OIDC environment (a local run, a fork PR) or `smoke-session`
returns 404 (no `SMOKE_USER_ID` provisioned yet), the authenticated specs skip
with the reason shown in the report; the unauthenticated specs still run. See
[AUTH.md § Probe auth](../../docs/AUTH.md#probe-auth-github-actions-oidc).

## Workflow placement (important)

The token's `job_workflow_ref` is the workflow file that **defines the job**
running the suite, not the caller. So the job must live in a trusted workflow
file (`deploy.yml`, `prod-check.yml`, ...) and cannot sit in a separate reusable
"smoke" workflow, unless that file is added to `GITHUB_OIDC_WORKFLOW_REFS` in
`apps/api/wrangler.jsonc`. The job also needs `permissions: id-token: write`
and the GitHub Environment named by `GITHUB_OIDC_ENVIRONMENT`.
