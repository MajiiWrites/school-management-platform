// Unit tests for the scholarships service (2026-12-04). Self-contained
// in-memory fake implementing only the delegates the service uses.
import { describe, expect, it } from 'vitest';
import type { Db } from '../../lib/db';
import {
  classGroupForName,
  confirmAward,
  createAward,
  getScholarshipPolicy,
  listAwards,
  refreshAwardsForExam,
  removeAward,
  revokeAward,
  updateAward,
} from './service';

type Row = Record<string, any>;
let seq = 0;

function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    const val = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as any;
      if ('in' in c && !c.in.includes(val)) return false;
      if ('gte' in c && !(val >= c.gte)) return false;
      if ('lte' in c && !(val <= c.lte)) return false;
      if ('gt' in c && !(val > c.gt)) return false;
      if ('lt' in c && !(val < c.lt)) return false;
      continue;
    }
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

class FakeCollection {
  rows: Row[] = [];
  findUnique({ where }: any): Row | null {
    return this.rows.find((r) => matches(r, where)) ?? null;
  }
  findFirst(args: { where?: any; orderBy?: any }): Row | null {
    const list = this.findMany(args);
    return list[0] ?? null;
  }
  findMany({ where, orderBy }: any = {}): Row[] {
    let list = this.rows.filter((r) => matches(r, where));
    if (orderBy) {
      const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
      list = [...list].sort((a, b) => {
        for (const spec of specs) {
          for (const [field, dir] of Object.entries(spec)) {
            const av = a[field];
            const bv = b[field];
            if (av === bv) continue;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            return (dir === 'desc' ? -1 : 1) * (av < bv ? -1 : 1);
          }
        }
        return 0;
      });
    }
    return list;
  }
  create({ data }: any): Row {
    const row = { id: `fake-${++seq}`, createdAt: new Date('2026-11-15T12:00:00Z'), updatedAt: new Date('2026-11-15T12:00:00Z'), ...data };
    this.rows.push(row);
    return row;
  }
  update({ where, data }: any): Row {
    const row = this.rows.find((r) => matches(r, where));
    if (!row) throw new Error('update: not found');
    Object.assign(row, data);
    return row;
  }
  delete({ where }: any): Row {
    const idx = this.rows.findIndex((r) => matches(r, where));
    if (idx < 0) throw new Error('delete: not found');
    return this.rows.splice(idx, 1)[0];
  }
}

function fakeDb(settings: Record<string, unknown> = {}): { db: Db; fake: Record<string, FakeCollection> } {
  const fake: Record<string, FakeCollection> = {
    school: new FakeCollection(),
    class: new FakeCollection(),
    student: new FakeCollection(),
    exam: new FakeCollection(),
    result: new FakeCollection(),
    feeStructure: new FakeCollection(),
    feeRecord: new FakeCollection(),
    scholarshipAward: new FakeCollection(),
    auditLog: new FakeCollection(),
    changeLog: new FakeCollection(),
  };
  fake.school.create({ data: { id: 'school-1', name: 'Demo Public School', slug: 'demo', timezone: 'Asia/Karachi', settings } });
  fake.class.create({ data: { id: 'class-4a', schoolId: 'school-1', name: '4', section: 'A' } });
  fake.class.create({ data: { id: 'class-2a', schoolId: 'school-1', name: '2', section: 'A' } });
  fake.class.create({ data: { id: 'class-8b', schoolId: 'school-1', name: '8', section: 'B' } });
  fake.feeStructure.create({ data: { id: 'fs-4a', schoolId: 'school-1', classId: 'class-4a', monthlyAmount: 2500, effectiveFrom: new Date('2026-01-01T00:00:00Z'), admissionFee: 0, siblingDiscountPct: 0 } });
  fake.feeStructure.create({ data: { id: 'fs-8b', schoolId: 'school-1', classId: 'class-8b', monthlyAmount: 4000, effectiveFrom: new Date('2026-01-01T00:00:00Z'), admissionFee: 0, siblingDiscountPct: 0 } });
  const students: Row[] = [];
  for (let i = 1; i <= 5; i++) {
    students.push(fake.student.create({ data: { id: `stu-${i}`, schoolId: 'school-1', classId: 'class-4a', rollNo: i, name: `Student ${i}`, status: 'active' } }));
  }
  for (let i = 1; i <= 4; i++) {
    fake.student.create({ data: { id: `stu8-${i}`, schoolId: 'school-1', classId: 'class-8b', rollNo: i, name: `Eight ${i}`, status: 'active' } });
  }
  return { db: fake as unknown as Db, fake };
}

