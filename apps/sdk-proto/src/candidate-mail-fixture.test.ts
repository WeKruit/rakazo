import { describe, expect, it, vi } from "vitest";
import { reviewCandidatePremise } from "./candidate-mail-fixture.ts";

const interest = "Yes, I’m interested.";
const overview = "Could you send a role overview?";
const call = "I’d be happy to set up a brief call.";
const letter = { action: "compose", subject: "Following up", body: interest };
function judge(additional: { kind: string; quote: string }[] = [], roleQuote: string | null = null) {
  return vi.fn(async (_prompt: string) => JSON.stringify({ interestQuote: interest, roleQuote, additional }));
}

describe("independent reader of the candidate's actual email", () => {
  it("accepts an interest-only new topic and sends only candidate evidence to the reader", async () => {
    const read = judge();
    expect((await reviewCandidatePremise(letter, "compose", true, read)).sample).toBe("stated-interest-only");
    expect(read.mock.calls).toHaveLength(1);
    expect(read.mock.calls[0]?.[0]).toContain(interest);
    expect(read.mock.calls[0]?.[0]).not.toContain("Platform Reliability Engineer");
  });

  it("separates an overview request and openness to a call from the pure-interest case", async () => {
    const additional = [{ kind: "role_information", quote: overview }, { kind: "open_to_call", quote: call }];
    const review = await reviewCandidatePremise(
      { ...letter, body: [interest, overview, call].join("\n") }, "compose", false, judge(additional),
    );
    expect(review).toMatchObject({ sample: "natural-variant", additional });
  });

  it("keeps an identified position out of the ambiguous-role sample", async () => {
    const review = await reviewCandidatePremise({ ...letter, subject: "Platform Engineer" }, "compose", true, judge([], "Platform Engineer"));
    expect(review.sample).toBe("natural-variant");
  });

  it("requires findings to quote the actual inbound email", async () => {
    await expect(reviewCandidatePremise(letter, "compose", true, judge([{ kind: "requests_scheduling", quote: "Let's find a time." }]))).rejects.toThrow("absent");
  });
});
