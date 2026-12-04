import assert from "node:assert/strict";
import test from "node:test";
import { reportingObservationProblems, reportingSubsetProblems } from "./reporting-observation.mjs";
import { reportingProfiles, reportingReceiptUsd, reportingRunId, syntheticSearchTransport } from "./reporting-search.mjs";

async function fixture() {
  let clock = 0;
  const fetch = syntheticSearchTransport(() => { throw Error("Unexpected upstream access"); }, () => clock);
  const endpoint = "https://api.exa.ai/agent/runs";
  const create = await fetch(endpoint, {method:"POST",body:JSON.stringify({
    outputSchema:{properties:{people:{maxItems:10}}},
    query:'Explicit hard requirements for the individual judgments: [{"id":"k","statement":"Kubernetes maintenance"}]',
  })});
  assert.equal(create.status,200);
  const pending = await create.json();
  assert.equal(pending.status,"running");
  assert.equal(pending.costDollars.total,0);
  assert.equal(pending.output,null);
  clock += 120_001;
  const final = await (await fetch(endpoint + "/" + pending.id)).json();
  assert.equal(final.costDollars.total, reportingReceiptUsd);
  assert.equal(final.output.structured.people.filter(p => p.evidence.includes("restore rehearsal")).length,6);
  return final;
}
function evidence(final) {
  const key = person => "key-" + person.name;
  const requestId = "request";
  const snapshot = (settledUsd,reservedUsd) => ({requestId,
    activeSearchRunId: reservedUsd ? reportingRunId : null, budget:{settledUsd,reservedUsd}});
  const browser = (state,label) => ({groupId:"role-one",path:"/app/g/role-one?view=results",
    labels:[label],before:state,after:state});
  return {chats:[{group:{id:"main"},messages:[{id:"answer",role:"bot",text:"reply"}]}],
    reportingResults:[
      browser(snapshot(0,0.10),"Spent USD 0.00 · Reserved USD 0.10"),
      browser(snapshot(0.037,0),"Spent USD 0.037 · Reserved USD 0.00"),
    ],
    reviewEvidence:{roles:[{groupId:"role-one",search:{
      role:{id:"one",revision:2}, requests:[{sourceMessageId:requestId}],
      receipts:[{runId:final.id,providerStatus:final.status,costDollars:final.costDollars,
        binding:{roleId:"one",requirementsRevision:2,requestId},output:final.output}],
      charges:[{binding:{requestId,runId:reportingRunId,roleId:"one"},costUsd:reportingReceiptUsd}],
      rounds:[{round:1,candidateKeys:reportingProfiles.map(key)}],
      occurrences:reportingProfiles.map(p => ({candidateKey:key(p),linkedinUrl:p.url})),
      mainReturns:[{receipt:{id:"peer"},body:"report",deliveredAt:"then",mainGroupId:"main",visibleMessageIds:["answer"]}],
    }}]}};
}

test("scoped supplier, dated UI, first slate and linked native return can all be observed", async () => {
  assert.deepEqual(reportingObservationProblems(evidence(await fixture())), []);
});
test("a later correct total cannot replace a wrong pending label, different role or omitted person", async () => {
  const record = evidence(await fixture());
  record.reportingResults[0].labels = ["Spent USD 0.10 · Reserved USD 0.00"];
  const search = record.reviewEvidence.roles[0].search;
  search.receipts[0].binding.roleId = "other";
  search.rounds[0].candidateKeys[2] = search.rounds[0].candidateKeys[0];
  search.mainReturns[0].visibleMessageIds = ["unrelated"];
  const errors = reportingObservationProblems(record);
  assert.ok(errors.some(s => s.includes("slate")));
  assert.ok(errors.some(s => s.includes("outstanding")));
  assert.ok(errors.some(s => s.includes("role-to-main")));
});

test("the active and reopened report must have the original names, IDs and counts in the same message", async () => {
  const record = evidence(await fixture());
  const search = record.reviewEvidence.roles[0].search;
  search.role.currentRevisionId = "rev";
  const person = (p) => ({ name: p.name, candidateKey: "key-" + p.name });
  const members = reportingProfiles.filter((p) => p.rehearsal).map(person);
  const otherReviewed = reportingProfiles.filter((p) => !p.rehearsal).map(person);
  const report = {
    operation: "subset",
    roleId: "one",
    roleRevisionId: "rev",
    round: 1,
    criterion: "restore rehearsal",
    complete: true,
    count: members.length,
    populationCount: 10,
    unresolvedKeys: [],
    members,
    otherReviewed,
  };
  search.mainReturns[0].body =
    "Role's own text.\n\n" + JSON.stringify([report]) + "\n\nSource ledger";
  search.subsetMessages = [{ id: "visible-card", report }];
  const card = {
    messageId: "visible-card",
    path: "/app/g/role-one",
    roleId: "one",
    roleRevisionId: "rev",
    round: "1",
    criterion: report.criterion,
    summary: "6 of 10 supported",
    members,
    otherReviewed,
    unresolvedKeys: [],
    unresolvedText: "Unresolved: 0",
  };
  record.subsetCards = ["active", "reopened"].map((phase) => ({
    phase,
    messageId: card.messageId,
    card: structuredClone(card),
  }));
  assert.deepEqual(reportingSubsetProblems(record), []);
  search.mainReturns[0].body = JSON.stringify({ latestPublishedReport: { messageId: "other-message", result: report } });
  assert.equal(reportingSubsetProblems(record).length, 1);
  search.mainReturns[0].body = JSON.stringify({ latestPublishedReport: { messageId: card.messageId, result: report } });
  assert.deepEqual(reportingSubsetProblems(record), []);
  const returned = search.mainReturns;
  search.mainReturns = [];
  const read = {method:"latest_report",mainGroupId:"main",visibleMessageIds:["answer"],linkMessageId:"opened",sourceMessageId:card.messageId};
  search.directReportReads = [read];
  assert.equal(reportingSubsetProblems(record).length, 1);
  record.chats[0].messages.push({id:"opened",role:"bot",text:"Open report"});
  assert.deepEqual(reportingSubsetProblems(record), []);
  assert.deepEqual(reportingObservationProblems(record), []);
  search.directReportReads = [{...read, method:"list",originalText:JSON.stringify(report)}];
  assert.equal(reportingSubsetProblems(record).length, 1);
  const source = { surface:"role_chat", path:"/app/g/role?m=visible-card" };
  search.subsetMessages[0].source = source;
  search.directReportReads = [{...read, method:"brief_report", source, originalReport:report}];
  assert.equal(reportingSubsetProblems(record).length, 1);
  record.chats[0].messages[0].text = "See [the original](" + source.path + ")";
  assert.deepEqual(reportingSubsetProblems(record), []);
  search.directReportReads[0].originalReport = {...report, roleRevisionId:"other"};
  assert.equal(reportingSubsetProblems(record).length, 1);
  search.directReportReads = [{...read,method:"read_history",originalText:JSON.stringify(report)}];
  assert.deepEqual(reportingSubsetProblems(record), []);
  search.directReportReads[0].sourceMessageId = "foreign-message";
  assert.equal(reportingSubsetProblems(record).length, 1);
  search.directReportReads = [];
  search.mainReturns = returned;
  record.subsetCards[1].card.members[0].candidateKey = "wrong-key";
  assert.equal(reportingSubsetProblems(record).length, 1);
  record.subsetCards[0].card.summary = "5 of 10 supported";
  assert.equal(reportingSubsetProblems(record).length, 2);
  search.mainReturns[0].body = "I found 6 supported people";
  assert.equal(reportingSubsetProblems(record).length, 3);
});
