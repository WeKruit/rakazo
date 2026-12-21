// @vitest-environment jsdom
import "../../shared/query.test-support";
import { ORPCError } from "@orpc/client";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SequenceTab } from "./SequenceTab";

const crmData = vi.hoisted(() => vi.fn());
vi.mock("../../shared/rpc", () => ({
  rpc: {
    recruiting: {
      crmData,
      sequenceDraft: async () => null,
      roleCampaign: async ({
        campaignId,
        serverId,
      }: {
        campaignId?: string;
        serverId?: string;
      }) =>
        campaignId === "c" && serverId === "source"
          ? {
              status: "ready",
              serverId,
              campaign: { id: campaignId, name: "Campaign", status: 1 },
              leads: [],
            }
          : { status: "none", campaign: null, leads: [] },
    },
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) =>
    other.replace("#", String(value)),
  useLingui: () => ({ t: String.raw }),
}));

it.each(["roleCampaigns", "candidates"])(
  "keeps account email details and reports only required CRM failures when %s is denied",
  async (denied) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    crmData.mockClear().mockImplementation(async ({ operation }) => {
      if (operation === denied) throw new ORPCError("FORBIDDEN");
      return { operation, items: [], nextOffset: null };
    });
    const view = document.createElement("div");
    const root = createRoot(view);
    try {
      await act(async () =>
        root.render(
          <SequenceTab
            roleId="role-1"
            spaceId="space-1"
            conversation={{ groupId: "group-1" }}
            requestedCampaign={{ id: "c", serverId: "source" }}
            crmTarget={{
              mcpServerId: "crm-source",
              serverRevision: 3,
              organizationId: "org",
              crmRoleId: "role",
              crmClientId: "client",
              clientLabel: "Acme",
              roleLabel: "Staff Engineer",
            }}
          />,
        ),
      );
      expect(view.textContent).toContain("Job Posting");
      expect(
        view.textContent?.includes("Could not load candidate records"),
      ).toBe(denied === "candidates");
      expect(crmData).not.toHaveBeenCalledWith(
        expect.objectContaining({ operation: "roleCampaigns" }),
      );
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
