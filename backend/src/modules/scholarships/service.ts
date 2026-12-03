// Scholarships (2026-12-04) — Fees > Scholarships.
//
// After a mid-term or annual exam's results are saved, the top students
// of every section of classes 3–5 and 6–10 are auto-listed here; the
// admin reviews the list and sets a percentage per student. The
// percentage always applies to the ORIGINAL monthly fee (frozen at
// award time), including advance months, and the award stays valid
// until the next qualifying result cycle for that class (or until the
// admin edits/revokes it).
//
// Group mapping (FLAGGED decision, R1): the class NAME must be bare
// digits — "3".."5" → group 3–5, "6".."10" → group 6–10. Anything else
// ("Matric", "Nursery", "Class 5") is ungrouped and excluded, failing
// closed rather than guessing. An admin mapping setting can replace
// this later without changing the award shape.
//
// fee_records.status is GENERATED — this module never writes it. Award
// discounts reach records only through amountDue/scholarshipDiscount,
// restated on untouched records only (amountPaid == 0 && discount == 0).

import type { Db } from '../../lib/db';
import { ApiError } from '../../lib/errors';
import { writeChangeLogs, logCreate } from '../hardening/helpers';
import { localMonthKey, monthEndDate, isValidMonthKey } from '../../jobs/date-utils';

export type ScholarshipGroup = '3-5' | '6-10';

