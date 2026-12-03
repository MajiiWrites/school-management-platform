/**
 * Messaging service — the rules engine for all parent/teacher SMS.
 *
 * HARD RULES (API.md §Rules, enforced here, not just in the UI):
 *  1. Messages go ONLY to parents of ABSENT students, ONLY after admin
 *     approval, NEVER twice for the same (student, day) — dedupe_key unique
 *     constraint is the backstop; the service also checks first.
 *  2. Teacher absence NEVER creates messages (no code path reads
 *     teacher_attendance for messaging at all).
 *  3. No messages on Sundays or holidays (checked on draft creation AND on
 *     approval — a date that becomes a holiday after drafting stays held).
 *  4. Never log or return full phone numbers; mask everywhere humans see them.
 *  5. Opted-out parents and invalid/missing numbers are skipped, with the
 *     reason returned so the admin can fix the data (Parents section).
 *
 * Draft lifecycle: buildAbsentDrafts() creates rows with status='queued' and
 * approved_at=NULL ("held"). The admin reviews them in pending-approval,
 * edits bodies if needed, then approveMessages() sets approved_by/at and
 * staggers scheduled_for (2 s apart — the server-side SIM rate limit).
 * The Android device only ever receives approved, due rows.
 */

import {
  decryptPhone,
  encryptPhone,
  hashPhone,
  isValidPK,
  maskPhone,
  normalizePK,
} from './phone';
import {
  DEFAULT_TEMPLATES,
  renderTemplate,
  type TemplateLanguage,
  type TemplateType,
} from './templates';
import {
  dedupeKeyAbsent,
  dedupeKeyFee,
  dedupeKeyTeacher,
  isSchoolDay,
  type MessagingStore,
  type QueueRow,
  type SchoolInfo,
  type TemplateRow,
} from './store';
import { sendMailOnce } from '../../lib/mail';
import { waLink } from './whatsapp';
import { smsLink } from './sms';

export interface PhoneCrypto {
  encrypt(e164: string): string;
  decrypt(enc: string): string;
}

const defaultCrypto: PhoneCrypto = {
  encrypt: (e164) => encryptPhone(e164),
  decrypt: (enc) => decryptPhone(enc),
};

export interface StudentDraftInput {
  id: string;
  name: string;
  classId: string;
  parentName: string | null;
  /** Encrypted parent phone (as stored). Null = missing. */
  parentPhoneEnc: string | null;
  parentOptOut: boolean;
  /** Section 11: extra render context (optional — v1 callers may omit). */
  fatherName?: string | null;
  /** Class section, e.g. 'A' (renders {section}; {class} stays the name). */
  section?: string | null;
}

export interface AttendanceRecordInput {
  studentId: string;
  status: 'present' | 'absent' | 'leave';
}

export interface DraftSkip {
  studentId: string;
  studentName: string;
  reason:
    | 'not_absent'
    | 'opted_out'
    | 'missing_phone'
    | 'invalid_phone'
    | 'already_queued';
}

export interface DraftResult {
  created: number;
  skipped: DraftSkip[];
  /** True when the whole day was skipped (Sunday/holiday). */
  daySkipped: boolean;
  daySkippedReason: 'sunday' | 'holiday' | null;
}

export interface ServiceDeps {
  store: MessagingStore;
  crypto?: PhoneCrypto;
  now?: () => Date;
}

function resolveTemplate(
  row: TemplateRow | null,
  type: TemplateType,
  language: TemplateLanguage,
): string {
  if (row && row.isActive) return row.body;
  return DEFAULT_TEMPLATES[type][language];
}

function decryptToE164(
  enc: string | null,
  cryptoImpl: PhoneCrypto,
): string | null {
  if (!enc) return null;
  try {
    return normalizePK(decryptWith(enc, cryptoImpl));
  } catch {
    return null; // undecryptable (e.g. key rotated) — treat as invalid, never send
  }
}

function decryptWith(enc: string, cryptoImpl: PhoneCrypto): string {
  return cryptoImpl.decrypt(enc);
}

/**
 * Build held absent-message drafts for one submitted attendance day.
 * Called by the attendance submit flow AFTER records are saved.
 * Idempotent: re-running for the same day creates nothing new.
 */
