# Files to candidates as expiring links

Decision (maintainer, 12-11 card): our mail goes out through the outreach mail service, which
takes no attachments, so a file the recruiter or role sends a candidate goes out as a link to our
own expiring copy, with no Google Drive or other connection.

## What already exists

- Role files are artifacts in private storage (`ArtifactStore`, Supabase Storage in production),
  readable only through a signed-in RPC (`readActorArtifact`, `roleArtifactAccess`).
- The Gmail list send takes `attachmentArtifactId` per email and pins the reviewed file on its card
  by id, version, size and SHA-256 (`gmail-role-attachment.ts`, `gmail-batch.ts`); the "Role
  documents" skill already says the approval card must show the exact file that goes out.
- One reply route for the outreach mailbox: `replies.prepare` (single reply, follow-up forward) and
  the list card built from it (`instantly-reply-batch.ts`).
- Signed values: webhook signatures use HMAC-SHA256 (`webhook-signature.ts`); the screen proxy
  uses an HMAC capability path.

## Design

Industry pattern: an unguessable, signed, expiring capability URL to a private object (S3 / GCS
presigned URLs, Supabase `createSignedUrl`, Dropbox and Google "anyone with the link"). We serve it
from our own domain rather than the storage host, so the candidate sees our address, the storage
vendor stays hidden, and the link keeps working if storage moves.

1. **Pick the file the same way as Gmail.** The reply tool and its list card take the same
   `attachmentArtifactId` per message. Prepare reads the file with the existing actor read and the
   conversation's file access (`readActorArtifact`, `roleArtifactAccess`), limited to the saved
   document types (PDF, Word, text, Markdown, CSV, images) whose bytes match their type. The card's
   evidence pins id, version, size and hash, and the candidate's sharing decision on that file is
   checked before the card opens and again before dispatch (`material-sharing.ts`).
2. **The link is part of the approved message.** Prepare mints the link and appends one line to the
   body, `<file name>: <url>`, so the card shows exactly what the candidate receives; approval covers
   it like any other text (P17). No prose is added by code. An HTML version of the body is dropped,
   so what is sent is the plain text the card shows.
3. **The token** is `base64url(payload).base64url(HMAC-SHA256)`, with payload `{artifact id, space
   id, SHA-256, expiry}`. The key is derived from the existing `ENCRYPTION_KEY` (HKDF, label
   `rakazo-file-link-v1`), so no new secret is needed. The default lifetime is 30 days.
4. **Serving.** `GET /api/files/:token` (the public listener already passes `/api/*`) checks the
   signature and expiry, then that the artifact still exists in that space with the same hash, and
   streams it with:
   - `Content-Disposition: inline; filename*=…`
   - `Content-Type` from the saved type
   - `X-Content-Type-Options: nosniff`
   - `Content-Security-Policy: sandbox`
   - `Cache-Control: private, no-store`
   - `X-Robots-Tag: noindex`
   - `Referrer-Policy: no-referrer`

   Anything else gets the same 404. The route is rate-limited per link and per address with
   the existing `RateWindow`.
5. **Revoking a link.** Deleting the file version kills its links, because the hash no longer matches.
6. **Who can open it.** Anyone with the link, no account, until it expires. That is the same exposure
   as an email attachment, which can be forwarded.

## Deliverability

- The link points at our product domain over HTTPS: one link, no shortener, no redirect chain.
- Links go only in replies and follow-ups to people already in conversation, never in first cold
  campaign emails. First emails stay link-free, which is the standard cold-email advice. This plan
  does not change the campaign step.

## Not in scope

- Google Drive.
- Per-candidate open tracking. It could be added later from the route's log.
- Links in first campaign emails.

## Tests

- **Unit tests:** token sign and verify (tampered, expired, other space), and the route's 404 cases
  and headers.
- **Postgres test:** prepare pins the file and puts the link line in the stored body, and the sent
  body equals the approved one.
- **Journey:** extend `follow-up-to-contacted`. The recruiter asks to send the JD PDF to a contacted
  person, the card shows the link line, and the emulated outbox body carries it. After deploy, one
  stage send to an internal wekruit.com contact checks that the link opens signed out.
