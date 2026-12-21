// Claude Managed Agents REST surface the managed Kruit driver uses: sessions, events and their SSE
// stream (platform docs: managed-agents/sessions, events-and-streaming, client patterns 1, 5, 7).
// Plain fetch keeps the repository's one Anthropic SDK version pinned by the Agent SDK.

const API = "https://api.anthropic.com";
const BETA = "managed-agents-2026-04-01";
const MEMORY_BETA = "agent-memory-2026-07-22";

/** One session event as the API returns it. Fields are read by name; unknown ones pass through. */
export interface ManagedEvent {
  id?: string;
  type: string;
  processed_at?: string | null;
  [field: string]: unknown;
}

export class ManagedApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Managed Agents API ${status}: ${body.slice(0, 500)}`);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

export class ManagedApi {
  constructor(private readonly key: string) {}

  private headers(json = false, beta = BETA): Record<string, string> {
    return {
      "x-api-key": this.key,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": beta,
      ...(json ? { "content-type": "application/json" } : {}),
    };
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, beta = BETA): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: this.headers(body !== undefined, beta),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new ManagedApiError(response.status, text);
    return (text ? JSON.parse(text) : {}) as T;
  }

  createSession(params: Record<string, unknown>, signal?: AbortSignal) {
    return this.request<{ id: string; status: string }>("POST", "/v1/sessions", params, signal);
  }

  /** Memory store endpoints take their own beta header, never together with the sessions one. */
  createMemoryStore(params: { name: string; description: string; metadata?: Record<string, string> }) {
    return this.request<{ id: string }>("POST", "/v1/memory_stores", params, undefined, MEMORY_BETA);
  }

  retrieveSession(sessionId: string, signal?: AbortSignal) {
    return this.request<{ id: string; status: string }>("GET", `/v1/sessions/${sessionId}`, undefined, signal);
  }

  /**
   * Sends events, retrying what a retry can change (reference custom tool loop): 5xx, 408, 409,
   * 429 and network errors. Any other refusal is returned as the API's answer.
   */
  async send(
    sessionId: string,
    events: Record<string, unknown>[],
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; status: number; body: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.request("POST", `/v1/sessions/${sessionId}/events`, { events }, signal);
        return { ok: true };
      } catch (error) {
        if (signal?.aborted) throw error;
        const status = error instanceof ManagedApiError ? error.status : 0;
        if (status === 401 || status === 403) throw error;
        if (status && status < 500 && ![408, 409, 429].includes(status))
          return { ok: false, status, body: (error as ManagedApiError).body };
        if (attempt >= 5) throw error;
        await sleep(Math.min(10_000, 1_000 * 2 ** attempt), signal);
      }
    }
  }

  /** The session's whole event history, oldest first. */
  async *list(sessionId: string, signal?: AbortSignal): AsyncGenerator<ManagedEvent> {
    let page: string | null | undefined;
    do {
      const query = new URLSearchParams({ limit: "1000", ...(page ? { page } : {}) });
      const result = await this.request<{ data: ManagedEvent[]; next_page?: string | null }>(
        "GET",
        `/v1/sessions/${sessionId}/events?${query}`,
        undefined,
        signal,
      );
      yield* result.data ?? [];
      page = result.next_page;
    } while (page);
  }

  /**
   * The live SSE stream, with live previews of the agent's text (`event_deltas[]=agent.message`).
   * Ends when the server closes it; the caller reconnects with a history read (pattern 1).
   */
  async *stream(sessionId: string, signal: AbortSignal): AsyncGenerator<ManagedEvent> {
    const response = await fetch(
      `${API}/v1/sessions/${sessionId}/events/stream?event_deltas%5B%5D=agent.message`,
      { headers: { ...this.headers(), accept: "text/event-stream" }, signal },
    );
    if (!response.ok || !response.body)
      throw new ManagedApiError(response.status, await response.text().catch(() => ""));
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        try {
          yield JSON.parse(data) as ManagedEvent;
        } catch {
          // A frame that is not JSON (a heartbeat comment) carries no event.
        }
      }
    }
  }
}
