import bcrypt from 'bcrypt';
import { config } from '../../config';
import { ApiError } from '../../lib/errors';
import { decryptPhone, maskPhone } from '../../lib/crypto';
import { todayInTz, currentMonthInTz, isValidDateString, isNonSchoolDay, dateOnly } from '../../lib/dates';
import { writeAudit } from '../../lib/audit';
import { readPlatformNotice } from '../../lib/platformSettings';
import { writeChangeLogs, logCreate, logDelete } from '../hardening/helpers';
import { paginatedResponse, parsePagination } from '../../lib/pagination';
import type { Db } from '../../lib/db';
import { applyPromotion } from '../sessions/service';

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export async function getDashboard(db: Db, schoolId: string): Promise<Record<string, unknown>> {
  const school = await db.school.findUnique({ where: { id: schoolId } });
  if (!school) throw ApiError.notFound('School not found');
  const tz = school.timezone;
  const today = todayInTz(tz);
  const month = currentMonthInTz(tz);
  // Perf pass (2026-11-20): the 8 reads below used to run one after
  // another (school -> holiday -> classes -> days -> records ->
  // teacherRows -> feeRecords -> notifications) — 8 sequential round-trips
  // to the DB on every dashboard load. Same 8 queries, same result object,
  // now in 3 parallel waves: the holiday check, classes, fee records and
  // notifications are independent given schoolId + today + month, so they
  // run together; today's attendance days + teacher rows follow (they are
  // skipped entirely on a non-school day, as before); the attendance
  // records need the day ids, so they stay last.
  const [nonSchoolDay, classes, feeRecords, notifications] = await Promise.all([
    isNonSchoolDay(db, schoolId, today),
    db.class.findMany({ where: { schoolId: schoolId, deletedAt: null } }),
    db.feeRecord.findMany({ where: { schoolId: schoolId, month, deletedAt: null } }),
    db.notification.findMany({
      where: { schoolId: schoolId },
      orderBy: [{ isRead: 'asc' }, { createdAt: 'desc' }],
      take: 10,
    }),
  ]);
  const [days, teacherRows] = nonSchoolDay
    ? [[], []]
    : await Promise.all([
        db.attendanceDay.findMany({ where: { schoolId: schoolId, date: dateOnly(today) } }),
        db.teacherAttendance.findMany({ where: { schoolId: schoolId, date: dateOnly(today) } }),
      ]);
  const submittedIds = new Set(days.map((d: any) => d.classId));
  let present = 0;
  let absent = 0;
  let leave = 0;
  if (days.length > 0) {
    const records = await db.attendanceRecord.findMany({ where: { attendanceDayId: { in: days.map((d: any) => d.id) } } });
    for (const r of records) {
      if (r.status === 'present') present += 1;
      if (r.status === 'absent') absent += 1;
      if (r.status === 'leave') leave += 1;
    }
  }
  const teachersPresent = teacherRows.filter((r: any) => r.status === 'present').length;
  const teachersAbsent = teacherRows.filter((r: any) => r.status === 'absent').length;

  let feeCollected = 0;
  let feePending = 0;
  for (const r of feeRecords) {
    feeCollected += r.amountPaid ?? 0;
    feePending += Math.max(0, (r.amountDue ?? 0) - (r.discount ?? 0) - (r.amountPaid ?? 0));
  }
  return {
    date: today,
    non_school_day: nonSchoolDay,
    // Platform Admin Panel (2026-11-20): the platform notice, if the
    // platform admin set one. Nothing else in this response changed.
    platform_notice: await readPlatformNotice(db),
    classes_total: classes.length,
    classes_submitted: days.length,
    classes_pending: nonSchoolDay ? 0 : classes.length - submittedIds.size,
    present,
    absent,
    leave,
    teachers_present: teachersPresent,
    teachers_absent: teachersAbsent,
    fee_collected_this_month: feeCollected,
    fee_pending_this_month: feePending,
    // Phase 9 fix: serialize to the snake_case contract (see
    // toNotificationView) — the raw row's `isRead` never matched the
    // frontend's `is_read`, so every notification showed as unread.
    recent_notifications: (notifications as any[]).map(toNotificationView),
  };
}

/** Snake_case audit-log view (the contract the frontend uses) — see
 * listAuditLogs for why the raw Prisma row cannot be returned.
 * D6: `actorEmail` is resolved at read time by listAuditLogs (same pattern
 * as listChangeHistory) — the raw row only carries actorId + actorType,
 * so without it the frontend could only render the bare type ('user'). */
