import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** A release operator enrolls fresh synthetic accounts before their first SDK session. */
export async function stageModelGateway(
  userId: string,
  env = process.env,
  required = false,
): Promise<
  { baseUrl: string; token: string; reserveReplyCheck?: () => Promise<void> } | undefined
> {
  if (env.MODAL_ENVIRONMENT !== "test") return;
  const missing = () => {
    if (required) throw new Error("Missing stage model enrollment.");
    return undefined;
  };
  if (!env.DATA_DIR) return missing();
  const id = createHash("sha256").update(userId).digest("hex");
  let contents: string;
  try {
    contents = await readFile(join(env.DATA_DIR, "stage-model-acceptance", "actors", id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return missing();
    throw err;
  }
  const route = JSON.parse(contents);
  if (
    !Number.isInteger(route.port) ||
    route.port < 1024 ||
    route.port > 65535 ||
    typeof route.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(route.token)
  ) {
    throw new Error("Invalid stage model enrollment.");
  }
  const gateway = { baseUrl: `http://127.0.0.1:${route.port}`, token: route.token as string };
  if (!required && route.tabCap === undefined) return gateway;
  const age = Date.now() - route.started;
  if (
    !Number.isSafeInteger(route.started) ||
    age < 0 ||
    age >= 45 * 60_000 ||
    !Number.isFinite(route.tabCap) ||
    route.tabCap <= 0 ||
    route.tabCap > 8
  ) {
    throw new Error("Invalid stage model enrollment.");
  }
  const check = async (path: string, method: "GET" | "POST") => {
    const response = await fetch(gateway.baseUrl + path, {
      method,
      headers: { "x-api-key": gateway.token },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 204) throw new Error("Stage model lease unavailable.");
  };
  await check("/lease-health", "GET");
  return { ...gateway, reserveReplyCheck: () => check("/lease-reply-check", "POST") };
}
