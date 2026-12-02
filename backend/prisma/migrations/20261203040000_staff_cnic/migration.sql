-- Teachers section (2026-12-03): CNIC for staff records. Stored encrypted
-- (AES-256-GCM, same pattern as phoneEnc) with a SHA-256 hash; nullable
-- because older staff rows have no CNIC. No data migration needed.
ALTER TABLE "staff" ADD COLUMN "cnicEnc" TEXT;
ALTER TABLE "staff" ADD COLUMN "cnicHash" TEXT;
