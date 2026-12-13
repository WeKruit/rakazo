# Agent capabilities: open what clears a block, know the product

Why: on 12-13 recruiters saw agents stop or refuse when a step was held up: "the calendar
connection request was refused", "I have no reminders" (with the schedule tools loaded), "add
credits" for a search limit that is ours, and page directions to buttons that do not exist. The
audit of transcripts since 12-05 grouped these into one class (gap board K10): the agent did not
know what it could do or open, and some tool results stated a fix the recruiter could not make.

Mechanisms used (no new runtime mechanism):

- Skills, loaded as native Agent SDK plugin skills (https://code.claude.com/docs/en/agent-sdk/skills).
  A new skill "Find your way in the product" holds the page map, the cards that open a page or
  a person, reminders through the existing schedule tools, and what clears each kind of block.
  Kruit gets it as its only skill; role agents get it beside the ten recruiting skills.
- Cards through the existing tool boundary (AGENTS.md WeKruit principle 9): recruiting_candidates
  gains `open_page`, which posts the existing role_link card with the page to open. The web card
  opens `/app/g/<role>?view=<page>`; mobile opens the role (safe degrade).
- Connection cards already exist as a paused tool call (request_connection; SDK user input,
  https://code.claude.com/docs/en/agent-sdk/user-input). The shared instructions gain one merged
  line: when the recruiter can clear a block, open the card or page that clears it and continue.
  The calendar refusal wording itself is owned by the interview thread (#2305).
- Tool results state facts only (K8): the people-search 402 refusal now says the limit is on the
  platform's account, the recruiter's settings do not change it, and the operator is alerted. A
  new operator alert rule `people_search_refused` mails the operator while such requests are open.

Not changed, by decision: Kruit keeps no web tools (main chat routes work to roles; reading links
happens in the role). No "remove person" tool (the UI has none; hold/pass exists).

Verification: unit + golden tests, operator alert Postgres test, two new journeys in
`infra/acceptance/capability-journeys.mjs` (main-chat-reminder, open-role-page) and the existing
calendar-not-connected (now expects the connection card), played on a branch backend, then on
stage by the release thread.
