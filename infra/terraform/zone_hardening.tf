# --- igt.fyi zone hardening (issue #329) ----------------------------------
#
# Zone-wide settings for igt.fyi. Both environments' hostnames live in this one
# zone, so — exactly like rate_limiting_igt_fyi and the email routing switch in
# main.tf — these are singletons managed ONLY by staging's state
# (`count = var.environment == "staging" ? 1 : 0`). Production's plan does not
# touch them; two states fighting over one setting would flap it.
#
# Requires extra API-token permissions (Zone Settings Edit, DNS Edit for DNSSEC,
# Bot Management Edit) — see docs/DEPLOYMENT.md §1 and §13. Until the owner
# grants them the staging apply fails here. Attributes were checked against the
# pinned provider (5.21.1, `terraform providers schema -json`).
#
# Deliberately NOT managed (left as they are, see §13): `ssl` (stays "full"),
# tls_1_3 (already on), browser_check, automatic_https_rewrites,
# email_obfuscation, 0-RTT, Under Attack mode.

locals {
  igt_fyi_hardening = var.environment == "staging" ? 1 : 0
}

resource "cloudflare_zone_setting" "igt_fyi_always_use_https" {
  count = local.igt_fyi_hardening

  zone_id    = var.cloudflare_igt_fyi_zone_id
  setting_id = "always_use_https"
  value      = "on"
}

resource "cloudflare_zone_setting" "igt_fyi_min_tls_version" {
  count = local.igt_fyi_hardening

  zone_id    = var.cloudflare_igt_fyi_zone_id
  setting_id = "min_tls_version"
  value      = "1.2"
}

# HSTS, staged. Start with a one-day max-age so a mistake is cheap to undo
# (browsers forget the pin after a day). Plan:
#   1. Now: max_age = 86400, no subdomains, no preload.
#   2. After a clean week (nothing broken over HTTPS, smoke checks green):
#      raise to 15552000 (6 months).
#   3. include_subdomains / preload are separate OWNER decisions. Preload is
#      effectively irreversible (removal from browser lists takes months), so
#      it stays false here and must not be flipped casually.
resource "cloudflare_zone_setting" "igt_fyi_hsts" {
  count = local.igt_fyi_hardening

  zone_id    = var.cloudflare_igt_fyi_zone_id
  setting_id = "security_header"
  value = {
    strict_transport_security = {
      enabled            = true
      max_age            = 86400
      include_subdomains = false
      preload            = false
      nosniff            = true
    }
  }
}

# DNSSEC signing on the zone. This only creates the keys; validating resolvers
# don't enforce it until the DS record (output `igt_fyi_dnssec_ds`) is added at
# the registrar. Manual owner step unless the registrar is Cloudflare. Remove
# the DS at the registrar BEFORE ever disabling DNSSEC, or the domain goes dark
# for validating resolvers.
resource "cloudflare_zone_dnssec" "igt_fyi" {
  count = local.igt_fyi_hardening

  zone_id = var.cloudflare_igt_fyi_zone_id
  status  = "active"
}

# AI crawler controls, matching the owner's other zone: block AI scrapers /
# training crawlers and serve Cloudflare's managed robots.txt.
#
# fight_mode MUST stay false. Bot Fight Mode cannot be bypassed by WAF custom
# rules (skip rules), so turning it on would block the CI smoke checks and
# possibly native API clients (the iOS/Android apps) that look automated.
# ai_bots_protection and the robots.txt switch are independent of fight_mode.
# Every other bot toggle is left unset on purpose.
resource "cloudflare_bot_management" "igt_fyi" {
  count = local.igt_fyi_hardening

  zone_id               = var.cloudflare_igt_fyi_zone_id
  fight_mode            = false
  ai_bots_protection    = "block"
  is_robots_txt_managed = true
}
