import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createDb } from "@rakazo/db";
import { expect, it } from "vitest";
import { InstantlyEmulator } from "@rakazo/providers/instantly";
import { reconcileInstantlyReplyWebhooks } from "./mail-push.js";

const url = process.env.DATABASE_URL;
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !url)(
  "serializes two services registering the same new campaign in PostgreSQL",
  async () => {
    const api = createDb(url!);
    const worker = createDb(url!);
    const provider = new InstantlyEmulator([]);
    const options = {
      apiKey: "local-only",
      apiUrl: "https://new-role.example.test",
      fetch: async (url: URL, init: RequestInit) => {
        const response = await provider.fetch(url, init);
        // Both processes could otherwise read the empty list before either creates the hook.
        if (init.method === "GET") await delay(20);
        return response;
      },
    };
    const campaign = randomUUID();
    try {
      const results = await Promise.all(
        [api, worker].map(({ prisma }) =>
          reconcileInstantlyReplyWebhooks(prisma, options, campaign),
        ),
      );
      expect(results).toEqual(
        expect.arrayContaining([
          { added: 0, removed: 0, resumed: 0 },
          { added: 1, removed: 0, resumed: 0 },
        ]),
      );
    } finally {
      await Promise.all(
        [api, worker].map(async ({ prisma, pool }) => {
          await prisma.$disconnect();
          await pool.end();
        }),
      );
    }
  },
);
