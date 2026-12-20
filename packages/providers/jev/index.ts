/** TypeSafe System One, the judge the product calls Jev. */
export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

export function systemOneRequest(
  fetchImpl: typeof fetch,
  apiKey: string,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  return fetchImpl(SYSTEM_ONE_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
}
