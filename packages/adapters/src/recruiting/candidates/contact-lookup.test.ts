import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FindEmailsInput, findEmails, lookupOutcome } from "./contact-lookup.js";

const people = [
  { name: "Ada Example", linkedin_url: "https://www.linkedin.com/in/ada-example", company: "Acme" },
  { name: "Bo Sample", linkedin_url: "https://www.linkedin.com/in/bo-sample" },
  { name: "Cy Nobody", linkedin_url: "https://www.linkedin.com/in/cy-nobody" },
];
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function provider(routes: Record<string, (url: URL, init?: RequestInit) => Response>) {
  const calls: string[] = [];
  const fetch = async (raw: string, init?: RequestInit) => {
    const url = new URL(raw);
    calls.push(`${init?.method ?? "GET"} ${url.hostname}${url.pathname}`);
    const route = Object.entries(routes).find(([prefix]) => url.href.startsWith(prefix));
    if (!route) throw new Error(`unexpected ${url.href}`);
    return route[1](url, init);
  };
  return { fetch, calls };
}

const options = {
  signal: new AbortController().signal,
  sleep: async () => undefined,
  pollMs: 0,
};

describe("findEmails", () => {
  it("publishes and accepts exactly one target, with no private progress fields", () => {
    const schema = z.toJSONSchema(FindEmailsInput, { io: "input" });
    expect(JSON.stringify(schema)).not.toContain("remaining_after");
    expect(schema.oneOf).toHaveLength(2);
    for (const request of [{}, { people, next_from_role: 3 }, { people, remaining_after: 10 }])
      expect(FindEmailsInput.safeParse(request).success).toBe(false);
    for (const request of [{ people }, { next_from_role: 3 }])
      expect(FindEmailsInput.safeParse({ ...request, want: "work", recheck: true }).success).toBe(true);
  });

  it("does not count an unconfirmed search as a miss because one source failed after another missed", () => {
    expect(lookupOutcome({ ...people[0]!, emails: [], lookups: [
      { source: 1, outcome: "not_found" }, { source: 2, outcome: "failed" },
    ] })).toBe("not_looked_up");
  });

  it("polls an existing job even when a prior request also recorded an earlier miss", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/existing": () => ok({ status: "IN_PROGRESS" }),
    });
    const key = "linkedin:/in/ada-example";
    const result = await findEmails({ people: people.slice(0, 1) }, {
      ...options, keys: { fullenrich: "first", contactout: "second" }, fetch, waitMs: 0,
      searched: new Map([[key, new Set([1] as const)]]), jobs: new Map([[key, "existing"]]),
    });
    expect(calls).toEqual(["GET app.fullenrich.com/api/v1/contact/enrich/bulk/existing"]);
    expect(result.summary).toMatchObject({ still_looking: 1, paid_lookups: 0 });
  });

  it("runs each next source only for people still without an email and keeps a receipt", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
        ok({
          status: "FINISHED",
          datas: [
            {
              custom: { person: "linkedin:/in/ada-example" },
              contact: {
                emails: [{ email: "ada@acme.com", status: "DELIVERABLE" }],
                personal_emails: [{ email: "Ada.Example@gmail.com", status: "DELIVERABLE" }],
              },
            },
            {
              custom: { person: "linkedin:/in/bo-sample" },
              contact: { emails: [], personal_emails: [] },
            },
            {
              custom: { person: "linkedin:/in/cy-nobody" },
              contact: { emails: [], personal_emails: [] },
            },
          ],
        }),
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job-1" }),
      "https://api.contactout.com/": (url) =>
        url.searchParams.get("profile")?.includes("bo-sample")
          ? ok({ profile: { personal_email: ["bo@example.org"], work_email: [] } })
          : new Response("{}", { status: 404 }),
      "https://api.leadmagic.io/": () => new Response("{}", { status: 402 }),
    });
    const result = await findEmails(
      { people },
      { ...options, fetch, keys: { fullenrich: "k1", contactout: "k2", leadmagic: "k3" } },
    );
    // Cy's last source refused the request. Two negative sources cannot confirm a full miss.
    expect(result.summary).toEqual({ looked_up: 2, unchecked: 1, found: 2, verified: 1, paid_lookups: 3 });
    expect(result.people[0]!.emails).toEqual([
      {
        address: "ada.example@gmail.com",
        type: "personal",
        status: "DELIVERABLE",
      },
      { address: "ada@acme.com", type: "work", status: "DELIVERABLE" },
    ]);
    expect(result.people[1]!.emails).toEqual([
      { address: "bo@example.org", type: "personal", status: null },
    ]);
    expect(result.people[2]!.lookups).toEqual([
      { source: 1, outcome: "not_found" },
      { source: 2, outcome: "not_found" },
      { source: 3, outcome: "failed", detail: "no credits left; its answer: {}" },
    ]);
    // Ada was found first, so only Bo and Cy reach the next source; only Cy reaches the last.
    expect(calls.filter((call) => call.includes("contactout"))).toHaveLength(2);
    expect(calls.filter((call) => call.includes("leadmagic"))).toHaveLength(1);
  });

  it("keeps looking for the kind asked for and never counts the other kind as found", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
        ok({
          status: "FINISHED",
          datas: [
            {
              custom: { person: "linkedin:/in/ada-example" },
              contact: { emails: [], personal_emails: [{ email: "ada@gmail.com", status: null }] },
            },
            {
              custom: { person: "linkedin:/in/bo-sample" },
              contact: { emails: [], personal_emails: [{ email: "bo@gmail.com", status: null }] },
            },
          ],
        }),
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job-1" }),
      "https://api.contactout.com/": (url) =>
        url.searchParams.get("profile")?.includes("ada-example")
          ? ok({
              profile: {
                personal_email: [],
                work_email: ["ada@acme.com"],
                work_email_status: { "ada@acme.com": "Verified" },
              },
            })
          : new Response("{}", { status: 404 }),
      "https://api.leadmagic.io/": () => ok({ personal_emails: ["never@example.org"] }),
    });
    const result = await findEmails(
      { people: people.slice(0, 2), want: "work" },
      { ...options, fetch, keys: { fullenrich: "k1", contactout: "k2", leadmagic: "k3" } },
    );
    expect(result.summary).toEqual({
      looked_up: 2,
      found: 1,
      verified: 0,
      other_type_only: 1,
      paid_lookups: 2,
    });
    // The work address leads; the personal one is kept beside it, typed.
    expect(result.people[0]!.emails.map((email) => [email.address, email.type])).toEqual([
      ["ada@acme.com", "work"],
      ["ada@gmail.com", "personal"],
    ]);
    // A source that only finds personal addresses is not paid for a work-address ask.
    expect(result.people[1]!.lookups.at(-1)).toEqual({
      source: 3,
      outcome: "skipped",
      detail: "finds personal addresses only",
    });
    expect(calls.filter((call) => call.includes("leadmagic"))).toHaveLength(0);
  });

  it("uses an address the person published on their profile before any paid source", async () => {
    const { fetch, calls } = provider({});
    const result = await findEmails(
      {
        people: [
          { ...people[0]!, published_email: { address: "Ada@Example.org", type: "personal" } },
        ],
      },
      { ...options, fetch, keys: { fullenrich: "k1", contactout: "k2", leadmagic: "k3" } },
    );
    expect(calls).toEqual([]);
    expect(result.summary.paid_lookups).toBe(0);
    expect(result.people[0]).toMatchObject({
      emails: [{ address: "ada@example.org", type: "personal", status: null, origin: "profile" }],
      lookups: [{ source: "profile", outcome: "found" }],
    });
  });

  it("keeps every address, marks the doubtful ones and puts the one without a doubt first", async () => {
    const { fetch, calls } = provider({});
    const asked: Record<string, unknown>[] = [];
    const judge = {
      resolve: async () => ({
        choose: async (
          questions: Readonly<
            Record<string, { instructions: string; options: Readonly<Record<string, string>> }>
          >,
          state: Record<string, unknown>,
        ) => {
          asked.push(state);
          const owners: Record<string, string> = {
            "otherperson@example.com": "someone_else",
            "bob@acme.com": "company",
            "bobstone@example.com": "own",
            "janedoe22@example.com": "unclear",
            "cy@nobody.org": "own",
          };
          return new Map(
            Object.entries(questions).map(([id, question]) => [
              id,
              owners[
                Object.keys(owners).find((address) => question.instructions.includes(address))!
              ]!,
            ]),
          );
        },
      }),
    };
    const saved = (address: string, type: "work" | "personal", status: string | null) => ({
      address,
      type,
      status,
    });
    const result = await findEmails(
      {
        people: [
          {
            name: "Bob Stone",
            linkedin_url: "https://www.linkedin.com/in/bob-stone",
            company: "Acme",
          },
          { name: "Jane Lee", linkedin_url: "https://www.linkedin.com/in/jane-lee" },
          { name: "Cy Nobody", linkedin_url: "https://www.linkedin.com/in/cy-nobody" },
        ],
      },
      {
        ...options,
        fetch,
        keys: {},
        judge,
        emails: new Map([
          [
            "linkedin:/in/bob-stone",
            [
              saved("otherperson@example.com", "personal", "DELIVERABLE"),
              saved("bob@acme.com", "work", "DELIVERABLE"),
              saved("bobstone@example.com", "personal", null),
            ],
          ],
          ["linkedin:/in/jane-lee", [saved("janedoe22@example.com", "personal", "DELIVERABLE")]],
          ["linkedin:/in/cy-nobody", [saved("cy@nobody.org", "personal", "CATCH_ALL")]],
        ]),
      },
    );
    expect(calls).toEqual([]);
    expect(asked[0]).toEqual({ person: "Bob Stone", current_company: "Acme" });
    expect(result.people.map((person) => person.emails)).toEqual([
      [
        { address: "bobstone@example.com", type: "personal", status: null, owner: "own" },
        {
          address: "bob@acme.com",
          type: "work",
          status: "DELIVERABLE",
          owner: "company",
          notice: "company",
        },
        {
          address: "otherperson@example.com",
          type: "personal",
          status: "DELIVERABLE",
          owner: "someone_else",
          notice: "someone_else",
        },
      ],
      [
        {
          address: "janedoe22@example.com",
          type: "personal",
          status: "DELIVERABLE",
          owner: "unclear",
          notice: "unclear_name",
        },
      ],
      [
        {
          address: "cy@nobody.org",
          type: "personal",
          status: "CATCH_ALL",
          owner: "own",
          notice: "risky",
        },
      ],
    ]);
    expect(result.summary.with_notice).toBe(2);
  });

  it("leaves addresses unjudged when no judge answers, and never judges one twice", async () => {
    const { fetch } = provider({});
    let calls = 0;
    const result = await findEmails(
      { people: [people[0]!] },
      {
        ...options,
        fetch,
        keys: {},
        judge: {
          resolve: async () => ({
            choose: async () => {
              calls++;
              return undefined;
            },
          }),
        },
        emails: new Map([
          [
            "linkedin:/in/ada-example",
            [
              {
                address: "ada@acme.com",
                type: "work" as const,
                status: "DELIVERABLE",
                owner: "company" as const,
              },
              { address: "ada@gmail.com", type: "personal" as const, status: "DELIVERABLE" },
            ],
          ],
        ]),
      },
    );
    expect(calls).toBe(1);
    expect(result.people[0]!.emails).toEqual([
      { address: "ada@gmail.com", type: "personal", status: "DELIVERABLE" },
      {
        address: "ada@acme.com",
        type: "work",
        status: "DELIVERABLE",
        owner: "company",
        notice: "company",
      },
    ]);
  });

  it("does not pay a source again that already answered, when asked for another kind", async () => {
    const { fetch, calls } = provider({
      "https://api.contactout.com/": () => new Response("{}", { status: 404 }),
    });
    const result = await findEmails(
      { people: people.slice(0, 1), want: "work" },
      {
        ...options,
        fetch,
        keys: { fullenrich: "k1", contactout: "k2" },
        emails: new Map([
          [
            "linkedin:/in/ada-example",
            [{ address: "ada@gmail.com", type: "personal" as const, status: null }],
          ],
        ]),
        searched: new Map([["linkedin:/in/ada-example", new Set([1] as const)]]),
      },
    );
    expect(calls).toEqual(["GET api.contactout.com/v1/people/linkedin"]);
    expect(result.people[0]!.lookups.slice(0, 2)).toEqual([
      { source: "saved", outcome: "found" },
      { source: 1, outcome: "skipped", detail: "searched before; no other kind of address" },
    ]);
    expect(result.summary).toMatchObject({ found: 0, other_type_only: 1 });
  });

  it("skips sources without a key, reuses saved emails and keeps going when one fails", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/": () => {
        throw new TypeError("network down");
      },
    });
    const result = await findEmails(
      { people: people.slice(0, 2) },
      {
        ...options,
        fetch,
        keys: { fullenrich: "k1" },
        emails: new Map([
          [
            "linkedin:/in/ada-example",
            [
              {
                address: "ada@acme.com",
                type: "work" as const,
                status: "DELIVERABLE",
              },
            ],
          ],
        ]),
      },
    );
    expect(result.people[0]!.lookups).toEqual([{ source: "saved", outcome: "found" }]);
    expect(result.people[1]!.lookups).toEqual([
      { source: 1, outcome: "failed", detail: "request failed: network down" },
      { source: 2, outcome: "skipped", detail: "not configured" },
      { source: 3, outcome: "skipped", detail: "not configured" },
    ]);
    expect(calls).toEqual(["POST app.fullenrich.com/api/v1/contact/enrich/bulk"]);
  });

  it("does not count a source with no credits as a paid lookup", async () => {
    const { fetch } = provider({
      "https://app.fullenrich.com/": () => new Response("{}", { status: 402 }),
      "https://api.leadmagic.io/": () => new Response("{}", { status: 402 }),
    });
    const result = await findEmails(
      { people: people.slice(2) },
      { ...options, fetch, keys: { fullenrich: "k1", leadmagic: "k3" } },
    );
    expect(result.summary).toEqual({ looked_up: 0, unchecked: 1, found: 0, verified: 0, paid_lookups: 0 });
  });

  it("never charges a source again for someone it already found nothing for", async () => {
    const searched = new Map([
      ["linkedin:/in/bo-sample", new Set([1, 2, 3] as const)],
      ["linkedin:/in/cy-nobody", new Set([1, 2] as const)],
    ]);
    const keys = { fullenrich: "k1", contactout: "k2", leadmagic: "k3" };
    const { fetch, calls } = provider({
      "https://api.leadmagic.io/": () => ok({ first_personal_email: null, personal_emails: [], credits_consumed: 0 }),
    });
    const result = await findEmails(
      { people: people.slice(1) },
      { ...options, fetch, keys, searched },
    );
    // Only the source that never searched Cy runs; Bo costs nothing.
    expect(calls).toEqual(["POST api.leadmagic.io/v1/people/personal-email-finder"]);
    expect(result.summary).toEqual({
      looked_up: 2,
      found: 0,
      verified: 0,
      already_looked_up: 1,
      paid_lookups: 0,
    });
    expect(result.people[0]!.lookups.map((lookup) => lookup.source)).toEqual([1, 2, 3]);
    expect(result.people[0]!.lookups.every((lookup) => lookup.outcome === "not_found")).toBe(true);

    const again = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
        ok({ status: "FINISHED", datas: [] }),
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job" }),
      "https://api.contactout.com/": () => new Response("{}", { status: 404 }),
      "https://api.leadmagic.io/": () => ok({ first_personal_email: null, personal_emails: [], credits_consumed: 0 }),
    });
    await findEmails(
      { people: people.slice(1, 2), recheck: true },
      { ...options, fetch: again.fetch, keys, searched },
    );
    expect(again.calls.some((call) => call.includes("fullenrich"))).toBe(true);
  });

  it("records a lookup still running at the deadline and moves on", async () => {
    const { fetch } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () => ok({ status: "IN_PROGRESS" }),
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job-2" }),
    });
    const result = await findEmails(
      { people: people.slice(1, 2) },
      { ...options, fetch, keys: { fullenrich: "k1" }, waitMs: 0 },
    );
    expect(result.people[0]!.lookups).toEqual([
      { source: 1, outcome: "pending", detail: "IN_PROGRESS", job: "job-2" },
    ]);
    expect(result.summary).toMatchObject({ paid_lookups: 1, still_looking: 1 });
  });

  it("background checks only read the saved job even if other sources or new people are available", async () => {
    const {fetch, calls} = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/job-2": () =>
        ok({status:"FINISHED",datas:[]}),
    });
    const result = await findEmails(
      {people},
      {...options,fetch, keys:{fullenrich:"one",contactout:"two",leadmagic:"three"},
        jobs:new Map([["linkedin:/in/bo-sample", "job-2"]]), pollOnly:true},
    );
    expect(calls).toEqual(["GET app.fullenrich.com/api/v1/contact/enrich/bulk/job-2"]);
    expect(result.summary.paid_lookups).toBe(0);
  });

  // E48: a lookup that outlived its call was paid for again when the recruiter asked again.
  it("reads a lookup an earlier call left running instead of paying again", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/job-2": () =>
        ok({
          status: "FINISHED",
          datas: [
            {
              custom: { person: "linkedin:/in/bo-sample" },
              contact: { personal_emails: [{ email: "bo@example.org", status: "DELIVERABLE" }] },
            },
          ],
        }),
    });
    const result = await findEmails(
      { people: people.slice(1, 2) },
      {
        ...options,
        fetch,
        keys: { fullenrich: "k1", contactout: "k2" },
        jobs: new Map([["linkedin:/in/bo-sample", "job-2"]]),
      },
    );
    expect(calls).toEqual(["GET app.fullenrich.com/api/v1/contact/enrich/bulk/job-2"]);
    expect(result.people[0]!.emails).toEqual([
      { address: "bo@example.org", type: "personal", status: "DELIVERABLE" },
    ]);
    expect(result.summary.paid_lookups).toBe(0);
  });

  it("says still looking, and pays no later source, while an earlier lookup runs on", async () => {
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/job-2": () =>
        ok({ status: "IN_PROGRESS" }),
    });
    const result = await findEmails(
      { people: people.slice(1, 2) },
      {
        ...options,
        fetch,
        waitMs: 0,
        keys: { fullenrich: "k1", contactout: "k2", leadmagic: "k3" },
        jobs: new Map([["linkedin:/in/bo-sample", "job-2"]]),
      },
    );
    expect(calls).toEqual(["GET app.fullenrich.com/api/v1/contact/enrich/bulk/job-2"]);
    expect(result.summary).toMatchObject({ paid_lookups: 0, still_looking: 1 });
  });

  it("makes no second paid lookup when asked again while the first is running", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let polls = 0;
    const { fetch, calls } = provider({
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () => {
        polls += 1;
        return ok(
          polls < 2
            ? { status: "IN_PROGRESS" }
            : {
                status: "FINISHED",
                datas: [
                  {
                    custom: { person: "linkedin:/in/ada-example" },
                    contact: { emails: [{ email: "ada@acme.com", status: "DELIVERABLE" }] },
                  },
                ],
              },
        );
      },
      "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job-3" }),
    });
    // Every poll waits until the second ask has started.
    const shared = {
      ...options,
      sleep: () => started,
      fetch,
      account: "space-user",
      keys: { fullenrich: "k1" },
    };
    // The second ask comes before the first one's paid request has answered.
    const first = findEmails({ people: people.slice(0, 1) }, shared);
    const second = findEmails({ people: people.slice(0, 1) }, shared);
    finish();
    const [a, b] = await Promise.all([first, second]);
    expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
    expect(a.people[0]!.emails[0]!.address).toBe("ada@acme.com");
    expect(b.people[0]!.emails[0]!.address).toBe("ada@acme.com");
    expect([a.summary.paid_lookups, b.summary.paid_lookups]).toEqual([1, 0]);
  });

  it("looks up the first 50 of a longer list and names who is left", async () => {
    const many = Array.from({ length: 81 }, (_, index) => ({
      name: `Person ${index}`,
      linkedin_url: `https://www.linkedin.com/in/person-${index}`,
    }));
    expect(FindEmailsInput.safeParse({ people: many }).success).toBe(true);
    const result = await findEmails(
      { people: many },
      { ...options, fetch: async () => ok({}), keys: {} },
    );
    expect(result.people).toHaveLength(50);
    expect(result.summary.not_looked_up).toBe(31);
    expect(result.summary.next_step).toContain("Person 50");
  });

  it("gives up on a source that stops answering instead of holding the run", async () => {
    const calls: string[] = [];
    // Answers only when its request is aborted, like a provider that never responds.
    const silent = (raw: string, init?: RequestInit) => {
      calls.push(new URL(raw).hostname);
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
      );
    };
    const result = await findEmails(
      { people },
      {
        ...options,
        fetch: silent,
        requestMs: 10,
        keys: { fullenrich: "k1", contactout: "k2", leadmagic: "k3" },
      },
    );
    expect(result.people[0]!.lookups).toEqual([
      { source: 1, outcome: "failed", detail: "no answer in time" },
      { source: 2, outcome: "failed", detail: "no answer in time" },
      { source: 3, outcome: "failed", detail: "no answer in time" },
    ]);
    expect(result.people[2]!.lookups.at(-1)).toEqual({
      source: 3,
      outcome: "skipped",
      detail: "source not answering",
    });
    // One bulk request, then one try per per-person source before it is skipped.
    expect(calls).toEqual(["app.fullenrich.com", "api.contactout.com", "api.leadmagic.io"]);
  });

  it("keeps polling when one status check is slow", async () => {
    let polls = 0;
    const fetch = (_raw: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(ok({ enrichment_id: "e1" }));
      polls += 1;
      if (polls === 1)
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), {
            once: true,
          }),
        );
      return Promise.resolve(
        ok({
          status: "FINISHED",
          datas: [
            {
              custom: { person: "linkedin:/in/ada-example" },
              contact: { emails: [{ email: "ada@acme.com" }] },
            },
          ],
        }),
      );
    };
    const result = await findEmails(
      { people: people.slice(0, 1) },
      { ...options, fetch, requestMs: 10, keys: { fullenrich: "k1" } },
    );
    expect(polls).toBe(2);
    expect(result.people[0]!.emails[0]!.address).toBe("ada@acme.com");
  });
});

