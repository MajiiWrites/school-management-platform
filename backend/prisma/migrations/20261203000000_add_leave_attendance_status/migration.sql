-- Add 'leave' back to the attendance_records status CHECK (2026-12-03).
-- Student attendance is Present / Absent / Leave again: a student on
-- approved leave is NOT absent, so no absent message is drafted for them.
-- Teacher attendance stays Present / Absent only (its CHECK is untouched).
-- No data migration is needed: the 2026-11-07 tightening had already
-- re-mapped every historical 'leave' row to 'absent', so no 'leave'
-- value can be sitting in the table today. IF EXISTS guards the drop
-- so the migration is safe if the constraint name ever differs.

ALTER TABLE "attendance_records" DROP CONSTRAINT IF EXISTS "attendance_records_status_check";
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_status_check" CHECK ("status" IN ('present', 'absent', 'leave'));
