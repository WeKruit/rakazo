#!/bin/bash
# usage: run.sh <concurrency> <journey>...   (env carries PROTO_* settings)
export PATH=/tmp/claude-0/node24/node_modules/node/bin:$PATH
cd /home/user/rakazo/apps/sdk-proto
N=$1; shift
for j in "$@"; do
  while [ "$(jobs -rp | wc -l)" -ge "$N" ]; do sleep 5; done
  ( start=$(date +%s); timeout 2400 pnpm exec tsx src/play.ts "$j" dsh > ${PROTO_ROOT}/logs/$j.log 2>&1; echo "$j exit=$? secs=$(( $(date +%s)-start ))" >> ${PROTO_ROOT}/done.txt ) &
  sleep 3
done
wait
