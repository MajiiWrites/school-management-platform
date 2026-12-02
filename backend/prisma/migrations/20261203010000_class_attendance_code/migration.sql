-- Per-class attendance link code (2026-12-03). The admin sets one code
-- per class; the teacher must enter it before the attendance roster
-- opens. Only the SHA-256 hash is stored (never the code itself).
-- Nullable = no code set: the link works exactly as before until the
-- admin sets a code for that class. No data migration needed.
ALTER TABLE "classes" ADD COLUMN "attendanceCodeHash" TEXT;
