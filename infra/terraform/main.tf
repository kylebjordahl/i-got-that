provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

locals {
  suffix = var.environment == "production" ? "prod" : "staging"
}

# Durable infra owned by Terraform. Worker CODE + bindings are deployed by
# Wrangler (apps/api); keep binding names in sync with apps/api/wrangler.jsonc.
#
# Phase 0 provisions the D1 database. Queues, KV (sessions), R2, the inbound
# Email Worker, and the KEK secret are added as later phases need them
# (resource schemas should be checked against the pinned provider version
# before `terraform apply`).

resource "cloudflare_d1_database" "primary" {
  account_id = var.cloudflare_account_id
  name       = "${var.name_prefix}-${local.suffix}"
  read_replication = {
    mode = "disabled"
  }
}

# --- Delivery queue (durable, retry-backed calendar reconcile) -----------
#
# The Worker enqueues reconcile jobs (binding DELIVERY_QUEUE) and consumes them
# with built-in retries/backoff; exhausted messages land in the dead-letter
# queue. The binding + consumer config live in apps/api/wrangler.jsonc — keep
# the queue names in sync (igt-delivery-<env> / -dlq). Confirm the resource
# schema against the pinned cloudflare provider version before apply.

resource "cloudflare_queue" "delivery" {
  account_id = var.cloudflare_account_id
  queue_name = "${var.name_prefix}-delivery-${local.suffix}"
}

resource "cloudflare_queue" "delivery_dlq" {
  account_id = var.cloudflare_account_id
  queue_name = "${var.name_prefix}-delivery-${local.suffix}-dlq"
}

# --- Outbound email (Cloudflare Email Service) ---------------------------
#
# Not managed here on purpose. The Worker sends through the `send_email`
# binding (apps/api/wrangler.jsonc, binding EMAIL) from ORGANIZER_EMAIL on
# igt.fyi. Onboarding a sending domain (Dashboard → Compute → Email
# Service → Email Sending → Onboard Domain) makes Cloudflare write its own SPF,
# DKIM, DMARC and cf-bounce MX records and lock them against edits, so
# declaring them here would fight it. See docs/DEPLOYMENT.md § Outbound email.

# --- Inbound email: calendar replies to the organizer ---------------------
#
# Every invite names ORGANIZER_EMAIL as its ORGANIZER with RSVP requested, so
# accepting one makes the recipient's calendar mail an iMIP REPLY to that
# address. With nothing receiving mail there, the reply bounces back to the
# person who accepted. Email Routing on igt.fyi takes those replies and drops
# them. Issue #10 can later point the rule at the Worker to read RSVPs instead.
#
# igt.fyi only: Email Routing needs exclusive control of a zone's apex MX, and
# the legacy kylebjordahl.com apex receives iCloud mail, so replies to invites
# sent before the move (ORGANIZER noreply@igt.kylebjordahl.com) still bounce.
#
# Enabling routing makes Cloudflare write and lock its own MX, SPF and DKIM
# records on the apex (as Email Sending does on cf-bounce), so they aren't
# declared here. Mail to an igt.fyi address with no rule below is rejected as
# "address does not exist": there is deliberately no catch-all.

# One switch for the whole zone, which both environments share, so only
# staging's state manages it (as with rate_limiting_igt_fyi). Staging always
# deploys before production, so it is on before production's rule is created.
resource "cloudflare_email_routing_dns" "igt_fyi" {
  count = var.environment == "staging" ? 1 : 0

  # No `name`: it is only for enabling a subdomain, and the API rejects the
  # zone's own domain there ("must be a subdomains of igt.fyi"). Left out,
  # routing is enabled on the apex.
  zone_id = var.cloudflare_igt_fyi_zone_id
}

locals {
  # Each environment's ORGANIZER_EMAIL on igt.fyi (apps/api/wrangler.jsonc).
  # Keep in sync: a sender this doesn't name gets its replies rejected.
  organizer_email = {
    staging    = "noreply.staging@igt.fyi"
    production = "noreply@igt.fyi"
  }[var.environment]
}

resource "cloudflare_email_routing_rule" "organizer_replies" {
  zone_id = var.cloudflare_igt_fyi_zone_id
  name    = "Drop calendar replies to ${local.organizer_email}"
  enabled = true

  matchers = [{
    type  = "literal"
    field = "to"
    value = local.organizer_email
  }]
  actions = [{
    type = "drop"
  }]

  depends_on = [cloudflare_email_routing_dns.igt_fyi]
}

