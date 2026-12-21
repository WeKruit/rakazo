// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { IntegrationProviderIdSchema } from "@rakazo/contracts";

export function integrations_setupRoutes(host: any) {
  const { deps, authed, connectionContext } = host;
  return {
    integrationSetup: {
      get: authed.integrationSetup.get.handler(async ({ context }) => {
        const canConfigure = context.actor.isDeploymentOwner;
        const providers = canConfigure
          ? await Promise.all(
              IntegrationProviderIdSchema.options.map(async (id) => ({
                id,
                configured: deps.integrationSettings
                  ? await deps.integrationSettings.configured(id)
                  : Boolean(deps.connectors.managed(id)),
              })),
            )
          : [];
        return {
          canConfigure,
          needsSetup: canConfigure && !providers.some((provider) => provider.configured),
          webUrl: new URL("/integrations/setup", deps.env.webOrigin).toString(),
          providers,
        };
      }),
      save: authed.integrationSetup.save.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.integrationSettings) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          await deps.integrationSettings.save(
            input,
            connectionContext(context.actor, "integrationSetup.save", context.signal),
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", {
            message: "Could not verify or save these credentials",
          });
        }
        return { ok: true as const };
      }),
      saveJudge: authed.integrationSetup.saveJudge.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.judgeSettings) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          await deps.judgeSettings.save(
            input,
            connectionContext(context.actor, "integrationSetup.saveJudge", context.signal),
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", { message: "Could not verify or save this key" });
        }
        return { ok: true as const };
      }),
    },
  };
}