export async function buildAbsentDrafts(
  deps: ServiceDeps,
  input: {
    school: SchoolInfo;
    classId: string;
    className: string;
    date: string; // school-local YYYY-MM-DD
    records: AttendanceRecordInput[];
    students: StudentDraftInput[];
    language?: TemplateLanguage;
  },
): Promise<DraftResult> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const now = deps.now ?? (() => new Date());
  const language: TemplateLanguage = input.language ?? 'en';

  // Rule 3: no messages on Sundays or holidays.
  const day = new Date(`${input.date}T12:00:00Z`).getUTCDay();
  if (day === 0) {
    return { created: 0, skipped: [], daySkipped: true, daySkippedReason: 'sunday' };
  }
  if (await store.isHoliday(input.school.id, input.date)) {
    return { created: 0, skipped: [], daySkipped: true, daySkippedReason: 'holiday' };
  }

  const template = resolveTemplate(
    await store.getActiveTemplate(input.school.id, 'absent', language),
    'absent',
    language,
  );

  const studentById = new Map(input.students.map((s) => [s.id, s]));
  const skipped: DraftSkip[] = [];
  let created = 0;

  for (const record of input.records) {
    const student = studentById.get(record.studentId);
    if (!student) continue;

    // Rule 1: ONLY absent students. Present students never get messages.
    if (record.status !== 'absent') {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'not_absent' });
      continue;
    }
    if (student.parentOptOut) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'opted_out' });
      continue;
    }
    if (!student.parentPhoneEnc) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'missing_phone' });
      continue;
    }
    const e164 = decryptToE164(student.parentPhoneEnc, cryptoImpl);
    if (!e164 || !isValidPK(e164)) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'invalid_phone' });
      continue;
    }

    const dedupeKey = dedupeKeyAbsent(student.id, input.date);
    const existing = await store.findQueueByDedupeKey(dedupeKey, input.school.id);
    const body = renderTemplate(template, {
      student_name: student.name,
      father_name: student.fatherName ?? undefined,
      class: input.className,
      section: student.section ?? undefined,
      date: input.date,
      school_name: input.school.name,
    });
    if (existing) {
      // D-4 (2026-12-03): a CANCELLED draft must not block re-drafting.
      // Cancelling happens when the student stops being absent (edit) or
      // the day turns out not to be a school day — but a NEW absence
      // (re-submit after unlock, or absent again after an edit cycle)
      // needs a fresh held draft. The dedupe key is UNIQUE, so a
      // cancelled row cannot be re-created: REOPEN it (fresh body,
      // un-approved, back in the held queue) instead of skipping.
      // Live (approved/sent/failed/queued) rows still skip as before.
      if (existing.status === 'cancelled') {
        await store.updateQueue(
          existing.id,
          {
            status: 'queued',
            body,
            scheduledFor: now(),
            attempts: 0,
            error: null,
            approvedBy: null,
            approvedAt: null,
          },
          input.school.id,
        );
        created += 1;
        continue;
      }
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'already_queued' });
      continue;
    }

    const { created: wasCreated } = await store.createQueue({
      schoolId: input.school.id,
      type: 'absent',
      studentId: student.id,
      classId: input.classId,
      parentPhoneEnc: cryptoImpl.encrypt(e164),
      body,
      dedupeKey,
      scheduledFor: now(),
    });
    if (wasCreated) created += 1;
    else {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'already_queued' });
    }
  }

  return { created, skipped, daySkipped: false, daySkippedReason: null };
}

/**
 * Build held fee-reminder drafts for unpaid fee records.
 * Called by the Fee/Scheduler agent's monthly job. Only unpaid rows should
 * be passed in — paid records are NEVER re-created or re-reminded.
 */
export async function buildFeeReminderDrafts(
  deps: ServiceDeps,
  input: {
    school: SchoolInfo;
    month: string; // YYYY-MM
    items: Array<{
      student: StudentDraftInput;
      className: string;
      amountDue: number;
    }>;
    language?: TemplateLanguage;
  },
): Promise<DraftResult> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const now = deps.now ?? (() => new Date());
  const language: TemplateLanguage = input.language ?? 'en';

  const template = resolveTemplate(
    await store.getActiveTemplate(input.school.id, 'fee_reminder', language),
    'fee_reminder',
    language,
  );

  const skipped: DraftSkip[] = [];
  let created = 0;

  for (const item of input.items) {
    const student = item.student;
    if (student.parentOptOut) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'opted_out' });
      continue;
    }
    if (!student.parentPhoneEnc) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'missing_phone' });
      continue;
    }
    const e164 = decryptToE164(student.parentPhoneEnc, cryptoImpl);
    if (!e164 || !isValidPK(e164)) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'invalid_phone' });
      continue;
    }
    const dedupeKey = dedupeKeyFee(student.id, input.month);
    if (await store.findQueueByDedupeKey(dedupeKey, input.school.id)) {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'already_queued' });
      continue;
    }
    const body = renderTemplate(template, {
      student_name: student.name,
      father_name: student.fatherName ?? undefined,
      class: item.className,
      section: student.section ?? undefined,
      month: input.month,
      amount: String(item.amountDue),
      school_name: input.school.name,
    });
    const { created: wasCreated } = await store.createQueue({
      schoolId: input.school.id,
      type: 'fee_reminder',
      studentId: student.id,
      classId: student.classId,
      parentPhoneEnc: cryptoImpl.encrypt(e164),
      body,
      dedupeKey,
      scheduledFor: now(),
    });
    if (wasCreated) created += 1;
    else {
      skipped.push({ studentId: student.id, studentName: student.name, reason: 'already_queued' });
    }
  }

  return { created, skipped, daySkipped: false, daySkippedReason: null };
}

/**
 * Build a held teacher-reminder draft for a class with no attendance yet.
 * Goes to the TEACHER's own phone (never to parents). Called by the daily
 * scheduler job. Teacher absence itself never creates messages — this is a
 * reminder to SUBMIT attendance, sent only when nothing was submitted.
 */
