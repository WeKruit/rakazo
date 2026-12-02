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
  if (!search.mainReturns?.some(r => r.deliveredAt && r.receipt?.id && r.body &&
      result.chats.some(chat => chat.group.id === r.mainGroupId &&
        chat.messages.some(m => r.visibleMessageIds.includes(m.id) && m.role === "bot" && m.text))))
    issues.push("No delivered role-to-main report tied to a recruiter-visible answer");
  return issues;
}
