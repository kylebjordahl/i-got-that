output "d1_database_id" {
  value       = cloudflare_d1_database.primary.id
  description = "Paste into apps/api/wrangler.jsonc (env.<env>.d1_databases[].database_id)."
}

output "d1_database_name" {
  value = cloudflare_d1_database.primary.name
}

# DS record for the manual DNSSEC step at the registrar (staging's state only).
output "igt_fyi_dnssec_ds" {
  value       = one(cloudflare_zone_dnssec.igt_fyi[*].ds)
  description = "Add at the registrar to activate DNSSEC for igt.fyi (null outside staging's state)."
}
