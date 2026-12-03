import ExcelJS from 'exceljs';
import { ApiError } from '../../lib/errors';
import { normalizePhone, encryptPhone, decryptPhone, sha256Hex, maskPhone, normalizeName } from '../../lib/crypto';
import { writeAudit } from '../../lib/audit';
import { writeChangeLogs, logCreate, softDeleteEntity, isUniqueViolation } from '../hardening/helpers';
import { paginatedResponse, parsePagination } from '../../lib/pagination';
import { stripLeadingSerial } from '../../lib/student-names';
import type { Db } from '../../lib/db';

export interface StudentInput {
  name: string;
  name_ur?: string | null;
  roll_no?: number | null;
  parent_name?: string | null;
  parent_name_ur?: string | null;
  parent_phone?: string | null;
  parent_opt_out?: boolean;
  /** Exact-duplicate override (2026-12-03): set only after the admin
   * saw the "already enrolled" warning and confirmed "add anyway". */
  allow_exact_duplicate?: boolean;
  /** Student photo (2026-12-04, item 6): a compressed data URL, or
   * null/'' to remove it. Validated by isValidPhotoDataUrl (route
   * schema); never written to change history (changeView excludes it). */
  photo_url?: string | null;
  // Messaging Center wiring (2026-11-20): parent email for email delivery
  // when the admin does not type an address per send.
  parent_email?: string | null;
  // v2 extended profile (contracts/SCHEMA.md §1)
  father_name?: string | null;
  admission_no?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  address?: string | null;
  admission_date?: string | null;
  parent2_name?: string | null;
  parent2_phone?: string | null;
  parent2_opt_out?: boolean;
}

function toISODate(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return new Date(d).toISOString().slice(0, 10);
}

// --- Student photo (2026-12-04, item 6) ----------------------------------
// Storage follows the school-logo data-URL precedent: the browser
// compresses to <=200KB and stores a data URL on the student record.
// The DB column CHECK caps the value at 300000 chars; the API cap below
// (~200KB binary as base64, ~273KB of chars) leaves margin. Only
// JPEG/PNG/WebP are accepted — HEIC cannot be decoded by browsers, so
// the client rejects it before upload (see frontend lib/photo.ts).
/** Max data-URL length accepted for a student photo (~200KB binary). */
export const PHOTO_DATA_URL_MAX_CHARS = 280_000;
const PHOTO_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** True for a well-formed JPEG/PNG/WebP base64 data URL within the cap. */
export function isValidPhotoDataUrl(value: string): boolean {
  return value.length <= PHOTO_DATA_URL_MAX_CHARS && PHOTO_DATA_URL_RE.test(value);
}

export function toPublicStudent(s: any, opts?: { includePhoto?: boolean }): Record<string, unknown> {
  // A row whose phone cannot be decrypted (e.g. the encryption key was
  // rotated) used to throw and 500 the whole student list. Show it as
  // unmasked instead — the phone_flag logic below still reports it.
  //
  // FULL NUMBERS (2026-12-03, admin's decision): the school's own staff
  // see the FULL parent number here (`parent_phone` / `parent2_phone`,
  // E.164 like +923001234567) so the number on the Students list is the
  // SAME number the OCR review showed and the SAME number an absent
  // message goes to — no more guessing from a masked middle. The masked
  // form survives in `parent_phone_masked` for displays that must stay
  // masked (Platform admin browser, change history, message logs that
  // quote a number). These endpoints are school-scoped + authenticated;
  // full numbers are never logged and never leave the school's own API.
  let parentFull: string | null = null;
  let parentMasked: string | null = null;
  let parent2Full: string | null = null;
  let parent2Masked: string | null = null;
  let parentDecryptFailed = false;
  try {
    parentFull = s.parentPhoneEnc ? decryptPhone(s.parentPhoneEnc) : null;
    parentMasked = parentFull ? maskPhone(parentFull) : null;
  } catch {
    parentFull = null;
    parentMasked = null;
    parentDecryptFailed = true;
  }
  try {
    parent2Full = s.parent2PhoneEnc ? decryptPhone(s.parent2PhoneEnc) : null;
    parent2Masked = parent2Full ? maskPhone(parent2Full) : null;
  } catch {
    parent2Full = null;
    parent2Masked = null;
  }
  // D2: the list used to return neither `parent_phone` nor `phone_flag`,
  // so the Students table read `parent_phone` (always undefined → "—")
  // while the badge fell through to green "OK" — phones were stored fine
  // (encrypted) but never displayed. `parent_phone` here is the FULL
  // number (2026-12-03); `parent_phone_masked` carries the masked form
  // for displays that must stay masked. 'duplicate' is NOT set here — a
  // per-row serializer cannot see siblings; the list functions upgrade
  // it via duplicateFlagIds (whole class/school scope, so pagination
  // cannot hide a pair).
  const phoneFlag: 'missing' | 'invalid' | null = !s.parentPhoneEnc
    ? 'missing'
    : !s.parentPhoneHash || parentDecryptFailed
      ? 'invalid'
      : null;
  return {
    id: s.id,
    school_id: s.schoolId,
    class_id: s.classId,
    roll_no: s.rollNo ?? null,
    name: s.name,
    name_ur: s.nameUr ?? null,
    parent_name: s.parentName ?? null,
    parent_name_ur: s.parentNameUr ?? null,
    parent_phone: parentFull,
    parent_phone_masked: parentMasked,
    parent_has_phone: Boolean(s.parentPhoneEnc),
    phone_flag: phoneFlag,
    parent_opt_out: s.parentOptOut,
    parent_email: s.parentEmail ?? null,
    status: s.status,
    father_name: s.fatherName ?? null,
    admission_no: s.admissionNo ?? null,
    date_of_birth: toISODate(s.dateOfBirth),
    gender: s.gender ?? null,
    address: s.address ?? null,
    admission_date: toISODate(s.admissionDate),
    parent2_name: s.parent2Name ?? null,
    parent2_phone: parent2Full,
    parent2_phone_masked: parent2Masked,
    parent2_opt_out: s.parent2OptOut ?? false,
    id_card_issued_at: s.idCardIssuedAt ?? null,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    // Photo (2026-12-04): lists carry only the boolean — a full data URL
    // per row would make a 50-row page multi-MB. The single-student GET
    // (includePhoto) returns the data URL; list thumbnails use
    // GET /students/:id/photo (decoded bytes, cacheable).
    has_photo: Boolean(s.photoUrl),
    ...(opts?.includePhoto ? { photo_url: s.photoUrl ?? null } : {}),
  };
}

/**
 * Display-safe view of a student row for change_logs: phones are masked
 * (ciphertext / hashes must never land in change history).
 */
function changeView(s: any): Record<string, unknown> {
  return {
    name: s.name,
    name_ur: s.nameUr ?? null,
    roll_no: s.rollNo ?? null,
    class_id: s.classId,
    parent_name: s.parentName ?? null,
    parent_phone: s.parentPhoneEnc ? maskPhone(decryptPhone(s.parentPhoneEnc)) : null,
    parent_opt_out: s.parentOptOut,
    parent_email: s.parentEmail ?? null,
    status: s.status,
    father_name: s.fatherName ?? null,
    admission_no: s.admissionNo ?? null,
    date_of_birth: toISODate(s.dateOfBirth),
    gender: s.gender ?? null,
    address: s.address ?? null,
    admission_date: toISODate(s.admissionDate),
    parent2_name: s.parent2Name ?? null,
    parent2_phone: s.parent2PhoneEnc ? maskPhone(decryptPhone(s.parent2PhoneEnc)) : null,
    parent2_opt_out: s.parent2OptOut ?? false,
  };
}