it("does not cache a missing person or malformed contact as a completed miss", async () => {
  const { fetch } = provider({
    "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
      ok({
        status: "FINISHED",
        datas: [
          { custom: { person: "linkedin:/in/bo-sample" }, contact: { emails: [] } },
          { custom: { person: "linkedin:/in/cy-nobody" }, contact: { unexpected: true } },
        ],
      }),
    "https://app.fullenrich.com/api/v1/contact/enrich/bulk": () => ok({ enrichment_id: "job" }),
  });
  const result = await findEmails({ people }, { ...options, fetch, keys: { fullenrich: "k" } });
  expect(result.people.map((person) => person.lookups[0]?.outcome)).toEqual([
    "failed", "not_found", "failed",
  ]);
  expect(result.summary).toMatchObject({ looked_up: 1, unchecked: 2, paid_lookups: 3 });
});

it("reads the primary and additional personal addresses once and respects free misses", async () => {
  const answers = [
    { first_personal_email: "ada@example.org", credits_consumed: 2 },
    {
      first_personal_email: "bo@example.org",
      personal_emails: ["BO@example.org", "second@example.org"],
      credits_consumed: 2,
    },
    {
      first_personal_email: null,
      credits_consumed: 0,
      message: "No personal email found for this contact.",
    },
  ];
  const result = await findEmails(
    { people },
    { ...options, keys: { leadmagic: "k" }, fetch: async () => ok(answers.shift()) },
  );
  expect(result.people.map((p) => p.emails.map((e) => e.address).sort())).toEqual([
    ["ada@example.org"],
    ["bo@example.org", "second@example.org"],
    [],
  ]);
  expect(result.people[2]!.lookups.at(-1)?.outcome).toBe("not_found");
  expect(result.summary.paid_lookups).toBe(2);
});

