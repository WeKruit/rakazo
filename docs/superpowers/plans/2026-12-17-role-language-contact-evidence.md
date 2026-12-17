# Role language and contact claims evidence plan

**Goal:** Exercise later role-chat progress and contact claims through the recruiter's ordinary conversation, with attributable saved evidence.

**Architecture:** Add separate data scenarios to the existing capability journey catalog rather than introducing output filters or new orchestration. Give each new assertion its own journey name so earlier passes cannot graduate it. Preserve the real-provider lookup journey as paid and unproven until authorized Stage execution. Existing isolated lookup and native role-driver tests establish only deterministic data and transport behaviour.

**Tech stack:** Existing simulated-customer capability journeys, Vitest provider fixtures.

**Spec:** Role progress must be in the recruiter's screen language and contain no private self-instructions. Email claims must identify the selected person and match saved addresses and role-scoped counts.

## Constraints and review focus

- No new credentials, external mail, paid lookup, Stage operation or deployment.
- No words-based rewriting or suppressing model output (P9).
- Keep source language, quoted candidate copy and skills distinct from recruiter-facing progress.
- Recheck later role turns, not only the main-chat opening.
- Count people with saved addresses separately from address records; unknown or pending lookup is not a found address.

## Tasks

- [x] Trace existing top-level text projection, transcript storage and contact summary counters; compare against existing fixtures. No new product root cause established without the original failing SDK transcript.
- [x] Add role-progress-in-recruiter-words to read and change saved requirements in role chat, and verify every progress line through those turns. Preserve the existing first-line language gate and its history.
- [x] Add role-saved-email-count-claims: use supplied addresses in two roles, ask each role for its named people and saved emails, and verify identity, count and verification claims without a paid lookup. Preserve find-email-lookup for independent real-provider validation.
- [x] Run existing isolated contact-lookup, candidate-email-lookup and role-driver tests plus journey syntax and development-standard checks. Report autonomous model behaviour as not run.
