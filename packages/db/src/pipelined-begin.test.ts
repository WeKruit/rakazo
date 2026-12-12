import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { pipelineBegin } from "./pipelined-begin.js";

function fakeClient() {
  const sent: string[] = [];
  const replies = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();
  const client = {
    query: (arg: { text: string }) => {
      sent.push(arg.text);
      return new Promise((resolve, reject) => replies.set(arg.text, { resolve, reject }));
    },
  } as unknown as PoolClient;
  return { client, sent, replies };
}

describe("pipelined BEGIN", () => {
  it("sends BEGIN without waiting and settles the transaction's statements after its reply", async () => {
    const { client, sent, replies } = fakeClient();
    pipelineBegin(client);
    await client.query({ text: "BEGIN" });
    const read = client.query({ text: "SELECT 1" });
    expect(sent).toEqual(["BEGIN", "SELECT 1"]);
    let settled = false;
    void read.then(() => (settled = true));
    replies.get("SELECT 1")!.resolve({ rows: [[1]] });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    replies.get("BEGIN")!.resolve({});
    await expect(read).resolves.toEqual({ rows: [[1]] });
  });

  it("fails every statement of a transaction whose BEGIN failed, until it ends", async () => {
    const { client, replies } = fakeClient();
    pipelineBegin(client);
    await client.query({ text: "BEGIN" });
    const read = client.query({ text: "SELECT 1" });
    const rollback = client.query({ text: "ROLLBACK" });
    replies.get("BEGIN")!.reject(new Error("connection lost"));
    replies.get("SELECT 1")!.resolve({ rows: [] });
    replies.get("ROLLBACK")!.resolve({});
    await expect(read).rejects.toThrow("connection lost");
    await expect(rollback).rejects.toThrow("connection lost");
    const next = client.query({ text: "SELECT 2" });
    replies.get("SELECT 2")!.resolve({ rows: [[2]] });
    await expect(next).resolves.toEqual({ rows: [[2]] });
  });

  it("forgets an unfinished transaction when the client goes back to the pool", async () => {
    const { client, replies } = fakeClient();
    const reset = pipelineBegin(client);
    await client.query({ text: "BEGIN" });
    replies.get("BEGIN")!.reject(new Error("connection lost"));
    reset();
    const next = client.query({ text: "SELECT 3" });
    replies.get("SELECT 3")!.resolve({ rows: [[3]] });
    await expect(next).resolves.toEqual({ rows: [[3]] });
  });
});
