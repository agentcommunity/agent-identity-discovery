#!/usr/bin/env bash
# Installs OSV-Scanner 2.8.1 (linux_amd64) into <dir>, after checking its SHA-256.
# Usage: scripts/install-osv-scanner.sh <dir>
set -euo pipefail

VERSION="2.8.1"
SHA256="57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f"
URL="https://github.com/google/osv-scanner/releases/download/v${VERSION}/osv-scanner_linux_amd64"

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <install-dir>" >&2
  exit 2
fi
if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "osv-scanner ${VERSION} is pinned for linux_amd64 only" >&2
  exit 2
fi

dir="$1"
mkdir -p "$dir"
tmp="$(mktemp "${dir%/}/.osv-scanner.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

curl --fail --silent --show-error --location --retry 3 --output "$tmp" "$URL"

actual="$(sha256sum "$tmp" | cut -d' ' -f1)"
if [ "$actual" != "$SHA256" ]; then
  echo "osv-scanner checksum mismatch: expected ${SHA256}, got ${actual}" >&2
  exit 1
fi

chmod +x "$tmp"
mv "$tmp" "${dir%/}/osv-scanner"
trap - EXIT
echo "Installed osv-scanner ${VERSION} to ${dir%/}/osv-scanner"
