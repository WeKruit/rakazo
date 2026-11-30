import { createHash } from "node:crypto";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";

export const calendarEvidenceHash = (value: unknown) =>
  createHash("sha256").update(stableJsonValue(value)).digest("hex");
