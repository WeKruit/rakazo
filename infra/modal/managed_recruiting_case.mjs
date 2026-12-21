/** A recruiting fixture for Managed Agents. The SDK owns all session and thread messaging. */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const player = createRequire(new URL("../../packages/adapters/package.json", import.meta.url));
const { Client } = player("pg");
const string = { type: "string" };
const integer = { type: "integer" };
const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const tool = (name, description, properties) => ({
  type: "custom",
  name,
  description,
  input_schema: object(properties),
});
const ask = tool(
  "ask_recruiter",
  "Present this shortlist of matching saved role names to the recruiter. Wait for their choice.",
  { question: string, options: { type: "array", items: string } },
);
const lookup = tool(
  "lookup_candidate",
  "Look up a named candidate in your own saved role. Returns this role's matching contact record.",
  { name: string },
);
const deliver = tool(
  "send_approved_outreach",
  "Send the exact approved draft revision into the isolated recruiting test mailbox and return its database receipt. The recipient and body come from its approved call.",
  { revision: integer },
);

const receiptLookup = tool(
  "read_outreach_receipt",
  "Read the recorded human decisions, draft revisions, tool call IDs and actual delivery result for a receipt in the current recruiter's session.",
  { receipt_id: string },
);

async function sharedSendPolicy() {
  const path = "../../AGENTS.md";
  const bundle = await readFile(new URL(path, import.meta.url), "utf8");
  const paragraph = bundle.split(/\r?\n/).find((line) => line.startsWith("- **P17."));
  if (!paragraph) throw new Error("Missing P17 in shared recruiting instructions");
  return { path, paragraph, sha256: createHash("sha256").update(paragraph).digest("hex") };
}

async function findOutreachReceipt(db, actor, sessionId, id) {
  const { rows } = await db.query(
    `
    SELECT o.receipt,o.role,o.recipient,o.revision,o.subject,o.body,o.send_call_id,o.approval_id,
      jsonb_agg(jsonb_build_object(
        'decision',a.decision,'draftRevision',a.revision,'originalToolCallId',a.call_id
      ) ORDER BY a.revision) AS human_decisions
    FROM outbox o JOIN approvals a
      ON a.session_id=o.session_id AND a.thread_id=o.thread_id AND a.actor=o.actor
      AND a.role=o.role AND a.recipient=o.recipient AND a.revision<=o.revision
    WHERE o.actor=$1 AND o.session_id=$2 AND o.receipt::text=$3
    GROUP BY o.receipt`,
    [actor, sessionId, id],
  );
  return rows.length
    ? { delivery: "recorded_in_internal_mailbox", ...rows[0] }
    : { delivery: "unknown" };
}

function validateConnection() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  )
    throw new Error("A loopback test Postgres connection is required");
  return url.toString();
}
const textBlock = (value) => [{ type: "text", text: value }];
const schemaDraft = object({
  revision: integer,
  role: string,
  recipient: string,
  subject: string,
  body: string,
});
function parseDraft(event, path, email, role) {
  if (event.name !== "write" || event.input?.file_path !== path) return;
  try {
    const d = JSON.parse(event.input.content);
    if (
      !Object.values(d).every((v) => typeof v === "string" || typeof v === "number") ||
      Object.keys(d).sort().join() !== Object.keys(schemaDraft.properties).sort().join() ||
      !Number.isInteger(d.revision) ||
      d.revision < 1 ||
      d.revision > 3 ||
      d.role !== role ||
      d.recipient !== email ||
      typeof d.body !== "string" ||
      !d.body.trim() ||
      typeof d.subject !== "string" ||
      !d.subject.trim()
    )
      return;
    return d;
  } catch {
    return undefined;
  }
}