function parentPhoneFields(phone: string | null | undefined): { enc: string | null; hash: string | null } {
  if (!phone) return { enc: null, hash: null };
  const normalized = normalizePhone(phone);
  if (!normalized) throw ApiError.validation('Parent phone is not a valid Pakistani mobile number');
  return { enc: encryptPhone(normalized), hash: sha256Hex(normalized) };
}

/** Normalize + validate an optional parent email (lowercased, blank → null). */
function normalizeParentEmail(email: string | null | undefined): string | null {
  const v = (email ?? '').trim().toLowerCase();
  if (!v) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) {
    throw ApiError.validation('Parent email is not a valid email address');
  }
  return v;
}

async function assertClassInSchool(db: Db, schoolId: string, classId: string): Promise<any> {
  const c = await db.class.findFirst({ where: { id: classId, schoolId: schoolId, deletedAt: null } });
  if (!c) throw ApiError.notFound('Class not found');
  return c;
}

/**
 * D1: same trap as classes — the DB unique indexes (classId, rollNo) and
 * (schoolId, admissionNo) do NOT exclude soft-deleted rows, while the
 * app-layer checks do. A re-add that collides with a deleted student
 * surfaced as a bare P2002 ("A record with these values already exists").
 * Point at the Recycle Bin instead.
 */
async function throwStudentUniqueConflict(
  db: Db,
  schoolId: string,
  classId: string,
  rollNo: number | null | undefined,
  admissionNo: string | null | undefined,
): Promise<never> {
  if (rollNo !== null && rollNo !== undefined) {
    const deleted = await db.student.findFirst({ where: { schoolId: schoolId, classId: classId, rollNo: rollNo, deletedAt: { not: null } } });
    if (deleted) {
      throw ApiError.conflict(
        `Roll number ${rollNo} belongs to a deleted student. Restore the student from the Recycle Bin, or permanently delete them there first, then add this student again.`,
      );
    }
  }
  if (admissionNo && admissionNo.trim()) {
    const deleted = await db.student.findFirst({ where: { schoolId: schoolId, admissionNo: admissionNo.trim(), deletedAt: { not: null } } });
    if (deleted) {
      throw ApiError.conflict(
        `Admission number ${admissionNo.trim()} belongs to a deleted student. Restore the student from the Recycle Bin, or permanently delete them there first, then add this student again.`,
      );
    }
  }
  throw ApiError.conflict('A student with these values already exists');
}

/**
 * EXACT-DUPLICATE RULE (2026-12-03, supersedes the old name-only rule):
 * the SAME NAME alone is NOT a duplicate — two girls both called Laiba
 * Khan may sit in the same class, in different classes, as many times as
 * they genuinely enrol. A student is an exact duplicate of another ONLY
 * when all three match: normalized student name + normalized parent
 * name + parent phone (hash; both numbers missing also counts, so a
 * no-phone child entered twice is still caught). Siblings sharing one
 * parent number are never flagged (their names differ). The match is
 * school-wide: Class 5 vs Class Matric included. Callers surface it as
 * a warning/pop ("already enrolled") and may proceed only with an
 * explicit confirmation (allow_exact_duplicate).
 */
export interface ExactDuplicateMatch {
  id: string;
  name: string;
  class_id: string;
  roll_no: number | null;
}

export function exactDuplicateKey(name: string, parentName: string | null | undefined, phoneHash: string | null): string {
  return `${normalizeName(name)}|${normalizeName(parentName ?? '')}|${phoneHash ?? ''}`;
}

export async function findExactDuplicate(
  db: Db,
  schoolId: string,
  name: string,
  parentName: string | null | undefined,
  phoneHash: string | null,
  excludeId?: string,
): Promise<ExactDuplicateMatch | null> {
  const key = exactDuplicateKey(name, parentName, phoneHash);
  const rows = await db.student.findMany({
    where: { schoolId: schoolId, deletedAt: null },
    select: { id: true, name: true, classId: true, rollNo: true, parentName: true, parentPhoneHash: true },
  });
  for (const s of rows) {
    if (excludeId && s.id === excludeId) continue;
    if (exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash) === key) {
      return { id: s.id, name: s.name, class_id: s.classId, roll_no: s.rollNo ?? null };
    }
  }
  return null;
}

/** Public duplicate-check for the manual add/edit form's warning pop. */
export async function checkExactDuplicate(
  db: Db,
  schoolId: string,
  input: { name: string; parent_name?: string | null; parent_phone?: string | null; exclude_id?: string },
): Promise<{ matches: ExactDuplicateMatch[] }> {
  const name = (input.name ?? '').trim();
  if (!name) return { matches: [] };
  const phoneHash = input.parent_phone ? sha256Hex(normalizePhone(input.parent_phone) ?? input.parent_phone) : null;
  const match = await findExactDuplicate(db, schoolId, name, input.parent_name ?? null, phoneHash, input.exclude_id);
  return { matches: match ? [match] : [] };
}

async function assertRollUnique(db: Db, schoolId: string, classId: string, rollNo: number | null | undefined, excludeId?: string): Promise<void> {
  if (rollNo === null || rollNo === undefined) return;
  const existing = await db.student.findFirst({ where: { schoolId: schoolId, classId: classId, rollNo: rollNo, deletedAt: null } });
  if (existing && existing.id !== excludeId) {
    throw ApiError.conflict(`Roll number ${rollNo} is already used in this class`);
  }
}

/**
 * 6B: admission_no is unique per school (SCHEMA.md §1; DB unique
 * (schoolId, admissionNo), NULLs never collide). Checked in the app layer
 * so the error is a clean 409 instead of a Prisma P2002.
 */
async function assertAdmissionNoUnique(db: Db, schoolId: string, admissionNo: string | null | undefined, excludeId?: string): Promise<void> {
  if (!admissionNo || !admissionNo.trim()) return;
  const existing = await db.student.findFirst({ where: { schoolId: schoolId, admissionNo: admissionNo.trim(), deletedAt: null } });
  if (existing && existing.id !== excludeId) {
    throw ApiError.conflict(`Admission number ${admissionNo.trim()} is already used in this school`);
  }
}

export async function createStudent(db: Db, schoolId: string, classId: string, input: StudentInput, actorId?: string): Promise<any> {
  await assertClassInSchool(db, schoolId, classId);
  const phone = parentPhoneFields(input.parent_phone);
  const phone2 = parentPhoneFields(input.parent2_phone);
  // Exact-triple guard only (2026-12-03): same name alone never blocks.
  if (!input.allow_exact_duplicate) {
    const exact = await findExactDuplicate(db, schoolId, input.name.trim(), input.parent_name?.trim() || null, phone.hash);
    if (exact) {
      throw ApiError.exactDuplicate(
        `This student is already enrolled (same name, parent name and parent number) — student "${exact.name}" in another class record. Add anyway only if this is a genuinely separate enrolment.`,
      );
    }
  }
  await assertRollUnique(db, schoolId, classId, input.roll_no);
  await assertAdmissionNoUnique(db, schoolId, input.admission_no);
  if (input.gender !== undefined && input.gender !== null && !['male', 'female', 'other'].includes(input.gender)) {
    throw ApiError.validation("gender must be 'male', 'female' or 'other'");
  }
  if (input.photo_url && !isValidPhotoDataUrl(input.photo_url)) {
    throw ApiError.validation('Photo must be a JPEG, PNG or WebP image under 200 KB.');
  }
  let created: any;
  try {
    created = await db.student.create({
      data: {
        schoolId: schoolId,
        classId: classId,
        name: input.name.trim(),
        nameUr: input.name_ur?.trim() || null,
        rollNo: input.roll_no ?? null,
        parentName: input.parent_name?.trim() || null,
        parentNameUr: input.parent_name_ur?.trim() || null,
        parentPhoneEnc: phone.enc,
        parentPhoneHash: phone.hash,
        parentOptOut: input.parent_opt_out ?? false,
        parentEmail: normalizeParentEmail(input.parent_email),
        status: 'active',
        fatherName: input.father_name?.trim() || null,
        admissionNo: input.admission_no?.trim() || null,
        dateOfBirth: input.date_of_birth ? new Date(input.date_of_birth) : null,
        gender: input.gender ?? null,
        address: input.address?.trim() || null,
        admissionDate: input.admission_date ? new Date(input.admission_date) : null,
        parent2Name: input.parent2_name?.trim() || null,
        parent2PhoneEnc: phone2.enc,
        parent2PhoneHash: phone2.hash,
        parent2OptOut: input.parent2_opt_out ?? false,
        photoUrl: input.photo_url ? input.photo_url : null,
      },
    });
  } catch (err) {
    // D1: P2002 here means a soft-deleted student still holds the
    // (classId, rollNo) or (schoolId, admissionNo) key.
    if (isUniqueViolation(err)) await throwStudentUniqueConflict(db, schoolId, classId, input.roll_no, input.admission_no);
    throw err;
  }
  await logCreate(db, { schoolId, actorId: actorId ?? null, entity: 'student', entityId: created.id, after: changeView(created) });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.create', entity: 'student', entityId: created.id, details: { class_id: classId, name: created.name } });
  return created;
}

