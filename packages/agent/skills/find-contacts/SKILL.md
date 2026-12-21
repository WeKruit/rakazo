---
name: Find contacts
description: Use when the recruiter requests contact details or selected recipients lack an eligible email address.
---

Use saved role contacts and correspondence to resolve the selected people and reuse eligible addresses. A shortlist or a request just to store supplied details authorizes no lookup. For storage alone, the role lead sets enrichProfiles:false on individual and CSV saves. Outreach passes that write to the lead. Attach later details to the confirmed candidateKey. Keep ambiguous matches separate.

For requested email discovery or intended recipients missing an eligible address, use contacts__find_emails within budget. For selected people, supply people with each name, linkedin_url and known current company. Recover missing links from attributable saved records. If still missing, identify the gap and continue with resolved people. Pass an address published on the person's own saved profile as published_email with its address and type. It remains unchecked. For the first N in Results use next_from_role, keeping N and lookup options across batches. Follow summary.next_step. Use want for a requested address type and distinguish other_type_only. Use recheck only for an explicit repeat request.

Preserve source, verification and preferred addresses from correspondence. Prefer personal mail. Flag uncertain ownership or opaque handles as risky. Hold addresses belonging to others, relatives, former employers or schools. Keep current employer addresses in notes and use them only when allowed for the role. Never guess an address, alter a name or source third-party phone numbers.

For still_looking, check the original job before another lookup. Report a missing address only after a confirmed miss. Distinguish missing profiles, timeouts and unchecked results. For over_monthly_limit, report the unchecked count and next monthly reset. Keep the missing list available, explain holds and continue with eligible recipients within scope. Offer alternatives if all are confirmed misses. Lookup grants no permission to send.