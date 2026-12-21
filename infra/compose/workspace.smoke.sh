#!/usr/bin/env bash
# Check the server image's cached install against the checkout, without a Docker daemon.
set -euo pipefail
cd "$(dirname "$0")/../.."

# The workspace lists quoted, one-level directory globs.
diff -u \
  <(while read -r pattern; do
      printf '%s\n' $pattern/package.json
    done < <(awk -F'"' '/^  - "/ { print $2 }' pnpm-workspace.yaml) | sort) \
  <(awk '/^RUN .*pnpm install/ {exit} /^COPY .*\/package.json / {print $(NF - 1)}' infra/compose/Dockerfile | sort)

# API and worker must agree on wakeups and honor the same runtime selection.
for file in infra/compose/docker-compose{,.prod,.images}.yml; do
  if grep -Eq '^  (supervisor|computer):|@rakazo/sandbox-supervisor' "$file"; then
    echo "Obsolete computer service in $file" >&2
    exit 1
  fi
  awk '
    /^  [a-z-]+:/ {service=$1}
    /^    [a-z_]+:/ {env=($1=="environment:")}
    env && /^      WAKEUP_DRIVER: graphile$/ {seen[service]++}
    env && $1=="AGENT_RUNTIME:" && $2=="${AGENT_RUNTIME:-pi}" {runtime[service]++}
    END {exit !(seen["api:"]==1 && seen["worker:"]==1 && runtime["api:"]==1 && runtime["worker:"]==1)}
  ' "$file" || { echo "Check API and worker environment in $file" >&2; exit 1; }
done