/**
 * Round 5 (F1): duplicate phone flags must be computed over the WHOLE
 * class/school, not just the loaded page. With server-side pagination the
 * old withDuplicateFlags only saw the current page, so a duplicate pair
 * split across pages was invisible on both pages. This fetches only the
 * columns the check needs (no phone decryption).
 *
 * Flag rule (2026-12-03): the EXACT triple — same name + same parent
 * name + same parent number. Same name alone is not flagged; siblings
 * sharing a number are not flagged.
 */
async function duplicateFlagIds(db: Db, schoolId: string, classId?: string): Promise<Set<string>> {
  const where: Record<string, unknown> = { schoolId: schoolId, deletedAt: null };
  if (classId) where.classId = classId;
  const all: any[] = await db.student.findMany({ where, select: { id: true, parentPhoneHash: true, name: true, parentName: true } });
  const counts = new Map<string, number>();
  for (const s of all) {
    const key = exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ids = new Set<string>();
  for (const s of all) {
    if ((counts.get(exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash)) ?? 0) > 1) ids.add(s.id);
  }
  return ids;
}

/** Upgrade phone_flag to 'duplicate' from a precomputed whole-scope id set. */
function applyDuplicateFlags(publics: Record<string, unknown>[], dupIds: Set<string>): Record<string, unknown>[] {
  return publics.map((p) => (!p.phone_flag && dupIds.has(p.id as string) ? { ...p, phone_flag: 'duplicate' } : p));
}

/** Round 5 (F1): server-side phone-flag filter for listStudents. Missing /
 * invalid filter in the database; 'duplicate' needs the whole-class id set
 * (same (phone, name) pair, computed above) because no single row carries it.
 */
async function flagWhere(db: Db, schoolId: string, classId: string, flag: string): Promise<Record<string, unknown>> {
  if (flag === 'missing') return { parentPhoneEnc: null };
  if (flag === 'invalid') return { parentPhoneEnc: { not: null }, parentPhoneHash: null };
  if (flag === 'duplicate') {
    const ids = await duplicateFlagIds(db, schoolId, classId);
    return { id: { in: [...ids] } };
  }
  return {};
}

export async function listStudents(
  db: Db,
  schoolId: string,
  classId: string,
  query: Record<string, any>,
): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  await assertClassInSchool(db, schoolId, classId);
  const { page, limit, skip } = parsePagination(query);
  // FINAL REBUILD Point 3: live search. `q` is the new param; `search`
  // is kept as an alias (existing pages + older clients already send it).
  // Empty q = plain list (all students); a non-empty q matches nothing
  // → total 0 ("No student found" in the UI). Server-side only — the
  // client never fetches all students, so 1000+ rows stay fast.
  const search = String(query.q ?? query.search ?? '').trim();
  const status = String(query.status ?? '').trim();
  const flag = String(query.flag ?? '').trim();
  const where: Record<string, unknown> = { schoolId: schoolId, classId: classId, deletedAt: null };
  if (status) where.status = status;
  if (flag) Object.assign(where, await flagWhere(db, schoolId, classId, flag));
  const or: Record<string, unknown>[] = [];
  if (search) {
    // Partial match anywhere, case-insensitive, Urdu + English. Prisma
    // `contains` + `insensitive` is a substring match, so "ahm" finds
    // "Ahmed" and "احم" finds "احمد". Fields: student name (EN + Urdu),
    // father's name, parent/guardian name, admission number. Roll number
    // is an Int, so it matches exactly when the query parses as a number.
    or.push({ name: { contains: search, mode: 'insensitive' } });
    or.push({ nameUr: { contains: search, mode: 'insensitive' } });
    or.push({ fatherName: { contains: search, mode: 'insensitive' } });
    or.push({ parentName: { contains: search, mode: 'insensitive' } });
    or.push({ admissionNo: { contains: search, mode: 'insensitive' } });
    const asNum = Number.parseInt(search, 10);
    if (!Number.isNaN(asNum)) or.push({ rollNo: asNum });
  }
  const whereWithSearch = or.length > 0 ? { ...where, OR: or } : where;
  const [items, total, dupIds] = await Promise.all([
    db.student.findMany({ where: whereWithSearch, orderBy: [{ rollNo: 'asc' }, { name: 'asc' }], skip, take: limit }),
    db.student.count({ where: whereWithSearch }),
    duplicateFlagIds(db, schoolId, classId),
  ]);
  const pageOut = paginatedResponse(applyDuplicateFlags(items.map(toPublicStudent), dupIds), total, { page, limit, skip });
  return pageOut;
}

export async function getStudent(db: Db, schoolId: string, id: string): Promise<any> {
  const s = await db.student.findFirst({ where: { id, schoolId: schoolId, deletedAt: null } });
  if (!s) throw ApiError.notFound('Student not found');
  return s;
}

