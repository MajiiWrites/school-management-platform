-- Feature batch (2026-12-04, 7 items). ADDITIVE ONLY: three new tables
-- (scholarships, advance-payment allocations, posters) and one nullable
-- column (students.photoUrl). No existing table is altered beyond the
-- single nullable column; no data migration; fee_records.status (a
-- GENERATED column) is untouched.

-- Item 6: optional per-student photo, stored as a client-compressed
-- data URL (same precedent as the school logo in settings JSONB), so it
-- survives Render's ephemeral disk. Length CHECK caps abuse; the app
-- enforces the tighter ~165 KB text cap (~120 KB binary).
ALTER TABLE "students" ADD COLUMN "photoUrl" TEXT;
ALTER TABLE "students" ADD CONSTRAINT "students_photoUrl_check" CHECK ("photoUrl" IS NULL OR (LENGTH("photoUrl") <= 300000 AND "photoUrl" LIKE 'data:image/%'));

-- Item 4: scholarship awards. One ACTIVE award per student (partial
-- unique index); history is kept via status superseded/revoked.
-- amountPkr is FROZEN at award time: floor(monthlyAmountAtAward *
-- percent / 100) on the ORIGINAL monthly fee. examId/classId are
-- provenance snapshots (plain strings, no FK) so awards survive exam
-- or class deletion.
CREATE TABLE "scholarship_awards" (
  "id" UUID NOT NULL,
  "schoolId" UUID NOT NULL,
  "studentId" UUID NOT NULL,
  "classId" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "examType" TEXT NOT NULL,
  "groupKey" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  "percentage" DOUBLE PRECISION,
  "percent" INTEGER NOT NULL,
  "monthlyAmountAtAward" INTEGER NOT NULL,
  "amountPkr" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "validFromMonth" TEXT NOT NULL,
  "validUntilMonth" TEXT,
  "supersededById" UUID,
  "createdBy" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "scholarship_awards_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "scholarship_awards_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "scholarship_awards_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "scholarship_awards_percent_check" CHECK ("percent" >= 0 AND "percent" <= 100),
  CONSTRAINT "scholarship_awards_status_check" CHECK ("status" IN ('active', 'superseded', 'revoked')),
  CONSTRAINT "scholarship_awards_groupKey_check" CHECK ("groupKey" IN ('3-5', '6-10'))
);
CREATE INDEX "scholarship_awards_schoolId_studentId_status_idx" ON "scholarship_awards"("schoolId", "studentId", "status");
CREATE INDEX "scholarship_awards_schoolId_examId_idx" ON "scholarship_awards"("schoolId", "examId");
CREATE UNIQUE INDEX "scholarship_awards_one_active_per_student" ON "scholarship_awards"("schoolId", "studentId") WHERE "status" = 'active';

-- Item 3: advance-payment allocations. One row per month touched by one
-- payment; paymentGroupId groups the slices of a single payment.
-- The fee_records rows themselves are updated exactly like payFee does
-- (amountPaid/discount/paidAt/receiptNo); this table is the audit trail
-- and the receipt breakdown. Never write fee_records.status.
CREATE TABLE "fee_payment_allocations" (
  "id" UUID NOT NULL,
  "schoolId" UUID NOT NULL,
  "studentId" UUID NOT NULL,
  "feeRecordId" UUID NOT NULL,
  "paymentGroupId" UUID NOT NULL,
  "month" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "discount" INTEGER NOT NULL DEFAULT 0,
  "paymentMethod" TEXT,
  "receiptNo" TEXT,
  "markedBy" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fee_payment_allocations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fee_payment_allocations_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fee_payment_allocations_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fee_payment_allocations_feeRecordId_fkey" FOREIGN KEY ("feeRecordId") REFERENCES "fee_records"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fee_payment_allocations_amount_check" CHECK ("amount" >= 0 AND ("amount" + "discount") > 0),
  CONSTRAINT "fee_payment_allocations_discount_check" CHECK ("discount" >= 0)
);
CREATE INDEX "fee_payment_allocations_group_idx" ON "fee_payment_allocations"("schoolId", "paymentGroupId");
CREATE INDEX "fee_payment_allocations_student_idx" ON "fee_payment_allocations"("schoolId", "studentId", "month");

-- Item 5: saved AI posters. The poster is rendered locally from the
-- structured design JSON (school name + content); no binary is stored.
-- polished=true means the body text came from the Gemini text polish.
CREATE TABLE "school_posters" (
  "id" UUID NOT NULL,
  "schoolId" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "design" JSONB NOT NULL DEFAULT '{}',
  "polished" BOOLEAN NOT NULL DEFAULT false,
  "sourceAnnouncementId" UUID,
  "createdBy" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "school_posters_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "school_posters_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "school_posters_schoolId_createdAt_idx" ON "school_posters"("schoolId", "createdAt");
