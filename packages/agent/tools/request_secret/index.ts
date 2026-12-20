import type { ConnectorTool } from "@rakazo/adapter-kit";
import { secretAskToolSurface } from "@rakazo/adapters/modules/builtin-schema";

export const tool: ConnectorTool = {
  name: "request_secret",
  get description() {
    return secretAskToolSurface().description;
  },
  // The original schema is credential XOR connectionId. The wire schema is one
  // object, so a valid credential may also carry connectionId; the executor
  // keeps that credential and uses connectionId only when no credential was sent.
  get inputSchema() {
    return secretAskToolSurface().inputSchema;
  },
};