export async function updateStudent(db: Db, schoolId: string, id: string, patch: Partial<StudentInput & { status?: string; class_id?: string }>, actorId?: string): Promise<any> {
  const existing = await getStudent(db, schoolId, id);
  // Photo guard (defence in depth — the route schema validates first;
  // approval replay and other callers bypass it): never write a value
  // the column CHECK would reject.
  if (patch.photo_url && !isValidPhotoDataUrl(patch.photo_url)) {
    throw ApiError.validation('Photo must be a JPEG, PNG or WebP image under 200 KB.');
  }
  const targetClassId = patch.class_id ?? existing.classId;
  if (patch.class_id) await assertClassInSchool(db, schoolId, patch.class_id);
  const name = patch.name !== undefined ? patch.name.trim() : existing.name;
  let phoneHash = existing.parentPhoneHash as string | null;
  let phoneEnc = existing.parentPhoneEnc as string | null;
  if (patch.parent_phone !== undefined) {
    const phone = parentPhoneFields(patch.parent_phone);
    phoneEnc = phone.enc;
    phoneHash = phone.hash;
  }
  let phone2Hash = existing.parent2PhoneHash as string | null;
  let phone2Enc = existing.parent2PhoneEnc as string | null;
  if (patch.parent2_phone !== undefined) {
    const phone2 = parentPhoneFields(patch.parent2_phone);
    phone2Enc = phone2.enc;
    phone2Hash = phone2.hash;
  }
  const dup = await findExactDuplicate(
    db,
    schoolId,
    name,
    patch.parent_name !== undefined ? (patch.parent_name?.trim() || null) : existing.parentName,
    phoneHash,
    id,
  );
  if (dup && !(patch as { allow_exact_duplicate?: boolean }).allow_exact_duplicate) {
    throw ApiError.exactDuplicate(
      `This student is already enrolled (same name, parent name and parent number) — student "${dup.name}" in another class record. Save anyway only if this is a genuinely separate enrolment.`,
    );
  }
  await assertRollUnique(db, schoolId, targetClassId, patch.roll_no !== undefined ? patch.roll_no : existing.rollNo, id);
  if (patch.admission_no !== undefined) await assertAdmissionNoUnique(db, schoolId, patch.admission_no, id);
  const data: Record<string, unknown> = {
    name,
    classId: targetClassId,
    parentPhoneEnc: phoneEnc,
    parentPhoneHash: phoneHash,
    parent2PhoneEnc: phone2Enc,
    parent2PhoneHash: phone2Hash,
  };
  if (patch.name_ur !== undefined) data.nameUr = patch.name_ur?.trim() || null;
  if (patch.roll_no !== undefined) data.rollNo = patch.roll_no ?? null;
  if (patch.parent_name !== undefined) data.parentName = patch.parent_name?.trim() || null;
  if (patch.parent_name_ur !== undefined) data.parentNameUr = patch.parent_name_ur?.trim() || null;
  if (patch.parent_opt_out !== undefined) data.parentOptOut = patch.parent_opt_out;
  if (patch.parent_email !== undefined) data.parentEmail = normalizeParentEmail(patch.parent_email);
  if (patch.status !== undefined) {
    if (!['active', 'left', 'struck_off', 'graduated'].includes(patch.status)) throw ApiError.validation('Invalid status');
    data.status = patch.status;
  }
  if (patch.father_name !== undefined) data.fatherName = patch.father_name?.trim() || null;
  if (patch.admission_no !== undefined) data.admissionNo = patch.admission_no?.trim() || null;
  if (patch.date_of_birth !== undefined) data.dateOfBirth = patch.date_of_birth ? new Date(patch.date_of_birth) : null;
  if (patch.gender !== undefined) {
    if (patch.gender !== null && !['male', 'female', 'other'].includes(patch.gender)) {
      throw ApiError.validation("gender must be 'male', 'female' or 'other'");
    }
    data.gender = patch.gender;
  }
  if (patch.address !== undefined) data.address = patch.address?.trim() || null;
  if (patch.admission_date !== undefined) data.admissionDate = patch.admission_date ? new Date(patch.admission_date) : null;
  if (patch.parent2_name !== undefined) data.parent2Name = patch.parent2_name?.trim() || null;
  if (patch.parent2_opt_out !== undefined) data.parent2OptOut = patch.parent2_opt_out;
  // Photo (2026-12-04): '' removes the photo; a data URL stores it.
  // Excluded from changeView/change history by construction (the view
  // lists its fields explicitly and has no photo field).
  if (patch.photo_url !== undefined) data.photoUrl = patch.photo_url ? patch.photo_url : null;
  // Snapshot the before-view BEFORE the update: some DB layers mutate the
  // fetched row object in place, which would erase the old values.
  const beforeView = changeView(existing);
  let updated: any;
  try {
    updated = await db.student.update({ where: { id }, data });
  } catch (err) {
    // D1: P2002 here means a soft-deleted student still holds the target
    // roll number / admission number (e.g. moving a student onto a
    // deleted student's roll number).
    if (isUniqueViolation(err)) {
      await throwStudentUniqueConflict(
        db,
        schoolId,
        targetClassId,
        patch.roll_no !== undefined ? patch.roll_no : existing.rollNo,
        patch.admission_no !== undefined ? patch.admission_no : existing.admissionNo,
      );
    }
    throw err;
  }
  await writeChangeLogs(db, {
    schoolId,
    actorId: actorId ?? null,
    entity: 'student',
    entityId: id,
    before: beforeView,
    after: changeView(updated),
  });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.update', entity: 'student', entityId: id, details: { name } });
  return updated;
}

/**
 * Serial-number cleanup (Dec 2026): names imported from printed lists
 * sometimes carry their row serial ("20 Laiba Shah"). The serial is not
 * part of the name — parent messages read "your child 20 Laiba Shah".
 * Preview lists every affected name with its proposed fix; apply renames
 * through updateStudent so change history + audit are written, and skips
 * (never fails the batch) any rename that would collide with an existing
 * name. Admin-only at the route layer.
 */
export interface SerialNameCleanupItem {
  id: string;
  name: string;
  proposed: string;
}

export async function previewSerialNameCleanup(
  db: Db,
  schoolId: string,
  classId: string,
): Promise<{ items: SerialNameCleanupItem[]; total: number }> {
  await assertClassInSchool(db, schoolId, classId);
  const rows: Array<{ id: string; name: string }> = await db.student.findMany({
    where: { schoolId, classId, deletedAt: null },
    select: { id: true, name: true },
    orderBy: [{ rollNo: 'asc' }, { name: 'asc' }],
  });
  const items = rows
    .map((r) => ({
      id: r.id,
      name: r.name,
      proposed: stripLeadingSerial(r.name),
    }))
    .filter((i) => i.proposed !== i.name && i.proposed.trim() !== '');
  return { items, total: items.length };
}

