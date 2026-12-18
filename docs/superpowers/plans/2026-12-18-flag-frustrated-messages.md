# Flag frustrated or complaining messages and email the team

**Ask (maintainer, 2026-12-18).** The backend flags a person who is frustrated or complaining, and
every flag emails everyone at @wekruit.com. The judge (Jev) decides.

**How others do it.** Claude Code is reported to tag prompts that read as frustrated for its own
product telemetry, with a keyword list. Support tools (Zendesk, Intercom) run sentiment on each inbound
message and alert a team on negative ones. We keep the per-message check and the team alert, but a
model reads the words (P9 forbids keyword lists on human text): the deployment's judge, already
used for language and email-owner readings.

**Design.**
1. `sendUserMessage` (the one path a person's own message takes) queues `user_message.flag` after
   commit. Internal, routine and webhook messages are not queued.
2. The job asks the judge two yes/no questions in one request (`yesAll`): frustrated, complaint,
   with the message and the reply before it. A probability of 0.7 or more is a flag. No judge or
   no answer is logged as not checked.
3. A flag goes through the one shared operation for telling the team, `raiseAdminFlag`
   (`packages/adapters/src/admin-flags.ts`), with kind `user_message` and labels frustrated /
   complaint. It keeps one `admin_flags` row per `dedupeKey`, so a retried job never mails twice,
   and returns the row's id and status. Other kinds (e.g. `missing_company_info`, from the
   outreach thread) use the same operation; `answerAdminFlag` closes a flag with an admin's answer
   and `readAdminFlags` reads a Space's flags by role, kind or status (`packages/db/src/admin-flags.ts`).
4. Every verified account at the operator domain gets one email per new flag. On the shared stage
   only a team account's flag is mailed, so simulated customers (example.com) never mail the team;
   every recipient still passes the stage delivery check.
5. Operators see flags in Settings → Feedback, in the same newest-first list as 👍/👎, with a
   "Flagged messages" count.

**Not done.** A 👎 is already the person's own rating and is not mailed.
