import { connectorToolRequiresApproval } from "@rakazo/core";
import { z } from "zod";

/** Shared-stage recipients are checked immediately before their delivery provider is called. */
export function stageDeliveryRestricted(): boolean {
  return (
    process.env.RAKAZO_INTERNAL_DELIVERY_ONLY === "true" ||
    process.env.RAKAZO_RELEASE_PROFILE === "staging"
  );
}

export function requireInternalRecipients(addresses: unknown[]): void {
  if (!stageDeliveryRestricted()) return;
  // The one test mailbox of our own that answers as a candidate in stage journeys (P17); exact match.
  const also = process.env.RAKAZO_INTERNAL_DELIVERY_ALSO?.trim().toLowerCase();
  if (
    !addresses.every(
      (address) =>
        typeof address === "string" &&
        z.email().safeParse(address).success &&
        (address.toLowerCase().endsWith("@wekruit.com") ||
          (Boolean(also) && address.trim().toLowerCase() === also)),
    )
  ) {
    throw new Error(
      "Shared staging delivery requires a verified @wekruit.com address for every recipient.",
    );
  }
}

type Fields = Record<string, unknown>;

export async function checkStageCalendarGuests(
  tool: string,
  args: Fields,
  readEvent: () => Promise<Fields>,
): Promise<void> {
  if (
    !stageDeliveryRestricted() ||
    ![
      "create_event",
      "update_event",
      "delete_event",
      "respond_to_event",
    ].includes(tool)
  )
    return;
  const addresses: unknown[] = [];
  for (const key of [
    "attendees",
    "attendeeEmails",
    "addedAttendees",
    "removedAttendeeEmails",
  ]) {
    const values = args[key];
    if (values === undefined) continue;
    if (!Array.isArray(values))
      throw new Error("Cannot verify calendar guests.");
    addresses.push(
      ...values.map((value) =>
        typeof value === "string" ? value : value?.email,
      ),
    );
  }
  if (args.calendarId && args.calendarId !== "primary")
    addresses.push(args.calendarId);
  if (tool !== "create_event") {
    const existing = await readEvent();
    if (
      typeof args.eventId !== "string" ||
      existing.id !== args.eventId ||
      existing.attendeesOmitted === true ||
      (existing.attendees !== undefined && !Array.isArray(existing.attendees))
    )
      throw new Error("Cannot verify existing calendar guests.");
    for (const guest of (existing.attendees ?? []) as { email?: string }[])
      addresses.push(guest?.email);
    if (existing.organizer)
      addresses.push((existing.organizer as { email?: string }).email);
    else if (tool === "respond_to_event")
      throw new Error("Cannot verify the invitation organizer.");
  }
  requireInternalRecipients(addresses);
}

/** Other integrations may read. Sending belongs to the provider routes that verify destinations. */
export function requireStageConnectorRead(
  name: string,
  readOnly?: boolean,
): void {
  if (
    stageDeliveryRestricted() &&
    connectorToolRequiresApproval(name.replaceAll("-", "_"), readOnly)
  ) {
    throw new Error(
      "Use the reviewed recruiting delivery route on shared staging.",
    );
  }
}

const copyRecipientFields = new Set([
  "cc", "cc_address_email_list", "cc_list", "cc_emails", "cc_recipients",
  "bcc", "bcc_address_email_list", "bcc_list", "bcc_emails", "bcc_recipients",
]);

/** Campaign defaults and reply envelopes can add copy recipients independently of their lead list. */
export function checkDeliveryCopies(fields: Record<string, unknown>): void {
  for (const [key, raw] of Object.entries(fields)) {
    if (
      !copyRecipientFields.has(key.toLowerCase()) ||
      raw == null ||
      raw === ""
    )
      continue;
    const values = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? raw.split(",")
        : [raw];
    requireInternalRecipients(
      values.map((value) =>
        typeof value === "string" ? value.trim() : value?.email,
      ),
    );
  }
}