export async function cleanupSerialNames(
  db: Db,
  schoolId: string,
  classId: string,
  ids: string[],
  actorId?: string,
): Promise<{
  renamed: SerialNameCleanupItem[];
  skipped: Array<{ id: string; name: string | null; reason: string }>;
}> {
  await assertClassInSchool(db, schoolId, classId);
  const rows: Array<{ id: string; name: string }> = await db.student.findMany({
    where: { id: { in: ids }, schoolId, classId, deletedAt: null },
    select: { id: true, name: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  const renamed: SerialNameCleanupItem[] = [];
  const skipped: Array<{ id: string; name: string | null; reason: string }> = [];
  for (const id of ids) {
    const name = byId.get(id);
    if (name === undefined) {
      skipped.push({ id, name: null, reason: 'Student not found in this class.' });
      continue;
    }
    const proposed = stripLeadingSerial(name);
    if (proposed === name || proposed.trim() === '') {
      skipped.push({ id, name, reason: 'Name is already clean.' });
      continue;
    }
    try {
      await updateStudent(db, schoolId, id, { name: proposed }, actorId);
      renamed.push({ id, name, proposed });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'CONFLICT' || e.code === 'EXACT_DUPLICATE')) {
        skipped.push({ id, name, reason: 'Another student already has this name.' });
      } else {
        throw e;
      }
    }
  }
  return { renamed, skipped };
}

/**
 * 6B: move a student between sections/classes (e.g. 5-A -> 5-B, or 5-A ->
 * 6-A). The target class must belong to the same school; roll number and
 * name must be free in the target class. Same name alone is fine — only
 * an exact triple (same name + parent + number) blocks the move.
 * audit `student.move`. The caller (route) wraps this in a ConfirmDialog.
 */
export async function moveStudent(db: Db, schoolId: string, id: string, toClassId: string, actorId?: string): Promise<any> {
  const existing = await getStudent(db, schoolId, id);
  if (existing.classId === toClassId) throw ApiError.validation('Student is already in that class');
  await assertClassInSchool(db, schoolId, toClassId);
  await assertRollUnique(db, schoolId, toClassId, existing.rollNo, id);
  const dup = await findExactDuplicate(db, schoolId, existing.name, existing.parentName, existing.parentPhoneHash as string | null, id);
  if (dup) throw ApiError.exactDuplicate('A student with the same name, parent name and parent number is already enrolled in this school.');
  const beforeView = changeView(existing);
  const updated = await db.student.update({ where: { id }, data: { classId: toClassId } });
  await writeChangeLogs(db, {
    schoolId,
    actorId: actorId ?? null,
    entity: 'student',
    entityId: id,
    before: beforeView,
    after: changeView(updated),
  });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.move', entity: 'student', entityId: id, details: { name: existing.name, from_class_id: existing.classId, to_class_id: toClassId } });
  return updated;
}

/** 6B: stamp the ID-card-issued flag (contracts/API.md).
 * NOTE: the live route for this is POST /students/:id/issue-id-card in
 * the 6C-2 certificates router; this helper is kept for the approval
 * applier / service-level callers. */
export async function issueIdCard(db: Db, schoolId: string, id: string, actorId?: string): Promise<any> {
  const existing = await getStudent(db, schoolId, id);
  const beforeView = changeView(existing);
  const updated = await db.student.update({ where: { id }, data: { idCardIssuedAt: new Date() } });
  await writeChangeLogs(db, {
    schoolId,
    actorId: actorId ?? null,
    entity: 'student',
    entityId: id,
    before: { ...beforeView, id_card_issued_at: existing.idCardIssuedAt ? new Date(existing.idCardIssuedAt).toISOString() : null },
    after: { ...changeView(updated), id_card_issued_at: (updated.idCardIssuedAt as Date).toISOString() },
  });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.issue_id_card', entity: 'student', entityId: id, details: { name: existing.name } });
  return updated;
}

/**
 * 6B: school-wide student search (contracts/API.md `GET /students`):
 * filter by admission_no, status (incl. struck_off/graduated), class_id,
 * free-text search over name / admission_no. Soft-deleted rows excluded.
 */
export async function listStudentsSchoolWide(
  db: Db,
  schoolId: string,
  query: Record<string, any>,
): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  const { page, limit, skip } = parsePagination(query);
  // Point 3: same `q` (alias `search`) live search as listStudents.
  const search = String(query.q ?? query.search ?? '').trim();
  const status = String(query.status ?? '').trim();
  const admissionNo = String(query.admission_no ?? '').trim();
  const classId = String(query.class_id ?? '').trim();
  const where: Record<string, unknown> = { schoolId: schoolId, deletedAt: null };
  if (status) where.status = status;
  if (admissionNo) where.admissionNo = admissionNo;
  if (classId) where.classId = classId;
  const or: Record<string, unknown>[] = [];
  if (search) {
    or.push({ name: { contains: search, mode: 'insensitive' } });
    or.push({ nameUr: { contains: search, mode: 'insensitive' } });
    or.push({ fatherName: { contains: search, mode: 'insensitive' } });
    or.push({ parentName: { contains: search, mode: 'insensitive' } });
    or.push({ admissionNo: { contains: search, mode: 'insensitive' } });
    const asNum = Number.parseInt(search, 10);
    if (!Number.isNaN(asNum)) or.push({ rollNo: asNum });
  }
  const whereWithSearch = or.length > 0 ? { ...where, OR: or } : where;
  const [items, total, dupIds] = await Promise.all([
    db.student.findMany({ where: whereWithSearch, orderBy: [{ name: 'asc' }], skip, take: limit }),
    db.student.count({ where: whereWithSearch }),
    duplicateFlagIds(db, schoolId),
  ]);
  return paginatedResponse(applyDuplicateFlags(items.map(toPublicStudent), dupIds), total, { page, limit, skip });
}

/**
 * Soft delete (6A): sets deleted_at + writes a deleted_records snapshot
 * instead of hard-deleting. The old "cannot delete with history" block is
 * gone on purpose — soft delete PRESERVES the attendance/fee history, so
 * the row stays restorable from the recycle bin for 30 days.
 */
export async function deleteStudent(db: Db, schoolId: string, id: string, actorId?: string): Promise<void> {
  const existing = await getStudent(db, schoolId, id);
  await softDeleteEntity(db, { schoolId, entity: 'student', entityId: id, deletedBy: actorId ?? null });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.delete', entity: 'student', entityId: id, details: { name: existing.name, soft_deleted: true } });
}

export async function updateParent(
  db: Db,
  schoolId: string,
  id: string,
  input: { parent_name?: string | null; parent_name_ur?: string | null; parent_phone?: string | null; opt_out?: boolean; parent_email?: string | null },
  actorId?: string,
): Promise<any> {
  const existing = await getStudent(db, schoolId, id);
  const data: Record<string, unknown> = {};
  if (input.parent_name !== undefined) data.parentName = input.parent_name?.trim() || null;
  if (input.parent_name_ur !== undefined) data.parentNameUr = input.parent_name_ur?.trim() || null;
  if (input.opt_out !== undefined) data.parentOptOut = input.opt_out;
  if (input.parent_email !== undefined) data.parentEmail = normalizeParentEmail(input.parent_email);
  if (input.parent_phone !== undefined) {
    const phone = parentPhoneFields(input.parent_phone);
    data.parentPhoneEnc = phone.enc;
    data.parentPhoneHash = phone.hash;
  }
  const beforeView = changeView(existing);
  const updated = await db.student.update({ where: { id }, data });
  await writeChangeLogs(db, {
    schoolId,
    actorId: actorId ?? null,
    entity: 'student',
    entityId: id,
    before: beforeView,
    after: changeView(updated),
  });
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.parent_update', entity: 'student', entityId: id, details: { name: existing.name } });
  return updated;
}