# --- Edge rate limiting (issue #142) --------------------------------------
#
# App-layer per-identity limiting, refresh cooldowns, and magic-link issuance
# caps already live in the Worker (apps/api/src/routes/auth.ts's
# MagicLinkCapExceededError, apps/api/src/routes/feeds.ts's 60s manual-refresh
# cooldown); this adds a cheap edge-layer backstop that rejects abusive
# traffic by source IP before it ever reaches the Worker. Zone-scoped (unlike
# the account-scoped resources above) — needs a Zone · Zone WAF · Edit
# permission on the API token in addition to the account scopes in
# docs/DEPLOYMENT.md §1. Confirm the resource schema against the pinned
# provider version before apply.
#
# Only ONE rule, covering ONLY auth — not one per endpoint group, and not
# both combined. This zone's plan is more restrictive than the "1 rule"
# ceiling the earlier comment (and Cloudflare's own error text) suggested:
#
# - The http_ratelimit phase really does cap at 1 rule zone-wide (confirmed:
#   the phase has no entrypoint ruleset at all — GET
#   /zones/:id/rulesets/phases/http_ratelimit/entrypoint 404s — and the
#   zone's/account's full ruleset listings are empty for this phase, so
#   nothing pre-existing was ever competing for that slot).
# - But an `or`-combined expression spanning two unrelated match conditions
#   (the original auth-or-feed-refresh rule) still gets rejected with that
#   same "2 out of 1" error even as a single JSON rules[] entry — verified by
#   testing directly against the Rulesets API: a rule with only the auth
#   condition (no `or`) passed the count check outright, where the
#   OR'd version never did. Cloudflare's rate-limit counting apparently needs
#   a separate counter per distinct match branch, and this plan's "1 rule"
#   entitlement is really "1 counter" — so the two endpoint groups can't
#   share one rule via `or` any more than they could as two separate rules.
# - `period` and `mitigation_timeout` are further pinned to exactly 10
#   (seconds) on this plan — confirmed via the same direct-API test, which
#   400'd on period=60 ("not entitled to use the period 60, can only use a
#   period among [10]") and succeeded once both were set to 10.
#
# That leaves room for exactly one simple rule, so auth gets it (the more
# exposure-prone target for an IP-based backstop: credential-stuffing/
# enumeration spread across many different accounts from one IP isn't
# something apps/api/src/routes/auth.ts's per-identity MagicLinkCapExceededError
# alone catches). Feed-refresh relies entirely on
# apps/api/src/routes/feeds.ts's 60s manual-refresh cooldown — already an
# IP-agnostic, per-feed limit tighter than anything the edge could add here.
# requests_per_period is scaled down from the original 5/60s intent to the
# nearest whole number for a 10s window (5 * 10/60 ≈ 0.83 → 1), landing on
# roughly 6/min instead of 5/min.
#
# SINGLETON ACROSS ENVIRONMENTS: staging and production are deployed from two
# independent Terraform states (envs/staging and envs/production, per
# backend.<env>.hcl) but resolve to the SAME `cloudflare_zone_id` (docs
# §7/§9 — one parent zone hosts both hostnames), and the plan's "1 ruleset
# per zone in the http_ratelimit phase" ceiling is enforced zone-wide, not
# per Terraform state. The expression above has no host condition, so a
# single ruleset already protects `POST /api/auth/*` on every hostname in
# the zone (staging's and production's alike) — creating a second one for
# the other environment's state doesn't add coverage, it just collides with
# the first and 400s ("exceeded maximum number of zone rulesets for phase
# http_ratelimit", code 20217). Only staging's state manages the resource
# (it's the one already applied/live); production intentionally skips it.
locals {
  auth_rate_limit_rules = [
    {
      description = "Auth endpoints: ~6 requests/min/IP"
      expression  = "(http.request.method eq \"POST\" and starts_with(http.request.uri.path, \"/api/auth/\"))"
      action      = "block"
      enabled     = true
      # Matches the Worker's own 429 shape (apps/api/src/routes/auth.ts) so a
      # client can't tell an edge block from an app-layer rejection.
      action_parameters = {
        response = {
          status_code  = 429
          content_type = "application/json"
          content      = jsonencode({ error = "too_many_requests" })
        }
      }
      ratelimit = {
        # cf.colo.id is required alongside ip.src: rate-limit counting on this
        # API only happens at the colocation level, and a characteristics list
        # without it is rejected outright (400, code 20155) rather than
        # falling back to some default scope.
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = 10
        requests_per_period = 1
        mitigation_timeout  = 10
      }
    }
  ]
}

resource "cloudflare_ruleset" "rate_limiting" {
  count = var.environment == "staging" ? 1 : 0

  zone_id     = var.cloudflare_zone_id
  name        = "${var.name_prefix}-rate-limiting-${local.suffix}"
  description = "Edge rate limit backstop for auth endpoints (issue #142)."
  kind        = "zone"
  phase       = "http_ratelimit"

  rules = local.auth_rate_limit_rules
}

# The same backstop on the igt.fyi zone, which hosts the app + site hostnames
# (app.igt.fyi, app.staging.igt.fyi, …) since the domain move. The ruleset
# above stays: the legacy kylebjordahl.com hostnames still serve /api to older
# app builds. Same singleton reasoning: one zone, both environments' hostnames,
# so only staging's state manages it.
resource "cloudflare_ruleset" "rate_limiting_igt_fyi" {
  count = var.environment == "staging" ? 1 : 0

  zone_id     = var.cloudflare_igt_fyi_zone_id
  name        = "${var.name_prefix}-rate-limiting-igt-fyi-${local.suffix}"
  description = "Edge rate limit backstop for auth endpoints (issue #142)."
  kind        = "zone"
  phase       = "http_ratelimit"
  rules       = local.auth_rate_limit_rules
}