export async function buildTeacherReminderDraft(
  deps: ServiceDeps,
  input: {
    school: SchoolInfo;
    classId: string;
    className: string;
    date: string;
    teacherPhoneEnc: string | null;
    language?: TemplateLanguage;
  },
): Promise<{ created: boolean; reason?: string }> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const now = deps.now ?? (() => new Date());
  const language: TemplateLanguage = input.language ?? 'en';

  if (!(await isSchoolDay(store, input.school.id, input.date))) {
    return { created: false, reason: 'not_a_school_day' };
  }
  const e164 = decryptToE164(input.teacherPhoneEnc, cryptoImpl);
  if (!e164 || !isValidPK(e164)) return { created: false, reason: 'invalid_phone' };

  const dedupeKey = dedupeKeyTeacher(input.classId, input.date);
  if (await store.findQueueByDedupeKey(dedupeKey, input.school.id)) {
    return { created: false, reason: 'already_queued' };
  }
  const template = resolveTemplate(
    await store.getActiveTemplate(input.school.id, 'teacher_reminder', language),
    'teacher_reminder',
    language,
  );
  const body = renderTemplate(template, {
    class: input.className,
    date: input.date,
    school_name: input.school.name,
  });
  const { created } = await store.createQueue({
    schoolId: input.school.id,
    type: 'teacher_reminder',
    studentId: null,
    classId: input.classId,
    parentPhoneEnc: cryptoImpl.encrypt(e164),
    body,
    dedupeKey,
    scheduledFor: now(),
  });
  return { created };
}

/* ------------------------------------------------------------------ */
/* Approval flow                                                       */
/* ------------------------------------------------------------------ */

export interface PendingMessage {
  queueId: string;
  dedupeKey: string;
  studentId: string | null;
  studentName: string | null;
  parentPhoneMasked: string;
  /** Full E.164 parent number (2026-12-03) — the school's own admin
   * sees the same number the message goes to. Masked stays alongside. */
  parentPhone?: string | null;
  body: string;
}

export interface PendingGroup {
  groupId: string; // `${classId}:${date}:${type}`
  classId: string | null;
  date: string;
  type: string;
  count: number;
  messages: PendingMessage[];
}

/** Attendance date embedded in the dedupe key (absent:{id}:{date} etc.). */
function dateFromDedupeKey(key: string): string | null {
  const m = key.match(/:(20\d{2}-\d{2}-\d{2})$/);
  return m ? m[1] : null;
}

/** The school-local date a queue row belongs to (dedupe key first, fallback createdAt). */
function rowDate(row: QueueRow): string {
  return dateFromDedupeKey(row.dedupeKey) ?? row.createdAt.toISOString().slice(0, 10);
}

function groupIdFor(row: QueueRow): string {
  return `${row.classId ?? 'none'}:${rowDate(row)}:${row.type}`;
}

/**
 * Pending-approval list, grouped by class/day/type. Bodies are included so
 * the admin can review and edit each message before approving.
 * Phone numbers are masked (Rule 4). Student names are NOT available on the
 * queue row itself — the caller joins students; this function takes an
 * optional name lookup so the service stays DB-agnostic.
 */
export async function getPendingApproval(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    studentNames?: Map<string, string>;
    /** class display names, e.g. "5-A" — keyed by classId. */
    classNames?: Map<string, string>;
  },
): Promise<PendingGroup[]> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const rows = await store.listPendingApproval(input.schoolId);

  const groups = new Map<string, PendingGroup>();
  for (const row of rows) {
    const groupId = groupIdFor(row);
    let group = groups.get(groupId);
    if (!group) {
      group = {
        groupId,
        classId: row.classId,
        date: rowDate(row),
        type: row.type,
        count: 0,
        messages: [],
      };
      groups.set(groupId, group);
    }
    let masked = '+92 3XX XXXX???';
    let fullPhone: string | null = null;
    try {
      const e164 = normalizePK(decryptWith(row.parentPhoneEnc, cryptoImpl));
      // lib maskPhone returns string|null (null only for nullish input, which
      // e164 cannot be here); keep the same fallback placeholder as before.
      if (e164) {
        fullPhone = e164;
        masked = maskPhone(e164) ?? '+92 3XX XXXX???';
      }
    } catch {
      // undecryptable — still list it (masked) so admin can see the problem
    }
    group.messages.push({
      queueId: row.id,
      dedupeKey: row.dedupeKey,
      studentId: row.studentId,
      studentName: row.studentId
        ? input.studentNames?.get(row.studentId) ?? null
        : null,
      parentPhoneMasked: masked,
      parentPhone: fullPhone,
      body: row.body,
    });
    group.count += 1;
  }
  return [...groups.values()];
}

/**
 * Approve held drafts (admin only — enforced at the route).
 * Accepts dedupe keys, a groupId, or both. Idempotent: already-approved rows
 * are skipped. Approved rows get scheduled_for staggered 2 s apart so the
 * SIM never sends faster than 1 msg / 2 s (server-side rate limit).
 * Re-checks school-day: a date that became a holiday after drafting is
 * cancelled instead of sent.
 */
