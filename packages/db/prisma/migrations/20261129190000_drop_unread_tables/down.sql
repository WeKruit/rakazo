-- Reverse of migration.sql: recreates the structure. Rows come back only from the backup taken before it ran.
-- RLS for recruiting_overview_snapshots: re-apply its policy from git history of prisma/rls/first-batch.sql.
-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "checkinReplyIds" JSONB;

-- CreateTable
CREATE TABLE "agent_homes" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "revision" TEXT NOT NULL DEFAULT 'empty',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_homes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "browser_profiles" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "secretId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "browser_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recruiting_overview_snapshots" (
    "user_id" TEXT NOT NULL,
    "space_id" TEXT NOT NULL,
    "roles" JSONB NOT NULL,
    "saved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_overview_snapshots_pkey" PRIMARY KEY ("user_id","space_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_homes_botId_key" ON "agent_homes"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "browser_profiles_botId_key" ON "browser_profiles"("botId");

-- AddForeignKey
ALTER TABLE "agent_homes" ADD CONSTRAINT "agent_homes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_homes" ADD CONSTRAINT "agent_homes_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_overview_snapshots" ADD CONSTRAINT "recruiting_overview_snapshots_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_overview_snapshots" ADD CONSTRAINT "recruiting_overview_snapshots_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

