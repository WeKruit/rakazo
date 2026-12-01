import type { GoogleCalendarEmulator } from "@rakazo/adapters";

const internalGuest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9._%+-]+@(?:[a-z0-9-]+\.)*example\.test$/i.test(value);

export async function handleCalendarFixture(
  request: Request,
  calendar: Pick<GoogleCalendarEmulator, "events" | "invitations" | "respondToInvitation">,
  consent: (url: string) => string,
) {
  const headers = { "cache-control": "no-store" };
  try {
    const guest = new URL(request.url).searchParams.get("guest");
    if (guest !== null && !internalGuest(guest))
      throw Error("An isolated guest mailbox is required");
    if (request.method === "GET")
      return Response.json(guest ? calendar.invitations(guest) : calendar.events(), { headers });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const input = (await request.json()) as Record<string, unknown>;
    if (guest) {
      if (typeof input.invitationId !== "string" || typeof input.responseStatus !== "string")
        throw Error("An invitation and RSVP are required");
      return Response.json(
        calendar.respondToInvitation(guest, input.invitationId, input.responseStatus),
        { headers },
      );
    }
    if (typeof input.authorizationUrl !== "string") throw Error("Missing authorization URL");
    return Response.json({ redirect: consent(input.authorizationUrl) }, { headers });
  } catch (error) {
    return Response.json({ message: String(error) }, { status: 400, headers });
  }
}
