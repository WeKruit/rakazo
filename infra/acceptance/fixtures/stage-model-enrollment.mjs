import { execFileSync } from "node:child_process";

/** The operator's command acknowledges the durable route before this new account can send a turn. */
export function releaseModelAccount(action, email, userId) {
  const command = process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND;
  if (!command) return;
  execFileSync(command, [action, email, ...(userId ? [userId] : [])], { stdio: ["ignore", "inherit", "inherit"], timeout: 90_000 });
}

/** Fresh template/memory accounts have no selected recipients or paid sourcing assignment. */
export async function restrictReleaseIntegrations(rpc) {
  if (!process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND) return;
  await rpc("onboarding/ensureRecruiting", {});
  const enabled = async () => (await rpc("mcp/servers/list", {})).filter((server) => server.enabled);
  for (const server of await enabled()) {
    await rpc("mcp/servers/update", {
      id: server.id,
      config: { slug: server.slug, name: server.name, description: server.description ?? "",
        enabled: false, transport: server.transport, endpoint: server.endpoint },
    });
  }
  if ((await enabled()).length) throw Error("A release account still has an external integration enabled");
}
