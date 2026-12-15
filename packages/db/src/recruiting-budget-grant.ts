import type { RecruitingResearchToolInput } from "@rakazo/contracts";
import type { Prisma } from "./client.js";
import { appendEventInTransaction } from "./events.js";
import {
  createThreadMessageInTransaction,
  humanMessageInclude,
  isNativeHumanMessage,
  originalRecruiterMessageId,
  type SourceMessage,
} from "./messages.js";
import { readRecruitingSearchBudgets } from "./recruiting-request-budget.js";
import {
  continueRoleDiscovery,
  roleRequestProgress,
  setRoleSearchTarget,
} from "./recruiting-request-progress.js";
import { lockRecruitingSearchBudget } from "./recruiting-search-budget.js";
import { IsolationError } from "./scope.js";

type Grant = Extract<RecruitingResearchToolInput, { operation: "set_search_budget" }>;
type Proposal = Extract<RecruitingResearchToolInput, { operation: "propose_search_budget" }>;
type Scope = { userId: string; spaceId: string; roleId: string; threadId: string; botId: string };

function quotesText(blocks: Prisma.JsonValue, quote: string) {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (b) =>
        b &&
        typeof b === "object" &&
        "kind" in b &&
        b.kind === "text" &&
        typeof b.text === "string" &&
        b.text.includes(quote),
    )
  );
}

// Interpret language in the agent turn. Check the literal numeric witness when its
// notation is unambiguous and reject explicitly conflicting ISO currency codes.
const currencies = new Set(Intl.supportedValuesOf("currency"));
const foreignDollarSymbols = [...currencies]
  .filter((c) => c !== "USD")
  .map(
    (currency) =>
      new Intl.NumberFormat("en-US", { style: "currency", currency })
        .formatToParts(1)
        .find((p) => p.type === "currency")?.value,
  )
  .filter((s): s is string => !!s && s.length > 1 && s.includes("$"));
function conflictingCurrency(quote: string, expression: string) {
  const pos = quote.indexOf(expression);
  const left = quote.slice(0, pos),
    right = quote.slice(pos + expression.length);
  const adjacent = [
    left.match(/(?<![A-Za-z])([A-Za-z]{3})\s*\$?\s*$/)?.[1],
    right.match(/^\s*([A-Z]{3})(?![A-Za-z])/)?.[1],
  ];
  const explicit = expression.match(/(?<![A-Za-z])([A-Za-z]{3})\s*\$/)?.[1];
  return (
    [...adjacent, explicit].some(
      (v) => v && currencies.has(v.toUpperCase()) && v.toUpperCase() !== "USD",
    ) ||
    foreignDollarSymbols.some((s) => expression.includes(s) || left.trimEnd().endsWith(s)) ||
    /[€£¥₹₩]/u.test(expression) ||
    /[€£¥₹₩]\s*$/u.test(left)
  );
}
function literalAmountMatches(expression: string, amount: number) {
  const numbers = expression.normalize("NFKC").match(/[0-9]+(?:[.,][0-9]+)*/g);
  if (numbers?.length !== 1) return true;
  const raw = numbers[0]!;
  if (/^\d+$/.test(raw)) return Number(raw) === amount;
  const parts = raw.split(/[.,]/);
  if (parts.length === 2 && parts[1]!.length <= 2) return Number(parts.join(".")) === amount;
  const standard = Number(raw.replaceAll(",", "")),
    european = Number(raw.replaceAll(".", "").replace(",", "."));
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw) && standard === amount) return true;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(raw) && european === amount) return true;
  return parts.length === 2 && Number(parts.join(".")) === amount;
}

