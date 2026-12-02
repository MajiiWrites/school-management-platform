/**
 * SMS-app delivery links (Messaging Center, 2026-12-03).
 *
 * The website cannot send SMS itself — no website can send from a SIM.
 * What the website CAN do, for free, is build an `sms:` click-to-send
 * link with the parent's number and the message pre-filled: the admin
 * taps it, the phone's own Messages app opens with the exact recipient
 * and text, and one tap on Send in the Messages app sends it from the
 * phone's own SIM. No companion app, no gateway, no per-message charge
 * beyond the sender's own mobile plan.
 *
 * HONESTY RULE: opening an sms: link is recorded as "opened in
 * Messages", never as "delivered". The site cannot confirm the admin
 * then tapped Send in the Messages app, so no code path may mark an
 * SMS-app message 'delivered' — see recordSmsOpened() in service.ts.
 *
 * Phone format: the sms: URI takes the E.164 number WITH '+', e.g.
 * sms:+923001234567?body=... Only validated Pakistani numbers are
 * linked (isValidPK) — an invalid number yields null so the UI can show
 * "no valid number" instead of a broken link.
 */
import { isValidPK, normalizePK } from './phone';

/**
 * Build an sms: click-to-send link. The body is URL-encoded with
 * encodeURIComponent, so Urdu text, line breaks and punctuation survive
 * intact. Returns null when the phone is invalid or the body is empty.
 */
export function smsLink(phone: string | null | undefined, body: string | null | undefined): string | null {
  if (!phone) return null;
  const e164 = normalizePK(phone);
  if (!e164 || !isValidPK(e164)) return null;
  if (!body || !body.trim()) return null;
  return `sms:${e164}?body=${encodeURIComponent(body)}`;
}
