import { matchRecipient, type Person } from "@rakazo/adapters/modules/instantly-native-writes";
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
      "Send the role's email: who gets it, what they get (the first email and its follow-ups) and when, on one card the recruiter confirms once. people: the role's people to email (only the selected recipients are added on confirmation; people without an address are listed separately); emails: the first email and follow-ups to save before sending (leave out to send the saved ones); recipients: only these people get it now (defaults to people when given); send_at or send_now for timing. Nothing goes out before the recruiter confirms the card.",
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
      // Only the role's dry run may supply these fields to the card or a confirmed write.
      for (const key of ["add_people", "adding", "skippedMissingEmail", "missingEmailNames", "resend"])
        delete rest[key];
      const roleId = typeof rest.role_id === "string" ? rest.role_id : undefined;
      if (!object(own.properties)?.role_id) delete rest.role_id;
      const list = Array.isArray(people) ? people.map(object).filter((p) => p !== undefined) : [];
      // Missing selectors would otherwise mean every existing lead in the role.
      if (people !== undefined && (!tools.addPeople || !list.length))
        return { settled: { sent: false, recipientPreviewUnavailable: true } };
      if (Array.isArray(emails) && emails.length && tools.saveEmails)
        await runInternal(
          tools.saveEmails,
          { ...(roleId ? { role_id: roleId } : {}), steps: emails },
          stepCall(call, "emails"),
        );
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
        if (!Array.isArray(preview?.wouldAdd) || preview.noCampaign)
          return { settled: { sent: false, recipientPreviewUnavailable: true } };
        const skipped = new Set<string>(Array.isArray(preview.skippedMissingEmail) ? preview.skippedMissingEmail : []);
        if (skipped.size) {
          rest.skippedMissingEmail = [...skipped];
          rest.missingEmailNames = await missingNames(deps, roleId ?? call.scope.roleId, list, skipped);
        }
        const resolved = object(preview.resolvedEmails);
        const ready = list.flatMap((person) => {
          const key = person.candidate_key;
          if (typeof key !== "string" || skipped.has(key)) return [];
          const email = person.email || resolved?.[key];
          return typeof email === "string" ? [{ ...person, email }] : [];
        });
        if (!ready.length)
          return { settled: { sent: false, skippedMissingEmail: [...skipped], missingEmailNames: rest.missingEmailNames ?? [] } };
        const adding = preview.wouldAdd as Person[];
        const explicit = Array.isArray(rest.recipients) ? rest.recipients : undefined;
        const selected = new Set(explicit
          ? explicit.map((entry) => matchRecipient(adding, entry))
          : adding);
        const included = adding.filter((person) => selected.has(person));
        const byEmail = new Map(included.map((person) => [person.email.toLowerCase(), person]));
        const approved = ready.flatMap((person) => {
          const shown = byEmail.get(person.email.toLowerCase());
          if (!shown) return [];
          return [shown.emailType ? { ...person, email_type: shown.emailType } : person];
        });
        if (approved.length) {
          rest.add_people = { ...add, candidates: approved };
          rest.adding = included;
        }
        if (!explicit) rest.recipients = ready.map((person) => person.email);
      }
      return activate.prepareSend(rest, call);
    },

    // The confirmed card's people are added first, then the send goes out as the card showed.
    async dispatch(request, call, effectId) {
      const { add_people, adding: _adding, skippedMissingEmail: _keys, missingEmailNames: _names, ...send } = object(request) ?? {};
      const add = object(add_people);
      if (add && tools.addPeople) await runInternal(tools.addPeople, add, stepCall(call, "people"));
      return activate.dispatch(send as JsonValue, call, effectId);
    },
  };
}

/** Keep the total even where only a candidate key is known. Keys never serve as display names. */
async function missingNames(
  deps: ConnectorCatalogDeps,
  roleId: string | null | undefined,
  people: Record<string, unknown>[],
  skipped: Set<string>,
) {
  const saved = roleId
    ? await deps.prisma.recruitingCandidate.findMany({
        where: { roleId, candidateKey: { in: [...skipped] } },
        select: { candidateKey: true, contactName: true, occurrences: { select: { name: true } } },
      })
    : [];
  const names = new Map(saved.map((row) => [row.candidateKey, row.contactName ?? row.occurrences?.find((o) => o.name)?.name]));
  for (const person of people) {
    const key = person.candidate_key;
    if (typeof key !== "string" || !skipped.has(key) || names.get(key)) continue;
    names.set(key, [person.first_name, person.last_name].filter(Boolean).join(" "));
  }
  return [...skipped].flatMap((key) => names.get(key) || []);
}
