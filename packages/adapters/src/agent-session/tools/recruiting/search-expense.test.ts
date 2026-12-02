import type { PrismaClient } from "@rakazo/db";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../../../people-search-runs.js";
import { describe, expect, it, vi } from "vitest";
import { toToolResult } from "../factory.js";
import type { ToolCall } from "../contract.js";
import { peopleSearchReturned } from "./research.js";

const binding = {
  roleId: "r", requestId: "request", runId: "agent_run_1", requirementsRevision: 1,
  creationKey: "effect", createdAt: "2026-12-02T04:12:07.319Z", maxPeople: 10,
  candidateKeys: [], hardCriteria: [],
};
const provider = { id: binding.runId, status: "running", costDollars: { total: 0 } };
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
  it("returns the committed Results ledger after dispatch alongside the original provider result", async () => {
    const output = await view("request");
    const text = output.content.map((block) => block.type === "text" ? block.text : "").join("\n");
    expect(text).toContain("funds held for outstanding search calls USD 0.025; cumulative spending ceiling for this request: none");
    expect(text).toContain('"reservedUsd":0.025');
    expect(text).toContain('"settledUsd":0');
    expect(text).toContain('"approvedTotalUsd":null');
    expect(text).toContain('"requestId":"request"');
    expect(text).toContain(raw.content[0]!.text);
  });

  it("never attributes a replacement request's spending to an older dispatch", async () => {
    const output = await view("replacement");
    expect(JSON.stringify(output.content)).not.toContain("0.025");
    expect(JSON.stringify(output.content)).toContain("unconfirmed");
  });
});