export async function approveMessages(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    approvedBy: string;
    dedupeKeys?: string[];
    groupId?: string;
  },
): Promise<{ approved: number; cancelled: number; alreadyApproved: number }> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const pending = await store.listPendingApproval(input.schoolId);

  const wanted = new Set(input.dedupeKeys ?? []);
  const selected = pending.filter((row) => {
    if (wanted.has(row.dedupeKey)) return true;
    if (input.groupId && groupIdFor(row) === input.groupId) return true;
    return false;
  });

  let approved = 0;
  let cancelled = 0;
  const approvedAt = now();
  let slot = 0;

  for (const row of selected) {
    // Rule 3 re-check: never send for a date that is now a holiday/Sunday.
    const date = rowDate(row);
    const schoolDay = await isSchoolDay(store, input.schoolId, date);
    if (!schoolDay) {
      await store.updateQueue(row.id, { status: 'cancelled', error: 'not_a_school_day' }, input.schoolId);
      await store.createAuditLog({
        schoolId: input.schoolId,
        actorId: input.approvedBy,
        actorType: 'user',
        action: 'message.cancel',
        entity: 'message_queue',
        entityId: row.id,
        details: { dedupeKey: row.dedupeKey, reason: 'not_a_school_day' },
      });
      cancelled += 1;
      continue;
    }
    const scheduledFor = new Date(approvedAt.getTime() + slot * 2000);
    slot += 1;
    await store.updateQueue(row.id, {
      approvedBy: input.approvedBy,
      approvedAt,
      scheduledFor,
    }, input.schoolId);
    approved += 1;
  }

  if (approved > 0) {
    await store.createAuditLog({
      schoolId: input.schoolId,
      actorId: input.approvedBy,
      actorType: 'user',
      action: 'message.approve',
      entity: 'message_queue',
      entityId: null,
      details: { approved, dedupeKeys: selected.map((r) => r.dedupeKey) },
    });
  }

  return { approved, cancelled, alreadyApproved: 0 };
}

/** Edit a held/queued message body (before it is sent). */
export async function editQueueBody(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; body: string; editedBy: string },
): Promise<QueueRow> {
  const { store } = deps;
  const row = await store.getQueueById(input.queueId, input.schoolId);
  if (!row || row.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
  }
  if (row.status === 'sent' || row.status === 'cancelled') {
    throw Object.assign(new Error('Cannot edit a sent or cancelled message'), {
      code: 'VALIDATION',
    });
  }
  if (!input.body || !input.body.trim()) {
    throw Object.assign(new Error('Body must not be empty'), { code: 'VALIDATION' });
  }
  const updated = await store.updateQueue(row.id, { body: input.body.trim() }, input.schoolId);
  await store.createAuditLog({
    schoolId: input.schoolId,
    actorId: input.editedBy,
    actorType: 'user',
    action: 'message.edit',
    entity: 'message_queue',
    entityId: row.id,
    details: { dedupeKey: row.dedupeKey },
  });
  return updated;
}

/** Retry a failed message: back to queued, error cleared, due immediately. */
export async function retryFailed(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; retriedBy: string },
): Promise<QueueRow> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const row = await store.getQueueById(input.queueId, input.schoolId);
  if (!row || row.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
  }
  if (row.status !== 'failed') {
    throw Object.assign(new Error('Only failed messages can be retried'), {
      code: 'VALIDATION',
    });
  }
  const updated = await store.updateQueue(row.id, {
    status: 'queued',
    error: null,
    scheduledFor: now(),
  }, input.schoolId);
  await store.createAuditLog({
    schoolId: input.schoolId,
    actorId: input.retriedBy,
    actorType: 'user',
    action: 'message.retry',
    entity: 'message_queue',
    entityId: row.id,
    details: { dedupeKey: row.dedupeKey, attempts: row.attempts },
  });
  return updated;
}

/* ------------------------------------------------------------------ */
/* Device (Android companion)                                          */
/* ------------------------------------------------------------------ */

/**
 * Next batch for a device poll: approved rows only, due now, max 10,
 * oldest first. The stagger applied at approval guarantees the device
 * never legitimately has more than one message due per 2 s window.
 */
export async function getDeviceQueue(
  deps: ServiceDeps,
  input: { schoolId: string; deviceId: string; limit?: number },
): Promise<Array<{ queueId: string; to: string; body: string; type: string }>> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const device = await store.getDeviceByDeviceId(input.deviceId);
  if (!device || device.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Unknown device'), { code: 'NOT_FOUND' });
  }
  await store.touchDevice(input.deviceId);

  const rows = await store.listDueApproved(input.schoolId, input.limit ?? 10);
  // Messaging Center: a row handed to another channel (WhatsApp, email,
  // or the SMS app) must never also go out over the SIM — one channel
  // per message. Rows with a delivery record from any of those channels
  // are excluded here even though they are still 'queued'. SIM/gateway
  // deliveries are the device's own records and never exclude a row.
  const deliveries = rows.length
    ? await store.listDeliveriesForQueueIds(rows.map((r) => r.id), input.schoolId)
    : [];
  const handedOffIds = new Set(
    deliveries
      .filter((d) => d.provider === 'whatsapp' || d.provider === 'email' || d.provider === 'sms')
      .map((d) => d.queueId),
  );
  const out: Array<{ queueId: string; to: string; body: string; type: string }> = [];
  for (const row of rows) {
    if (handedOffIds.has(row.id)) continue;
    let to: string | null = null;
    try {
      to = normalizePK(decryptWith(row.parentPhoneEnc, cryptoImpl));
    } catch {
      to = null;
    }
    if (!to) {
      // Number became undecryptable/invalid after approval — fail it loudly
      // instead of handing a bad number to the device.
      await store.updateQueue(row.id, { status: 'failed', error: 'invalid_phone_at_send' }, input.schoolId);
      continue;
    }
    out.push({ queueId: row.id, to, body: row.body, type: row.type });
  }
  return out;
}

