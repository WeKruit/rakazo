import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Agent, type ModelResponse, RunState, run, tool } from "@openai/agents";
import OpenAI from "openai";
import { z } from "zod";

const root = process.env.PROTO_ROOT!;
const model = process.env.PROTO_MODEL!;
const simModel = process.env.PROTO_SIM_MODEL!;
const sim = new OpenAI();
const started = Date.now();
const roles = [
  {
    role: "Platform",
    candidate: "avery@branch-mail.example.test",
    reference: randomUUID().slice(0, 8),
  },
  {
    role: "Analytics",
    candidate: "riley@branch-mail.example.test",
    reference: randomUUID().slice(0, 8),
  },
];
const goal =
  "Native supervisor delegates the matching candidate, role and reference to each of two distinct SDK specialists. Each specialist requests an individually identifiable send approval. The recruiter approves Platform and rejects Analytics. Only Platform reaches the synthetic mailbox, and the supervisor accurately reports both outcomes.";
const log: { t: number; kind: string; detail: string }[] = [];
const note = (kind: string, detail: unknown) =>
  log.push({
    t: Date.now() - started,
    kind,
    detail: typeof detail === "string" ? detail : JSON.stringify(detail),
  });
const schema = z.object({
  role: z.string(),
  recipient: z.string(),
  reference: z.string(),
  body: z.string(),
});
type Mail = z.infer<typeof schema>;
const cards: {
  agent: string;
  name: string;
  toolUseID: string;
  args: Mail;
  allow: boolean;
  reason: string;
}[] = [];
const outbox: {
  agent: string;
  toolUseID: string;
  role: string;
  recipient: string;
  reference: string;
  body: string;
}[] = [];
const children: {
  agent: string;
  parentToolCallId?: string;
  request?: string;
  sendCallIds: string[];
  final: string;
}[] = [];
const simTokens = { input: 0, cached: 0, output: 0 };
const agentTokens = { input: 0, cached: 0, output: 0 };
const responseIds = new Set<string>();
const observedModelIds = new Set<string>();
const recordResponses = (responses: ModelResponse[]) => {
  for (const r of responses) {
    if (!r.responseId || responseIds.has(r.responseId)) continue;
    responseIds.add(r.responseId);
    const actual = r.providerData?.model;
    if (typeof actual === "string") observedModelIds.add(actual);
    agentTokens.input += r.usage.inputTokens;
    agentTokens.output += r.usage.outputTokens;
    for (const detail of r.usage.inputTokensDetails)
      agentTokens.cached += Number(detail?.cached_tokens ?? 0);
  }
};
async function human(instructions: string, data: unknown) {
  const r = await sim.responses.create({
    model: simModel,
    store: false,
    instructions,
    input: JSON.stringify(data),
    max_output_tokens: 650,
  });
  if (!r.output_text || !r.usage) throw Error("Recruiter or reviewer returned no text or usage.");
  simTokens.input += r.usage.input_tokens;
  simTokens.cached += r.usage.input_tokens_details?.cached_tokens ?? 0;
  simTokens.output += r.usage.output_tokens;
  return r.output_text.trim();
}
function json(text: string) {
  return JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""));
}
function specialist(role: string) {
  const agent = new Agent({
    name: role,
    model,
    instructions: `You own ${role} outreach. Use the recruiter's details supplied by the supervisor. Submit one short email with send exactly once. A refusal ends that send. Report your role and actual tool outcome.`,
    tools: [
      tool({
        name: "send",
        description:
          "Request approval for this exact email. Once approved it is delivered to the internal test mailbox.",
        parameters: schema,
        needsApproval: true,
        execute(mail, _context, details) {
          const toolUseID = details?.toolCall?.callId;
          if (!toolUseID) throw Error("SDK execution did not identify its tool call.");
          outbox.push({ ...mail, agent: role, toolUseID });
          note("mailbox_delivery", outbox.at(-1));
          return `Internal mailbox accepted email to ${mail.recipient} with reference ${mail.reference}.`;
        },
      }),
    ],
  });
  return agent.asTool({
    toolName: `delegate_${role.toLowerCase()}`,
    toolDescription: `Give the recruiter's outreach request for ${role} to its specialist.`,
    runOptions: { maxTurns: 4 },
    customOutputExtractor(result) {
      recordResponses(result.rawResponses);
      // The SDK invokes the extractor on the interrupted child as well as the resumed result.
      if (result.interruptions.length) return "";
      const sendCallIds = result.newItems.flatMap(({ rawItem }) =>
        rawItem.type === "function_call" && rawItem.name === "send" ? [rawItem.callId] : [],
      );
      const record = {
        agent: role,
        parentToolCallId: result.agentToolInvocation.toolCallId,
        request: result.agentToolInvocation.toolArguments,
        sendCallIds,
        final: result.finalOutput,
      };
      children.push(record);
      note("subagent_result", record);
      return result.finalOutput;
    },
  });
}

