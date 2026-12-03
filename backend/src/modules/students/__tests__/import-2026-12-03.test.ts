/**
 * CSV import fixes (2026-12-03): BOM strip, spec-header aliases,
 * headerless files, strict roll validation, exact-duplicate override,
 * and P2002-safe import. No DB, no network: minimal fake Db driving
 * the real service functions.
 */
import { describe, it, expect } from 'vitest';
import {
  parseCsvText,
  rowsToImportRows,
  previewImport,
  importStudents,
} from '../service';
import { encryptPhone, sha256Hex } from '../../../lib/crypto';

const SCHOOL = 'school-1';
const CLASS = 'class-1';
const PHONE = '+923012345678';

function existingStudent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'stu-existing',
    schoolId: SCHOOL,
    classId: CLASS,
    rollNo: 1,
    name: 'Ghaus Bux',
    parentName: 'ABC',
    parentPhoneHash: sha256Hex(PHONE),
    admissionNo: null,
    deletedAt: null,
    ...overrides,
  };
}

function fakeDb(existing: Record<string, unknown>[] = [], opts: { p2002Roll?: number } = {}) {
  const created: Record<string, unknown>[] = [];
  const db: any = {
    class: {
      findFirst: async ({ where }: any) =>
        where.id === CLASS && where.schoolId === SCHOOL ? { id: CLASS, schoolId: SCHOOL, deletedAt: null } : null,
    },
    student: {
      findMany: async ({ where }: any) =>
        existing.filter((s) => s.schoolId === where.schoolId && (where.deletedAt === null ? s.deletedAt === null : true)),
      create: async ({ data }: any) => {
        if (opts.p2002Roll !== undefined && data.rollNo === opts.p2002Roll) {
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
            meta: { target: ['school_id', 'class_id', 'roll_no'] },
          });
        }
        const row = { id: `stu-new-${created.length + 1}`, ...data, deletedAt: null };
        created.push(row);
        return row;
      },
    },
    auditLog: { create: async () => ({}) },
    changeLog: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
  };
  return { db, created };
}

describe('parseCsvText + rowsToImportRows (2026-12-03)', () => {
  it('strips a UTF-8 BOM so the first header is "name"', () => {
    const grid = parseCsvText('﻿Name,Parent Name,Roll,Phone\nGhaus Bux,ABC,1,03012345678');
    const rows = rowsToImportRows(grid);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Ghaus Bux');
    expect(rows[0].roll_no).toBe(1);
    expect(rows[0].parent_phone).toBe('03012345678');
  });

  it('reads the spec template headers (Roll/Phone aliases, Class/Section ignored)', () => {
    const grid = parseCsvText('Name,Parent Name,Roll,Phone,Class,Section\nLala,DEF,3,03087654321,1,A');
    const rows = rowsToImportRows(grid);
    expect(rows).toHaveLength(1);
    expect(rows[0].roll_no).toBe(3);
    expect(rows[0].parent_phone).toBe('03087654321');
    expect(rows[0].parent_name).toBe('DEF');
  });

  it('does not lose row 1 of a headerless file (positional mapping)', () => {
    const rows = rowsToImportRows([
      ['Ghaus Bux', 'ABC', '1', '03012345678'],
      ['Lala', 'DEF', '2', '03087654321'],
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe('Ghaus Bux');
    expect(rows[0].roll_no).toBe(1);
    expect(rows[1].name).toBe('Lala');
    expect(rows[1].parent_phone).toBe('03087654321');
  });

  it('keeps the 13 stored column names working', () => {
    const grid = parseCsvText('name,parent_name,roll_no,parent_phone,father_name\nAhmed Raza,Ali,5,03213456789,Ali');
    const rows = rowsToImportRows(grid);
    expect(rows[0].roll_no).toBe(5);
    expect(rows[0].father_name).toBe('Ali');
  });

  it('carries non-numeric/zero/negative rolls as roll_raw instead of truncating or nulling', () => {
    const grid = parseCsvText('name,roll_no\nA,12abc\nB,0\nC,-3\nD,');
    const rows = rowsToImportRows(grid);
    expect(rows[0].roll_no).toBeNull();
    expect(rows[0].roll_raw).toBe('12abc');
    expect(rows[1].roll_raw).toBe('0');
    expect(rows[2].roll_raw).toBe('-3');
    expect(rows[3].roll_no).toBeNull();
    expect(rows[3].roll_raw).toBeNull();
  });
});

describe('previewImport roll validation + duplicate override (2026-12-03)', () => {
  it('rejects invalid rolls with a visible reason', async () => {
    const { db } = fakeDb([]);
    const preview = await previewImport(db, SCHOOL, CLASS, [
      { name: 'A', roll_no: null, roll_raw: '12abc' },
      { name: 'B', roll_no: null, roll_raw: '0' },
      { name: 'C', roll_no: 2 },
    ]);
    expect(preview.valid).toBe(1);
    expect(preview.invalid_rows).toHaveLength(2);
    expect(preview.invalid_rows[0].reason).toContain('Invalid roll number');
  });

  it('flags an exact duplicate, then imports it with the override', async () => {
    const { db } = fakeDb([existingStudent()]);
    const triple = { name: 'Ghaus Bux', parent_name: 'ABC', parent_phone: '03012345678' };
    const flagged = await previewImport(db, SCHOOL, CLASS, [triple]);
    expect(flagged.duplicates_flagged).toBe(1);
    expect(flagged.valid).toBe(0);
    expect(flagged.duplicates_overridden).toBe(0);

    const overridden = await previewImport(db, SCHOOL, CLASS, [triple], { allowExactDuplicate: true });
    expect(overridden.duplicates_flagged).toBe(0);
    expect(overridden.duplicates_overridden).toBe(1);
    expect(overridden.valid).toBe(1);
    expect(overridden.preview[0].status).toBe('ok');
  });

  it('does not flag the same name with a different parent as a duplicate', async () => {
    const { db } = fakeDb([existingStudent()]);
    const preview = await previewImport(db, SCHOOL, CLASS, [
      { name: 'Ghaus Bux', parent_name: 'XYZ', parent_phone: '03012345678' },
    ]);
    expect(preview.valid).toBe(1);
    expect(preview.duplicates_flagged).toBe(0);
  });
});

describe('importStudents P2002 safety (2026-12-03)', () => {
  it('records a Recycle-Bin-hint invalid row and continues instead of 500ing mid-batch', async () => {
    const { db, created } = fakeDb([], { p2002Roll: 5 });
    const result = await importStudents(db, SCHOOL, CLASS, [
      { name: 'First', roll_no: 1 },
      { name: 'Colliding', roll_no: 5 },
      { name: 'Third', roll_no: 2 },
    ]);
    expect(result.imported).toBe(2);
    expect(created.map((c) => c.name)).toEqual(['First', 'Third']);
    expect(result.invalid_rows).toHaveLength(1);
    expect(result.invalid_rows[0].row).toBe(3);
    expect(result.invalid_rows[0].reason).toContain('Recycle Bin');
  });

  it('imports an overridden duplicate end to end', async () => {
    const { db, created } = fakeDb([existingStudent()]);
    const result = await importStudents(
      db,
      SCHOOL,
      CLASS,
      [{ name: 'Ghaus Bux', parent_name: 'ABC', parent_phone: '03012345678' }],
      'admin-1',
      { allowExactDuplicate: true },
    );
    expect(result.imported).toBe(1);
    expect(result.duplicates_overridden).toBe(1);
    expect(created).toHaveLength(1);
    expect(encryptPhone).toBeDefined();
  });
});
