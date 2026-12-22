import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Actor } from "@rakazo/contracts";
import { batchableRead, createReadBatcher } from "./actor-read-batch.js";
import type { DbClientOptions } from "./client.js";
import { createPool, PrismaClient } from "./client.js";

type Identity = Pick<Actor, "userId" | "spaceId">;
type Adapter = Awaited<ReturnType<PrismaPg["connect"]>>;
type Query = Parameters<Adapter["queryRaw"]>[0];
type Transaction = Awaited<ReturnType<Adapter["startTransaction"]>>;
export const actorPreferenceRlsTables = ["ai_data_consents", "notification_preferences"] as const;
/** A user's own rows in any Space they belong to (credentials and devices follow the person). */
export const actorUserRlsTables = [
  "secrets",
  "user_model_credentials",
  "user_voice_credentials",
  "push_tokens",
  "sending_mailbox_assignments",
] as const;
/** Rows every member of the active Space shares, with the team computer's children. */
export const actorSpaceRlsTables = [
  "action_approval_rules",
  "agent_secrets",
  "bot_deletions",
  "computers",
  "computer_updates",
  "computer_execution_leases",
  "boards",
  "tickets",
  "ticket_comments",
] as const;
export const actorRlsTables = [
  ...actorPreferenceRlsTables,
  ...actorUserRlsTables,
  ...actorSpaceRlsTables,
  "artifacts",
  "received_file_receipts",
  "messages",
  "recruiting_roles",
  "recruiting_role_revisions",
  "recruiting_candidates",
  "recruiting_calibration_rounds",
  "recruiting_search_requests",
  "threads",
  "runs",
  "external_effects",
  "events",
  "recruiting_crm_roles",
  "recruiting_crm_contacts",
  "recruiting_crm_messages",
  "recruiting_crm_sync_progress",
  "recruiting_crm_campaigns",
  "recruiting_crm_leads",
  "recruiting_crm_workspace_attachments",
  "recruiting_reminders",
  "recruiting_candidate_notes",
  "recruiting_saved_profiles",
  "recruiting_contact_tags",
  "recruiting_contact_people",
  "recruiting_contact_person_roles",
  "recruiting_contact_people_builds",
  "recruiting_contact_people_pending",
  "recruiting_campaign_interest",
  "recruiting_inbox_initializations",
  "recruiting_inbox_cursors",
  "recruiting_inbox_messages",
  "recruiting_interview_reads",
  "recruiting_interview_events",
  "recruiting_inbox_index_progress",
  "recruiting_assessments",
  "recruiting_candidate_pages",
  "recruiting_candidate_occurrences",
  "recruiting_crm_imports",
  "recruiting_replies",
  "recruiting_crm_role_contacts",
  "agent_skills",
  "agent_skill_revisions",
  "bot_mcp_servers",
  "bot_secrets",
  "bot_sections",
  "bots",
  "capability_installs",
  "chat_groups",
  "connections",
  "conversation_sessions",
  "mcp_oauth_sessions",
  "mcp_servers",
  "memory_documents",
  "model_oauth_sessions",
  "recruiting_crm_sync_passes",
  "routines",
  "scratchpad_items",
  "space_model_preferences",
  "space_voice_preferences",
  "taught_skills",
  "usage_records",
  "session_entries",
  "session_inputs",
  "session_list_elements",
  "session_usage",
  "session_values",
  "memory_revisions",
  "message_embeddings",
  "chat_group_members",
  "recruiting_role_campaigns",
  "recruiting_sending_mailboxes",
  "child_jobs",
  "cloud_agents",
  "external_conversations",
  "external_messages",
  "messaging_identities",
  "messaging_link_codes",
  "messaging_channels",
  "messaging_channel_members",
  "messaging_outbound",
] as const;
const protectedSqlNames = actorRlsTables.map((name) => `'${name}'`).join(", ");
const identity = new AsyncLocalStorage<Readonly<Identity>>();

