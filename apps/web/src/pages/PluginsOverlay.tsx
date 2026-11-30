import { Trans, useLingui } from "@lingui/react/macro";
import { useLinkFavicon } from "@rakazo/chat-ui/web-contexts";
import type {
  BotMcpServer,
  CapabilityInstall,
  IntegrationCatalogResult,
  IntegrationCatalogSurface,
  McpServer,
} from "@rakazo/contracts";
import {
  GMAIL_DRAFT_TOOLS,
  GMAIL_MCP_ENDPOINT,
  GMAIL_READ_TOOLS,
  GMAIL_SEND_TOOLS,
  GOOGLE_CALENDAR_ENDPOINT,
  GOOGLE_CALENDAR_READ_TOOLS,
  GOOGLE_CALENDAR_SCHEDULING_TOOLS,
  userConnectionAt,
} from "@rakazo/core";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Input,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import { connectMcpOauth } from "../lib/mcp-connect";
import { optionalCatalogFeedProbe } from "../lib/optional-catalog-feed";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";

type SourceKind = "treg" | "executor" | "mcp" | "api" | "graphql";

function nativeServerConfigured(server: McpServer) {
  return (
    server.enabled &&
    (server.platformCredentialConfigured ||
      server.oauthStatus === "connected" ||
      (server.hasSecret && server.oauthStatus === "none"))
  );
}

/** Bundled marks for the services we provision; any other server shows its own site's icon. */
const SERVICE_LOGOS: Record<string, string> = {
  "gmailmcp.googleapis.com": "/connectors/gmail.png",
  "calendarmcp.googleapis.com": "/connectors/google-calendar.png",
  "mcp.hubspot.com": "/connectors/hubspot.png",
};

function serviceHost(server: McpServer) {
  try {
    return server.endpoint ? new URL(server.endpoint).hostname : "";
  } catch {
    return "";
  }
}

