import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/adapters/modules/recruiting/search/people-search-runs";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import { toToolResult } from "../../../tools/_kit/factory.js";
import { peopleSearchReturned } from "./research.js";

const binding = {
  roleId: "r", requestId: "request", runId: "agent_run_1", requirementsRevision: 1,
  creationKey: "effect", createdAt: "2026-12-02T04:12:07.319Z", maxPeople: 10,
  candidateKeys: [], hardCriteria: [],
};
const provider = { id: binding.runId, status: "running", costDollars: { total: 0.025 } };
const raw = {
  content: [{ type: "text", text: JSON.stringify(provider) }],
  recruitingSearchBinding: binding,
};
const search = { route: { connectorId: "mcp", toolName: "agent_run", resourceId: "server" } };
const call = { scope: { userId: "owner", spaceId: "space", roleId: "r" }, operationId: "run" } as ToolCall;

async function view(requestId: string) {
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([{
      roleId: "r", requestId, approved: null, spent: 0, held: 0.025,
      started: new Date(binding.createdAt),
    }]),
  } as unknown as PrismaClient;
  const result = await peopleSearchReturned({ prisma, events: {} as never })(
    call, search, PLATFORM_PEOPLE_SEARCH_ENDPOINT, "effect", raw,
  );
  return toToolResult(result!);
}

describe("search expenses in the native tool's visible content", () => {
  it.each(["request", "replacement"])(
    "keeps ledger details private for request %s and preserves the active run identity and status",
    async (requestId) => {
      const output = await view(requestId);
      const text = output.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      expect(text).toContain(binding.runId);
      expect(text).toContain("running");
      expect(text).not.toContain("costDollars");
      expect(text).not.toMatch(/reservedUsd|settledUsd|approvedTotalUsd|funds held|unconfirmed/i);
      expect(text).not.toContain("0.025");
    },
  );
});
