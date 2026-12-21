// @ts-nocheck
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { prepareApiInstall, prepareGraphqlInstall, sanitizeComposioError, verifyMcpInstall } from "@rakazo/adapters";
import { containsSecret } from "@rakazo/core";
import { Prisma } from "@rakazo/db";
import { RECRUITING_PRESET_SOURCE, recruitingPresetId } from "@rakazo/domain/roles";
import { searchIntegrationCatalog } from "../../integration-catalog.js";

export function settings_capabilitiesRoutes(host: any) {
  const { deps, authed, ownerOnly, mayUsePrivateEndpoint } = host;
  return {
    capabilities: {
      list: authed.capabilities.list.handler(async ({ context, input }) => {
        // Public kinds match CapabilityInstallSchema. Internal records such as the Kruit watch
        // (`kind: "routine"`) stay in the table and out of this list, so the response neither
        // fails schema validation nor shows them.
        const publicKinds = ["skill", "plugin", "mcp", "api", "graphql", "connection"] as const;
        const rows = await deps.prisma.capabilityInstall.findMany({
          orderBy: { id: "asc" },
          take: 200,
          skip: input?.offset ?? 0,
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            kind: { in: [...publicKinds] },
            NOT: {
              id: recruitingPresetId(context.actor),
              kind: "plugin",
              source: RECRUITING_PRESET_SOURCE,
            },
          },
        });
        return rows.flatMap((row) =>
          publicKinds.includes(row.kind as (typeof publicKinds)[number])
            ? [
                {
                  id: row.id,
                  kind: row.kind as (typeof publicKinds)[number],
                  name: row.name,
                  source: row.source,
                  version: row.version,
                  digest: row.digest,
                  secretConfigured: Boolean(row.secretId),
                  config: row.config as Record<string, unknown>,
                  createdAt: row.createdAt.toISOString(),
                },
              ]
            : [],
        );
      }),
      catalogSearch: ownerOnly.capabilities.catalogSearch.handler(async ({ context, input }) => {
        const baseUrl =
          deps.env.integrationsCatalogUrl ??
          (input.usePublicCatalog ? "https://integrations.sh" : undefined);
        if (!baseUrl) return { enabled: false, results: [] };
        try {
          const results = await searchIntegrationCatalog({
            baseUrl,
            query: input.query,
            signal: context.signal ?? new AbortController().signal,
            fetch: deps.remoteConnectors?.fetch,
          });
          return { enabled: true, results };
        } catch (error) {
          throw new ORPCError("BAD_GATEWAY", {
            message: error instanceof Error ? error.message : "Integration catalog search failed",
          });
        }
      }),
      install: ownerOnly.capabilities.install.handler(async ({ context, input }) => {
        let source = input.source.trim();
        let config = input.config;
        const credential = input.credential?.trim() || undefined;
        if (
          credential &&
          credential.length >= 8 &&
          (source.includes(credential) || containsSecret(config, [credential]))
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Put credentials only in the encrypted credential field",
          });
        }
        if (JSON.stringify(config).length > 2_000_000) {
          throw new ORPCError("BAD_REQUEST", { message: "Capability configuration is too large" });
        }
        if (
          credential &&
          input.kind !== "mcp" &&
          input.kind !== "api" &&
          input.kind !== "graphql"
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Credentials are only accepted for MCP, API, and GraphQL tool sources",
          });
        }
        try {
          if (input.kind === "mcp") {
            if (config.preset === "treg") {
              source = "https://treg.to/mcp/";
              config = { ...config, preset: "treg", auth: { type: "bearer" } };
            }
            const verified = await verifyMcpInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            config = verified.config;
          }
          if (input.kind === "api") {
            const prepared = await prepareApiInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
          if (input.kind === "graphql") {
            const prepared = await prepareGraphqlInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
        } catch (error) {
          const message = sanitizeComposioError(error);
          throw new ORPCError("BAD_REQUEST", {
            message: credential ? message.split(credential).join("[redacted]") : message,
          });
        }
        const stored = credential
          ? await deps.secrets.put(credential, {
              operationId: "capabilities.install",
              traceId: "capabilities.install",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: context.signal ?? new AbortController().signal,
            })
          : undefined;
        const digest = `sha256:${createHash("sha256")
          .update(JSON.stringify({ kind: input.kind, source, config }))
          .digest("hex")}`;
        const row = await deps.prisma.$transaction(async (tx) => {
          if (stored) {
            await tx.secret.create({
              data: {
                id: stored.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                kind: "connector",
                ciphertext: stored.ciphertext,
              },
            });
          }
          return tx.capabilityInstall.create({
            data: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              kind: input.kind,
              name: input.name.trim(),
              source,
              secretId: stored?.id,
              config: config as Prisma.InputJsonValue,
              digest,
              version: "1.0.0",
            },
          });
        });
        return {
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: row.config as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.capabilities.remove.handler(async ({ context, input }) => {
        await deps.prisma.$transaction(async (tx) => {
          const existing = await tx.capabilityInstall.findFirst({
            where: {
              id: input.id,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
          });
          if (!existing) return;
          if (
            existing.id === recruitingPresetId(context.actor) &&
            existing.kind === "plugin" &&
            existing.source === RECRUITING_PRESET_SOURCE
          )
            throw new ORPCError("NOT_FOUND");
          await tx.capabilityInstall.delete({ where: { id: existing.id } });
          if (existing.secretId) {
            const shared = await tx.capabilityInstall.count({
              where: { secretId: existing.secretId },
            });
            if (shared === 0) {
              await tx.secret.deleteMany({
                where: {
                  id: existing.secretId,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
            }
          }
        });
        return { ok: true as const };
      }),
    },
  };
}
