import type { SandboxProvider } from "@rakazo/adapter-kit";
import { withComputerScreenAvailability } from "@rakazo/adapters/modules/computer-screens";
import { advanceUnchangedVisualGuard, observationToolResult } from "@rakazo/adapters/modules/computer-tools";
import { DESKTOP_HELD_FOR_TAKEOVER_MESSAGE } from "@rakazo/adapters/modules/takeover-resume";
import { getActiveTeachingSession } from "@rakazo/adapters/modules/teaching-session";
import { orThrow } from "./define.js";
import type { BuiltinDeps, BuiltinOperation } from "./services.js";

// The screen facts shared by the computer and page-browser tools (moved from the executor
// closure: its takeover and teaching checks, `formatObservation` and `computerScreenToolResult`).

/** The person holds the screen or is teaching on it: the computer is not the agent's now. */
export async function assertScreenFree(deps: BuiltinDeps, env: BuiltinOperation): Promise<void> {
  if (env.computer.heldForTakeover) throw new Error(DESKTOP_HELD_FOR_TAKEOVER_MESSAGE);
  if (await getActiveTeachingSession(deps.prisma, env.run.spaceId, env.run.botId))
    throw new Error("Teaching is in progress. Stop teaching before using the computer.");
}

/** An observation as the model reads it, with this run's unchanged-screen streak. */
export function formatObservation(
  env: BuiltinOperation,
  observation: Awaited<ReturnType<SandboxProvider["observe"]>>,
  note?: string,
  visualActionKey?: string,
) {
  const visual = env.computer.visual;
  const guard = advanceUnchangedVisualGuard(visual.streak, observation.frameId, visualActionKey);
  visual.streak = guard.streak;
  const result = observationToolResult(
    observation,
    note,
    visual.lastFrameId,
    visualActionKey ? { unchangedVisualCount: guard.streak.count } : undefined,
  );
  visual.lastFrameId = observation.frameId;
  return result;
}

/** Runs screen work; a screen that is not available is a thrown failure stating it. */
export async function onScreen<T>(work: () => Promise<T>): Promise<T> {
  const result = await withComputerScreenAvailability(work);
  return orThrow(result) as T;
}