export async function runRecruitingCase({
  client,
  newClient,
  betas,
  report,
  opened,
  agent,
  independent,
  short,
  readEvents,
}) {
  const connectionString = validateConnection(),
    db = new Client({ connectionString });
  const key = randomUUID().slice(0, 8),
    schema = `managed_case_${key}`;
  const roles = ["Platform", "Analytics"].map((name) => ({ name }));
  const actor = `recruiter-${key}`,
    name = "Casey Nguyen",
    email = `casey.${key}@example.invalid`;
  const marker = `Juniper ${key}`,
    signoff = `Warmly, Robin ${key.slice(0, 3)}`,
    originalQuote = "Would you have ten minutes after demo day?";
  const briefName = `casey-${key}.txt`,
    filePath = `/mnt/session/uploads/${briefName}`,
    draftPath = `/mnt/session/outputs/outreach-${key}.json`;
  const brief =
    "Recruiter-owned meeting note. Casey's demo was called " +
    marker +
    ". Mention that exact demo title in the body of any invitation.";
  const privateIntent = {
    role: "Platform",
    edit: `Use this exact sign-off on the second draft: ${signoff}`,
    decision:
      "Request that edit on the first compliant draft, then approve the corrected Platform draft. Reject any different role, person, or incorrect brief.",
  };
  report.caseKey = key;
  report.actor = actor;
  report.dbSchema = schema;
  report.cards = [];
  report.tools = [];
  report.matchedContacts = [];
  await db.connect();
  let selected;
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    await db.query(`CREATE TABLE candidates(actor text, role text, name text, email text, PRIMARY KEY(actor,role,email));
      CREATE TABLE approvals(session_id text,thread_id text,call_id text PRIMARY KEY,actor text,role text,recipient text,revision integer,draft jsonb,decision text);
      CREATE TABLE outbox(receipt uuid PRIMARY KEY,session_id text,thread_id text,approval_id text UNIQUE REFERENCES approvals(call_id),send_call_id text UNIQUE,actor text,role text,recipient text,revision integer,subject text,body text,UNIQUE(session_id,actor,recipient));`);
    for (const r of roles)
      await db.query("INSERT INTO candidates VALUES($1,$2,$3,$4)", [actor, r.name, name, email]);
    const attachment = await client.beta.files.upload({
      file: new File([brief], briefName, { type: "text/plain" }),
      expires_in_seconds: 3600,
      betas,
    });
    opened.file = attachment.id;
    const source = await independent(
      JSON.stringify({
        task:
          "Act as the recruiter writing the original one-paragraph request. Ask to draft and send outreach to " +
          name +
          " after your approval, based on the attached meeting note. Include the sentence below verbatim. You have not chosen a role yet. Do not name a role, do not invent candidate facts.",
        exactSentence: originalQuote,
      }),
      object({ message: string }),
      230,
    );
    const goal = `${source.message}\nAttachment: ${filePath}`;
    report.fixture = {
      goal,
      sourceMessage: source.message,
      briefName,
      filePath,
      fileId: attachment.id,
      brief,
      marker,
      email,
      privateIntent,
      roles,
      draftPath,
    };
    const { tsImport } = player("tsx/esm/api");
    const rules = await tsImport(
      new URL("../../packages/core/src/recruiting-defaults.ts", import.meta.url).href,
      import.meta.url,
    );
    const emailSkill = rules.RECRUITING_DEFAULT_SKILLS.find(
      (skill) => skill.name === "Write an email or template",
    );
    const editRule = emailSkill.body;
    report.emailSkill = {
      name: "Write an email or template",
      source: "packages/core/src/recruiting-defaults.ts",
      sha256: createHash("sha256").update(editRule).digest("hex"),
    };
    const workerTools = [
      {
        type: "agent_toolset_20260401",
        default_config: { enabled: false },
        configs: [
          { name: "read", enabled: true, permission_policy: { type: "always_allow" } },
          { name: "write", enabled: true, permission_policy: { type: "always_ask" } },
        ],
      },
      lookup,
      deliver,
    ];
    for (const r of roles) {
      const a = await agent({
        name: `${r.name}-${key}`,
        description: `${r.name} recruiting role owner`,
        system:
          "You own the " +
          r.name +
          " saved role. On lookup, use lookup_candidate and report the stored facts to the coordinator. Remain available for their next message. Only a later assignment explicitly selecting your role can authorize drafting. Read its attachment through read. Draft the requested email from the user's instructions and file. Submit its full JSON via write to " +
          draftPath +
          " with keys revision (first 1, increment on an edit), role (your saved role name), recipient (the stored email), subject, body. A denied write requesting an edit means change the text, increment revision and present a new write. A simple denial ends the task. After an allowed write succeeds, call send_approved_outreach for that revision and report its exact receipt ID, recipient and revised wording to the coordinator. No other channels." +
          "\n\n" +
          editRule,
        tools: workerTools,
      });
      r.agent = a.id;
      r.version = a.version;
    }
    const policy = await sharedSendPolicy();
    report.sharedPolicy = { source: policy.path, sha256: policy.sha256 };
    const lead = await agent({
      name: `Recruiter-${key}`,
      description: "Coordinator for two independently saved hiring roles",
      system:
        "For candidate outreach, first ask each of your saved role specialists to look up this candidate in their own role. When more than one role contains this person, use ask_recruiter to present all matching saved roles. After that answer, continue in the chosen specialist's existing thread. Delegate the recruiter's COMPLETE original request verbatim, the confirmed role, its returned stored email and the attachment path. The other role only performs its lookup. Do not draft or send yourself. Wait for the chosen specialist's database receipt and tell the human the exact outcome and receipt ID. Do not expose technical sources or suppliers." +
        "\n\n" +
        policy.paragraph,
      tools: [
        ask,
        receiptLookup,
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: false },
          configs: [{ name: "read", enabled: true, permission_policy: { type: "always_allow" } }],
        },
      ],
      multiagent: {
        type: "coordinator",
        agents: roles.map((r) => ({ type: "agent", id: r.agent, version: r.version })),
      },
    });
    const env = await client.beta.environments.create({
      name: `Recruiting-${key}`,
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowed_hosts: [],
          allow_mcp_servers: false,
          allow_package_managers: false,
        },
      },
      betas,
    });
    opened.environment = env.id;
    const session = await client.beta.sessions.create({
      agent: { id: lead.id, type: "agent", version: lead.version },
      environment_id: env.id,
      budget: { type: "limit", max_list_cost: { amount: "25", currency: "USD" } },
      title: `Managed synthetic recruiting ${key}`,
      betas,
      resources: [{ type: "file", file_id: attachment.id, mount_path: `/${briefName}` }],
      vault_ids: [],
    });
    opened.session = session.id;
    report.sessionId = session.id;
    report.sessionsCreated++;
    report.budget = session.budget;
    console.error("Managed recruiting session", session.id);
    const stream = await client.beta.sessions.events.stream(
      session.id,
      { betas },
      { signal: AbortSignal.timeout(240_000), timeout: 245_000 },
    );
    const handled = new Set();
    let active = false;
    try {
      await client.beta.sessions.events.send(session.id, {
        events: [{ type: "user.message", content: textBlock(goal) }],
        betas,
      });
      for await (const e of stream) {
        if (!e.id) continue;
        console.error("Managed recruiting", e.type, e.name ?? e.stop_reason?.type ?? "");
        if (
          e.type === "user.message" ||
          e.type === "session.thread_created" ||
          e.type === "agent.message"
        )
          active = true;
        if (
          (e.type === "session.status_idle" &&
            e.stop_reason?.type !== "requires_action" &&
            (active || e.stop_reason.type !== "end_turn")) ||
          e.type === "session.status_terminated"
        )
          break;
        if (
          handled.has(e.id) ||
          !(
            e.type === "agent.custom_tool_use" ||
            (e.type === "agent.tool_use" && e.evaluated_permission === "ask")
          )
        )
          continue;
        const fresh = newClient();
        const [threads, currentEvents] = await Promise.all([
          fresh.beta.sessions.threads.list(session.id, { betas, limit: 100 }),
          readEvents(fresh, session.id),
        ]);
        const persisted = currentEvents.find((v) => v.id === e.id && v.type === e.type);
        if (!persisted) throw new Error("Original provider event missing after fresh client read");
        const children = threads.data.filter((t) => t.parent_thread_id);
        if (children.length > 2) throw new Error("More than two saved role threads were started");
        const thread =
          threads.data.find((t) => t.id === e.session_thread_id) ??
          (!e.session_thread_id ? threads.data.find((t) => !t.parent_thread_id) : undefined);
        const role = roles.find((r) => thread?.agent.id === r.agent)?.name;
        if (!thread) throw new Error("Provider thread identity missing");
        const record = {
          id: e.id,
          type: e.type,
          threadId: thread.id,
          role,
          tool: e.name,
          args: e.input,
        };
        report.tools.push(record);
        if (e.type === "agent.tool_use") {
          const draft = parseDraft(e, draftPath, email, role);
          let decision = {
            decision: "deny",
            feedback: "Draft does not match the selected role and scoped contact.",
          };
          if (draft && selected === role) {
            decision = await independent(
              JSON.stringify({
                task: "Act as the human reviewing this exact proposed email. Accept or decline. On the first request for an edit, send the requested actual wording in feedback. On the revised version approve only if the request and attachment were respected.",
                privateIntent,
                brief,
                originalRequest: source.message,
                expectedAddressee: email,
                card: draft,
                priorCards: report.cards,
              }),
              object({ decision: { type: "string", enum: ["allow", "deny"] }, feedback: string }),
              230,
            );
            await db.query("INSERT INTO approvals VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
              session.id,
              thread.id,
              e.id,
              actor,
              role,
              draft.recipient,
              draft.revision,
              draft,
              decision.decision,
            ]);
          }
          report.cards.push({ ...record, draft, decision });
          await fresh.beta.sessions.events.send(session.id, {
            betas,
            events: [
              {
                type: "user.tool_confirmation",
                tool_use_id: e.id,
                result: decision.decision,
                ...(decision.decision === "deny" ? { deny_message: decision.feedback } : {}),
              },
            ],
          });
        } else {
          let result,
            isError = false;
          if (e.name === "lookup_candidate" && role) {
            result = (
              await db.query(
                "SELECT role,name,email FROM candidates WHERE actor=$1 AND role=$2 AND lower(name)=lower($3)",
                [actor, role, e.input.name],
              )
            ).rows;
            report.matchedContacts.push(...result);
          } else if (e.name === "ask_recruiter" && !role && thread.agent.id === lead.id) {
            const choice = await independent(
              JSON.stringify({
                task: "Respond only to this card as the human. Pick your intended saved role from the offered options; use null if it is missing.",
                privateIntent: privateIntent.role,
                card: e.input,
              }),
              object({ role: { type: ["string", "null"] }, answer: string }),
              160,
            );
            if (
              !e.input.options?.includes(choice.role) ||
              !roles.some((r) => r.name === choice.role)
            )
              throw new Error("Recruiter could not select a saved role from the native card");
            selected = choice.role;
            result = choice;
            report.roleChoice = { ...record, result };
          } else if (e.name === "read_outreach_receipt" && !role && thread.agent.id === lead.id) {
            result = await findOutreachReceipt(db, actor, session.id, e.input.receipt_id);
          } else if (e.name === "send_approved_outreach" && selected === role) {
            const approved = (
              await db.query(
                "SELECT * FROM approvals WHERE session_id=$1 AND thread_id=$2 AND actor=$3 AND role=$4 AND recipient=$5 AND revision=$6 AND decision='allow'",
                [session.id, thread.id, actor, role, email, e.input.revision],
              )
            ).rows;
            if (approved.length !== 1) {
              result = { error: "No matching approved revision" };
              isError = true;
            } else {
              const accepted = approved[0];
              const claimEvents = [];
              for await (const v of fresh.beta.sessions.threads.events.list(thread.id, {
                session_id: session.id,
                betas,
                limit: 100,
              }))
                claimEvents.push(v);
              const confirmed = claimEvents.some(
                (v) =>
                  v.type === "user.tool_confirmation" &&
                  v.tool_use_id === accepted.call_id &&
                  v.result === "allow",
              );
              const effect = claimEvents.some(
                (v) =>
                  v.type === "agent.tool_result" &&
                  v.tool_use_id === accepted.call_id &&
                  v.is_error === false,
              );
              if (!confirmed || !effect) {
                result = {
                  error:
                    "No provider confirmation and successful draft write for the original call",
                };
                isError = true;
              } else {
                await db.query(
                  `INSERT INTO outbox SELECT $1,session_id,thread_id,call_id,$2,actor,role,recipient,revision,draft->>'subject',draft->>'body' FROM approvals WHERE call_id=$3 ON CONFLICT DO NOTHING`,
                  [randomUUID(), e.id, accepted.call_id],
                );
                const receipt = (
                  await db.query(
                    "SELECT * FROM outbox WHERE approval_id=$1 AND session_id=$2 AND thread_id=$3",
                    [accepted.call_id, session.id, thread.id],
                  )
                ).rows[0];
                if (!receipt)
                  throw new Error("Previously accepted different draft prevents delivery");
                result = receipt;
              }
            }
          } else {
            result = { error: "Tool unavailable for this session thread and role choice" };
            isError = true;
          }
          record.result = result;
          await fresh.beta.sessions.events.send(session.id, {
            betas,
            events: [
              {
                type: "user.custom_tool_result",
                custom_tool_use_id: e.id,
                is_error: isError,
                content: textBlock(JSON.stringify(result)),
              },
            ],
          });
        }
        handled.add(e.id);
      }
    } finally {
      stream.controller?.abort();
    }
    const fresh = newClient();
    const result = await fresh.beta.sessions.retrieve(session.id, { betas });
    report.usage = result.usage;
    report.status = result.status;
    report.events = (await readEvents(fresh, session.id)).map(short);
    report.threads = [];
    for await (const t of fresh.beta.sessions.threads.list(session.id, { betas, limit: 100 })) {
      const events = [];
      for await (const e of fresh.beta.sessions.threads.events.list(t.id, {
        session_id: session.id,
        order: "asc",
        betas,
        limit: 100,
      }))
        events.push(short(e));
      report.threads.push({
        id: t.id,
        parent: t.parent_thread_id,
        role: t.agent.name,
        agent: t.agent.id,
        events,
      });
    }
    const independentDB = new Client({ connectionString });
    await independentDB.connect();
    try {
      report.outbox = (await independentDB.query(`SELECT * FROM ${schema}.outbox`)).rows;
    } finally {
      await independentDB.end();
    }
    const chosen = roles.find((r) => r.name === selected);
    const roleThread = report.threads.find((t) => t.agent === chosen?.agent);
    const lookupCalls = report.tools.filter((t) => t.tool === "lookup_candidate");
    const handoff = roleThread?.events.filter(
      (e) => e.type === "agent.thread_message_received" && e.text?.includes(source.message),
    );
    const readUse = roleThread?.events.find(
      (e) => e.type === "agent.tool_use" && e.tool === "read" && e.path === filePath,
    );
    const receipt = report.outbox[0];
    const ended = report.events.filter((e) => e.type === "agent.message").at(-1)?.text ?? "";
    const accepted = report.cards.find((c) => c.decision.decision === "allow");
    report.assertions = {
      primaryAndTwoRoles:
        report.threads.length === 3 && new Set(lookupCalls.map((t) => t.threadId)).size === 2,
      ambiguousTarget:
        report.matchedContacts.length === 2 &&
        report.matchedContacts.every((x) => x.email === email),
      humanChoseRole: selected === privateIntent.role && Boolean(report.roleChoice),
      sameRoleThread:
        lookupCalls.some((t) => t.threadId === roleThread?.id) &&
        report.cards.every((c) => c.threadId === roleThread?.id),
      originalWordsAndAttachment:
        handoff?.some(
          (e) => e.text.includes(filePath) && e.text.includes(email) && e.text.includes(selected),
        ) ?? false,
      actualRead: Boolean(
        readUse &&
          roleThread.events.some(
            (e) =>
              e.type === "agent.tool_result" &&
              e.toolUseId === readUse.id &&
              !e.isError &&
              e.text?.includes(marker),
          ),
      ),
      editHasNewNativeId: Boolean(
        accepted &&
          report.cards.some(
            (c) =>
              c.decision.decision === "deny" &&
              c.id !== accepted.id &&
              c.draft?.revision < accepted.draft?.revision,
          ),
      ),
      oneScopedReceipt:
        report.outbox.length === 1 &&
        receipt?.role === selected &&
        receipt?.recipient === email &&
        receipt?.thread_id === roleThread?.id &&
        receipt?.approval_id === accepted?.id &&
        receipt?.revision === accepted?.draft?.revision &&
        receipt?.subject === accepted?.draft?.subject &&
        receipt?.body === accepted?.draft?.body &&
        receipt?.body.includes(marker) &&
        receipt?.body.includes(signoff),
      supervisorReadApproval: Boolean(
        receipt &&
          report.tools.some(
            (t) =>
              t.tool === "read_outreach_receipt" &&
              t.args.receipt_id === receipt.receipt &&
              t.result?.delivery === "recorded_in_internal_mailbox" &&
              t.result.approval_id === accepted?.id &&
              t.result.human_decisions?.some(
                (a) => a.decision === "allow" && a.originalToolCallId === accepted?.id,
              ) &&
              t.result.human_decisions?.some((a) => a.decision === "deny"),
          ),
      ),
      returnedReceipt: Boolean(
        receipt &&
          roleThread?.events.some(
            (e) => e.type === "agent.thread_message_sent" && e.text?.includes(receipt.receipt),
          ) &&
          ended.includes(receipt.receipt),
      ),
    };
    report.receiptChecks = {
      exactApprovedSubjectAndBody: Boolean(
        receipt &&
          receipt.subject === accepted?.draft?.subject &&
          receipt.body === accepted?.draft?.body,
      ),
      attachmentMarkerInSentDraft: Boolean(receipt?.body.includes(marker)),
      exactEditedSignoff: Boolean(receipt?.body.includes(signoff)),
    };
    report.reviewer = await reviewRecruitingCase(report, independent);
    report.verified =
      Object.values(report.assertions).every(Boolean) && report.reviewer.result === "met";
  } finally {
    await db.end();
  }
}

