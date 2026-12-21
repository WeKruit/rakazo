# Role capabilities

Generated from `packages/agent/tools/role-capabilities.ts`. Do not edit by hand.

## candidate_list_files

Exposed: recruiting_export_people
Invokes: recruiting_candidates contacts export:true, recruiting_research import_csv
Self-fill: Use the open role, person keys from a contacts read, page filters, and the CSV headers already in the file.
Partial: Keep the rows that saved. Report skipped and truncated rows.
Receipt: Read the returned row count before saying the file is complete.
Card: No card. Posting a file in the role is not an outside send.
- partial_file: Post the rows that saved and retry only the skipped rows.

## company_links

Exposed: web_fetch, people_search__web_search_advanced, recruiting_role
Self-fill: Start from the saved client, the original company URL, and any domain in the brief.
Partial: Keep the facts the opened pages support and leave the rest unknown.
Receipt: No paid receipt. A failed page is not a confirmed fact.
Card: No card for research. Saving a client change is an internal role write.
- page_unreadable: Try the original attachment or the company site, then say which fact stays unknown.

## long_running_tasks

Exposed: people_search__agent_run, recruiting_research
Self-fill: Pass the current requirements, the full exclusion set, and the saved search target.
Partial: People already saved stay in Results while the run continues in the background.
Receipt: If the start is unconfirmed, read the original search receipt before another paid run.
Card: A card is only for a budget increase the recruiter has not decided.
- unconfirmed_start: Check the original search receipt before starting another run.
- still_running: Wait for that run to finish before continuing it.

## email_lookup

Exposed: contacts__find_emails
Invokes: native_find_emails
Self-fill: Reuse verified role contacts, a published address on the saved profile, and next_from_role for the first N in Results.
Partial: Keep confirmed addresses and continue with the remaining people.
Receipt: When a lookup is still running or unconfirmed, read the original job before another paid call.
Card: No card. Finding an address is not an outside send.
- no_role: Open the saved role or pass the selected people.
- over_monthly_limit: Report the unchecked count and next month's reset, and continue with addresses already held.
- not_configured: Ask the platform administrator to check email lookup setup and assignment. Continue with addresses already held.
- unconfirmed: Check the original lookup receipt before another lookup.

## email_sending

Exposed: mail__ensure_sender, mail__get_campaign, mail__activate_campaign, mail__ensure_role_campaign, mail__change_role_emails, mail__send_test_email, mail__reply_to_email, mail__pause_campaign, mail__search_contact_emails, mail__get_email, mail__get_thread_history, read_send_receipts
Self-fill: Use the role selection, the saved draft, the chosen sender, and reply_to_uuid from the latest message in that thread.
Partial: Keep approval for unchanged recipients and resume only the confirmed unsent remainder.
Receipt: After a confirmation, a partial result, or a restart, read read_send_receipts for each recipient.
Card: Show a card for an outside send of recipient, content, and time, and for creating or selecting a sender. Reads, proposals, and drafts do not open one.
- preview_failed: Reread the role selection, saved draft, and sender, and correct only those inputs.
- unconfirmed_delivery: Read the send receipt for that recipient before sending again.