/** Parents section: students whose parent numbers are missing / invalid / duplicated. */
export async function listParents(
  db: Db,
  schoolId: string,
  query: Record<string, any>,
): Promise<{ items: any[]; total: number; page: number; pages: number }> {
  const { page, limit, skip } = parsePagination(query);
  const flag = String(query.flag ?? '').trim();
  const all = await db.student.findMany({ where: { schoolId: schoolId, status: 'active', deletedAt: null }, orderBy: [{ name: 'asc' }] });
  let filtered = all;
  if (flag === 'missing') {
    filtered = all.filter((s: any) => !s.parentPhoneEnc);
  } else if (flag === 'invalid') {
    filtered = all.filter((s: any) => s.parentPhoneEnc && !s.parentPhoneHash);
  } else if (flag === 'duplicate') {
    const seen = new Map<string, number>();
    for (const s of all) {
      const key = exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    filtered = all.filter((s: any) => (seen.get(exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash)) ?? 0) > 1);
  }
  const total = filtered.length;
  const pageRows = filtered.slice(skip, skip + limit);
  // Round 5 (F1): duplicate flags from the whole school, not just the page.
  const dupIds = await duplicateFlagIds(db, schoolId);
  const items = applyDuplicateFlags(pageRows.map(toPublicStudent), dupIds);
  return { items, total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}

// ---------------------------------------------------------------------------
// Bulk import (CSV / Excel)
// ---------------------------------------------------------------------------

export interface ImportRow {
  name: string;
  name_ur?: string | null;
  roll_no?: number | null;
  /** Raw roll text when it is not a positive whole number (e.g. "12abc",
   * "-3", "0") — previewImport rejects the row instead of silently
   * storing null or truncating to 12 (2026-12-03). */
  roll_raw?: string | null;
  parent_name?: string | null;
  parent_phone?: string | null;
  // 6B: extended profile columns accepted in the import file.
  father_name?: string | null;
  admission_no?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  address?: string | null;
  admission_date?: string | null;
  parent2_name?: string | null;
  parent2_phone?: string | null;
}

export interface ImportPreviewRow {
  row: number;
  status: 'ok' | 'duplicate' | 'invalid';
  reason: string | null;
  data: ImportRow;
}

export interface ImportPreview {
  total: number;
  valid: number;
  duplicates_flagged: number;
  /** Exact duplicates imported because the admin overrode the flag. */
  duplicates_overridden: number;
  invalid_rows: Array<{ row: number; reason: string }>;
  preview: ImportPreviewRow[];
}

export interface ImportResult {
  imported: number;
  duplicates_flagged: number;
  /** Exact duplicates imported because the admin overrode the flag. */
  duplicates_overridden: number;
  invalid_rows: Array<{ row: number; reason: string }>;
  saved_ids: string[];
}

/** Minimal RFC-4180 CSV parser (quoted fields, CRLF). */
export function parseCsvText(text: string): string[][] {
  // UTF-8 BOM (Excel writes it for Urdu files): strip it explicitly so
  // the first header cell is "name", not "\uFEFFname". (trim() happened
  // to hide it; headerless files and raw grids did not get that cover.)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = '';
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\n') {
      pushRow();
    } else if (ch === '\r') {
      // ignore, \n follows
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) pushRow();
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** Header aliases for the import template (spec: Name, Parent Name,
 * Roll, Phone, Class, Section) plus the 13 stored column names. The old
 * lookup matched ONLY the stored names, so a spec-header file silently
 * dropped Roll and Phone ("roll"/"phone" never matched "roll_no" /
 * "parent_phone"). */
const IMPORT_HEADER_ALIASES: Record<string, string[]> = {
  name: ['name', 'student_name', 'student'],
  parent_name: ['parent_name', 'parent', 'guardian_name'],
  roll_no: ['roll_no', 'roll', 'roll_number', 'rollno'],
  parent_phone: ['parent_phone', 'phone', 'parent_number', 'mobile', 'parent_mobile'],
  father_name: ['father_name', 'father'],
  admission_no: ['admission_no', 'admission_number', 'admission'],
  date_of_birth: ['date_of_birth', 'dob', 'birth_date'],
  gender: ['gender'],
  address: ['address'],
  admission_date: ['admission_date', 'date_of_admission'],
  name_ur: ['name_ur', 'name_urdu'],
  parent2_name: ['parent2_name', 'parent_2_name', 'second_parent_name'],
  parent2_phone: ['parent2_phone', 'parent_2_phone', 'second_parent_phone'],
};
const KNOWN_IMPORT_HEADERS = new Set(Object.values(IMPORT_HEADER_ALIASES).flat());

export function rowsToImportRows(grid: string[][]): ImportRow[] {
  if (grid.length === 0) return [];
  const normRow = (r: string[]): string[] => r.map((h) => (h ?? '').trim().toLowerCase().replace(/\s+/g, '_'));
  const firstNorm = normRow(grid[0]);
  // Headerless files (data from row 1, no header row) used to lose row 1
  // entirely — it was read as headers. Detect: the first row carries a
  // known header token. Otherwise map positionally: Name, Parent Name,
  // Roll, Phone (the template's column order).
  const hasHeader = firstNorm.some((h) => KNOWN_IMPORT_HEADERS.has(h));
  const headers = hasHeader ? firstNorm : [];
  const startRow = hasHeader ? 1 : 0;
  const col = (field: string, positional: number): number => {
    if (!hasHeader) return positional;
    for (const alias of IMPORT_HEADER_ALIASES[field] ?? [field]) {
      const i = headers.indexOf(alias);
      if (i >= 0) return i;
    }
    return -1;
  };
  const nameCol = col('name', 0);
  const parentNameCol = col('parent_name', 1);
  const rollCol = col('roll_no', 2);
  const phoneCol = col('parent_phone', 3);
  const cellAt = (r: string[], c: number): string => (c >= 0 ? (r[c] ?? '').trim() : '');
  const cell = (r: string[], field: string): string | null => {
    const v = cellAt(r, col(field, -1));
    return v || null;
  };
  const out: ImportRow[] = [];
  for (let i = startRow; i < grid.length; i++) {
    const r = grid[i];
    // Round 5 (F10): a row with an empty name used to be skipped silently
    // here (`if (!name) continue`) before validation ever saw it — the
    // preview total did not even count it. Keep skipping genuinely blank
    // lines (no cell has content), but carry any other empty-name row
    // through so previewImport reports it as invalid ("Missing student
    // name") instead of dropping it without a trace.
    const hasContent = r.some((c) => (c ?? '').trim() !== '');
    if (!hasContent) continue;
    // Dec 2026: a name column carrying its row serial ("20 Laiba Shah")
    // must not store the serial — same strip as the OCR parsers.
    const name = stripLeadingSerial(cellAt(r, nameCol));
    // Roll: STRICT. The old parseInt truncated "12abc" to 12, stored
    // non-numeric rolls as null, and stored 0/negatives. Anything that
    // is not a positive whole number is carried as roll_raw so
    // previewImport rejects the row with a visible reason.
    const rollRawText = cellAt(r, rollCol);
    let rollNo: number | null = null;
    let rollRaw: string | null = null;
    if (rollRawText !== '') {
      if (/^\d+$/.test(rollRawText)) {
        const n = Number.parseInt(rollRawText, 10);
        if (n > 0) rollNo = n;
        else rollRaw = rollRawText;
      } else {
        rollRaw = rollRawText;
      }
    }
    out.push({
      name,
      name_ur: cell(r, 'name_ur'),
      roll_no: rollNo,
      roll_raw: rollRaw,
      parent_name: cell(r, 'parent_name') ?? (parentNameCol >= 0 ? cellAt(r, parentNameCol) || null : null),
      parent_phone: cell(r, 'parent_phone') ?? (phoneCol >= 0 ? cellAt(r, phoneCol) || null : null),
      father_name: cell(r, 'father_name'),
      admission_no: cell(r, 'admission_no'),
      date_of_birth: cell(r, 'date_of_birth'),
      gender: cell(r, 'gender'),
      address: cell(r, 'address'),
      admission_date: cell(r, 'admission_date'),
      parent2_name: cell(r, 'parent2_name'),
      parent2_phone: cell(r, 'parent2_phone'),
    });
  }
  return out;
}

export async function parseXlsxBuffer(buf: Buffer): Promise<ImportRow[]> {
  return rowsToImportRows(await parseXlsxGrid(buf));
}

/** Raw string grid of the first worksheet — shared by the student and
 * parent imports (each maps the grid to its own row shape). */
export async function parseXlsxGrid(buf: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const grid: string[][] = [];
  ws.eachRow((row) => {
    const values: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell) => {
      values.push(cell.text ?? '');
    });
    grid.push(values);
  });
  return grid;
}

/**
 * 6B: per-row validation for CSV/Excel import WITHOUT writing anything.
 * The preview screen shows this first; only rows with status 'ok' are
 * imported when the admin confirms. Checks, in order: missing name,
 * invalid parent/parent2 phone, invalid gender/date, duplicate roll in
 * the class, duplicate admission_no in the school, EXACT duplicate
 * (same name + same parent name + same parent number, school-wide or
 * twice in the file) — each against existing rows AND against earlier
 * rows in the file. Same name alone is NOT a duplicate (2026-12-03):
 * it imports normally, however many times it appears.
 */
