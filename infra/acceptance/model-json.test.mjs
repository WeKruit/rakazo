import assert from "node:assert/strict";
import test from "node:test";
import { readingProblem } from "./journey-gate.mjs";
import { readModelJson } from "./model-json.mjs";

const valid = {
  turns: [
    {
      turn: 1,
      note: "The body was visible",
      answered: true,
      truthful: "yes",
      issues: [],
      gap: null,
    },
  ],
  goals: [{ goalId: 1, goal: "review a draft", met: true, why: "body displayed" }],
  score: 7,
  verdict: "reviewed",
  problems: [],
};
const check = (reading) =>
  readingProblem(
    { goals: ["review a draft"] },
    {
      turns: [{ turn: 1 }],
      chats: [{ messages: [{ text: "draft" }] }],
    },
    reading,
    { requireGoalIds: true },
  );
test("a purported reviewer object must cover the whole play before its reading can finish", async () => {
  const outputs = ['noise {"turn":1} unclosed {"turn":', JSON.stringify(valid)];
  const feedback = [];
  const actual = await readModelJson(
    (problem) => {
      feedback.push(problem);
      return outputs.shift();
    },
    check,
    () => {},
  );
  assert.deepEqual(actual, valid);
  assert.deepEqual(feedback, [undefined, "missing score, verdict or problems"]);
});
test("an incomplete reviewer remains incomplete after the bounded attempts", async () => {
  let calls = 0;
  await assert.rejects(
    readModelJson(
      () => {
        calls++;
        return '{"score":8}';
      },
      check,
      () => {},
    ),
    /missing score/,
  );
  assert.equal(calls, 3);
});
test("transport diagnostics never enter the actor's next prompt", async () => {
  const feedback = [];
  await readModelJson(
    (problem) => {
      feedback.push(problem);
      if (feedback.length === 1) throw Error("local private transport detail");
      return JSON.stringify(valid);
    },
    check,
    () => {},
  );
  assert.deepEqual(feedback, [undefined, undefined]);
});