function serviceEndpoint(server: McpServer) {
  if (!server.endpoint) return "";
  const url = new URL(server.endpoint);
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

/** Services that act on the recruiter's own account, so each specialist gets only what it needs. */
function personalService(server: McpServer) {
  return Boolean(userConnectionAt(server.endpoint));
}

function ServiceLogo({ server }: { server: McpServer }) {
  const host = serviceHost(server);
  const bundled = SERVICE_LOGOS[host];
  const site = !bundled && host ? `https://${host.replace(/^(mcp|api)\./, "")}/` : "";
  const { icon, unusable } = useLinkFavicon(site);
  const src = bundled ?? icon;
  return src ? (
    <img
      src={src}
      alt=""
      onError={bundled ? undefined : unusable}
      className="h-9 w-9 shrink-0 rounded-xl bg-accent object-contain p-1.5"
    />
  ) : (
    <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-accent text-sm font-semibold text-foreground">
      {server.name[0]}
    </div>
  );
}

export function PluginsOverlay({
  onClose,
  activeBotId,
  coordinatorBotId,
  recruitingBotIds,
  memberBotIds,
  developerView = false,
}: {
  onClose: () => void;
  activeBotId?: string;
  coordinatorBotId?: string;
  recruitingBotIds?: { outreach?: string; scheduling?: string };
  memberBotIds?: string[];
  developerView?: boolean;
}) {
  const { t } = useLingui();
  const [setupOpen, setSetupOpen] = useState(false);
  const [sources, setSources] = useState<CapabilityInstall[]>([]);
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [credential, setCredential] = useState("");
  const [authType, setAuthType] = useState<"none" | "bearer" | "header">("bearer");
  const [authName, setAuthName] = useState("x-api-key");
  const [pending, setPending] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceHint, setSourceHint] = useState<string | null>(null);
  const [catalogFeedEnabled, setCatalogFeedEnabled] = useState(false);
  const [catalogFeedQuery, setCatalogFeedQuery] = useState("");
  const [catalogFeedResults, setCatalogFeedResults] = useState<IntegrationCatalogResult[]>([]);
  const [catalogFeedError, setCatalogFeedError] = useState<string | null>(null);
  const [catalogFeedPending, setCatalogFeedPending] = useState(false);
  const [catalogFeedSearched, setCatalogFeedSearched] = useState(false);
  const [loading, setLoading] = useState(true);
  const connectionAttempt = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const refreshVersion = useRef(0);
  const connectionScope = JSON.stringify([
    developerView,
    activeBotId,
    coordinatorBotId,
    recruitingBotIds?.outreach,
    recruitingBotIds?.scheduling,
    memberBotIds,
  ]);
  const activeScope = useRef(connectionScope);
  activeScope.current = connectionScope;
  const [servers, setServers] = useState<McpServer[]>([]);
  const [assignments, setAssignments] = useState<BotMcpServer[]>([]);

  async function refresh() {
    const version = ++refreshVersion.current;
    const [installs, catalogFeed, nativeServers, nativeAssignments] =
      await Promise.all([
        developerView ? rpc.capabilities.list() : Promise.resolve([]),
        developerView
          ? optionalCatalogFeedProbe(rpc.capabilities.catalogSearch({ query: "" }))
          : Promise.resolve({ enabled: false, results: [] }),
        rpc.mcp.servers.list(),
        rpc.mcp.assignments.all(),
      ]);
    if (!mounted.current || version !== refreshVersion.current) return null;
    setServers(nativeServers);
    setAssignments(nativeAssignments);
    // Nothing of the recruiter's own connected yet: open straight to the apps to connect.
    if (
      version === 1 &&
      !developerView &&
      !nativeServers.some((s) => personalService(s) && nativeServerConfigured(s))
    )
      setSetupOpen(true);
    setSources(
      installs.filter(
        (install) => install.kind === "mcp" || install.kind === "api" || install.kind === "graphql",
      ),
    );
    setCatalogFeedEnabled(catalogFeed.enabled);
    return { servers: nativeServers, assignments: nativeAssignments };
  }

  useEffect(() => {
    let active = true;
    mounted.current = true;
    setLoading(true);
    setPending(null);
    setCatalogError(null);
    setServers([]);
    setAssignments([]);
    void refresh()
      .catch((err: unknown) => {
        if (active && mounted.current)
          setCatalogError(errorText(err, t`Could not load integrations`));
      })
      .finally(() => {
        if (active && mounted.current) setLoading(false);
      });
    return () => {
      active = false;
      mounted.current = false;
      refreshVersion.current++;
      connectionAttempt.current?.abort();
    };
  }, [developerView, connectionScope]);

  const appliesToCurrentAssistant = (assignment: BotMcpServer) =>
    activeBotId !== undefined
      ? assignment.botId === activeBotId
      : memberBotIds
        ? memberBotIds.includes(assignment.botId)
        : true;
  const nativeServices = servers.flatMap((server) => {
    // A recruiter sees only their own mailbox and calendar: the platform's services are not theirs
    // to manage, and other services connected before P18 stay stored but hidden.
    if (!developerView && !personalService(server)) return [];
    const access = assignments.filter(
      (assignment) => assignment.serverId === server.id && appliesToCurrentAssistant(assignment),
    );
    const unassigned = !assignments.some((assignment) => assignment.serverId === server.id);
    return access.length || (!developerView && unassigned)
      ? [
          {
            server,
            unassigned,
            allowed: access.some(
              (assignment) => assignment.allowAllTools || assignment.allowedTools.length > 0,
            ),
          },
        ]
      : [];
  });

  async function retry() {
    setLoading(true);
    setCatalogError(null);
    const scope = connectionScope;
    const request = refresh();
    const version = refreshVersion.current;
    const current = () =>
      mounted.current && activeScope.current === scope && refreshVersion.current === version;
    try {
      await request;
    } catch (error) {
      if (current()) setCatalogError(errorText(error, t`Could not load integrations`));
    } finally {
      if (current()) setLoading(false);
    }
  }

  async function connectNative(server: McpServer) {
    const service = nativeServices.find((item) => item.server.id === server.id);
    if (
      !server.enabled ||
      !service ||
      (!service.allowed && !(service.unassigned && coordinatorBotId))
    )
      return;
    connectionAttempt.current?.abort();
    const controller = new AbortController();
    connectionAttempt.current = controller;
    const scope = connectionScope;
    const current = () =>
      mounted.current && !controller.signal.aborted && activeScope.current === scope;
    setPending(server.id);
    setCatalogError(null);
    try {
      const result = await connectMcpOauth(server.id);
      if (!current() || result === "cancelled") return;
      if (service.unassigned) {
        const latest = await rpc.mcp.assignments.all();
        if (!current()) return;
        if (latest.some((assignment) => assignment.serverId === server.id)) {
          if (
            !latest.some(
              (assignment) =>
                assignment.serverId === server.id &&
                appliesToCurrentAssistant(assignment) &&
                (assignment.allowAllTools || assignment.allowedTools.length > 0),
            )
          )
            throw new Error(t`Could not connect`);
        } else {
          await connectProductServer(server.id);
          if (!current()) return;
        }
      } else if (coordinatorBotId && personalService(server)) {
        // A reconnect also gives specialists their narrow access, which older grants may lack.
        // The sign-in itself already went through, so a failure here still shows it connected.
        await connectProductServer(server.id).catch(async (error: unknown) => {
          if (current()) await refresh().catch(() => undefined);
          throw error;
        });
        if (!current()) return;
      }
      const fresh = await refresh();
      if (!current()) return;
      const freshServer = fresh?.servers.find((item) => item.id === server.id);
      if (
        !freshServer ||
        !nativeServerConfigured(freshServer) ||
        !fresh?.assignments.some(
          (assignment) =>
            assignment.serverId === server.id &&
            appliesToCurrentAssistant(assignment) &&
            (assignment.allowAllTools || assignment.allowedTools.length > 0),
        )
      )
        setCatalogError(t`Connection was not confirmed. Try again or check your account settings.`);
    } catch (error) {
      if (current())
        setCatalogError(
          developerView
            ? errorText(error, t`Could not connect`)
            : t`Could not connect this app. Check your account settings and try again.`,
        );
    } finally {
      if (current()) setPending(null);
      if (connectionAttempt.current === controller) connectionAttempt.current = null;
    }
  }

  async function disconnectNative(server: McpServer) {
    const scope = connectionScope;
    const current = () => mounted.current && activeScope.current === scope;
    setPending(server.id);
    setCatalogError(null);
    try {
      await rpc.mcp.oauth.disconnect({ serverId: server.id });
      if (current()) await refresh();
    } catch (error) {
      if (current()) setCatalogError(errorText(error, t`Could not disconnect`));
    } finally {
      if (current()) setPending(null);
    }
  }

  async function connectProductServer(serverId: string) {
    const scope = connectionScope;
    const current = () => mounted.current && activeScope.current === scope;
    const all = await rpc.mcp.servers.list();
    const server = all.find((row) => row.id === serverId);
    if (!current()) return;
    if (!coordinatorBotId || !server?.enabled || !server.endpoint)
      throw new Error(t`Could not connect`);
    const endpoint = serviceEndpoint(server);
    const personal = personalService(server);
    if (
      server.oauthStatus === "reconnect" ||
      (personal && server.oauthStatus !== "connected" && !server.hasSecret)
    )
      throw new Error(t`Could not connect`);
    const recipients = new Map<string, string[] | undefined>();
    if (endpoint === GMAIL_MCP_ENDPOINT) {
      recipients.set(coordinatorBotId, GMAIL_READ_TOOLS);
      // Outreach sends from the recruiter's own Gmail and Scheduling proposes times from it;
      // every send waits for its own card.
      for (const botId of [recruitingBotIds?.scheduling, recruitingBotIds?.outreach])
        if (botId) recipients.set(botId, [...GMAIL_DRAFT_TOOLS, ...GMAIL_SEND_TOOLS]);
    } else if (endpoint === GOOGLE_CALENDAR_ENDPOINT) {
      recipients.set(coordinatorBotId, GOOGLE_CALENDAR_READ_TOOLS);
      if (recruitingBotIds?.scheduling)
        recipients.set(recruitingBotIds.scheduling, GOOGLE_CALENDAR_SCHEDULING_TOOLS);
    } else recipients.set(coordinatorBotId, undefined);
    for (const [botId, allowedTools] of recipients) {
      if (!current()) return;
      const assignment = await rpc.mcp.assignments.approve({
        botId,
        serverId,
        ...(allowedTools ? { allowedTools } : {}),
      });
      if (!current()) return;
      if (!assignment.allowAllTools && !assignment.allowedTools.length)
        throw new Error(t`Could not connect`);
    }
    if (current()) await refresh();
  }

  function beginSource(kind: SourceKind) {
    setSourceKind(kind);
    setSourceError(null);
    setSourceHint(null);
    setSourceName(kind === "treg" ? "Treg" : kind === "executor" ? "Executor" : "");
    setSourceUrl(kind === "treg" ? "https://treg.to/mcp/" : "");
    setCredential("");
    setAuthType(kind === "treg" || kind === "executor" ? "bearer" : "none");
    setAuthName("x-api-key");
  }

  async function searchCatalogFeed() {
    setCatalogFeedError(null);
    setCatalogFeedPending(true);
    setCatalogFeedSearched(false);
    setCatalogFeedResults([]);
    try {
      const response = await rpc.capabilities.catalogSearch({ query: catalogFeedQuery });
      setCatalogFeedResults(response.results);
      setCatalogFeedSearched(true);
    } catch (err) {
      setCatalogFeedError(errorText(err, t`Could not search catalog`));
    } finally {
      setCatalogFeedPending(false);
    }
  }

  function beginCatalogSurface(
    result: IntegrationCatalogResult,
    surface: IntegrationCatalogSurface,
  ) {
    if (!surface.source || (surface.kind !== "mcp" && surface.kind !== "openapi")) return;
    setSourceKind(surface.kind === "mcp" ? "mcp" : "api");
    setSourceName(result.name);
    setSourceUrl(surface.source);
    setCredential("");
    setAuthType(surface.auth?.type ?? "none");
    setAuthName(surface.auth?.headerName ?? "x-api-key");
    setSourceHint(surface.auth?.note ?? null);
    setSourceError(null);
  }

  async function installSource() {
    if (!sourceKind) return;
    setSourceError(null);
    setPending("install-source");
    try {
      const auth = {
        type: authType,
        ...(authType === "header" ? { name: authName.trim() } : {}),
      };
      await rpc.capabilities.install({
        kind: sourceKind === "treg" || sourceKind === "executor" ? "mcp" : sourceKind,
        name:
          sourceName.trim() ||
          (sourceKind === "treg"
            ? "Treg"
            : sourceKind === "executor"
              ? "Executor"
              : sourceKind === "graphql"
                ? "GraphQL"
                : "Custom connector"),
        source: sourceUrl.trim(),
        credential: credential.trim() || undefined,
        config:
          sourceKind === "treg"
            ? { preset: "treg", auth: { type: "bearer" } }
            : sourceKind === "api"
              ? { openApi: true, auth }
              : sourceKind === "graphql"
                ? { auth }
                : {
                    preset: "custom",
                    auth: sourceKind === "executor" ? { type: "bearer" } : auth,
                  },
      });
      setCredential("");
      setSourceKind(null);
      await refresh();
    } catch (err) {
      setSourceError(errorText(err, t`Could not install connector`));
    } finally {
      setPending(null);
    }
  }

  async function removeSource(install: CapabilityInstall) {
    setPending(install.id);
    setSourceError(null);
    try {
      await rpc.capabilities.remove({ id: install.id });
      setSources((current) => current.filter((source) => source.id !== install.id));
    } catch (err) {
      setSourceError(errorText(err, t`Could not remove connector`));
    } finally {
      setPending(null);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[760px] max-h-[calc(100%-2rem)] w-[1080px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-card p-0 sm:max-w-[1080px]"
      >
        <DialogHeader className="flex-row items-start justify-between px-8 pt-7">
          <DialogTitle className="text-2xl text-foreground">
            <Trans>Integrations</Trans>
          </DialogTitle>
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={t`Close integrations`} />}
          >
            <X />
          </DialogClose>
        </DialogHeader>

        <div id="integration-list" className="rk-scroll flex-1 overflow-y-auto px-8 py-6">
          <Button
            variant="outline"
            className="mb-4"
            onClick={() => setSetupOpen((current) => !current)}
          >
            {developerView ? <Trans>Browse MCP servers</Trans> : <Trans>Connect an app</Trans>}
          </Button>
          {setupOpen ? (
            <div className="mb-6">
              <IntegrationSetup
                key={connectionScope}
                botId={developerView ? activeBotId : undefined}
                onServerConnected={developerView ? undefined : connectProductServer}
                productView={!developerView}
                onDone={() => {
                  if (!mounted.current) return;
                  setSetupOpen(false);
                  void retry();
                }}
              />
            </div>
          ) : null}
          {catalogError ? (
            <div className="mb-4 space-y-2">
              <p role="alert" className="text-sm text-destructive">
                {catalogError}
              </p>
              <Button variant="outline" disabled={loading} onClick={() => void retry()}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}

          {!loading && nativeServices.length > 0 ? (
            <div className="mb-6 grid grid-cols-2 gap-2">
              {nativeServices.map(({ server, allowed, unassigned }) => {
                const accessible =
                  server.enabled && (allowed || (unassigned && !!coordinatorBotId));
                const configured = allowed && nativeServerConfigured(server);
                return (
                  <div
                    key={server.id}
                    data-service-id={server.id}
                    className="flex min-w-0 items-center gap-3 rounded-xl px-2.5 py-2"
                  >
                    <ServiceLogo server={server} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[15px] font-medium text-foreground">
                        {server.name}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {!accessible ? (
                          <Trans>Not available to this assistant</Trans>
                        ) : configured ? (
                          <Trans>Configured</Trans>
                        ) : (
                          <Trans>Needs connection</Trans>
                        )}
                      </p>
                    </div>
                    {accessible && !configured ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={pending !== null}
                        onClick={() => void connectNative(server)}
                      >
                        {pending === server.id ? (
                          <Trans>Connecting…</Trans>
                        ) : server.oauthStatus === "reconnect" ? (
                          <Trans>Reconnect</Trans>
                        ) : (
                          <Trans>Connect</Trans>
                        )}
                      </Button>
                    ) : accessible && server.hasSecret && !server.platformCredentialConfigured ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending !== null}
                        onClick={() => void disconnectNative(server)}
                      >
                        {pending === server.id ? (
                          <Trans>Disconnecting…</Trans>
                        ) : (
                          <Trans>Disconnect</Trans>
                        )}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

              {loading ? (
                <p className="text-muted-foreground/80">
                  <Trans>Loading integrations…</Trans>
                </p>
              ) : null}

              {developerView ? (
                <details
                  data-testid="integrations-advanced"
                  className="group mt-8"
                  onToggle={(event) => {
                    if (!(event.currentTarget as HTMLDetailsElement).open) {
                      setSourceKind(null);
                      setSourceError(null);
                      setSourceHint(null);
                      setSourceName("");
                      setSourceUrl("");
                      setCredential("");
                      setAuthType("none");
                      setAuthName("x-api-key");
                    }
                  }}
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-[14px] text-muted-foreground">
                    <span className="text-muted-foreground">
                      <Trans>Advanced</Trans>
                    </span>
                    <span aria-hidden="true" className="transition-transform group-open:rotate-90">
                      ›
                    </span>
                  </summary>

                  <div className="mt-4 space-y-4">
                    {catalogFeedEnabled ? (
                      <Card data-testid="integrations-catalog-feed">
                        <CardHeader>
                          <CardTitle>
                            <Trans>Search by domain</Trans>
                          </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-3">
                          <form
                            className="flex gap-2"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void searchCatalogFeed();
                            }}
                          >
                            <Input
                              value={catalogFeedQuery}
                              disabled={catalogFeedPending}
                              onChange={(event) => {
                                setCatalogFeedQuery(event.target.value);
                                setCatalogFeedResults([]);
                                setCatalogFeedError(null);
                                setCatalogFeedSearched(false);
                              }}
                              placeholder="github.com"
                              aria-label={t`Integration domain`}
                            />
                            <Button
                              type="submit"
                              variant="secondary"
                              className="rounded-full"
                              size="sm"
                              disabled={!catalogFeedQuery.trim() || catalogFeedPending}
                            >
                              {catalogFeedPending ? (
                                <Trans>Searching…</Trans>
                              ) : (
                                <Trans>Search</Trans>
                              )}
                            </Button>
                          </form>
                          {catalogFeedError ? (
                            <p className="text-sm text-destructive">{catalogFeedError}</p>
                          ) : null}
                          {catalogFeedSearched &&
                          !catalogFeedPending &&
                          catalogFeedResults.length === 0 ? (
                            <p className="text-sm text-muted-foreground">
                              <Trans>No results</Trans>
                            </p>
                          ) : null}
                          {catalogFeedResults.map((result) => (
                            <div
                              key={`${result.domain}:${result.name}:${result.pageUrl ?? ""}`}
                              className="rounded-xl border border-border/70 p-3"
                            >
                              <div className="font-medium text-foreground">
                                {result.pageUrl ? (
                                  <a
                                    href={result.pageUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="hover:underline"
                                  >
                                    {result.name}
                                  </a>
                                ) : (
                                  result.name
                                )}
                              </div>
                              <div className="text-xs text-muted-foreground">{result.domain}</div>
                              {result.description ? (
                                <p className="mt-2 text-sm leading-5 text-muted-foreground">
                                  {result.description}
                                </p>
                              ) : null}
                              <div className="mt-3 flex flex-wrap gap-2">
                                {result.surfaces.map((surface) => {
                                  const canAdd =
                                    Boolean(surface.source) &&
                                    (surface.kind === "mcp" || surface.kind === "openapi");
                                  return (
                                    <Button
                                      key={`${result.domain}:${surface.slug}`}
                                      type="button"
                                      variant="secondary"
                                      className="rounded-full"
                                      size="sm"
                                      disabled={!canAdd}
                                      title={canAdd ? undefined : t`Manual setup required`}
                                      onClick={() => beginCatalogSurface(result, surface)}
                                    >
                                      {surface.kind.toUpperCase()} · {canAdd ? t`Add` : t`Manual`}
                                    </Button>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </CardContent>
                      </Card>
                    ) : null}

                    <div data-testid="integrations-advanced-add" className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        onClick={() => beginSource("mcp")}
                      >
                        <Trans>Add MCP server</Trans>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        onClick={() => beginSource("api")}
                      >
                        <Trans>Add OpenAPI</Trans>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        onClick={() => beginSource("graphql")}
                      >
                        <Trans>Add GraphQL</Trans>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        onClick={() => beginSource("executor")}
                      >
                        <Trans>Add Executor</Trans>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        onClick={() => beginSource("treg")}
                      >
                        <Trans>Add Treg</Trans>
                      </Button>
                    </div>

                    {sourceError ? <p className="text-sm text-destructive">{sourceError}</p> : null}

                    {sourceKind ? (
                      <Card>
                        <CardHeader>
                          <CardTitle>
                            {sourceKind === "treg" ? (
                              <Trans>Connect Treg</Trans>
                            ) : sourceKind === "executor" ? (
                              <Trans>Connect Executor</Trans>
                            ) : sourceKind === "mcp" ? (
                              <Trans>Add remote MCP server</Trans>
                            ) : sourceKind === "graphql" ? (
                              <Trans>Add GraphQL endpoint</Trans>
                            ) : (
                              <Trans>Import OpenAPI JSON</Trans>
                            )}
                          </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-3">
                          <Input
                            value={sourceName}
                            onChange={(event) => setSourceName(event.target.value)}
                            placeholder={t`Display name`}
                          />
                          {sourceKind !== "treg" ? (
                            <Input
                              value={sourceUrl}
                              onChange={(event) => setSourceUrl(event.target.value)}
                              placeholder={
                                sourceKind === "mcp"
                                  ? "https://example.com/mcp"
                                  : sourceKind === "executor"
                                    ? "https://executor.example/mcp"
                                    : sourceKind === "graphql"
                                      ? "https://example.com/graphql"
                                      : "https://example.com/openapi.json"
                              }
                            />
                          ) : null}
                          {sourceKind !== "treg" && sourceKind !== "executor" ? (
                            <NativeSelect
                              className="w-full"
                              value={authType}
                              onChange={(event) =>
                                setAuthType(event.target.value as typeof authType)
                              }
                            >
                              <NativeSelectOption value="none">
                                <Trans>No authentication</Trans>
                              </NativeSelectOption>
                              <NativeSelectOption value="bearer">
                                <Trans>Bearer token</Trans>
                              </NativeSelectOption>
                              <NativeSelectOption value="header">
                                <Trans>API key header</Trans>
                              </NativeSelectOption>
                            </NativeSelect>
                          ) : null}
                          {authType === "header" &&
                          sourceKind !== "treg" &&
                          sourceKind !== "executor" ? (
                            <Input
                              value={authName}
                              onChange={(event) => setAuthName(event.target.value)}
                              placeholder={t`Header name`}
                            />
                          ) : null}
                          {sourceKind === "treg" ||
                          sourceKind === "executor" ||
                          authType !== "none" ? (
                            <Input
                              type="password"
                              autoComplete="new-password"
                              value={credential}
                              onChange={(event) => setCredential(event.target.value)}
                              placeholder={
                                sourceKind === "treg"
                                  ? t`Treg token`
                                  : sourceKind === "executor"
                                    ? t`Executor token`
                                    : t`Credential`
                              }
                            />
                          ) : null}
                          <p className="text-xs leading-5 text-muted-foreground">
                            <Trans>Credentials are encrypted and never sent to the model.</Trans>
                          </p>
                          {sourceHint ? (
                            <p className="text-xs leading-5 text-muted-foreground">{sourceHint}</p>
                          ) : null}
                          <div className="flex gap-2">
                            <Button
                              type="button"
                              variant="secondary"
                              className="rounded-full"
                              size="sm"
                              disabled={pending === "install-source"}
                              onClick={() => void installSource()}
                            >
                              {pending === "install-source" ? (
                                <Trans>Verifying…</Trans>
                              ) : (
                                <Trans>Verify and add</Trans>
                              )}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              className="rounded-full"
                              size="sm"
                              onClick={() => setSourceKind(null)}
                            >
                              <Trans>Cancel</Trans>
                            </Button>
                          </div>
                        </CardContent>
                      </Card>
                    ) : null}

                    <div>
                      <div className="mb-3 text-sm font-medium text-foreground/75">
                        <Trans>Tool sources</Trans>
                      </div>
                      {sources.length === 0 && !sourceKind ? (
                        <p className="text-muted-foreground/80">
                          <Trans>No MCP or API tool sources installed yet.</Trans>
                        </p>
                      ) : null}
                      {sources.map((source) => (
                        <div
                          key={source.id}
                          className="flex items-center gap-4 rounded-xl px-3 py-2.5"
                        >
                          <div className="grid h-[42px] w-[42px] place-items-center rounded-xl bg-accent font-semibold uppercase text-foreground">
                            {source.kind === "mcp" ? "M" : source.kind === "graphql" ? "G" : "A"}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-[15.5px] font-medium text-foreground">
                              {source.name}
                            </div>
                            <div className="truncate text-[13.5px] text-muted-foreground/70">
                              {source.kind.toUpperCase()} · {source.source} ·{" "}
                              {source.secretConfigured ? (
                                <Trans>credential saved</Trans>
                              ) : (
                                <Trans>no auth</Trans>
                              )}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="secondary"
                            className="rounded-full"
                            size="sm"
                            disabled={pending === source.id}
                            onClick={() => void removeSource(source)}
                          >
                            {pending === source.id ? (
                              <Trans>Removing…</Trans>
                            ) : (
                              <Trans>Remove</Trans>
                            )}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                </details>
              ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
