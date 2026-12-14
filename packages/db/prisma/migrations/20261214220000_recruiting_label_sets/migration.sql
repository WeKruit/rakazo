SET statement_timeout = 0;

-- Blind labelling of staff test roles (the holdout set candidate-evaluation changes are promoted on,
-- docs/superpowers/plans/2026-12-14-candidate-evaluation.md). A set freezes the people a role's
-- Results held and the requirements they were found under; each staff labeller gives each person
-- one of four labels with a reason. Labels are evaluation data only: nothing in the role, its search
-- or its ranking reads them. Only the deployment owner's connection (the staff admin view) reads or
-- writes these tables.
CREATE TABLE "recruiting_label_sets" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "roleId" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "frozenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revision" INTEGER NOT NULL,
  "criteria" JSONB NOT NULL,
  "preferences" JSONB NOT NULL,
  CONSTRAINT "recruiting_label_sets_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recruiting_label_sets_roleId_key" ON "recruiting_label_sets"("roleId");
ALTER TABLE "recruiting_label_sets" ADD CONSTRAINT "recruiting_label_sets_roleId_fkey"
  FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "recruiting_label_set_people" (
  "setId" UUID NOT NULL,
  "candidateKey" TEXT NOT NULL,
  CONSTRAINT "recruiting_label_set_people_pkey" PRIMARY KEY ("setId", "candidateKey")
);
ALTER TABLE "recruiting_label_set_people" ADD CONSTRAINT "recruiting_label_set_people_setId_fkey"
  FOREIGN KEY ("setId") REFERENCES "recruiting_label_sets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "recruiting_labels" (
  "setId" UUID NOT NULL,
  "candidateKey" TEXT NOT NULL,
  "labellerId" TEXT NOT NULL,
  "grade" TEXT NOT NULL CHECK ("grade" IN ('A', 'B', 'C', 'D')),
  "reason" TEXT NOT NULL,
  "changeMind" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "recruiting_labels_pkey" PRIMARY KEY ("setId", "candidateKey", "labellerId")
);
ALTER TABLE "recruiting_labels" ADD CONSTRAINT "recruiting_labels_person_fkey"
  FOREIGN KEY ("setId", "candidateKey") REFERENCES "recruiting_label_set_people"("setId", "candidateKey")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Recruiter accounts never read labels: row security with no policy leaves them nothing.
ALTER TABLE "recruiting_label_sets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "recruiting_label_set_people" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "recruiting_labels" ENABLE ROW LEVEL SECURITY;
