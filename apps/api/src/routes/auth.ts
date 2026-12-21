// @ts-nocheck
import { discoveryWarmJob } from "@rakazo/adapter-kit";
import type { Me } from "@rakazo/contracts";
import { ensureKruitWatch, ensureRecruitingWorkspace } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import { aiConsentStatus, allowAiConsent } from "../ai-consent.js";
import { logClientError } from "../client-errors.js";
import { chooseFocus, dismissFocus, markAppConnected, promptFocus, startOnboarding } from "../onboarding.js";

export function authRoutes(host: any) {
  const { deps, os, authed, ownProfile, onboardingDeps, meDto } = host;
  return {
    aiConsent: {
      status: authed.aiConsent.status.handler(({ context, input }) =>
        aiConsentStatus(deps, context.actor, input),
      ),
      allow: authed.aiConsent.allow.handler(({ context, input }) =>
        allowAiConsent(deps, context.actor, input),
      ),
      revoke: authed.aiConsent.revoke.handler(async ({ context, input }) => {
        await deps.prisma.aiDataConsent.deleteMany({
          where: {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            recipientKey: input.key ?? undefined,
          },
        });
        return aiConsentStatus(deps, context.actor);
      }),
    },
    health: os.health.handler(async () => ({ ok: true as const, version: "0.1.0" })),
    reportClientError: authed.reportClientError.handler(({ context, input }) => {
      logClientError(context.actor, input);
      return { ok: true as const };
    }),
    me: authed.me.handler(
      async ({ context }): Promise<Me> => meDto(deps, context.actor, ownProfile),
    ),
    onboarding: {
      ensureRecruiting: authed.onboarding.ensureRecruiting.handler(async ({ context, input }) => {
        const workspace = await ensureRecruitingWorkspace(deps.prisma, context.actor, {
          sandboxKind: deps.env.sandboxProvider,
          firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
        });
        // The weekday watch is a convenience; setting it up never holds back the workspace.
        await ensureKruitWatch(deps.prisma, context.actor, { timeZone: input.timeZone }).catch(
          (error) => getLogger().warn("kruit watch setup failed", { error: String(error) }),
        );
        // The first message usually follows within seconds; have its tools listed by then.
        void deps.jobs.enqueue(discoveryWarmJob(workspace.botId)).catch((error) => {
          getLogger().warn("discovery.warm enqueue failed", { error: String(error) });
        });
        return workspace;
      }),
      start: authed.onboarding.start.handler(async ({ context, input }) => {
        await startOnboarding(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      promptFocus: authed.onboarding.promptFocus.handler(async ({ context, input }) => {
        await promptFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      choose: authed.onboarding.choose.handler(async ({ context, input }) => {
        await chooseFocus(onboardingDeps, context.actor, input.botId, input.optionId);
        return { ok: true as const };
      }),
      dismissFocus: authed.onboarding.dismissFocus.handler(async ({ context, input }) => {
        await dismissFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      appConnected: authed.onboarding.appConnected.handler(async ({ context, input }) => {
        await markAppConnected(
          onboardingDeps,
          context.actor,
          input.botId,
          input.provider,
          input.connectorId,
        );
        return { ok: true as const };
      }),
    },
  };
}