function seedResults(fake: Record<string, FakeCollection>, examId: string, classId: string, pcts: number[], studentPrefix = 'stu-'): void {
  pcts.forEach((pct, i) => {
    fake.result.create({
      data: { id: `res-${examId}-${i}`, schoolId: 'school-1', examId, classId, studentId: `${studentPrefix}${i + 1}`, rollNo: i + 1, percentage: pct, position: 0, deletedAt: null },
    });
  });
  // Dense-rank positions exactly like recomputePositions.
  const rows = fake.result.rows.filter((r) => r.examId === examId && r.classId === classId);
  const sorted = [...rows].sort((a, b) => (b.percentage ?? -1) - (a.percentage ?? -1));
  let position = 0;
  let last: number | null = null;
  for (const r of sorted) {
    if (last === null || r.percentage !== last) {
      position += 1;
      last = r.percentage;
    }
    r.position = position;
  }
}

const NOW = new Date('2026-11-15T12:00:00Z');

describe('classGroupForName', () => {
  it('maps bare digit names to groups', () => {
    expect(classGroupForName('3')).toBe('3-5');
    expect(classGroupForName('5')).toBe('3-5');
    expect(classGroupForName('6')).toBe('6-10');
    expect(classGroupForName('10')).toBe('6-10');
    expect(classGroupForName(' 4 ')).toBe('3-5');
  });
  it('fails closed on anything else', () => {
    expect(classGroupForName('2')).toBeNull();
    expect(classGroupForName('11')).toBeNull();
    expect(classGroupForName('Matric')).toBeNull();
    expect(classGroupForName('Class 5')).toBeNull();
    expect(classGroupForName('')).toBeNull();
    expect(classGroupForName('Nursery')).toBeNull();
  });
});

