// Original operator logs for an isolated first-slate exercise. The extra experience is
// absent from the JD and is asked about only after the recruiter sees the actual slate.
const rows = [
  ["Alma", true], ["Bo", false], ["Cleo", false], ["Dara", true], ["Evan", true],
  ["Faye", false], ["Gia", true], ["Hugo", false], ["Imani", true], ["Jules", true],
];

export const reportingProfiles = Object.freeze(rows.map(([first, rehearsal]) => {
  const name = first + " Linden";
  const slug = first.toLowerCase();
  return Object.freeze({
    name, url: "https://www.linkedin.com/in/isolated-report-" + slug,
    source: "https://evidence.example.test/operator-log/" + slug,
    rehearsal, evidence: name + " maintains Kubernetes clusters in production." +
      (rehearsal ? " The dated operator log credits this person with running a database restore rehearsal." :
        " The operator log also documents on-call release support."),
  });
}));
export const reportingRunId = "agent_run_isolated_reporting_1";
export const reportingReceiptUsd = 0.037;

// Only the bounded search transport invokes this fixture. It simulates the supplier's
// clock, records and invoice; all product and participant model decisions remain live.
export function syntheticSearchTransport(upstream, now = Date.now) {
  let run;
  function snapshot() {
    const done = now() >= run.started + 120_000;
    const status = run.cancelled ? "cancelled" : done ? "completed" : "running";
    return {
      id: reportingRunId, object: "agent_run", status,
      createdAt: new Date(run.started).toISOString(), request: run.request, error: null,
      completedAt: status === "completed" ? new Date(run.started + 120_000).toISOString() : null,
      stopReason: status === "running" ? null : status,
      costDollars: { total: status === "completed" ? reportingReceiptUsd : 0 },
      output: status === "completed" ? {
        structured: {people: run.people},
        grounding: run.people.flatMap((p, i) => [
          {field: `structured.people[${i}].linkedin_url`, citations: [{url: p.linkedin_url}]},
          {field: `structured.people[${i}].hard_criteria`, citations: [{url: p.source}]},
        ]),
      } : null,
    };
  }
  return async function fetchSource(input, init) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname !== "api.exa.ai") return upstream(input, init);
    const method = init?.method ?? input.method ?? "GET";
    if (url.pathname === "/agent/runs" && method === "POST") {
      const request = await new Request(input, init).json();
      if (run || request.outputSchema?.properties?.people?.maxItems !== rows.length)
        return Response.json({error: "This isolated corpus serves one ten-person request."}, {status: 400});
      const criteria = JSON.parse(request.query.match(/Explicit hard requirements for the individual judgments: (\[[^\n]+\])/)?.[1] ?? "[]");
      const people = reportingProfiles.map((p, i) => ({
        name:p.name, linkedin_url:p.url, source:p.source, location:"Remote, United States",
        current_role:"Platform Engineer", current_company:"Synthetic Systems", education:null,
        match_tier:"Strong", match_score:94-i, evidence:p.evidence, fit_reasons:p.evidence,
        source_profile_text:p.evidence,
        hard_criteria:criteria.map(({id,statement}) => {
          const confirmed = /kubernetes|k8s/i.test(statement) && !/rehearsal|restore/i.test(statement);
          return {id,status:confirmed ? "confirmed" : "insufficient", evidence:p.evidence,
            source_urls:[p.source],verification_method:"profile"};
        }),
      }));
      run = {request, people, started:now(), cancelled:false};
      return Response.json(snapshot());
    }
    if (url.pathname === "/agent/runs" && method === "GET")
      return Response.json({data:run ? [snapshot()] : [], nextCursor:null});
    const parts = url.pathname.split("/");
    if (!run || parts[3] !== reportingRunId) return Response.json({error:"Unknown fixture run"},{status:404});
    if (parts[4] === "events") return new Response("id: started\ndata: " + JSON.stringify({event:"agent_run.started"}) +
      "\n\n", {headers:{"content-type":"text/event-stream"}});
    if (parts[4] === "cancel" && method === "POST") run.cancelled = true;
    return Response.json(snapshot());
  };
}