/** Bind lazy iterators too: consuming an RPC stream happens after its middleware returns. */
export async function withDatabaseActor<T extends { output: unknown }>(
  actor: Identity,
  run: () => Promise<T>,
): Promise<T> {
  const scope = Object.freeze({ userId: actor.userId, spaceId: actor.spaceId });
  if (!scope.userId || !scope.spaceId) throw new Error("Database actor is required");
  const result = await identity.run(scope, run);
  const output = result.output;
  if (output && typeof output === "object" && Symbol.asyncIterator in output) {
    const iterator = (output as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    return {
      ...result,
      output: {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: (...args: [] | [unknown]) => identity.run(scope, () => iterator.next(...args)),
        return: async (value: unknown) =>
          identity.run(
            scope,
            () => iterator.return?.(value) ?? Promise.resolve({ done: true, value }),
          ),
        throw: async (error: unknown) =>
          identity.run(scope, () =>
            iterator.throw ? iterator.throw(error) : Promise.reject(error),
          ),
      },
    };
  }
  return result;
}

function actorIdentity() {
  const actor = identity.getStore();
  if (!actor) throw new Error("Protected database access requires an actor");
  return actor;
}

const sql = (statement: string): Query => ({ sql: statement, args: [], argTypes: [] });
async function bindIdentity(tx: Transaction, actor: Identity, readOnly = false) {
  await tx.executeRaw({
    sql: `SELECT set_config('app.user_id', $1, true), set_config('app.space_id', $2, true)${
      readOnly ? ", set_config('transaction_read_only', 'on', true)" : ""
    }`,
    args: [actor.userId, actor.spaceId],
    argTypes: [
      { scalarType: "string", arity: "scalar" },
      { scalarType: "string", arity: "scalar" },
    ],
  });
}

/** Restricted-role client: never falls back to the auth/background database identity. */
export function createActorDb(connectionString: string, options: DbClientOptions = {}) {
  const pool = createPool(connectionString, { ...options, pipeline: true });
  const base = new PrismaPg(pool);
  const adapter = {
    provider: "postgres" as const,
    adapterName: base.adapterName,
    async connect() {
      const inner = await base.connect();
      const role = await inner.queryRaw(
        sql(`SELECT r.rolsuper, r.rolbypassrls,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relname IN (${protectedSqlNames}, 'home_authority_tombstones', 'home_authority_cutover')
          AND pg_has_role(current_user, c.relowner, 'MEMBER'))
        OR EXISTS (SELECT 1 FROM pg_roles privileged WHERE (privileged.rolsuper OR privileged.rolbypassrls)
          AND pg_has_role(current_user, privileged.oid, 'MEMBER'))
        FROM pg_roles r WHERE r.rolname=current_user`),
      );
      if (role.rows.length !== 1 || role.rows[0]?.some(Boolean)) {
        await inner.dispose();
        throw new Error("Protected database role must not own protected tables or bypass RLS");
      }
      // Another permissive policy widens this role's rows only when it is for PUBLIC (0) or for a role
      // this one is a member of; other services sharing the database have policies for their own roles.
      const policies = await inner.queryRaw(
        sql(`SELECT count(*)::int FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        AND c.relname IN (${protectedSqlNames}) AND c.relrowsecurity
        AND EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace fn ON fn.oid=f.pronamespace
          WHERE fn.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0
          AND NOT f.prosecdef AND f.provolatile='s' AND f.proconfig @> ARRAY['search_path=pg_catalog'])
        AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='rakazo_actor_isolation')
        AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive AND p.polname<>'rakazo_actor_isolation'
          AND NOT (p.polname='rakazo_actor_share' AND p.polcmd='r')
          AND EXISTS (SELECT 1 FROM unnest(p.polroles) applies(role)
            WHERE CASE WHEN applies.role=0 THEN true ELSE pg_has_role(current_user, applies.role, 'MEMBER') END))`),
      );
      if (policies.rows[0]?.[0] !== actorRlsTables.length) {
        await inner.dispose();
        throw new Error("Protected database requires the first-batch RLS policies");
      }
      const internal = await inner.queryRaw(
        sql(`SELECT count(*)::int FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        AND c.relname IN ('home_authority_tombstones', 'home_authority_cutover') AND c.relrowsecurity
        AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid)`),
      );
      if (internal.rows[0]?.[0] !== 2) {
        await inner.dispose();
        throw new Error("Protected database requires system-only home authority metadata");
      }
      async function startTransaction(level?: Parameters<Adapter["startTransaction"]>[0]) {
        const actor = actorIdentity();
        const tx = await inner.startTransaction(level);
        try {
          await bindIdentity(tx, actor);
          return tx;
        } catch (error) {
          try {
            await tx.executeRaw(sql("ROLLBACK"));
          } finally {
            await tx.rollback();
          }
          throw error;
        }
      }
      async function standalone<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
        const actor = actorIdentity();
        // BEGIN must complete on the exclusively checked-out native transaction.
        const tx = await inner.startTransaction();
        try {
          // Both public adapter calls enqueue synchronously before their first
          // await in the pinned PrismaPg version. pg's public pipeline sends SET
          // first, then the parameterized business query, on this same client.
          // Drain both outcomes before rollback/release; never enqueue COMMIT
          // until parameter binding and result decoding have both succeeded.
          const [bound, queried] = await Promise.allSettled([
            bindIdentity(tx, actor),
            Promise.resolve().then(() => run(tx)),
          ]);
          if (bound.status === "rejected") throw bound.reason;
          if (queried.status === "rejected") throw queried.reason;
          const result = queried.value;
          await tx.executeRaw(sql("COMMIT"));
          await tx.commit();
          return result;
        } catch (error) {
          try {
            await tx.executeRaw(sql("ROLLBACK"));
          } finally {
            await tx.rollback();
          }
          throw error;
        }
      }
      const read = createReadBatcher<Readonly<Identity>>({
        async open(actor) {
          const tx = await inner.startTransaction();
          // Enqueued before any read on this session; a failed bind aborts the transaction, so
          // every read behind it is refused and runs again on its own.
          bindIdentity(tx, actor, true).catch(() => undefined);
          return tx;
        },
        alone: (query) => standalone((tx) => tx.queryRaw(query)),
      });
      return {
        provider: "postgres" as const,
        adapterName: inner.adapterName,
        queryRaw: (query: Query) =>
          batchableRead(query.sql)
            ? read(actorIdentity(), query)
            : standalone((tx) => tx.queryRaw(query)),
        executeRaw: (query: Query) => standalone((tx) => tx.executeRaw(query)),
        startTransaction,
        executeScript: async () => {
          throw new Error("Protected database cannot execute migration scripts");
        },
        getConnectionInfo: () => inner.getConnectionInfo(),
        dispose: () => inner.dispose(),
      };
    },
  };
  const prisma = new PrismaClient({
    adapter,
    transactionOptions: { timeout: 15_000, maxWait: 5_000 },
  });
  return { prisma, pool };
}
