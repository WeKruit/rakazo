import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

export const journeyCrmHost = "crm-journey.example.test";
export const journeyIssuerHost = "identity-journey.example.test";
export const journeyCrmOrg = "00000000-0000-4000-8000-000000000001";
const roleId = "00000000-0000-4000-8000-0000000000b1";
const clientId = "00000000-0000-4000-8000-0000000000c1";
const personId = "00000000-0000-4000-8000-000000000003";
const email = "morgan.lane@example.test";
const role = {
  role_spec_id: roleId,
  client_id: clientId,
  client_label: "Journey client",
  role_label: "Fixture Designer",
  summary: "Synthetic design role",
  description: null,
  jd_text: "Five years of experience",
  jd_url: null,
};
const otherRole = {
  ...role,
  role_spec_id: "00000000-0000-4000-8000-0000000000b2",
  role_label: "Fixture Analyst",
  summary: "Synthetic analysis role",
};
const contact = {
  candidate_id: personId,
  full_name: "Morgan Lane",
  email,
  phone: null,
  linkedin_url: "https://www.linkedin.com/in/morgan-lane/",
  stage: null,
  contact_status: "found",
  outreach_status: "replied",
  role_spec_id: roleId,
  client_label: role.client_label,
  role_label: role.role_label,
};
const otherContact = {
  ...contact,
  candidate_id: "00000000-0000-4000-8000-000000000004",
  full_name: "Avery Analyst",
  email: "avery.analyst@example.test",
  linkedin_url: "https://www.linkedin.com/in/avery-analyst/",
  role_spec_id: otherRole.role_spec_id,
  role_label: otherRole.role_label,
};
const tools = [
  "list_crm_memberships",
  "list_crm_roles",
  "get_crm_role",
  "list_crm_candidates",
  "list_crm_role_correspondence",
];
const serviceKey = "offline-journey-idp-service";

/** All trusted endpoints and grants are local to the disposable acceptance process. */
export function configureJourneyIdentity(origin: string) {
  const local = new URL(origin);
  if (local.hostname !== "127.0.0.1") throw Error("The synthetic services must run on loopback.");
  Object.assign(process.env, {
    FIRST_PARTY_MCP_URL: `https://${journeyCrmHost}/mcp`,
    OIDC_ISSUER: `https://${journeyIssuerHost}/auth/v1`,
    OIDC_CLIENT_ID: "offline-recruiting",
    OIDC_CLIENT_SECRET: "offline-client-secret",
    FIRST_PARTY_MCP_SERVICE_KEY: serviceKey,
  });
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === journeyIssuerHost
      ? original(`${origin}/__e2e/issuer${url.pathname}${url.search}`, init)
      : original(input, init);
  };
  return () => {
    globalThis.fetch = original;
  };
}

/** Preserve the MCP request headers and body when the SDK connects to its test-only HTTP peer. */
export function journeyProviderTransport(origin: string) {
  if (new URL(origin).hostname !== "127.0.0.1")
    throw Error("The test providers must run on loopback.");
  return {
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    fetch: (async (input, init) => {
      const original = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      const host = isIP(original.hostname) ? headers.get("host")?.split(":")[0] : original.hostname;
      if (!host || !/^[a-z0-9.-]+$/.test(host)) throw Error("Missing provider host");
      headers.delete("host");
      return fetch(`${origin}/__e2e/providers/${host}${original.pathname}${original.search}`, {
        ...init,
        headers,
      });
    }) satisfies typeof fetch,
  };
}