export async function proposeRecruitingSearchBudget(
  tx: Prisma.TransactionClient,
  scope: Scope,
  runId: string,
  effectId: string,
  input: Proposal,
) {
  const current = (await readRecruitingSearchBudgets(tx, scope, [scope.roleId])).get(scope.roleId);
  if (
    !current ||
    current.requestId !== input.requestId ||
    current.approvedTotalUsd !== input.previousTotalUsd ||
    input.totalUsd <=
      Math.max(current.approvedTotalUsd ?? 0, current.settledUsd + current.reservedUsd)
  )
    throw new Error(
      "Read the current request and committed spend before proposing a cumulative search budget.",
    );
  const marker = "{{totalCredits}}";
  if (input.question.split(marker).length !== 2)
    throw new Error(
      "Place the proposed cumulative amount in the question using {{totalCredits}} once.",
    );
  const prior = await tx.externalEffect.findFirst({
    where: {
      spaceId: scope.spaceId,
      kind: "recruiting_research",
      status: "completed",
      run: { userId: scope.userId, threadId: scope.threadId },
      request: { path: ["operation"], equals: "propose_search_budget" },
      result: { path: ["requestId"], equals: input.requestId },
    },
    select: { request: true, result: true },
    orderBy: { updatedAt: "desc" },
  });
  const terms = prior?.request as unknown as Proposal | undefined,
    receipt = prior?.result as { messageId?: string; budgetRoleId?: string } | undefined;
  if (
    terms?.totalUsd === input.totalUsd &&
    terms.previousTotalUsd === input.previousTotalUsd &&
    receipt?.budgetRoleId === scope.roleId &&
    receipt.messageId
  ) {
    const message = await tx.message.findFirst({
      where: { id: receipt.messageId, threadId: scope.threadId },
    });
    if (
      message &&
      !(await tx.message.findFirst({
        where: { threadId: scope.threadId, role: "user", seq: { gt: message.seq } },
        select: { id: true },
      }))
    ) {
      const result = {
        requestId: input.requestId,
        budgetRoleId: scope.roleId,
        messageId: message.id,
      };
      await tx.externalEffect.update({
        where: { id: effectId },
        data: { status: "completed", result },
      });
      return result;
    }
  }
  const pricing = await tx.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { usageCreditsPerUsd: true, usageGrossMargin: true },
  });
  const credits = input.totalUsd * (pricing?.usageCreditsPerUsd ?? 100) / (1 - (pricing?.usageGrossMargin ?? 0.5));
  const blocks = [
    { kind: "text" as const, text: input.question.replace(marker, String(Number(credits.toFixed(6)))) },
  ];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: scope.threadId,
    botId: scope.botId,
    runId,
    role: "bot",
    blocks,
    markUnread: true,
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: scope.spaceId,
    threadId: scope.threadId,
    botId: scope.botId,
    runId,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "bot", blocks },
  });
  const result = {
    requestId: input.requestId,
    budgetRoleId: scope.roleId,
    messageId: message.id,
    eventSeq: event.seq,
  };
  await tx.externalEffect.update({
    where: { id: effectId },
    data: { status: "completed", result },
  });
  return result;
}

/** An opening choice forwards both the request and the recruiter's later button press. Only
 * the native choice or the reviewed unchanged reply that opened this role may cite it. */
