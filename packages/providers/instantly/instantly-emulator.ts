import { randomUUID } from "node:crypto";
import { nextSendWindow } from "@rakazo/adapters/modules/instantly-native-writes";

/**
 * A stateful stand-in for the outreach mail service (its v2 REST API and its remote MCP reads),
 * for a test backend that plays send journeys without the real account: campaigns, people and
 * mailboxes are kept in memory, and an active campaign "sends" its queued people over time, one
 * per email_gap minutes inside its sending hours, after a short pickup. Nothing leaves the
 * process except reply notices to the webhooks it was given. Only the requests this product makes
 * are answered; anything else is a 404.
 */
export type InstantlyMailbox = { email: string; first_name?: string; last_name?: string };

type Row = Record<string, unknown>;
type Lead = Row & { id: string; email: string; campaign: string };
type Campaign = Row & { id: string; status: number };

const API = "/api/v2";
/** Minutes between activation and the first email: a healthy real mailbox started in about two (staging 11-21). */
const PICKUP_MINUTES = 2;
const DAILY_LIMIT = 50;
const MCP_TOOLS = ["get_email", "list_emails", "reply_to_email"] as const;
/** The filters the product passes to the remote email list (it refuses a list without campaign_id). */
const LIST_FILTERS = ["campaign_id", "lead", "eaccount", "search", "limit", "starting_after"];
/** The one workspace every emulated email belongs to, as the real service stamps each row. */
const ORGANIZATION = "00000000-0000-4000-8000-000000000001";

export class InstantlyEmulator {
  private readonly campaigns = new Map<string, Campaign>();
  private readonly leads = new Map<string, Lead>();
  private readonly mailboxes = new Map<string, Row>();
  private readonly emails: Row[] = [];
  /** What each synthetic recipient's own mail server accepted, kept apart from the sender's records. */
  private readonly recipients = new Map<string, Row[]>();
  /** Webhooks set up through the API; a candidate's reply is delivered to each, as the service does. */
  private readonly webhooks: Row[] = [];
  /** When each active campaign may send its next email. */
  private readonly nextSend = new Map<string, number>();

  constructor(
    mailboxes: InstantlyMailbox[] = [],
    private readonly now: () => Date = () => new Date(),
    /** A replay backend sends at once: the real pickup and gap only make a play wait. */
    private readonly atOnce = false,
  ) {
    for (const mailbox of mailboxes) this.addMailbox(mailbox);
  }

  addMailbox(mailbox: InstantlyMailbox) {
    this.mailboxes.set(mailbox.email.toLowerCase(), {
      email: mailbox.email.toLowerCase(),
      first_name: mailbox.first_name ?? "",
      last_name: mailbox.last_name ?? "",
      status: 1,
      setup_pending: false,
      warmup_status: 1,
      daily_limit: DAILY_LIMIT,
      timestamp_created: this.now().toISOString(),
    });
  }

  /** The service stops delivering to webhooks whose deliveries kept failing (status -1). */
  disableWebhooks(): void {
    for (const hook of this.webhooks) hook.status = -1;
  }

  readonly handles = (hostname: string) =>
    hostname === "api.instantly.ai" || hostname === "mcp.instantly.ai";

  async fetch(url: URL, init?: RequestInit): Promise<Response> {
    const body = readBody(init?.body);
    if (url.hostname === "mcp.instantly.ai") return this.mcp(body);
    if (!url.pathname.startsWith(API)) return missing(url.pathname);
    this.advance();
    const method = (init?.method ?? "GET").toUpperCase();
    try {
      const result = this.rest(method, url.pathname.slice(API.length), url.searchParams, body);
      return result === undefined ? missing(url.pathname) : Response.json(result);
    } catch (error) {
      if (error instanceof Refused)
        return Response.json({ message: error.message }, { status: error.status });
      throw error;
    }
  }

