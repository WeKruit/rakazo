#!/bin/bash
# usage: run-one.sh <journey>
cd /home/user/rakazo/apps/sdk-proto
export DATABASE_URL=postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo MCP_TOOL_TIMEOUT=600000 PROTO_MODEL=${PROTO_MODEL:-gpt-6.2-sol} PROTO_PRICE=2,10 PROTO_ROOT=/tmp/claude-0/oai-run
mkdir -p $PROTO_ROOT/logs
timeout 2400 pnpm exec tsx src/play.ts "$1" openai > $PROTO_ROOT/logs/$1.log 2>&1
echo "$1 exit $?" >> $PROTO_ROOT/done.txt
