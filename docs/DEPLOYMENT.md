# Deployment & CI/CD

This project deploys the **API Worker** (Cloudflare Workers + D1) through GitHub
Actions:

| Trigger | Workflow | Target |
| --- | --- | --- |
| Every push to `main` (after CI passes; docs-only skipped) | `.github/workflows/deploy-staging.yml` | **staging** Worker, + TestFlight (staging flavor) if `mobile` is Nx-affected |
| A GitHub **Release** is *published* | `.github/workflows/deploy-production.yml` | **production** |
| Push / PR | `.github/workflows/ci.yml` | tests only (no deploy) |
| Every 4 hours (`23 */4 * * *`), on demand | `.github/workflows/prod-check.yml` | Playwright smoke suite against **production**; opens/closes a `prod-check` issue |

Both deploy workflows call the reusable `deploy.yml`, which builds the Flutter
web client, applies Terraform (durable infra), applies the D1 migrations, then
deploys the Worker for that environment: **staging** with a straight
`wrangler deploy`, **production** as a staged canary ramp (`wrangler versions
upload` + `versions deploy`, see "Production canary ramp" below). The **test gate lives
upstream**, not in `deploy.yml`: staging only runs after the `CI` workflow
succeeds for the commit (`deploy-staging.yml` keys off `workflow_run` and deploys
that exact SHA), and production re-verifies that both `CI` **and** the staging
deploy went green for the release commit before deploying
(`deploy-production.yml`'s `verify` job).

After the Worker deploys, **staging** runs the Playwright smoke suite
(`apps/smoke`, the `smoke-staging` job in `deploy.yml`) against
`app.staging.igt.fyi`; a red smoke fails the staging run. Production's `verify`
requires that staging run (smoke included) to have succeeded; there is no
minimum age, since the production canary ramp supplies the soak. See "Smoke tests and the production check" below (§14).

Wrangler owns the Worker **code + bindings** (`apps/api/wrangler.jsonc`);
Terraform owns the **durable infra** (the D1 database today; Queues / Email
Routing / KV later). Keep binding names in sync between the two.

---

## One-time setup

### 1. Cloudflare account + API token

1. Create / sign in to a Cloudflare account. Copy your **Account ID** (Dashboard
   → Workers & Pages → right sidebar, or any zone's overview).
2. Create an **API token** (My Profile → API Tokens → Create Token → *Custom*)
   with these permissions on your account:
   - **Account · Workers Scripts · Edit** (deploy the Worker)
   - **Account · D1 · Edit** (create DBs + apply migrations)
   - **Account · Queues · Edit** (delivery queue + dead-letter queue)
   - **Account · Workers R2 Storage · Edit** (Terraform state bucket; see §4)
   - **Zone · DNS · Edit** + **Zone · Workers Routes · Edit** *(only if you put
     the API on a custom domain — see §6)*
   - **Zone · Zone WAF · Edit** (edge rate limiting rules — see §9)
   - **Zone · Zone Settings · Edit** + **Zone · Email Routing Rules · Edit** on
     `igt.fyi` (inbound calendar replies — see §12)
   - **Zone · Zone Settings · Edit** (already listed above; also covers
     `always_use_https`, `min_tls_version` and HSTS on `igt.fyi` — see §13),
     **Zone · DNS · Edit** (DNSSEC) and **Zone · Bot Management · Edit** on
     `igt.fyi` (AI crawler controls — see §13). **New with the zone hardening:
     the staging `terraform apply` fails until these are granted.**
   - **Zone · Transform Rules · Edit** on `igt.fyi` (the version-affinity
     request-header rule for the production canary ramp, see "Production
     canary ramp"). **The staging `terraform apply` fails until it is granted.**
   Scope it to your account (and the specific zone, if using a custom domain).

### 2. GitHub repository secrets

Repo → Settings → Secrets and variables → Actions → **New repository secret**:

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | the token from §1 |
| `CLOUDFLARE_ACCOUNT_ID` | your account ID |

### 3. GitHub Environments (protection + the prod gate)

Repo → Settings → **Environments** → create **`staging-backend`**,
**`staging-testflight`**, **`staging-play`**, **`production-backend`**,
**`production-testflight`**, and **`production-play`**. Backend, TestFlight
and Play are separate Environments per stage so a required reviewer or branch
policy on one doesn't block the others, and their deployment histories
(Environments tab, Actions run sidebar) don't interleave — see §8 and §11 for
why each store upload is a separate job from its build.
- On **`production-backend`**, **`production-testflight`** and
  **`production-play`**, add yourself under **Required reviewers**. Publishing
  a release then pauses the respective prod deploy step until you approve it
  in the Actions run.
- (Optional) restrict each environment's deployment branches to `main` (and
  `v*` tags for the production environments, since releases are tag-triggered).
- Also create **`smoke-staging`** and **`smoke-production`**, the dedicated
  Environments for smoke/probe jobs (§14). **No required reviewers and no wait
  timer** (the scheduled production check must never stall on an approval).
  Deployment branches: `smoke-staging` -> `main` only; `smoke-production` ->
  `main` and tags `v*`. They carry no secrets. Their names are the OIDC
  `environment` claim the Worker checks (`GITHUB_OIDC_ENVIRONMENT`).
- Create **`canary-soak`** for the production ramp's waits (see "Production
  canary ramp"): a **60-minute wait timer**, no required reviewers, and
  deployment branches limited to `main` and tags `v*`. It is only ever the
  environment of a do-nothing job, so no probe or secret ever runs in it.

### 4. Terraform state backend (R2)

Terraform state lives in an R2 bucket via the S3-compatible backend.

1. Create the bucket once: `wrangler r2 bucket create igt-tfstate`
   (or Dashboard → R2). You also need an **R2 access key** (R2 → Manage API
   Tokens) for Terraform's S3 backend auth — export them in the Actions env as
   `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (add as repo secrets and pass
   them through if you enable the backend).
2. Uncomment the `backend "s3"` block in `infra/terraform/versions.tf` and set
   `<ACCOUNT_ID>`.
3. Create `infra/terraform/backend.staging.hcl` and `backend.production.hcl`
   (git-ignored) with the per-env state key, e.g. staging:
   ```hcl
   key = "envs/staging/terraform.tfstate"
   ```
   and production:
   ```hcl
   key = "envs/production/terraform.tfstate"
   ```

> Starting out, you can skip R2 and use **local state** (omit the backend block
> and the `-backend-config` flag). Fine for a solo prototype; move to R2 before
> collaborators or multiple CI runners touch the same state.

### 5. Create the D1 databases and record their IDs

The Worker binds D1 **by id**, so each environment's `database_id` must be a real
value in `apps/api/wrangler.jsonc` (the id is **not** secret — commit it).

1. Copy `staging.tfvars.example` → `staging.tfvars` and
   `production.tfvars.example` → `production.tfvars` (both git-ignored), filling
   `cloudflare_account_id`. (`cloudflare_api_token` comes from the
   `TF_VAR_cloudflare_api_token` env in CI.)
2. Create the databases:
   ```bash
   cd infra/terraform
   export TF_VAR_cloudflare_api_token=<token>
   terraform init            # add -backend-config=backend.staging.hcl if using R2
   terraform apply -var-file=staging.tfvars
   terraform output d1_database_id      # → paste below
   # repeat with production.tfvars (use a separate state / workspace)
   ```
   (Or create them by hand: `wrangler d1 create igt-staging`.)
3. Paste each id into `apps/api/wrangler.jsonc`, replacing
   `REPLACE_WITH_TERRAFORM_OUTPUT` under `env.staging` and `env.production`.
   Commit.

### 6. The KEK and other Worker secrets

Credentials (CalDAV passwords, Google tokens) are envelope-encrypted with a
**KEK**: `KEK_V1`, `KEK_V2`, … (`lib/secrets.ts`), versioned so old ciphertext
keeps decrypting after a rotation. Each stored `secrets` row remembers which
version encrypted it (`key_version` column), and `KEK_CURRENT_VERSION` names
which version encrypts *new* secrets (defaults to `1` if unset — fine until you
rotate for the first time).

**Every deployed env needs a key for the current version.** Without one the
Worker still boots and serves, but nothing can read or write a stored
credential: connecting a calendar account fails with `503 kek_unconfigured`, and
every feed and mirror silently skips. The deploy workflow refuses to ship an env
with no key at all — it checks `wrangler secret list` before deploying — and
`GET /api/health` reports which key is in play as `config.secretsKek`
(`ok` / `legacy` / `missing` / `invalid`, never any key material).

> Open `/api/health` in a **browser**, not with `curl`. The Cloudflare edge in
> front of both hostnames answers a plain `curl` with `403` before the request
> reaches the Worker, which is also why CI doesn't probe it after deploying.

For **version 1 only**, the pre-versioning `KEK` counts as that key: if `KEK_V1`
is unset but `KEK` is set, the Worker resolves version 1 through `KEK` and
reports `legacy`. `KEK_V1` always wins when both exist. See "Deployments from
≤ v0.8" below — that fallback exists because Worker secrets can't be read back.

`wrangler.jsonc` ships a **dev-only** `KEK_V1` in the top-level `vars`. Named
envs do **not** inherit those, so staging and production each need a real
secret:

```bash
# 32 random bytes, base64 — generate locally, never commit:
openssl rand -base64 32

cd apps/api
echo "<that-value>" | pnpm wrangler secret put KEK_V1 --env staging
echo "<another>"    | pnpm wrangler secret put KEK_V1 --env production
```

Then confirm it took by opening
<https://app.staging.igt.fyi/api/health> in a browser — expect
`"secretsKek":"ok"`.

A `wrangler secret` takes precedence over the same-named `vars` entry at
runtime. Use a **different** value per environment, and a different one again
from `COOKIE_SIGNING_KEY` below (the checked-in dev `vars` reuse values only
for convenience).

#### Deployments from ≤ v0.8 (the unversioned `KEK`)

Envelope encryption used to run off a single unversioned `KEK`, and
`encryptSecret` stamped every row `key_version = 1`. v0.9 split that into
versioned `KEK_V<n>`. The documented migration was "set `KEK_V1` to the value
your old `KEK` holds" — which is impossible: **Cloudflare Worker secrets are
write-only.** `wrangler secret list` and the dashboard show names only, and
there is no read endpoint, so nobody can recover that value to re-set it.

The Worker *can* still read its own `KEK` binding, so it resolves version 1
through `KEK` when `KEK_V1` is absent. Such an env needs **no action** — it
reports `legacy` on `/health` and works normally.

> ⚠️ **Never `wrangler secret delete KEK` on an env reporting `legacy`.** Its
> value is unrecoverable and it is the only key that decrypts credentials stored
> before v0.9. Deleting it orphans every one of them permanently — every
> connected account would have to be reconnected by hand.

To get such an env onto a key you control, **without** needing the old value:

1. `echo "<new random>" | pnpm wrangler secret put KEK_V2 --env <env>`
2. Set `KEK_CURRENT_VERSION` to `2` and deploy.

New secrets are then stamped version 2 under a key you hold; the old version-1
rows keep decrypting through the `KEK` fallback for as long as they exist. Note
that `tools/rotate-kek.ts` **can't** finish the job here — it runs outside the
Worker and needs the old key's value as input — so version-1 rows clear only as
those accounts are reconnected. Keep `KEK` set until
`select count(*) from secrets where key_version = 1` returns zero.

**COOKIE_SIGNING_KEY**. The Apple/Google web login redirect flows (`/auth/apple/*`,
`/auth/google/*`) stash a short-lived `state` (+ link-mode session reference) in a
signed cookie between the "start" and "callback" hops. That signing key is
**separate from the KEK** — signing a cookie and wrapping stored credentials are
unrelated cryptographic operations with different rotation needs, and coupling
them would mean rotating one drags the other along. `wrangler.jsonc` ships a
**dev-only** value in `vars`, same as `KEK_V1`; production must use a real
secret:

```bash
# 32 random bytes, base64 — generate locally, never commit:
openssl rand -base64 32

cd apps/api
echo "<that-value>" | pnpm wrangler secret put COOKIE_SIGNING_KEY --env staging
echo "<another>"    | pnpm wrangler secret put COOKIE_SIGNING_KEY --env production
```

Use a **different** key per environment, and never let it fall back to a
constant: if `COOKIE_SIGNING_KEY` is unset, the Apple/Google web `start` and
`callback` routes fail closed and return `501` (the same shape they already use
for an unconfigured provider) instead of signing with anything predictable.

> **Never set `ALLOW_DEV_TOKENS` on a deployed env.** It makes
> `POST /auth/magic-link/request` return the raw magic-link token, which is an
> unauthenticated "log in as any email address" primitive. It lives in the
> **top-level** `vars` (local `wrangler dev` + tests) and named envs don't
> inherit those, so staging/production are closed by default — keep it that way.
> See `docs/AUTH.md`.

**OPS_OPERATOR_USER_IDS**. The cross-tenant `/ops` dashboard (platform-wide
counts and trends — see `routes/ops.ts`) is opened with a normal app sign-in
(the `igt_session` cookie, same origin) by users whose `users.id` is listed in
this **non-secret** var — there's no platform-admin role, so it can't reuse
`requireAdmin`. It is a comma-separated list per env in `wrangler.jsonc`
(`vars` under `env.staging` / `env.production`), empty by default: **empty ⇒ no
human access** (CI's GitHub OIDC bearer still works, see `docs/AUTH.md`). A
signed-in user who isn't listed gets 403; nobody signed in gets 401 (a browser
opening `/ops/` gets a short page linking to the app).

Owner steps, once per env (the old `OPS_DASHBOARD_PASSWORD` secret is gone):

1. Sign in to the app in that env with the account you want as operator. Its
   id is shown at the bottom of the **Me** tab (**User ID**, with a copy
   button) — that's the easy path, and the only one for Sign in with Apple
   accounts that hide their email. Alternatively look it up yourself (you run
   this; it reads production data):

   ```bash
   cd apps/api
   pnpm wrangler d1 execute igt-staging    --env staging    --remote --command "select id, username, display_name from users"
   pnpm wrangler d1 execute igt-prod       --env production --remote --command "select id, username, display_name from users"
   ```

   (Use the `database_name` from `wrangler.jsonc` if yours differs.)
2. Put the id(s) in `OPS_OPERATOR_USER_IDS` for that env in `wrangler.jsonc`
   (`"id1,id2"`) and deploy.
3. Delete the now-unused secret:

   ```bash
   pnpm wrangler secret delete OPS_DASHBOARD_PASSWORD --env staging
   pnpm wrangler secret delete OPS_DASHBOARD_PASSWORD --env production
   ```

Until step 2 is deployed, `/ops` is reachable only by CI (OIDC).

**`GET /ops/health`** (same auth as the rest of `/ops`) is the machine-readable
health check for external probes. It always answers HTTP 200 — a failing check
is data, and the caller decides — with `{ ok, warnings, time, checks }`. Each
check is `{ ok, severity, value, threshold }`; thresholds are constants at the
top of `routes/ops.ts`. Top-level `ok` is true when every **critical** check
passes; `warnings` is true when any **warning** check fails (a large install
always has a few broken user feeds/targets, so those must not turn the platform
red).

| check | severity | fails when |
| --- | --- | --- |
| `cronTick` | critical | no family has finished a cron tick in 30 min |
| `staleFamilies` | critical | a family's last tick is older than 45 min, or it never ticked and was created over 45 min ago (up to 20 listed, `count` is the total) |
| `kek` | critical | the envelope-encryption key is unusable (same rule as `/health`) |
| `failingFeeds` | warning | non-paused feeds with `consecutiveFailures >= 3`: at least 2 **and** over 25% |
| `mirrorFailures` | warning | target calendars whose latest mirror pass failed in the last hour: at least 2 **and** over 25% |

Warning checks report `{ count, total, ratio }`. Liveness is
`families.last_tick_at`, stamped by `runFamilyTick` at the end of every tick that
wasn't skipped, whether or not a stage failed. One row per family, so the
queries are bounded by family count, not history. The migration that adds the
column stamps existing families with the migration time, so they are not all
stale until the first tick after a deploy.

**Request telemetry (Analytics Engine)**. Staging and production write one
Workers Analytics Engine data point per API request — route *pattern* (never
the concrete path, so no ids), method, client kind (`web` / `native` / `other`),
status class and latency — to the `ANALYTICS` binding
(`middleware/telemetry.ts`). Datasets are `igt_ops_staging` / `igt_ops_prod`; they
are created on the first write, so there is nothing to provision in Terraform.
Analytics Engine needs Workers Paid and is billed on usage above the plan's
included allowance; data is kept for 90 days. Each point also carries the
serving Worker version id (blob5, from the `CF_VERSION_METADATA` `version_metadata`
binding; `unknown` where unbound), and `runFamilyTick` logs the version at its
start and end. `GET /ops/versions?minutes=N` (default 60, 5–1440) reports requests,
5xx rate and p95 latency per version id, for judging a canary; like
`/ops/requests` it returns `configured: false` until the read-side secrets are set. `/health*` and `/ops*` aren't
recorded, and local dev and tests leave `ANALYTICS` unbound, which makes
telemetry a no-op.

A Worker can only *write* to its dataset. The `/ops` API-traffic charts read it
back through Cloudflare's account-level SQL API, which needs two more secrets
per env (`OPS_ANALYTICS_DATASET` is already a `var` in `wrangler.jsonc`; keep it
equal to the binding's dataset):

```bash
# Create an API token: dash.cloudflare.com → My Profile → API Tokens → Create
# Token → Custom. Permission: Account › Account Analytics › Read, scoped to this
# account. Read-only; it can't touch the Worker or its data.
cd apps/api
echo "<account id>" | pnpm wrangler secret put CF_ACCOUNT_ID --env staging
echo "<api token>"  | pnpm wrangler secret put CF_ANALYTICS_API_TOKEN --env staging
# …and the same for --env production.
```

Either secret unset ⇒ requests are still recorded, and only the API-traffic
section of `/ops` says it isn't configured (the D1 charts are unaffected). A
rejected query (bad token, wrong account) shows the upstream error there
instead. Counts are `SUM(_sample_interval)` — Analytics Engine samples under
load and that column is the weight that undoes it — so treat busy-route numbers
as estimates.

#### Rotating the envelope-encryption KEK

Rotation adds a new `KEK_V<n>` without ever invalidating already-stored
secrets. Order matters — always set the new key *before* pointing new writes
at it:

1. Generate a new key (`openssl rand -base64 32`) and set it as
   `KEK_V<n>` (n = current version + 1) via `wrangler secret put KEK_V<n>
   --env <env>`, **without** touching `KEK_CURRENT_VERSION` yet. At this
   point both the old and new keys are configured, but everything still
   encrypts (and decrypts) with the old version.
2. Bump `KEK_CURRENT_VERSION` to `<n>` (a `var`, or `wrangler secret put
   KEK_CURRENT_VERSION --env <env>` also works — either is read the same way)
   and deploy. New secrets now encrypt under `KEK_V<n>`; existing rows keep
   decrypting fine because `decryptSecret` looks up the key by each row's own
   `key_version`.
3. Run the sweep script to re-encrypt every row still on an older version:
   ```bash
   CLOUDFLARE_ACCOUNT_ID=<account id> \
   CLOUDFLARE_API_TOKEN=<token with D1 edit perms> \
   D1_DATABASE_ID=<the deployed DB's database_id, from wrangler.jsonc> \
   KEK_V1=<old key> KEK_V<n>=<new key> KEK_CURRENT_VERSION=<n> \
     node tools/rotate-kek.ts
   ```
   It's safe to re-run — rows already on the current version are skipped, and
   a failure decrypting/re-encrypting one row is logged and doesn't abort the
   sweep.
4. Once a re-run reports zero rows remaining below the current version,
   remove the old `KEK_V<n-1>` secret (`wrangler secret delete KEK_V<n-1>
   --env <env>`). Until then, keep it configured — `decryptSecret` still needs
   it for any row the sweep hasn't reached, and a missing version throws a
   distinct `KekVersionNotConfiguredError` (logged by
   `resolveAccountCredential`) rather than silently failing.

### 7. Host layout (one Worker serves the app, the site, and the legacy host)

Each environment's one Worker serves several hostnames and picks what to serve
from the request's host (`hostRole` in `apps/api/src/index.ts`):

| Host | Staging | Production | Serves |
| --- | --- | --- | --- |
| app (`PUBLIC_ORIGIN`) | `app.staging.igt.fyi` | `app.igt.fyi` | `/api/*` → the API (prefix stripped); `/.well-known/apple-app-site-association`; everything else → the Flutter **web client** at the root (SPA fallback). `/legal/*` and the old `/app/*` prefix 301 away. |
| site (`SITE_ORIGIN`) | `www.staging.igt.fyi` | `www.igt.fyi` | `/` → the public homepage (`lib/home.ts`; Google's OAuth verification reviews it); `/legal/privacy`, `/legal/terms` → the Privacy Policy / Terms of Service from `apps/api/legal/*.md`. `/legal` itself 301s to `/` (from every host). Anything else 301s to the app host. |
| alias (any other routed host) | `staging.igt.kylebjordahl.com` | `igt.kylebjordahl.com`, `igt.fyi` | `/api/*` and the AASA, as before — **installed app builds before the domain move call this host's `/api`, so never remove its route**. `/` and `/legal/*` 301 to the site; everything else (incl. `/app/…`) 301s to the same path on the app host, so already-sent invite and sign-in links (`/app/#invite=…`) still land, with the fragment carried across by the browser. Invite and magic links *requested* through this host (by an older app build) stay on its `/app/`, the only path that build claims for Universal Links (`lib/hosts.ts#appLinkBase`). A web sign-in started here is sent to the app host first, where its callback lands. |

This is wired in `apps/api/wrangler.jsonc` per env:
- **custom-domain routes** for every host above, and `PUBLIC_ORIGIN` /
  `SITE_ORIGIN` naming the app and site hosts;
- an **`assets`** binding (`directory: ./public`, `binding: ASSETS`,
  `run_worker_first: true` — so the host routing sees every request; without it
  `www.…/index.html` would serve the web app). CI runs
  `flutter build web --base-href / --dart-define=API_BASE_URL=/api` and stages
  it as `apps/api/public/` before `wrangler deploy`, so the web client calls
  the API on the **same origin** at `/api`.

The routing is gated on the `ASSETS` binding, so local `wrangler dev` and the
tests (no binding) still serve the API directly at the root.

**Prerequisites:**
1. Both zones (`igt.fyi` and the legacy `kylebjordahl.com`) must be on
   **Cloudflare** in this account — `custom_domain: true` provisions each
   hostname's DNS record + TLS cert automatically (deeper names like
   `app.staging.igt.fyi` included — the custom domain gets its own
   certificate), and a deploy naming a host in a zone the account doesn't have
   fails. Delete any existing DNS record for those hostnames first (a
   registrar's parking CNAME, say): a custom domain can't be created over one.
2. The API token needs **Zone · DNS · Edit**, **Zone · Workers Routes · Edit**
   and **Zone · Zone WAF · Edit** on both zones (in addition to the account
   scopes in §1).
3. **Native clients** aren't same-origin — they're built with
   `--dart-define=API_BASE_URL=https://app.igt.fyi/api` (staging:
   `https://app.staging.igt.fyi/api`; see `deploy.yml`).

Web sessions are a host-only cookie, so a browser that was signed in on the
legacy host signs in once more on the app host. Native sessions are bearer
tokens and don't care which host they're sent to.

**Telling the two apart:** every client build (web and iOS) also gets
`--dart-define=APP_ENV=staging|production`. Staging draws a small amber "BETA"
ribbon across the app's top-right corner (`apps/mobile/lib/widgets/env_ribbon.dart`);
production and local builds don't. Because `APP_ENV` is baked into the bundle,
the CI web-client cache is keyed per environment — keep it that way.

### 8. iOS / TestFlight (staging + production)

`deploy.yml` splits the TestFlight push across two macOS jobs so the backend
deploy and the (slow) iOS build stay parallel, while the actual TestFlight
push only happens once the backend is known-good:
- `testflight-build` archives and signs the mobile app's flavor for the
  target environment (`staging` → `com.kylebjordahl.igt.staging`,
  `production` → `prod` flavor / `com.kylebjordahl.igt`) whenever the
  `mobile` Nx project is affected, and uploads the resulting `.ipa` as a
  workflow artifact. It runs in parallel with `deploy` — it doesn't wait on
  it.
- `testflight-upload` downloads that artifact and pushes it to TestFlight.
  It needs **both** `testflight-build` and `deploy` to succeed, so a broken
  backend deploy can never be fronted by a new TestFlight build — but since
  only this short upload step (not the full archive/sign) waits on `deploy`,
  the deploy doesn't meaningfully slow down.

Signing is **manual** (a distribution `.p12` + an App Store provisioning
profile), not Xcode-managed — headless `-allowProvisioningUpdates` is flaky;
a pinned profile name is deterministic.

**Marketing version** (`--build-name`, i.e. `CFBundleShortVersionString` on
iOS) is computed once, by a dedicated `version` job that runs before
`deploy` and `testflight-build`, per environment:
- **production** always ships the exact version of the GitHub Release that
  triggered the deploy — it reads the version tag on the released commit
  (`git tag --points-at HEAD`) directly, so it can never drift from what the
  release says.
- **staging** deploys ahead of any release, so it guesses the *next* version:
  it bumps the latest tag using Conventional Commits found since that tag
  (`feat` → minor, `fix`/anything else → patch, `!` or `BREAKING CHANGE` →
  major). When that can't be determined semantically (no tag yet, or nothing
  since it is in Conventional Commits form), it falls back to the last tag
  plus the commit count and short hash since it — the plain `git describe`
  form (`0.0.0` stands in for "no tag yet").

That single computed value is shared — via job outputs — by **both** the iOS
build (`testflight-build`'s `flutter build ipa --build-name=...`) **and** the
web client build (`deploy`'s `flutter build web --build-name=...`), so the web
client and the iOS app always show the same marketing version for a given
workflow run. The web client's `version.json` (what `package_info_plus` reads
at runtime for the "Me → Help & about" screen) is re-stamped with this run's
version + build number in a dedicated step that runs **even when the cached
web bundle is restored instead of rebuilt** — that JSON file isn't part of
the compiled JS/wasm, so refreshing it is cheap and doesn't require busting
the build cache.

The same computed value is also what backs the auto-managed draft release
(`draft-release` job, `deploy-staging.yml`, see "Day-to-day flow" below) —
one script, read by both, so the tag a human eventually publishes can never
drift from the version staging testers already saw.

The build number (`--build-number`, `CFBundleVersion` on iOS) is unrelated and
stays `github.run_number` on both platforms — the two are independent
version fields, and `github.run_number` already guarantees the "same build
number for the same workflow run" property on its own.

A `check-mobile-changed` job (ubuntu runner) gates `testflight-build`: it
looks up the commit of the last `Deploy <env>` run whose `TestFlight →
<env>` job (`testflight-upload`) actually succeeded for that same
environment (via the GitHub API), then runs `nx show projects --affected
--base=<that commit> --head=<this commit>` and checks whether `mobile` is in
the result. This is base/head aware — unlike a plain `git diff` against the
immediate parent commit, it correctly catches mobile changes accumulated
across several commits since the last real build. Staging and production are
tracked independently (each has its own last successful build, since staging
deploys on every push to `main` but production only on a published release).
`testflight-build` depends on that job's output at the **job level** (`if:
needs.check-mobile-changed.outputs.changed == 'true'`), so a no-op shows up
in the Actions UI as **skipped**, not a false green success — and
`testflight-upload` (needing `testflight-build`) skips right along with it.

**One-time setup, all done by hand (not code):**

1. **App Store Connect app record** for each bundle id — `com.kylebjordahl.igt.staging`
   and `com.kylebjordahl.igt` (App Store Connect → My Apps → **+** → New App).
2. **App Store Connect API key** (App Store Connect → Users and Access →
   Integrations → App Store Connect API → **Generate API Key**, role
   *App Manager*). Save the **Issuer ID**, **Key ID**, and download the `.p8`
   — the `.p8` can only be downloaded once. One key (account-level) covers
   both apps.
3. **Distribution signing assets**:
   - An **Apple Distribution** certificate (Apple Developer portal, or Xcode →
     Settings → Accounts → Manage Certificates), exported from Keychain Access
     as a password-protected `.p12`. Team-wide — one cert covers both flavors.
   - An **App Store** (not Ad Hoc/Development) provisioning profile **per
     bundle id**. Each profile's **name** must match the
     `PROVISIONING_PROFILE_SPECIFIER` in its flavor's release xcconfig and the
     `provisioningProfiles` entry in its `ExportOptions-*.plist`:

     | Flavor | Bundle id | xcconfig | ExportOptions | Profile name |
     | --- | --- | --- | --- | --- |
     | `staging` | `com.kylebjordahl.igt.staging` | `Flutter/stagingRelease.xcconfig` | `ExportOptions-staging.plist` | `IGT Staging App Store` |
     | `prod` | `com.kylebjordahl.igt` | `Flutter/prodRelease.xcconfig` | `ExportOptions-prod.plist` | `IGT App Store` |
4. **GitHub secrets** (repo-level; shared across environments except the
   per-flavor profile):

   | Secret | Contents |
   | --- | --- |
   | `IOS_DIST_CERT_P12_BASE64` | `base64 -i dist.p12 \| pbcopy` |
   | `IOS_DIST_CERT_PASSWORD` | the `.p12` export password |
   | `IOS_STAGING_PROFILE_BASE64` | `base64 -i staging_appstore.mobileprovision \| pbcopy` |
   | `IOS_PROD_PROFILE_BASE64` | `base64 -i prod_appstore.mobileprovision \| pbcopy` |
   | `APP_STORE_CONNECT_KEY_ID` | ASC API Key ID from step 2 |
   | `APP_STORE_CONNECT_ISSUER_ID` | ASC API Issuer ID from step 2 |
   | `APP_STORE_CONNECT_API_KEY_P8` | contents of the `.p8` from step 2 |

   `deploy-staging.yml` passes the staging profile through; `deploy-production.yml`
   passes the prod profile through — both share the rest.

Once the secrets exist, the next deploy (staging on push to `main`, production
on a published release) where `mobile` is Nx-affected builds and uploads a
TestFlight build automatically for that environment's flavor — no further
action needed per-release. Add internal/external testers in App Store Connect
→ TestFlight the first time each app's build lands.

### 9. Edge rate limiting (Cloudflare Rate Limiting rules)

The Worker already enforces app-layer, per-identity rate limits and refresh
cooldowns (`apps/api/src/routes/auth.ts`'s `MagicLinkCapExceededError`,
`apps/api/src/routes/feeds.ts`'s 60s manual-refresh cooldown — issue #142
items 2-5). Terraform adds a cheap edge-layer backstop
(`cloudflare_ruleset.rate_limiting`, `infra/terraform/main.tf`) that blocks
abusive traffic by source IP before it reaches the Worker at all:

- `POST /api/auth/*` — ~6 requests/min/IP (`period`/`requests_per_period`
  values are pinned by plan entitlements — see below — to 1 request per 10s).

**This zone's plan only supports one simple rate-limiting rule, full stop —
not one per endpoint group, and not both combined into one.** Discovered the
hard way across three iterations:

1. Two separate rules (auth at 5/min, feed-refresh at 2/min) — rejected: a
   400 (code 50001) "exceeded the maximum number of rules in the phase
   http_ratelimit: 2 out of 1".
2. Consolidated into **one** rule with an `or`-combined expression spanning
   both endpoint groups — rejected with the *exact same* "2 out of 1" error,
   despite being a single `rules[]` entry. Ruled out every "something's
   already occupying the slot" theory first (the zone's and account's full
   ruleset listings were empty for this phase, and
   `GET /zones/:id/rulesets/phases/http_ratelimit/entrypoint` 404'd — no
   entrypoint existed at all), then confirmed directly against the Rulesets
   API: a rule with *only* the auth condition (no `or`) passed the count
   check where the OR'd version never did. Cloudflare's rate-limit counting
   apparently needs a separate counter per distinct match branch, and this
   plan's "1 rule" entitlement is really "1 counter" — the two endpoint
   groups can't share a rule via `or` any more than as two separate rules.
3. Testing that isolated auth-only rule surfaced a *third* restriction:
   `period` and `mitigation_timeout` are pinned to exactly **10** (seconds)
   on this plan — `period: 60` 400'd with "not entitled to use the period
   60, can only use a period among [10]".

With room for exactly one simple rule, auth gets it — the more
exposure-prone target for an IP-based backstop (credential-stuffing/
enumeration spread across many accounts from one IP isn't something the
per-identity `MagicLinkCapExceededError` alone catches). Feed-refresh relies
entirely on the 60s manual-refresh cooldown above — already an IP-agnostic,
per-feed limit tighter than anything the edge could add. If the zone's plan
is ever upgraded to one with a higher `http_ratelimit` rule count, `main.tf`
can go back to a rule (or two) covering feed-refresh as well.

`action_parameters.response` returns the same JSON body the Worker's own
auth rejection would (`{"error":"too_many_requests"}`), not Cloudflare's
default HTML block page.

Unlike the D1/Queue resources above, this rule is **zone-scoped**, so it
needs the zones backing the custom domains (§7) — set `cloudflare_zone_id`
(the legacy `kylebjordahl.com` zone) and `cloudflare_igt_fyi_zone_id` (the
`igt.fyi` zone; its own ruleset, `rate_limiting_igt_fyi`) in your `*.tfvars`
for a local apply (find it on the zone's Overview page in the
dashboard) and make sure the API token has the **Zone · Zone WAF · Edit**
permission from §1. If you haven't set up a custom domain yet, this resource
has nothing to attach to — hold off on `terraform apply` for it until §7 is
done.

**CI needs these too, as repo secrets**: `deploy.yml` passes them to Terraform
as `TF_VAR_cloudflare_zone_id: ${{ secrets.CLOUDFLARE_ZONE_ID }}` and
`TF_VAR_cloudflare_igt_fyi_zone_id: ${{ secrets.CLOUDFLARE_IGT_FYI_ZONE_ID }}`.
Since staging and production share each zone (§7), one repo-level secret per
zone covers both environments — set them once (Settings → Secrets and
variables → Actions). The `cloudflare_zone_id` variable has no default, and
the `terraform apply` step runs with `-input=false`, so a missing secret now
fails the "Terraform apply" step immediately with a clear "no value for
required variable" error instead of hanging: Terraform's interactive prompt
for a missing required variable blocks forever on a GitHub Actions runner,
which has no stdin to answer it — that's what happened before `-input=false`
was added, when this variable was introduced without the CI secret to back
it and staging deploys hung for over an hour with no error until manually
cancelled.

**The ruleset is a cross-environment singleton, only ever created by
staging's state.** Staging and production apply from two *independent*
Terraform states (`backend.staging.hcl` / `backend.production.hcl`, different
state keys) but — per the above — resolve the exact same `cloudflare_zone_id`.
The "one ruleset per zone in the `http_ratelimit` phase" ceiling is enforced
by Cloudflare **per zone**, not per Terraform state, and the rule's
expression has no host condition, so a single ruleset already covers
`POST /api/auth/*` on both hostnames. `main.tf` therefore guards the resource
with `count = var.environment == "staging" ? 1 : 0`: production's plan
doesn't touch it at all. This was found the hard way — v0.11.0 was the first
production release to carry this resource, and its `terraform apply` failed
with `400 exceeded maximum number of zone rulesets for phase http_ratelimit
(code 20217)` because staging had already claimed the zone's only slot on an
earlier push to `main`. If the zone ever moves to a plan with a higher
`http_ratelimit` ruleset count, `main.tf` could give production its own
(functionally redundant, since it's zone-wide either way) copy — no need to
until then.

### 10. Push notifications (APNs)

The daily "outstanding items" digest is sent straight from the Worker to APNs
with a token-based (JWT) provider connection — one `.p8` auth key covers every
bundle id and both APNs environments, and it doesn't expire annually the way a
push certificate would.

1. **Enable the Push Notifications capability** on *both* App IDs in the Apple
   Developer portal — `com.kylebjordahl.igt` and `com.kylebjordahl.igt.staging`.

2. **Create the APNs auth key**: Certificates, Identifiers & Profiles → Keys →
   ✚ → check **Apple Push Notifications service (APNs)** → Continue → Register,
   then **Download** the `.p8`. Apple only lets you download it once. Note the
   **Key ID** (the 10 characters in `AuthKey_XXXXXXXXXX.p8`); the **Team ID** is
   the same `WG5R9LUU9X` already in `wrangler.jsonc`.

3. **Re-issue both App Store provisioning profiles** so they include the push
   entitlement, and update the `IOS_STAGING_PROFILE_BASE64` /
   `IOS_PROD_PROFILE_BASE64` repository secrets (step 8). ⚠️ Do this **with**
   the change that adds `aps-environment` to `ios/Runner/Runner.entitlements` —
   an entitlement the profile doesn't grant fails `testflight-build` at the
   signing step.

4. **Set the Worker secrets**, per environment:
   ```bash
   cd apps/api
   wrangler secret put APNS_KEY_P8 --env staging   # paste the whole PEM, BEGIN/END lines included
   wrangler secret put APNS_KEY_ID --env staging
   # …then the same two with --env production
   ```
   `APNS_TEAM_ID` is a plain `var` in `wrangler.jsonc` (it isn't secret).

`lib/apns.ts`'s `getPusher(env)` **fails closed**: unless all three of
`APNS_KEY_P8` / `APNS_KEY_ID` / `APNS_TEAM_ID` are set it returns a capture-only
`DevPusher` that logs the digest instead of sending it. So a half-configured
environment degrades to "no pushes" rather than throwing on every cron tick.

**Sandbox vs production.** A device token is only routable through the APNs host
matching the `aps-environment` the build was signed with — cross them and every
send is a `BadDeviceToken`. The value comes from a single `APS_ENVIRONMENT`
xcconfig var per flavor (`development` for Debug, `production` for
Profile/Release); `Runner.entitlements` signs with it and `Info.plist` surfaces
it as `IGTApsEnvironment`, which the app reports when registering. One source of
truth, so the two can't drift.

**Local development can't send.** APNs speaks HTTP/2 only and `wrangler dev`
can't negotiate it, so local runs always get the `DevPusher`. Verify real
delivery on staging, on a **physical device** — the iOS Simulator never talks to
real APNs (it only accepts drag-and-dropped `.apns` files).

**The app-icon badge is live state, not an unread count.** A digest sets the
badge to what still needs a human (`UserDigest.actionable` — everything except
the tasks you're already covering), and two things take it back down again: the
app asks `GET /notifications/badge` for the current count whenever it comes to
the foreground or something is claimed/decided/resolved, and a schedule whose
window turns up empty pushes a **badge-only** payload (no alert, no sound,
`apns-priority: 5`) instead of staying completely silent — so a phone that never
gets opened still stops showing yesterday's number. That second one is the only
push this app sends without visible copy; it still needs the `badge`
authorization the app requests at registration.

**Where it runs.** The cron tick (`*/15 * * * *`) sweeps due schedules in
`scheduled.ts` → `dispatchDueDigests`, which claims each schedule's slot with a
conditional UPDATE and enqueues onto the existing `DELIVERY_QUEUE` (no new
Terraform-managed queue). Because the send time is compared against a 15-minute
tick, the client's time picker snaps to quarter hours.

### 11. Android / Google Play (staging + production)

Two Play Console app entries, one per flavor — `com.kylebjordahl.igt.staging`
and `com.kylebjordahl.igt` — so a staging merge exercises the exact signing
and upload path production depends on. `deploy.yml` mirrors the TestFlight
split of §8:
- `play-build` builds and signs the flavor's release **AAB** whenever the
  `mobile` Nx project is affected, and uploads it as a workflow artifact. It
  runs in parallel with `deploy`. Unlike iOS it needs no macOS runner.
- `play-upload` downloads that artifact and pushes it to the **internal**
  track. It needs both `play-build` and `deploy` to succeed.

Both environments publish to the *internal* track only. Promotion to closed,
open or production testing stays a deliberate click in the Play Console —
nothing in CI can put a build in front of real users on its own.

**The upload key.** Generate it once, locally; it is not in the repo and
cannot be regenerated:

```bash
keytool -genkeypair -v -keystore ~/igt-upload.jks \
  -alias upload -keyalg RSA -keysize 4096 -validity 10000
```

Keep the file and both passwords in your password manager. One key covers
both app entries — nothing requires separate upload certificates, and one key
is one thing to not lose. With Play App Signing enabled, losing it is
recoverable (Google can reset the upload certificate) but costs a support
round-trip; losing the *app signing* key would not be, which is exactly why
Google holds that one.

**Local release builds.** `android/app/build.gradle.kts` reads an optional,
gitignored `apps/mobile/android/key.properties`:

```properties
storeFile=/absolute/path/to/igt-upload.jks
storePassword=…
keyAlias=upload
```

Absolute path — Gradle does not expand `~`.

There is deliberately **no `keyPassword`**: it defaults to `storePassword`.
keytool has produced PKCS12 keystores by default since JDK 9, and PKCS12 has
no per-entry password — pass `-keypass` and keytool tells you it's ignoring it
(`Warning: Different store and key passwords not supported for PKCS12
KeyStores`), protecting the key with the store password instead. Only a legacy
`-storetype jks` keystore can hold a distinct key password; if yours is one,
set `keyPassword` here and add a matching fourth secret below.

Without that file, release builds fall back to the **debug** key so
`flutter build apk --release` still works for anyone who clones the repo. CI
never relies on that fallback: `play-build`
sets `IGT_REQUIRE_RELEASE_SIGNING=true`, which makes the build fail rather
than produce a debug-signed bundle, and then re-reads the signing certificate
off the finished AAB as a second check. Both guards exist because of what the
*first* upload does — see below.

**The three secrets** (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | `base64 -i ~/igt-upload.jks` |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_UPLOAD_KEY_ALIAS` | `upload` |

Any one of them empty fails `play-build` outright rather than falling back to
the debug key, so a half-finished setup turns the next staging deploy red.

**And two repository Variables** (same page, Variables tab — these identify,
they don't authorize, so they are not secrets):

| Variable | Value |
| --- | --- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/github/providers/i-got-that` |
| `GCP_PLAY_SERVICE_ACCOUNT` | `play-publisher@<project-id>.iam.gserviceaccount.com` |

Repository-level variables resolve inside a reusable workflow without being
passed through; *environment*-level ones would not, so these must be set at
the repository level.

**The service account — no key.** `play-upload` authenticates with **Workload
Identity Federation**: GitHub's OIDC token is exchanged for a short-lived
token impersonating the service account, so there is no downloadable JSON key
to leak or rotate. That is also the only option available on an organization
carrying the `iam.disableServiceAccountKeyCreation` policy, which Google
enables by default for new organizations.

This needs no support from the upload action — it builds a bare
`new google.auth.GoogleAuth({scopes})`, i.e. Application Default Credentials,
and ADC treats the `external_account` file `google-github-actions/auth` writes
as a first-class credential type.

One-time setup, from a shell with `gcloud` authenticated as a project owner:

```bash
PROJECT_ID=your-project-id
REPO=kylebjordahl/i-got-that
POOL=github
PROVIDER=i-got-that
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
SA=play-publisher@$PROJECT_ID.iam.gserviceaccount.com

gcloud services enable \
  iamcredentials.googleapis.com sts.googleapis.com androidpublisher.googleapis.com \
  --project="$PROJECT_ID"

gcloud iam service-accounts create play-publisher \
  --project="$PROJECT_ID" --display-name="Play publisher (CI)"

gcloud iam workload-identity-pools create "$POOL" \
  --project="$PROJECT_ID" --location=global --display-name="GitHub Actions"

# The attribute condition is required, not optional: Google rejects a provider
# on a well-known public issuer without one. Without it, *any* GitHub repo
# anywhere could exchange a token against this provider.
gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global --workload-identity-pool="$POOL" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository == '$REPO'"

# Let only this repository's workflows impersonate the service account.
gcloud iam service-accounts add-iam-policy-binding "$SA" \
  --project="$PROJECT_ID" --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository/$REPO"

echo "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"
echo "GCP_PLAY_SERVICE_ACCOUNT=$SA"
```

Then Play Console → Users and permissions → Invite user → paste `$SA` →
grant **Release apps to testing tracks** on both apps. That permission covers
testing-track releases and explicitly cannot publish to production, which is
the scope we want. Permission changes take a few minutes to propagate; a fresh
invite that 401s usually just needs another try.

The federation is scoped by repository. To tighten it further — say, only
`refs/heads/main` — add `attribute.ref=assertion.ref` to the mapping and
`&& assertion.ref == 'refs/heads/main'` to the condition, and extend the
`principalSet` accordingly.

**The first upload of each app must be done by hand.** The Play Developer API
refuses to create a release for an app that has never had one, so
`play-upload` cannot bootstrap a new entry — build the bundle locally
(`flutter build appbundle --flavor staging`) and upload it through the
console once per app. Two things become permanent at that moment:

- **the package name** binds to that app entry. Build with the wrong
  `--flavor` and the entry is stuck on the wrong id forever; the only fix is
  deleting it and starting over.
- **the upload certificate** binds too. A debug-signed first upload is not
  something you can quietly correct.

**Then, and only then**, the OAuth fingerprints: Play Console → Test and
release → Setup → **App signing** gives you the Play App Signing SHA-1 — which
does not exist before that first upload — alongside your upload key's.

A Cloud Console Android OAuth client holds exactly **one** package name + SHA-1
pair, so each fingerprint needs its own client (all carrying the same package
name). Per flavor:

| SHA-1 | Needed |
| --- | --- |
| debug keystore | already registered — keeps `flutter run` working |
| **Play App Signing** | **required**: Play re-signs every artifact it distributes, so this is the certificate a tester's device actually presents |
| upload key | only to sideload a locally built *release* APK |

Registering the upload key but not the Play App Signing key is the classic
"works over USB, `ApiException: 10` from the internal track" failure. The
clients themselves are write-only — nothing in the app or the Worker ever
references their ids (see docs/AUTH.md's "Why two audiences").

**versionCode** comes from `--build-number=${{ github.run_number }}`, the same
monotonic value TestFlight uses. Play requires it to strictly increase per
package; a repo-wide run number satisfies that for both packages without
querying Play for the current high-water mark.

---

### 12. Outbound email (email invite outputs)

Email invite outputs and magic-link sign-in send through Cloudflare Email
Service via the `send_email` binding `EMAIL`, which is declared for `staging`
and `production` in `wrangler.jsonc`. Without the binding both are off: adding
an output, or requesting a sign-in link, returns `503 email_disabled` (local dev
and tests hand the token back as `devToken` instead).

**Do steps 1–3 before merging a change that adds the binding.** Until then the
Worker can't send, and nobody has checked whether a deploy that declares the
binding is accepted before them.

1. **Workers Paid plan** (Workers & Pages → Plans). The free plan can only mail
   addresses verified in your own Cloudflare account.
2. **Onboard the sending domain**: Compute → Email Service → Email Sending →
   *Onboard Domain* for each sender domain (`igt.fyi`, and the legacy `igt.kylebjordahl.com`). Cloudflare writes and locks its
   own SPF, DKIM, DMARC and `cf-bounce` MX records. Don't also declare them in
   Terraform. Verification usually takes 5–15 minutes.
3. **Check the senders** match an onboarded domain: `ORGANIZER_EMAIL` is
   `noreply.staging@igt.fyi` (staging) and `noreply@igt.fyi` (production).
   Invites sent before the move to `igt.fyi` name
   `noreply@igt.kylebjordahl.com` as ORGANIZER, so updates and cancellations
   to them now come from a different organizer address. Keep
   `igt.kylebjordahl.com` onboarded as a sending domain anyway, so going back
   is only the `ORGANIZER_EMAIL` change. `PUBLIC_ORIGIN` must be set too:
   verification and unsubscribe links are built from it.
4. **Deploy staging** and try it: add an email output for your own address,
   confirm the link, claim a task, and check the invite arrives with SPF/DKIM
   passing and an *Unsubscribe* option in the mail client.
5. **Release to production.**

New accounts start on a small daily sending quota that grows with reputation;
ask Cloudflare support if it gets in the way. Cloudflare also keeps its own
suppression list (bounces, spam complaints) and refuses sends to those
addresses on its side.

**Unsubscribing** is handled by the app, not Cloudflare's list: every
verification and invite mail carries a link (and RFC 8058 one-click
`List-Unsubscribe` headers) to `/api/email/unsubscribe/<token>`. Opting out
stops everything from every output to that address, in every family, and
blocks new confirmation requests to it. The page it lands on offers an undo.

**Replies to the organizer** (accepting an invite) are received and dropped.
Every invite names `ORGANIZER_EMAIL` as ORGANIZER and asks for an RSVP, so
accepting one makes the recipient's calendar mail a reply to that address;
with nothing receiving mail there, the reply bounced back to whoever accepted.
Terraform enables Cloudflare Email Routing on `igt.fyi`
(`cloudflare_email_routing_dns`, in staging's state since the zone is shared)
and adds a Drop rule for each environment's organizer address
(`cloudflare_email_routing_rule.organizer_replies`). Enabling it makes
Cloudflare write and lock its own MX, SPF and DKIM records on the `igt.fyi`
apex; it doesn't touch the Email Sending records on `cf-bounce`. There is no
catch-all, so mail to any other `igt.fyi` address is rejected.

- **Before merging a change that adds these resources** (or a fresh account's
  first deploy), give the CI API token **Zone · Zone Settings · Edit** and
  **Zone · Email Routing Rules · Edit** on `igt.fyi` (§1). Without them the
  "Terraform apply" step fails and the deploy stops there.
- **Changing an organizer address** means changing its entry in
  `local.organizer_email` (`infra/terraform/main.tf`) along with
  `ORGANIZER_EMAIL`, or replies to it are rejected.
- **The legacy `igt.kylebjordahl.com` address can't get this.** Email Routing
  needs exclusive control of a zone's apex MX, and `kylebjordahl.com` receives
  iCloud mail. So accepting an invite sent before the move to `igt.fyi`
  (step 3), which names `noreply@igt.kylebjordahl.com` as ORGANIZER, still
  bounces, and going back to that sender would bring the bounces back.
- Replies are thrown away unread. Recording RSVPs means pointing the rule at
  the Worker instead (issue #10).

### 13. igt.fyi zone hardening (Terraform)

`infra/terraform/zone_hardening.tf` manages zone-wide security settings on
`igt.fyi`. Like the rate-limit ruleset and Email Routing (§9, §12) these are
**singletons: only staging's state manages them** (`count = var.environment ==
"staging" ? 1 : 0`), because both environments share the zone. Production's
plan never touches them.

**Owner step before the first apply:** add **Zone · Zone Settings · Edit**,
**Zone · DNS · Edit** and **Zone · Bot Management · Edit** (scoped to `igt.fyi`)
to the deploy API token (§1). Until then the staging "Terraform apply" step
fails on these resources.

What is enabled:

- `always_use_https = on`: plain-HTTP requests get a redirect to HTTPS.
- `min_tls_version = 1.2` (was 1.0). TLS 1.3 stays on. Clients older than TLS
  1.2 can no longer connect; the iOS/Android apps and current browsers are fine.
- **HSTS**, staged: `max_age = 86400` (1 day), `include_subdomains = false`,
  `preload = false`, `nosniff = true`. The short max-age makes a mistake cheap to
  undo. Plan: after a clean week raise `max_age` to 15552000 (6 months) in
  `zone_hardening.tf`. `include_subdomains` and especially `preload` are owner
  decisions: preload is effectively irreversible (browser lists take months to
  drop a domain), so it stays off.
- **DNSSEC**: `cloudflare_zone_dnssec.igt_fyi` signs the zone. It is **not
  active until the DS record is added at the registrar**. Read it from the
  `igt_fyi_dnssec_ds` Terraform output (or the dashboard: DNS → Settings →
  DNSSEC) and add it at the registrar; this is manual unless the registrar is
  Cloudflare. Remove the DS at the registrar before ever disabling DNSSEC, or
  validating resolvers will fail to resolve the domain.
- **AI crawler controls** (`cloudflare_bot_management.igt_fyi`):
  `ai_bots_protection = "block"` and Cloudflare-managed `robots.txt`, matching
  the `kylebjordahl.com` zone.

Deliberately **not** enabled or managed:

- **Bot Fight Mode** (`fight_mode` is pinned to `false`). It cannot be skipped
  by WAF rules, so it would block the CI smoke checks and possibly native API
  clients. (`kylebjordahl.com` has it on, which is why automated checks must not
  target those legacy hosts.)
- **Under Attack mode**: an interactive challenge on every request that breaks
  API clients and automation; reserve it for an active incident, by hand.
- **0-RTT**: replayable early data on a zone with state-changing `POST` APIs.
- **`ssl`** stays `full` and is not managed. The app/site hostnames are Worker
  custom domains, which have no origin to connect to, so `strict` would change
  nothing for them. Setting it would only matter for a future proxied record that
  points at a real origin, and then it should be decided with that origin.
- Settings already at a good value (`tls_1_3`, `browser_check`,
  `automatic_https_rewrites`, `email_obfuscation`) are left alone. The Free
  Managed Ruleset and L7 DDoS protection are already deployed by Cloudflare.

### 14. Smoke probes (GitHub OIDC)

CI probes authenticate to the Worker with a GitHub Actions OIDC token; there is
no shared secret to provision. The trust policy is non-secret vars in
`apps/api/wrangler.jsonc` (per env, already set), described in
[AUTH.md § Probe auth](AUTH.md#probe-auth-github-actions-oidc):

| Var | Staging | Production |
|---|---|---|
| `GITHUB_OIDC_AUDIENCE` | `igt-smoke-staging` | `igt-smoke-production` |
| `GITHUB_OIDC_ENVIRONMENT` | `smoke-staging` | `smoke-production` (reviewer-free GitHub Environments, see §3) |
| `GITHUB_OIDC_REPOSITORY_ID` | `1283609185` | `1283609185` |
| `GITHUB_OIDC_WORKFLOW_REFS` | `deploy.yml`, `deploy-staging.yml` @ main | `deploy.yml`, `deploy-production.yml` @ `v*` tags; `prod-check.yml` @ main and `v*` tags |
| `SMOKE_USER_ID` | `""` until step below | `""` until step below |

Workflows that mint a token need `permissions: id-token: write`, must run their
probe job in the GitHub Environment named by `GITHUB_OIDC_ENVIRONMENT`, and
request audience `igt-smoke-<env>`. The token's `job_workflow_ref` is the file
that **defines the job**, which is why the probe jobs live in `deploy.yml` and
`prod-check.yml` (the files the Worker trusts) and share their steps through the
composite action `.github/actions/smoke`, not a separate reusable workflow.

#### Smoke tests and the production check

- **Staging**: after `deploy`, the `smoke-staging` job in `deploy.yml` (GitHub
  Environment `smoke-staging`) installs Chromium (browser cache keyed on the
  pinned Playwright version), runs `pnpm nx run @igt/smoke:smoke` against
  `app.staging.igt.fyi` / `www.staging.igt.fyi`, and uploads the HTML report as
  an artifact. Staging is still a straight `wrangler deploy`: the smoke runs
  *after* the new code is live, so it detects a bad deploy rather than
  preventing one. A failure fails the staging run (and `verify` refuses to
  promote that SHA).
- **Production check** (`prod-check.yml`): the same suite against
  `app.igt.fyi` / `www.igt.fyi` (Environment `smoke-production`) every 4 hours,
  on `workflow_dispatch`, and callable with `workflow_call`. It includes
  `/api/ops/health`. On failure it opens a GitHub issue labelled `prod-check`
  (or comments on the open one) with the run link and the failing tests; on the
  next green run it comments and closes it. The `prod-check` label is created
  on first failure if missing. The suite never probes the legacy
  `kylebjordahl.com` hosts (Bot Fight Mode there).
- Reports: the Actions run's `smoke-report-*` artifact holds the Playwright HTML
  report and `junit.xml`. Tokens are masked by the suite and never written to
  them.

**Manual owner steps for the smoke/check pipeline:**

1. Create GitHub Environments `smoke-staging` and `smoke-production` (§3): no
   reviewers; deployment branches `main` (and `v*` tags for production).
2. Create GitHub Environment `canary-soak` (§3): 60-minute wait timer, no
   reviewers; deployment branches `main` and tags `v*`. The production ramp
   needs it (see "Production canary ramp").
3. Create the smoke account (below) in each env. Until then the authenticated
   specs skip and only the unauthenticated + `/ops/health` checks run.
4. After merging, **deploy staging and production once** so the new
   `GITHUB_OIDC_ENVIRONMENT` values reach the Workers. Until production is
   redeployed, its OIDC checks fail the `environment` claim (and the first
   scheduled `prod-check` will open an issue).

The smoke suite itself is the Nx project `apps/smoke` (Playwright, see its
[README](../apps/smoke/README.md)); run it with `pnpm nx run @igt/smoke:smoke`
and `SMOKE_*` env vars. It is not a `test` target, so `run-many -t test` never
hits a live environment. **Where the job lives matters:** the token's
`job_workflow_ref` is the workflow file that *defines the job*, so the job that
runs the suite must be in a trusted workflow file (`deploy.yml`,
`prod-check.yml`), not in a separate reusable smoke workflow, unless that file
is added to `GITHUB_OIDC_WORKFLOW_REFS`. Without OIDC (or without
`SMOKE_USER_ID`) the authenticated specs skip and the rest still run.

**Manual step per env: create the smoke account and set `SMOKE_USER_ID`.**
Until you do, `POST /api/auth/smoke-session` returns 404 (OIDC-authenticated
`/ops` calls work regardless).

1. Sign in once to the env as a dedicated throwaway identity (for example a
   magic link to a mailbox you own that isn't a real family member), and
   create a small family for it. Don't connect real calendar accounts.
2. Find its id: `cd apps/api && pnpm wrangler d1 execute <db> --env <env>
   --remote --command "select id, username from users where username = '<email>'"`.
3. Put that id in `SMOKE_USER_ID` for the env in `wrangler.jsonc` and deploy.
   The id is not a secret.
4. To turn it off again, set it back to `""` and deploy.

## Production canary ramp

Publishing a release runs `deploy.yml` with `environment: production`, which
does **not** `wrangler deploy`. It ramps traffic onto the new Worker **Version**
(Cloudflare gradual deployments) and rolls back automatically:

```
deploy job : record current version (old) -> migrations -> versions upload (new)
             -> versions deploy new@0% old@100%
canary-smoke   Playwright suite pinned to `new` (0% traffic, by header)
ramp-10        new@10%  old@90%
wait-10        60-minute wait (GitHub Environment `canary-soak`, no runner held)
gate-10        compare canary to baseline (below)
ramp-50        new@50%  old@50%
wait-50        60-minute wait
gate-50        compare again
ramp-100       new@100%   (+ `wrangler triggers deploy`)
smoke-final    Playwright suite, no override: what users get
post-deploy-check   prod-check.yml (suite + issue open/close)
backend-live   gates TestFlight/Play uploads: 100% reached and final smoke green
rollback       if any job above failed or the run was cancelled: old@100%
```

A release therefore takes at least two hours plus the suite runs. The waits are
jobs on the `canary-soak` Environment: its wait timer queues the job without a
runner, and the job itself only `echo`s. The soak jobs cannot call the API (their
OIDC `environment` claim would be `canary-soak`, which the Worker does not
trust), so each soak is followed by a separate **gate** job in `smoke-production`.

**The gate** (`tools/canary-gate.mjs`, pure decision in `evaluateGate`, tests in
`tools/canary-gate.test.mjs`) mints an OIDC token, then reads
`GET /api/ops/versions?minutes=60` and `GET /api/ops/health`. It fails if:

- `/ops/health` `ok` is not `true` (any failing critical check);
- the canary's 5xx rate is above the previous version's rate **+ 0.5 percentage
  points** (0.005);
- the canary's p95 latency is above **1.3x** the previous version's p95.

If the canary served **fewer than 50 requests** in the window, the comparison is
skipped and the gate passes with a `::warning::` (insufficient traffic: the
smoke test is then the signal). The same warning-and-pass applies if request
telemetry isn't configured (`configured:false`), or if the previous version has
no traffic to compare against (the canary is then held to a 0.5% 5xx rate and
its latency is not compared). Health is always enforced. The gate's own
requests carry the version-override header for the canary: only the new version
trusts the `smoke-production` OIDC environment, and the old one may not even
have `/ops/versions`, so an unpinned call could land on the wrong side of the
split.

**Rollback.** The `rollback` job runs `wrangler versions deploy <old>@100%` when
any ramp job fails *or the run is cancelled* (cancelling the run is how to abort
a ramp). It never runs if nothing was changed: it requires the `deploy` job to
report that the new version entered the deployment and to have recorded the
previous version. A failing `post-deploy-check` does not roll back (it opens the
`prod-check` issue). Migrations are never rolled back; that is why they must be
expand/contract (see Notes below, and the CI job `Schema compat (previous
release)`).

**Manual rollback.** Later, or if the job couldn't: `cd apps/api && pnpm
wrangler versions list --env production`, then `pnpm wrangler versions deploy
<good-version-id>@100% --env production -y`. (`pnpm wrangler rollback --env
production` also works.) A deployment left split by an interrupted run makes the
next release's `deploy` job refuse to start; deploy one good version at 100% by
hand to clear it.

**Skipping the liveness checks (one-time escape hatch).** `/ops/health`'s
`cronTick` and `staleFamilies` read `families.last_tick_at`, which is stamped by
whichever version runs the cron, not by the canary. If the version at 100% never
stamps it, the column goes stale, every canary smoke and gate fails on it, and
every release rolls back. That happened from v0.20.0 (which added the column in
migration 0035) until a v0.20+ release reached 100%: production stayed on
v0.19.0, which doesn't write the column. To get through:

1. Set the repository variable `DEPLOY_SKIP_LIVENESS_CHECKS` to `true`
   (Settings → Secrets and variables → Actions → Variables, or
   `gh variable set DEPLOY_SKIP_LIVENESS_CHECKS --body true`).
2. Publish a release cut from a commit that contains this switch. Re-running an
   older release's run uses that tag's workflow files, which don't have it. The
   canary smoke, both gates and the final smoke ignore those two checks; every
   other critical check still fails the ramp. The run shows a warning.
3. Once the release is at 100%, delete the variable
   (`gh variable delete DEPLOY_SKIP_LIVENESS_CHECKS`). The next cron tick stamps
   the column, and the scheduled Production check, which never skips, confirms it.
   Expect that release run's own `post-deploy-check` to fail on those two checks:
   it runs before the new version's first tick. It opens the `prod-check` issue
   but does not roll back, and the next scheduled check closes the issue.

Don't leave the variable set: while it is set, a canary that breaks the cron
gets through.

**What `versions upload` does and doesn't carry.** It uploads the code, the
static assets (`./public`, built before it as for `wrangler deploy`), bindings and
`vars`, and inherits existing secrets. It does **not** apply routes/custom
domains, cron triggers or queue-consumer settings, which only `wrangler deploy`
does. `ramp-100` runs `wrangler triggers deploy` for routes and crons (it warns
rather than fails); a change to queue-consumer settings (`max_batch_size` etc.)
needs a one-off `cd apps/api && pnpm wrangler deploy --env production`.

**Version affinity (web client version skew).** Static assets are per Version,
and Flutter's `main.dart.js` is not content-hashed, so with a random per-request
split a browser could load `index.html` from one version and its scripts from the
other. Terraform (`infra/terraform/version_affinity.tf`) therefore adds a
request-header Transform Rule on the `igt.fyi` zone (phase
`http_request_late_transform`, which runs before version selection) that sets
`Cloudflare-Workers-Version-Key` to `ip.src` for `app.igt.fyi`, `www.igt.fyi`
and `igt.fyi`. Requests with the same key get the same version for a given
deployment, and a key on the new version stays there as the percentage rises
([Cloudflare docs](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/version-affinity/)).
Notes:

- Like the other `igt.fyi` zone resources it is a **singleton managed only by
  staging's Terraform state**. A zone has one ruleset per phase, so applying it
  replaces any hand-made request-header Transform Rules on `igt.fyi` (none today).
  It needs the token permission **Zone · Transform Rules · Edit** (§1).
- The key is the client IP (the docs' option for anonymous clients). Clients
  behind one NAT/VPN share a version, and a client whose IP changes mid-session
  (mobile network switch, CGNAT) can switch versions and may hit a mixed load
  during a ramp. It is a mitigation, not a guarantee.
- Staging is not ramped, so staging hostnames get no key.
- Requests that carry `Cloudflare-Workers-Version-Overrides` (the smoke and gate
  jobs pin themselves to the canary) are excluded from the rule, because the docs
  don't say how an override and a key interact.
- Not verified: that the Free plan accepts this rule (`terraform apply` will
  say), and the rule's behaviour under a real split.

**Things to know**

- The `Deploy` concurrency group is held for the whole ramp (2+ hours), so
  **staging deploys queue behind a production ramp**, and only the newest pending
  run survives (older pending ones are cancelled). Expect staging to lag during a
  release.
- The mobile store uploads (`testflight-upload`, `play-upload`) wait for the
  `backend-live` job: for production that is the 100% step plus the final smoke,
  so a rolled-back release never ships a store build. For staging it is just the
  backend deploy, as before.
- Probe jobs and traffic jobs have no GitHub Environment approval; the
  `production-backend` approval (if you set reviewers) is asked once, at `deploy`.

## Day-to-day flow

- **Staging**: merge to `main` → once `CI` passes, `Deploy staging` runs
  automatically (build web → Terraform → migrate → deploy). If `mobile` is
  Nx-affected since the last successful store build, `testflight-build` and
  `play-build` also archive and sign the staging flavor in parallel with the
  backend deploy, and `testflight-upload` / `play-upload` push them to
  TestFlight and Play's internal track once both that build and the backend
  deploy succeed (see §8 and §11). The staging smoke job (§14) runs after the
  backend deploy; a failure marks the run red.
- **Production**: every successful staging deploy also creates/updates a
  **draft** release (`draft-release` job, `deploy-staging.yml`) tagged with
  the same next-version guess the `version` job (`deploy.yml`) computed for
  that run's staging TestFlight build (Conventional Commits since the last
  real tag — see §8) and targeting the commit that just passed staging. So
  when staging looks good (smoke green — `verify` enforces it): **Releases → open the existing draft (already
  correctly tagged and targeted) → Publish**. That fires `Deploy production`,
  which waits for your approval (if you set required reviewers) before
  ramping. Publishing is the only manual step — nothing to hand-type, and
  no separate `git tag`/push.
- **Rollback**: automatic during a release: any failed ramp step, smoke test or
  canary gate (or cancelling the run) redeploys the previous version at 100%.
  Afterwards, by hand: `cd apps/api && pnpm wrangler versions deploy
  <good-version-id>@100% --env production -y` (list ids with `pnpm wrangler
  versions list --env production`), or `pnpm wrangler rollback --env production`.
  Re-running an old `Deploy production` run now ramps that release as a new
  version rather than flipping back instantly. See "Production canary ramp".

## Verifying a deploy

```bash
curl https://app.staging.igt.fyi/api/health             # → { ok: true, ... }
open https://app.staging.igt.fyi/                       # the web client
curl -sI https://www.staging.igt.fyi/                   # → 200, the homepage
curl https://staging.igt.kylebjordahl.com/api/health    # legacy host: still the API
curl -sI https://staging.igt.kylebjordahl.com/app/      # → 301 to app.staging.igt.fyi/
cd apps/api && pnpm wrangler tail --env staging        # live logs
```

## Notes / gotchas

- **Migrations** are applied by `wrangler d1 migrations apply` against the
  `d1_migrations` table — additive and idempotent. Generate new ones with
  `pnpm db:generate` (Drizzle) and commit `libs/db/migrations/*`.
- **Migrations must be backward compatible with the previous release
  (expand/contract).** The pipeline applies migrations before deploying, and
  never rolls them back, so during a canary ramp and after a rollback the
  *previous* release's code runs against the *new* schema. Add columns/tables
  (nullable or defaulted) in one release; drop, rename or tighten them only in a
  later release, after nothing deployed reads or writes them. The CI job
  `Schema compat (previous release)` runs the latest release tag's API tests
  (`vitest run --root apps/api`) against HEAD's `libs/db/migrations` and fails
  the PR if a migration breaks them. It picks the tag with
  `git describe --tags` (published releases only; skipped with a notice if there
  is none).
- **Resetting staging data (destructive)** — the external-accounts + input/output
  feeds change (#26) is a breaking data-model reset with no clean migration (no
  real customers yet). The migration history is squashed to a single baseline. To
  wipe + re-initialize the staging D1:
  ```bash
  tools/reset-staging.zsh          # drops every table, then re-applies the baseline
  ```
  It runs `wrangler d1 execute --env staging --remote --file tools/reset-staging.sql`
  (drops all app tables + the `d1_migrations` ledger) then
  `wrangler d1 migrations apply DB --env staging --remote`. **Never** point it at
  production.
- **Outbound URLs are policed (SSRF guard)** — feed URLs and CalDAV
  server/collection URLs are fetched by the Worker on a user's behalf, so
  `apps/api/src/lib/outbound-url.ts` vets them at write time *and* before every
  request (redirects included). The default policy allows **https on port
  80/443 to a public host**: `http:` is permitted only when
  `ENVIRONMENT=development`, and loopback / RFC1918 / link-local / CGNAT /
  multicast addresses, `localhost`, `*.local`, `*.internal`, `*.home.arpa`, and
  dotless intranet names are rejected everywhere. A rejected URL fails feed or
  account creation with `400 {"error":"unsafe_url"}`, and a stored row that no
  longer passes marks its feed `error`. To reach a host the default policy
  refuses (a self-hosted CalDAV server on an odd port, a LAN ICS fixture), set
  the optional `OUTBOUND_ALLOWED_HOSTS` var to a comma-separated list of
  `host` / `host:port` entries — that's the only escape hatch; there is no
  "disable the guard" switch.
- **The cron fans out per family through the delivery queue.** Each `*/15`
  tick enqueues one `family-pipeline` message per family onto
  `DELIVERY_QUEUE`, and the queue consumer runs that family's ingest →
  read-back → task-gen → mirror pipeline (`runFamilyTick`), so no single
  invocation carries every family. Queue-consumer CPU defaults to 30 s per
  invocation; `wrangler.jsonc` sets `limits.cpu_ms` to 300000 (the Workers Paid
  maximum), which named envs inherit. It is a ceiling, not a charge, and it
  applies to the Worker's other invocations (HTTP requests) too. Raising it
  needs **Workers Paid**, which the email and analytics bindings already do.
- **Outbound email** (magic-link sign-in and email invite outputs) is covered
  in §12.
- The **web client** is built in CI and served by the same Worker under `/app`
  (see §7) — no separate Pages project. Production gets it once you add the
  `routes` + `assets` blocks under `env.production`.
- **Docs-only pushes skip deploy**: a push to `main` touching only `**/*.md`,
  `docs/**`, or `LICENSE` doesn't run `CI`, so the CI-gated staging deploy
  doesn't fire — a docs edit won't redeploy the Worker. PRs still run full CI.
  One consequence: don't cut a **release** off a docs-only commit — the
  production `verify` job requires a successful `CI` run for the tagged SHA and
  will (safely) refuse it. Tag a commit that went through CI.
- **Build caching**: CI and deploy share `.github/actions/pnpm-install`, which
  caches the pnpm store (keyed on `pnpm-lock.yaml`); the Flutter SDK is cached
  via `subosito/flutter-action`. The deploy additionally caches the built web
  client, keyed on the `apps/mobile` sources — a backend/infra-only deploy
  restores the last bundle instead of rebuilding Flutter. Changing anything
  under `apps/mobile` busts that cache and forces a rebuild.
- **The store builds are change-gated, not cached**: `check-mobile-changed`
  runs Nx affected-detection against the last commit that successfully
  reached *both* TestFlight and Play, and skips `testflight-build` and
  `play-build` (job-level `if`, shows as skipped in the UI, and the two
  upload jobs skip right along with them) when `mobile` isn't affected,
  rather than restoring a previous `.ipa`/`.aab` (there's nothing useful to
  "restore" — every build must get a fresh, strictly-increasing build
  number). This keeps macOS runner minutes and tester-build clutter tied to
  real client changes, and a skip is never mistaken for a successful build in
  the run history.

  Requiring *both* stores to have succeeded is deliberate: a run from before
  the Play jobs existed has no `Play → <env>` job, so it's never picked as
  the base and the first Android build isn't skipped on the grounds that
  TestFlight was already current. Afterwards it errs the same way — one store
  failing rebuilds both next run, which costs a build, never a missed
  release.
