import { describe, expect, it } from "vitest";
import {
  createCreditGuard,
  isOutOfCredits,
  OUT_OF_CREDITS_NOTE,
} from "./provider-credits.js";

describe("a service out of credits", () => {
  it("recognises the ways services say it", () => {
    for (const text of [
      "HTTP 402 Payment Required",
      "The people search returned HTTP 402.",
      "Insufficient credits to complete this request",
      "You have no credits left",
      "Usage limit reached for this billing period",
    ])
      expect(isOutOfCredits(text)).toBe(true);
    for (const text of [
      "429 Too Many Requests",
      "invalid query",
      "timeout after 30s",
      "Requested 402 profiles",
      "HTTP 422: invalid query mentioning HTTP 402 and credits",
      "HTTP 429: quota exceeded",
      "402",
    ])
      expect(isOutOfCredits(text)).toBe(false);
  });

  it("tells the model once, then stops calling that service in the run", () => {
    const guard = createCreditGuard();
    expect(guard.refusal("search-server")).toBeUndefined();
    expect(guard.failed("search-server", "People search creation refused (HTTP 402)")).toBeUndefined();
    expect(guard.failed("search-server", "402 Payment Required")).toBe(OUT_OF_CREDITS_NOTE);
    expect(guard.failed("search-server", "HTTP 402")).toBeUndefined();
    expect(guard.refusal("search-server")?.error).toContain("out of credits");
    // Another service and built-in tools are untouched.
    expect(guard.refusal("other-server")).toBeUndefined();
    expect(guard.failed(undefined, "HTTP 402")).toBeUndefined();
  });
});