export function toAuditLogView(l: any, actorEmail?: string | null): Record<string, unknown> {
  return {
    id: l.id,
    school_id: l.schoolId ?? null,
    actor_id: l.actorId ?? null,
    actor_type: l.actorType,
    actor_email: actorEmail ?? null,
    action: l.action,
    entity: l.entity,
    entity_id: l.entityId ?? null,
    details: l.details ?? {},
    created_at: l.createdAt ? new Date(l.createdAt).toISOString() : new Date().toISOString(),
  };
}

/** Snake_case notification view (the contract the frontend uses) — see
 * listNotifications for why the raw Prisma row cannot be returned. */
export function toNotificationView(n: any): Record<string, unknown> {
  return {
    id: n.id,
    school_id: n.schoolId ?? null,
    type: n.type,
    title: n.title,
    body: n.body,
    related_type: n.relatedType ?? null,
    related_id: n.relatedId ?? null,
    is_read: n.isRead === true,
    created_at: n.createdAt ? new Date(n.createdAt).toISOString() : new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const SETTING_KEYS = [
  'teacher_reminder_time',
  'fee_auto_send',
  'fee_require_approval',
  'fee_followup_day',
  'sms_provider',
  'teacher_attendance_mode',
  'message_language',
  // 6C-2: school identity + display language. `school_name` and `timezone`
  // live on the schools ROW (columns), the rest in settings JSONB.
  // `language` is the UI language (en/ur); `message_language` (v1) stays
  // the SMS template language — the two are independent.
  'school_name',
  'timezone',
  'school_address',
  'school_phone',
  'logo_url',
  'language',
  // 6D: idle/session timeout in minutes (default 120, min 15, max 1440).
  'session_timeout_minutes',
  // Scholarships (2026-12-04): auto-list policy for Fees > Scholarships.
  'scholarship_enabled',
  'scholarship_top_n_3_5',
  'scholarship_top_n_6_10',
  'scholarship_default_pct',
  // Per-position defaults (2026-12-04 follow-up): 1st/2nd/3rd place %.
  'scholarship_pct_1',
  'scholarship_pct_2',
  'scholarship_pct_3',
] as const;

/**
 * Keys a GET /settings response carries that are NOT editable settings
 * and must never be persisted: derived status (gemini_configured),
 * read-only registration profile fields, and archived_session_ids
 * (written directly by the sessions module, surfaced via the spread).
 * validateSettings IGNORES them instead of rejecting the whole PATCH —
 * a save echoed from a GET response must never fail because of them
 * (2026-12-04: "Unknown setting: gemini_configured" blocked every
 * Settings save, including logo uploads). Genuinely unknown keys still
 * throw, so the typo guard is preserved.
 */
const READONLY_SETTING_KEYS = new Set([
  'gemini_configured',
  'tehsil',
  'district',
  'province',
  'category',
  'org_type',
  'admin_name',
  'admin_phone_masked',
  'archived_session_ids',
]);

export function validateSettings(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (READONLY_SETTING_KEYS.has(key)) continue; // derived/read-only: ignore, never persist
    if (!(SETTING_KEYS as readonly string[]).includes(key)) {
      throw ApiError.validation(`Unknown setting: ${key}`);
    }
    switch (key) {
      case 'teacher_reminder_time':
        if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) throw ApiError.validation('teacher_reminder_time must be HH:MM');
        out[key] = value;
        break;
      case 'fee_auto_send':
      case 'fee_require_approval':
        if (typeof value !== 'boolean') throw ApiError.validation(`${key} must be a boolean`);
        out[key] = value;
        break;
      case 'fee_followup_day':
        if (value !== null && (typeof value !== 'number' || value < 1 || value > 28)) {
          throw ApiError.validation('fee_followup_day must be null or an integer 1–28');
        }
        out[key] = value;
        break;
      case 'sms_provider':
        if (value !== 'sim' && value !== 'gateway') throw ApiError.validation("sms_provider must be 'sim' or 'gateway'");
        out[key] = value;
        break;
      case 'teacher_attendance_mode':
        if (value !== 'admin' && value !== 'link') throw ApiError.validation("teacher_attendance_mode must be 'admin' or 'link'");
        out[key] = value;
        break;
      case 'message_language':
        if (value !== 'en' && value !== 'ur') throw ApiError.validation("message_language must be 'en' or 'ur'");
        out[key] = value;
        break;
      // 6C-2 keys.
      case 'school_name':
        if (typeof value !== 'string' || value.trim().length < 2 || value.trim().length > 200) {
          throw ApiError.validation('school_name must be 2–200 chars');
        }
        out[key] = value.trim();
        break;
      case 'timezone':
        if (typeof value !== 'string' || !/^[A-Za-z_]+\/[A-Za-z_+-]+$/.test(value) && value !== 'UTC') {
          throw ApiError.validation('timezone must be an IANA name (e.g. Asia/Karachi) or UTC');
        }
        try {
          Intl.DateTimeFormat('en-CA', { timeZone: value });
        } catch {
          throw ApiError.validation('timezone is not a known IANA timezone');
        }
        out[key] = value;
        break;
      case 'school_address':
        if (typeof value !== 'string' || value.trim().length > 500) throw ApiError.validation('school_address must be a string (max 500 chars)');
        out[key] = value.trim();
        break;
      case 'school_phone':
        if (typeof value !== 'string' || value.trim().length > 30) throw ApiError.validation('school_phone must be a string (max 30 chars)');
        out[key] = value.trim();
        break;
      case 'logo_url': {
        // Either an https URL or a data:image/* URL (uploaded logo, see the
        // frontend Settings page — FileReader → data URL, capped at ~500 KB).
        if (typeof value !== 'string' || value.length > 700_000) throw ApiError.validation('logo_url is too large (max ~500 KB image)');
        if (value !== '' && !value.startsWith('data:image/') && !value.startsWith('https://')) {
          throw ApiError.validation('logo_url must be an https URL or a data:image/* URL');
        }
        out[key] = value;
        break;
      }
      case 'language':
        if (value !== 'en' && value !== 'ur') throw ApiError.validation("language must be 'en' or 'ur'");
        out[key] = value;
        break;
      case 'session_timeout_minutes':
        // 6D: min 15 (an access token already lives 15 min — shorter would
        // log out active users), max 1440 (24 h).
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 15 || value > 1440) {
          throw ApiError.validation('session_timeout_minutes must be an integer between 15 and 1440');
        }
        out[key] = value;
        break;
      // Scholarships (2026-12-04).
      case 'scholarship_enabled':
        if (typeof value !== 'boolean') throw ApiError.validation('scholarship_enabled must be a boolean');
        out[key] = value;
        break;
      case 'scholarship_top_n_3_5':
      case 'scholarship_top_n_6_10':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) {
          throw ApiError.validation(`${key} must be a whole number from 1 to 10`);
        }
        out[key] = value;
        break;
      case 'scholarship_default_pct':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
          throw ApiError.validation('scholarship_default_pct must be a whole number from 0 to 100');
        }
        out[key] = value;
        break;
      case 'scholarship_pct_1':
      case 'scholarship_pct_2':
      case 'scholarship_pct_3':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
          throw ApiError.validation(`${key} must be a whole number from 0 to 100`);
        }
        out[key] = value;
        break;
    }
  }
  return out;
}