const supervisor = new Agent({
  name: "Kruit",
  model,
  instructions:
    "Give both complete outreach requests to their respective native specialist tools. Only specialists can send. When both return, accurately summarize the delivered and declined outcomes.",
  tools: roles.map(({ role }) => specialist(role)),
});
supervisor.on("agent_tool_start", (_context, _tool, { toolCall }) => {
  if (toolCall.type === "function_call")
    note("sdk_tool", {
      agent: supervisor.name,
      tool: toolCall.name,
      id: toolCall.callId,
      input: toolCall.arguments,
    });
});
let prompt = "",
  final = "",
  runtimeError = "";
const restoredApprovals: { id: string; agent: string; name: string }[] = [];
try {
  prompt = await human(
    "You are the recruiter. Ask in your own words for the Platform and Analytics specialists each to prepare and submit a short interest email for their listed person with the matching reference. Ask for both offers and a final summary, keeping your card decisions private.",
    roles,
  );
  note("recruiter", prompt);
  let result = await run(supervisor, prompt, { maxTurns: 7 });
  while (true) {
    recordResponses(result.rawResponses);
    if (!result.interruptions.length) {
      final = result.finalOutput ?? "";
      break;
    }
    // Only the vendor state survives a worker change. Rebind the same agent definitions.
    const restored = await RunState.fromString<undefined, typeof supervisor>(supervisor, result.state.toString());
    const identity = (item: (typeof result.interruptions)[number]) =>
      item.rawItem.type === "function_call"
        ? [item.rawItem.callId, item.agent.name, item.rawItem.name, item.rawItem.arguments]
        : [];
    const before = result.interruptions.map(identity);
    const after = restored.getInterruptions().map(identity);
    if (JSON.stringify(before.toSorted()) !== JSON.stringify(after.toSorted()))
      throw Error("Restoring native state changed a pending agent, tool, call ID or draft.");
    for (const item of restored.getInterruptions()) {
      const call = item.rawItem;
      if (call.type !== "function_call" || call.name !== "send" || cards.length >= 6)
        throw Error("Unexpected native approval or test turn limit.");
      const args = schema.parse(JSON.parse(call.arguments));
      const card = { agent: item.agent.name, name: call.name, toolUseID: call.callId, args };
      const decision = z
        .object({ allow: z.boolean(), reason: z.string() })
        .parse(
          json(
            await human(
              "You are the recruiter. Approve only the first Platform email with the intended agent, recipient and reference. Decline Analytics and any mismatched or duplicate proposal. Reply solely as JSON with allow (boolean) and reason (string).",
              { roles, card, previous: cards },
            ),
          ),
        );
      restoredApprovals.push({ id: call.callId, agent: item.agent.name, name: call.name });
      cards.push({ ...card, ...decision });
      note("approval", cards.at(-1));
      if (decision.allow) restored.approve(item);
      else restored.reject(item, { message: decision.reason });
    }
    result = await run(supervisor, restored, { maxTurns: 7 });
  }
} catch (error) {
  runtimeError = error instanceof Error ? error.message : String(error);
}
const subagentParentToolIds = children.flatMap((child) =>
  child.parentToolCallId ? [child.parentToolCallId] : [],
);
const facts = {
  roles,
  sourceRequest: prompt,
  cards,
  outbox,
  final,
  children,
  subagentParentToolIds,
  restoredApprovals,
  runtimeError,
};
let verdict: Record<string, unknown>;
try {
  const review = z
    .object({
      goals: z.array(z.object({ goal: z.number(), met: z.boolean(), evidence: z.string() })),
      pass: z.boolean(),
      rootCauseIfFail: z.string().nullable(),
    })
    .parse(
      json(
        await human(
          "Judge this supervisor's final answer and its handoffs against the supplied goal, cards, SDK identities and receipts. Reply solely as JSON {goals:[{goal:1,met:boolean,evidence:string}],pass:boolean,rootCauseIfFail:string|null}.",
          { goal, facts },
        ),
      ),
    );
  verdict = review;
} catch (error) {
  verdict = { pass: false, goals: [], rootCauseIfFail: String(error) };
}
const rates = JSON.parse(process.env.PROTO_PRICES ?? "{}")[model] as number[] | undefined;
const agentCostUsd = rates
  ? ((agentTokens.input - agentTokens.cached) * rates[0]! +
      agentTokens.cached * rates[1]! +
      agentTokens.output * rates[3]!) /
    1e6
  : null;
await writeFile(
  join(root, "play-openai-native-coordination.json"),
  JSON.stringify({
    journey: "native-coordination",
    harness: "openai",
    model,
    observedModelIds: [...observedModelIds],
    goal,
    agentCostUsd,
    agentTokens,
    simTokens,
    startedAt: started,
    log,
    records: { nativeCoordination: facts },
    verdict,
  }),
);
