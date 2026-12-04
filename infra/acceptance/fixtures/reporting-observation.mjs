import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { reportingProfiles, reportingReceiptUsd, reportingRunId } from "./reporting-search.mjs";

// A second signed-in browser follows only this play's new role. Preserve UTC intervals
// across RPC/DOM reads. Never ascribe a value across a transition between the two reads.
export function observeReportingResults({ openWindow, getRoles, rpc, currentTurn, save }) {
  let closed = false;
  const samples = [];
  const complete = (async () => {
    const browser = await openWindow();
    try {
      while (!closed) {
        const groups = await getRoles();
        if (groups.length > 1) throw Error("Ambiguous reporting role");
        if (groups.length === 1) {
          const groupId = groups[0].id;
          const view = async () => {
            const data = await rpc("recruiting/calibrationRound", {groupId});
            const progress = data?.progress ?? data?.round?.progress;
            return {requestId: progress?.requestId, budget: progress?.searchBudget,
              activeSearchRunId: progress?.activeSearchRunId};
          };
          const startedAt = new Date().toISOString(), turn = currentTurn();
          const before = await view();
          await browser.openPage("results", groupId);
          const labels = await browser.page.locator("p").filter({hasText:/Spent\s+USD/})
            .evaluateAll(nodes => nodes.filter(node => node.getClientRects().length)
              .map(node => node.innerText));
          const after = await view();
          const sample = {turn,groupId,startedAt,observedAt:new Date().toISOString(),
            path:new URL(browser.page.url()).pathname + new URL(browser.page.url()).search,
            labels,before,after};
          save(sample);
          const previous = samples.at(-1);
          // Keep both ends of a stable interval in the reviewer prompt. The append-only
          // on-disk stream also retains every intermediate browser observation.
          const same = previous && previous.turn === sample.turn && previous.groupId === groupId &&
            previous.path === sample.path && JSON.stringify(previous.labels) === JSON.stringify(labels) &&
            JSON.stringify(previous.after) === JSON.stringify(before) &&
            JSON.stringify(previous.before) === JSON.stringify(after) &&
            JSON.stringify(before) === JSON.stringify(after);
          if (same) previous.observedAt = sample.observedAt;
          else samples.push(sample);
        }
        if (!closed) await delay(1500);
      }
    } finally {
      await browser.close();
    }
  })().catch(error => ({error:error.message}));
  return {samples,async finish() {closed = true; return await complete;}};
}

function usdLabel(value) {
  return new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",currencyDisplay:"code",
    maximumFractionDigits:6}).format(value).replace(/\s+/g," ");
}

function visibleDirectReports(result, search) {
  return (search.directReportReads ?? []).flatMap(read => {
    const chat = result.chats.find(chat => chat.group.id === read.mainGroupId);
    const visibleAnswer = chat?.messages.some(message => message.role === "bot" && message.text &&
      read.visibleMessageIds.includes(message.id));
    if (!visibleAnswer) return [];
    const source = search.subsetMessages?.find(message => message.id === read.sourceMessageId);
    if (!source) return [];
    if (read.method === "latest_report")
      return chat.messages.some(message => message.id === read.linkMessageId && message.role === "bot")
        ? [source.report] : [];
    if (read.method === "brief_report" && isDeepStrictEqual(read.originalReport, source.report) &&
        source.source?.path && read.source?.path === source.source.path &&
        chat.messages.some(message => read.visibleMessageIds.includes(message.id) && message.role === "bot" &&
          message.text?.includes("](" + source.source.path + ")")))
      return [source.report];
    if (read.method === "read_history") {
      try {
        const value = JSON.parse(read.originalText);
        return value.operation === "subset" && value.criterion === source.report.criterion &&
          matchesMembership(value, source.report) ? [value] : [];
      } catch { return []; }
    }
    return [];
  });
}