export class JourneyCrm {
  constructor(
    private readonly campaignFor: (email: string) => { id: string; name: string } | undefined,
    private readonly includeSecondRole = false,
  ) {}
  readonly reads = new Set<string>();
  readonly email = `global-role-${randomUUID()}@example.test`;
  private readonly links = new Set<string>();
  private readonly tokens = new Set<string>();
  private readonly observedAt = new Date().toISOString();
  async identity(request: Request, path: string) {
    if (path.endsWith("/.well-known/openid-configuration")) {
      const dest = `https://${journeyIssuerHost}/auth/v1`;
      return Response.json({
        issuer: dest,
        authorization_endpoint: `${dest}/authorize`,
        token_endpoint: `${dest}/token`,
        userinfo_endpoint: `${dest}/user`,
        jwks_uri: `${dest}/keys`,
      });
    }
    if (request.method !== "POST" || request.headers.get("apikey") !== serviceKey)
      return new Response(null, { status: 401 });
    const body = await request.json();
    if (
      path.endsWith("/admin/generate_link") &&
      body.type === "magiclink" &&
      body.email === this.email
    ) {
      const hashed_token = randomUUID();
      this.links.add(hashed_token);
      return Response.json({ hashed_token, verification_type: "magiclink" });
    }
    if (
      path.endsWith("/verify") &&
      body.type === "magiclink" &&
      this.links.delete(body.token_hash)
    ) {
      const access_token = randomUUID();
      this.tokens.add(access_token);
      return Response.json({ access_token, expires_in: 3600, user: { email: this.email } });
    }
    return new Response(null, { status: 403 });
  }
  async mcp(request: Request) {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
    if (!token || !this.tokens.has(token)) return new Response(null, { status: 401 });
    const body = await request.json();
    const response = (result: object) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "initialize")
      return response({
        protocolVersion: body.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "Offline CRM", version: "1" },
      });
    if (body.method === "tools/list")
      return response({
        tools: tools.map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object", additionalProperties: true },
          annotations: { readOnlyHint: true },
        })),
      });
    const name = body.params?.name,
      args = body.params?.arguments ?? {};
    const result = (data: unknown) =>
      response({
        structuredContent: { data },
        content: [{ type: "text", text: JSON.stringify({ data }) }],
      });
    if (body.method !== "tools/call" || !tools.includes(name))
      return new Response(null, { status: 404 });
    this.reads.add(name);
    if (name === "list_crm_memberships")
      return result([
        {
          organization_id: journeyCrmOrg,
          role: "owner",
          organizations: { name: "Journey company" },
        },
      ]);
    if (args.p_org !== journeyCrmOrg) return new Response(null, { status: 403 });
    const roles = this.includeSecondRole ? [role, otherRole] : [role];
    if (name === "list_crm_roles")
      return result([{ client_id: clientId, client_label: role.client_label, roles }]);
    if (name === "list_crm_candidates") {
      const people = this.includeSecondRole ? [contact, otherContact] : [contact];
      // CRM candidate lists use a client/role label pair; role metadata uses its immutable id.
      const scoped = args.p_client !== undefined || args.p_role !== undefined;
      const rows = scoped
        ? people.filter((p) => p.client_label === args.p_client && p.role_label === args.p_role)
        : people;
      if (scoped && !rows.length) return new Response(null, { status: 403 });
      const offset = args.p_offset ?? 0;
      return result({
        total: rows.length,
        rows: rows.slice(offset, offset + (args.p_limit ?? rows.length)),
      });
    }
    const selected = roles.find((r) => r.role_spec_id === args.p_role);
    if (!selected) return new Response(null, { status: 403 });
    if (name === "get_crm_role" && args.p_view === "campaigns") {
      const campaign = selected === role ? this.campaignFor(email) : undefined;
      return result({
        organization_id: journeyCrmOrg,
        role_spec_id: selected.role_spec_id,
        campaigns:
          campaign && !args.p_offset
            ? [{ id: campaign.id, name: campaign.name, status: 1, synced_at: this.observedAt }]
            : [],
        pagination: "offset",
        offset: args.p_offset ?? 0,
        next_offset: null,
      });
    }
    if (name === "get_crm_role" && !args.p_view) return result(selected);
    if (name === "list_crm_role_correspondence")
      return result({
        version: 2,
        organization_id: journeyCrmOrg,
        role_id: selected.role_spec_id,
        pagination: "offset",
        next_offset: null,
        messages:
          args.p_offset || selected !== role
            ? []
            : [
                {
                  id: "offline-crm-inbox",
                  organization_id: journeyCrmOrg,
                  candidate_id: personId,
                  lead_email: email,
                  eaccount: "recruiter@example.test",
                  thread_id: "offline-crm-thread",
                  direction: "received",
                  timestamp_email: this.observedAt,
                  campaign_id: null,
                  from_address: email,
                  to_address: "recruiter@example.test",
                  subject: "CRM role-specific reply",
                  body_text: "I am interested in the design role.",
                },
              ],
      });
    throw Error(`Unimplemented synthetic CRM read ${name} ${String(args.p_view)}`);
  }
}