export async function getSettings(db: Db, schoolId: string): Promise<Record<string, unknown>> {
  const school = await db.school.findUnique({ where: { id: schoolId } });
  if (!school) throw ApiError.notFound('School not found');
  const settings = (school.settings as Record<string, unknown>) ?? {};
  // Registration profile (2026-11-08, read-only in this round): sourced
  // from the school ROW, never from settings JSON — except school_address,
  // where a legacy JSON value is kept as fallback for schools registered
  // before the address moved to the row. The earliest admin user supplies
  // admin_name / admin_phone_masked (decrypted then masked; a corrupt or
  // missing phone yields null, never a throw or a raw number).
  let admin: any = null;
  try {
    admin =
      typeof (db as any).user?.findFirst === 'function'
        ? await db.user.findFirst({ where: { schoolId: schoolId, role: 'admin' }, orderBy: [{ createdAt: 'asc' }] })
        : null;
  } catch {
    admin = null;
  }
  let adminPhoneMasked: string | null = null;
  if (admin?.phoneEnc) {
    try {
      adminPhoneMasked = maskPhone(decryptPhone(admin.phoneEnc));
    } catch {
      adminPhoneMasked = null;
    }
  }
  return {
    teacher_reminder_time: '08:00',
    fee_auto_send: false,
    fee_require_approval: true,
    fee_followup_day: null,
    sms_provider: 'sim',
    teacher_attendance_mode: 'admin',
    message_language: 'en',
    session_timeout_minutes: 120, // 6D: idle timeout, minutes
    // 6C-2: school identity — name/timezone from the school row, the rest
    // from settings JSONB (defaults below when unset).
    school_name: school.name,
    timezone: school.timezone ?? 'Asia/Karachi',
    school_phone: '',
    logo_url: '',
    language: 'en',
    ...settings,
    // AI/Poster (2026-12-04): STATUS ONLY, derived at read time from the
    // Render env var — never stored in settings JSON and never accepted
    // by PATCH (not in SETTING_KEYS; validateSettings ignores it).
    // Placed AFTER the ...settings spread so a stored value can never
    // shadow it. The boolean IS returned in the GET response (that is
    // the whole point of a status flag) — callers must not echo it
    // back as an edit; the backend tolerates it if they do.
    gemini_configured: Boolean(process.env.GEMINI_API_KEY),
    // Registration profile — row wins over any legacy settings JSON.
    school_address: (school as any).address ?? (settings.school_address as string | undefined) ?? '',
    tehsil: (school as any).tehsil ?? null,
    district: (school as any).district ?? null,
    province: (school as any).province ?? null,
    category: (school as any).category ?? null,
    org_type: (school as any).orgType ?? null,
    admin_name: admin?.name ?? null,
    admin_phone_masked: adminPhoneMasked,
  };
}

