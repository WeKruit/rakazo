import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ raiseAdminFlag: vi.fn() }));
vi.mock("../../admin-flags.js", () => flags);

const { flagMissingCompanyInfo } = await import("./missing-company-info.js");

const base = {
  spaceId: "s",
  userId: "u",
  threadId: "t",
  roleId: "r",
  roleTitle: "Front Desk Supervisor",
};

describe("company info nobody found", () => {
  beforeEach(() => { flags.raiseAdminFlag.mockClear(); });

  it.each([true, false])("does not report delivery without recipients (created=%s)", async (created) => {
    flags.raiseAdminFlag.mockResolvedValueOnce({ flag: {}, created, notified: [] });
    expect(
      await flagMissingCompanyInfo({ prisma: {} as never }, { ...base, missing: ["pay"] }),
    ).toEqual({ teamTold: false });
  });

  it("tells the team once per role and set of missing items, and never stops the save", async () => {
    flags.raiseAdminFlag.mockResolvedValueOnce({ flag: {}, created: true, notified: ["recipient"] });
    expect(
      await flagMissingCompanyInfo(
        { prisma: {} as never },
        { ...base, company: "Acme", missing: ["what it does", " pay ", "pay"] },
      ),
    ).toEqual({ teamTold: true });
    expect(flags.raiseAdminFlag).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "missing_company_info",
        dedupeKey: "missing_company_info:r:pay|what it does",
        roleId: "r",
      }),
    );
    flags.raiseAdminFlag.mockRejectedValueOnce(new Error("db down"));
    expect(
      await flagMissingCompanyInfo({ prisma: {} as never }, { ...base, missing: ["pay"] }),
    ).toEqual({
      teamTold: false,
      notTold: "db down",
    });
    expect(await flagMissingCompanyInfo({ prisma: {} as never }, { ...base, missing: ["  "] })).toEqual(
      { teamTold: false },
    );
    expect(flags.raiseAdminFlag).toHaveBeenCalledTimes(2);
  });
});
