-- One-time cleanup (FOUR test schools, Dec 2026 verification program).
-- Deletes ONLY the TEST schools below. The WHERE clause is the safety
-- guard, so no other school can ever be affected. All tenant tables
-- cascade from schools (ON DELETE CASCADE), so each school's users,
-- classes, students, attendance, fees, messages, results and every
-- other record go with it in the same statement.
-- Safe on a fresh/empty database: the DELETE simply affects 0 rows.
-- Idempotent: re-running deletes 0 rows (the schools are already gone).
--
-- SCHOOLS (all created by live signup/verification checks, Nov 30-Dec 2):
--   "Brevo Live Test School" (plcywgtn@sharklasers.com) — Brevo proof 20 Nov
--   "New Domain Test School" (chixphxm@sharklasers.com) — new-domain proof 30 Nov
--   "Verify Test School 2" (tochopyc@sharklasers.com) — verification re-check 2 Dec
--   "Verify Test School 3" (acvfhbii@sharklasers.com) — post-deploy re-smoke 2 Dec
-- Triple guard per school (slug OR name OR admin email): the email
-- fallback covers a slug that differs from the expected one (e.g. signup
-- appending a suffix on collision); the name guard covers an email typo.
-- All three guards use test-only values that cannot match a real school.
--
-- EXPLICITLY KEPT — DO NOT ADD TO THIS MIGRATION:
--   Demo School (slug demo-school, eocmdtmk@sharklasers.com) — the user's
--     ordered demo for admin-panel navigation; still in active use.
--   The owner's school (majidalioffical0@gmail.com) and Ali Khan Public
--     School — real schools; never touched.
--   adminmailx@gmail.com — the USER'S OWN test account ("Keep it",
--     2026-11-19). It is NOT a test school of this program.
DELETE FROM schools
WHERE slug IN ('brevo-live-test-school', 'new-domain-test-school', 'verify-test-school-2', 'verify-test-school-3')
   OR name IN ('Brevo Live Test School', 'New Domain Test School', 'Verify Test School 2', 'Verify Test School 3')
   OR id IN (SELECT "schoolId" FROM users WHERE email IN ('plcywgtn@sharklasers.com', 'chixphxm@sharklasers.com', 'tochopyc@sharklasers.com', 'acvfhbii@sharklasers.com'));
