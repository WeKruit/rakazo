# Outreach defaults learned from the source workflow (2026-12-18)

Goal: a new recruiter gets ready, well-shaped outreach without asking for it, sent at scale.

Source: the source product's outreach answers (its copy skill, campaign settings and reply cards),
compared with ours; the maintainer chose candidates' weekday hours as the default (12-18).

1. Spread each send over all of the account's ready addresses (Instantly rotates a campaign's
   `email_list`, https://developer.instantly.ai/api/v2/campaign/patchcampaign). New module
   `packages/adapters/src/instantly-sender-rotation.ts`, called in `sendCampaign` after the
   send-now revision check, so an approval made before the change still holds.
2. Skills (policy, maintainer-decided):
   - Write an email: first email outline (company, three or four lines on the work, pay where
     allowed, one easy ask, 120–170 words), subject `title | pay | location`, follow-ups 3 and 4
     days apart in the same thread, missing facts left out.
   - Send to people: Mon–Fri 9:00–18:00 in the candidates' time zone unless the recruiter set hours.
   - Answer candidate replies: on interest also ask when they are free, with their time zone.
   - Main (role) instructions: after the first-ten review or a shortlist, write and save the role's
     emails unasked and open the send card for shortlisted people.
3. Later: missing company info (search, then the shared admin flag), per-role reply rules card,
   one send per region when candidates span time zones.
