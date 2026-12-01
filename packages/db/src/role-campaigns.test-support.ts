import { vi } from "vitest";
import type { RoleCampaignBinding, RoleCampaignLink } from "./role-campaigns.js";

type Row = Record<string, unknown> & {
  id: string;
  key: string;
  campaignId: string;
  state: Record<string, unknown>;
};

const linkOf = (key: string): RoleCampaignLink =>
  key.endsWith(":history") ? "history" : key.includes(":campaign:") ? "sequence" : "own";

function matches(row: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([field, want]) => {
    if (want === undefined) return true;
    if (field === "AND") return (want as Record<string, unknown>[]).every((w) => matches(row, w));
    if (field === "OR") return (want as Record<string, unknown>[]).some((w) => matches(row, w));
    if (field === "NOT") return !matches(row, want as Record<string, unknown>);
    const value = row[field];
    if (field === "run")
      return Boolean(value) && matches(value as Row, want as Record<string, unknown>);
    if (want && typeof want === "object" && !(want instanceof Date)) {
      const filter = want as Record<string, unknown>;
      if ("path" in filter) {
        const path = filter.path as string[];
        const found = path.reduce<unknown>(
          (at, key) => (at as Record<string, unknown> | undefined)?.[key],
          value,
        );
        return found === filter.equals;
      }
      return Object.entries(filter).every(([op, arg]) => {
        if (op === "in") return (arg as unknown[]).includes(value);
        if (op === "not") return value !== arg;
        if (op === "startsWith") return typeof value === "string" && value.startsWith(String(arg));
        if (op === "gte") return value instanceof Date && value >= (arg as Date);
        if (op === "equals") return value === arg;
        throw new Error(`fake role campaigns: no filter ${op}`);
      });
    }
    return value === want;
  });
}

/**
 * An in-memory `recruitingRoleCampaign` delegate for unit-test fakes: rows are kept by key and
 * found with the same where-shapes the product queries use.
 */
export function fakeRoleCampaigns() {
  const rows = new Map<string, Row>();
  let next = 0;
  const find = (where: Record<string, unknown>) =>
    [...rows.values()].filter((row) => matches(row, where));
  const toRow = (data: Record<string, unknown>): Row => {
    const now = new Date();
    return {
      id: `role-campaign-${next++}`,
      runId: null,
      campaignName: null,
      eaccount: null,
      createdAt: now,
      updatedAt: now,
      ...data,
    } as unknown as Row;
  };
  const delegate = {
    findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const row = rows.get(where.key as string);
      return row && matches(row, where) ? row : null;
    }),
    findFirst: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) => find(where).at(-1) ?? null,
    ),
    findMany: vi.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
      find(where).slice(0, take),
    ),
    upsert: vi.fn(
      async ({ where, create }: { where: { key: string }; create: Record<string, unknown> }) => {
        const existing = rows.get(where.key);
        if (existing) return existing;
        const row = toRow(create);
        rows.set(row.key, row);
        return row;
      },
    ),
    update: vi.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...rows.values()].find((entry) => entry.id === where.id);
        if (!row) throw new Error("fake role campaigns: no row");
        rows.delete(row.key);
        Object.assign(row, data, { updatedAt: new Date() });
        rows.set(row.key, row);
        return row;
      },
    ),
  };
  /** Saves a role campaign as the sending tools would, for a test's starting state. */
  const seed = (
    key: string,
    binding: RoleCampaignBinding,
    owner: Partial<Row> & { roleId?: string | null; mcpServerId?: string } = {},
  ) => {
    const parts = key.split(":");
    const { campaignId, campaignName, eaccount, ...state } = binding;
    const row = toRow({
      key,
      spaceId: "w1",
      userId: "u1",
      roleId: parts[2] ?? null,
      mcpServerId: parts[1],
      link: linkOf(key),
      campaignId,
      campaignName: campaignName ?? null,
      eaccount: eaccount ?? null,
      state,
      ...owner,
    });
    rows.set(key, row);
    return row;
  };
  /** A row's binding, the way the tools read it back. */
  const binding = (key: string) => {
    const row = rows.get(key);
    if (!row) return undefined;
    return {
      ...row.state,
      campaignId: row.campaignId,
      ...(row.campaignName !== null ? { campaignName: row.campaignName } : {}),
      ...(row.eaccount !== null ? { eaccount: row.eaccount } : {}),
    } as RoleCampaignBinding & Record<string, unknown>;
  };
  return { rows, delegate, seed, binding };
}
