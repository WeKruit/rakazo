# Recruiting SDK production cutover

The recruiter opens a role in Kruit, reviews people from Exa, approves outreach, reads candidate replies and decides what to send or schedule next. The role and Kruit each use a long-lived Claude Agent SDK conversation. Preserve the recruiter's original message, the role it belongs to and the specific call each card answers through worker replacement. Sonnet 5.5 is the recruiting model. [Recruiter state machine](../../../apps/sdk-proto/reference/state-machine.md) · [Harness decision](../../wekruit/handoff-2026-11-30/bakeoff/verdict.md)

| Step | Acceptance evidence |
| --- | --- |
| Connect the product | A new recruiter uses the ordinary sign-in and thread APIs. Kruit and the chosen role exchange the full request and permitted attachment using SDK peer messages. An unselected role cannot read them. |
| Verify approvals | Leave cards in two different roles, terminate the worker, edit and approve one, reject the other, then repeat the click. Compare the two original calls with the provider inbox. Repeat with a card saved before the upgrade. |
| Verify recruiting | Start with a job description and live Exa search, give feedback on the candidates shown, approve outbound to a controlled mailbox and have its candidate answer the email received. Read the next thread from the role and compare its response with the candidate's question and contact information already supplied. |
| Verify isolation | Feed the same candidate address and a fresh email subject to two roles. Read and act only after the recruiter chooses a role. Test database permissions using separate internal identities, including a negative read against an existing record. |
| Rehearse the schema change | Restore the encrypted application and worker-queue backup in disposable PostgreSQL. Compare the original snapshot counts, apply the candidate migrations there, then verify business records and migration status. |
| Promote | Run the full unit and PostgreSQL suites and the PR standard. Exercise the candidate on the shared test environment. After acceptance, quiesce the old production writer, take and verify the final backup, apply the rehearsed change, deploy by recreate and read back the exact revision. Verify signed-in Home, Contacts, Sequence, Inbox and Interview. |

The integration uses the SDK's session store, MCP server, tool identities and native peer transport. Recruiting permissions, provider dispatch and human-approval evidence remain the product's responsibility. [Claude Agent SDK session management](https://platform.claude.com/docs/en/agent-sdk/sessions) · [Product acceptance evidence](../../wekruit/handoff-2026-11-30/bakeoff/launch-acceptance.md)
