/** One returned role result. A restart that sees the same key does not emit it again. */
export function roleReturnKey(input: {
  originSessionId: string;
  originRunId: string;
  receiptId: string;
}): string {
  return [input.originSessionId, input.originRunId, input.receiptId].join("\n");
}

/** Admit a return once. An empty receipt or empty findings is not a result to emit. */
export function admitRoleReturn(
  seen: ReadonlySet<string>,
  input: {
    originSessionId: string;
    originRunId: string;
    receiptId: string;
    findings: string;
  },
): { admit: boolean; key: string } {
  const key = roleReturnKey(input);
  if (!input.receiptId.trim() || !input.findings.trim()) return { admit: false, key };
  return { admit: !seen.has(key), key };
}

/** Findings for the conversation that asked, with the receipts that verify them. */
export function originRoleFindings(findings: string, receipts: readonly string[]): string {
  const verified = [...new Set(receipts.map((item) => item.trim()).filter(Boolean))];
  return [
    findings.trim(),
    verified.length
      ? `Verified receipts: ${verified.join(", ")}.`
      : "No verified receipt was recorded with this result.",
  ].join("\n");
}

/** One card per role. A repeated forward reuses it. */
export function forwardRoleCardNonce(groupId: string): string {
  return `forward-role:${groupId}`;
}