export function classGroupForName(name: string): ScholarshipGroup | null {
  const trimmed = (name ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = parseInt(trimmed, 10);
  if (n >= 3 && n <= 5) return '3-5';
  if (n >= 6 && n <= 10) return '6-10';
  return null;
}

export interface ScholarshipPolicy {
  enabled: boolean;
  topN35: number;
  topN610: number;
  defaultPct: number;
}

export const DEFAULT_SCHOLARSHIP_POLICY: ScholarshipPolicy = {
  enabled: true,
  topN35: 3,
  topN610: 3,
  defaultPct: 50,
};

export async function getScholarshipPolicy(db: Db, schoolId: string): Promise<ScholarshipPolicy> {
  const school: any = await db.school.findUnique({ where: { id: schoolId } });
  if (!school) throw ApiError.notFound('School not found');
  const s = (school.settings ?? {}) as Record<string, unknown>;
  const intIn = (v: unknown, def: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : def;
  return {
    enabled: s.scholarship_enabled !== false,
    topN35: intIn(s.scholarship_top_n_3_5, DEFAULT_SCHOLARSHIP_POLICY.topN35, 1, 10),
    topN610: intIn(s.scholarship_top_n_6_10, DEFAULT_SCHOLARSHIP_POLICY.topN610, 1, 10),
    defaultPct: intIn(s.scholarship_default_pct, DEFAULT_SCHOLARSHIP_POLICY.defaultPct, 0, 100),
  };
}

function scholarshipAmount(monthlyAmount: number, percent: number): number {
  return Math.floor((Math.max(0, monthlyAmount) * Math.min(100, Math.max(0, percent))) / 100);
}

/** Latest monthly amount for a class effective on/before the end of `month`. */
async function monthlyAmountForClass(db: Db, schoolId: string, classId: string, month: string): Promise<number | null> {
  const from = new Date(`${monthEndDate(month)}T00:00:00Z`);
  const all: any[] = await db.feeStructure.findMany({
    where: { schoolId, classId, effectiveFrom: { lte: from } },
    orderBy: { effectiveFrom: 'desc' },
  });
  if (all.length === 0) return null;
  return Number(all[0].monthlyAmount) || 0;
}

/**
 * Restate the scholarship discount on a student's UNTOUCHED fee records
 * (no payment, no manual discount yet) from `fromMonth` onward: the
 * stored scholarshipDiscount becomes `newAmount` and amountDue moves by
 * the difference. Paid/partial records are history and are never
 * rewritten. A record already carrying newAmount is left alone.
 */
export async function restateScholarshipForStudent(
  db: Db,
  schoolId: string,
  studentId: string,
  fromMonth: string,
  newAmount: number,
  actorId?: string | null,
): Promise<number> {
  const records: any[] = await db.feeRecord.findMany({
    where: { schoolId, studentId, month: { gte: fromMonth }, deletedAt: null },
  });
  let restated = 0;
  for (const rec of records) {
    if ((rec.amountPaid ?? 0) !== 0 || (rec.discount ?? 0) !== 0) continue;
    const old = rec.scholarshipDiscount ?? 0;
    if (old === newAmount) continue;
    const newDue = Math.max(0, (rec.amountDue ?? 0) + old - newAmount);
    const before = { amount_due: rec.amountDue, scholarship_discount: old };
    const updated: any = await db.feeRecord.update({
      where: { id: rec.id },
      data: { amountDue: newDue, scholarshipDiscount: newAmount },
    });
    await writeChangeLogs(db, {
      schoolId,
      actorId: actorId ?? null,
      entity: 'fee_record',
      entityId: rec.id,
      before,
      after: { amount_due: updated.amountDue, scholarship_discount: updated.scholarshipDiscount },
    });
    restated += 1;
  }
  return restated;
}

export interface ScholarshipAwardView {
  id: string;
  student_id: string;
  student_name: string;
  roll_no: number | null;
  class_id: string;
  class_name: string;
  exam_id: string;
  exam_name: string | null;
  exam_type: string;
  group: ScholarshipGroup;
  position: number;
  percentage: number | null;
  percent: number;
  monthly_amount_at_award: number;
  amount_pkr: number;
  status: string;
  valid_from_month: string;
  valid_until_month: string | null;
  created_at: string;
}

async function toAwardView(db: Db, schoolId: string, award: any): Promise<ScholarshipAwardView> {
  const [student, klass, exam]: any[] = await Promise.all([
    db.student.findUnique({ where: { id: award.studentId } }),
    db.class.findFirst({ where: { id: award.classId, schoolId } }),
    db.exam.findUnique({ where: { id: award.examId } }),
  ]);
  return {
    id: award.id,
    student_id: award.studentId,
    student_name: student?.name ?? '(unknown)',
    roll_no: student?.rollNo ?? null,
    class_id: award.classId,
    class_name: klass ? `${klass.name}-${klass.section}` : '(unknown)',
    exam_id: award.examId,
    exam_name: exam?.name ?? null,
    exam_type: award.examType,
    group: award.groupKey as ScholarshipGroup,
    position: award.position,
    percentage: award.percentage ?? null,
    percent: award.percent,
    monthly_amount_at_award: award.monthlyAmountAtAward,
    amount_pkr: award.amountPkr,
    status: award.status,
    valid_from_month: award.validFromMonth,
    valid_until_month: award.validUntilMonth ?? null,
    created_at: award.createdAt ? new Date(award.createdAt).toISOString() : new Date().toISOString(),
  };
}

export async function listAwards(
  db: Db,
  schoolId: string,
  query: { status?: string; group?: string; exam_id?: string } = {},
): Promise<ScholarshipAwardView[]> {
  const where: Record<string, unknown> = { schoolId };
  if (query.status) where.status = query.status;
  if (query.group) where.groupKey = query.group;
  if (query.exam_id) where.examId = query.exam_id;
  const awards: any[] = await db.scholarshipAward.findMany({
    where,
    orderBy: [{ validFromMonth: 'desc' }, { groupKey: 'asc' }, { position: 'asc' }],
  });
  const views: ScholarshipAwardView[] = [];
  for (const a of awards) views.push(await toAwardView(db, schoolId, a));
  return views;
}

async function assertPercent(value: unknown): Promise<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    throw ApiError.validation('percent must be a whole number from 0 to 100');
  }
  return value;
}