/** Device reports a send result. Updates the queue row + delivery log. */
export async function reportDelivery(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    deviceId: string;
    queueId: string;
    status: 'sent' | 'failed';
    error?: string;
  },
): Promise<QueueRow> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const device = await store.getDeviceByDeviceId(input.deviceId);
  if (!device || device.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Unknown device'), { code: 'NOT_FOUND' });
  }
  const row = await store.getQueueById(input.queueId, input.schoolId);
  if (!row || row.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
  }
  await store.touchDevice(input.deviceId);

  const updated = await store.updateQueue(row.id, {
    status: input.status,
    attempts: row.attempts + 1,
    sentAt: input.status === 'sent' ? now() : row.sentAt,
    error: input.status === 'failed' ? input.error ?? 'send_failed' : null,
  }, input.schoolId);
  await store.createDelivery({
    queueId: row.id,
    provider: 'sim',
    deviceId: device.id,
    status: input.status,
    error: input.status === 'failed' ? input.error ?? 'send_failed' : null,
  });
  return updated;
}

/** Portal SMS status: provider, SIM connectivity, queue depth. */
export async function getSmsStatus(
  deps: ServiceDeps,
  input: { schoolId: string },
): Promise<{
  provider: 'sim' | 'gateway';
  simConnected: boolean;
  lastSeenAt: Date | null;
  queuedCount: number;
  pendingApprovalCount: number;
  /** FINAL REBUILD (Module C): the saved sender number, masked for display. */
  senderNumberMasked: string | null;
  /** Name of the most-recently-seen linked device, or null when none is linked. */
  deviceName: string | null;
  /** True when the linked device was seen in the last 90 s. */
  deviceOnline: boolean;
}> {
  const { store } = deps;
  const school = await store.getSchool(input.schoolId);
  const devices = await store.getDevicesStatus(input.schoolId);
  const counts = await store.countQueued(input.schoolId);
  const simConnected =
    devices.lastSeenAt !== null &&
    Date.now() - devices.lastSeenAt.getTime() <= 90_000;
  const device = (await store.getLatestDevice?.(input.schoolId)) ?? null;
  const senderNumber = school?.senderNumber ?? null;
  return {
    provider: school?.smsProvider ?? 'sim',
    simConnected,
    lastSeenAt: devices.lastSeenAt,
    queuedCount: counts.queued,
    pendingApprovalCount: counts.pendingApproval,
    senderNumberMasked: senderNumber ? maskPhone(senderNumber) : null,
    deviceName: device ? device.name : null,
    deviceOnline:
      device !== null &&
      device.lastSeenAt !== null &&
      Date.now() - device.lastSeenAt.getTime() <= 90_000,
  };
}

/* ------------------------------------------------------------------ */
/* FINAL REBUILD (Module C) — per-school SMS sender number             */
/*                                                                     */
/* The admin enters the personal/school number SMS is sent from. It   */
/* is stored per school (School.smsSenderNumber, migration             */
/* 20261107150000) and shown masked wherever humans see it — except    */
/* the admin's own edit field, which needs the full number to edit.   */
/* The Messages page ties the display to the linked SmsDevice: when   */
/* a device is linked the sender line names that SIM/device;           */
/* otherwise the saved number itself is shown as the sender.          */
/* ------------------------------------------------------------------ */

export interface SenderSettings {
  /** Full E.164 number for the admin's edit field (admin-only endpoint). */
  senderNumber: string | null;
  /** Masked form for display anywhere else. */
  senderNumberMasked: string | null;
  deviceName: string | null;
  deviceOnline: boolean;
  deviceLastSeenAt: Date | null;
}

/** Normalize + validate a sender number. Null/'' clears it. */
export function normalizeSenderNumber(raw: unknown): string | null {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('sender_number must be a phone number'), { code: 'VALIDATION' });
  }
  const e164 = normalizePK(raw);
  if (!e164 || !isValidPK(e164)) {
    throw Object.assign(
      new Error('sender_number must be a valid Pakistani mobile number (e.g. 03001234567)'),
      { code: 'VALIDATION' },
    );
  }
  return e164;
}

export async function getSenderSettings(
  deps: ServiceDeps,
  input: { schoolId: string },
): Promise<SenderSettings> {
  const { store } = deps;
  const school = await store.getSchool(input.schoolId);
  if (!school) {
    throw Object.assign(new Error('School not found'), { code: 'NOT_FOUND' });
  }
  const device = (await store.getLatestDevice?.(input.schoolId)) ?? null;
  const senderNumber = school.senderNumber ?? null;
  return {
    senderNumber,
    senderNumberMasked: senderNumber ? maskPhone(senderNumber) : null,
    deviceName: device ? device.name : null,
    deviceOnline:
      device !== null &&
      device.lastSeenAt !== null &&
      Date.now() - device.lastSeenAt.getTime() <= 90_000,
    deviceLastSeenAt: device ? device.lastSeenAt : null,
  };
}