  private rest(method: string, path: string, query: URLSearchParams, body: Row): unknown {
    const [, resource, id, action] = path.split("/");
    if (resource === "campaigns") return this.campaign(method, id, action, query, body);
    if (resource === "leads") return this.lead(method, id, body);
    if (resource === "accounts") return this.account(method, id, action, query, body);
    if (resource === "emails") return this.email(method, id, query, body);
    if (resource === "webhooks") {
      if (!id && method === "GET") return { items: [...this.webhooks], next_starting_after: null };
      if (!id && method === "POST") {
        const hook = { ...body, id: randomUUID(), organization: ORGANIZATION, status: 1 };
        this.webhooks.push(hook);
        return hook;
      }
      const at = this.webhooks.findIndex((hook) => hook.id === id);
      if (at < 0) throw new Refused(404, "Webhook not found");
      if (method === "DELETE") return this.webhooks.splice(at, 1)[0];
      if (method === "POST" && action === "resume")
        return Object.assign(this.webhooks[at]!, { status: 1 });
    }
    if (resource === "dfy-email-account-orders") {
      if (method === "GET") return { items: [], next_starting_after: null };
      throw new Refused(400, "Buying mailboxes is not available here.");
    }
    return undefined;
  }

  private campaign(
    method: string,
    id: string | undefined,
    action: string | undefined,
    query: URLSearchParams,
    body: Row,
  ) {
    if (!id) {
      if (method === "GET") {
        const search = (query.get("search") ?? "").toLowerCase();
        const items = [...this.campaigns.values()].filter((campaign) =>
          String(campaign.name ?? "")
            .toLowerCase()
            .includes(search),
        );
        return { items, next_starting_after: null };
      }
      if (method !== "POST") return undefined;
      const campaign: Campaign = {
        email_gap: 10,
        stop_on_reply: true,
        email_list: [],
        sequences: [],
        ...body,
        id: randomUUID(),
        status: 0,
        timestamp_created: this.now().toISOString(),
      };
      this.campaigns.set(campaign.id, campaign);
      return campaign;
    }
    if (id === "analytics" && action === "overview") return this.analytics(query);
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Refused(404, "Campaign not found");
    if (method === "GET" && !action) return campaign;
    if (method === "GET" && action === "sending-status") {
      const status = { 0: "campaign_draft", 2: "campaign_paused" }[campaign.status] ?? "healthy";
      return {
        diagnostics: { campaign_id: campaign.id, status, last_updated: this.now().toISOString() },
        summary: { status, status_message: status.replaceAll("_", " ") },
      };
    }
    if (method === "PATCH" && !action) {
      Object.assign(campaign, body, { id: campaign.id, status: campaign.status });
      return campaign;
    }
    if (method === "POST" && action === "activate") {
      if (campaign.status !== 1)
        this.nextSend.set(
          campaign.id,
          this.now().getTime() + (this.atOnce ? 0 : PICKUP_MINUTES * 60_000),
        );
      campaign.status = 1;
      return campaign;
    }
    if (method === "POST" && action === "pause") {
      campaign.status = 2;
      return campaign;
    }
    return undefined;
  }

  private analytics(query: URLSearchParams) {
    const id = query.get("id") ?? query.get("campaign_id");
    const sent = this.emails.filter((email) => !id || email.campaign_id === id);
    return {
      emails_sent_count: sent.filter((email) => email.ue_type === 1).length,
      open_count_unique: 0,
      reply_count_unique: new Set(
        this.emails
          .filter((email) => email.ue_type === 2 && (!id || email.campaign_id === id))
          .map((email) => email.lead),
      ).size,
    };
  }

