# --- Workers version affinity for the production canary ramp (issue #328) ----
#
# During a gradual deployment (10% / 50%) each request is assigned a Worker
# version at random, so a browser can load index.html from one version and its
# scripts from the other. Cloudflare's fix is version affinity: requests that
# carry the same `Cloudflare-Workers-Version-Key` header get the same version
# for a given deployment, and a key on the new version stays there as the
# percentage rises. The header must be set before version selection, which a
# request-header Transform Rule does:
# https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/version-affinity/
#
# The Web client is anonymous at first load, so the key is the client IP
# (`ip.src`, the docs' "anonymous or cookieless" option). Caveat: clients behind
# one NAT/VPN share a version, and a client whose IP changes mid-session (mobile
# network switch, CGNAT) can switch versions.
#
# Zone-wide singleton, like zone_hardening.tf and rate_limiting_igt_fyi: both
# environments' hostnames live in the igt.fyi zone, so only staging's state
# manages it (a zone has ONE ruleset per phase; two states would fight). It
# matches the PRODUCTION hostnames only. Staging deploys with a straight
# `wrangler deploy` and has no split, so it needs no key.
#
# Requests that already carry `Cloudflare-Workers-Version-Overrides` (the smoke
# and gate jobs pin themselves to the canary) are excluded: the docs don't say
# how an override and a key interact, so don't let this rule touch them.
#
# NOTE: a zone has a single ruleset for the http_request_late_transform phase.
# Applying this REPLACES any Transform Rules (request-header modifications)
# created by hand in the dashboard for igt.fyi; there are none today. Add any
# future ones here. Needs the API token permission `Zone Transform Rules Write`
# (docs/DEPLOYMENT.md §1). Attributes checked against the pinned provider
# (5.21.1, `terraform providers schema -json`).
resource "cloudflare_ruleset" "version_affinity_igt_fyi" {
  count = var.environment == "staging" ? 1 : 0

  zone_id     = var.cloudflare_igt_fyi_zone_id
  name        = "${var.name_prefix}-version-affinity-igt-fyi"
  description = "Set Cloudflare-Workers-Version-Key to the client IP on production hosts so a client sticks to one Worker version during a gradual deployment (issue #328)."
  kind        = "zone"
  phase       = "http_request_late_transform"

  rules = [{
    ref         = "workers_version_key"
    description = "Workers version affinity (production hosts, not version-override requests)"
    expression  = "(http.host in {\"app.igt.fyi\" \"www.igt.fyi\" \"igt.fyi\"}) and not any(lower(http.request.headers.names[*])[*] == \"cloudflare-workers-version-overrides\")"
    action      = "rewrite"
    action_parameters = {
      headers = {
        "Cloudflare-Workers-Version-Key" = {
          operation  = "set"
          expression = "ip.src"
        }
      }
    }
  }]
}
