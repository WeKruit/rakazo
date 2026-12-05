import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stageModelGateway } from "./stage-model-gateway.js";

it("routes only the enrolled stage identity to loopback and fails closed on a corrupt enrollment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "actor-gateway-"));
  try {
    const stage = { MODAL_ENVIRONMENT: "test", DATA_DIR: dir };
    const root = join(dir, "stage-model-acceptance", "actors");
    await mkdir(root, { recursive: true });
    const marker = join(root, createHash("sha256").update("tester").digest("hex"));
    await writeFile(marker, JSON.stringify({ port: 13738, token: "a".repeat(64) }));
    expect(await stageModelGateway("tester", stage)).toEqual({ baseUrl: "http://127.0.0.1:13738", token: "a".repeat(64) });
    expect(await stageModelGateway("other", stage)).toBeUndefined();
    expect(await stageModelGateway("tester", { ...stage, MODAL_ENVIRONMENT: "main" })).toBeUndefined();
    await writeFile(marker, JSON.stringify({ port: "bad", token: "a".repeat(64) }));
    await expect(stageModelGateway("tester", stage)).rejects.toThrow("Invalid stage model enrollment");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