/** Admin: create an award manually (or add a student to the auto-list). */
export async function createAward(
  db: Db,
  schoolId: string,
  input: { student_id: string; percent: number; valid_from_month?: string; position?: number },
  actorId: string,
  opts?: { now?: Date },
): Promise<ScholarshipAwardView> {
  const percent = await assertPercent(input.percent);
  const school: any = await db.school.findUnique({ where: { id: schoolId } });
  if (!school) throw ApiError.notFound('School not found');
  const timezone = (school.timezone as string | undefined) ?? 'Asia/Karachi';
  const validFromMonth = input.valid_from_month ?? localMonthKey(opts?.now ?? new Date(), timezone);
  if (!isValidMonthKey(validFromMonth)) throw ApiError.validation('valid_from_month must be YYYY-MM');
  const student: any = await db.student.findUnique({ where: { id: input.student_id } });
  if (!student || student.schoolId !== schoolId || student.deletedAt) throw ApiError.notFound('Student not found');
  if (student.status !== 'active') throw ApiError.conflict('Cannot award a scholarship to a non-active student');
  const klass: any = await db.class.findFirst({ where: { id: student.classId, schoolId } });
  if (!klass) throw ApiError.notFound('Class not found');
  const group = classGroupForName(klass.name);
  if (!group) {
    throw ApiError.validation(`Class ${klass.name} is not in classes 3–5 or 6–10, so it has no scholarship group`);
  }
  const monthlyAmount = await monthlyAmountForClass(db, schoolId, klass.id, validFromMonth);
  if (monthlyAmount === null) {
    throw ApiError.conflict('No fee structure exists for this class/month yet — set one first');
  }
  const amountPkr = scholarshipAmount(monthlyAmount, percent);

  // One active award per student: supersede the old one (history kept).
  const existing: any[] = await db.scholarshipAward.findMany({ where: { schoolId, studentId: student.id, status: 'active' } });
  for (const old of existing) {
    await db.scholarshipAward.update({
      where: { id: old.id },
      data: { status: 'superseded', validUntilMonth: validFromMonth },
    });
  }
  const created: any = await db.scholarshipAward.create({
    data: {
      schoolId,
      studentId: student.id,
      classId: klass.id,
      examId: '00000000-0000-0000-0000-000000000000',
      examType: 'manual',
      groupKey: group,
      position: input.position ?? 0,
      percentage: null,
      percent,
      monthlyAmountAtAward: monthlyAmount,
      amountPkr,
      status: 'active',
      validFromMonth,
      validUntilMonth: null,
      createdBy: actorId,
    },
  });
  for (const old of existing) {
    await db.scholarshipAward.update({ where: { id: old.id }, data: { supersededById: created.id } });
  }
  await logCreate(db, {
    schoolId,
    actorId,
    entity: 'scholarship_award',
    entityId: created.id,
    after: { student_id: student.id, percent, amount_pkr: amountPkr, valid_from_month: validFromMonth },
  });
  await restateScholarshipForStudent(db, schoolId, student.id, validFromMonth, amountPkr, actorId);
  return toAwardView(db, schoolId, created);
}

/** Admin: change the percentage (and/or validity end) of an award. */
export async function updateAward(
  db: Db,
  schoolId: string,
  awardId: string,
  patch: { percent?: number; valid_until_month?: string | null },
  actorId: string,
): Promise<ScholarshipAwardView> {
  const award: any = await db.scholarshipAward.findFirst({ where: { id: awardId, schoolId } });
  if (!award) throw ApiError.notFound('Scholarship not found');
  const data: Record<string, unknown> = {};
  if (patch.percent !== undefined) {
    const percent = await assertPercent(patch.percent);
    data.percent = percent;
    data.amountPkr = scholarshipAmount(award.monthlyAmountAtAward, percent);
  }
  if (patch.valid_until_month !== undefined) {
    if (patch.valid_until_month !== null) {
      if (!isValidMonthKey(patch.valid_until_month)) throw ApiError.validation('valid_until_month must be YYYY-MM');
      if (patch.valid_until_month < award.validFromMonth) {
        throw ApiError.validation('valid_until_month cannot be before valid_from_month');
      }
    }
    data.validUntilMonth = patch.valid_until_month;
  }
  const before = { percent: award.percent, amount_pkr: award.amountPkr, valid_until_month: award.validUntilMonth ?? null };
  const updated: any = await db.scholarshipAward.update({ where: { id: award.id }, data });
  await writeChangeLogs(db, {
    schoolId,
    actorId,
    entity: 'scholarship_award',
    entityId: award.id,
    before,
    after: { percent: updated.percent, amount_pkr: updated.amountPkr, valid_until_month: updated.validUntilMonth ?? null },
  });
  if (patch.percent !== undefined) {
    await restateScholarshipForStudent(db, schoolId, award.studentId, award.validFromMonth, updated.amountPkr, actorId);
  }
  return toAwardView(db, schoolId, updated);
}

