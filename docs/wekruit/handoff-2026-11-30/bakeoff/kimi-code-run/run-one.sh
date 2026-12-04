#!/bin/bash
# usage: run-one.sh <journey>
j=$1; cd /home/user/rakazo/apps/sdk-proto
export DATABASE_URL=postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo MCP_TOOL_TIMEOUT=600000 PROTO_MODEL=gpt-6.2-sol KIMI_PRICE_PER_MTOK=2,0.1,10 PROTO_ROOT=/tmp/claude-0/kimi-run/full PROTO_SEARCH_LEDGER=/tmp/claude-0/kimi-run/full/ledger PROTO_SEARCH_BUDGET=${BUDGET:-0} PROTO_MAX_SEARCH_RUNS=6 PATH=$PWD/node_modules/.bin:$PATH
start=$(date +%s)
timeout 2400 pnpm exec tsx src/play.ts $j kimi > /tmp/claude-0/kimi-run/full/$j.log 2>&1
echo "$j exit=$? secs=$(( $(date +%s)-start ))" >> /tmp/claude-0/kimi-run/full/done.txt
