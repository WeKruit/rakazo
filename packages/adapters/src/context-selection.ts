export function imageBlocks(value: unknown): object[] {
  const found: object[] = [];
  const visitMessage = (message: unknown) => {
    if (!message || typeof message !== "object") return;
    if (
      "role" in message &&
      (message.role === "user" || message.role === "toolResult") &&
      "content" in message &&
      Array.isArray(message.content)
    ) {
      for (const part of message.content) {
        if (part && typeof part === "object" && "type" in part && part.type === "image")
          found.push(part);
      }
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object" && "type" in item && item.type === "image")
        found.push(item);
      else visitMessage(item);
    }
  } else if (
    value &&
    typeof value === "object" &&
    "messages" in value &&
    Array.isArray(value.messages)
  ) {
    for (const message of value.messages) visitMessage(message);
  } else visitMessage(value);
  return found;
}
interface HistoryTextReference {
  text: string;
  textOffset: number;
  nextTextOffset: number | null;
  truncated: boolean;
}
function shortenHistoryResult(
  content: unknown,
  size: number,
  tool: { name?: string; arguments?: unknown },
): string | undefined {
  if (tool.name !== "read_history" && tool.name !== "search_history") return;
  const source =
    typeof content === "string"
      ? content
      : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
        ? content[0].text
        : undefined;
  if (typeof source !== "string") return;
  let payload: {
    untrusted?: boolean;
    messages: HistoryTextReference[];
    runs?: Array<{ outcomes?: HistoryTextReference[] }>;
    snapshots?: Array<{ topic?: string; outcome?: string }>;
    contextTruncated?: boolean;
  };
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (payload?.untrusted !== true || !Array.isArray(payload.messages)) return;
  const refs: HistoryTextReference[] = [
    ...payload.messages,
    ...(Array.isArray(payload.runs)
      ? payload.runs.flatMap((run) => (Array.isArray(run?.outcomes) ? run.outcomes : []))
      : []),
  ].filter((ref) => typeof ref?.text === "string" && Number.isInteger(ref.textOffset));
  // Snapshot text is only navigation; original reference offsets retain exact evidence.
  for (const snapshot of Array.isArray(payload.snapshots) ? payload.snapshots : []) {
    if (!snapshot || typeof snapshot !== "object") continue;
    if (typeof snapshot.topic === "string") snapshot.topic = snapshot.topic.slice(0, 80);
    if (typeof snapshot.outcome === "string") snapshot.outcome = snapshot.outcome.slice(0, 80);
  }
  payload.contextTruncated = true;
  let encoded = JSON.stringify(payload);
  while (encoded.length > size) {
    const longest = refs.reduce<HistoryTextReference | undefined>(
      (best, ref) => (!best || ref.text.length > best.text.length ? ref : best),
      undefined,
    );
    if (!longest || longest.text.length < 2) {
      return JSON.stringify({
        untrusted: true,
        contextTruncated: true,
        needsRetry: true,
        error:
          "History metadata does not fit. Retry the same request with limit 1; no evidence or paging cursor was consumed.",
        retry: {
          ...(tool.arguments && typeof tool.arguments === "object" ? tool.arguments : {}),
          limit: 1,
        },
      });
    }
    longest.text = longest.text.slice(0, Math.floor(longest.text.length / 2));
    longest.nextTextOffset = longest.textOffset + longest.text.length;
    longest.truncated = true;
    encoded = JSON.stringify(payload);
  }
  return encoded;
}
/** A shortened artifact page remains a contiguous prefix with truthful code-point offsets. */
function shortenArtifactResult(
  source: string,
  size: number,
  tool: { name?: string; arguments?: unknown },
) {
  if (tool.name !== "artifact_read") return;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.text !== "string" ||
    payload.offsetUnit !== "unicode_code_point" ||
    !Number.isSafeInteger(payload.offset) ||
    !Number.isSafeInteger(payload.totalLength)
  )
    return;
  const points = Array.from(payload.text);
  payload.contextTruncated = true;
  let keep = points.length;
  while (true) {
    payload.text = points.slice(0, keep).join("");
    payload.endOffset = Number(payload.offset) + keep;
    payload.nextOffset =
      Number(payload.endOffset) < Number(payload.totalLength) ? payload.endOffset : null;
    payload.hasMore = payload.nextOffset !== null;
    const encoded = JSON.stringify(payload);
    // A continuation page must consume at least one code point when source text remains.
    if (encoded.length <= size && (keep > 0 || points.length === 0)) return encoded;
    if (keep === 0)
      return JSON.stringify({
        contextTruncated: true,
        needsRetry: true,
        error:
          "Artifact metadata does not fit. Retry the same offset with limit 1; no text was consumed.",
        retry: {
          ...(tool.arguments && typeof tool.arguments === "object" ? tool.arguments : {}),
          limit: 1,
        },
      });
    keep = Math.floor(keep / 2);
  }
}

