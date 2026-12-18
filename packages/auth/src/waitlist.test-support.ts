type Entry = { email: string; requestedAt: Date; approvedAt: Date | null };

/** In-memory `signupWaitlistEntry` delegate for auth tests. */
export function fakeSignupWaitlist(rows = new Map<string, Entry>()) {
  return {
    rows,
    approve(email: string) {
      rows.set(email, { email, requestedAt: new Date(), approvedAt: new Date() });
    },
    delegate: {
      findUnique: async ({ where }: { where: { email: string } }) => rows.get(where.email) ?? null,
      upsert: async ({
        where,
        create,
      }: {
        where: { email: string };
        create: { email: string };
      }) => {
        const existing = rows.get(where.email);
        if (existing) return existing;
        const row = { email: create.email, requestedAt: new Date(), approvedAt: null };
        rows.set(row.email, row);
        return row;
      },
    },
  };
}
