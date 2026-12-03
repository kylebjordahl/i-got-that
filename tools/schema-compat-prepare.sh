#!/usr/bin/env bash
# Prepare the "Schema compat (previous release)" CI check (#325).
#
# During a canary ramp, or after a rollback, the *previous* release's Worker code
# runs against the *new* schema: migrations are applied before the deploy and are
# never rolled back. This script checks out the latest release tag into its own
# directory and replaces that tree's libs/db/migrations with the current
# checkout's. The caller then installs and runs that tree's API tests: the API
# vitest config reads <root>/libs/db/migrations and applies it to the test D1
# (apps/api/vitest.config.ts + test/apply-migrations.ts), so the swap is exactly
# "old code, new schema".
#
# Usage: tools/schema-compat-prepare.sh [target-dir]   (default: ../previous-release)
# Outputs (to $GITHUB_OUTPUT when set, else stdout): skip=, tag=, dir=.
# No tag => skip=true and a ::notice::, exit 0.
set -euo pipefail

head_root="$(git rev-parse --show-toplevel)"
dir="${1:-$head_root/../previous-release}"

emit() { if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; else echo "$1"; fi; }

# Latest *published* release = the newest v* tag reachable from HEAD (HEAD is main,
# or a PR merge commit that contains main). Draft releases have no git tag until
# published, so they are naturally excluded; no API token is needed.
if ! tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*' HEAD 2>/dev/null)"; then
  echo "::notice::No release tag found in history; skipping schema compat check."
  emit "skip=true"
  exit 0
fi

echo "Previous release: $tag"
rm -rf "$dir"
git worktree prune
git worktree add --detach "$dir" "$tag" >/dev/null
rm -rf "$dir/libs/db/migrations"
cp -r "$head_root/libs/db/migrations" "$dir/libs/db/migrations"
echo "Swapped $tag's migrations for HEAD's ($(ls "$dir/libs/db/migrations"/*.sql | wc -l) .sql files)"

emit "skip=false"
emit "tag=$tag"
emit "dir=$(cd "$dir" && pwd)"
