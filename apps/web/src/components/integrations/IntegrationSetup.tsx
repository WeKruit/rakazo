import { Trans, useLingui } from "@lingui/react/macro";
import type { IntegrationCatalogResult, IntegrationSetupState } from "@rakazo/contracts";
import { USER_CONNECTIONS } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { newClientId } from "../../lib/client-id";
import { connectMcpOauth } from "../../lib/mcp-connect";
import { rpc } from "../../lib/rpc";
import { errorText } from "../../lib/user-error";

type Choice = "direct" | "composio" | "pipedream" | "executor";

const LOGOS: Record<string, string> = {
  gmail: "/connectors/gmail.png",
  "google-calendar": "/connectors/google-calendar.png",
};
/** The only accounts a recruiter connects (P18), as USER_CONNECTIONS lists them. */
const featuredApps = () =>
  USER_CONNECTIONS.map((connection) => ({
    name: connection.name,
    endpoint: connection.endpoint,
    logo: LOGOS[connection.slug],
  }));

export function IntegrationSetup({
  onDone,
  serverSetup = false,
  managedOnly = false,
  initialState,
  botId,
  onServerConnected,
  productView = false,
}: {
  onDone?: () => void;
  serverSetup?: boolean;
  /** Local host settings can configure providers, but cannot access account MCP servers. */
  managedOnly?: boolean;
  initialState?: IntegrationSetupState | null;
  botId?: string;
  onServerConnected?: (id: string) => void | Promise<void>;
  productView?: boolean;
}) {
  const { t } = useLingui();
  const fieldId = useId();
  const [state, setState] = useState<IntegrationSetupState | null>(initialState ?? null);
  const [selectedChoice, setChoice] = useState<Choice>(managedOnly ? "composio" : "direct");
  const choice = serverSetup ? selectedChoice : "direct";
  const [apiKey, setApiKey] = useState("");
  const [clientId, setClientId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<IntegrationCatalogResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState<string[]>([]);
  const lifetime = useRef(0);
  const activeBotId = useRef(botId);
  activeBotId.current = botId;
  useEffect(() => {
    lifetime.current++;
    setBusy(false);
    return () => {
      lifetime.current++;
    };
  }, [botId]);
  const choices: { id: Choice; label: string }[] = [
    { id: "direct", label: t`Direct MCP` },
    { id: "composio", label: "Composio" },
    { id: "pipedream", label: "Pipedream" },
    { id: "executor", label: "Executor" },
  ];
  const managed = choice === "composio" || choice === "pipedream";
  const hasCredentials = Boolean(apiKey.trim());
  const credentialsReady =
    hasCredentials && (choice !== "pipedream" || Boolean(clientId.trim() && projectId.trim()));
  const remoteResults = [
    ...new Map(
      results.flatMap((result) =>
        result.surfaces
          .filter((surface) => surface.kind === "mcp" && surface.source?.startsWith("https://"))
          .map(
            (surface) =>
              [surface.source!, { name: result.name, endpoint: surface.source! }] as const,
          ),
      ),
    ).values(),
  ];
  const configured = state?.providers.find((provider) => provider.id === choice)?.configured;
  useEffect(() => {
    if (!serverSetup || initialState) return;
    void rpc.integrationSetup
      .get()
      .then(setState)
      .catch(() => setError(t`Could not load integrations`));
  }, [serverSetup, initialState]);

  async function run(action: (current: () => boolean) => Promise<void>) {
    const generation = lifetime.current;
    const current = () => lifetime.current === generation && activeBotId.current === botId;
    setBusy(true);
    setError(null);
    try {
      await action(current);
    } catch (err) {
      if (current())
        setError(
          productView
            ? t`Could not connect this app. Check your account settings and try again.`
            : errorText(err, t`Could not connect`),
        );
    } finally {
      if (current()) setBusy(false);
    }
  }

  async function saveProvider() {
    await run(async (current) => {
      await rpc.integrationSetup.save(
        choice === "composio"
          ? { provider: "composio", apiKey }
          : {
              provider: "pipedream",
              clientId,
              clientSecret: apiKey,
              projectId,
              environment: "production",
            },
      );
      if (!current()) return;
      setApiKey("");
      const updated = await rpc.integrationSetup.get();
      if (!current()) return;
      setState(updated);
      onDone?.();
    });
  }

  async function connect(name: string, url: string) {
    await run(async (current) => {
      const existing = (await rpc.mcp.servers.list()).find((server) => server.endpoint === url);
      if (!current()) return;
      const server =
        existing ??
        (await rpc.mcp.servers.create({
          slug: `integration-${newClientId().slice(0, 8)}`,
          name,
          transport: "streamable_http",
          endpoint: url,
          ...(apiKey.trim() ? { secret: apiKey.trim() } : {}),
        }));
      if (!current()) return;
      if (existing && apiKey.trim()) {
        await rpc.mcp.servers.update({ id: existing.id, secret: apiKey.trim() });
      }
      if (!current()) return;
      const result = await connectMcpOauth(server.id);
      if (!current() || result === "cancelled") return;
      if (botId) await rpc.mcp.assignments.approve({ botId, serverId: server.id });
      if (!current()) return;
      await onServerConnected?.(server.id);
      if (!current()) return;
      setConnected((current) => [...current, url]);
    });
  }

  if (serverSetup && !state?.canConfigure) return error ? <p role="alert">{error}</p> : null;

  return (
    <div className="space-y-6">
      {/* In the product the dialog title and the button that opened this already name it. */}
      {productView ? null : (
        <h1 className="text-[32px] font-medium text-foreground">
          {serverSetup ? t`Server integrations` : t`Add MCP server`}
        </h1>
      )}
      {serverSetup ? (
        <fieldset
          aria-label={t`Integration options`}
          className="overflow-hidden rounded-xl border border-border"
        >
          {choices
            .filter(({ id }) => !managedOnly || id === "composio" || id === "pipedream")
            .map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={choice === id}
                disabled={busy}
                onClick={() => {
                  setChoice(id);
                  setApiKey("");
                  setError(null);
                }}
                className={`flex min-h-11 w-full items-center justify-between border-b border-border px-3.5 py-2.5 text-left last:border-0 ${choice === id ? "bg-muted" : "hover:bg-accent"}`}
              >
                <span>{label}</span>
                {choice === id ? <Check className="size-4" aria-hidden /> : null}
              </button>
            ))}
        </fieldset>
      ) : null}
      {choice === "composio" || choice === "pipedream" ? (
        <>
          {configured ? (
            <p className="text-sm text-success">
              <Trans>Connected</Trans>
            </p>
          ) : null}
          {state?.canConfigure ? (
            <>
              {choice === "pipedream" ? (
                <>
                  <label htmlFor={`${fieldId}-client-id`} className="block text-sm">
                    <Trans>Client ID</Trans>
                    <Input
                      id={`${fieldId}-client-id`}
                      className="mt-2"
                      value={clientId}
                      onChange={(event) => setClientId(event.target.value)}
                      autoComplete="off"
                    />
                  </label>
                  <label htmlFor={`${fieldId}-project-id`} className="block text-sm">
                    <Trans>Project ID</Trans>
                    <Input
                      id={`${fieldId}-project-id`}
                      className="mt-2"
                      value={projectId}
                      onChange={(event) => setProjectId(event.target.value)}
                      autoComplete="off"
                    />
                  </label>
                </>
              ) : null}
              <label htmlFor={`${fieldId}-key`} className="block text-sm">
                {choice === "composio" ? t`API key` : t`Client secret`}
                <Input
                  id={`${fieldId}-key`}
                  className="mt-2"
                  type="password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  autoComplete="new-password"
                />
              </label>
              <a
                className="text-sm text-muted-foreground underline"
                href={
                  choice === "composio"
                    ? "https://dashboard.composio.dev"
                    : "https://pipedream.com/docs/connect/mcp/developers"
                }
                target="_blank"
                rel="noreferrer"
              >
                <Trans>Get credentials</Trans>
              </a>
              {!onDone ? (
                <Button
                  className="ml-3"
                  disabled={busy || !credentialsReady}
                  onClick={() => saveProvider()}
                >
                  {busy ? t`Connecting…` : t`Connect`}
                </Button>
              ) : null}
            </>
          ) : state && !configured ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Ask the server owner to configure this provider.</Trans>
            </p>
          ) : null}
        </>
      ) : null}
      {choice === "direct" ? (
        <>
          {productView ? (
            <div className="space-y-2" data-testid="featured-apps">
              {featuredApps().map((app) => (
                <div key={app.endpoint} className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-3">
                    {app.logo ? (
                      <img src={app.logo} alt="" className="size-6 shrink-0 object-contain" />
                    ) : (
                      <span aria-hidden className="size-6 shrink-0" />
                    )}
                    <span className="truncate">{app.name}</span>
                  </span>
                  <Button
                    variant="outline"
                    disabled={busy || connected.includes(app.endpoint)}
                    onClick={() => connect(app.name, app.endpoint)}
                  >
                    {connected.includes(app.endpoint) ? t`Added` : t`Connect`}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          {productView ? null : (
            <>
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async (current) => {
                    const response = await rpc.capabilities.catalogSearch({
                      query,
                      usePublicCatalog: true,
                    });
                    if (!current()) return;
                    setResults(response.results);
                    setSearched(true);
                  });
                }}
              >
                <Input
                  aria-label={t`Search apps`}
                  placeholder={t`Search apps`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <Button type="submit" disabled={busy || !query.trim()}>
                  <Trans>Search integrations.sh</Trans>
                </Button>
              </form>
              {remoteResults.map((result) => (
                <div key={result.endpoint} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate">{result.name}</span>
                  <Button
                    variant="outline"
                    disabled={busy || connected.includes(result.endpoint)}
                    onClick={() => connect(result.name, result.endpoint)}
                  >
                    {connected.includes(result.endpoint) ? t`Connected` : t`Connect`}
                  </Button>
                </div>
              ))}
              {searched && !remoteResults.length ? (
                <p className="text-sm text-muted-foreground">
                  <Trans>No remote MCP servers found</Trans>
                </p>
              ) : null}
            </>
          )}
          {!productView ? (
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer">
                <Trans>Add server URL</Trans>
              </summary>
              <div className="mt-3 space-y-3">
                <Input
                  aria-label={t`Server URL`}
                  value={endpoint}
                  onChange={(event) => setEndpoint(event.target.value)}
                  placeholder="https://example.com/mcp"
                />
                <Button
                  disabled={busy || !endpoint.trim()}
                  onClick={() => connect("MCP server", endpoint.trim())}
                >
                  <Trans>Connect</Trans>
                </Button>
              </div>
            </details>
          ) : null}
        </>
      ) : null}
      {choice === "executor" ? (
        <div className="space-y-3">
          <label htmlFor={`${fieldId}-endpoint`} className="block text-sm">
            <Trans>Server URL</Trans>
            <Input
              id={`${fieldId}-endpoint`}
              className="mt-2"
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              placeholder="http://localhost:8000/mcp"
            />
          </label>
          <label htmlFor={`${fieldId}-token`} className="block text-sm">
            <Trans>Access token</Trans>
            <Input
              id={`${fieldId}-token`}
              className="mt-2"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              type="password"
              autoComplete="new-password"
            />
          </label>
          <Button
            disabled={busy || !endpoint.trim()}
            onClick={() => connect("Executor", endpoint.trim())}
          >
            <Trans>Connect</Trans>
          </Button>
          <details className="text-sm text-muted-foreground">
            <summary className="cursor-pointer">
              <Trans>Setup help</Trans>
            </summary>
            <a
              href="https://executor.sh/#get-started"
              target="_blank"
              rel="noreferrer"
              className="mt-2 block underline"
            >
              <Trans>Download Executor</Trans>
            </a>
          </details>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {onDone ? (
        <div className="flex gap-3">
          <Button
            disabled={
              busy ||
              (managed &&
                state?.canConfigure &&
                !credentialsReady &&
                (!configured || hasCredentials))
            }
            onClick={() => {
              if (managed && hasCredentials) void saveProvider();
              else onDone();
            }}
          >
            {busy ? t`Connecting…` : productView ? t`Done` : t`Continue`}
          </Button>
          {productView ? null : (
            <Button variant="ghost" disabled={busy} onClick={onDone}>
              <Trans>Skip</Trans>
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