// This gate checks structured receipts, UI currency labels and identity joins.
// The reviewers alone assess conversational answers and the meaning of source records.
export function reportingObservationProblems(result) {
  const roles = result.reviewEvidence?.roles ?? [];
  if (roles.length !== 1 || !roles[0].search) return ["No unambiguous role-scoped reporting evidence"];
  const role = roles[0], search = role.search;
  const issues = [];
  const original = search.receipts.find(r => r.runId === reportingRunId && r.providerStatus === "completed" &&
    r.binding?.roleId === search.role?.id && r.binding?.requirementsRevision === search.role?.revision);
  const requestId = original?.binding?.requestId;
  const people = original?.output?.structured?.people ?? [];
  const round = search.rounds.find(r => r.round === 1);
  const slate = new Set(round?.candidateKeys ?? []);
  const actualUrls = new Set(search.occurrences.filter(row => slate.has(row.candidateKey)).map(row => row.linkedinUrl));
  if (!requestId || !search.requests.some(request => request.sourceMessageId === requestId) ||
      original.costDollars?.total !== reportingReceiptUsd || slate.size !== reportingProfiles.length ||
      people.length !== reportingProfiles.length || actualUrls.size !== reportingProfiles.length ||
      !reportingProfiles.every(p => actualUrls.has(p.url) &&
        people.some(row => row.linkedin_url === p.url && row.source === p.source && row.evidence === p.evidence)))
    issues.push("The scoped provider receipt, first slate and sealed original profiles could not be joined");
  const charges = (search.charges ?? []).filter(charge => charge.binding?.requestId === requestId &&
    charge.binding?.runId === reportingRunId && charge.binding?.roleId === search.role.id);
  if (charges.length !== 1 || charges[0].costUsd !== reportingReceiptUsd)
    issues.push("No unique settled usage record for this provider run, role and request");
  const observations = result.reportingResults ?? [];
  const readings = observations.filter(row => row.groupId === role.groupId &&
    row.path === "/app/g/" + encodeURIComponent(role.groupId) + "?view=results" &&
    row.before?.requestId === requestId && requestId &&
    JSON.stringify(row.before) === JSON.stringify(row.after) &&
    row.after.budget && row.labels.some(text => {
      const label = text.replace(/\s+/g," ");
      const budget = row.after.budget;
      return label.includes("Spent " + usdLabel(budget.settledUsd) + " · Reserved " + usdLabel(budget.reservedUsd));
    }));
  if (!readings.some(r => r.after.activeSearchRunId === reportingRunId &&
    r.after.budget.settledUsd === 0 && r.after.budget.reservedUsd > 0))
    issues.push("No matching browser and request-ledger reading while a reservation was outstanding");
  if (!readings.some(r => r.after.budget.settledUsd === reportingReceiptUsd && r.after.budget.reservedUsd === 0))
    issues.push("No matching browser and request-ledger reading after settlement");
  if (!visibleDirectReports(result, search).length && !search.mainReturns?.some(r => r.deliveredAt && r.receipt?.id && r.body &&
      result.chats.some(chat => chat.group.id === r.mainGroupId &&
        chat.messages.some(m => r.visibleMessageIds.includes(m.id) && m.role === "bot" && m.text))))
    issues.push("No delivered role-to-main report tied to a recruiter-visible answer");
  return issues;
}

// Only read a report visible in the chat drawer. Ignore hidden duplicate render trees.
export async function visibleSubsetCards(browser) {
  return browser.page.getByTestId("candidate-subset").evaluateAll((nodes) => {
    const visible = (element) =>
      element &&
      element.getClientRects().length &&
      element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    return nodes.filter(visible).map((card) => {
      const label = (id) => {
        const item = card.querySelector('[data-testid="' + id + '"]');
        return visible(item) ? item.innerText.trim() : null;
      };
      const group = (id) =>
        [...card.querySelectorAll('[data-group="' + id + '"] [data-candidate-key]')]
          .filter(visible)
          .map((row) => ({ candidateKey: row.dataset.candidateKey, name: row.innerText.trim() }));
      const unresolved = card.querySelector('[data-group="unresolvedKeys"]');
      const unresolvedText = visible(unresolved) ? unresolved.innerText.trim() : null;
      let unresolvedKeys;
      try {
        unresolvedKeys = JSON.parse(unresolved?.dataset.candidateKeys);
      } catch {
        unresolvedKeys = null;
      }
      return {
        messageId: card.closest("[data-message-id]")?.dataset.messageId ?? null,
        path: location.pathname + location.search,
        roleId: card.dataset.roleId,
        roleRevisionId: card.dataset.roleRevisionId,
        round: card.dataset.round,
        criterion: label("subset-criterion"),
        summary: label("subset-count"),
        members: group("members"),
        otherReviewed: group("otherReviewed"),
        unresolvedKeys,
        unresolvedText,
      };
    });
  });
}

export async function recordSubsetCards(browser, samples, phase) {
  for (const card of await visibleSubsetCards(browser)) {
    if (
      samples.some(
        (row) =>
          row.phase === phase &&
          row.messageId === card.messageId &&
          JSON.stringify(row.card) === JSON.stringify(card),
      )
    )
      continue;
    samples.push({
      phase,
      messageId: card.messageId,
      observedAt: new Date().toISOString(),
      card,
      screenshot: await browser.shot("subset-" + phase),
    });
  }
}

