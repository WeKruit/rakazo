import { readFileSync } from "node:fs";
import { RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS, RECRUITING_DEFAULT_BOTS } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { recruitingSystemPrompt } from "../../prompts/index.js";

const saved = JSON.parse(
  readFileSync(new URL("../../prompts/rendered.snapshot.json", import.meta.url), "utf8"),
) as { kruit: string; role: string; kruitLength: number; roleLength: number };

describe("rendered system prompts", () => {
  it("matches the reviewed context actually appended in the two recruiting sessions", () => {
    const kruit = recruitingSystemPrompt(RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS);
    const role = recruitingSystemPrompt(RECRUITING_DEFAULT_BOTS.find((bot) => bot.key === "main")!.instructions);
    expect(kruit).toBe(saved.kruit);
    expect(role).toBe(saved.role);
    expect(kruit.length).toBeLessThanOrEqual(saved.kruitLength);
    expect(role.length).toBeLessThanOrEqual(saved.roleLength);
  });
});
