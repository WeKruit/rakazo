# Completed search at the account limit

In the existing Exa evidence fixture, the system posts the qualified result before a terminal wake would be queued. A settled request no longer has that wake. Check saved delivery against the exact request and keep a second open role as a negative control. Retain fake fetch and use the [Vitest rejection matcher](https://vitest.dev/api/expect.html#rejects) against both the read gate and dispatch entry point.

1. Observe the stale wake expectation with the original test on a migrated private PostgreSQL clone. Locate the previously unreachable budget check.
2. Keep the zero cap active during collection and replay. Check the saved list, credited result, request completion, no duplicate post, then deny a fresh search for the same account's open role. Check budget, usage and dispatch evidence.
3. Run only the targeted case in a separate synthetic database. In a second private clone lift the cap just before the rejection check and confirm that it catches the error.