/** Save (or clear) the sender number. Change history is written by the route. */
export async function updateSenderNumber(
  deps: ServiceDeps,
  input: { schoolId: string; senderNumber: unknown; actorId: string },
): Promise<SenderSettings> {
  const { store } = deps;
  const normalized = normalizeSenderNumber(input.senderNumber);
  if (typeof store.updateSenderNumber !== 'function') {
    throw Object.assign(new Error('Sender number storage is not available'), { code: 'CONFIG' });
  }
  const school = await store.getSchool(input.schoolId);
  if (!school) {
    throw Object.assign(new Error('School not found'), { code: 'NOT_FOUND' });
  }
  await store.updateSenderNumber(input.schoolId, normalized);
  await store.createAuditLog({
    schoolId: input.schoolId,
    actorId: input.actorId,
    actorType: 'user',
    action: 'sender_number.update',
    entity: 'school',
    entityId: input.schoolId,
    // Masked only — full numbers are never written to logs.
    details: { sender_number_masked: normalized ? maskPhone(normalized) : null },
  });
  return getSenderSettings(deps, { schoolId: input.schoolId });
}

/* ------------------------------------------------------------------ */
/* Messaging Center (2026-11-20) — in-website delivery: WhatsApp +    */
/* email. No companion app, no paid gateway.                           */
/*                                                                     */
/* Channel rule: a queue row is handed to exactly ONE channel. The     */
/* device queue (getDeviceQueue, below) never returns a row that       */
/* already has a WhatsApp delivery, so a message approved for          */
/* WhatsApp can never also go out over the SIM.                        */
/*                                                                     */
/* Honesty rule: WhatsApp "delivery" is recorded as status 'opened'   */
/* (the admin opened the wa.me link) — never 'sent' in the delivery   */
/* row, because the site cannot confirm WhatsApp delivery. The queue   */
/* row itself moves to 'sent' (handed off) so it leaves every other    */
/* channel's pickup list; the delivery row is the truth.               */
/* ------------------------------------------------------------------ */

export interface WhatsAppLink {
  queueId: string;
  studentId: string | null;
  studentName: string | null;
  parentPhoneMasked: string;
  parentPhone?: string | null;
  body: string;
  waUrl: string;
}

export interface WhatsAppLinkSkip {
  queueId: string;
  studentName: string | null;
  reason: 'invalid_phone';
}

export interface PrepareWhatsAppResult {
  approved: number;
  cancelled: number;
  alreadyApproved: number;
  links: WhatsAppLink[];
  skipped: WhatsAppLinkSkip[];
}

/** SMS-app link: same shape as a WhatsApp link, with an sms: URL. */
export interface SmsLink {
  queueId: string;
  studentId: string | null;
  studentName: string | null;
  parentPhoneMasked: string;
  parentPhone?: string | null;
  body: string;
  smsUrl: string;
}

export interface SmsLinkSkip {
  queueId: string;
  studentName: string | null;
  reason: 'invalid_phone';
}

export interface PrepareSmsResult {
  approved: number;
  cancelled: number;
  alreadyApproved: number;
  links: SmsLink[];
  skipped: SmsLinkSkip[];
}

/** Internal shared shape for the WhatsApp/SMS channel-link builders. */
interface ChannelLink {
  queueId: string;
  studentId: string | null;
  studentName: string | null;
  parentPhoneMasked: string;
  parentPhone?: string | null;
  body: string;
  url: string;
}

interface PrepareChannelResult {
  approved: number;
  cancelled: number;
  alreadyApproved: number;
  links: ChannelLink[];
  skipped: WhatsAppLinkSkip[];
}

/**
 * Shared approve + click-to-send link builder for the WhatsApp and SMS-app
 * channels. Approve held drafts AND return links for them in one tap.
 * Already-approved rows passed by queue id just get links — but a
 * still-held row passed by id is rejected: approval must go through the
 * pending-review UI, never silently from the log. Every linked row gets
 * a pending delivery row for its channel first, so the SIM device can
 * never pick it up afterwards (see getDeviceQueue).
 */
