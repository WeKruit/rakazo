import { execFileSync } from "node:child_process";

// Only the operator's opt-in quick wave uses reserved synthetic addresses. The
// full gate also runs template-then-send and has no quick-wave enrollment hook.
export function releaseFixtureLabel(name, env = process.env) {
  if (env.RAKAZO_STAGE_MODEL_WAVE !== "tab") return name;
  if (!env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND || !["memory", "template-then-send"].includes(name))
    throw new Error("Missing enrollment command or unexpected metered fixture");
  return "leased-" + name;
}

/** The operator's command acknowledges the durable route before this new account can send a turn. */
export function releaseModelAccount(action, email, userId, spaceId) {
  const command = process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND;
  if (!command) return;
  execFileSync(command, [action, email, ...(userId ? [userId] : []), ...(spaceId ? [spaceId] : [])], { stdio: ["ignore", "inherit", "inherit"], timeout: 90_000 });
}

/** Fresh template/memory accounts have no selected recipients or paid sourcing assignment. */
export async function restrictReleaseIntegrations(rpc, account, email, operator = releaseModelAccount) {
  if (!process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND) return;
  await rpc("onboarding/ensureRecruiting", {});
  const me = await rpc("me", {});
  if (!me.spaceId || me.userId !== account.userId) throw Error("Unexpected release account identity");
  operator("restrict", email, me.userId, me.spaceId);
  if ((await rpc("mcp/servers/list", {})).some((server) => server.enabled))
    throw Error("A release account still has an external integration enabled");
}

/** Arm teardown before enrollment. A failed sign-in can leave the client without a session. */
export function releaseAccountCleanup(user, account, email, password) {
  let pending;
  async function remove() {
    let me;
    try {
      if (!user.cookie()) await user.auth(email, password);
      me = await user.rpc("me", {});
    } catch {
      throw Error("Release account cleanup could not verify the session");
    }
    if (!account?.userId || me?.userId !== account.userId)
      throw Error("Release account cleanup refused an unexpected identity");
    try {
      await user.deleteAccount(email, password);
    } catch {
      throw Error("Release account cleanup was not confirmed");
    }
  }
  return () => pending ??= remove();
}
