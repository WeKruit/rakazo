import { vi } from "vitest";

type Row = {
  id: string;
  email: string;
  spaceId: string;
  userId: string;
  mcpServerId: string | null;
  displayName: string;
  domain: string;
  attached: boolean;
  emailProvider: number | null;
  defaultAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function matches(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([field, want]) => {
    if (want === undefined) return true;
    const value = row[field as keyof Row];
    if (want && typeof want === "object" && !(want instanceof Date)) {
      const filter = want as { equals?: unknown; mode?: string; not?: unknown; in?: unknown[] };
      if ("equals" in filter)
        return filter.mode === "insensitive"
          ? String(value).toLowerCase() === String(filter.equals).toLowerCase()
          : value === filter.equals;
      if ("not" in filter) return value !== filter.not;
      if ("in" in filter) return filter.in!.includes(value);
      throw new Error(`fake sending mailboxes: no filter ${Object.keys(filter)}`);
    }
    return value === want;
  });
}

/**
 * An in-memory `recruitingSendingMailbox` delegate for unit-test fakes, found with the same
 * where-shapes the sender code uses.
 */
export function fakeSendingMailboxes() {
  const rows: Row[] = [];
  const byOrder = (a: Row, b: Row) =>
    a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
  const delegate = {
    findFirst: vi.fn(
      async ({ where, orderBy }: { where?: Record<string, unknown>; orderBy?: unknown }) => {
        const found = rows.filter((row) => matches(row, where));
        if ((orderBy as { defaultAt?: string } | undefined)?.defaultAt === "desc")
          found.sort((a, b) => (b.defaultAt?.getTime() ?? 0) - (a.defaultAt?.getTime() ?? 0));
        return found[0] ?? null;
      },
    ),
    findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> } = {}) =>
      rows.filter((row) => matches(row, where)).sort(byOrder),
    ),
    count: vi.fn(
      async ({ where }: { where?: Record<string, unknown> } = {}) =>
        rows.filter((row) => matches(row, where)).length,
    ),
    upsert: vi.fn(
      async ({
        where,
        create,
      }: {
        where: { id: string };
        create: Omit<Row, "updatedAt" | "defaultAt"> & { defaultAt?: Date | null };
      }) => {
        const existing = rows.find((row) => row.id === where.id);
        if (existing) return existing;
        // The address is unique, as in the schema.
        if (rows.some((row) => row.email === create.email))
          throw new Error("Unique constraint failed on the constraint: `recruiting_sending_mailboxes_email_key`");
        const row = { defaultAt: null, ...create, updatedAt: new Date() } as Row;
        rows.push(row);
        return row;
      },
    ),
    updateMany: vi.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, data, { updatedAt: new Date() });
        return { count: found.length };
      },
    ),
  };
  /** A sender the account already has, for a test's starting state. */
  const seed = (row: Partial<Row> & { email: string }) => {
    const value: Row = {
      id: `sender-${rows.length}`,
      spaceId: "space",
      userId: "owner",
      mcpServerId: "source",
      displayName: "",
      domain: row.email.split("@")[1] ?? "",
      attached: false,
      emailProvider: null,
      defaultAt: null,
      createdAt: new Date(rows.length),
      updatedAt: new Date(),
      ...row,
    };
    rows.push(value);
    return value;
  };
  return { rows, delegate, seed };
}