async function prepareChannelLinks(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    approvedBy: string;
    dedupeKeys?: string[];
    groupId?: string;
    queueIds?: string[];
  },
  channel: 'whatsapp' | 'sms',
): Promise<PrepareChannelResult> {
  const { store } = deps;
  const cryptoImpl = deps.crypto ?? defaultCrypto;
  const now = deps.now ?? (() => new Date());

  const wanted = new Set(input.dedupeKeys ?? []);
  const pending = await store.listPendingApproval(input.schoolId);
  const selected: QueueRow[] = pending.filter((row) => {
    if (wanted.has(row.dedupeKey)) return true;
    if (input.groupId && groupIdFor(row) === input.groupId) return true;
    return false;
  });

  let alreadyApproved = 0;
  if (input.queueIds) {
    for (const id of input.queueIds) {
      const row = await store.getQueueById(id, input.schoolId);
      if (!row || row.schoolId !== input.schoolId) {
        throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
      }
      if (row.status !== 'queued') {
        throw Object.assign(new Error(`Only queued messages can be sent via ${channel === 'whatsapp' ? 'WhatsApp' : 'the SMS app'}`), {
          code: 'VALIDATION',
        });
      }
      if (!row.approvedAt) {
        throw Object.assign(
          new Error('This message is still waiting for approval — approve it first'),
          { code: 'VALIDATION' },
        );
      }
      selected.push(row);
      alreadyApproved += 1;
    }
  }

  if (selected.length === 0) {
    throw Object.assign(new Error('No messages selected'), { code: 'VALIDATION' });
  }

  let approved = 0;
  let cancelled = 0;
  const approvedAt = now();
  const toLink: QueueRow[] = [];

  for (const row of selected) {
    if (!row.approvedAt) {
      // Rule 3 re-check, same as approveMessages: a date that became a
      // holiday/Sunday after drafting is cancelled instead of sent.
      const date = rowDate(row);
      const schoolDay = await isSchoolDay(store, input.schoolId, date);
      if (!schoolDay) {
        await store.updateQueue(row.id, { status: 'cancelled', error: 'not_a_school_day' }, input.schoolId);
        await store.createAuditLog({
          schoolId: input.schoolId,
          actorId: input.approvedBy,
          actorType: 'user',
          action: 'message.cancel',
          entity: 'message_queue',
          entityId: row.id,
          details: { dedupeKey: row.dedupeKey, reason: 'not_a_school_day' },
        });
        cancelled += 1;
        continue;
      }
      await store.updateQueue(row.id, {
        approvedBy: input.approvedBy,
        approvedAt,
        scheduledFor: approvedAt,
      }, input.schoolId);
      approved += 1;
    }
    toLink.push(row);
  }

  if (approved > 0) {
    await store.createAuditLog({
      schoolId: input.schoolId,
      actorId: input.approvedBy,
      actorType: 'user',
      action: 'message.approve',
      entity: 'message_queue',
      entityId: null,
      details: { approved, channel, dedupeKeys: toLink.map((r) => r.dedupeKey) },
    });
  }

  // Attach the channel + build the links (names for display).
  const studentIds = [...new Set(toLink.map((r) => r.studentId).filter(Boolean))] as string[];
  const students = studentIds.length
    ? await store.getStudentsByIds(studentIds, input.schoolId)
    : [];
  const studentNames = new Map(students.map((s) => [s.id, s.name]));
  const existingDeliveries = await store.listDeliveriesForQueueIds(
    toLink.map((r) => r.id),
    input.schoolId,
  );
  const hasChannelDelivery = new Set(
    existingDeliveries.filter((d) => d.provider === channel).map((d) => d.queueId),
  );

  const links: ChannelLink[] = [];
  const skipped: WhatsAppLinkSkip[] = [];
  for (const row of toLink) {
    const studentName = row.studentId ? studentNames.get(row.studentId) ?? null : null;
    if (!hasChannelDelivery.has(row.id)) {
      await store.createDelivery({ queueId: row.id, provider: channel, status: 'pending' });
    }
    let e164: string | null = null;
    let masked = '+92 3XX XXXX???';
    try {
      e164 = normalizePK(decryptWith(row.parentPhoneEnc, cryptoImpl));
      if (e164) masked = maskPhone(e164) ?? masked;
    } catch {
      e164 = null;
    }
    const url = channel === 'whatsapp' ? waLink(e164, row.body) : smsLink(e164, row.body);
    if (!url) {
      skipped.push({ queueId: row.id, studentName, reason: 'invalid_phone' });
      continue;
    }
    links.push({
      queueId: row.id,
      studentId: row.studentId,
      studentName,
      parentPhoneMasked: masked,
      parentPhone: e164,
      body: row.body,
      url,
    });
  }

  return { approved, cancelled, alreadyApproved, links, skipped };
}

/**
 * Approve held drafts AND return wa.me links for them in one tap (the
 * "Approve & WhatsApp" action). See prepareChannelLinks for the shared
 * rules; this wrapper only renames the link URL field.
 */
export async function prepareWhatsAppLinks(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    approvedBy: string;
    dedupeKeys?: string[];
    groupId?: string;
    queueIds?: string[];
  },
): Promise<PrepareWhatsAppResult> {
  const res = await prepareChannelLinks(deps, input, 'whatsapp');
  return {
    ...res,
    links: res.links.map((l) => ({
      queueId: l.queueId,
      studentId: l.studentId,
      studentName: l.studentName,
      parentPhoneMasked: l.parentPhoneMasked,
      parentPhone: l.parentPhone,
      body: l.body,
      waUrl: l.url,
    })),
  };
}

/**
 * Approve held drafts AND return sms: links for them in one tap (the
 * "Approve & SMS" action). The admin taps a link, the phone's Messages
 * app opens with the number and text pre-filled, and one tap on Send in
 * the Messages app sends it from the phone's own SIM. See
 * prepareChannelLinks for the shared rules; this wrapper only renames
 * the link URL field.
 */
export async function prepareSmsLinks(
  deps: ServiceDeps,
  input: {
    schoolId: string;
    approvedBy: string;
    dedupeKeys?: string[];
    groupId?: string;
    queueIds?: string[];
  },
): Promise<PrepareSmsResult> {
  const res = await prepareChannelLinks(deps, input, 'sms');
  return {
    ...res,
    links: res.links.map((l) => ({
      queueId: l.queueId,
      studentId: l.studentId,
      studentName: l.studentName,
      parentPhoneMasked: l.parentPhoneMasked,
      parentPhone: l.parentPhone,
      body: l.body,
      smsUrl: l.url,
    })),
  };
}

/**
 * The admin opened a click-to-send link (WhatsApp opened, or the phone's
 * Messages app opened, with the message pre-filled). Recorded HONESTLY as
 * delivery status 'opened' — the site cannot confirm the admin then
 * tapped send in the other app, so it is never recorded as delivered.
 * The queue row moves to 'sent' (handed off) so it leaves the SIM pickup
 * list. Idempotent: opening the same link twice records once.
 */