async function roleOpeningBudgetSource(
  tx: Prisma.TransactionClient,
  scope: Scope,
  source: SourceMessage,
  choice: SourceMessage,
  quote: string,
) {
  if (!quotesText(source.blocks, quote)) return null;
  const [original] = await tx.$queryRaw<{ id: string }[]>`
    WITH confirmed AS (
      SELECT owner."sourceMessageId" AS id FROM events e
      JOIN runs owner ON owner.id=e."runId" AND owner.id=${choice.runId}
        AND owner."threadId"=e."threadId" AND owner."spaceId"=e."spaceId" AND owner."userId"=${scope.userId}
      JOIN messages card ON card.id=e.payload->>'messageId' AND card."threadId"=owner."threadId" AND card."runId"=owner.id
      CROSS JOIN LATERAL (SELECT card.blocks->(e.payload->>'askIndex')::integer AS block) ask
      WHERE e."spaceId"=${scope.spaceId} AND e."threadId"=${choice.threadId} AND e.type='thread.choice'
        AND e.payload->>'answerMessageId'=${choice.id} AND e.payload->>'answeredByUserId'=${scope.userId}
        AND NOT EXISTS (SELECT 1 FROM events reviewed WHERE reviewed."threadId"=${scope.threadId}
          AND reviewed."spaceId"=${scope.spaceId} AND reviewed.type='thread.message.created'
          AND reviewed.payload->>'messageId'=${source.id} AND reviewed.payload ? 'confirmedOpening')
        AND ask.block->>'kind'='ask' AND ask.block->>'status'='answered'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(ask.block->'actions') a
                    WHERE a->>'id'=ask.block->>'answer'
                      AND a->>'label'=(SELECT m.blocks->0->>'text' FROM messages m WHERE m.id=${choice.id}))
      UNION
      SELECT e.payload#>>'{confirmedOpening,requestId}' FROM events e
      WHERE e."spaceId"=${scope.spaceId} AND e."threadId"=${scope.threadId} AND e.type='thread.message.created'
        AND e.payload->>'messageId'=${source.id} AND e.payload#>>'{confirmedOpening,answerId}'=${choice.id}
        AND e.payload#>'{confirmedOpening,originalTermsUnchanged}'='true'::jsonb
    )
    SELECT original.id FROM confirmed
    JOIN messages original ON original.id=confirmed.id AND original."threadId"=${choice.threadId}
    JOIN recruiting_role_revisions seed ON seed."roleId"=${scope.roleId} AND seed.revision=1
    WHERE seed."sourceRefs" @> jsonb_build_array(jsonb_build_object('kind','original_material',
        'anchor',jsonb_build_object('kind','message','messageId',original.id)))
      AND original.seq < ${choice.seq} AND NOT EXISTS (SELECT 1 FROM messages interrupted
        WHERE interrupted."threadId"=original."threadId" AND interrupted.role='user'
          AND interrupted.seq>original.seq AND interrupted.seq<${choice.seq})`;
  if (!original) return null;
  return tx.message.findFirst({
    where: { id: original.id, threadId: choice.threadId },
    include: humanMessageInclude,
  });
}

