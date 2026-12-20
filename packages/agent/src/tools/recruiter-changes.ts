import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@earendil-works/pi-agent-core";

/**
 * The fields a recruiter changed on a send card before confirming it: for each changed argument,
 * what the call drafted and what was sent. A fact for the agent's result, so it can see how the
 * recruiter writes (2026-12-18: drafts learn from the recruiter's replies); nothing else reads it.
 */
export function recruiterChanges(
  drafted: JsonValue,
  sent: JsonValue,
): Record<string, { drafted: JsonValue | null; sent: JsonValue | null }> | undefined {
  if (!isRecord(drafted) || !isRecord(sent)) return undefined;
  const changes: Record<string, { drafted: JsonValue | null; sent: JsonValue | null }> = {};
  for (const key of new Set([...Object.keys(drafted), ...Object.keys(sent)]))
    if (!isDeepStrictEqual(drafted[key], sent[key]))
      changes[key] = { drafted: drafted[key] ?? null, sent: sent[key] ?? null };
  return Object.keys(changes).length ? changes : undefined;
}

const isRecord = (value: JsonValue): value is Record<string, JsonValue> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