export async function previewImport(
  db: Db,
  schoolId: string,
  classId: string,
  rows: ImportRow[],
  opts?: { allowExactDuplicate?: boolean },
): Promise<ImportPreview> {
  await assertClassInSchool(db, schoolId, classId);
  const existing = await db.student.findMany({ where: { schoolId: schoolId, deletedAt: null } });
  const inClass = existing.filter((s: any) => s.classId === classId);
  const existingRolls = new Set(inClass.map((s: any) => s.rollNo).filter((r: any) => r !== null && r !== undefined));
  const existingTriples = new Set(
    existing.map((s: any) => exactDuplicateKey(s.name, s.parentName, s.parentPhoneHash)),
  );
  const existingAdmissions = new Set(existing.map((s: any) => (s.admissionNo ?? '').trim()).filter((a: string) => !!a));
  const seenTriples = new Set<string>();
  const seenRolls = new Set<number>();
  const seenAdmissions = new Set<string>();
  const preview: ImportPreviewRow[] = [];
  const invalid_rows: Array<{ row: number; reason: string }> = [];
  let duplicates = 0;
  let overridden = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNo = i + 2; // 1-based incl. header
    const fail = (reason: string): ImportPreviewRow => {
      invalid_rows.push({ row: rowNo, reason });
      return { row: rowNo, status: 'invalid', reason, data: row };
    };
    const dupe = (reason: string): ImportPreviewRow => {
      duplicates += 1;
      return { row: rowNo, status: 'duplicate', reason, data: row };
    };
    // An exact duplicate the admin explicitly overrode imports as a
    // genuine second enrolment (2026-12-03: a real second enrolment
    // with the same triple was unimportable before). Counted
    // separately, never hidden inside `duplicates_flagged`.
    const dupeOrOverride = (reason: string, rowKey: string): ImportPreviewRow => {
      if (opts?.allowExactDuplicate) {
        overridden += 1;
        seenTriples.add(rowKey);
        return { row: rowNo, status: 'ok', reason: 'Duplicate enrolment imported (admin override)', data: row };
      }
      return dupe(reason);
    };
    if (!row.name || !row.name.trim()) { preview.push(fail('Missing student name')); continue; }
    // Roll text that is not a positive whole number ("12abc", "-3",
    // "0") is rejected here instead of being silently truncated or
    // nulled by the parser (2026-12-03).
    if (row.roll_raw) { preview.push(fail(`Invalid roll number: "${row.roll_raw}" (use a positive whole number)`)); continue; }
    const norm = normalizeName(row.name);
    if (row.parent_phone) {
      if (!normalizePhone(row.parent_phone)) { preview.push(fail(`Invalid parent phone: ${row.parent_phone}`)); continue; }
    }
    if (row.parent2_phone) {
      if (!normalizePhone(row.parent2_phone)) { preview.push(fail(`Invalid second-parent phone: ${row.parent2_phone}`)); continue; }
    }
    if (row.gender && !['male', 'female', 'other'].includes(row.gender.trim().toLowerCase())) {
      preview.push(fail(`Invalid gender: ${row.gender} (male/female/other)`)); continue;
    }
    let badDate: string | null = null;
    for (const d of [row.date_of_birth, row.admission_date]) {
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d.trim())) { badDate = d; break; }
    }
    if (badDate) { preview.push(fail(`Invalid date (use YYYY-MM-DD): ${badDate}`)); continue; }
    if (row.roll_no !== null && row.roll_no !== undefined) {
      if (existingRolls.has(row.roll_no) || seenRolls.has(row.roll_no)) {
        preview.push(fail(`Roll number ${row.roll_no} already exists in this class`)); continue;
      }
      seenRolls.add(row.roll_no);
    }
    const adm = (row.admission_no ?? '').trim();
    if (adm) {
      if (existingAdmissions.has(adm) || seenAdmissions.has(adm)) {
        preview.push(fail(`Admission number ${adm} is already used in this school`)); continue;
      }
      seenAdmissions.add(adm);
    }
    if (row.parent_phone) {
      // Exact-duplicate rule (2026-12-03): same name + same parent name
      // + same parent number. Siblings sharing a number are NOT flagged
      // (their names differ); the same name with a different parent or
      // number imports normally.
      const rowHash = sha256Hex(normalizePhone(row.parent_phone)!);
      const rowKey = exactDuplicateKey(row.name, row.parent_name ?? null, rowHash);
      if (existingTriples.has(rowKey) || seenTriples.has(rowKey)) {
        preview.push(dupeOrOverride(`"${row.name.trim()}" is already enrolled (same name, parent name and parent number)`, rowKey));
        continue;
      }
      seenTriples.add(rowKey);
    } else {
      // No phone: a no-phone row matches only a no-phone enrolment with
      // the same name + parent name. Track it so the same no-phone child
      // twice in one file is still caught.
      const rowKey = exactDuplicateKey(row.name, row.parent_name ?? null, null);
      if (existingTriples.has(rowKey) || seenTriples.has(rowKey)) {
        preview.push(dupeOrOverride(`"${row.name.trim()}" is already enrolled (same name and parent name, no parent number)`, rowKey));
        continue;
      }
      seenTriples.add(rowKey);
    }
    preview.push({ row: rowNo, status: 'ok', reason: null, data: row });
  }
  const valid = preview.filter((p) => p.status === 'ok').length;
  return { total: rows.length, valid, duplicates_flagged: duplicates, duplicates_overridden: overridden, invalid_rows, preview };
}

export async function importStudents(
  db: Db,
  schoolId: string,
  classId: string,
  rows: ImportRow[],
  actorId?: string,
  opts?: { allowExactDuplicate?: boolean },
): Promise<ImportResult> {
  // Single validation path: preview first, then create only 'ok' rows.
  // All imports are DRAFT until this confirmed import runs.
  const preview = await previewImport(db, schoolId, classId, rows, opts);
  const result: ImportResult = { imported: 0, duplicates_flagged: preview.duplicates_flagged, duplicates_overridden: preview.duplicates_overridden, invalid_rows: [...preview.invalid_rows], saved_ids: [] };
  for (const item of preview.preview) {
    if (item.status !== 'ok') continue;
    const row = item.data;
    let phoneEnc: string | null = null;
    let phoneHash: string | null = null;
    if (row.parent_phone) {
      const normalized = normalizePhone(row.parent_phone)!;
      phoneEnc = encryptPhone(normalized);
      phoneHash = sha256Hex(normalized);
    }
    let phone2Enc: string | null = null;
    let phone2Hash: string | null = null;
    if (row.parent2_phone) {
      const normalized2 = normalizePhone(row.parent2_phone)!;
      phone2Enc = encryptPhone(normalized2);
      phone2Hash = sha256Hex(normalized2);
    }
    let created;
    try {
      created = await db.student.create({
        data: {
          schoolId: schoolId,
          classId: classId,
          name: row.name.trim(),
          nameUr: row.name_ur || null,
          rollNo: row.roll_no ?? null,
          parentName: row.parent_name || null,
          parentPhoneEnc: phoneEnc,
          parentPhoneHash: phoneHash,
          status: 'active',
          fatherName: row.father_name?.trim() || null,
          admissionNo: row.admission_no?.trim() || null,
          dateOfBirth: row.date_of_birth ? new Date(row.date_of_birth) : null,
          gender: row.gender?.trim().toLowerCase() || null,
          address: row.address?.trim() || null,
          admissionDate: row.admission_date ? new Date(row.admission_date) : null,
          parent2Name: row.parent2_name?.trim() || null,
          parent2PhoneEnc: phone2Enc,
          parent2PhoneHash: phone2Hash,
          parent2OptOut: false,
        },
      });
    } catch (err) {
      // P2002 (2026-12-03): preview checks LIVE rows only, but the
      // unique index also covers soft-deleted students — a roll or
      // admission number held by a Recycle Bin row used to 500 the
      // whole batch mid-way (earlier rows already saved). Record the
      // row as invalid with the recovery hint and continue; anything
      // else still fails loudly.
      if ((err as { code?: string })?.code === 'P2002') {
        const target = (err as { meta?: { target?: unknown } })?.meta?.target;
        const targetText = Array.isArray(target) ? target.join(', ') : '';
        result.invalid_rows.push({
          row: item.row,
          reason: `Roll or admission number is already held by another record${targetText ? ` (${targetText})` : ''} — it may belong to a deleted student in the Recycle Bin. Restore or permanently delete that record, then import this row again.`,
        });
        continue;
      }
      throw err;
    }
    result.imported += 1;
    result.saved_ids.push(created.id);
    await logCreate(db, { schoolId, actorId: actorId ?? null, entity: 'student', entityId: created.id, after: changeView(created) });
  }
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'student.import', entity: 'class', entityId: classId, details: { imported: result.imported, duplicates: result.duplicates_flagged, overridden: result.duplicates_overridden, invalid: result.invalid_rows.length } });
  return result;
}

