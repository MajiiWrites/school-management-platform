-- Delivery providers (2026-12-03): the init CHECK allowed only sim/gateway,
-- but the Messaging Center also records whatsapp + email deliveries, and
-- the SMS-app channel (sms: links, Dec 2026) records 'sms'. Widen the
-- CHECK to every provider the code actually writes. Existing rows are
-- all within the new set (sim/gateway/whatsapp/email), so no data
-- migration is needed. Safe to re-run: DROP IF EXISTS + ADD is idempotent
-- for the constraint name (a second run drops the widened constraint and
-- re-adds the identical one).
ALTER TABLE "message_deliveries" DROP CONSTRAINT IF EXISTS "message_deliveries_provider_check";
ALTER TABLE "message_deliveries" ADD CONSTRAINT "message_deliveries_provider_check" CHECK ("provider" IN ('sim', 'gateway', 'whatsapp', 'email', 'sms'));