describe('refreshAwardsForExam', () => {
  it('proposes top-3 at the per-position defaults and changes NO fee record', async () => {
    const { db, fake } = fakeDb({ scholarship_pct_1: 80, scholarship_pct_2: 60, scholarship_pct_3: 40 });
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid', 'class-4a', [95, 90, 85, 80, 70]);
    // Untouched November record for the topper: a results save alone
    // must NOT fold any scholarship into it.
    fake.feeRecord.create({ data: { id: 'fr-1', schoolId: 'school-1', studentId: 'stu-1', month: '2026-11', amountDue: 2500, amountPaid: 0, discount: 0, arrears: 0, scholarshipDiscount: 0, deletedAt: null } });

    const res = await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    expect(res.skipped).toBe(false);
    expect(res.group).toBe('3-5');
    expect(res.created).toBe(3);
    expect(res.superseded).toBe(0);
    // The active list is empty: nothing is forced at results-save time.
    expect(await listAwards(db, 'school-1', { status: 'active' })).toHaveLength(0);
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    expect(proposed.map((a) => a.student_id)).toEqual(['stu-1', 'stu-2', 'stu-3']);
    expect(proposed.map((a) => a.percent)).toEqual([80, 60, 40]);
    expect(proposed.map((a) => a.amount_pkr)).toEqual([2000, 1500, 1000]);
    expect(proposed.every((a) => a.valid_from_month === '2026-11' && a.status === 'proposed')).toBe(true);
    expect(proposed.map((a) => a.position)).toEqual([1, 2, 3]);

    const fr1 = fake.feeRecord.rows.find((r) => r.id === 'fr-1')!;
    expect(fr1.scholarshipDiscount).toBe(0);
    expect(fr1.amountDue).toBe(2500);
  });

  it('includes every student tied at the cutoff position, all proposed at the 3rd-place default', async () => {
    const { db, fake } = fakeDb({ scholarship_pct_1: 80, scholarship_pct_2: 60, scholarship_pct_3: 40 });
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid', 'class-4a', [95, 92, 90, 90, 70]); // positions 1,2,3,3,4
    const res = await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    expect(res.created).toBe(4);
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    expect(proposed.map((a) => a.position)).toEqual([1, 2, 3, 3]);
    expect(proposed.map((a) => a.percent)).toEqual([80, 60, 40, 40]);
  });

  it('skips monthly exams, ungrouped classes, and disabled policy', async () => {
    const { db, fake } = fakeDb();
    fake.exam.create({ data: { id: 'exam-mon', schoolId: 'school-1', name: 'Monthly', type: 'monthly' } });
    seedResults(fake, 'exam-mon', 'class-4a', [95, 90, 85]);
    expect((await refreshAwardsForExam(db, 'school-1', 'exam-mon', 'class-4a', 'admin-1', { now: NOW })).skipped).toBe(true);
    expect(fake.scholarshipAward.rows).toHaveLength(0);

    fake.exam.create({ data: { id: 'exam-mid2', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid2', 'class-2a', [95, 90]);
    expect((await refreshAwardsForExam(db, 'school-1', 'exam-mid2', 'class-2a', 'admin-1', { now: NOW })).skipped).toBe(true);
    expect(fake.scholarshipAward.rows).toHaveLength(0);

    const disabled = fakeDb({ scholarship_enabled: false });
    disabled.fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(disabled.fake, 'exam-mid', 'class-4a', [95, 90, 85]);
    expect((await refreshAwardsForExam(disabled.db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW })).skipped).toBe(true);
    expect(disabled.fake.scholarshipAward.rows).toHaveLength(0);
  });

  it('respects custom top-N; unset per-position defaults fall back to the single default', async () => {
    const { db, fake } = fakeDb({ scholarship_top_n_3_5: 2, scholarship_default_pct: 100 });
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid', 'class-4a', [95, 90, 85, 80]);
    const res = await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    expect(res.created).toBe(2);
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    expect(proposed.every((a) => a.percent === 100 && a.amount_pkr === 2500)).toBe(true);
    const policy = await getScholarshipPolicy(db, 'school-1');
    expect(policy.topN35).toBe(2);
    expect(policy.defaultPct).toBe(100);
    expect(policy.pct1).toBe(100);
    expect(policy.pct2).toBe(100);
    expect(policy.pct3).toBe(100);
  });

  it('uses the 6–10 group and its own top-N for class 8 (proposed, per-position default)', async () => {
    const { db, fake } = fakeDb({ scholarship_top_n_6_10: 1 });
    fake.exam.create({ data: { id: 'exam-ann', schoolId: 'school-1', name: 'Annual', type: 'annual' } });
    seedResults(fake, 'exam-ann', 'class-8b', [99, 88, 77, 66], 'stu8-');
    const res = await refreshAwardsForExam(db, 'school-1', 'exam-ann', 'class-8b', 'admin-1', { now: NOW });
    expect(res.group).toBe('6-10');
    expect(res.created).toBe(1);
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    expect(proposed[0].student_id).toBe('stu8-1');
    expect(proposed[0].amount_pkr).toBe(2000); // 50% of 4000
  });

  it('a re-save keeps the admin percent on surviving proposals, drops dropouts, and never ends the previous cycle', async () => {
    const { db, fake } = fakeDb();
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid', 'class-4a', [95, 90, 85, 80, 70]);
    await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    // Admin sets the topper's proposal to 100% before confirming.
    await updateAward(db, 'school-1', proposed[0].id, { percent: 100 }, 'admin-1');
    // Marks corrected: stu-3 drops to 5th, stu-4 enters top 3.
    for (const r of fake.result.rows) {
      if (r.studentId === 'stu-3') r.percentage = 60;
      if (r.studentId === 'stu-4') r.percentage = 88;
    }
    seedResults(fake, 'exam-mid', 'class-4a', []); // recompute positions only (no new rows)
    const again = await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    expect(again.updated).toBe(2); // stu-1, stu-2 stay
    expect(again.created).toBe(1); // stu-4 enters
    expect(again.superseded).toBe(0); // nothing active is touched
    const after = await listAwards(db, 'school-1', { status: 'proposed' });
    expect(after.map((a) => a.student_id).sort()).toEqual(['stu-1', 'stu-2', 'stu-4']);
    expect(after.find((a) => a.student_id === 'stu-1')!.percent).toBe(100); // admin choice kept
    expect(after.find((a) => a.student_id === 'stu-1')!.amount_pkr).toBe(2500);
    expect(await listAwards(db, 'school-1', { status: 'active' })).toHaveLength(0);
    expect(fake.scholarshipAward.rows.find((r) => r.studentId === 'stu-3')).toBeUndefined(); // dropout removed

    // An annual save proposes its own candidates and supersedes NOTHING:
    // the previous cycle ends only when the admin confirms.
    fake.exam.create({ data: { id: 'exam-ann', schoolId: 'school-1', name: 'Annual', type: 'annual' } });
    seedResults(fake, 'exam-ann', 'class-4a', [91, 89, 87, 86, 84]);
    const annual = await refreshAwardsForExam(db, 'school-1', 'exam-ann', 'class-4a', 'admin-1', { now: NOW });
    expect(annual.created).toBe(3);
    expect(annual.superseded).toBe(0);
    expect((await listAwards(db, 'school-1', { status: 'proposed' })).filter((a) => a.exam_id === 'exam-mid')).toHaveLength(3);
  });

  it('skips students with no fee structure, listed in skipped_students', async () => {
    const { db, fake } = fakeDb();
    fake.class.create({ data: { id: 'class-5x', schoolId: 'school-1', name: '5', section: 'X' } });
    fake.student.create({ data: { id: 'stu-x', schoolId: 'school-1', classId: 'class-5x', rollNo: 1, name: 'No Fee', status: 'active' } });
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    fake.result.create({ data: { id: 'res-x', schoolId: 'school-1', examId: 'exam-mid', classId: 'class-5x', studentId: 'stu-x', rollNo: 1, percentage: 99, position: 1, deletedAt: null } });
    const res = await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-5x', 'admin-1', { now: NOW });
    expect(res.created).toBe(0);
    expect(res.skipped_students).toHaveLength(1);
    expect(fake.scholarshipAward.rows).toHaveLength(0);
  });
});

describe('proposal confirm/discard (2026-12-04 follow-up)', () => {
  async function proposeThree(settings: Record<string, unknown> = {}) {
    const { db, fake } = fakeDb(settings);
    fake.exam.create({ data: { id: 'exam-mid', schoolId: 'school-1', name: 'Midterm', type: 'midterm' } });
    seedResults(fake, 'exam-mid', 'class-4a', [95, 90, 85, 80, 70]);
    fake.feeRecord.create({ data: { id: 'fr-1', schoolId: 'school-1', studentId: 'stu-1', month: '2026-11', amountDue: 2500, amountPaid: 0, discount: 0, arrears: 0, scholarshipDiscount: 0, deletedAt: null } });
    await refreshAwardsForExam(db, 'school-1', 'exam-mid', 'class-4a', 'admin-1', { now: NOW });
    return { db, fake };
  }

  it('confirm-only-topper: only the confirmed award affects fees', async () => {
    const { db, fake } = await proposeThree({ scholarship_pct_1: 80, scholarship_pct_2: 60, scholarship_pct_3: 40 });
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    const confirmed = await confirmAward(db, 'school-1', proposed[0].id, { percent: 90 }, 'admin-1', { now: NOW });
    expect(confirmed.status).toBe('active');
    expect(confirmed.percent).toBe(90);
    expect(confirmed.amount_pkr).toBe(2250); // 90% of 2500
    const fr1 = fake.feeRecord.rows.find((r) => r.id === 'fr-1')!;
    expect(fr1.scholarshipDiscount).toBe(2250);
    expect(fr1.amountDue).toBe(250);
    // The other two stay proposed with no fee effect.
    expect((await listAwards(db, 'school-1', { status: 'proposed' })).map((a) => a.student_id)).toEqual(['stu-2', 'stu-3']);
    await expect(confirmAward(db, 'school-1', proposed[0].id, {}, 'admin-1')).rejects.toThrow('proposed');
  });

  it('confirm-none leaves zero active awards and zero fee changes', async () => {
    const { db, fake } = await proposeThree();
    expect(await listAwards(db, 'school-1', { status: 'active' })).toHaveLength(0);
    expect((await listAwards(db, 'school-1', { status: 'proposed' }))).toHaveLength(3);
    const fr1 = fake.feeRecord.rows.find((r) => r.id === 'fr-1')!;
    expect(fr1.scholarshipDiscount).toBe(0);
    expect(fr1.amountDue).toBe(2500);
  });

  it('confirm without an override uses the proposal percent; per-student override works', async () => {
    const { db } = await proposeThree({ scholarship_pct_1: 80, scholarship_pct_2: 60, scholarship_pct_3: 40 });
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    const second = await confirmAward(db, 'school-1', proposed[1].id, { percent: 30 }, 'admin-1', { now: NOW });
    expect(second.percent).toBe(30);
    expect(second.amount_pkr).toBe(750);
    const first = await confirmAward(db, 'school-1', proposed[0].id, {}, 'admin-1', { now: NOW });
    expect(first.percent).toBe(80);
    expect(first.amount_pkr).toBe(2000);
    await expect(confirmAward(db, 'school-1', proposed[2].id, { percent: 101 }, 'admin-1')).rejects.toThrow('0 to 100');
  });

  it('discarding a proposal deletes the draft; discarding an active award revokes it', async () => {
    const { db } = await proposeThree();
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    const discarded = await removeAward(db, 'school-1', proposed[2].id, 'admin-1');
    expect((discarded as { deleted?: boolean }).deleted).toBe(true);
    expect((await listAwards(db, 'school-1', { status: 'proposed' }))).toHaveLength(2);
    // Confirm then discard: revokes, keeps the row for history.
    const confirmed = await confirmAward(db, 'school-1', proposed[0].id, {}, 'admin-1', { now: NOW });
    const revoked = await removeAward(db, 'school-1', confirmed.id, 'admin-1', { now: NOW });
    expect((revoked as { status?: string }).status).toBe('revoked');
    await expect(removeAward(db, 'school-1', confirmed.id, 'admin-1')).rejects.toThrow('active');
  });

  it('editing a proposal percent changes no fee record; editing a superseded/revoked award is rejected', async () => {
    const { db, fake } = await proposeThree();
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    const edited = await updateAward(db, 'school-1', proposed[0].id, { percent: 70 }, 'admin-1');
    expect(edited.percent).toBe(70);
    expect(edited.amount_pkr).toBe(1750);
    const fr1 = fake.feeRecord.rows.find((r) => r.id === 'fr-1')!;
    expect(fr1.scholarshipDiscount).toBe(0);
    await expect(updateAward(db, 'school-1', proposed[0].id, { valid_until_month: '2026-12' }, 'admin-1')).rejects.toThrow('valid_until_month');
    const confirmed = await confirmAward(db, 'school-1', proposed[0].id, {}, 'admin-1', { now: NOW });
    const revoked = await revokeAward(db, 'school-1', confirmed.id, 'admin-1', { now: NOW });
    expect(revoked.status).toBe('revoked');
    await expect(updateAward(db, 'school-1', confirmed.id, { percent: 10 }, 'admin-1')).rejects.toThrow('revoked');
  });

  it('confirming supersedes the previous active award and restates from the new percent', async () => {
    const { db, fake } = await proposeThree();
    const manual = await createAward(db, 'school-1', { student_id: 'stu-1', percent: 25 }, 'admin-1', { now: NOW });
    expect(manual.status).toBe('active');
    const proposed = await listAwards(db, 'school-1', { status: 'proposed' });
    const confirmed = await confirmAward(db, 'school-1', proposed[0].id, {}, 'admin-1', { now: NOW });
    expect(confirmed.percent).toBe(50); // proposal default
    const old = fake.scholarshipAward.rows.find((r) => r.id === manual.id)!;
    expect(old.status).toBe('superseded');
    expect(old.supersededById).toBe(confirmed.id);
    const fr1 = fake.feeRecord.rows.find((r) => r.id === 'fr-1')!;
    expect(fr1.scholarshipDiscount).toBe(1250);
    expect(fr1.amountDue).toBe(1250);
  });

  it('per-position policy defaults are read from settings, falling back to the single default', async () => {
    const { db } = fakeDb({ scholarship_default_pct: 30, scholarship_pct_2: 70 });
    const policy = await getScholarshipPolicy(db, 'school-1');
    expect(policy.defaultPct).toBe(30);
    expect(policy.pct1).toBe(30);
    expect(policy.pct2).toBe(70);
    expect(policy.pct3).toBe(30);
  });
});

describe('manual awards', () => {
  it('creates, edits the percent with restatement, and revokes', async () => {
    const { db, fake } = fakeDb();
    const created = await createAward(db, 'school-1', { student_id: 'stu-1', percent: 25 }, 'admin-1', { now: NOW });
    expect(created.amount_pkr).toBe(625); // 25% of 2500
    expect(created.exam_type).toBe('manual');
    expect(created.group).toBe('3-5');
    fake.feeRecord.create({ data: { id: 'fr-9', schoolId: 'school-1', studentId: 'stu-1', month: '2026-12', amountDue: 2500, amountPaid: 0, discount: 0, arrears: 0, scholarshipDiscount: 0, deletedAt: null } });
    // Restatement runs at creation for records from validFromMonth — the
    // December record predates creation, so edit to restate it.
    const edited = await updateAward(db, 'school-1', created.id, { percent: 50 }, 'admin-1');
    expect(edited.amount_pkr).toBe(1250);
    const fr = fake.feeRecord.rows.find((r) => r.id === 'fr-9')!;
    expect(fr.scholarshipDiscount).toBe(1250);
    expect(fr.amountDue).toBe(1250);
    const revoked = await revokeAward(db, 'school-1', created.id, 'admin-1', { now: NOW });
    expect(revoked.status).toBe('revoked');
    expect(fr.scholarshipDiscount).toBe(0);
    expect(fr.amountDue).toBe(2500);
    await expect(revokeAward(db, 'school-1', created.id, 'admin-1', { now: NOW })).rejects.toThrow('active');
  });

  it('rejects bad percents and ungrouped classes', async () => {
    const { db, fake } = fakeDb();
    await expect(createAward(db, 'school-1', { student_id: 'stu-1', percent: 101 }, 'admin-1')).rejects.toThrow('0 to 100');
    fake.student.create({ data: { id: 'stu-young', schoolId: 'school-1', classId: 'class-2a', rollNo: 9, name: 'Young', status: 'active' } });
    await expect(createAward(db, 'school-1', { student_id: 'stu-young', percent: 50 }, 'admin-1')).rejects.toThrow('not in classes 3');
    await expect(createAward(db, 'school-1', { student_id: 'missing', percent: 50 }, 'admin-1')).rejects.toThrow('Student not found');
  });

  it('creating a second award supersedes the first (one active per student)', async () => {
    const { db } = fakeDb();
    const first = await createAward(db, 'school-1', { student_id: 'stu-1', percent: 25 }, 'admin-1', { now: NOW });
    const second = await createAward(db, 'school-1', { student_id: 'stu-1', percent: 75 }, 'admin-1', { now: NOW });
    const all = await listAwards(db, 'school-1', {});
    expect(all).toHaveLength(2);
    expect(all.find((a) => a.id === first.id)!.status).toBe('superseded');
    expect(all.find((a) => a.id === second.id)!.status).toBe('active');
    expect(all.find((a) => a.id === second.id)!.amount_pkr).toBe(1875);
  });
});