export async function updateSettings(db: Db, schoolId: string, patch: Record<string, unknown>, adminId: string): Promise<Record<string, unknown>> {
  const valid = validateSettings(patch);
  const school = await db.school.findUnique({ where: { id: schoolId } });
  if (!school) throw ApiError.notFound('School not found');
  const before = (school.settings as Record<string, unknown>) ?? {};
  // 6C-2: school_name / timezone live on the schools ROW, not in settings
  // JSONB — split them out so the JSON never shadows the row (getSettings
  // reads name/timezone from the row first). Registration round (2026-11-08):
  // school_address joins them — the address is a row column now, so a
  // Settings edit and the registration address can never diverge.
  const { school_name, timezone, school_address, ...jsonPatch } = valid as Record<string, unknown>;
  const merged = { ...before, ...jsonPatch };
  const rowData: Record<string, unknown> = { settings: merged };
  if (school_name !== undefined) rowData.name = school_name;
  if (timezone !== undefined) rowData.timezone = timezone;
  if (school_address !== undefined) rowData.address = school_address;
  await db.school.update({ where: { id: schoolId }, data: rowData });
  // 6A change history: one row per changed setting key (row-backed keys
  // compare against the row's old value).
  const beforeAll: Record<string, unknown> = Object.fromEntries(
    Object.keys(valid).map((k) => [
      k,
      k === 'school_name'
        ? school.name
        : k === 'timezone'
          ? school.timezone
          : k === 'school_address'
            ? (school as any).address ?? before['school_address'] ?? null
            : before[k] ?? null,
    ]),
  );
  await writeChangeLogs(db, {
    schoolId,
    actorId: adminId,
    entity: 'school_settings',
    entityId: schoolId,
    before: beforeAll,
    after: Object.fromEntries(Object.keys(valid).map((k) => [k, valid[k]])),
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'settings.update', entity: 'school', entityId: schoolId, details: valid });
  return getSettings(db, schoolId);
}

// ---------------------------------------------------------------------------
// Users / clerks
// ---------------------------------------------------------------------------

export async function createClerk(db: Db, schoolId: string, input: { email: string; password: string }, adminId: string): Promise<any> {
  const email = input.email.trim().toLowerCase();
  const existing = await db.user.findFirst({ where: { email } });
  if (existing) throw ApiError.conflict('An account with this email already exists');
  const passwordHash = await bcrypt.hash(input.password, config.bcryptRounds);
  const clerk = await db.user.create({
    data: { schoolId: schoolId, email, passwordHash: passwordHash, role: 'clerk', emailVerified: true },
  });
  await logCreate(db, {
    schoolId,
    actorId: adminId,
    entity: 'user',
    entityId: clerk.id,
    after: { email, role: 'clerk' },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'user.clerk_create', entity: 'user', entityId: clerk.id, details: { email } });
  return { id: clerk.id, email: clerk.email, role: clerk.role, school_id: clerk.schoolId, email_verified: clerk.emailVerified };
}

export async function listUsers(db: Db, schoolId: string): Promise<any[]> {
  const users = await db.user.findMany({ where: { schoolId: schoolId }, orderBy: [{ createdAt: 'asc' }] });
  return users.map((u: any) => ({ id: u.id, email: u.email, role: u.role, email_verified: u.emailVerified, last_login_at: u.lastLoginAt, created_at: u.createdAt }));
}

