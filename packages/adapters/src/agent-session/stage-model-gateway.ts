import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PrismaClient } from "@rakazo/db";

// Account identifiers come from the three release fixture generators.
function controlledActor(email: string) {
  const address = email.toLowerCase();
  if (!address.endsWith("@example.com")) return false;
  const id = address.slice(0, -"@example.com".length);
  const prefix = "kruit-sim-tab-qa-";
  if (id.startsWith(prefix)) return /^\d{13}-[a-f0-9]{16}$/.test(id.slice(prefix.length));
  return ["kruit-sim-leased-memory-", "kruit-sim-leased-template-then-send-"].some(
    (gate) => id.startsWith(gate) && /^\d{13}-[a-z0-9]{1,4}$/.test(id.slice(gate.length)),
  );
}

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
      requiresStageLease: stage && controlledActor(account.email ?? ""),
    }
  );
}

export async function verifyStageLease(
  required: boolean,
  gateway: Awaited<ReturnType<typeof stageModelGateway>>,
  spaceId: string,
) {
  if (!required) return;
  if (!gateway?.reserveReplyCheck || !gateway.revalidate)
    throw new Error("Missing Stage model enrollment.");
  await gateway.revalidate(spaceId);
}

/** A release operator enrolls fresh synthetic accounts before their first SDK session. */
export async function stageModelGateway(
  userId: string,
  env = process.env,
): Promise<
  | {
      baseUrl: string;
      token: string;
      revalidate?: (spaceId: string) => Promise<void>;
      reserveReplyCheck?: (spaceId: string) => Promise<void>;
    }
  | undefined
> {
  if (env.MODAL_ENVIRONMENT !== "test" || !env.DATA_DIR) return;
  const id = createHash("sha256").update(userId).digest("hex");
  const root = join(env.DATA_DIR, "stage-model-acceptance");
  const marker = join(root, "actors", id);
  let contents: string;
  try {
    contents = await readFile(marker, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  let route: {
    port: number;
    token: string;
    lease: string;
    actorHash: string;
    started: number;
    tabCap?: number;
  };
  try {
    route = JSON.parse(contents);
  } catch {
    throw new Error("Invalid stage model enrollment.");
  }
  if (
    !Number.isInteger(route?.port) ||
    route.port < 1024 ||
    route.port > 65535 ||
    typeof route.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(route.token)
  ) {
    throw new Error("Invalid stage model enrollment.");
  }
  const gateway = { baseUrl: `http://127.0.0.1:${route.port}`, token: route.token };
  if (route.tabCap === undefined) return gateway;
  const { actorHash, ...shared } = route;
  const digest = createHash("sha256").update(contents).digest("hex");
  if (
    !Number.isSafeInteger(route.started) ||
    actorHash !== id ||
    typeof route.lease !== "string" ||
    !/^[a-f0-9]{32}$/.test(route.lease) ||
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
    if (
      response.status !== 204 ||
      (method === "GET" && response.headers.get("x-lease-reply-check") !== "1")
    )
      throw new Error("Stage model lease unavailable.");
  };
  // An SDK process may serve several turns. Pin this actor and this generation even
  // if a replacement route points to another live proxy on the same container.
  const verifyBinding = async (spaceId: string) => {
    const [current, pin, spacePin, generation] = await Promise.all([
      readFile(marker, "utf8"),
      readFile(join(marker + ".claim", "binding"), "utf8"),
      readFile(join(marker + ".claim", "space"), "utf8"),
      readFile(join(root, shared.lease, "route.json"), "utf8"),
    ]);
    const age = Date.now() - shared.started;
    if (
      current !== contents ||
      pin !== digest ||
      !spaceId ||
      spacePin !==
        createHash("sha256")
          .update(JSON.stringify([digest, spaceId]))
          .digest("hex") ||
      generation !== JSON.stringify(shared) ||
      age < 0 ||
      age >= 45 * 60_000
    )
      throw new Error("Invalid stage model enrollment.");
  };
  const revalidate = async (spaceId: string) => {
    await verifyBinding(spaceId);
    await check("/lease-health", "GET");
    // The gateway only attests to its own capabilities. The actor may have
    // expired or lost its assignment while that request was outstanding.
    await verifyBinding(spaceId);
  };
  return {
    ...gateway,
    revalidate,
    reserveReplyCheck: async (spaceId) => {
      await revalidate(spaceId);
      await check("/lease-reply-check", "POST");
      await verifyBinding(spaceId);
    },
  };
}
