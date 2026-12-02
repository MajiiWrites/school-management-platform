/**
 * Exact-triple duplicate rule (2026-12-03, Majid's order): the same name
 * alone NEVER blocks enrolment — in the same class, in another class,
 * however many times. Only name + parent name + parent number ALL
 * matching an already-enrolled student blocks the save (409
 * EXACT_DUPLICATE), unless the admin confirms "add anyway".
 */
import { describe, it, expect } from 'vitest';
import { createStudent, checkExactDuplicate } from '../service';
import { sha256Hex } from '../../../lib/crypto';

const SCHOOL = 'school-1';
const CLASS_A = 'class-5a';
const CLASS_B = 'class-matric';

function fakeDb(existing: any[]) {
  const created: any[] = [];
  const db: any = {
    class: { findFirst: async () => ({ id: CLASS_A }) },
    student: {
      findMany: async () => existing,
      findFirst: async () => null,
      create: async ({ data }: any) => {
        const rec = { id: `stu-${created.length + 1}`, ...data, createdAt: new Date(), updatedAt: new Date() };
        created.push(rec);
        return rec;
      },
    },
    changeLog: { create: async () => ({}) },
    auditLog: { create: async () => ({}) },
    __created: created,
  };
  return db;
}

const LAIBA = {
  id: 'stu-laiba-1',
  name: 'Laiba Khan',
  parentName: 'Imran Khan',
  parentPhoneHash: sha256Hex('+923001234501'),
  classId: CLASS_A,
  rollNo: 1,
};

describe('exact-triple duplicate rule', () => {
  it('allows the same name in the same class with a different parent number', async () => {
    const db = fakeDb([LAIBA]);
    const saved = await createStudent(db, SCHOOL, CLASS_A, {
      name: 'Laiba Khan',
      roll_no: 2,
      parent_name: 'Imran Khan',
      parent_phone: '0301-9998887',
    });
    expect(saved.name).toBe('Laiba Khan');
    expect(db.__created).toHaveLength(1);
  });

  it('allows the same name in another class (Class 5 vs Class Matric case)', async () => {
    const db = fakeDb([LAIBA]);
    const saved = await createStudent(db, SCHOOL, CLASS_B, {
      name: 'Laiba Khan',
      roll_no: 1,
      parent_name: 'Ahmed Khan',
      parent_phone: '0301-9998887',
    });
    expect(saved.name).toBe('Laiba Khan');
    expect(db.__created).toHaveLength(1);
  });

  it('rejects the exact triple with EXACT_DUPLICATE', async () => {
    const db = fakeDb([LAIBA]);
    await expect(
      createStudent(db, SCHOOL, CLASS_A, {
        name: 'Laiba Khan',
        roll_no: 5,
        parent_name: 'Imran Khan',
        parent_phone: '03001234501',
      }),
    ).rejects.toMatchObject({ code: 'EXACT_DUPLICATE' } as any);
    expect(db.__created).toHaveLength(0);
  });

  it('allows the exact triple when the admin confirms (allow_exact_duplicate)', async () => {
    const db = fakeDb([LAIBA]);
    const saved = await createStudent(db, SCHOOL, CLASS_A, {
      name: 'Laiba Khan',
      roll_no: 5,
      parent_name: 'Imran Khan',
      parent_phone: '03001234501',
      allow_exact_duplicate: true,
    });
    expect(saved.name).toBe('Laiba Khan');
    expect(db.__created).toHaveLength(1);
  });

  it('checkExactDuplicate finds the triple and ignores a name-only match', async () => {
    const db = fakeDb([LAIBA]);
    const hit = await checkExactDuplicate(db, SCHOOL, {
      name: 'Laiba Khan',
      parent_name: 'Imran Khan',
      parent_phone: '03001234501',
    });
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0].name).toBe('Laiba Khan');
    const miss = await checkExactDuplicate(db, SCHOOL, {
      name: 'Laiba Khan',
      parent_name: 'Imran Khan',
      parent_phone: '0301-9998887',
    });
    expect(miss.matches).toHaveLength(0);
  });
});
