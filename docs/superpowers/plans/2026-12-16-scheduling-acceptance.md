# Interview scheduling acceptance

**Goal** — One delegation should lead to a reviewable next action for each candidate reply while the recruiter is away.

**Architecture** — Use the existing candidate journey, durable inbox wake, role tools and calendar approval. Follow the repository’s connector effect contract for once-only dispatch and [Google Calendar's event interval semantics](https://developers.google.com/workspace/calendar/api/v3/reference/events/list) for overlap. Simulate email and calendar locally. No provider traffic, conferencing integrations, transcription or schema changes.

1. Check fresh and returning assignments and the existing role, Main and Scheduling paths. Exercise the saved booking and rescheduling cases without automatic reviewer prompts.
2. Replay campaign and duplicate arrivals in the inbox PostgreSQL suite. Require one wake in the originating role.
3. Recheck the proposed interval and the original event on the assigned calendar before sending. Cover late approvals, occupied times, own holds, daylight saving changes and cancellation.
4. Check delayed meeting links through the same event and verify the pending state in the web tests. Keep real connector validation separate.
