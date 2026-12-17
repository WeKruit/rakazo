import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PrismaClient } from "@rakazo/db";

// Use the authenticated owner read that already supplies the signing name. No address
// leaves this read, and a missing route must not erase the account's lease requirement.
export async function sessionOwner(
  db: Pick<PrismaClient, "user">,
  userId: string,
  env = process.env,
) {
  const stage = env.MODAL_ENVIRONMENT === "test";
  const account = await db.user.findUnique({
    where: { id: userId },
    select: { name: true, ...(stage ? { email: true } : {}) },
  });
  if (stage && !account?.email) throw new Error("Unknown Stage account.");
  return (
    account && {
      name: account.name,
      requiresStageLease:
        stage && /^kruit-sim-tab-qa-\d{13}-[a-f0-9]{16}@example\.com$/i.test(account.email ?? ""),
    }
  );
}

export function verifyStageLease(
  required: boolean,
  gateway: Awaited<ReturnType<typeof stageModelGateway>>,
) {
  if (required && !gateway?.reserveReplyCheck) throw new Error("Missing Stage model enrollment.");
}

/** A release operator enrolls fresh synthetic accounts before their first SDK session. */
export async function stageModelGateway(
  userId: string,
  env = process.env,
): Promise<
  { baseUrl: string; token: string; reserveReplyCheck?: () => Promise<void> } | undefined
> {
  if (env.MODAL_ENVIRONMENT !== "test" || !env.DATA_DIR) return;
  const id = createHash("sha256").update(userId).digest("hex");
  let contents: string;
  try {
    contents = await readFile(join(env.DATA_DIR, "stage-model-acceptance", "actors", id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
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
  if (route.tabCap === undefined) return gateway;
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
