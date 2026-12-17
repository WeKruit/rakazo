# Recruiter dialog input implementation plan

**Goal:** Let the existing simulated recruiter complete visible labeled text fields in ordinary product dialogs, including Add candidate.

**Architecture:** Reuse Playwright's documented label and placeholder locators in the existing browser harness. Filling a field changes only its value; submission remains a separate visible click, with the existing send and standing-approval checks.

**Tech stack:** Node test runner, Playwright Chromium, existing simulated customer.

**Spec:** The existing next-step-choices-on-a-card journey must reach the role conversation through the UI without bypassing Add candidate.

## Constraints and review focus

- No deployment, live account, provider call or outside delivery is required.
- Scope controls to the active modal; do not fill a similarly named background field.
- Do not fill secret or hidden inputs; an ambiguous label must fail without changing values.
- A field fill never submits a form or grants a send approval.
- Preserve labels supplied by native HTML labels, aria labels and placeholders.
- E09 role progress and contact-count claims remain separate product evaluations.

## Tasks

- [x] Extend the existing browser test with an Add candidate dialog with HTML labels, a background field, a hidden/secret field and duplicate labels. Verify fields are observable, explicit fills work, submission is separate and ambiguous/secret inputs remain unchanged. Run red.
- [x] Extend the existing UI harness with a scoped `fill(field, text)` operation and label discovery. Add the `fill` move to the existing simulated customer dispatch and browser instructions. Follow https://playwright.dev/docs/locators#locate-by-label and https://playwright.dev/docs/input#text-input.
- [x] Run the existing browser harness suite, syntax checks and development-standard check. Record stage/model behaviour as not run; review the diff and open a small PR against main.
