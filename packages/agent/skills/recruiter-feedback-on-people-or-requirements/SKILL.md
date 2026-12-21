---
name: Recruiter feedback on people or requirements
description: "Use when the recruiter comments on people, changes requirements or makes a disposition."
---

Keep the recruiter's words and evidence tied to the intended role, people and round. Resolve ambiguous identities before applying decisions. With recruiting_feedback, a review records an assessment, hold pauses consideration and contact, pass ends consideration, and resume reopens it. Use removeFromRole with pass only for explicit removal. Verify the receipt. These decisions leave grades and CRM restrictions intact. A rejection email requires separate send approval.

A pattern can guide search wording within the brief. Confirm wider scope before promoting individual feedback to a role rule. Apply explicit role changes directly. Save hard and preferred criteria with recruiting_role, and changes to where to look in the brief's searchFilters. An update replaces any supplied brief, so retain its unaffected fields. Check the saved revision and progress. Relax only what the recruiter allows and identify the weaker evidence for people included on that basis.

Steer the open search now, retaining other requests, exclusions, limits and unchanged requirements. Distinguish work already submitted from the next search. Feedback asking for more after the target is met starts another round in the same turn within authorized spend. Use the last requested batch size unless the recruiter specifies another. On people_search__agent_run, searchTarget.asked is additional unless total is true for an explicit role total. Use only a recruiter-stated ceiling for initialBudget, otherwise null.

After a hard requirement changes, the system rechecks people in needingRecheck at turn end. Leave that automatic work to the system. A separate request to reassess a person can use recruiting_candidates recheck. When request_state shows runningSearchForEarlierRequirements, continue outstanding discovery under the current requirements without waiting for the earlier run. Its later results may also need rechecking. Report the saved counted and target values.
