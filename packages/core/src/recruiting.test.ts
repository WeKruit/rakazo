import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";

describe("shared recruiting material readers", () => {
  it("verifies the saved bytes rather than trusting a reference or metadata", async () => {
    expect(core.verifyRecruitingArtifactBytes).toBeTypeOf("function");
    const bytes = Buffer.from("Original source 游标 🧭\n");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await expect(core.verifyRecruitingArtifactBytes(bytes, hash)).resolves.toBeUndefined();
    await expect(
      core.verifyRecruitingArtifactBytes(Buffer.from("Changed"), hash),
    ).rejects.toThrow();
  });

  it("reads one exact nested JSON string without losing escaped characters or whitespace", () => {
    expect(core.readRecruitingJsonString).toBeTypeOf("function");
    const text = '  Built 🧭 systems.\nUses "quoted" field names.  ';
    const bytes = Buffer.from(JSON.stringify({ people: [{ evidence: text }] }));
    expect(core.readRecruitingJsonString(bytes, ["people", 0, "evidence"])).toBe(text);
    expect(core.readRecruitingJsonString(Buffer.from(JSON.stringify(text)), [])).toBe(text);
  });

  it("rejects missing, inherited, non-string and malformed JSON material paths", () => {
    expect(core.readRecruitingJsonString).toBeTypeOf("function");
    const bytes = Buffer.from('{"people":[{"evidence":"Read","count":2}],"__proto__":"forged"}');
    for (const path of [
      ["people", 0, "missing"],
      ["people", "0", "evidence"],
      ["people", 0, "count"],
      ["__proto__"],
      ["constructor"],
      ["prototype"],
      ["people", -1],
      ["people", 0.5],
    ])
      expect(() => core.readRecruitingJsonString(bytes, path)).toThrow();
    expect(() => core.readRecruitingJsonString(Buffer.from([0xff]), [])).toThrow();
    expect(() => core.readRecruitingJsonString(Buffer.from("{broken"), [])).toThrow();
  });

  it("preserves exact UTF-16 source selections and rejects invalid ranges", () => {
    expect(core.validateRecruitingTextSelection).toBeTypeOf("function");
    const text = "\nA🧭B\n";
    expect(() => core.validateRecruitingTextSelection(text, 2, 4, "🧭")).not.toThrow();
    expect(() => core.validateRecruitingTextSelection(text, 0, text.length, text)).not.toThrow();
    for (const [start, end, quote] of [
      [2, 3, "\ud83e"],
      [3, 4, "\udded"],
      [-1, 1, ""],
      [1, 1, ""],
      [4, 2, ""],
      [0.5, 2, "\nA"],
      [0, Number.POSITIVE_INFINITY, text],
      [0, text.length + 1, text],
      [2, 4, "wrong"],
    ] as const)
      expect(() => core.validateRecruitingTextSelection(text, start, end, quote)).toThrow();
  });
});

describe("native recruiting result snapshot reads", () => {
  const rows = [
    {
      name: { value: "Synthetic person", source_id: "s1" },
      label: "Strong Match",
      _sources: { s1: "https://example.test/profile" },
      missing: null,
    },
  ];
  const snapshot = {
    version: 1,
    taskId: "task",
    actionId: "action",
    operation: "rows",
    effectId: "read-effect",
    request: { task_id: "provider-task", cursor: "  opaque/游标==  ", limit: 10 },
    providerResult: { rows, next_cursor: null },
    observation: {
      deliveryState: "accepted",
      providerTaskId: "provider-task",
      observedProviderState: null,
      done: null,
      providerApplicationConfirmed: false,
      automaticRetry: false,
      usage: null,
      rows,
      nextCursor: null,
      outputId: "real-output",
    },
  };
  function fixture(value: unknown = snapshot) {
    const bytes = Buffer.from(JSON.stringify(value));
    const artifact = {
      artifactId: "rows-artifact",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    return {
      bytes,
      expected: {
        task: { id: "task", providerTaskId: "provider-task" },
        action: { id: "action", taskId: "task", outputArtifacts: [artifact] },
        artifact,
      },
    };
  }
  it("reads exact provider rows and preserves opaque page metadata without making judgments", async () => {
    expect(core.readRecruitingResearchReadArtifact).toBeTypeOf("function");
    const f = fixture();
    const result = await core.readRecruitingResearchReadArtifact(f.bytes, f.expected);
    expect(result).toEqual(snapshot);
    expect(result.observation.rows).toEqual(rows);
    expect(result).not.toHaveProperty("assessment");
    expect(result).not.toHaveProperty("candidateKey");
  });
  it.each([
    "bytes",
    "task",
    "action",
    "action-task",
    "provider",
    "request",
    "membership",
    "hash-ref",
    "utf8",
  ])("rejects a snapshot with mismatched %s", async (boundary) => {
    expect(core.readRecruitingResearchReadArtifact).toBeTypeOf("function");
    const value = structuredClone(snapshot);
    if (boundary === "task") value.taskId = "foreign-task";
    if (boundary === "action") value.actionId = "foreign-action";
    if (boundary === "provider") value.observation.providerTaskId = "foreign-provider";
    if (boundary === "request") value.request.task_id = "foreign-provider";
    const f = fixture(value);
    if (boundary === "action-task") f.expected.action.taskId = "foreign-task";
    if (boundary === "bytes") f.bytes = Buffer.from("{}");
    if (boundary === "membership") f.expected.action.outputArtifacts = [];
    if (boundary === "hash-ref")
      f.expected.action.outputArtifacts = [{ ...f.expected.artifact, sha256: "a".repeat(64) }];
    if (boundary === "utf8") {
      f.bytes = Buffer.from([0xff]);
      f.expected.artifact.sha256 = createHash("sha256").update(f.bytes).digest("hex");
    }
    await expect(core.readRecruitingResearchReadArtifact(f.bytes, f.expected)).rejects.toThrow();
  });
  it("keeps status receipts distinct and does not turn absent cursors into end-of-results", async () => {
    expect(core.readRecruitingResearchReadArtifact).toBeTypeOf("function");
    const { rows: _, nextCursor: __, outputId: ___, ...observation } = snapshot.observation;
    const f = fixture({
      ...snapshot,
      operation: "status",
      providerResult: { state: "completed", done: true },
      observation: { ...observation, observedProviderState: "completed", done: true },
    });
    const result = await core.readRecruitingResearchReadArtifact(f.bytes, f.expected);
    expect(result.operation).toBe("status");
    expect(result.observation).not.toHaveProperty("rows");
    expect(result.observation).not.toHaveProperty("nextCursor");
  });
  it.each(["missing-rows", "status-rows", "unknown-rows"])(
    "rejects contradictory %s envelopes",
    async (boundary) => {
      const value: Record<string, unknown> = structuredClone(snapshot);
      const observation = { ...snapshot.observation } as Record<string, unknown>;
      if (boundary === "missing-rows") delete observation.rows;
      if (boundary === "status-rows") value.operation = "status";
      if (boundary === "unknown-rows") observation.deliveryState = "unknown";
      const f = fixture({ ...value, observation });
      await expect(core.readRecruitingResearchReadArtifact(f.bytes, f.expected)).rejects.toThrow();
    },
  );
});

