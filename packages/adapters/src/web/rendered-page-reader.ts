import type { PageReader } from "./keyless-http-web.js";

/**
 * Reads a script-built page through the product's own page renderer (infra/modal/page_render.py):
 * a browser in an isolated container with no product credentials, which returns the text a reader
 * sees, embedded frames included. Undefined when the deployment has no renderer.
 */
export function createRenderedPageReader(
  options: { endpoint?: string; token?: string; fetch?: typeof globalThis.fetch } = {},
): PageReader | undefined {
  const endpoint = options.endpoint ?? process.env.RAKAZO_PAGE_RENDER_URL?.trim();
  const token = options.token ?? process.env.RAKAZO_PAGE_RENDER_TOKEN?.trim();
  if (!endpoint || !token) return undefined;
  const fetch = options.fetch ?? globalThis.fetch;
  return async (url, maxChars, signal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, maxChars, token }),
    });
    if (!response.ok) throw new Error(`page renderer failed: HTTP ${response.status}`);
    const page = (await response.json()) as { url?: unknown; title?: unknown; text?: unknown };
    if (typeof page.text !== "string" || !page.text.trim())
      throw new Error("page renderer returned no text");
    return {
      url: typeof page.url === "string" ? page.url : url,
      title: typeof page.title === "string" ? page.title : "",
      text: page.text.trim(),
    };
  };
}