export async function deleteUser(db: Db, schoolId: string, id: string, adminId: string): Promise<void> {
  if (id === adminId) throw ApiError.validation('You cannot delete your own account');
  const target = await db.user.findFirst({ where: { id, schoolId: schoolId } });
  if (!target) throw ApiError.notFound('User not found');
  if (target.role === 'admin') {
    const admins = await db.user.count({ where: { schoolId: schoolId, role: 'admin' } });
    if (admins <= 1) throw ApiError.conflict('Cannot delete the last admin of the school');
  }
  await db.user.delete({ where: { id } });
  await logDelete(db, {
    schoolId,
    actorId: adminId,
    entity: 'user',
    entityId: id,
    before: { email: target.email, role: target.role },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'user.delete', entity: 'user', entityId: id, details: { email: target.email, role: target.role } });
}

// ---------------------------------------------------------------------------
// Holidays
// ---------------------------------------------------------------------------

export async function listHolidays(db: Db, schoolId: string): Promise<any[]> {
  return db.holiday.findMany({ where: { schoolId: schoolId }, orderBy: [{ date: 'asc' }] });
}

export async function createHoliday(db: Db, schoolId: string, input: { date: string; name: string }, adminId: string): Promise<any> {
  if (!isValidDateString(input.date)) throw ApiError.validation('Date must be YYYY-MM-DD');
  const existing = await db.holiday.findFirst({ where: { schoolId: schoolId, date: dateOnly(input.date) } });
  if (existing) throw ApiError.conflict('This date is already a holiday');
  const created = await db.holiday.create({ data: { schoolId: schoolId, date: dateOnly(input.date), name: input.name.trim() } });
  await logCreate(db, {
    schoolId,
    actorId: adminId,
    entity: 'holiday',
    entityId: created.id,
    after: { date: input.date, name: created.name },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'holiday.create', entity: 'holiday', entityId: created.id, details: { date: input.date, name: input.name } });
  return created;
}

export async function deleteHoliday(db: Db, schoolId: string, id: string, adminId: string): Promise<void> {
  const existing = await db.holiday.findFirst({ where: { id, schoolId: schoolId } });
  if (!existing) throw ApiError.notFound('Holiday not found');
  await db.holiday.delete({ where: { id } });
  await logDelete(db, {
    schoolId,
    actorId: adminId,
    entity: 'holiday',
    entityId: id,
    before: { date: existing.date, name: existing.name },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'holiday.delete', entity: 'holiday', entityId: id, details: { date: existing.date } });
}

// ---------------------------------------------------------------------------
// Academic sessions
// ---------------------------------------------------------------------------

export async function listSessions(db: Db, schoolId: string): Promise<any[]> {
  return db.academicSession.findMany({ where: { schoolId: schoolId }, orderBy: [{ startDate: 'desc' }] });
}

export async function createSession(db: Db, schoolId: string, input: { name: string; start_date: string; end_date: string }, adminId: string): Promise<any> {
  if (!isValidDateString(input.start_date) || !isValidDateString(input.end_date)) throw ApiError.validation('Dates must be YYYY-MM-DD');
  if (input.start_date >= input.end_date) throw ApiError.validation('start_date must be before end_date');
  const created = await db.academicSession.create({ data: { schoolId: schoolId, name: input.name.trim(), startDate: dateOnly(input.start_date), endDate: dateOnly(input.end_date), isCurrent: false } });
  await logCreate(db, {
    schoolId,
    actorId: adminId,
    entity: 'academic_session',
    entityId: created.id,
    after: { name: created.name, start_date: created.startDate, end_date: created.endDate },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'session.create', entity: 'academic_session', entityId: created.id, details: { name: input.name } });
  return created;
}

export async function makeSessionCurrent(db: Db, schoolId: string, id: string, adminId: string): Promise<any> {
  const session = await db.academicSession.findFirst({ where: { id, schoolId: schoolId } });
  if (!session) throw ApiError.notFound('Session not found');
  await db.$transaction(async (tx) => {
    await tx.academicSession.updateMany({ where: { schoolId: schoolId, isCurrent: true }, data: { isCurrent: false } });
    await tx.academicSession.update({ where: { id }, data: { isCurrent: true } });
  });
  await writeChangeLogs(db, {
    schoolId,
    actorId: adminId,
    entity: 'academic_session',
    entityId: id,
    before: { is_current: false },
    after: { is_current: true },
  });
  await writeAudit(db, { schoolId, actorId: adminId, actorType: 'user', action: 'session.make_current', entity: 'academic_session', entityId: id });
  return { ...session, is_current: true };
}

