import { randomUUID } from "node:crypto";
import { bootstrapUserSpace } from "./bootstrap-user.js";
import { recordRecruitingProfileView, openRecruitingRoleInTransaction } from "./recruiting.js";
import { ensureStageCandidateProfiles } from "./recruiting-stage-contacts.js";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  actorPreferenceRlsTables,
  actorRlsTables,
  actorSpaceRlsTables,
  actorUserRlsTables,
  createActorDb,
  withDatabaseActor,
} from "./actor-db.js";
import { READ_BATCH_IDLE_MS } from "./actor-read-batch.js";
import { createDb } from "./client.js";
import { createSpaceForMember } from "./spaces.js";
import { ownAccountDisplayName, IsolationError } from "./scope.js";
import { createRecruitingCandidateNote, listRecruitingCandidateNotes, updateRecruitingCandidateNote } from "./recruiting-candidate-notes.js";
import { accountSpend, seesOperatorSpend } from "./usage.js";
import { claimConversationNotification, recordDesktopActivity } from "./notifications.js";

const url = process.env.RLS_TEST_DATABASE_URL;
const suite = url ? describe.sequential : describe.skip;
suite("first-batch RLS with a real restricted role", () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const role = `rls_test_${suffix}`;
  const rolePassword = randomUUID();
  const actors = ["a", "b"].map((name) => ({
    userId: `rls-${name}-${suffix}`,
    spaceId: `rls-space-${name}-${suffix}`,
  }));
  let admin: ReturnType<typeof createDb>;
  let restricted: ReturnType<typeof createActorDb>;
  let sql: Pool;
  const idle = () => new Promise((resolve) => setTimeout(resolve, READ_BATCH_IDLE_MS + 20));
  const run = async <T>(index: number, action: () => Promise<T>) =>
    (await withDatabaseActor(actors[index]!, async () => ({ output: await action() }))).output;
  // Every row of a table as JSON: a generated search column (tsvector) has no Prisma decoding.
  const tableRows = async (table: string) =>
    (
      await restricted.prisma.$queryRawUnsafe<{ row: Record<string, unknown> }[]>(
        `SELECT to_jsonb(t) - 'search_doc' AS row FROM "${table}" t`,
      )
    ).map(({ row }) => row);
  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
      !target.pathname.startsWith("/rakazo_a2_rls")
    )
      throw new Error("RLS tests require a dedicated local synthetic database");
    sql = new Pool({ connectionString: url, max: 1 });
    await sql.query(
      await readFile(new URL("../prisma/rls/first-batch.sql", import.meta.url), "utf8"),
    );
    // Prove both installation paths: explicit rollout first, then the additive migration alone.
    for (const table of ["recruiting_inbox_initializations", "recruiting_inbox_cursors"]) {
      const policy = await sql.query(
        `SELECT c.relrowsecurity FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
         WHERE c.relname=$1 AND p.polname='rakazo_actor_isolation'`,
        [table],
      );
      expect(policy.rows).toEqual([{ relrowsecurity: true }]);
      await sql.query(`DROP POLICY IF EXISTS rakazo_actor_isolation ON "${table}"`);
      await sql.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
    }
    await sql.query(
      await readFile(
        new URL(
          "../prisma/migrations/20261101130000_recruiting_inbox_actor_rls/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await sql.query("DROP POLICY rakazo_actor_isolation ON recruiting_profile_companies");
    await sql.query("ALTER TABLE recruiting_profile_companies DISABLE ROW LEVEL SECURITY");
    await sql.query(
      await readFile(
        new URL(
          "../prisma/migrations/20261214140002_recruiting_companies_actor_access/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await sql.query("DROP POLICY rakazo_actor_isolation ON recruiting_inbox_messages");
    await sql.query("ALTER TABLE recruiting_inbox_messages DISABLE ROW LEVEL SECURITY");
    const projectionMigration = await readFile(
      new URL(
        "../prisma/migrations/20261101150000_recruiting_inbox_projection/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await sql.query(projectionMigration.slice(projectionMigration.indexOf("DO $rls$")));
    // Mail a conversation sent outside a role then extends the same policy, as deploys apply it.
    const conversationMigration = await readFile(
      new URL(
        "../prisma/migrations/20261126170000_recruiting_inbox_conversation_mail/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await sql.query(conversationMigration.slice(conversationMigration.indexOf("DO $rls$")));
    await sql.query("DROP POLICY rakazo_actor_isolation ON recruiting_inbox_index_progress");
    await sql.query("ALTER TABLE recruiting_inbox_index_progress DISABLE ROW LEVEL SECURITY");
    const indexMigration = await readFile(
      new URL(
        "../prisma/migrations/20261101160000_recruiting_inbox_background_index/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await sql.query(indexMigration.slice(indexMigration.indexOf("DO $rls$")));
    // The remaining user tables: their migration alone reinstalls every policy the rollout made.
    // A table a later migration drops (20261129230000 drops space_memory_configs) is left out.
    const userTablesMigration = (
      await readFile(
        new URL(
          "../prisma/migrations/20261129180000_actor_rls_user_tables/migration.sql",
          import.meta.url,
        ),
        "utf8",
      )
    ).replace(/ALTER TABLE space_memory_configs ENABLE[\s\S]*?(?=\n\s*ALTER TABLE )/, "");
    for (const [, table] of userTablesMigration.matchAll(/ALTER TABLE (\w+) ENABLE/g)) {
      await sql.query(`DROP POLICY IF EXISTS rakazo_actor_isolation ON "${table}"`);
      await sql.query(`DROP POLICY IF EXISTS rakazo_actor_share ON "${table}"`);
      await sql.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
    }
    await sql.query("DROP FUNCTION public.rakazo_actor_shared_routine_bot(text)");
    await sql.query(userTablesMigration);
    // The remaining user tables: their migration alone reinstalls the policies the rollout made.
    const remainingMigration = await readFile(
      new URL(
        "../prisma/migrations/20261130050000_actor_rls_remaining_user_tables/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const [, table] of remainingMigration.matchAll(/ALTER TABLE (\w+) ENABLE/g)) {
      await sql.query(`DROP POLICY rakazo_actor_isolation ON "${table}"`);
      await sql.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
    }
    await sql.query(remainingMigration);
    // The 11-29 tables: their migration alone reinstalls the policies the rollout made.
    for (const table of [
      "recruiting_role_campaigns",
      "recruiting_sending_mailboxes",
      "child_jobs",
    ]) {
      await sql.query(`DROP POLICY IF EXISTS rakazo_actor_isolation ON "${table}"`);
      await sql.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
    }
    await sql.query(
      await readFile(
        new URL(
          "../prisma/migrations/20261130040000_actor_rls_campaigns_mailboxes_child_jobs/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await sql.query(
      await readFile(
        new URL(
          "../prisma/migrations/20261130030000_actor_cross_account_facts/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await sql.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${rolePassword}'`);
    await sql.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await sql.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
    );
    await sql.query(`REVOKE ALL ON public."user" FROM ${role}`);
    await sql.query(`GRANT EXECUTE ON FUNCTION public.rakazo_account_display_name(text) TO ${role}`);
    await sql.query(`GRANT EXECUTE ON FUNCTION public.rakazo_account_operator(text, text) TO ${role}`);
    await sql.query(`GRANT EXECUTE ON FUNCTION public.rakazo_queue_contact_people_build(text, text, boolean, text) TO ${role}`);
    // An existing actor role has table grants from its original installation.
    // Reapply the new table's migration policy with exactly those pre-upgrade ACLs.
    await sql.query(`REVOKE ALL ON agent_skill_revisions FROM ${role}`);
    const skillGrants = () =>
      sql
        .query(
          `SELECT has_table_privilege($1, 'public.agent_skills', 'SELECT') AS parent,
              has_table_privilege($1, 'public.agent_skill_revisions', 'SELECT') AS history,
              has_table_privilege($1, 'public.agent_skill_revisions', 'INSERT,UPDATE,DELETE') AS write`,
          [role],
        )
        .then((result) => result.rows[0]);
    expect(await skillGrants()).toEqual({ parent: true, history: false, write: false });
    await sql.query("DROP POLICY rakazo_actor_isolation ON agent_skill_revisions");
    await sql.query("ALTER TABLE agent_skill_revisions DISABLE ROW LEVEL SECURITY");
    const skillMigration = await readFile(
      new URL(
        "../prisma/migrations/20261201210000_agent_skill_role_scope/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const policyStart = skillMigration.indexOf("DO $rls$");
    await sql.query(
      skillMigration.slice(
        policyStart,
        skillMigration.indexOf("$rls$;", policyStart) + "$rls$;".length,
      ),
    );
    expect(await skillGrants()).toEqual({ parent: true, history: true, write: false });
    admin = createDb(url!, { poolMax: 1 });
    for (const actor of actors) {
      const { userId, spaceId } = actor;
      await admin.prisma.user.create({
        data: { id: userId, name: "Synthetic RLS", email: `${userId}@example.test` },
      });
      await admin.prisma.organization.create({
        data: { id: spaceId, name: "Synthetic RLS", slug: spaceId, createdAt: new Date() },
      });
      await admin.prisma.space.create({
        data: { id: spaceId, organizationId: spaceId, name: "Synthetic RLS", isDefault: true },
      });
      await admin.prisma.member.create({
        data: {
          id: userId,
          organizationId: spaceId,
          userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await admin.prisma.bot.create({
        data: { id: userId, userId, spaceId, name: "Synthetic", color: "blue" },
      });
      await admin.prisma.thread.create({ data: { id: userId, userId, spaceId, botId: userId, nextEventSeq: 2 } });
      await admin.prisma.message.create({
        data: { id: userId, threadId: userId, seq: 1, role: "user", blocks: [] },
      });
      await admin.prisma.artifact.create({
        data: {
          id: userId,
          userId,
          spaceId,
          name: "Synthetic",
          mimeType: "text/plain",
          size: 1,
          hash: "a".repeat(64),
          storageKey: userId,
          receivedMailSource: { part: "fixture" },
        },
      });
      await admin.prisma.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            id: userId,
            spaceId,
            userId,
            sourceThreadId: userId,
            title: "Synthetic role",
            revision: 1,
            currentRevisionId: userId,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: userId,
            roleId: userId,
            revision: 1,
            criteria: [],
            sourceRefs: [],
            preferences: [],
            definitionQuestions: [],
          },
        });
      });
    }
    for (const actor of actors) {
      await admin.prisma.recruitingCandidate.create({
        data: { roleId: actor.userId, candidateKey: "synthetic" },
      });
      await admin.prisma.recruitingSearchRequest.create({
        data: {
          roleId: actor.userId,
          sourceMessageId: actor.userId,
          sourceSeq: 1,
          target: 2,
          afterRound: 0,
        },
      });
      await admin.prisma.recruitingCalibrationRound.create({
        data: {
          id: actor.userId,
          roleId: actor.userId,
          round: 1,
          candidateKeys: ["synthetic"],
          effectId: actor.userId,
        },
      });
    }
    // A person's assigned mailboxes are written by the deployment owner's privileged action.
    for (const actor of actors)
      await admin.prisma.sendingMailboxAssignment.create({
        data: {
          email: `${actor.userId}@assigned.example.test`,
          userId: actor.userId,
          assignedByUserId: actor.userId,
        },
      });
    target.username = role;
    target.password = rolePassword;
    restricted = createActorDb(target.href, { poolMax: 1 });
    await restricted.prisma.$connect();
    for (const [index, { userId: id, spaceId }] of actors.entries()) {
      await run(index, async () => {
        const now = new Date();
        const db = restricted.prisma;
        const owner = { userId: id, spaceId };
        await db.recruitingContactTag.create({
          data: { spaceId, ownerUserId: id, personKey: "synthetic", tag: "synthetic" },
        });
        await db.recruitingInboxIndexProgress.create({ data: { userId: id, spaceId } });
        await db.$executeRaw`INSERT INTO recruiting_inbox_initializations (user_id, space_id) VALUES (${id}, ${spaceId})`;
        await db.$executeRaw`INSERT INTO recruiting_contact_people (user_id, space_id, person_key, status) VALUES (${id}, ${spaceId}, 'synthetic', 'saved')`;
        await db.$executeRaw`INSERT INTO recruiting_contact_person_roles (user_id, space_id, person_key, role_id) VALUES (${id}, ${spaceId}, 'synthetic', 'synthetic-role')`;
        await db.$executeRaw`INSERT INTO recruiting_contact_people_builds (user_id, space_id, built_at) VALUES (${id}, ${spaceId}, CURRENT_TIMESTAMP)`;
        await db.$executeRaw`INSERT INTO recruiting_inbox_cursors (user_id, space_id, thread_key) VALUES (${id}, ${spaceId}, 'synthetic')`;
        await db.$executeRaw`INSERT INTO recruiting_inbox_messages (id,user_id,space_id,role_id,origin_key,dedupe_key,source_id,source_kind,observed_at,search_text,email) VALUES (${id},${id},${spaceId},${id},'synthetic','synthetic','synthetic','observed',CURRENT_TIMESTAMP,'synthetic','{}'::jsonb)`;
        await db.$executeRaw`INSERT INTO recruiting_inbox_messages (id,user_id,space_id,thread_id,origin_key,dedupe_key,source_id,source_kind,observed_at,search_text,email) VALUES (${`${id}-conversation`},${id},${spaceId},${id},'synthetic','synthetic','synthetic','observed',CURRENT_TIMESTAMP,'synthetic','{}'::jsonb)`;
        await db.$executeRaw`INSERT INTO recruiting_interview_reads ("roleId","userId","spaceId","threadId",status,digest,correspondence) VALUES (${id},${id},${spaceId},${id},'ready','synthetic','{}'::jsonb)`;
        await db.$executeRaw`INSERT INTO recruiting_interview_events ("roleId","eventId","userId","spaceId",start,event) VALUES (${id},'synthetic',${id},${spaceId},CURRENT_TIMESTAMP,'{}'::jsonb)`;
        await db.run.create({
          data: {
            id,
            ...owner,
            botId: id,
            threadId: id,
            status: "completed",
            trigger: "user",
          },
        });
        for (const kind of ["page", "import", "reply", "binding", "read"]) {
          await db.externalEffect.create({
            data: {
              id: `${id}-${kind}`,
              spaceId,
              runId: id,
              kind: "test",
              idempotencyKey: `${id}-${kind}`,
              status: "completed",
              request: {},
              result: { synthetic: true },
            },
          });
        }
        await db.event.create({
          data: { id, spaceId, threadId: id, botId: id, seq: 1, type: "synthetic", payload: {} },
        });
        await db.mcpServer.create({
          data: {
            id,
            ...owner,
            slug: "synthetic",
            name: "Synthetic",
            transport: "http",
            endpoint: "https://example.test",
          },
        });
        await db.recruitingRoleCampaign.create({
          data: {
            id,
            key: id,
            ...owner,
            roleId: id,
            mcpServerId: id,
            runId: id,
            link: "synthetic",
            campaignId: id,
            eaccount: `${id}@example.test`,
            state: {},
          },
        });
        await db.$executeRaw`INSERT INTO recruiting_campaign_interest ("roleId","mcpServerId","campaignId","userId","spaceId","sourceRevision",interested,leads,"observedAt") VALUES (${id},${id},${id},${id},${spaceId},1,1,2,CURRENT_TIMESTAMP)`;
        await db.recruitingSendingMailbox.create({
          data: {
            id,
            email: `${id}@example.test`,
            ...owner,
            mcpServerId: id,
            displayName: "Synthetic",
            domain: "example.test",
            createdAt: now,
          },
        });
        await db.cloudAgent.create({
          data: {
            id,
            operationKey: id,
            providerKey: "synthetic",
            ...owner,
            botId: id,
            threadId: id,
            title: "Synthetic",
            launchRequest: {},
          },
        });
        await db.externalConversation.create({
          data: {
            id,
            provider: "synthetic",
            workspaceId: id,
            externalKey: id,
            conversationId: id,
            ...owner,
            botId: id,
          },
        });
        await db.externalMessage.create({
          data: {
            id,
            externalConversationId: id,
            providerEventId: id,
            senderId: "synthetic",
            senderName: "Synthetic",
            content: "Synthetic",
          },
        });
        await db.messagingIdentity.create({
          data: { id, provider: "synthetic", address: id, ...owner, botId: id },
        });
        await db.messagingLinkCode.create({
          data: { id, code: id, ...owner, botId: id, expiresAt: now },
        });
        await db.messagingChannel.create({ data: { id, provider: "synthetic", threadId: id } });
        await db.messagingChannelMember.create({
          data: { id, channelId: id, address: id, identityId: id, status: "approved" },
        });
        await db.messagingOutbound.create({
          data: { id, idempotencyKey: id, kind: "dm", identityId: id, body: "Synthetic" },
        });
        await db.board.create({ data: { id, spaceId } });
        await db.ticket.create({
          data: { id, boardId: id, spaceId, number: 1, title: "Synthetic" },
        });
        await db.ticketComment.create({ data: { id, ticketId: id, spaceId, body: "Synthetic" } });
        await db.childJob.create({
          data: {
            id,
            ...owner,
            parentThreadId: id,
            parentBotId: id,
            childThreadId: id,
            childBotId: id,
            messageIds: [],
            requestSeq: 1,
            depth: 1,
          },
        });
        await db.recruitingAssessment.create({
          data: { roleId: id, candidateKey: "synthetic", requirementsRevision: 1, summary: "" },
        });
        await db.recruitingCandidatePage.create({
          data: {
            effectId: `${id}-page`,
            roleId: id,
            roleRevisionId: id,
            artifactId: id,
            artifactHash: "synthetic",
            observedAt: now,
            rowCount: 1,
          },
        });
        await db.recruitingCandidateOccurrence.create({
          data: {
            pageId: `${id}-page`,
            rowIndex: 0,
            roleId: id,
            candidateKey: "synthetic",
            name: "Synthetic",
            issues: [],
          },
        });
        await db.recruitingCrmImport.create({
          data: {
            effectId: `${id}-import`,
            bindingEffectId: `${id}-binding`,
            pageId: `${id}-page`,
            rowIndex: 0,
          },
        });
        await db.recruitingReply.create({
          data: {
            effectId: `${id}-reply`,
            roleRevisionId: id,
            crmImportEffectId: `${id}-import`,
            emailReadEffectId: `${id}-read`,
            crmContextReadEffectId: `${id}-read`,
          },
        });
        const mirror = {
          id,
          ...owner,
          mcpServerId: id,
          organizationId: "synthetic-external-organization",
          syncedAt: now,
        };
        await db.recruitingCrmRole.create({
          data: {
            ...mirror,
            crmRoleId: id,
            clientId: "synthetic",
            clientLabel: "Synthetic",
            roleLabel: "Synthetic",
          },
        });
        await db.recruitingCrmContact.create({
          data: {
            ...mirror,
            crmCandidateId: id,
            name: "Synthetic",
            contactStatus: "synthetic",
            outreachStatus: "none",
            clientLabel: "Synthetic",
            roleLabel: "Synthetic",
          },
        });
        await db.recruitingCrmRoleContact.create({
          data: { roleId: id, contactId: id, syncedAt: now },
        });
        await db.recruitingCrmMessage.create({
          data: { ...mirror, crmMessageId: id, crmCandidateId: id, crmRoleId: id, recipients: [] },
        });
        await db.recruitingCrmCampaign.create({
          data: { ...mirror, crmCampaignId: id, name: "Synthetic", mirrorSyncedAt: now },
        });
        await db.recruitingCrmLead.create({
          data: { ...mirror, crmLeadId: id, mirrorSyncedAt: now },
        });
        await db.recruitingCrmSyncProgress.create({
          data: { ...owner, targetKey: id, token: id, progress: {} },
        });
        await db.recruitingCrmWorkspaceAttachment.create({
          data: {
            roleId: id,
            ...owner,
            mcpServerId: id,
            serverRevision: 1,
            organizationId: "synthetic-external-organization",
            crmRoleId: id,
            sourceMaterial: "synthetic",
            target: {},
            observedAt: now,
          },
        });
        await db.recruitingReminder.create({
          data: { id, spaceId, ownerUserId: id, roleId: id, title: "Synthetic", dueAt: now },
        });
        await db.recruitingCandidateNote.create({
          data: {
            id,
            spaceId,
            ownerUserId: id,
            roleId: id,
            candidateKey: "synthetic",
            body: "Synthetic",
          },
        });
        await db.recruitingSavedProfile.create({
          data: {
            id,
            spaceId,
            ownerUserId: id,
            personKey: "synthetic",
            provider: "synthetic",
            sourceEffectId: `${id}-read`,
            // Both accounts' profiles name one shared company: the link rows stay per account.
            profile: { experience: [{ title: "Synthetic", company_name: "Synthetic Co", company_id: "synthetic-company" }] },
            fetchedAt: now,
          },
        });
        // Model transcript, memory, credentials, bots, connections and spend rows.
        const name = "Synthetic";
        await db.secret.create({ data: { id, ...owner, kind: "synthetic", ciphertext: name } });
        await db.userModelCredential.create({
          data: { id, userId: id, provider: "synthetic", label: name, secretId: id },
        });
        await db.userVoiceCredential.create({
          data: { id, userId: id, provider: "synthetic", secretId: id },
        });
        await db.spaceModelPreference.create({ data: { id, ...owner, credentialId: id } });
        await db.spaceVoicePreference.create({ data: { id, ...owner, credentialId: id } });
        await db.pushToken.create({ data: { userId: id, token: id } });
        await db.actionApprovalRule.create({
          data: {
            id,
            spaceId,
            createdByUserId: id,
            effect: "deny",
            matchKind: "tool",
            matchValue: "synthetic",
          },
        });
        await db.agentSecret.create({
          data: { id, spaceId, createdByUserId: id, name: "SYNTHETIC", secretId: id },
        });
        await db.botDeletion.create({
          data: { id, spaceId, name, deletedByUserId: id, memoriesPreserved: false },
        });
        await db.computer.create({
          data: { id, ...owner, scopeKey: id, homeKey: id, kind: "synthetic" },
        });
        await db.computerUpdate.create({ data: { id, computerId: id, botId: id } });
        await db.computerExecutionLease.create({
          data: { id, computerId: id, botId: id, runId: id, expiresAt: now },
        });
        await db.botSection.create({ data: { id, ...owner, name } });
        await db.chatGroup.create({ data: { id, ...owner, name } });
        await db.chatGroupMember.create({ data: { id, groupId: id, botId: id } });
        await db.conversationSession.create({ data: { id, ...owner, threadId: id, botId: id } });
        const session = { sessionId: id, seq: 1 };
        await db.sessionEntry.create({
          data: { ...session, id, timestamp: 1n, type: "synthetic", body: {} },
        });
        await db.sessionValue.create({
          data: { ...session, namespace: "synthetic", key: "synthetic", value: {} },
        });
        await db.sessionListElement.create({
          data: { ...session, namespace: "synthetic", key: "synthetic", value: {} },
        });
        await db.sessionUsage.create({ data: { ...session, id, usage: {}, adjustment: false } });
        await db.sessionInput.create({
          data: { ...session, id, kind: "synthetic", payload: {}, trigger: "user" },
        });
        await db.messageEmbedding.create({
          data: { messageId: id, threadId: id, model: "synthetic", embedding: [] },
        });
        await db.routine.create({
          data: { id, ...owner, botId: id, name, prompt: name, crons: [] },
        });
        await db.scratchpadItem.create({ data: { id, ...owner, botId: id, title: name } });
        await db.taughtSkill.create({
          data: { id, ...owner, botId: id, goal: name, status: "synthetic" },
        });
        await db.agentSkill.create({
          data: { id, ...owner, name, description: name, content: name },
        });
        await db.agentSkill.update({ where: { id }, data: { content: name + " updated" } });
        await db.connection.create({
          data: { id, ...owner, provider: "synthetic", displayName: name, status: "synthetic" },
        });
        await db.capabilityInstall.create({
          data: { id, ...owner, kind: "synthetic", name, source: "synthetic" },
        });
        await db.memoryDocument.create({
          data: { id, ...owner, scope: "user", path: "/synthetic", content: name },
        });
        await db.memoryRevision.create({
          data: { id, documentId: id, revision: 1, content: name },
        });
        await db.usageRecord.create({
          data: { id, ...owner, provider: "synthetic", model: "synthetic" },
        });
        await db.mcpOAuthSession.create({
          data: {
            id,
            ...owner,
            serverId: id,
            endpoint: "https://example.test",
            redirectUri: "https://example.test",
            oauthCiphertext: name,
          },
        });
        await db.botMcpServer.create({ data: { id, ...owner, botId: id, serverId: id } });
        await db.botSecret.create({
          data: {
            id,
            ...owner,
            botId: id,
            name,
            origin: "https://example.test",
            auth: {},
            ciphertext: name,
          },
        });
        await db.recruitingCrmSyncPass.create({ data: { ...owner, finishedAt: now } });
        await db.modelOAuthSession.create({
          data: {
            id,
            ...owner,
            provider: "synthetic",
            ownerId: id,
            state: id,
            expiresAt: now,
          },
        });
      });
    }
  });
  afterAll(async () => {
    await restricted?.prisma.$disconnect();
    await restricted?.pool.end();
    if (admin) {
      for (const actor of actors) {
        await admin.prisma.organization.deleteMany({ where: { id: actor.spaceId } });
        await admin.prisma.user.deleteMany({ where: { id: actor.userId } });
      }
      await admin.prisma.$disconnect();
      await admin.pool.end();
    }
    if (sql) {
      await sql.query(`DROP OWNED BY ${role}`);
      await sql.query(`DROP ROLE ${role}`);
      await sql.end();
    }
  });
  it("opens a new stage role as a restricted actor using workspace-provisioned profiles", async () => {
    vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true");
    const userId = randomUUID();
    const email = userId + "@example.test";
    let spaceId: string | undefined;
    try {
      await admin.prisma.user.create({ data: { id: userId, name: "Stage recruiter", email } });
      ({ spaceId } = await bootstrapUserSpace(admin.prisma, { id: userId },
        { signupsEnabled: "false", signupAllowlist: "" }, { claimDeploymentOwner: false }));
      const actor = { userId, spaceId, email, isDeploymentOwner: false };
      const sibling = await createSpaceForMember(admin.prisma, { userId, currentSpaceId: spaceId, name: "Second" });
      for (const scope of [actor, { ...actor, spaceId: sibling.id }]) {
        const threadId = randomUUID();
        await admin.prisma.bot.create({data: {id: threadId, userId, spaceId: scope.spaceId, name: "Role", color: "blue"}});
        await admin.prisma.thread.create({data: {id: threadId, userId, spaceId: scope.spaceId, botId: threadId}});
        await withDatabaseActor(scope, async () => {
          const db = restricted.prisma;
          await expect(ensureStageCandidateProfiles(db, [scope])).rejects.toThrow(/row-level security/);
          const { role } = await db.$transaction((tx) =>
            openRecruitingRoleInTransaction(tx, scope, { threadId, title: "New stage role" }),
          );
          const contacts = await db.recruitingCandidate.findMany({ where: {roleId: role.id} });
          expect(contacts).toHaveLength(3);
          const profiles = await db.recruitingSavedProfile.findMany({
            where: { personKey: { in: contacts.map((person) => person.candidateKey) } },
          });
          expect(profiles).toHaveLength(3);
          for (const profile of profiles) {
            expect(profile).toMatchObject({ ownerUserId: userId, spaceId: scope.spaceId,
              profile: { education: [expect.objectContaining({ school_name: expect.any(String) })] } });
          }
          return {output: true};
        });
      }
    } finally {
      vi.unstubAllEnvs();
      if (spaceId) await admin.prisma.organization.deleteMany({where: {id: spaceId}});
      await admin.prisma.user.deleteMany({where: {id:userId}});
    }
  });
  it("keeps qualified search requests and their human sources in the actor account", async () => {
    const own = actors[0]!.userId,
      foreign = actors[1]!.userId;
    expect(
      await run(0, () =>
        restricted.prisma.recruitingSearchRequest.count({ where: { roleId: foreign } }),
      ),
    ).toBe(0);
    expect(
      await run(0, () =>
        restricted.prisma.recruitingSearchRequest.updateMany({
          where: { roleId: foreign },
          data: { target: 9 },
        }),
      ),
    ).toEqual({ count: 0 });
    await expect(
      run(0, () =>
        restricted.prisma.recruitingSearchRequest.create({
          data: { roleId: own, sourceMessageId: foreign, sourceSeq: 2, target: 3, afterRound: 1 },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(
      await run(0, () =>
        restricted.prisma.recruitingSearchRequest.updateMany({
          where: { roleId: own },
          data: { target: 2 },
        }),
      ),
    ).toEqual({ count: 1 });
  });

  it("rejects privileged role configuration and actor-less access", async () => {
    const unsafe = createActorDb(url!, { poolMax: 1 });
    try {
      await expect(unsafe.prisma.$connect()).rejects.toThrow("must not own");
    } finally {
      await unsafe.prisma.$disconnect();
      await unsafe.pool.end();
    }
    await expect(restricted.prisma.artifact.findMany()).rejects.toThrow("requires an actor");
  });
  it("returns zero foreign rows when every application owner filter is omitted", async () => {
    for (let index = 0; index < 2; index++) {
      const own = actors[index]!.userId;
      const result = await run(index, async () =>
        Promise.all([
          restricted.prisma.artifact.findMany({ select: { id: true } }),
          restricted.prisma.message.findMany({ select: { id: true } }),
          restricted.prisma.recruitingRole.findMany({ select: { id: true } }),
          restricted.prisma.recruitingRoleRevision.findMany({ select: { id: true } }),
          restricted.prisma.recruitingCalibrationRound.findMany({ select: { id: true } }),
        ]),
      );
      for (const rows of result) expect(rows).toEqual([{ id: own }]);
    }
  });
  it("protects candidate selections and rejects foreign parent links", async () => {
    const own = actors[0]!.userId;
    const foreign = actors[1]!.userId;
    expect(
      await run(0, () =>
        restricted.prisma.recruitingCandidate.findMany({ select: { roleId: true } }),
      ),
    ).toEqual([{ roleId: own }]);
    await expect(
      run(0, () =>
        restricted.prisma.recruitingRoleRevision.create({
          data: {
            id: `foreign-revision-${suffix}`,
            roleId: foreign,
            revision: 2,
            criteria: [],
            preferences: [],
            sourceRefs: [],
            definitionQuestions: [],
          },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      run(0, () =>
        restricted.prisma.recruitingCandidate.updateMany({
          where: { roleId: own },
          data: { shortlistMessageId: foreign },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      run(0, () =>
        restricted.prisma.recruitingCalibrationRound.updateMany({
          where: { roleId: own },
          data: { approvedByUserId: foreign },
        }),
      ),
    ).rejects.toThrow();
    expect(
      await run(0, () =>
        restricted.prisma.recruitingCandidate.deleteMany({ where: { roleId: foreign } }),
      ),
    ).toEqual({ count: 0 });
    // Own writes remain usable with the role/revision cycle's deferred foreign key.
    await run(0, () =>
      restricted.prisma.$transaction(async (tx) => {
        await tx.recruitingRoleRevision.create({
          data: {
            id: `own-revision-${suffix}`,
            roleId: own,
            revision: 2,
            criteria: [],
            preferences: [],
            sourceRefs: [],
            definitionQuestions: [],
          },
        });
        await tx.recruitingRole.update({
          where: { id: own },
          data: { currentRevisionId: `own-revision-${suffix}`, revision: 2 },
        });
        await tx.recruitingCandidate.updateMany({
          where: { roleId: own },
          data: { shortlistMessageId: own },
        });
      }),
    );
  });
  // Removing a membership cascades that member's Space rows, so coverage runs before it.
  it("archives an authorized skill edit, isolates history and restores the owner's old content", async () => {
    const db = restricted.prisma;
    const skillId = actors[0]!.userId;
    const original = await run(0, () =>
      db.agentSkillRevision.findUniqueOrThrow({
        where: { skillId_revision: { skillId, revision: 1 } },
      }),
    );
    expect(await run(1, () => db.agentSkillRevision.findMany({ where: { skillId } }))).toEqual([]);
    await expect(
      run(0, () =>
        db.agentSkillRevision.updateMany({ where: { skillId }, data: { content: "overwrite" } }),
      ),
    ).rejects.toThrow();
    const restored = await run(0, () =>
      db.agentSkill.update({
        where: { id: skillId },
        data: { content: original.content },
      }),
    );
    expect(restored).toMatchObject({ content: original.content, revision: 3 });
    expect(await run(0, () => db.agentSkillRevision.count({ where: { skillId } }))).toBe(2);
  });

  it("registers received-file identity for the bound actor and retains the deletion only in that account", async () => {
    const own = actors[0]!;
    const receivedMailSource = {
      sourceId: "mail",
      providerMessageId: "original",
      part: "0",
      target: own.userId,
    };
    const data = {
      ...own,
      name: "CV.pdf",
      mimeType: "application/pdf",
      size: 1,
      hash: "b".repeat(64),
      storageKey: "rls-received-" + suffix,
      receivedMailSource,
    };
    const file = await run(0, () => restricted.prisma.artifact.create({ data }));
    const read = (index: number) =>
      run(
        index,
        () => restricted.prisma.$queryRaw<{ artifactId: string | null }[]>`
      SELECT "artifactId" FROM received_file_receipts
      WHERE "spaceId"=${own.spaceId} AND "userId"=${own.userId}
        AND "partHash"=sha256(convert_to(${JSON.stringify(receivedMailSource)}::jsonb::text,'UTF8'))`,
      );
    expect(await read(0)).toEqual([{ artifactId: file.id }]);
    expect(await read(1)).toEqual([]);
    await run(0, () => restricted.prisma.artifact.delete({ where: { id: file.id } }));
    expect(await read(0)).toEqual([{ artifactId: null }]);
    expect(await read(1)).toEqual([]);
    await expect(run(0, () => restricted.prisma.artifact.create({ data }))).rejects.toMatchObject({
      code: "P2002",
    });
  });

  it("covers every first-batch table with nonempty own reads, zero foreign rows and allowed own writes", async () => {
    for (const table of actorRlsTables.filter(
      (name) => !actorPreferenceRlsTables.some((preference) => preference === name),
    )) {
      for (const index of [0, 1]) {
        const rows = await run(index, () => tableRows(table));
        expect(rows.length, table).toBeGreaterThan(0);
        for (const row of rows) {
          const ownerKey =
            row.user_id ??
            row.userId ??
            row.ownerUserId ??
            row.profileId ??
            row.roleId ??
            row.id ??
            row.effectId ??
            row.sessionId ??
            row.messageId ??
            row.skillId;
          expect(String(ownerKey), table).toContain(actors[index]!.userId);
        }
        // Exercise each WITH CHECK predicate without mutating the fixture values.
        if (
          table === "recruiting_role_revisions" ||
          table === "recruiting_assessments" ||
          table === "agent_skill_revisions"
        )
          continue;
        const column = Object.keys(rows[0]!)[0]!;
        const updated = await run(index, () =>
          restricted.prisma.$executeRawUnsafe(`UPDATE "${table}" SET "${column}"="${column}"`),
        );
        expect(updated, table).toBe(rows.length);
      }
    }
  });
  it("links both accounts' saved jobs to one shared company and keeps each account's links its own", async () => {
    const companies = await admin.prisma.recruitingCompany.findMany({
      where: { sourceId: "synthetic-company" },
      select: { id: true, name: true, _count: { select: { profiles: true } } },
    });
    expect(companies).toEqual([{ id: expect.any(String), name: "Synthetic Co", _count: { profiles: 2 } }]);
    for (const index of [0, 1]) {
      const links = await run(index, () =>
        restricted.prisma.recruitingProfileCompany.findMany({ include: { company: { select: { name: true } } } }),
      );
      expect(links).toEqual([
        expect.objectContaining({ profileId: expect.stringContaining(actors[index]!.userId), company: { name: "Synthetic Co" } }),
      ]);
    }
  });

  it("requires both owner and active Space even when the actor belongs to both Spaces", async () => {
    const id = `cross-membership-${suffix}`;
    await admin.prisma.member.create({
      data: {
        id,
        userId: actors[0]!.userId,
        organizationId: actors[1]!.spaceId,
        role: "member",
        createdAt: new Date(),
      },
    });
    try {
      expect(
        await admin.prisma.spaceMember.count({
          where: { userId: actors[0]!.userId, spaceId: actors[1]!.spaceId },
        }),
      ).toBe(1);
      const personOrSpace: readonly string[] = [
        ...actorPreferenceRlsTables,
        ...actorUserRlsTables,
        ...actorSpaceRlsTables,
      ];
      for (const table of actorRlsTables.filter((name) => !personOrSpace.includes(name))) {
        const result = await withDatabaseActor(
          { userId: actors[0]!.userId, spaceId: actors[1]!.spaceId },
          async () => ({
            output: await tableRows(table),
          }),
        );
        expect(result.output, table).toEqual([]);
      }
    } finally {
      await admin.prisma.member.delete({ where: { id } });
    }
  });
  it("shares Space rows and shared routines with members and keeps credentials with their person", async () => {
    const [own, other] = [actors[0]!, actors[1]!];
    const id = `space-share-${suffix}`;
    await admin.prisma.member.create({
      data: {
        id,
        userId: own.userId,
        organizationId: other.spaceId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const asMember = async <T>(action: () => Promise<T>) =>
      (
        await withDatabaseActor({ userId: own.userId, spaceId: other.spaceId }, async () => ({
          output: await action(),
        }))
      ).output;
    try {
      for (const table of actorUserRlsTables) {
        const rows = await asMember(() =>
          restricted.prisma.$queryRawUnsafe(`SELECT "userId" FROM "${table}"`),
        );
        // Secrets are the Space's agent secret, not the member's own secret saved for another
        // Space; the other credentials follow the person.
        expect(rows, table).toEqual([{ userId: table === "secrets" ? other.userId : own.userId }]);
      }
      for (const table of actorSpaceRlsTables) {
        const rows = await asMember(() =>
          restricted.prisma.$queryRawUnsafe(`SELECT id FROM "${table}"`),
        );
        expect(rows, table).toEqual([{ id: other.userId }]);
      }
      const sharedRoutines = () =>
        restricted.prisma.routine.findMany({
          where: { bot: { archivedAt: null } },
          select: { id: true },
        });
      expect(await asMember(sharedRoutines)).toEqual([]);
      expect(
        await asMember(() => restricted.prisma.bot.findMany({ select: { id: true } })),
      ).toEqual([]);
      await admin.prisma.routine.update({ where: { id: other.userId }, data: { shared: true } });
      expect(await asMember(sharedRoutines)).toEqual([{ id: other.userId }]);
      expect(
        await asMember(() => restricted.prisma.bot.findMany({ select: { id: true } })),
      ).toEqual([{ id: other.userId }]);
      // Sharing is read-only: another member cannot change or remove the original or its bot.
      for (const write of [
        () => restricted.prisma.routine.updateMany({ data: { name: "Changed" } }),
        () => restricted.prisma.routine.deleteMany({}),
        () => restricted.prisma.bot.updateMany({ data: { name: "Changed" } }),
        () => restricted.prisma.bot.deleteMany({}),
      ])
        expect(await asMember(write)).toEqual({ count: 0 });
      // The owner's own Space still sees no other member's unshared rows.
      expect(
        await run(0, () => restricted.prisma.routine.findMany({ select: { id: true } })),
      ).toEqual([{ id: own.userId }]);
    } finally {
      await admin.prisma.routine.update({ where: { id: other.userId }, data: { shared: false } });
      await admin.prisma.member.delete({ where: { id } });
    }
  });
  it("records profile views and attributes private notes without access to auth users", async () => {
    const actor = { ...actors[0]!, email: "", isDeploymentOwner: false };
    const candidate = { roleId: actor.userId, candidateKey: "sourced:synthetic" };
    const db = restricted.prisma;
    await expect(run(0, () => db.user.findUnique({ where: { id: actor.userId } }))).rejects.toThrow();
    await expect(run(0, () => ownAccountDisplayName(db, actors[1]!))).rejects.toBeInstanceOf(IsolationError);
    await run(0, async () => {
      const view = await recordRecruitingProfileView(db, actor, { ...candidate, viewId: randomUUID() });
      expect(view.actorName).toBe("Synthetic RLS");
      const human = await createRecruitingCandidateNote(db, actor, { ...candidate, body: "Discuss availability" });
      expect(human.authorName).toBe("Synthetic RLS");
      expect((await updateRecruitingCandidateNote(db, actor, { id: human.id, body: "Confirmed" })).authorName).toBe("Synthetic RLS");
      const agent = await createRecruitingCandidateNote(db, actor, { ...candidate, body: "Filed" }, actor.userId);
      expect(agent.authorName).toBe("Synthetic");
      const notes = await listRecruitingCandidateNotes(db, actor, { roleId: candidate.roleId, candidateKeys: [candidate.candidateKey] });
      expect(notes.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: human.id, authorName: "Synthetic RLS" }),
        expect.objectContaining({ id: agent.id, authorName: "Synthetic" }),
      ]));
    });
  });
  it("answers cross-account facts for the asking account only", async () => {
    const [a, b] = actors as [(typeof actors)[0], (typeof actors)[0]];
    const held = (key: string, user: string, space: string) =>
      run(0, async () => {
        const [row] = await restricted.prisma.$queryRaw<{ held: boolean | null }[]>`
          SELECT "rakazo_effect_key_held_elsewhere"(${key}, ${user}, ${space}) AS "held"`;
        return row?.held ?? null;
      });
    // B's receipt is invisible to A, yet A learns that the key is taken.
    expect(
      await run(0, () =>
        restricted.prisma.externalEffect.count({ where: { idempotencyKey: `${b.userId}-page` } }),
      ),
    ).toBe(0);
    expect(await held(`${b.userId}-page`, a.userId, a.spaceId)).toBe(true);
    expect(await held(`${a.userId}-page`, a.userId, a.spaceId)).toBe(false);
    expect(await held("synthetic-unused-key", a.userId, a.spaceId)).toBe(false);
    // A cannot ask on B's behalf.
    expect(await held(`${a.userId}-page`, b.userId, b.spaceId)).toBeNull();
    const ownership = await run(
      0,
      () =>
        restricted.prisma.$queryRaw<unknown[]>`
        SELECT * FROM "rakazo_sender_campaign_ownership"(${"x@example.test"}, ${b.userId}, ${b.spaceId}, ${"s"})`,
    );
    expect(ownership).toEqual([]);
    // B's campaign binding is invisible to A, yet A learns that the campaign is taken.
    const bound = (user: string, space: string) =>
      run(0, async () =>
        (
          await restricted.prisma.$queryRaw<{ id: string }[]>`
            SELECT "rakazo_campaigns_bound_elsewhere" AS "id"
            FROM "rakazo_campaigns_bound_elsewhere"(${[a.userId, b.userId]}::text[], ${user}, ${space})`
        ).map((row) => row.id),
      );
    expect(
      await run(0, () =>
        restricted.prisma.recruitingRoleCampaign.count({ where: { campaignId: b.userId } }),
      ),
    ).toBe(0);
    expect(await bound(a.userId, a.spaceId)).toEqual([b.userId]);
    expect(await bound(b.userId, b.spaceId)).toEqual([]);
    // A person's spend in another Space counts toward their monthly cap.
    const now = new Date();
    await admin.prisma.usageRecord.createMany({
      data: [
        {
          id: `${a.userId}-own-spend`,
          userId: a.userId,
          spaceId: a.spaceId,
          provider: "synthetic",
          model: "synthetic",
          unit: "tokens",
          costUsd: 1,
          createdAt: now,
        },
        {
          id: `${a.userId}-other-space-spend`,
          userId: a.userId,
          spaceId: b.spaceId,
          provider: "synthetic",
          model: "synthetic",
          unit: "tokens",
          costUsd: 2.5,
          createdAt: now,
        },
      ],
    });
    try {
      expect(await run(0, () => accountSpend(restricted.prisma, a.userId, now))).toMatchObject({
        spentUsd: 3.5,
      });
    } finally {
      await admin.prisma.usageRecord.deleteMany({
        where: { id: { in: [`${a.userId}-own-spend`, `${a.userId}-other-space-spend`] } },
      });
    }
  });
  it("serializes desktop activity and reads operator status without exposing auth profiles", async () => {
    const [own, other] = actors;
    await admin.prisma.user.update({ where: { id: own!.userId }, data: { email: own!.userId + "@wekruit.com", emailVerified: true } });
    try {
      expect((await sql.query(`SELECT has_table_privilege($1, 'public."user"', 'SELECT') AS granted`, [role])).rows[0].granted).toBe(false);
      await run(0, () => recordDesktopActivity(restricted.prisma, own!));
      await expect(run(0, () => claimConversationNotification(restricted.prisma, {
        ...own!, threadId: other!.userId, channel: "browser",
      }))).rejects.toThrow();
      const claim = () => run(0, () => claimConversationNotification(restricted.prisma, {
        ...own!, threadId: own!.userId, channel: "browser",
      }));
      expect((await Promise.all([claim(), claim()])).filter(Boolean)).toHaveLength(1);
      expect(await run(0, () => seesOperatorSpend(restricted.prisma, own!.userId))).toBe(true);
      expect(await run(1, () => seesOperatorSpend(restricted.prisma, own!.userId))).toBe(false);
      expect(await run(0, () => accountSpend(restricted.prisma, other!.userId))).toBeNull();
      expect(await run(0, () => accountSpend(restricted.prisma, own!.userId))).toBeNull();
      for (const [domain, emailVerified] of [
        ["example.test", true], ["wekruit.com", false],
        ["notwekruit.com", true], ["wekruit.com.evil.test", true], ["WeKruit.com", true],
      ] as const) {
        await admin.prisma.user.update({
          where: { id: own!.userId },
          data: { email: own!.userId + "@" + domain, emailVerified },
        });
        expect(await run(0, () => seesOperatorSpend(restricted.prisma, own!.userId)))
          .toBe(domain === "WeKruit.com");
      }
    } finally {
      await admin.prisma.user.update({ where: { id: own!.userId }, data: { email: own!.userId + "@example.test", emailVerified: false } });
    }
  });
  it("revokes all first-batch access when organization membership is removed", async () => {
    const membership = await admin.prisma.member.findUniqueOrThrow({
      where: { id: actors[0]!.userId },
    });
    await admin.prisma.member.delete({ where: { id: membership.id } });
    try {
      expect(await admin.prisma.spaceMember.count({ where: { userId: membership.userId } })).toBe(
        0,
      );
      for (const table of actorRlsTables.filter(
        (name) => !actorPreferenceRlsTables.some((preference) => preference === name),
      )) {
        expect(
          await run(0, () => tableRows(table)),
          table,
        ).toEqual([]);
      }
    } finally {
      await admin.prisma.member.create({ data: membership });
    }
  });
  it("isolates Inbox reads and writes by user and space", async () => {
    for (const table of ["recruiting_inbox_initializations", "recruiting_inbox_cursors"] as const) {
      expect(actorRlsTables).toContain(table);
      for (const index of [0, 1]) {
        const own = actors[index]!;
        const other = actors[1 - index]!;
        const rows = await run(index, () =>
          restricted.prisma.$queryRawUnsafe<Array<{ user_id: string; space_id: string }>>(
            `SELECT * FROM "${table}"`,
          ),
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ user_id: own.userId, space_id: own.spaceId });
        expect(
          await run(index, () =>
            restricted.prisma.$executeRawUnsafe(`UPDATE "${table}" SET user_id=user_id`),
          ),
        ).toBe(1);
        expect(
          await run(index, () =>
            restricted.prisma.$executeRawUnsafe(
              `DELETE FROM "${table}" WHERE user_id=$1`,
              other.userId,
            ),
          ),
        ).toBe(0);
        for (const [userId, spaceId] of [
          [other.userId, own.spaceId],
          [own.userId, other.spaceId],
        ]) {
          await expect(
            run(index, () =>
              restricted.prisma.$executeRawUnsafe(
                `UPDATE "${table}" SET user_id=$1, space_id=$2`,
                userId,
                spaceId,
              ),
            ),
          ).rejects.toThrow(/row-level security/);
          const extra = table === "recruiting_inbox_cursors" ? ", thread_key" : "";
          const value = table === "recruiting_inbox_cursors" ? ", 'forbidden'" : "";
          await expect(
            run(index, () =>
              restricted.prisma.$executeRawUnsafe(
                `INSERT INTO "${table}" (user_id, space_id${extra}) VALUES ($1, $2${value})`,
                userId,
                spaceId,
              ),
            ),
          ).rejects.toThrow(/row-level security/);
        }
      }
    }
  });
  it("rejects cross-account receipt and CRM parent relinking", async () => {
    const own = actors[0]!.userId;
    const foreign = actors[1]!.userId;
    const mutations: Array<() => Promise<unknown>> = [
      () => restricted.prisma.run.update({ where: { id: own }, data: { threadId: foreign } }),
      () =>
        restricted.prisma.recruitingRole.update({
          where: { id: own },
          data: { sourceThreadId: foreign },
        }),
      () =>
        restricted.prisma.externalEffect.update({
          where: { id: `${own}-read` },
          data: { runId: foreign },
        }),
      () => restricted.prisma.event.update({ where: { id: own }, data: { threadId: foreign } }),
      () =>
        restricted.prisma.recruitingCandidatePage.update({
          where: { effectId: `${own}-page` },
          data: { artifactId: foreign },
        }),
      () =>
        restricted.prisma.recruitingCandidateOccurrence.updateMany({
          where: { roleId: own },
          data: { pageId: `${foreign}-page` },
        }),
      () =>
        restricted.prisma.recruitingCrmImport.update({
          where: { effectId: `${own}-import` },
          data: { bindingEffectId: `${foreign}-binding` },
        }),
      () =>
        restricted.prisma.recruitingReply.update({
          where: { effectId: `${own}-reply` },
          data: { crmImportEffectId: `${foreign}-import` },
        }),
      () =>
        restricted.prisma.recruitingCrmRoleContact.updateMany({
          where: { roleId: own },
          data: { contactId: foreign },
        }),
      () =>
        restricted.prisma.recruitingSavedProfile.update({
          where: { id: own },
          data: { sourceEffectId: `${foreign}-read` },
        }),
      () =>
        restricted.prisma.recruitingCandidateNote.update({
          where: { id: own },
          data: { roleId: foreign },
        }),
      () =>
        restricted.prisma.recruitingCrmRole.update({
          where: { id: own },
          data: { mcpServerId: foreign },
        }),
    ];
    for (const mutation of mutations)
      await expect(run(0, mutation)).rejects.toThrow(/row-level security/);
  });
  it("preserves native batch and callback transactions without identity leakage", async () => {
    await run(0, async () => {
      const rows = await restricted.prisma.$transaction([
        restricted.prisma.artifact.findMany({ select: { id: true } }),
        restricted.prisma.message.findMany({ select: { id: true } }),
      ]);
      expect(rows.map((r) => r[0]?.id)).toEqual([actors[0]!.userId, actors[0]!.userId]);
      await expect(
        restricted.prisma.$transaction(async (tx) => {
          await tx.artifact.update({
            where: { id: actors[0]!.userId },
            data: { name: "rollback" },
          });
          throw new Error("test rollback");
        }),
      ).rejects.toThrow("test rollback");
    });
    expect(
      (await admin.prisma.artifact.findUniqueOrThrow({ where: { id: actors[0]!.userId } })).name,
    ).toBe("Synthetic");
    const state = await restricted.pool.query(
      "SELECT nullif(current_setting('app.user_id', true), '') AS actor",
    );
    expect(state.rows[0].actor).toBeNull();
    expect(
      (await run(1, () => restricted.prisma.artifact.findMany({ select: { id: true } })))[0]?.id,
    ).toBe(actors[1]!.userId);
  });
  it("blocks foreign writes and missing membership", async () => {
    const result = await run(0, () =>
      restricted.prisma.artifact.updateMany({
        where: { id: actors[1]!.userId },
        data: { name: "forbidden" },
      }),
    );
    expect(result.count).toBe(0);
    await expect(
      run(0, () =>
        restricted.prisma.artifact.create({
          data: {
            id: `foreign-${suffix}`,
            userId: actors[1]!.userId,
            spaceId: actors[1]!.spaceId,
            name: "forbidden",
            mimeType: "text/plain",
            size: 0,
            hash: "",
            storageKey: "",
          },
        }),
      ),
    ).rejects.toThrow();
    const membership = await admin.prisma.spaceMember.findFirstOrThrow({
      where: { userId: actors[0]!.userId, spaceId: actors[0]!.spaceId },
    });
    await admin.prisma.spaceMember.delete({ where: { id: membership.id } });
    try {
      expect(await run(0, () => restricted.prisma.artifact.findMany())).toEqual([]);
    } finally {
      await admin.prisma.spaceMember.create({ data: membership });
    }
    const otherSpace = { ...actors[0]!, spaceId: actors[1]!.spaceId };
    expect(
      (
        await withDatabaseActor(otherSpace, async () => ({
          output: await restricted.prisma.artifact.findMany(),
        }))
      ).output,
    ).toEqual([]);
  });
  it("enqueues bound SET before business SQL on the public checked-out client", async () => {
    const client = await restricted.pool.connect();
    const query = vi.spyOn(client, "query");
    client.release();
    try {
      const rows = await run(
        0,
        () => restricted.prisma.$queryRaw<Array<{ probe: string; actor: string }>>`
        SELECT ${"pipelined-probe"}::text AS probe, current_setting('app.user_id') AS actor
      `,
      );
      expect(rows).toEqual([{ probe: "pipelined-probe", actor: actors[0]!.userId }]);
      const commands = query.mock.calls.map(([config]) => {
        if (typeof config === "string") return { text: config, values: undefined };
        if (config && typeof config === "object" && "text" in config) return config;
        throw new Error("Expected a public pg query config");
      });
      expect(commands).toHaveLength(3);
      expect(commands[0]!.text).toBe("BEGIN");
      expect(commands[1]!.text).toContain("SELECT set_config('app.user_id', $1, true)");
      expect(commands[1]!.text).toContain("set_config('transaction_read_only', 'on', true)");
      expect(commands[1]!.values).toEqual([actors[0]!.userId, actors[0]!.spaceId]);
      expect(commands[2]!.text).toContain("SELECT $1::text AS probe");
      expect(commands[2]!.values).toEqual(["pipelined-probe"]);
      // The read batch ends once no read of this request is left in flight.
      await idle();
      expect(query.mock.calls.at(-1)![0]).toMatchObject({ text: "COMMIT" });
    } finally {
      query.mockRestore();
    }
  });
  it("rolls back a successful SQL write when result decoding fails before COMMIT", async () => {
    const original = await admin.prisma.artifact.findUniqueOrThrow({
      where: { id: actors[0]!.userId },
    });
    await expect(
      run(
        0,
        () => restricted.prisma.$queryRaw`
      UPDATE artifacts SET name=${"decode-must-rollback"} WHERE id=${original.id}
      RETURNING point(1, 2) AS unsupported_result
    `,
      ),
    ).rejects.toThrow();
    expect(
      (await admin.prisma.artifact.findUniqueOrThrow({ where: { id: original.id } })).name,
    ).toBe(original.name);
  });
  it("drains a failed pipelined identity bind before reusing the connection", async () => {
    const original = await admin.prisma.artifact.findUniqueOrThrow({
      where: { id: actors[0]!.userId },
    });
    await expect(
      withDatabaseActor({ ...actors[0]!, userId: "invalid\0actor" }, async () => ({
        output: await restricted.prisma.artifact.updateMany({ data: { name: "must-not-commit" } }),
      })),
    ).rejects.toThrow();
    expect(
      (await admin.prisma.artifact.findUniqueOrThrow({ where: { id: original.id } })).name,
    ).toBe(original.name);
    expect(
      await run(1, () => restricted.prisma.artifact.findMany({ select: { id: true } })),
    ).toEqual([{ id: actors[1]!.userId }]);
    const cleared = await restricted.pool.query(
      "SELECT nullif(current_setting('app.user_id', true), '') AS actor",
    );
    expect(cleared.rows[0].actor).toBeNull();
  });
  it("keeps bound parameters ordered on one pipelined backend across actors", async () => {
    const client = await restricted.pool.connect();
    expect(client.pipeline).toBe(true);
    const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    client.release();
    for (let round = 0; round < 4; round++) {
      const results = await Promise.all(
        actors.map((_actor, index) =>
          run(
            index,
            () =>
              restricted.prisma.$queryRaw<
                Array<{ actor: string; space: string; supplied: string; pid: number }>
              >`
          SELECT current_setting('app.user_id') AS actor, current_setting('app.space_id') AS space,
                 ${`quoted-'value-${round}-${index}`}::text AS supplied, pg_backend_pid() AS pid
        `,
          ),
        ),
      );
      for (const [index, rows] of results.entries())
        expect(rows).toEqual([
          {
            actor: actors[index]!.userId,
            space: actors[index]!.spaceId,
            supplied: `quoted-'value-${round}-${index}`,
            pid,
          },
        ]);
    }
  });
  for (const stop of ["cancel", "terminate"] as const) {
    it(`drains pipelined work after backend ${stop} before another actor checks out`, async () => {
      const connection = await restricted.pool.connect();
      const pid = (await connection.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      connection.release();
      // Attach rejection handling immediately, so no rejected queued query can be unhandled.
      const original = await admin.prisma.artifact.findUniqueOrThrow({
        where: { id: actors[0]!.userId },
      });
      const pending = run(
        0,
        () => restricted.prisma.$queryRaw`
        UPDATE artifacts SET name=${"cancel-must-rollback"} WHERE id=${original.id}
        RETURNING pg_sleep(10)
      `,
      ).then(
        () => ({ rejected: false }),
        () => ({ rejected: true }),
      );
      let active = false;
      for (let poll = 0; poll < 100; poll++) {
        const state = await sql.query(
          "SELECT state='active' AND query LIKE '%pg_sleep%' AS active FROM pg_stat_activity WHERE pid=$1",
          [pid],
        );
        if (state.rows[0]?.active) {
          active = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The backend id comes only from this suite's own dedicated one-client pool.
      await sql.query(
        stop === "cancel" ? "SELECT pg_cancel_backend($1)" : "SELECT pg_terminate_backend($1)",
        [pid],
      );
      expect((await pending).rejected).toBe(true);
      expect(active).toBe(true);
      expect(
        (await admin.prisma.artifact.findUniqueOrThrow({ where: { id: original.id } })).name,
      ).toBe(original.name);
      expect(
        await run(1, () => restricted.prisma.artifact.findMany({ select: { id: true } })),
      ).toEqual([{ id: actors[1]!.userId }]);
      const cleared = await restricted.pool.query(
        "SELECT nullif(current_setting('app.user_id', true), '') AS actor",
      );
      expect(cleared.rows[0].actor).toBeNull();
    });
  }
  it("rejects a membership function changed to SECURITY DEFINER or IMMUTABLE", async () => {
    const target = new URL(url!);
    target.username = role;
    target.password = rolePassword;
    for (const unsafeAttribute of ["SECURITY DEFINER", "IMMUTABLE"]) {
      await sql.query(`ALTER FUNCTION public.rakazo_actor_member() ${unsafeAttribute}`);
      const unsafe = createActorDb(target.href, { poolMax: 1 });
      try {
        await expect(unsafe.prisma.$connect()).rejects.toThrow("first-batch RLS policies");
      } finally {
        await unsafe.prisma.$disconnect();
        await unsafe.pool.end();
        await sql.query("ALTER FUNCTION public.rakazo_actor_member() SECURITY INVOKER STABLE");
      }
    }
  });
  it("rejects an additional permissive policy at startup", async () => {
    await sql.query("CREATE POLICY unwanted_allow ON artifacts USING (true)");
    const target = new URL(url!);
    target.username = role;
    target.password = rolePassword;
    const unsafe = createActorDb(target.href);
    try {
      await expect(unsafe.prisma.$connect()).rejects.toThrow("first-batch RLS policies");
    } finally {
      await unsafe.prisma.$disconnect();
      await unsafe.pool.end();
      await sql.query("DROP POLICY unwanted_allow ON artifacts");
    }
  });
  it("keeps parallel actors and deferred stream pulls isolated on one pooled connection", async () => {
    async function* stream() {
      yield await restricted.prisma.artifact.findMany({ select: { id: true } });
      yield await restricted.prisma.message.findMany({ select: { id: true } });
    }
    const streams = await Promise.all(
      actors.map((actor) => withDatabaseActor(actor, async () => ({ output: stream() }))),
    );
    for (let pull = 0; pull < 2; pull++) {
      const result = await Promise.all(streams.map(({ output }) => output.next()));
      expect(result[0]!.value).toEqual([{ id: actors[0]!.userId }]);
      expect(result[1]!.value).toEqual([{ id: actors[1]!.userId }]);
    }
    await idle();
    expect(restricted.pool.totalCount).toBe(1);
    expect(restricted.pool.idleCount).toBe(1);
    await Promise.all(streams.map(({ output }) => output.return(undefined)));
  });
  it("runs one request's parallel reads in separate read-only transactions", async () => {
    const probe = () =>
      restricted.prisma.$queryRaw<Array<{ started: Date; actor: string; readOnly: string }>>`
        SELECT now() AS started, current_setting('app.user_id') AS actor,
               current_setting('transaction_read_only') AS "readOnly"
      `;
    const results = await Promise.all(
      actors.map((_actor, index) => run(index, () => Promise.all([probe(), probe(), probe()]))),
    );
    for (const [index, rows] of results.entries()) {
      // A session runs its statements one at a time, so a fan-out pipelined into one would queue.
      expect(new Set(rows.map(([row]) => row!.started.getTime())).size).toBe(rows.length);
      for (const [row] of rows)
        expect(row).toMatchObject({ actor: actors[index]!.userId, readOnly: "on" });
    }
    expect(results[0]![0]![0]!.started).not.toEqual(results[1]![0]![0]!.started);
    await idle();
  });
  it("keeps one request's awaited reads one after another in the same transaction", async () => {
    const started = () =>
      restricted.prisma.$queryRaw<Array<{ started: Date }>>`
        WITH probe AS (SELECT now() AS started) SELECT started FROM probe
      `;
    const times = await run(0, async () => {
      const first = await started();
      const second = await started();
      return [first[0]!.started.getTime(), second[0]!.started.getTime()];
    });
    expect(times[0]).toBe(times[1]);
    await idle();
  });
  it("runs a read the batch refuses on its own without failing the reads beside it", async () => {
    const own = await admin.prisma.artifact.findUniqueOrThrow({ where: { id: actors[0]!.userId } });
    const rename = `rls_test_rename_${suffix}`;
    await sql.query(`CREATE FUNCTION ${rename}(target text, value text) RETURNS int
      LANGUAGE sql AS $$ UPDATE artifacts SET name=value WHERE id=target RETURNING 1 $$`);
    try {
      const [renamed, broken, plain] = await run(0, () =>
        Promise.allSettled([
          restricted.prisma.$queryRawUnsafe(`SELECT ${rename}($1, $2) AS done`, own.id, "alone"),
          restricted.prisma.$queryRaw`SELECT 1 / 0 AS broken`,
          restricted.prisma.artifact.findMany({ select: { id: true } }),
        ]),
      );
      expect(renamed).toMatchObject({ status: "fulfilled", value: [{ done: 1 }] });
      expect(broken).toMatchObject({ status: "rejected" });
      expect(plain).toEqual({ status: "fulfilled", value: [{ id: own.id }] });
      expect((await admin.prisma.artifact.findUniqueOrThrow({ where: { id: own.id } })).name).toBe(
        "alone",
      );
    } finally {
      await admin.prisma.artifact.update({ where: { id: own.id }, data: { name: own.name } });
      await sql.query(`DROP FUNCTION ${rename}(text, text)`);
      await idle();
    }
  });
  it.each(actorPreferenceRlsTables)(
    "isolates nonempty %s preferences and preserves system access",
    async (table) => {
      const insert = async (db: typeof admin.prisma, userId: string, spaceId: string) => {
        if (table === "ai_data_consents")
          return db.aiDataConsent.create({
            data: { userId, spaceId, recipientKey: "synthetic", version: "1" },
          });
        return db.notificationPreference.create({ data: { userId, spaceId } });
      };
      const read = () =>
        restricted.prisma.$queryRawUnsafe<Array<{ userId: string; spaceId: string }>>(
          `SELECT * FROM "${table}"`,
        );
      // Seed both owners before any isolated read: foreign data must really exist.
      for (const actor of actors) await insert(admin.prisma, actor.userId, actor.spaceId);
      for (const [index, actor] of actors.entries()) {
        const rows = await run(index, read);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject(actor);
        expect(
          await run(index, () =>
            restricted.prisma.$executeRawUnsafe(`UPDATE "${table}" SET "userId"="userId"`),
          ),
        ).toBe(1);
        expect(
          await run(index, () =>
            restricted.prisma.$executeRawUnsafe(
              `DELETE FROM "${table}" WHERE "userId"=$1`,
              actors[1 - index]!.userId,
            ),
          ),
        ).toBe(0);
        await expect(
          run(index, () => insert(restricted.prisma, actors[1 - index]!.userId, actor.spaceId)),
        ).rejects.toThrow(/row-level security/);
        await expect(
          run(index, () =>
            restricted.prisma.$executeRawUnsafe(
              `UPDATE "${table}" SET "userId"=$1`,
              actors[1 - index]!.userId,
            ),
          ),
        ).rejects.toThrow(/row-level security/);
      }
      const crossId = `preference-cross-${table}-${suffix}`;
      await admin.prisma.member.create({
        data: {
          id: crossId,
          userId: actors[0]!.userId,
          organizationId: actors[1]!.spaceId,
          role: "member",
          createdAt: new Date(),
        },
      });
      try {
        await insert(admin.prisma, actors[0]!.userId, actors[1]!.spaceId);
        expect(await run(0, read)).toHaveLength(1);
        const cross = await withDatabaseActor(
          { userId: actors[0]!.userId, spaceId: actors[1]!.spaceId },
          async () => ({ output: await read() }),
        );
        expect(cross.output).toHaveLength(1);
        expect(cross.output[0]).toMatchObject({
          userId: actors[0]!.userId,
          spaceId: actors[1]!.spaceId,
        });
      } finally {
        await admin.prisma.member.delete({ where: { id: crossId } });
      }
      const membership = await admin.prisma.member.findUniqueOrThrow({
        where: { id: actors[0]!.userId },
      });
      await admin.prisma.member.delete({ where: { id: membership.id } });
      try {
        expect(await run(0, read)).toEqual([]);
        expect(
          await run(0, () =>
            restricted.prisma.$executeRawUnsafe(`UPDATE "${table}" SET "userId"="userId"`),
          ),
        ).toBe(0);
        expect(
          await run(0, () => restricted.prisma.$executeRawUnsafe(`DELETE FROM "${table}"`)),
        ).toBe(0);
        await expect(
          run(0, () => insert(restricted.prisma, actors[0]!.userId, actors[0]!.spaceId)),
        ).rejects.toThrow(/row-level security/);
        // This one lacks a composite membership FK: rows remain, but RLS revokes access.
        if (table === "notification_preferences") {
          const rows = await admin.prisma.$queryRawUnsafe<unknown[]>(
            `SELECT * FROM "${table}" WHERE "userId"=$1`,
            actors[0]!.userId,
          );
          expect(rows.length).toBeGreaterThan(0);
        }
      } finally {
        await admin.prisma.member.create({ data: membership });
      }
      // Legal actor insertion after system-created default deletion still succeeds.
      await admin.prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "userId"=$1 AND "spaceId"=$2`,
        actors[0]!.userId,
        actors[0]!.spaceId,
      );
      await run(0, () => insert(restricted.prisma, actors[0]!.userId, actors[0]!.spaceId));
      expect(await run(0, read)).toHaveLength(1);
    },
  );
  it("limits privileged Space bootstrap to the caller's current membership", async () => {
    for (const input of [
      { userId: actors[0]!.userId, currentSpaceId: actors[1]!.spaceId },
      { userId: "forged-user", currentSpaceId: actors[0]!.spaceId },
    ])
      await expect(
        createSpaceForMember(admin.prisma, { ...input, name: "Denied" }),
      ).rejects.toThrow("Resource not found");
    const membership = await admin.prisma.member.findUniqueOrThrow({
      where: { id: actors[0]!.userId },
    });
    await admin.prisma.member.delete({ where: { id: membership.id } });
    try {
      await expect(
        createSpaceForMember(admin.prisma, {
          userId: actors[0]!.userId,
          currentSpaceId: actors[0]!.spaceId,
          name: "Revoked",
        }),
      ).rejects.toThrow("Resource not found");
    } finally {
      await admin.prisma.member.create({ data: membership });
    }
  });
});
