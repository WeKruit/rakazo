import { describe, expect, it } from "vitest";
import type { DelegateWorkContext } from "./delegate-work.js";
import { delegateWork } from "./delegate-work.js";

describe("delegateWork new_role", () => {
  // Branch play 11-28 14:43 (send-which-role): "发封邮件，聊聊机会" opened a role named 「机会洽谈」.
  it("opens no role without what the recruiter gave to open it", async () => {
    const ctx = {
      groupId: "recruiting-global-1",
      visible: (text: string) => text,
      redact: (text: string) => text,
    } as unknown as DelegateWorkContext;
    await expect(delegateWork(ctx, { new_role: "机会洽谈" })).resolves.toEqual({
      error:
        "Not opened: a role opens only when the recruiter confirmed opening it or asked to open one (opens_because).",
    });
    await expect(
      delegateWork(ctx, { new_role: "机会洽谈", opens_because: "a guess" }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Not opened") });
  });
});
