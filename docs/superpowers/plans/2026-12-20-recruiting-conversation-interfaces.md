# Recruiting conversation interfaces implementation plan

**Goal** — Let one assistant handle independent requests in isolated role chats, with a prompt first response, accurate progress and a verifiable decision for each send.

**Architecture** — Reuse the scoped role directory, original messages, session inputs, SDK tool delivery, confirmation and shared candidate reads. JEV inference stays unchanged. No new planner, language parser or parallel agent loop.

**Stack** — Existing TypeScript, Prisma, Claude Agent SDK, Vitest, React and Expo.

**Spec** — [Recruiting principles](../../../AGENTS.md) P8, P9, P14–P17, P20 and [recruiting board](../../wekruit/recruiting-kanban.md) M1/M2/M3/M7. Preserve [SDK streaming](https://code.claude.com/docs/en/agent-sdk/streaming-mode), [subagent result delivery](https://code.claude.com/docs/en/agent-sdk/subagents) and [hook boundaries](https://code.claude.com/docs/en/agent-sdk/hooks).

## Independent changes

- [x] M1. Reproduce a second request hiding the first on the same role in claude-role-handoff.test.ts, plus parallel delivery to a sleeping role in claude-tool-server.test.ts. Track each source under the live role address. Deliver through the existing durable session input, without requiring an online native peer first. Keep native readiness for peer calls. Verify independent receipts, replay and steer.
- [x] M1. In claude-mail-turn.test.ts reproduce duplicate live replies across a Stop continuation. Preserve the first durable reply and distinct later progress, including when the recruiter changes the request.
- [x] M2. Read a pending lookup from candidate-page.ts and a shortened tool response. Check that a profile reopened during the lookup still reports progress, then reflects the completed result.
- [x] M3/M7. Exercise send-email.ts with a mixed cohort, an explicit subset, a cancellation and zero ready addresses. Keep missing people out of the confirmed envelope and expose their count and known names on the approval card. Run the card tests before and after wiring the shared block to web and mobile.
- [x] M1. Reproduce the forced output contract, then let the SDK return ordinary text. Use ask_user when a decision is necessary and resolve_questions to map an actual recruiter reply to open questions. Verify with product-role-return.mjs decision, steer, queued-stop, edit and withdraw on isolated PostgreSQL databases. Use the [Claude Code preset](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts) with recruiting context and [on-demand skills](https://code.claude.com/docs/en/agent-sdk/skills).
- [x] M2. Preserve explicit rechecks and coalesce automatic regrading notifications. Cover the saved Results and final notification in quick-search.postgres.test.ts.
- [ ] Repeat focused tests, the unit suite and the development standard. Verify the change against the separate layer-move PR. Have the release session replay two roles with same-title requests, a late correction, an interrupted send and a reopened card before production.

The saved journey operation-requests-recovery covers vague references, missing data, corrections and independent cross-role work. Scripted runs exercise SDK delivery and storage. Real-model behavior, provider receipts, account isolation on Stage and deployment remain release checks.