/** Admin: revoke an award — untouched records lose the discount. */
export async function revokeAward(
  db: Db,
  schoolId: string,
  awardId: string,
  actorId: string,
  opts?: { now?: Date },
): Promise<ScholarshipAwardView> {
  const award: any = await db.scholarshipAward.findFirst({ where: { id: awardId, schoolId } });
  if (!award) throw ApiError.notFound('Scholarship not found');
  if (award.status !== 'active') throw ApiError.conflict('Only an active scholarship can be revoked');
  const school: any = await db.school.findUnique({ where: { id: schoolId } });
  const timezone = (school?.timezone as string | undefined) ?? 'Asia/Karachi';
  const nowMonth = localMonthKey(opts?.now ?? new Date(), timezone);
  const updated: any = await db.scholarshipAward.update({
    where: { id: award.id },
    data: { status: 'revoked', validUntilMonth: nowMonth },
  });
  await writeChangeLogs(db, {
    schoolId,
    actorId,
    entity: 'scholarship_award',
    entityId: award.id,
    before: { status: 'active' },
    after: { status: 'revoked', valid_until_month: nowMonth },
  });
  await restateScholarshipForStudent(db, schoolId, award.studentId, award.validFromMonth, 0, actorId);
  return toAwardView(db, schoolId, updated);
}

export interface RefreshResult {
  skipped: boolean;
  reason?: string;
  exam_id?: string;
  class_id?: string;
  group?: ScholarshipGroup;
  created: number;
  updated: number;
  superseded: number;
  skipped_students: { student_id: string; reason: string }[];
}

/**
 * Auto-list toppers after a qualifying results save (mid-term/annual).
 * Scoped to ONE class: only that class's awards are refreshed or
 * superseded. Ties at the cutoff position are all included (dense-rank
 * positions). Called best-effort from the results save — it must never
 * break saving results (see the hook in results/service.ts).
 */