  private lead(method: string, id: string | undefined, body: Row) {
    if (id === "add" && method === "POST") {
      const campaign = this.campaigns.get(String(body.campaign_id ?? ""));
      if (!campaign) throw new Refused(404, "Campaign not found");
      const people = Array.isArray(body.leads) ? (body.leads as Row[]) : [];
      const created: Row[] = [];
      let skipped = 0;
      people.forEach((person, index) => {
        const email = String(person.email ?? "").toLowerCase();
        const taken = [...this.leads.values()].some(
          (lead) =>
            lead.email === email && (body.skip_if_in_workspace || lead.campaign === campaign.id),
        );
        if (!email.includes("@") || taken) {
          skipped += 1;
          return;
        }
        const { custom_variables, ...fields } = person;
        const lead: Lead = {
          ...fields,
          id: randomUUID(),
          email,
          campaign: campaign.id,
          status: 1,
          payload: { ...(custom_variables as Row | undefined) },
          timestamp_created: this.now().toISOString(),
          timestamp_last_contact: null,
          email_open_count: 0,
          email_reply_count: 0,
          email_click_count: 0,
        };
        this.leads.set(lead.id, lead);
        created.push({ index, id: lead.id, email });
      });
      return {
        status: "success",
        leads_uploaded: created.length,
        skipped_count: skipped,
        created_leads: created,
      };
    }
    if (id === "list" && method === "POST") {
      const contacts = Array.isArray(body.contacts)
        ? new Set((body.contacts as unknown[]).map((email) => String(email).toLowerCase()))
        : null;
      const all = [...this.leads.values()].filter(
        (lead) =>
          (!body.campaign || lead.campaign === body.campaign) &&
          (!contacts || contacts.has(lead.email)),
      );
      const start = body.starting_after
        ? all.findIndex((lead) => lead.id === body.starting_after) + 1
        : 0;
      const limit = Math.min(Number(body.limit) || 100, 100);
      const items = all.slice(start, start + limit);
      return {
        items,
        next_starting_after: start + limit < all.length ? items.at(-1)?.id : null,
      };
    }
    if (id === "update-interest-status" && method === "POST") {
      for (const lead of this.leads.values())
        if (lead.email === String(body.lead_email ?? "").toLowerCase())
          lead.lt_interest_status = body.interest_value;
      return { message: "Interest status update job submitted" };
    }
    const lead = id ? this.leads.get(id) : undefined;
    if (!lead) throw new Refused(404, "Lead not found");
    if (method === "GET") return lead;
    if (method === "DELETE") {
      this.leads.delete(lead.id);
      return lead;
    }
    if (method === "PATCH") {
      const { custom_variables, ...fields } = body;
      Object.assign(lead, fields, {
        payload: { ...(lead.payload as Row), ...(custom_variables as Row | undefined) },
      });
      return lead;
    }
    return undefined;
  }

  private account(
    method: string,
    id: string | undefined,
    action: string | undefined,
    query: URLSearchParams,
    body: Row,
  ) {
    if (!id) return method === "GET" ? { items: [...this.mailboxes.values()] } : undefined;
    if (id === "warmup" && action === "enable") return { status: "success" };
    if (id === "analytics" && action === "daily") {
      const day = query.get("start_date") ?? this.now().toISOString().slice(0, 10);
      return [...this.mailboxes.keys()].map((email) => ({
        date: day,
        email_account: email,
        sent: this.emails.filter(
          (row) =>
            row.ue_type === 1 &&
            row.eaccount === email &&
            String(row.timestamp_email).startsWith(day),
        ).length,
      }));
    }
    const mailbox = this.mailboxes.get(decodeURIComponent(id).toLowerCase());
    if (!mailbox) throw new Refused(404, "Account not found");
    if (method === "GET") return mailbox;
    if (method === "PATCH") {
      for (const field of ["first_name", "last_name", "daily_limit"])
        if (field in body) mailbox[field] = body[field];
      return mailbox;
    }
    return undefined;
  }