it("does not turn invalid addresses, HTTP errors or an earlier work address into a personal hit or miss", async () => {
  const responses = [ok({ personal_emails: ["bad"] }), new Response("", { status: 404 }), ok({})];
  const result = await findEmails(
    { people, want: "personal" },
    {
      ...options,
      keys: { leadmagic: "k" },
      fetch: async () => responses.shift()!,
      emails: new Map([
        ["linkedin:/in/ada-example", [{ address: "ada@example.org", type: "work", status: null }]],
      ]),
    },
  );
  expect(result.people.map((p) => p.lookups.at(-1)?.outcome)).toEqual([
    "failed",
    "failed",
    "failed",
  ]);
  expect(result.summary.paid_lookups).toBe(0);
});

it("stops the batch on a rate limit and retains the retry delay without replaying a paid request", async () => {
  const { fetch, calls } = provider({
    "https://api.contactout.com/": () =>
      new Response("", { status: 429, headers: { "Retry-After": "30" } }),
  });
  const result = await findEmails({ people }, { ...options, fetch, keys: { contactout: "k" } });
  expect(calls).toHaveLength(1);
  expect(result.people[0]!.lookups[1]?.detail).toContain("30");
  expect(result.summary.paid_lookups).toBe(0);
});

it.each([408, 503])("keeps a paid job across HTTP %i and recovers by GET only", async (status) => {
  const { fetch, calls } = provider({
    "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
      new Response("", { status }),
    "https://app.fullenrich.com/": () => ok({ enrichment_id: "paid" }),
  });
  const input = { people: people.slice(0, 1) };
  const keys = { fullenrich: "k", contactout: "k", leadmagic: "k" };
  const first = await findEmails(input, { ...options, keys, fetch, waitMs: 0 });
  expect(first.people[0]!.lookups).toMatchObject([{ outcome: "pending", job: "paid" }]);
  expect(calls).toHaveLength(2);
  const next = provider({
    "https://app.fullenrich.com/api/v1/contact/enrich/bulk/paid": () =>
      ok({
        status: "FINISHED",
        datas: [
          {
            custom: { person: "linkedin:/in/ada-example" },
            contact: {
              most_probable_email: "ada@example.org",
              most_probable_email_status: "HIGH_PROBABILITY",
            },
          },
        ],
      }),
  });
  const recovered = await findEmails(input, {
    ...options,
    keys,
    fetch: next.fetch,
    jobs: new Map([["linkedin:/in/ada-example", first.people[0]!.lookups[0]!.job!]]),
  });
  expect(next.calls).toEqual(["GET app.fullenrich.com/api/v1/contact/enrich/bulk/paid"]);
  expect(recovered.summary).toMatchObject({ paid_lookups: 0, found: 1, verified: 0 });
});

