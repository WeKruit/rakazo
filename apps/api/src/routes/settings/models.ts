// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { applyCodexLiveCatalog, buildModelConnectPlaintext, CHATGPT_OAUTH_PROVIDER, codexLiveCatalogsForSpace, listAvailablePiCatalog, modelCredentialAuthKindsForSpace, modelCredentialDto, prepareStoredModelAuth, probeCatalogProviderModels, probeOpenAiCompatibleModels, scriptedCatalogEntry, selectDefaultCredentialId, UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE } from "@rakazo/adapters";
import { OPENAI_COMPATIBLE_PROVIDER_ID, usableModelId } from "@rakazo/contracts";
import { clampCatalogThinkingLevel } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { defaultModelCredentialCandidates, deleteUnreferencedCredentialSecret, findModelCredential, newestModelCredentialOrder, Prisma, selectSpaceModelPreference } from "@rakazo/db";
import { withSerializableRetry } from "../../serializable-retry.js";

export function settings_modelsRoutes(host: any) {
  const { deps, authed, ownerOnly, codexCatalog, persistOAuth, deploymentModel, refreshExpiredCredential, prepareAllowedThinkingLevels, persistModelCredential, throwIfAborted } = host;
  return {
    models: {
      list: authed.models.list.handler(async ({ context }) => {
        const auth = await modelCredentialAuthKindsForSpace(
          deps.prisma,
          deps.secrets,
          context.actor,
        );
        const available = listAvailablePiCatalog(auth.byProvider, auth.byModel);
        const live = await codexLiveCatalogsForSpace(
          deps.prisma,
          deps.secrets,
          context.actor,
          auth,
          codexCatalog,
          {
            // An expired bearer yields no catalog this round; kick the runtime's
            // locked refresh so the next read can see the account's real list.
            onExpiredToken: (secretId) =>
              refreshExpiredCredential(context.actor, secretId, CHATGPT_OAUTH_PROVIDER),
          },
        );
        const catalog = live.size > 0 ? applyCodexLiveCatalog(available, auth, live) : available;
        // The scripted fixture only exists to drive the scripted runtime; a real
        // runtime cannot execute it, so it stays out of the user-facing catalog.
        const choices = catalog.map((entry) =>
          deploymentModel?.provider === entry.provider && !entry.placeholder
            ? { ...entry, deployment: true }
            : entry,
        );
        return deps.env.agentRuntime === "scripted" ? [...choices, scriptedCatalogEntry] : choices;
      }),
      credentials: authed.models.credentials.handler(async ({ context, input }) => {
        const rows = await deps.prisma.userModelCredential.findMany({
          take: 200,
          skip: input?.offset ?? 0,
          where: { userId: context.actor.userId },
          include: {
            preferences: {
              where: { userId: context.actor.userId, spaceId: context.actor.spaceId },
            },
          },
          orderBy: newestModelCredentialOrder,
        });
        const secrets = rows.length
          ? await deps.prisma.secret.findMany({
              where: {
                id: { in: rows.map((row) => row.secretId) },
                userId: context.actor.userId,
                spaceId: null,
              },
              select: { id: true, ciphertext: true },
            })
          : [];
        const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
        return Promise.all(
          rows.map(async (row) => {
            const preference = row.preferences[0];
            const selected = {
              ...row,
              isDefault: preference?.isDefault ?? false,
              defaultModel: preference?.modelId ?? null,
              thinkingLevel: preference?.thinkingLevel ?? null,
            };
            const ciphertext = ciphertextById.get(row.secretId);
            if (!ciphertext) return modelCredentialDto(selected);
            try {
              return modelCredentialDto(
                selected,
                await deps.secrets.load(ciphertext, row.secretId),
              );
            } catch (error) {
              if (error instanceof SecretStoreUnavailableError)
                throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
              return modelCredentialDto(selected);
            }
          }),
        );
      }),
      connect: ownerOnly.models.connect.handler(async ({ context, input }) => {
        let plaintext: string;
        try {
          let previousPlaintext: string | undefined;
          let omitVisionModelIds = false;
          const credential = await findModelCredential(deps.prisma, context.actor, input.provider);
          if (credential) {
            const secret = await deps.prisma.secret.findFirst({
              where: { id: credential.secretId, userId: context.actor.userId, spaceId: null },
              select: { ciphertext: true },
            });
            if (secret) {
              try {
                previousPlaintext = await deps.secrets.load(secret.ciphertext, credential.secretId);
              } catch (error) {
                // Explicit key replacement must still succeed when the prior
                // ciphertext is unreadable. For OpenAI-compatible connections,
                // omit visionModelIds so a partial one-model list does not wipe
                // other enabled models; DB supportsImages + defaultModel remain
                // the legacy fallback.
                if (input.apiKey === undefined) throw error;
                if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
                  omitVisionModelIds = true;
                }
              }
            }
          }
          plaintext = buildModelConnectPlaintext(input, previousPlaintext, {
            omitVisionModelIds,
          });
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid model connection",
          });
        }
        return persistModelCredential(
          deps,
          context.actor,
          {
            provider: input.provider,
            plaintext,
            label: input.label,
            modelId: input.modelId,
            // openai-compatible keeps its effort inside the stored endpoint
            // secret; catalog providers store it on the space preference.
            thinkingLevel:
              input.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? undefined : input.thinkingLevel,
            supportsImages: input.supportsImages,
            signal: context.signal,
          },
          codexCatalog,
        );
      }),
      probeOpenAiCompatible: ownerOnly.models.probeOpenAiCompatible.handler(
        async ({ context, input }) => {
          try {
            const models = await probeOpenAiCompatibleModels(input, undefined, context.signal);
            return { models };
          } catch (error) {
            throw new ORPCError("BAD_REQUEST", {
              message: error instanceof Error ? error.message : "Could not list models",
            });
          }
        },
      ),
      probeCatalog: ownerOnly.models.probeCatalog.handler(async ({ context, input }) => {
        try {
          const models = await probeCatalogProviderModels(
            { provider: input.provider, apiKey: input.apiKey },
            undefined,
            context.signal,
          );
          return { models };
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Could not list models",
          });
        }
      }),
      beginOAuth: ownerOnly.models.beginOAuth.handler(async ({ context, input }) => {
        return deps.oauthLogins.begin({
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          provider: input.provider,
          modelId: input.modelId,
          thinkingLevel: input.thinkingLevel,
          label: input.label,
          signal: context.signal,
          persist: (login) => persistOAuth(context.actor, login),
        });
      }),
      submitOAuthCode: ownerOnly.models.submitOAuthCode.handler(async ({ context, input }) => {
        return deps.oauthLogins.submit(input.loginId, context.actor, input.code);
      }),
      completeOAuth: ownerOnly.models.completeOAuth.handler(async ({ context, input }) => {
        const result = await deps.oauthLogins.complete(input.loginId, {
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
        });
        return result.status === "connected" ? { status: "ready" as const } : result;
      }),
      finishOAuth: ownerOnly.models.finishOAuth.handler(async ({ context, input }) => {
        throwIfAborted(context.signal);
        const result = await deps.oauthLogins.finish(input.loginId, context.actor, (login) =>
          persistOAuth(context.actor, login),
        );
        if (result.status === "pending") {
          throw new ORPCError("CONFLICT", { message: "Sign-in has not finished yet." });
        }
        if (result.status === "error") {
          throw new ORPCError("NOT_FOUND", { message: result.error });
        }
        return result.value;
      }),
      cancelOAuth: ownerOnly.models.cancelOAuth.handler(async ({ context, input }) => {
        await deps.oauthLogins.cancel(input.loginId, context.actor);
        return { ok: true as const };
      }),
      setDefault: ownerOnly.models.setDefault.handler(async ({ context, input }) => {
        const loadSpaceModelState = async (
          client: Pick<PrismaClient, "spaceModelPreference" | "userModelCredential">,
        ) => {
          const [preferences, credentials] = await Promise.all([
            client.spaceModelPreference.findMany({
              where: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                credential: { provider: input.provider },
              },
              include: { credential: true },
            }),
            client.userModelCredential.findMany({
              where: { userId: context.actor.userId, provider: input.provider },
            }),
          ]);
          return {
            preferences,
            candidates: defaultModelCredentialCandidates({
              provider: input.provider,
              modelId: input.modelId,
              preferences,
              credentials,
            }),
          };
        };
        await withSerializableRetry(async () => {
          const preparedState = await loadSpaceModelState(deps.prisma);
          const preparedAuth = new Map(
            await Promise.all(
              preparedState.candidates.map(
                async (candidate) =>
                  [
                    candidate.secretId,
                    await prepareStoredModelAuth(
                      deps.prisma,
                      deps.secrets,
                      context.actor.userId,
                      candidate.secretId,
                      input.provider,
                      input.modelId,
                      codexCatalog,
                      {
                        onExpiredToken: () =>
                          refreshExpiredCredential(
                            context.actor,
                            candidate.secretId,
                            input.provider,
                          ),
                      },
                    ),
                  ] as const,
              ),
            ),
          );
          const needsThinking =
            input.thinkingLevel === undefined
              ? preparedState.preferences.some(
                  (preference) =>
                    preference.modelId === usableModelId(input.modelId) &&
                    Boolean(preference.thinkingLevel),
                )
              : Boolean(input.thinkingLevel);
          const thinking = needsThinking
            ? await prepareAllowedThinkingLevels(deps, context.actor, input.provider, input.modelId)
            : { allowed: undefined, secret: undefined };
          return deps.prisma.$transaction(
            async (tx) => {
              const { preferences, candidates } = await loadSpaceModelState(tx);
              if (candidates.length === 0) {
                throw new ORPCError("NOT_FOUND", {
                  message: `No model credential is connected for ${input.provider}.`,
                });
              }
              if (thinking.secret) {
                const current = await tx.secret.findFirst({
                  where: { id: thinking.secret.id, userId: context.actor.userId, spaceId: null },
                  select: { ciphertext: true },
                });
                if (current?.ciphertext !== thinking.secret.ciphertext) {
                  throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
                }
              }
              const savedModelId = new Map(
                preferences.map((preference) => [preference.credential.id, preference.modelId]),
              );
              const readyIds: string[] = [];
              let authFailure: string | undefined;
              let sawReadable = false;
              for (const candidate of candidates) {
                const prepared = preparedAuth.get(candidate.secretId);
                const current = await tx.secret.findFirst({
                  where: { id: candidate.secretId, userId: context.actor.userId, spaceId: null },
                  select: { id: true, ciphertext: true },
                });
                if (!prepared || (current?.ciphertext ?? null) !== prepared.ref) {
                  throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
                }
                const auth = prepared.auth;
                if (auth.status === "unreadable") continue;
                sawReadable = true;
                if (auth.status === "rejected") {
                  authFailure ??= auth.message;
                  continue;
                }
                readyIds.push(candidate.id);
              }
              const chosenId = selectDefaultCredentialId({
                provider: input.provider,
                modelId: input.modelId,
                orderedIds: candidates.map((candidate) => candidate.id),
                readyIds,
                savedModelId: (credentialId) => savedModelId.get(credentialId),
              });
              const fallbackId = !sawReadable ? candidates[0]?.id : undefined;
              const credentialId = chosenId ?? fallbackId;
              if (!credentialId) {
                throw new ORPCError("BAD_REQUEST", {
                  message: authFailure ?? UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
                });
              }
              let thinkingLevel: string | null | undefined = input.thinkingLevel;
              if (thinkingLevel === undefined) {
                // The level belongs to the preference's modelId — keep it only when the
                // stored choice already names this model.
                const existing = preferences.find(
                  (preference) => preference.credential.id === credentialId,
                );
                thinkingLevel =
                  existing?.modelId === usableModelId(input.modelId)
                    ? existing.thinkingLevel
                    : null;
              }
              if (thinkingLevel) {
                if (!needsThinking) {
                  throw new ORPCError("CONFLICT", { message: "Model preferences changed; retry." });
                }
                thinkingLevel = clampCatalogThinkingLevel(thinkingLevel, thinking.allowed);
              }
              await selectSpaceModelPreference(
                tx,
                context.actor,
                credentialId,
                input.modelId,
                thinkingLevel,
              );
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        }).catch((error: unknown) => {
          if (error instanceof SecretStoreUnavailableError)
            throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
          throw error;
        });
        return { ok: true as const };
      }),
      disconnect: ownerOnly.models.disconnect.handler(async ({ context, input }) => {
        // Retire pending sign-ins in every space first — the credentials are
        // account-wide, so a finishing OAuth session anywhere could otherwise
        // re-persist a credential the delete below just removed.
        await deps.oauthLogins.cancelProvider({
          userId: context.actor.userId,
          provider: input.provider,
        });
        await withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const existing = await tx.userModelCredential.findMany({
                where: { userId: context.actor.userId, provider: input.provider },
              });
              if (existing.length === 0) return;
              const ids = existing.map((row) => row.id);
              // Credentials belong to the account, not the space — disconnecting
              // removes them everywhere, matching voice.disconnect. Linked
              // preferences in other spaces go with their credential.
              await tx.spaceModelPreference.deleteMany({
                where: { userId: context.actor.userId, credentialId: { in: ids } },
              });
              await tx.userModelCredential.deleteMany({
                where: { userId: context.actor.userId, id: { in: ids } },
              });
              for (const row of existing) {
                await deleteUnreferencedCredentialSecret(tx, {
                  credentialKind: "model",
                  credentialId: row.id,
                  secretId: row.secretId,
                });
              }
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        return { ok: true as const };
      }),
    },
  };
}
