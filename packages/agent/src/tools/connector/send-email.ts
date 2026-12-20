import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { SendToolDefinition, ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { parametersFor } from "../../../tools/_kit/parameters.js";
import type { ConnectorCatalogDeps } from "./catalog.js";

// One send tool for a role's email (user 12-20: "发邮件也是一个统一的流程"): who gets it (any set
// of the role's people), what they get (the first email and the follow-ups) and when, in one call
// and one card the recruiter confirms once. The call does in order what the three mail tools do
// one by one (save the emails, add the people, show the send card); each step is the existing
// tool through its own effect, so a repeat of the call never adds or saves twice. Composite tool
// over existing operations, as Claude Code tools compose one task from several provider calls
// (https://code.claude.com/docs/en/agent-sdk/custom-tools). Adding the people is part of what the
// card asks for, so it runs only once the recruiter confirms, as a tool waiting for permission
// does nothing until it is allowed (https://code.claude.com/docs/en/agent-sdk/permissions): the
// card shows them from a dry run, and a cancelled card leaves the role's sending and shortlist as
// they were (stage f2551dea: a cancelled card's eleven stayed in the sending and the shortlist).

type RunInternal = (
  tool: ConnectorTool,
  args: Record<string, unknown>,
  call: ToolCall,
) => Promise<ToolOutput>;

/** A tool call that changes nothing (a dry run), returning its structured result. */
type ReadStep = (
  tool: ConnectorTool,
  args: Record<string, unknown>,
  call: ToolCall,
) => Promise<Record<string, unknown> | undefined>;

const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const schemaProperty = (tool: ConnectorTool, key: string) =>
  object(object(tool.inputSchema)?.properties)?.[key];

/** A step's own invocation, so each recorded step keeps its own effect key. */
const stepCall = (call: ToolCall, step: string): ToolCall => ({
  ...call,
  invocationId: `${call.invocationId}:${step}`,
});

export function sendEmailDefinition(
  deps: ConnectorCatalogDeps,
  activate: SendToolDefinition,
  tools: { activate: ConnectorTool; saveEmails?: ConnectorTool; addPeople?: ConnectorTool },
  runInternal: RunInternal,
  readStep: ReadStep,
): SendToolDefinition {
  const own = (parametersFor(tools.activate) ?? {}) as unknown as Record<string, unknown>;
  const steps = tools.saveEmails && schemaProperty(tools.saveEmails, "steps");
  const candidates = tools.addPeople && schemaProperty(tools.addPeople, "candidates");
  return {
    ...activate,
    description:
      "Send the role's email: who gets it, what they get (the first email and its follow-ups) and when, on one card the recruiter confirms once. people: any of the role's people to email (added to the role's sending when the recruiter confirms the card); emails: the first email and follow-ups to save before sending (leave out to send the saved ones); recipients: only these people get it now (defaults to people when given); send_at or send_now for timing. Nothing goes out before the recruiter confirms the card.",
    parameters: {
      ...own,
      properties: {
        ...(object(own.properties) ?? {}),
        ...(candidates ? { people: { ...object(candidates), description: "The role's people to email; each one's candidate_key, and email when known." } } : {}),
        ...(steps ? { emails: { ...object(steps), description: "The first email and follow-ups (subject, body, delay_days), saved for the role before the card." } } : {}),
      },
    } as SendToolDefinition["parameters"],

    async prepareSend(args, call) {
      const { people, emails, also_contacted_by_other_roles, ...rest } = args as Record<string, unknown>;
      const roleId = typeof rest.role_id === "string" ? rest.role_id : undefined;
      if (!object(own.properties)?.role_id) delete rest.role_id;
      if (Array.isArray(emails) && emails.length && tools.saveEmails)
        await runInternal(
          tools.saveEmails,
          { ...(roleId ? { role_id: roleId } : {}), steps: emails },
          stepCall(call, "emails"),
        );
      const list = Array.isArray(people) ? people.map(object).filter((p) => p !== undefined) : [];
      if (list.length && tools.addPeople) {
        const add = {
          ...(roleId ? { role_id: roleId } : {}),
          candidates: list,
          // The recruiter asked to email these people for this role too.
          ...(also_contacted_by_other_roles === true
            ? { also_contacted_by_other_roles: list.flatMap((p) => (typeof p.candidate_key === "string" ? [p.candidate_key] : [])) }
            : {}),
        };
        const preview = await readStep(tools.addPeople, { ...add, dry_run: true }, stepCall(call, "people-preview"));
        rest.add_people = add;
        rest.adding = Array.isArray(preview?.wouldAdd) ? preview.wouldAdd : [];
        if (!Array.isArray(rest.recipients) || !rest.recipients.length)
          rest.recipients = await recipientsOf(deps, roleId ?? call.scope.roleId ?? undefined, list);
      }
      return activate.prepareSend(rest, call);
    },

    // The confirmed card's people are added first, then the send goes out as the card showed.
    async dispatch(request, call, effectId) {
      const { add_people, adding, ...send } = object(request) ?? {};
      const add = object(add_people);
      if (add && tools.addPeople) await runInternal(tools.addPeople, add, stepCall(call, "people"));
      return activate.dispatch(add || adding ? (send as JsonValue) : request, call, effectId);
    },
  };
}

/** Each person as the send matches them: their email, else the saved contact, else their name. */
async function recipientsOf(
  deps: ConnectorCatalogDeps,
  roleId: string | undefined,
  people: Record<string, unknown>[],
): Promise<string[]> {
  const keys = people.flatMap((p) => (typeof p.candidate_key === "string" ? [p.candidate_key] : []));
  const saved =
    roleId && keys.length
      ? await deps.prisma.recruitingCandidate.findMany({
          where: { roleId, candidateKey: { in: keys } },
          select: { candidateKey: true, contactEmail: true, contactName: true },
        })
      : [];
  const byKey = new Map(saved.map((row) => [row.candidateKey, row]));
  return people.flatMap((p) => {
    const row = typeof p.candidate_key === "string" ? byKey.get(p.candidate_key) : undefined;
    const name = [p.first_name, p.last_name].filter((part) => typeof part === "string" && part).join(" ");
    const value =
      (typeof p.email === "string" && p.email) || row?.contactEmail || name || row?.contactName || "";
    return value ? [value] : [];
  });
}
