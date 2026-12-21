import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { GoogleCalendarEmulator } from "../../packages/providers/google/google-calendar-emulator.ts";
import { InstantlyEmulator } from "../../packages/providers/instantly/instantly-emulator.ts";

/**
 * The repository's own mail and calendar emulators (no real sends), served over local HTTP so the
 * SDK connects to them as ordinary remote MCP servers, exactly as it would to the real endpoints.
 */
/** The outreach mail service's own tool descriptions and arguments (Instantly MCP). */
const MAIL_TOOLS: Record<string, { description: string; inputSchema: unknown }> = {
  list_emails: {
    description: "List emails in the sending mailbox, newest first. Filter by campaign_id, lead (the candidate's address), eaccount or search.",
    inputSchema: { type: "object", properties: { campaign_id: { type: "string" }, lead: { type: "string" }, eaccount: { type: "string" }, search: { type: "string" }, limit: { type: "string" }, starting_after: { type: "string" } } },
  },
  get_email: {
    description: "Read one email by its id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  reply_to_email: {
    description: "Reply in the same thread to an email a candidate sent. Sends a real email.",
    inputSchema: {
      type: "object",
      properties: {
        reply_to_uuid: { type: "string", description: "The id of the email being answered" },
        eaccount: { type: "string", description: "The sending mailbox the thread belongs to" },
        subject: { type: "string" },
        body_text: { type: "string", description: "The reply's plain-text body" },
      },
      required: ["reply_to_uuid", "eaccount", "subject", "body_text"],
    },
  },
};

export async function startEmulators(sender: string) {
  const instantly = new InstantlyEmulator([{ email: sender, first_name: "Recruiter" }], undefined, true);
  const calendar = new GoogleCalendarEmulator();
  const routes: Record<string, string> = {
    "/mail": "https://mcp.instantly.ai/mcp",
    "/instantly": "https://api.instantly.ai",
    "/calendar": "https://calendarmcp.googleapis.com/mcp/v1",
    "/google-auth": "https://accounts.google.com",
    "/google-token": "https://oauth2.googleapis.com",
  };
  const server = createServer(async (req, res) => {
    const prefix = Object.keys(routes).find((p) => req.url?.startsWith(p));
    if (!prefix || !req.url) {
      res.writeHead(404).end();
      return;
    }
    const target = new URL(routes[prefix] + req.url.slice(prefix.length));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const init: RequestInit = {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
    };
    const response = target.hostname.endsWith("instantly.ai")
      ? await instantly.fetch(target, init)
      : await calendar.fetch(target, init);
    let out = Buffer.from(await response.arrayBuffer());
    // The emulator lists its mail tools without argument schemas; the real service's are given here.
    if (prefix === "/mail" && String(init.body ?? "").includes('"tools/list"')) {
      const listed = JSON.parse(out.toString()) as { result?: { tools?: Array<{ name: string; description: string; inputSchema: unknown }> } };
      for (const t of listed.result?.tools ?? []) if (MAIL_TOOLS[t.name]) Object.assign(t, MAIL_TOOLS[t.name]);
      out = Buffer.from(JSON.stringify(listed));
    }
    const headers = Object.fromEntries(response.headers);
    delete headers["content-length"];
    res.writeHead(response.status, headers);
    res.end(out);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { instantly, calendar, base, close: () => server.close(), calendarToken: () => calendarToken(calendar) };
}

/** The recruiter's calendar sign-in, as the emulator's OAuth (PKCE) flow grants it. */
async function calendarToken(calendar: GoogleCalendarEmulator) {
  const redirect = "http://127.0.0.1/callback";
  const registered = await calendar.fetch(new URL("https://accounts.google.com/register"), {
    method: "POST",
    body: JSON.stringify({ redirect_uris: [redirect] }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({
    client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
  }))
    auth.searchParams.set(k, v);
  const code = new URL(calendar.consent(auth.toString(), "recruiter@calendar.example.test")).searchParams.get("code") ?? "";
  const token = await calendar.fetch(new URL("https://oauth2.googleapis.com/token"), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id,
      redirect_uri: redirect,
      code_verifier: verifier,
    }).toString(),
  });
  return ((await token.json()) as { access_token: string }).access_token;
}