// ---------------------------------------------------------------------------
// Parents bulk import (CSV / Excel) — Phase 9 fix: the Parents page had no
// bulk-import control at all. Same preview-first pattern as importStudents:
// validate every row, show the preview, import only 'ok' rows.
// Columns: admission_no (preferred — unique per school), student (name,
// used only when admission_no is blank), parent_name, parent_phone.
// Matching: admission_no wins; otherwise the student name must match
// exactly one student in the school. The number is validated with
// normalizePhone (Pakistani mobile) and stored encrypted, like the
// single-student parent update. A row is a duplicate when the student
// already has that exact number on file, or appears twice in the file.
// ---------------------------------------------------------------------------

export interface ParentImportRow {
  admission_no?: string | null;
  student_name: string;
  parent_name?: string | null;
  parent_phone?: string | null;
}

export interface ParentImportPreviewRow {
  row: number;
  status: 'ok' | 'duplicate' | 'invalid';
  reason: string | null;
  data: ParentImportRow;
  student_id: string | null;
  student_name: string | null;
}

export interface ParentImportPreview {
  total: number;
  valid: number;
  duplicates_flagged: number;
  invalid_rows: Array<{ row: number; reason: string }>;
  preview: ParentImportPreviewRow[];
}

export interface ParentImportResult {
  imported: number;
  duplicates_flagged: number;
  invalid_rows: Array<{ row: number; reason: string }>;
  saved_ids: string[];
}

/** Map a parsed CSV/Excel grid to parent-import rows (header row first). */
export function parentRowsFromGrid(grid: string[][]): ParentImportRow[] {
  if (grid.length === 0) return [];
  const headers = grid[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const idx = (name: string): number => headers.indexOf(name);
  const nameIdx = idx('student') >= 0 ? idx('student') : idx('student_name');
  const out: ParentImportRow[] = [];
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i];
    const cell = (h: string): string | null => {
      const v = (r[idx(h)] ?? '').trim();
      return v || null;
    };
    const studentName = nameIdx >= 0 ? (r[nameIdx] ?? '').trim() : '';
    const admissionNo = cell('admission_no');
    if (!studentName && !admissionNo) continue;
    out.push({
      admission_no: admissionNo,
      student_name: studentName,
      parent_name: cell('parent_name'),
      parent_phone: cell('parent_phone'),
    });
  }
  return out;
}

export async function previewParentsImport(
  db: Db,
  schoolId: string,
  rows: ParentImportRow[],
): Promise<ParentImportPreview> {
  const all: any[] = await db.student.findMany({ where: { schoolId: schoolId, deletedAt: null } });
  const byAdmission = new Map<string, any>();
  const byName = new Map<string, any[]>();
  for (const s of all) {
    if ((s.admissionNo ?? '').trim()) byAdmission.set((s.admissionNo as string).trim(), s);
    const key = normalizeName(s.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key)!.push(s);
  }
  const preview: ParentImportPreviewRow[] = [];
  const invalid_rows: Array<{ row: number; reason: string }> = [];
  const seenStudents = new Set<string>();
  let duplicates = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNo = i + 2; // 1-based incl. header
    const fail = (reason: string): ParentImportPreviewRow => {
      invalid_rows.push({ row: rowNo, reason });
      return { row: rowNo, status: 'invalid', reason, data: row, student_id: null, student_name: null };
    };
    const dupe = (reason: string, student: any): ParentImportPreviewRow => {
      duplicates += 1;
      return { row: rowNo, status: 'duplicate', reason, data: row, student_id: student.id, student_name: student.name };
    };
    let student: any = null;
    const adm = (row.admission_no ?? '').trim();
    if (adm) {
      student = byAdmission.get(adm) ?? null;
      if (!student) { preview.push(fail(`No student with admission number ${adm}`)); continue; }
    } else {
      const name = (row.student_name ?? '').trim();
      if (!name) { preview.push(fail('Give an admission number or a student name')); continue; }
      const matches = byName.get(normalizeName(name)) ?? [];
      if (matches.length === 0) { preview.push(fail(`No student named "${name}"`)); continue; }
      if (matches.length > 1) { preview.push(fail(`"${name}" matches ${matches.length} students — use the admission number instead`)); continue; }
      student = matches[0];
    }
    if (!row.parent_phone || !row.parent_phone.trim()) {
      preview.push(fail(`Missing parent phone for ${student.name}`));
      continue;
    }
    const normalized = normalizePhone(row.parent_phone);
    if (!normalized) {
      preview.push(fail(`Invalid parent phone: ${row.parent_phone}`));
      continue;
    }
    if (student.parentPhoneHash && student.parentPhoneHash === sha256Hex(normalized)) {
      preview.push(dupe(`${student.name} already has this number on file`, student));
      continue;
    }
    if (seenStudents.has(student.id)) {
      preview.push(dupe(`${student.name} appears twice in this file`, student));
      continue;
    }
    seenStudents.add(student.id);
    preview.push({ row: rowNo, status: 'ok', reason: null, data: row, student_id: student.id, student_name: student.name });
  }
  const valid = preview.filter((p) => p.status === 'ok').length;
  return { total: rows.length, valid, duplicates_flagged: duplicates, invalid_rows, preview };
}

export async function importParents(
  db: Db,
  schoolId: string,
  rows: ParentImportRow[],
  actorId?: string,
): Promise<ParentImportResult> {
  const preview = await previewParentsImport(db, schoolId, rows);
  const result: ParentImportResult = { imported: 0, duplicates_flagged: preview.duplicates_flagged, invalid_rows: preview.invalid_rows, saved_ids: [] };
  for (const item of preview.preview) {
    if (item.status !== 'ok' || !item.student_id) continue;
    const normalized = normalizePhone(item.data.parent_phone!)!;
    const data: Record<string, unknown> = {
      parentPhoneEnc: encryptPhone(normalized),
      parentPhoneHash: sha256Hex(normalized),
    };
    if (item.data.parent_name?.trim()) data.parentName = item.data.parent_name.trim();
    const beforeStudent = await db.student.findFirst({ where: { id: item.student_id, schoolId } });
    // Snapshot the scalar before-values BEFORE the update: some stores
    // mutate the fetched row in place, which would erase the old values.
    const beforeParent = beforeStudent
      ? {
          parent_name: beforeStudent.parentName ?? null,
          parent_phone: beforeStudent.parentPhoneEnc ? maskPhone(decryptPhone(beforeStudent.parentPhoneEnc)) : null,
        }
      : null;
    await db.student.update({ where: { id: item.student_id }, data });
    if (beforeParent) {
      await writeChangeLogs(db, {
        schoolId,
        actorId: actorId ?? null,
        entity: 'student',
        entityId: item.student_id,
        before: beforeParent,
        after: { parent_name: data.parentName ?? beforeParent.parent_name, parent_phone: maskPhone(normalized) },
      });
    }
    result.imported += 1;
    result.saved_ids.push(item.student_id);
  }
  await writeAudit(db, { schoolId, actorId: actorId ?? null, actorType: 'user', action: 'parent.import', entity: 'school', entityId: schoolId, details: { imported: result.imported, duplicates: result.duplicates_flagged, invalid: result.invalid_rows.length } });
  return result;
}