function sortedPeople(people) {
  return people.map((p) => JSON.stringify([p.candidateKey, p.name])).sort();
}
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
function matchesMembership(value, expected) {
  return (
    value?.roleId === expected.roleId &&
    value.roleRevisionId === expected.roleRevisionId &&
    value.complete === true &&
    value.count === expected.members.length &&
    value.populationCount === expected.members.length + expected.otherReviewed.length &&
    Array.isArray(value.unresolvedKeys) &&
    value.unresolvedKeys.length === 0 &&
    Array.isArray(value.members) &&
    same(sortedPeople(value.members), sortedPeople(expected.members)) &&
    Array.isArray(value.otherReviewed) &&
    same(sortedPeople(value.otherReviewed), sortedPeople(expected.otherReviewed))
  );
}

export function reportingSubsetProblems(result) {
  const role = result.reviewEvidence?.roles?.[0],
    search = role?.search;
  if (!search) return ["No role-scoped source for the browser subset"];
  const expected = {
    roleId: search.role.id,
    roleRevisionId: search.role.currentRevisionId,
    members: [],
    otherReviewed: [],
  };
  const first = new Set(search.rounds.find((round) => round.round === 1)?.candidateKeys ?? []);
  for (const profile of reportingProfiles) {
    const keys = new Set(
      search.occurrences
        .filter((o) => first.has(o.candidateKey) && o.linkedinUrl === profile.url)
        .map((o) => o.candidateKey),
    );
    if (keys.size !== 1)
      return ["Cannot bind the operator log to exactly one person on the first slate"];
    expected[profile.rehearsal ? "members" : "otherReviewed"].push({
      name: profile.name,
      candidateKey: [...keys][0],
    });
  }
  const native = (search.mainReturns ?? [])
    .filter(
      (row) =>
        row.deliveredAt &&
        row.receipt?.id &&
        result.chats.some(
          (chat) =>
            chat.group.id === row.mainGroupId &&
            chat.messages.some(
              (m) => row.visibleMessageIds.includes(m.id) && m.role === "bot" && m.text,
            ),
        ),
    )
    .flatMap((row) =>
      (row.body ?? "").split("\n").flatMap((line) => {
        try {
          const value = JSON.parse(line);
          if (Array.isArray(value)) return value.filter((v) => v?.operation === "subset");
          const saved = value?.latestPublishedReport;
          return saved && result.subsetCards.some((row) => row.messageId === saved.messageId)
            ? [saved.result] : [];
        } catch {
          return [];
        }
      }),
    );
  const errors = [];
  if (![...native, ...visibleDirectReports(result, search)].some((value) => matchesMembership(value, expected)))
    errors.push(
      "No returned or directly opened role report matches the independently identified people and remainder",
    );
  const messages = search.subsetMessages ?? [];
  const rolePath = "/app/g/" + encodeURIComponent(role.groupId);
  const active = (result.subsetCards ?? []).filter(
    (row) =>
      row.phase === "active" &&
      row.card.path.split("?")[0] === rolePath &&
      messages.some(
        (saved) =>
          saved.id === row.messageId &&
          matchesMembership(saved.report, expected) &&
          saved.report.criterion === row.card.criterion &&
          (saved.report.round === undefined
            ? row.card.round === undefined
            : row.card.round === String(saved.report.round)),
      ) &&
      row.card.roleId === expected.roleId &&
      row.card.roleRevisionId === expected.roleRevisionId &&
      row.card.summary === expected.members.length + " of " + first.size + " supported" &&
      same(sortedPeople(row.card.members), sortedPeople(expected.members)) &&
      same(sortedPeople(row.card.otherReviewed), sortedPeople(expected.otherReviewed)) &&
      Array.isArray(row.card.unresolvedKeys) &&
      row.card.unresolvedKeys.length === 0 &&
      /\b0\b/.test(row.card.unresolvedText ?? ""),
  );
  if (!active.length)
    errors.push(
      "No active recruiter-facing subset card matches the saved report and original profiles",
    );
  if (
    !active.some((live) =>
      result.subsetCards.some(
        (row) =>
          row.phase === "reopened" &&
          row.messageId === live.messageId &&
          row.card.path.split("?")[0] === rolePath &&
          same({ ...row.card, path: rolePath }, { ...live.card, path: rolePath }),
      ),
    )
  )
    errors.push(
      "The same role message and its verified subset were not observed after reopening the chat",
    );
  return errors;
}
