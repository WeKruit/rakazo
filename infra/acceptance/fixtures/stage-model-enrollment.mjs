import { execFileSync } from "node:child_process";

/** The operator's command acknowledges the durable route before this new account can send a turn. */
export function releaseModelAccount(action, email, userId) {
  const command = process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND;
  if (!command) return;
  execFileSync(command, [action, email, ...(userId ? [userId] : [])], { stdio: ["ignore", "inherit", "inherit"], timeout: 90_000 });
}
