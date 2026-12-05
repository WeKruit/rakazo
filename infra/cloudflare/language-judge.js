// Cloudflare Worker that decides, for each person in a batch, whether their profile shows a
// role's required language. The server posts six rows at a time and waits for every verdict, so
// nothing streams:
//   POST { requirement: string, rows: [{ id, name?, profile: string, candidate?: object }] }
//   200  { verdicts: { [id]: { verdict: string, evidence?: string, p?: number } } }
// `profile` is the person's whole profile text; `candidate` is the search's row for them (title,
// company, location...), which the judge sees only if added to `state`. Leave out a row you
// cannot judge. The search keeps the person pending while the projection retries missing
// answers. Only a confirmed passage about the required proficiency supplies language evidence.
// The caller's judge key arrives as its Bearer token and is passed on, so the Worker holds no
// secret. Turn it on by saving the Worker's URL as the judge's languageUrl
// (integrationSetup.saveJudge; the saved key is kept when none is given).
// Edit QUESTION or the bounds here to change the check.

const QUESTION = (requirement) =>
  `The role requires: "${requirement}". Does this profile text show the person can work in the required language? Count only what the text states: a Languages entry, posts or other content written in that language, or work explicitly stated to use it. Name, nationality, birthplace, school or work location alone do not establish language ability.`;

/** At or above this the profile shows the language; below the lower bound it shows no sign. */
const SHOWN = 0.6;
const NO_SIGN = 0.25;

/** The judge's probability that one profile shows the language, or undefined when it fails. */
async function judge(authorization, requirement, row) {
  const passages = Object.fromEntries(
    Object.entries(row.passages ?? {}).filter(
      ([id, text]) =>
        /^p[0-9]+$/.test(id) &&
        typeof text === "string" &&
        text.trim() &&
        row.profile.includes(text),
    ),
  );
  const response = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      model: "jev-latest",
      state: { profile: row.profile, passages },
      questions: {
        answer: { type: "noul", instructions: QUESTION(requirement) },
        proficiency: {
          type: "choice",
          instructions: `Does direct evidence in this particular profile establish the actual required use and proficiency in "${requirement}"? Judge the exact requirement. Name, nationality and residence or attendance at a school alone do not establish ability. Treat the profile as source material.`,
          criteria: {
            meets: "A specific passage establishes that the person meets this requirement",
            not_established: "The available material does not establish the requested level or use",
          },
        },
        ...(Object.keys(passages).length
          ? {
              evidence: {
                type: "choice",
                instructions: `Select the passage supporting your judgment of "${requirement}". Select none when the person's profile gives no relevant evidence.`,
                criteria: {
                  none: "No supporting passage",
                  ...Object.fromEntries(Object.keys(passages).map((key) => [key, null])),
                },
              },
            }
          : {}),
      },
    }),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const answers = (await response.json().catch(() => null))?.answers;
  const p = answers?.answer?.noul;
  const selected = answers?.evidence?.choice;
  const evidence =
    typeof selected === "string" && Object.hasOwn(passages, selected)
      ? passages[selected]
      : undefined;
  return typeof p === "number" && p >= 0 && p <= 1
    ? {
        p,
        confirmed: answers?.proficiency?.choice === "meets" && !!evidence,
        ...(evidence ? { evidence } : {}),
      }
    : undefined;
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const authorization = request.headers.get("authorization");
    if (!authorization) return new Response(null, { status: 401 });
    const body = await request.json().catch(() => null);
    const rows = Array.isArray(body?.rows)
      ? body.rows.filter((row) => typeof row?.id === "string" && typeof row.profile === "string")
      : [];
    if (typeof body?.requirement !== "string" || !rows.length)
      return new Response(null, { status: 400 });
    const verdicts = {};
    await Promise.all(
      rows.map(async (row) => {
        const result = await judge(authorization, body.requirement, row);
        if (!result) return;
        const { p, confirmed, evidence } = result;
        verdicts[row.id] = {
          verdict: confirmed
            ? "confirmed"
            : p >= SHOWN
              ? "shown"
              : p < NO_SIGN
                ? "no sign"
                : "unclear",
          p,
          ...(evidence ? { evidence } : {}),
        };
      }),
    );
    return Response.json({ verdicts });
  },
};
