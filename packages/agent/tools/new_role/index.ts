import { RECRUITING_CALIBRATION_ROUND_SIZE, RECRUITING_SEARCH_TARGET_MAX } from "@rakazo/contracts";
import { z } from "zod";

const nonblank = z.string().min(1).regex(/\S/);
export const priorMaterialMessageIds = z.array(nonblank).min(1).describe(
  "Earlier recruiterMessageIds needed for this request, including the original material and all relevant corrections. Only these selected messages and the current request reach the role. Omit unrelated messages. Use read_history for older IDs.",
).optional();
const input = z.strictObject({
  priorMaterialMessageIds,
  materialRef: nonblank.describe("Omit for inline text, even for several roles in one message. To distinguish linked or attached briefs, use the exact supplied URL, artifactId or unique filename.").optional(),
  originalTermsUnchanged: z.boolean().describe("Only when the recruiter's message answers your question about opening this role from their earlier brief: true when the answer keeps the brief's spending instructions unchanged, false when it changes, withdraws or leaves them unclear. Omit for a self-contained request.").optional(),
  title: nonblank.describe("Use the recruiter's chosen name when supplied. Otherwise read the brief and use its actual position title. The upload filename only identifies the document."),
  client: z.string().trim().min(1).max(60).nullable().describe("The hiring company named by the recruiter or brief, used to file the role under its client. Use null if unknown or ambiguous."),
  clientUrl: z.httpUrl().describe("Exact website or LinkedIn company page the recruiter supplied for this hiring client. Omit when absent or uncertain. Job links and reference employers do not identify the client.").optional(),
  recruiterMessageId: nonblank.describe("The recruiter message requesting this role when multiple requests are active.").optional(),
  peopleWanted: z.int().min(1).max(RECRUITING_SEARCH_TARGET_MAX).describe("Number of people the recruiter explicitly wants found. Omit when unstated or search is on hold.").optional(),
  notYet: z.strictObject({
    quote: nonblank.describe("Quote the recruiter's search hold or the limited purpose of a manual workspace verbatim. Opening or saving a hiring brief alone is not a hold."),
    roleOnly: z.boolean().describe("true when the opened role is the whole request: the role gets no assignment. false when the role has anything else to save, note or do: it gets the request, without a search."),
  }).describe("Omitting this records a sourcing target. Supply it when search is deferred or the role is solely for other work such as a private mail test.").optional(),
});

export const newRole = {
  definition: {
    name: "new_role",
    description: "Open the role for a clear new hiring assignment, an explicit opening request or the recruiter's agreement. A request for candidates authorizes the hiring assignment even when only its attached job description names the employer or position. Read the hiring company from the same brief or attachment as the position. Pass it as client even for a new client, a confidential search or a recruiter-chosen title without a company. The returned client confirms the filing. A null client leaves the role unfiled and does not block work. Identify the position from the file and use its existing role when it has one; recruiting_candidates operation roles with query (the job link, or the title) finds it. For an ambiguous role, use the most likely existing one and say which; an attached job description with no other instruction is a request to open its role. Unless notYet.roleOnly is true, this delivers the original request to the role. Use SendMessage only if assignmentDispatched is explicitly false.",
    inputSchema: { ...z.toJSONSchema(input, { io: "input" }), type: "object" as const },
  },

  async prepare<Source extends { messageId: string }, Run extends {
    signal: AbortSignal;
    openingBrief(source: Source): Promise<string | undefined>;
  }>(
    raw: unknown,
    source: (id?: string) => Source | undefined,
    active: () => Promise<Run>,
    withMaterial: (run: Run, current: Source, earlier?: string[]) => Promise<Source>,
  ) {
    const parsed = input.safeParse(raw);
    if (!parsed.success) return z.prettifyError(parsed.error);
    const args = parsed.data;
    const original = source(args.recruiterMessageId);
    if (!original) return "This role operation needs the original recruiter request.";
    const run = await active();
    let material: Source;
    try {
      material = await withMaterial(run, original, args.priorMaterialMessageIds);
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid material message ID.";
    }
    const brief = args.originalTermsUnchanged === undefined ? undefined : await run.openingBrief(original);
    if (args.originalTermsUnchanged !== undefined && !brief)
      return "originalTermsUnchanged applies only to an answer to your question about opening a role; this recruiter message answers none.";
    const request = {
      ...material,
      ...(brief ? { originalRequestId: brief, confirmedOriginalTerms: args.originalTermsUnchanged } : {}),
      ...(args.clientUrl !== undefined ? { clientUrl: args.clientUrl } : {}),
      ...(args.materialRef !== undefined ? { materialRef: args.materialRef } : {}),
    };
    run.signal.throwIfAborted();
    return {
      args,
      run,
      needsAssignment: (role: { search: unknown }) => !args.notYet?.roleOnly || role.search !== null,
      invoke(open: (title: string, source: typeof request, client: string | undefined,
        search: { peopleWanted: number; notYetQuote?: string }) => Promise<unknown>) {
        run.signal.throwIfAborted();
        return open(args.title, request, args.client ?? undefined, {
          peopleWanted: args.peopleWanted ?? RECRUITING_CALIBRATION_ROUND_SIZE,
          ...(args.notYet ? { notYetQuote: args.notYet.quote } : {}),
        });
      },
    };
  },
};