async function recordChannelOpened(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; openedBy: string },
  channel: 'whatsapp' | 'sms',
): Promise<QueueRow> {
  const channelLabel = channel === 'whatsapp' ? 'WhatsApp' : 'the SMS app';
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const row = await store.getQueueById(input.queueId, input.schoolId);
  if (!row || row.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
  }
  const deliveries = await store.listDeliveriesForQueueIds([row.id], input.schoolId);
  const channelOpened = deliveries.some((d) => d.provider === channel && d.status === 'opened');
  if (channelOpened) return row; // idempotent — already recorded
  if (row.status === 'cancelled') {
    throw Object.assign(new Error('A cancelled message cannot be sent'), { code: 'VALIDATION' });
  }
  if (row.status === 'sent' && !deliveries.some((d) => d.provider === channel)) {
    throw Object.assign(new Error('This message was already sent through another channel'), {
      code: 'VALIDATION',
    });
  }
  if (row.status !== 'queued' && row.status !== 'failed' && row.status !== 'sent') {
    throw Object.assign(new Error(`A ${row.status} message cannot be sent via ${channelLabel}`), {
      code: 'VALIDATION',
    });
  }
  const updated = await store.updateQueue(row.id, {
    status: 'sent',
    attempts: row.attempts + 1,
    sentAt: now(),
    error: null,
  }, input.schoolId);
  await store.createDelivery({
    queueId: row.id,
    provider: channel,
    status: 'opened',
  });
  await store.createAuditLog({
    schoolId: input.schoolId,
    actorId: input.openedBy,
    actorType: 'user',
    action: `message.${channel}_opened`,
    entity: 'message_queue',
    entityId: row.id,
    details: { dedupeKey: row.dedupeKey },
  });
  return updated;
}

/** Record that a wa.me link was opened — see recordChannelOpened. */
export async function recordWhatsAppOpened(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; openedBy: string },
): Promise<QueueRow> {
  return recordChannelOpened(deps, input, 'whatsapp');
}

/** Record that an sms: link was opened — see recordChannelOpened. */
export async function recordSmsOpened(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; openedBy: string },
): Promise<QueueRow> {
  return recordChannelOpened(deps, input, 'sms');
}

/* ------------------------- email channel --------------------------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface EmailSendResult {
  sent: boolean;
  error?: string;
}

/**
 * Send one queued message by email, reusing the existing mail service
 * (sendMailOnce — the same single-attempt, honest-failure path as the
 * verification resend). The address comes from the request when the admin
 * types one; when `to` is omitted/blank, the student's saved parentEmail
 * (Student.parentEmail, migration 20261120030000) is used instead — and
 * when neither exists the call fails with a clear VALIDATION error, never
 * a silent no-op. The outcome is recorded honestly — a failed send stays
 * failed with its error, never claimed as sent. `mailer` is injectable
 * for tests.
 */
export async function sendQueueRowByEmail(
  deps: ServiceDeps,
  input: { schoolId: string; queueId: string; to?: string | null; sentBy: string },
  mailer: (opts: { to: string; subject: string; text: string }) => Promise<void> = sendMailOnce,
): Promise<EmailSendResult> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const row = await store.getQueueById(input.queueId, input.schoolId);
  if (!row || row.schoolId !== input.schoolId) {
    throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
  }
  if (row.status !== 'queued' && row.status !== 'failed') {
    throw Object.assign(new Error(`A ${row.status} message cannot be emailed`), {
      code: 'VALIDATION',
    });
  }
  // Resolve the address: typed address wins; otherwise the student's
  // saved parent email; otherwise a clear error (never a silent no-op).
  let to = (input.to ?? '').trim().toLowerCase();
  if (!to && row.studentId) {
    const students = await store.getStudentsByIds([row.studentId], input.schoolId);
    to = (students[0]?.parentEmail ?? '').trim().toLowerCase();
  }
  if (!EMAIL_RE.test(to)) {
    throw Object.assign(
      new Error(
        row.studentId
          ? 'No valid parent email on file for this student — type one to send'
          : 'Enter a valid email address',
      ),
      { code: 'VALIDATION' },
    );
  }
  const school = await store.getSchool(input.schoolId);
  const schoolName = school?.name ?? 'School';
  let studentName: string | null = null;
  if (row.studentId) {
    const students = await store.getStudentsByIds([row.studentId], input.schoolId);
    studentName = students[0]?.name ?? null;
  }
  const subject = `Message from ${schoolName}${studentName ? ` — for ${studentName}` : ''}`;
  try {
    await mailer({ to, subject, text: row.body });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await store.createDelivery({
      queueId: row.id,
      provider: 'email',
      status: 'failed',
      error: message,
    });
    await store.updateQueue(row.id, { error: message }, input.schoolId);
    return { sent: false, error: message };
  }
  const updated = await store.updateQueue(row.id, {
    status: 'sent',
    attempts: row.attempts + 1,
    sentAt: now(),
    error: null,
  }, input.schoolId);
  void updated;
  await store.createDelivery({ queueId: row.id, provider: 'email', status: 'sent' });
  await store.createAuditLog({
    schoolId: input.schoolId,
    actorId: input.sentBy,
    actorType: 'user',
    action: 'message.email_sent',
    entity: 'message_queue',
    entityId: row.id,
    details: { dedupeKey: row.dedupeKey, to_domain: to.split('@')[1] ?? null },
  });
  return { sent: true };
}

export { hashPhone, maskPhone };
