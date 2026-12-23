#!/usr/bin/env bash
# Runs OSV-Scanner in GitHub Actions, installing it on first use. dependency-policy.mjs calls
# this only when it needs a scan, so a change with no dependency file downloads nothing.
set -euo pipefail

dir="${RUNNER_TEMP:?RUNNER_TEMP is not set; use scripts/install-osv-scanner.sh}/osv-scanner"
if [ ! -x "$dir/osv-scanner" ]; then
  # Exit 1 means "advisories found" to the caller, so a failed install must exit with 2.
  "$(dirname "$0")/install-osv-scanner.sh" "$dir" >&2 || exit 2
fi
exec "$dir/osv-scanner" "$@"
