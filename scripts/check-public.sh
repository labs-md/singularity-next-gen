#!/usr/bin/env bash
# Blocks content that must never appear in this public repository.
# Run before every commit. CI will run it on every push and pull request.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
# A private fork lists the paths it never publishes in .public-exclude, one per line.
# Those paths are skipped here; the fork's own tooling keeps them out of the public repository.
exclude=()
if [ -f .public-exclude ]; then
  while IFS= read -r path; do
    case "$path" in ''|'#'*) ;; *) exclude+=(":(exclude)$path") ;; esac
  done < .public-exclude
fi
files=$(git ls-files -- . "${exclude[@]}")

# 1. Private userspaces live in private repositories, never here.
if echo "$files" | grep -qE '^userspace/'; then
  echo "error: userspace/ belongs to a private repository" >&2
  fail=1
fi

# 2. Patterns that suggest private infrastructure or credentials.
patterns=(
  '\b(10\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])|192\.168)\.[0-9]+\.[0-9]+\b'   # private IPv4 addresses
  '\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+\b' # carrier-grade NAT range
  '\.ts\.net\b'                                                    # private network hostnames
  '/home/[a-z0-9_-]+/'                                             # home directory paths
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}'
  '\bgh[pousr]_[A-Za-z0-9]{20,}'
  '\bAKIA[0-9A-Z]{16}\b'
)
for p in "${patterns[@]}"; do
  hits=$(echo "$files" | grep -v -e '^scripts/check-public.sh$' -e '^$' | xargs -r -d '\n' grep -InE -- "$p" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    echo "error: matched pattern $p" >&2
    echo "$hits" >&2
    fail=1
  fi
done

# 3. Commit authors must use private addresses.
if git rev-parse HEAD >/dev/null 2>&1; then
  bad=$(git log --format='%ae%n%ce' | sort -u | grep -vE '@users\.noreply\.github\.com$|^noreply@anthropic\.com$|^noreply@github\.com$' || true)
  if [ -n "$bad" ]; then
    echo "error: commit addresses that are not private:" >&2
    echo "$bad" >&2
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "check-public: failed" >&2
  exit 1
fi
echo "check-public: ok"
