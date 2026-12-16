# Interview meeting links

A recruiter chooses Google Meet (default) or Zoom once for all roles. The role agent owns scheduling. Guests receive a link as part of the approved Google Calendar invitation.

## Design

1. Settings and chat read `listStandingChoices` and use `setMeetingLinkChoice` on the same account record. The server resolves the preference through `planMeetingLink`. The agent may request a different link for one interview. Only the server supplies the account and revision on `externalMeeting`.
2. The registry in `recruiting/scheduling/meeting-links.ts` keeps Google Meet native to Calendar. Each external provider supplies connection lookup, guest link recognition, creation and changes. Zoom uses its [official server](https://developers.zoom.us/docs/mcp/zoom/) and [meeting fields](https://developers.zoom.us/docs/api/meetings/). The signed-in recruiter's meeting tools stay internal to scheduling.
3. The existing [SDK approval flow](https://code.claude.com/docs/en/agent-sdk/mcp) reviews guests, time and meeting link choice. A disconnected Zoom produces a card offering Google Meet. On approval the calendar operation claims the write once and checks the guest list before creating a room. A pre-send Zoom failure returns the sanitized response. The role can offer a fresh Google Meet card for the same time. The account choice stays intact.
4. Send the Zoom guest URL in both the location and description of the [calendar event](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/create_event). Preserve the reviewed text. Check the same event, guests, time and exact URL using `eventMeetingLink` before confirming. A definite calendar refusal triggers room cleanup. An uncertain delivery keeps its room for reconciliation without another send.
5. Bind an approved move or cancellation to the original booking receipt, event and account even if the preference changed. Update the existing room on a move. Delete it on cancellation. Keep both outcomes visible if only the calendar change succeeded.

## Stage verification

The release thread deploys the draft to stage. Keep production unchanged.

- Register a user-managed General app following [Zoom's OAuth instructions](https://developers.zoom.us/docs/mcp/servers/connect-to-zoom-mcp-servers/). Use the exact stage web origin with `/mcp/oauth/callback`. Check host eligibility and app access with the internal test account. External recruitment requires the applicable Marketplace distribution approval.
- Add this entry to the existing stage `MCP_OAUTH_CLIENTS` JSON in the secret store, preserving the other entries. Use the development client and the corresponding meeting scopes. Keep credentials out of code, chat, screenshots and test reports.

```json
{
  "https://mcp.zoom.us/mcp/zoom/streamable": {
    "clientId": "<stage-client-id>",
    "clientSecret": "<stage-client-secret>",
    "scopes": ["meeting:write:meeting", "meeting:update:meeting", "meeting:delete:meeting"]
  }
}
```

- A person connects Zoom once in the test recruiter's Settings. Confirm the deployed revision, Google Calendar connection and the actual Zoom tools and input schemas. Follow the [stage fixture instructions](../../../infra/acceptance/README.md) with internal test recipients only. Approve each invitation, move and cancellation on its own card.

```sh
python3 infra/modal/branch_backend.py --deployed --minutes 40 -- --staging --journeys real-calendar-book-move-cancel,real-zoom-book-move-cancel --samples 1 --out <private-output-directory>
```

- Inspect the host's Zoom account for the booked room, its new time under the same link, and deletion after cancellation. The automatic checks compare Calendar readbacks and stored Zoom outcomes. Keep independent host evidence private. Run `real-zoom-disconnected-meet` separately with a disconnected test recruiter. A skipped journey supplies no release evidence.