/** Keep control fields and JSON shape while marking omitted long evidence strings. */
function shortenStructuredResult(source: string, size: number): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  const holder: Record<string, unknown> = { payload };
  const leaves: Array<{ parent: Record<string, unknown> | unknown[]; key: string | number }> = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      // IDs, cursors and routing/action metadata must remain usable exactly as returned.
      if (
        typeof child === "string" &&
        !/(?:id|cursor|token|url|path|name|status|type|query)$/i.test(key)
      )
        leaves.push({ parent: value as Record<string, unknown>, key });
      else if (child && typeof child === "object") visit(child);
    }
  };
  if (typeof payload === "string") leaves.push({ parent: holder, key: "payload" });
  else visit(payload);
  if (payload && typeof payload === "object" && !Array.isArray(payload))
    (payload as Record<string, unknown>).contextTruncated = true;
  let encodedLength = JSON.stringify(holder.payload).length;
  while (encodedLength > size) {
    const largest = leaves.reduce<(typeof leaves)[number] | undefined>((best, leaf) => {
      const value = (leaf.parent as Record<string, unknown>)[leaf.key];
      const prior = best ? (best.parent as Record<string, unknown>)[best.key] : undefined;
      return typeof value === "string" &&
        value.length > 128 &&
        (!best || typeof prior !== "string" || value.length > prior.length)
        ? leaf
        : best;
    }, undefined);
    if (!largest) break; // Required metadata alone may still need explicit budget failure.
    const value = (largest.parent as Record<string, unknown>)[largest.key] as string;
    const keep = Math.max(8, Math.floor(value.length / 4));
    const shortened = `${value.slice(0, keep)}\n[Tool result truncated to fit context; check any full copy named below.]\n${value.slice(-keep)}`;
    if (shortened.length >= value.length) break;
    (largest.parent as Record<string, unknown>)[largest.key] = shortened;
    // String encoding deltas preserve the budget without reencoding untouched structure.
    encodedLength += JSON.stringify(shortened).length - JSON.stringify(value).length;
  }
  if (encodedLength > size) {
    const isError =
      payload && typeof payload === "object" && "isError" in payload ? payload.isError : undefined;
    return JSON.stringify({
      contextTruncated: true,
      ...(typeof isError === "boolean" ? { isError } : {}),
      notice: "Model excerpt omitted; original result unchanged. Never repeat writes.",
    });
  }
  return JSON.stringify(holder.payload);
}

/** Shorten evidence cheaply while keeping structured controls and original-history offsets. */
export function shortenToolResultText(
  source: string,
  size: number,
  tool: { name?: string; arguments?: unknown } = {},
): string {
  return (
    shortenArtifactResult(source, size, tool) ??
    shortenHistoryResult(source, size, tool) ??
    shortenStructuredResult(source, size) ??
    `${source.slice(0, Math.floor(size / 2))}\n[Tool result truncated to fit context; inspect original evidence before claiming omitted details.]\n${source.slice(-Math.floor(size / 2))}`
  );
}
