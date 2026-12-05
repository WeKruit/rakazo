import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** A release operator enrolls fresh synthetic accounts before their first SDK session. */
export async function stageModelGateway(userId: string, env = process.env) {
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
  if (!Number.isInteger(route.port) || route.port < 1024 || route.port > 65535 ||
      typeof route.token !== "string" || !/^[a-f0-9]{64}$/.test(route.token)) {
    throw new Error("Invalid stage model enrollment.");
  }
  return { baseUrl: `http://127.0.0.1:${route.port}`, token: route.token as string };
}