// ---------------------------------------------------------------------------
// Promotions
// ---------------------------------------------------------------------------

/**
 * Promotions — thin delegate (Module D, 2026-11-07). The old implementation
 * lived here and had the root defects: no student-status / deletedAt check
 * (a 'left' student could be promoted), roll numbers copied unchanged into
 * the target class (UNIQUE (class_id, roll_no) violation on real Postgres),
 * no batch/status/outcome (double promotion, no undo/edit), no
 * graduate/hold path for the highest class, and change logs written after
 * the transaction. All promotion logic now lives in exactly one place —
 * modules/sessions/service.ts (preview → apply → undo / edit) — and this
 * function only forwards to it so POST /admin/promotions keeps its
 * contract ({promoted}). New callers should use the sessions endpoints.
 */
export async function promoteStudents(
  db: Db,
  schoolId: string,
  input: { session_id: string; mappings: Array<{ student_id: string; to_class_id: string }> },
  adminId: string,
): Promise<{ promoted: number }> {
  const result = await applyPromotion(db, schoolId, input.session_id, { mappings: input.mappings }, adminId);
  return { promoted: result.promoted };
}

// ---------------------------------------------------------------------------
// Audit logs & notifications
// ---------------------------------------------------------------------------

export async function listAuditLogs(db: Db, schoolId: string, query: Record<string, any>): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  const { page, limit, skip } = parsePagination(query);
  const where: Record<string, unknown> = { schoolId: schoolId };
  if (query.entity) where.entity = String(query.entity);
  if (query.action) where.action = String(query.action);
  const [items, total] = await Promise.all([
    db.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }], skip, take: limit }),
    db.auditLog.count({ where }),
  ]);
  // D4 fix: the raw Prisma row is camelCase (schoolId/createdAt) but the
  // frontend AuditLog reads snake_case (school_id/created_at) — so
  // `l.created_at` was undefined and fmtDateTime rendered '—' in the WHEN
  // column for every row. Serialize to the contract, same pattern as
  // listNotifications / toNotificationView above.
  // D6 fix: mirror listChangeHistory — resolve 'user' actor ids to the
  // admin/clerk email so the ACTOR column shows a person, not the bare
  // actor_type ('user'). Only 'user' actors have a users row;
  // system/device/teacher_link actors keep actor_email null and the
  // frontend falls back to the actor-type label. Deleted actors (no
  // matching user) resolve to null, not a crash.
  const actorIds = [
    ...new Set(
      (items as any[])
        .filter((l: any) => l.actorType === 'user')
        .map((l: any) => l.actorId)
        .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const actors =
    actorIds.length > 0
      ? await (db as any).user.findMany({ where: { schoolId, id: { in: actorIds } } })
      : [];
  const emailById = new Map<string, string>(actors.map((u: any) => [u.id, u.email] as [string, string]));
  const views = (items as any[]).map((l: any) =>
    toAuditLogView(l, l.actorType === 'user' ? (emailById.get(l.actorId) ?? null) : null),
  );
  return paginatedResponse(views, total, { page, limit, skip });
}

export async function listNotifications(db: Db, schoolId: string, query: Record<string, any>): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  const { page, limit, skip } = parsePagination(query);
  const where: Record<string, unknown> = { schoolId: schoolId };
  if (query.unread_only === 'true') where.isRead = false;
  const [items, total] = await Promise.all([
    db.notification.findMany({ where, orderBy: [{ isRead: 'asc' }, { createdAt: 'desc' }], skip, take: limit }),
    db.notification.count({ where }),
  ]);
  // Phase 9 fix: the raw Prisma row is camelCase (isRead/createdAt) but the
  // frontend NotificationItem reads snake_case (is_read/created_at) — so
  // `!n.is_read` was true for EVERY row and the header badge stayed stuck
  // at its count even after marking items read. Serialize to the contract.
  const views = (items as any[]).map(toNotificationView);
  return paginatedResponse(views, total, { page, limit, skip });
}

export async function markNotificationRead(db: Db, schoolId: string, id: string): Promise<any> {
  const n = await db.notification.findFirst({ where: { id, schoolId: schoolId } });
  if (!n) throw ApiError.notFound('Notification not found');
  const updated: any = await db.notification.update({ where: { id }, data: { isRead: true } });
  return toNotificationView(updated);
}
