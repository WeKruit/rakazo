import assert from "node:assert/strict";
import test from "node:test";
import { observedSkillRead } from "./observed-skill-read.mjs";

test("a new inbound turn requires its own successful model-initiated read", () => {
  const name = "Answer candidate replies";
  const body = "Signed instructions for the role.";
  const ask = { role: "user", content: "This turn received an inbound message." };
  const call = {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "read",
        name: "Skill",
        input: { skill: "kruit-recruiting:answer-candidate-replies" },
      },
    ],
  };
  const result = (id, failed = false) => ({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: body }],
  });
  const check = (messages) => observedSkillRead(messages, name, body, ask.content);
  assert.equal(check([call, result("read"), ask, { role: "user", content: body }]), false);
  assert.equal(check([ask, call, result("another-call")]), false);
  assert.equal(check([ask, call, result("read", true)]), false);
  assert.equal(check([ask, call, result("read")]), true);
});
