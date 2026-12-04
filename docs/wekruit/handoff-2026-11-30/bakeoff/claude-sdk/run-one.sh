#!/bin/bash
cd /home/user/rakazo/apps/sdk-proto
timeout 1800 pnpm exec tsx src/play.ts "$1" claude > /tmp/claude-0/plays/$1.log 2>&1
echo "EXIT $?" >> /tmp/claude-0/plays/$1.log
echo "$1 done $(date -u +%H:%M)" >> /tmp/claude-0/plays/_progress
