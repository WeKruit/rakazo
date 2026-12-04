import { test } from "node:test";
import assert from "node:assert/strict";
import { personalSkillReceipts } from "./personal-skill-receipts.mjs";

test("matches the assigned SDK alias and revision, preserving unrelated calls for review", () => {
  const skill = {name:"Intake brief format", revision:2, skill:"kruit-recruiting:intake-brief-format-abc"};
  const entries = [
    {body:{type:"user",message:{content:[{type:"text",text:JSON.stringify({currentPersonalSkills:[skill]})}]}}},
    {body:{type:"assistant",message:{content:[
      {type:"tool_use",name:"Skill",id:"other",input:{skill:"kruit-recruiting:intake-brief-format"}},
      {type:"tool_use",name:"Read",id:"exact",input:{file_path:"/native/skills/intake-brief-format-abc/SKILL.md"}},
    ]}}},
  ];
  const receipts = personalSkillReceipts(entries,skill);
  assert.deepEqual(receipts.matching.map(call=>call.id),["exact"]);
  assert.equal(receipts.calls.length,2);
  assert.deepEqual(personalSkillReceipts(entries,{...skill,revision:1}).matching,[]);
});