  private email(method: string, id: string | undefined, query: URLSearchParams, body: Row) {
    if (!id && method === "GET") {
      const campaign = query.get("campaign_id");
      const lead = query.get("lead")?.toLowerCase();
      const eaccount = query.get("eaccount")?.toLowerCase();
      const thread = query.get("search")?.match(/^thread:(.+)$/)?.[1];
      const since = query.get("min_timestamp_created");
      const all = this.emails
        .filter(
          (email) =>
            (!campaign || email.campaign_id === campaign) &&
            (!lead || email.lead === lead) &&
            (!eaccount || email.eaccount === eaccount) &&
            (!thread || email.thread_id === thread) &&
            (!since || String(email.timestamp_created) >= since),
        )
        .reverse();
      const after = query.get("starting_after");
      const start = after ? all.findIndex((email) => email.id === after) + 1 : 0;
      const limit = Math.min(Number(query.get("limit")) || 100, 100);
      const items = all.slice(start, start + limit);
      // The real service leaves the cursor out on the last page; the product refuses a null one.
      return start + limit < all.length
        ? { items, next_starting_after: items.at(-1)?.id }
        : { items };
    }
    if ((id === "reply" || id === "forward") && method === "POST") {
      const original = this.emails.find((email) => email.id === body.reply_to_uuid);
      if (!original) throw new Refused(404, "Email not found");
      // As the service documents: a reply goes to the sender of the email replied to; a forward
      // goes to its to_address_email_list.
      const to =
        id === "reply"
          ? String(original.from_address_email)
          : String(body.to_address_email_list ?? "")
              .trim()
              .toLowerCase();
      if (!to) throw new Refused(400, "to_address_email_list is required");
      const reply = this.sent(
        typeof original.campaign_id === "string" ? original.campaign_id : null,
        to,
        String(body.eaccount ?? original.eaccount),
        String(body.subject ?? ""),
        // REST sends a body envelope, the remote MCP tool flat body_text/body_html fields.
        String(
          (body.body as Row | undefined)?.text ??
            (body.body as Row | undefined)?.html ??
            body.body_text ??
            body.body_html ??
            "",
        ),
        original.thread_id as string,
        undefined,
        // A reply sent through the API is a manually sent email (3), not a campaign step (1).
        3,
      );
      // The service keeps a reply's copies on its email record (cc_address_email_list, bcc_…).
      for (const field of ["cc_address_email_list", "bcc_address_email_list"] as const)
        if (typeof body[field] === "string" && body[field]) (reply as Row)[field] = body[field];
      return reply;
    }
    // POST /emails/test: a preview from a connected mailbox; the service keeps no email record of it.
    if (id === "test" && method === "POST") {
      const eaccount = String(body.eaccount ?? "").toLowerCase();
      if (!this.mailboxes.has(eaccount)) throw new Refused(404, "Email account not found");
      const to = String(body.to_address_email_list ?? "").trim();
      if (!to || !body.subject || !(body.body as Row | undefined)?.html)
        throw new Refused(400, "to_address_email_list, subject and body.html are required");
      // The preview reaches each addressed inbox like any mail; it has no thread or campaign.
      const at = this.now().toISOString();
      for (const address of to
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)) {
        const inbox = this.recipients.get(address.toLowerCase()) ?? [];
        inbox.push({
          message_id: `<${randomUUID()}@emulated.invalid>`,
          from: eaccount,
          to: address,
          subject: body.subject,
          body: (body.body as Row).html,
          received_at: at,
          test: true,
        });
        this.recipients.set(address.toLowerCase(), inbox);
      }
      return { status: "success" };
    }
    const email = this.emails.find((row) => row.id === id);
    if (!email) throw new Refused(404, "Email not found");
    return email;
  }

  /** Load an existing test mailbox, including inbound messages whose sender started a new thread. */
  seedMailboxHistory(
    rows: readonly {
      id: string;
      threadId: string;
      campaignId: string | null;
      candidate: string;
      mailbox: string;
      inbound: boolean;
      subject: string;
      text: string;
      at: string;
    }[],
  ) {
    for (const row of rows) {
      this.emails.push({
        id: row.id,
        thread_id: row.threadId,
        campaign_id: row.campaignId,
        message_id: `<${row.id}@emulated.invalid>`,
        organization_id: ORGANIZATION,
        timestamp_created: row.at,
        timestamp_email: row.at,
        lead: row.candidate,
        eaccount: row.mailbox,
        ue_type: row.inbound ? 2 : 1,
        from_address_email: row.inbound ? row.candidate : row.mailbox,
        to_address_email_list: row.inbound ? row.mailbox : row.candidate,
        subject: row.subject,
        body: { text: row.text },
        is_unread: row.inbound ? 1 : 0,
      });
    }
  }

  /** Every email so far, sent and received, oldest first (a test harness reads what went out). */
  outbox() {
    this.advance();
    return [...this.emails];
  }

  /** The mail a synthetic recipient's own server received, oldest first. */
  recipientMailbox(address: string) {
    this.advance();
    return (this.recipients.get(address.toLowerCase()) ?? []).map((row) => ({ ...row }));
  }

  /**
   * A candidate's answer to an email this service sent them: received mail in the same thread and
   * campaign (or another campaign, as the real service files a reply under the lead's latest one).
   */
  receive(input: {
    replyTo: string;
    text: string;
    campaignId?: string;
    newSubject?: string;
    autoReply?: boolean;
  }) {
    const original = this.emails.find((email) => email.id === input.replyTo);
    if (!original || ![1, 3].includes(Number(original.ue_type)))
      throw new Refused(404, "Email not found");
    const id = randomUUID();
    const at = this.now().toISOString();
    const subject = String(original.subject ?? "");
    const reply = {
      ...original,
      id,
      timestamp_created: at,
      timestamp_email: at,
      message_id: `<${id}@emulated.invalid>`,
      thread_id: input.newSubject ? id : original.thread_id,
      subject: input.newSubject || (/^re:/i.test(subject) ? subject : `Re: ${subject}`),
      from_address_email: original.lead,
      to_address_email_list: original.eaccount,
      body: { text: input.text },
      campaign_id: input.campaignId ?? original.campaign_id,
      ue_type: 2,
      is_unread: 1,
      // The service flags an out-of-office or other automatic answer it detects.
      ...(input.autoReply ? { is_auto_reply: 1 } : {}),
    };
    this.emails.push(reply);
    const campaign = this.campaigns.get(String(reply.campaign_id ?? ""));
    for (const lead of this.leads.values())
      if (lead.email === original.lead) {
        lead.email_reply_count = Number(lead.email_reply_count ?? 0) + 1;
        // stop_on_reply: a person who answered gets no further sequence email; an automatic
        // answer stops them only under stop_on_auto_reply.
        if (!input.autoReply || campaign?.stop_on_auto_reply === true) lead.status = 3;
      }
    for (const hook of this.webhooks)
      if (
        hook.status === 1 &&
        ["reply_received", "all_events"].includes(String(hook.event_type)) &&
        (!hook.campaign || hook.campaign === reply.campaign_id)
      )
        void fetch(String(hook.target_hook_url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(hook.headers as Record<string, string>),
          },
          body: JSON.stringify({
            timestamp: reply.timestamp_created,
            event_type: "reply_received",
            workspace: ORGANIZATION,
            campaign_id: reply.campaign_id,
            lead_email: original.lead,
            email_account: original.eaccount,
            reply_subject: reply.subject,
          }),
        }).catch(() => undefined);
    return reply;
  }

  /** Emails the queued people whose turn has come in every active campaign. */
  private advance() {
    const now = this.now();
    for (const campaign of this.campaigns.values()) {
      if (campaign.status !== 1) continue;
      const gap = this.atOnce
        ? 0
        : (Number(campaign.email_gap) > 0 ? Number(campaign.email_gap) : 10) * 60_000;
      const mailbox = Array.isArray(campaign.email_list) ? String(campaign.email_list[0]) : "";
      let next = this.nextSend.get(campaign.id) ?? now.getTime();
      for (const lead of this.leads.values()) {
        if (lead.campaign !== campaign.id || lead.timestamp_last_contact) continue;
        if (next > now.getTime()) break;
        const window = nextSendWindow(campaign, new Date(next));
        if (window && !window.now) next = Date.parse(window.at);
        if (next > now.getTime()) break;
        // An idle queue sends a newly added person when they arrive, never before.
        next = Math.max(next, Date.parse(String(lead.timestamp_created)) || 0);
        const first = firstStep(campaign);
        const at = new Date(next).toISOString();
        this.sent(
          campaign.id,
          lead.email,
          mailbox,
          fill(first.subject, lead),
          fill(first.body, lead),
          undefined,
          at,
        );
        lead.timestamp_last_contact = at;
        next += gap;
      }
      this.nextSend.set(campaign.id, next);
    }
  }

  private sent(
    campaign: string | null,
    lead: string,
    eaccount: string,
    subject: string,
    text: string,
    thread?: string,
    at = this.now().toISOString(),
    ueType = 1,
  ) {
    const id = randomUUID();
    const email = {
      id,
      timestamp_created: at,
      timestamp_email: at,
      message_id: `<${id}@emulated.invalid>`,
      subject,
      from_address_email: eaccount,
      to_address_email_list: lead,
      body: { text },
      campaign_id: campaign,
      lead,
      eaccount,
      ue_type: ueType,
      organization_id: ORGANIZATION,
      is_unread: 0,
      thread_id: thread ?? `thread-${id}`,
    };
    this.emails.push(email);
    const inbox = this.recipients.get(lead.toLowerCase()) ?? [];
    inbox.push({
      message_id: email.message_id,
      from: eaccount,
      to: lead,
      subject,
      body: text,
      received_at: at,
    });
    this.recipients.set(lead.toLowerCase(), inbox);
    return email;
  }

  private mcp(request: Row): Response {
    const id = request.id;
    const method = String(request.method ?? "");
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize")
      return reply({
        protocolVersion: String(
          (request.params as Row | undefined)?.protocolVersion ?? "2025-06-18",
        ),
        capabilities: { tools: {} },
        serverInfo: { name: "emulated-outreach-mail", version: "1" },
      });
    if (method === "tools/list")
      return reply({
        tools: MCP_TOOLS.map((name) => ({
          name,
          description: name,
          inputSchema: {
            type: "object",
            properties:
              name === "list_emails"
                ? Object.fromEntries(LIST_FILTERS.map((filter) => [filter, { type: "string" }]))
                : {},
            additionalProperties: true,
          },
          annotations: { readOnlyHint: name !== "reply_to_email" },
        })),
      });
    if (method !== "tools/call")
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: method } });
    this.advance();
    const params = (request.params ?? {}) as Row;
    const args = (params.arguments ?? {}) as Row;
    const query = new URLSearchParams(
      Object.entries(args).flatMap(([key, value]) =>
        typeof value === "string" ? [[key, value] as [string, string]] : [],
      ),
    );
    let result: unknown;
    try {
      result =
        params.name === "list_emails"
          ? this.email("GET", undefined, query, {})
          : params.name === "get_email"
            ? this.email("GET", String(args.id ?? ""), query, {})
            : params.name === "reply_to_email"
              ? this.email("POST", "reply", query, args)
              : undefined;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return reply({ isError: true, content: [{ type: "text", text: error.message }] });
    }
    if (result === undefined)
      return reply({ isError: true, content: [{ type: "text", text: "Unknown tool" }] });
    return reply({
      structuredContent: result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    });
  }
}

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function missing(path: string) {
  return Response.json({ message: `Not found: ${path}` }, { status: 404 });
}

function readBody(body: RequestInit["body"] | undefined): Row {
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array || body instanceof ArrayBuffer
        ? new TextDecoder().decode(body)
        : "";
  if (!text) return {};
  const value: unknown = JSON.parse(text);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function firstStep(campaign: Campaign) {
  const sequences = Array.isArray(campaign.sequences) ? (campaign.sequences as Row[]) : [];
  const steps = Array.isArray(sequences[0]?.steps) ? (sequences[0]!.steps as Row[]) : [];
  const variants = Array.isArray(steps[0]?.variants) ? (steps[0]!.variants as Row[]) : [];
  return { subject: String(variants[0]?.subject ?? ""), body: String(variants[0]?.body ?? "") };
}

/** Lead variables as the service fills them: {{firstName}} (from first_name) and the lead's own variables. */
function fill(text: string, lead: Lead) {
  const values: Row = {
    ...lead,
    firstName: lead.first_name,
    lastName: lead.last_name,
    companyName: lead.company_name,
    ...(lead.payload as Row),
  };
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, name: string) =>
    values[name] == null ? "" : String(values[name]),
  );
}