async function currentSearchSource(
  tx: Prisma.TransactionClient,
  scope: Scope,
  source: SourceMessage,
) {
  const forwarded = originalRecruiterMessageId(source.clientNonce);
  const current = forwarded
    ? await tx.message.findFirst({
        where: { id: forwarded, thread: { userId: scope.userId, spaceId: scope.spaceId } },
        include: humanMessageInclude,
      })
    : source;
  if (!current || !isNativeHumanMessage(current)) throw new IsolationError();
  await tx.$queryRaw`SELECT id FROM threads WHERE id=${current.threadId} FOR NO KEY UPDATE`;
  // A newer message the agent has already read does not hold the decision back: the SDK records
  // a message it took in as a user entry with that input's id, or, when it arrived during the
  // turn, as a queued_command attachment whose source_uuid is that id.
  const [newer] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM messages m
    WHERE m.role='user'
      AND ((m."threadId"=${current.threadId} AND m.seq>${current.seq})
        OR (m."threadId"=${source.threadId} AND m.seq>${source.seq}))
      AND NOT EXISTS (
        SELECT 1 FROM session_inputs i
        JOIN session_entries e ON e."sessionId"=i."sessionId" AND e.type='claude'
        WHERE i."messageId"=m.id
          AND ((e.body->>'type'='user' AND e.body->>'uuid'=i.id)
            OR (e.body->>'type'='attachment' AND e.body#>>'{attachment,source_uuid}'=i.id)))
    LIMIT 1`;
  if (newer)
    throw new IsolationError("Read the recruiter's newer message before changing the budget.");
  return current;
}

async function grantRecruitingSearchBudget(
  tx: Prisma.TransactionClient,
  scope: Scope,
  source: SourceMessage,
  effectId: string,
  input: Grant,
) {
  const current = await currentSearchSource(tx, scope, source);
  const human =
    current.id !== source.id &&
    !input.amountSourceMessageId &&
    !quotesText(current.blocks, input.authorizationQuote)
      ? await roleOpeningBudgetSource(tx, scope, source, current, input.authorizationQuote)
      : current;
  const request = await tx.recruitingSearchRequest.findFirst({
    where: { roleId: scope.roleId },
    orderBy: { sourceSeq: "desc" },
  });
  if (!request || request.sourceMessageId !== input.requestId || source.seq < request.sourceSeq)
    throw new IsolationError("The decision must cite the current search request.");
  if (!human || !isNativeHumanMessage(human) || !quotesText(human.blocks, input.authorizationQuote))
    throw new Error(
      "The quoted search ceiling does not appear in the authenticated recruiter input for this request. This call saved no change. Read those original words. If they requested a search without a spending limit, the searchTarget takes initialBudget: null. A model-session allowance, account balance or teammate's note is not a recruiter ceiling. If the recruiter did give a limit, use their exact quote and amount.",
    );
  await lockRecruitingSearchBudget(tx, scope.userId);
  const applied = await tx.externalEffect.findFirst({
    where: {
      spaceId: scope.spaceId,
      kind: "recruiting_research",
      status: "completed",
      run: { userId: scope.userId, spaceId: scope.spaceId },
      request: { path: ["operation"], equals: "set_search_budget" },
      result: { path: ["sourceMessageId"], equals: human.id },
    },
    select: { request: true, result: true },
  });
  if (applied) {
    const prior = applied.request as unknown as Grant;
    if (
      (applied.result as { budgetRoleId?: string })?.budgetRoleId !== scope.roleId ||
      prior.requestId !== input.requestId ||
      prior.totalUsd !== input.totalUsd
    )
      throw new IsolationError("This original decision has already been applied.");
    const result = await roleRequestProgress(tx, scope);
    await tx.externalEffect.update({
      where: { id: effectId },
      data: { status: "completed", result },
    });
    return result;
  }
  const budget = (await readRecruitingSearchBudgets(tx, scope, [scope.roleId])).get(scope.roleId);
  if (
    !budget ||
    budget.approvedTotalUsd !== input.previousTotalUsd ||
    (budget.approvedTotalUsd !== null && input.totalUsd <= budget.approvedTotalUsd) ||
    input.totalUsd + 1e-8 < budget.settledUsd + budget.reservedUsd
  )
    throw new Error(
      "The current search budget or committed spend changed. Read the current request before recording its cumulative ceiling.",
    );
  if (input.amountSourceMessageId) {
    const offer = await tx.message.findFirst({
      where: {
        threadId: human.threadId,
        seq: { lt: human.seq },
        ...(human.replyToMessageId ? { id: human.replyToMessageId } : {}),
      },
      orderBy: { seq: "desc" },
    });
    const registered =
      offer &&
      (await tx.externalEffect.findFirst({
        where: {
          spaceId: scope.spaceId,
          kind: "recruiting_research",
          status: "completed",
          run: { userId: scope.userId, threadId: offer.threadId },
          request: { path: ["operation"], equals: "propose_search_budget" },
          result: { path: ["messageId"], equals: offer.id },
        },
        select: { request: true, result: true },
      }));
    const terms = registered?.request as unknown as Proposal | undefined,
      result = registered?.result as { budgetRoleId?: string } | undefined;
    if (
      !offer ||
      offer.id !== input.amountSourceMessageId ||
      offer.role !== "bot" ||
      !offer.botId ||
      result?.budgetRoleId !== scope.roleId ||
      terms?.requestId !== input.requestId ||
      terms.totalUsd !== input.totalUsd ||
      terms.previousTotalUsd !== input.previousTotalUsd
    )
      throw new IsolationError(
        "The recruiter must be replying to the budget proposal for this request.",
      );
  } else {
    const { amountExpression: amount, amountUsd, change } = input;
    if (
      !amount ||
      amountUsd == null ||
      !change ||
      !input.authorizationQuote.includes(amount) ||
      (input.authorizationQuote === amount &&
        !/\p{N}/u.test(amount) &&
        !(
          input.currencyExpression &&
          input.currencyExpression !== amount &&
          amount.includes(input.currencyExpression)
        )) ||
      conflictingCurrency(input.authorizationQuote, amount) ||
      !literalAmountMatches(amount, amountUsd)
    )
      throw new Error(
        "Record the recruiter's original amount and currency in the decision on this request.",
      );
    const expected =
      change === "total"
        ? amountUsd
        : (budget.approvedTotalUsd ?? budget.settledUsd + budget.reservedUsd) + amountUsd;
    if (Math.abs(input.totalUsd - expected) > 1e-8)
      throw new Error(
        "The total must match the original decision, including any previously authorized amount.",
      );
  }
  const decision = {
    budgetRoleId: scope.roleId,
    requestId: input.requestId,
    sourceMessageId: human.id,
  };
  await tx.externalEffect.update({
    where: { id: effectId },
    data: { status: "completed", result: decision },
  });
  const progress = await roleRequestProgress(tx, scope);
  const result = { ...progress, ...decision };
  await tx.externalEffect.update({ where: { id: effectId }, data: { result } });
  await continueRoleDiscovery(tx, scope, `budget:${human.id}`, input.requestId, true);
  return result;
}

export async function budgetProposalRole(
  tx: Prisma.TransactionClient,
  actor: Pick<Scope, "userId" | "spaceId">,
  active: string | null,
  botId: string,
  input: Proposal,
) {
  if (active) {
    if (input.roleId && input.roleId !== active) throw new IsolationError();
    return active;
  }
  if (
    !input.roleId ||
    !(await tx.bot.findFirst({
      where: {
        id: botId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        spawnKey: `recruiting:${actor.userId}:main`,
      },
      select: { id: true },
    }))
  )
    throw new IsolationError();
  return input.roleId;
}

export async function applyRecruitingSearchInstruction(
  tx: Prisma.TransactionClient,
  scope: Scope,
  message: SourceMessage,
  effectId: string,
  input: Extract<
    RecruitingResearchToolInput,
    { operation: "set_search_budget" | "resume_search" | "set_search_target" }
  >,
) {
  if (!isNativeHumanMessage(message) || message.threadId !== scope.threadId)
    throw new IsolationError("This action requires the recruiter's own message for this role.");
  if (input.operation === "set_search_budget")
    return grantRecruitingSearchBudget(tx, scope, message, effectId, input);
  if (input.operation !== "set_search_target" || !input.initialBudget)
    await currentSearchSource(tx, scope, message);
  let progress = await setRoleSearchTarget(
    tx,
    scope,
    message,
    input.operation === "resume_search" ? { resume: true } : input,
  );
  if (input.operation === "set_search_target" && input.initialBudget) {
    if (!progress.requestId) throw new IsolationError();
    const terms = input.initialBudget;
    const grant: Grant = {
      operation: "set_search_budget",
      requestId: progress.requestId,
      currency: terms.currency,
      previousTotalUsd: null,
      totalUsd: terms.totalUsd,
      amountUsd: terms.totalUsd,
      change: "total",
      authorizationQuote: terms.authorizationQuote,
      amountExpression: terms.amountExpression,
      ...(terms.currencyExpression ? { currencyExpression: terms.currencyExpression } : {}),
    };
    const parent = await tx.externalEffect.findUniqueOrThrow({
      where: { id: effectId },
      select: { runId: true },
    });
    const child = await tx.externalEffect.create({
      data: {
        spaceId: scope.spaceId,
        runId: parent.runId,
        kind: "recruiting_research",
        status: "executing",
        idempotencyKey: "search-target-budget:" + effectId,
        request: grant,
      },
    });
    progress = await grantRecruitingSearchBudget(tx, scope, message, child.id, grant);
  }
  await tx.externalEffect.update({
    where: { id: effectId },
    data: { status: "completed", result: progress },
  });
  if (input.operation === "resume_search" && progress.limit) {
    progress = await roleRequestProgress(tx, scope);
    await tx.externalEffect.update({ where: { id: effectId }, data: { result: progress } });
  }
  if (progress.requestId && !(input.operation === "set_search_target" && input.initialBudget))
    await continueRoleDiscovery(tx, scope, `target:${message.id}`, progress.requestId);
  return progress;
}