it("honors zero bulk cost, keeps valid partial entries and never caches malformed lists as misses", async () => {
  const { fetch } = provider({
    "https://app.fullenrich.com/api/v1/contact/enrich/bulk/": () =>
      ok({
        status: "FINISHED",
        cost: { credits: 0 },
        datas: [
          {
            custom: { person: "linkedin:/in/ada-example" },
            contact: { emails: [{ email: "bad" }] },
          },
          {
            custom: { person: "linkedin:/in/bo-sample" },
            contact: { emails: [], personal_emails: "invalid" },
          },
          {
            custom: { person: "linkedin:/in/cy-nobody" },
            contact: { emails: [{}, { email: "cy@example.org" }] },
          },
        ],
      }),
    "https://app.fullenrich.com/": () => ok({ enrichment_id: "free" }),
  });
  const result = await findEmails({ people }, { ...options, fetch, keys: { fullenrich: "k" } });
  expect(result.people.map((p) => p.lookups[0]?.outcome)).toEqual(["failed", "failed", "found"]);
  expect(result.summary).toMatchObject({ paid_lookups: 0, found: 1, unchecked: 2 });
});

it("distinguishes a missing ContactOut profile, invalid data and a partial success", async () => {
  const answers = [
    new Response("{}", { status: 404 }),
    ok({ profile: { personal_email: ["invalid"], work_email: [] } }),
    ok({
      profile: {
        work_email: ["cy@example.org"],
        work_email_status: { "cy@example.org": "Verified" },
      },
    }),
  ];
  const result = await findEmails(
    { people },
    { ...options, keys: { contactout: "k" }, fetch: async () => answers.shift()! },
  );
  expect(result.people.map((p) => p.lookups[1]?.outcome)).toEqual(["not_found", "failed", "found"]);
  expect(result.people[2]!.emails[0]).toMatchObject({
    address: "cy@example.org",
    status: "Verified",
  });
  expect(result.summary.paid_lookups).toBe(1);
});

it("does not submit another paid request when a concurrent submission lost its receipt", async () => {
  const { fetch, calls } = provider({
    "https://app.fullenrich.com/": () => {
      throw new TypeError("lost response");
    },
  });
  const lookup = () =>
    findEmails(
      { people: people.slice(0, 1) },
      {
        ...options,
        fetch,
        account: "concurrent-lost",
        keys: { fullenrich: "k" },
      },
    );
  const results = await Promise.all([lookup(), lookup()]);
  expect(calls).toHaveLength(1);
  expect(results.map((result) => result.people[0]!.lookups[0]?.outcome)).toEqual([
    "failed",
    "failed",
  ]);
});