export async function refreshAwardsForExam(
  db: Db,
  schoolId: string,
  examId: string,
  classId: string,
  actorId?: string | null,
  opts?: { now?: Date },
): Promise<RefreshResult> {
  const empty = (reason: string): RefreshResult => ({ skipped: true, reason, created: 0, updated: 0, superseded: 0, skipped_students: [] });
  const exam: any = await db.exam.findUnique({ where: { id: examId } });
  if (!exam || exam.schoolId !== schoolId) return empty('exam not found');
  if (exam.type !== 'midterm' && exam.type !== 'annual') return empty(`exam type ${exam.type} does not start a scholarship cycle`);
  const klass: any = await db.class.findFirst({ where: { id: classId, schoolId } });
  if (!klass) return empty('class not found');
  const group = classGroupForName(klass.name);
  if (!group) return empty(`class ${klass.name} is not in classes 3–5 or 6–10`);
  const policy = await getScholarshipPolicy(db, schoolId);
  if (!policy.enabled) return empty('scholarships disabled in settings');
  const topN = group === '3-5' ? policy.topN35 : policy.topN610;

  const school: any = await db.school.findUnique({ where: { id: schoolId } });
  const timezone = (school?.timezone as string | undefined) ?? 'Asia/Karachi';
  const saveMonth = localMonthKey(opts?.now ?? new Date(), timezone);
  const monthlyAmount = await monthlyAmountForClass(db, schoolId, classId, saveMonth);

  const rows: any[] = await db.result.findMany({
    where: { schoolId, examId, classId, deletedAt: null },
  });
  const ranked = rows
    .filter((r) => r.studentId && r.percentage !== null && r.percentage !== undefined)
    .sort((a, b) => (a.position ?? 999) - (b.position ?? 999) || (b.percentage ?? -1) - (a.percentage ?? -1));
  const toppers = ranked.filter((r) => (r.position ?? 999) <= topN);
  const topperIds = new Set(toppers.map((r) => r.studentId));

  const result: RefreshResult = {
    skipped: false,
    exam_id: examId,
    class_id: classId,
    group,
    created: 0,
    updated: 0,
    superseded: 0,
    skipped_students: [],
  };

  // Cycle boundary (2026-12-04): a qualifying save ENDS the previous
  // cycle for this class. Every active award snapshotted to this class
  // is superseded — except a same-exam award of a student who still
  // tops (refreshed in place below). Awards of students who have since
  // moved to another class are left alone: their new class's cycle
  // decides their scholarship. A topper's replacement award restates
  // their records; a non-topper's records are restated to 0 here.
  // The previous percent per student is captured FIRST so a new award
  // keeps the admin's choice.
  const classAwards: any[] = await db.scholarshipAward.findMany({
    where: { schoolId, classId, status: 'active' },
  });
  const prevPercentByStudent = new Map<string, number>();
  for (const a of classAwards) {
    if (!prevPercentByStudent.has(a.studentId)) prevPercentByStudent.set(a.studentId, a.percent);
  }
  for (const old of classAwards) {
    if (old.examId === examId && topperIds.has(old.studentId)) continue; // refreshed in place below
    const owner: any = await db.student.findUnique({ where: { id: old.studentId } });
    if (!owner || owner.classId !== classId) continue; // moved away — another class's cycle owns it
    await db.scholarshipAward.update({
      where: { id: old.id },
      data: { status: 'superseded', validUntilMonth: saveMonth },
    });
    result.superseded += 1;
    if (!topperIds.has(old.studentId)) {
      await restateScholarshipForStudent(db, schoolId, old.studentId, old.validFromMonth, 0, actorId);
    }
  }

  for (const row of toppers) {
    const student: any = await db.student.findUnique({ where: { id: row.studentId } });
    if (!student || student.schoolId !== schoolId || student.deletedAt || student.status !== 'active') {
      result.skipped_students.push({ student_id: row.studentId, reason: 'student not active' });
      continue;
    }
    if (monthlyAmount === null) {
      result.skipped_students.push({ student_id: row.studentId, reason: 'no fee structure for this class/month' });
      continue;
    }
    // The boundary pass above already superseded older awards. A
    // same-exam award that survived it is this exam's own listing:
    // refresh it in place. Otherwise create the new cycle's award,
    // keeping the percent the admin set on the previous cycle.
    const active: any[] = await db.scholarshipAward.findMany({
      where: { schoolId, studentId: student.id, status: 'active' },
    });
    const sameExam = active.find((a) => a.examId === examId);
    if (sameExam) {
      // Re-save of the same exam: refresh position/percentage, keep the
      // frozen monthly amount and the admin's percent.
      const updated: any = await db.scholarshipAward.update({
        where: { id: sameExam.id },
        data: { position: row.position ?? 0, percentage: row.percentage ?? null, amountPkr: scholarshipAmount(sameExam.monthlyAmountAtAward, sameExam.percent) },
      });
      await restateScholarshipForStudent(db, schoolId, student.id, sameExam.validFromMonth, updated.amountPkr, actorId);
      result.updated += 1;
      continue;
    }
    const percent = prevPercentByStudent.get(student.id) ?? policy.defaultPct;
    const amountPkr = scholarshipAmount(monthlyAmount, percent);
    const created: any = await db.scholarshipAward.create({
      data: {
        schoolId,
        studentId: student.id,
        classId,
        examId,
        examType: exam.type,
        groupKey: group,
        position: row.position ?? 0,
        percentage: row.percentage ?? null,
        percent,
        monthlyAmountAtAward: monthlyAmount,
        amountPkr,
        status: 'active',
        validFromMonth: saveMonth,
        validUntilMonth: null,
        createdBy: actorId ?? null,
      },
    });
    await logCreate(db, {
      schoolId,
      actorId: actorId ?? null,
      entity: 'scholarship_award',
      entityId: created.id,
      after: { student_id: student.id, exam_id: examId, position: row.position, percent, amount_pkr: amountPkr },
    });
    await restateScholarshipForStudent(db, schoolId, student.id, saveMonth, amountPkr, actorId);
    result.created += 1;
  }

  await db.auditLog.create({
    data: {
      schoolId,
      actorId: actorId ?? null,
      actorType: 'user',
      action: 'scholarship.refresh',
      entity: 'exam',
      entityId: examId,
      details: { class_id: classId, group, top_n: topN, created: result.created, updated: result.updated, superseded: result.superseded, skipped: result.skipped_students.length },
    },
  });
  return result;
}