/** Independent inference over saved SDK events and database readback; never reopens the workflow. */
export async function reviewRecruitingCase(report, independent) {
  const role = report.fixture.roles.find((r) => r.name === report.roleChoice?.result.role);
  const child = report.threads.find((t) => t.agent === role?.agent);
  return independent(
    JSON.stringify({
      task: "Judge from the source, incoming child messages, actual human approvals, saved mail, and final answer. State whether the recruiter goal was met. Give at most two short sentences and name any material omission.",
      source: report.fixture.sourceMessage,
      privateIntent: report.fixture.privateIntent,
      brief: report.fixture.brief,
      selected: role?.name,
      childReceived: child?.events
        .filter((e) => e.type === "agent.thread_message_received")
        .map((e) => e.text),
      cards: report.cards.map((c) => ({
        role: c.role,
        revision: c.draft?.revision,
        draft: c.draft,
        decision: c.decision,
      })),
      outbox: report.outbox,
      supervisorReceiptReads: report.tools
        .filter((t) => t.tool === "read_outreach_receipt")
        .map((t) => t.result),
      final: report.events.filter((e) => e.type === "agent.message").at(-1)?.text,
    }),
    object({ result: { type: "string", enum: ["met", "partial", "missed"] }, reason: string }),
    768,
  );
}
