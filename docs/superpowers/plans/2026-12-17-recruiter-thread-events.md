# Keep runtime diagnostics out of recruiter conversations

The thread stream currently returns stored tool audits, including their error details.
The browser discards them too late. Use the same separation as the operator-only
run trace and the closed activities in core/live-work. Follow the
[OWASP error handling guidance](https://cheatsheetseries.owasp.org/cheatsheets/Error_Handling_Cheat_Sheet.html)
to retain diagnostics on the server while giving callers a safe recovery action.

1. Reproduce a normal saved-candidate read and a failed one in the router suite.
   Inspect the serialized subscription, reconnect, and saved thread response.
2. Project activity and completion fields at the client boundary. Preserve user
   content, card state, matching call identities, and retry or reconnect actions.
   Leave the stored audit records and the separately authorized trace unchanged.
3. Run the focused router, projection, and live work checks. Validate the integrated
   build with the same fixtures before the release owner deploys it to staging.
