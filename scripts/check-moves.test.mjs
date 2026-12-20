import { describe, expect, it } from "vitest";
import { movedLines, unmatched } from "./check-moves.mjs";

const original = `import type { A } from "./a.js";
import {
  b,
  c,
} from "@rakazo/db";

function helper() {
  return b(c);
}
export function tool() {
  vi.mock("../../x.js");
  return helper();
}
`;

describe("check-moves", () => {
  it("passes a file split in two with new imports and an export added", () => {
    const first = `import { helper } from "./helper.js";
export function tool() {
  vi.mock("../../../x.js");
  return helper();
}
`;
    const second = `import { b, c } from "@rakazo/domain";
export function helper() {
  return b(c);
}
`;
    const result = unmatched(movedLines(original), [...movedLines(second), ...movedLines(first)]);
    expect(result).toEqual({ removed: [], added: [] });
  });

  it("lists a changed word in moved text", () => {
    const edited = original.replace("return helper();", "return helper() ?? null;");
    expect(unmatched(movedLines(original), movedLines(edited))).toEqual({
      removed: ["  return helper();"],
      added: ["  return helper() ?? null;"],
    });
  });

  it("counts a duplicated line as a difference", () => {
    const doubled = `${original}function helper() {\n}\n`;
    expect(unmatched(movedLines(original), movedLines(doubled)).added).toEqual([
      "function helper() {",
      "}",
    ]);
  });
});
