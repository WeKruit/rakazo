import * as z from "zod";

export const Id = z.string().min(1);
// JSON Schema exposes patterns to SDK tools but cannot express trim or a custom refinement.
export const NonblankText = z.string().trim().min(1).regex(/\S/, "Text must not be blank");
export const IsoDate = z.string().datetime({ offset: true });

export const ActorSchema = z.object({
  userId: Id,
  spaceId: Id,
  email: z.string().email(),
  isDeploymentOwner: z.boolean(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const BOT_COLORS = [
  "#3EC5A8",
  "#F5A03C",
  "#6A6BF5",
  "#9B5CF6",
  "#3B82F6",
  "#F2622A",
  "#D9508A",
] as const;

export const RunStatus = z.enum([
  "queued",
  "leased",
  "running",
  "waiting_input",
  "waiting_takeover",
  "completed",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const EffectStatus = z.enum(["intended", "completed", "failed", "ambiguous", "reconciled"]);
export type EffectStatus = z.infer<typeof EffectStatus>;

/** "group" is one group conversation's memory; in a role's chat it is that role's memory. */
export const MemoryScope = z.enum(["bot", "user", "group"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

export const SandboxKind = z.enum([
  "docker",
  "e2b",
  "daytona",
  "createos",
  "box",
  "railway",
  "desktop",
  "fake",
]);
export type SandboxKind = z.infer<typeof SandboxKind>;
