import assert from "node:assert/strict";
import test from "node:test";
import { independentQuestions } from "./independent-questions.mjs";

const journey = { goals: ["greeting", "activity", "balance"], maxTurns: 5, independentQuestions: true };
const said = (goalId, text = "My question") => ({ move: { action: "say", goalId, text }, replyTo: [{seq: 2}] });

test("allows a follow-up in the recruiter's words and reserves time to try every independent question", () => {
  const turns = [said(1)];
  assert.equal(independentQuestions(journey, turns).validate(said(1, "说重点").move), null);
  turns.push(said(1), { ...said(2), replyTo: [] });
  const remaining = independentQuestions(journey, turns);
  assert.ok(remaining.prompt.includes("Questions still to ask: 2, 3"));
  assert.ok(remaining.validate({ action: "done" }));
  assert.ok(remaining.validate(said(1).move));
  assert.equal(remaining.validate(said(3, "我还剩多少使用额度").move), null);
  assert.ok(remaining.validate({ action: "say", text: "今儿有啥活", goalId: "2" }));
  turns.push(said(3), said(2));
  assert.equal(independentQuestions(journey, turns).validate({ action: "done" }), null);
});

test("leaves connected workflows free to stop when a prerequisite fails", () => {
  assert.equal(independentQuestions({ ...journey, independentQuestions: false }, []), undefined);
});
