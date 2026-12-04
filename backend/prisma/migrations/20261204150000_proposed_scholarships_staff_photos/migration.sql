-- Follow-up batch (2026-12-04): scholarship proposals + staff photos.
-- ADDITIVE ONLY.
--
-- Item 1: widen the scholarship_awards status CHECK to admit 'proposed'.
-- Existing rows are untouched: the widened CHECK still admits the three
-- current values, and no data migration runs. The partial unique index
-- (one ACTIVE award per student) needs no change — it only matches
-- status = 'active', so proposed rows can never block confirmation.
-- Fee reads already filter status = 'active', so proposals can never
-- affect fees until confirmed.
ALTER TABLE "scholarship_awards" DROP CONSTRAINT "scholarship_awards_status_check";
ALTER TABLE "scholarship_awards" ADD CONSTRAINT "scholarship_awards_status_check" CHECK ("status" IN ('active', 'superseded', 'revoked', 'proposed'));

-- Item 4: optional per-teacher photo, stored as a client-compressed
-- data URL (same precedent as the per-student photo): the browser
-- compresses to <=200KB and the API enforces the tighter cap. The
-- DB CHECK caps abuse at 300000 chars, mirroring students.photoUrl.
ALTER TABLE "staff" ADD COLUMN "photoUrl" TEXT;
ALTER TABLE "staff" ADD CONSTRAINT "staff_photoUrl_check" CHECK ("photoUrl" IS NULL OR (LENGTH("photoUrl") <= 300000 AND "photoUrl" LIKE 'data:image/%'));
