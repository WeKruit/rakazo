// All mail/calendar calls made by the regular API or a replacement job worker use
// one mailbox service held by the test, including service reads after the restart.
export function productMailTransport(origin) {
  if (new URL(origin).hostname !== "127.0.0.1") throw Error("The test mailbox must use loopback");
  return {
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    fetch: async (input, init) => {
      const original = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url,
      );
      const hostname = new Headers(init?.headers).get("host")?.split(":")[0] || original.hostname;
      const path =
        hostname === "mcp.instantly.ai"
          ? "/mail"
          : hostname === "api.instantly.ai"
            ? "/instantly" + original.pathname
            : hostname === "calendarmcp.googleapis.com"
              ? "/calendar"
              : null;
      if (!path) throw Error("No synthetic provider exists for " + hostname);
      const headers = new Headers(init?.headers);
      headers.delete("host");
      const response = await fetch(origin + path + original.search, { ...init, headers });
      if (
        process.env.FIXTURE_HOLD_ACCEPTED_REPLY === "1" &&
        response.ok &&
        (path.endsWith("/emails/reply") ||
          (path === "/mail" && String(init?.body).includes('"name":"reply_to_email"')))
      ) {
        // The synthetic service has accepted the email. The worker cannot see its receipt.
        await new Promise(() => {});
      }
      return response;
    },
  };
}

if (import.meta.main) {
  const { startWorker } = await import("../../../apps/worker/src/index.ts");
  await startWorker(productMailTransport(process.env.LAUNCH_MAIL_PROVIDER_URL));
}
