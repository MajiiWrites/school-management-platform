/**
 * Result-sheet vision branch (2026-12-04): service-level tests with a
 * minimal in-memory fake Db. Covers: vision rows stored + review
 * returns them intact (never re-parsed), the unreadable gate outcome,
 * malformed model output, provider failure -> 'failed', the Tesseract
 * fallback unchanged, and the no-opts default path (the clerk-queue
 * applier's call shape) with a stubbed provider.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as resultsSvc from '../service';
import { VISION_UNREADABLE_MESSAGE, VISION_API_KEY_ENV } from '../../ocr/vision';
import { VISION_GATE_RETRY_WARNING } from '../../ocr/resultVision';

process.env.PHONE_ENC_KEY = process.env.PHONE_ENC_KEY ?? crypto.randomBytes(32).toString('base64');

type Row = Record<string, any>;

function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    const val = row[key];
    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('equals' in cond) {
        if (val !== (cond as any).equals) return false;
        continue;
      }
      if (!matches(val ?? {}, cond)) return false;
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

function makeFakeDb() {
  const tables: Record<string, Row[]> = {};
  const delegate = (name: string) => ({
    findFirst: async ({ where }: any) => (tables[name] ?? []).find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: any) => (tables[name] ?? []).filter((r) => matches(r, where)),
    create: async ({ data }: any) => {
      const row = { id: randomUUID(), createdAt: new Date(), ...data };
      (tables[name] ??= []).push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const row = (tables[name] ?? []).find((r) => matches(r, where));
      if (!row) throw new Error(`no ${name} row matches update`);
      Object.assign(row, data);
      return row;
    },
    updateMany: async () => ({ count: 0 }),
    createMany: async () => ({ count: 0 }),
    delete: async ({ where }: any) => {
      const idx = (tables[name] ?? []).findIndex((r) => matches(r, where));
      if (idx === -1) throw new Error('not found');
      return tables[name]!.splice(idx, 1)[0];
    },
    deleteMany: async () => ({ count: 0 }),
    upsert: async ({ where, create, update }: any) => {
      const found = (tables[name] ?? []).find((r) => matches(r, where));
      if (found) return Object.assign(found, update);
      const row = { id: randomUUID(), createdAt: new Date(), ...create };
      (tables[name] ??= []).push(row);
      return row;
    },
    count: async ({ where }: any) => (tables[name] ?? []).filter((r) => matches(r, where)).length,
  });
  const db: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === '$transaction') return async (fn: (tx: any) => Promise<any>) => fn(db);
        if (prop === 'then') return undefined;
        return delegate(prop);
      },
    },
  );
  return { db, tables };
}

const SCHOOL = 'school-vision';
const ADMIN = 'admin-1';

function seedClass(db: any) {
  return db.class.create({
    data: { id: 'class-5', schoolId: SCHOOL, name: '5', section: 'Khan', deletedAt: null },
  });
}

async function seedStudents(db: any) {
  await db.student.create({
    data: { id: 'stu-fatima', schoolId: SCHOOL, classId: 'class-5', rollNo: 6, name: 'Fatima Zahra', deletedAt: null },
  });
  await db.student.create({
    data: { id: 'stu-bilal', schoolId: SCHOOL, classId: 'class-5', rollNo: 1, name: 'Bilal Ahmed', deletedAt: null },
  });
}

const MODEL_RESPONSE = {
  headings: ['Roll No', 'Student Name', 'Father Name', 'Obtained Marks', 'Total Marks', 'Percentage', 'Grade', 'Position'],
  rows: [
    { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', obtained_marks: 432, total_marks: 500, percentage: 86.4, grade: 'A', position: 3, confidence: 0.95 },
    { roll_no: 6, student_name: 'Fatima Zahra', father_name: 'Zahid Hussain', obtained_marks: 478, total_marks: 500, percentage: 95.6, grade: 'A+', position: 1, confidence: 0.95 },
  ],
};

const stubPrep = async (filePath: string) => ({ path: filePath, applied: [], skipped: true, cleanup: async () => {} });

describe('result-sheet vision branch', () => {
  let savedKey: string | undefined;
  let savedFetch: typeof fetch;
  beforeEach(() => {
    savedKey = process.env[VISION_API_KEY_ENV];
    savedFetch = globalThis.fetch;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env[VISION_API_KEY_ENV];
    else process.env[VISION_API_KEY_ENV] = savedKey;
    globalThis.fetch = savedFetch;
    vi.restoreAllMocks();
  });

  it('vision rows are stored and review returns them intact (never re-parsed)', async () => {
    const { db, tables } = makeFakeDb();
    await seedClass(db);
    await seedStudents(db);
    const runVision = vi.fn(async () => MODEL_RESPONSE);
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', exam_type: 'midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(runVision).toHaveBeenCalledTimes(1);
    expect(up.engine).toBe('vision');
    expect(up.rows).toHaveLength(2);
    expect(up.rows[0]?.student_name).toBe('Bilal Ahmed');
    expect(up.headings[0]).toBe('Roll No');
    expect(up.warnings).toEqual([]);
    // Stored JSON on the sheet record.
    const sheetRow = (tables.resultSheet ?? [])[0]!;
    expect(sheetRow.status).toBe('review');
    expect((sheetRow.rowsJson as any).engine).toBe('vision');
    expect((sheetRow.rowsJson as any).rows).toHaveLength(2);
    // Review returns the STORED rows even though rawText is model JSON
    // that the Tesseract parser would mangle into junk rows.
    const review = await resultsSvc.getSheetForReview(db, SCHOOL, up.result_sheet_id);
    expect(review.engine).toBe('vision');
    const reviewRows = review.rows as any[];
    expect(reviewRows).toHaveLength(2);
    expect(reviewRows[0]?.student_name).toBe('Bilal Ahmed');
    expect(reviewRows[0]?.percentage).toBe(86.4);
    expect(reviewRows[0]?.link_preview?.studentId).toBe('stu-bilal');
    expect(reviewRows[0]?.link_preview?.method).toBe('roll');
    expect(reviewRows[1]?.link_preview?.studentId).toBe('stu-fatima');
    expect(review.gate).toBeUndefined();
  });

  it('gate fires: title-only read becomes the unreadable outcome, nothing saved', async () => {
    const { db } = makeFakeDb();
    await seedClass(db);
    const runVision = vi.fn(async () => ({
      headings: ['Result Sheet'],
      rows: [
        { student_name: 'Result Sheet' },
        { student_name: 'Monthly Test December 2026' },
      ],
    }));
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(up.engine).toBe('vision');
    expect(up.rows).toEqual([]);
    expect(up.warnings).toContain(VISION_UNREADABLE_MESSAGE);
    const review = await resultsSvc.getSheetForReview(db, SCHOOL, up.result_sheet_id);
    expect(review.gate).toBe('unreadable');
    expect(review.rows).toEqual([]);
    expect((review.warnings as string[])).toContain(VISION_UNREADABLE_MESSAGE);
    expect(review.status).toBe('review');
  });

  it('malformed model output becomes the unreadable outcome, not failed', async () => {
    const { db, tables } = makeFakeDb();
    await seedClass(db);
    const runVision = vi.fn(async () => 'not json at all');
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(up.rows).toEqual([]);
    expect(up.warnings).toContain(VISION_UNREADABLE_MESSAGE);
    expect((tables.resultSheet ?? [])[0]?.status).toBe('review');
  });

  it('provider failure marks the sheet failed and propagates', async () => {
    const { db, tables } = makeFakeDb();
    await seedClass(db);
    const { VisionProviderError } = await import('../../ocr/vision');
    const runVision = vi.fn(async () => {
      throw new VisionProviderError('Vision provider returned HTTP 503: high demand.');
    });
    await expect(
      resultsSvc.uploadResultSheet(
        db,
        SCHOOL,
        'class-5',
        { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
        ADMIN,
        { runVision, prepareVisionImage: stubPrep },
      ),
    ).rejects.toThrow('HTTP 503');
    expect((tables.resultSheet ?? [])[0]?.status).toBe('failed');
  });

  it('Tesseract fallback unchanged: stub runOcr path stores no rowsJson, review re-parses', async () => {
    const { db, tables } = makeFakeDb();
    await seedClass(db);
    const rawText = [
      'Roll No    Student Name    Father Name    Obtained Marks    Total Marks',
      '1    Bilal Ahmed    Muhammad Ahmed    432    500',
      '2    Sana Tariq    Tariq Mehmood    389    500',
    ].join('\n');
    const runOcr = vi.fn(async () => ({ raw_text: rawText, engine: 'tesseract', warnings: [] as string[] }));
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runOcr },
    );
    expect(up.engine).toBe('tesseract');
    expect(up.rows).toHaveLength(2);
    expect(up.rows[0]?.student_name).toBe('Bilal Ahmed');
    expect((tables.resultSheet ?? [])[0]?.rowsJson).toBeUndefined();
    const review = await resultsSvc.getSheetForReview(db, SCHOOL, up.result_sheet_id);
    expect(review.engine).toBeUndefined();
    expect(review.gate).toBeUndefined();
    expect((review.rows as any[])).toHaveLength(2);
  });

  it('no-opts default path (clerk-queue call shape): key set + stubbed fetch takes vision', async () => {
    const { db } = makeFakeDb();
    await seedClass(db);
    process.env[VISION_API_KEY_ENV] = 'test-only-fake-key';
    const calls: Array<{ url: string; init: any }> = [];
    globalThis.fetch = (async (url: string, init?: any) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(MODEL_RESPONSE) }] } }] }),
      } as unknown as Response;
    }) as typeof fetch;
    const file = join(tmpdir(), `smp-result-default-${randomUUID()}.png`);
    await writeFile(file, crypto.randomBytes(64));
    try {
      // No opts at all — exactly how the approval-queue applier calls it.
      const up = await resultsSvc.uploadResultSheet(db, SCHOOL, 'class-5', {
        exam_name: 'Midterm',
        file_path: file,
      }, ADMIN);
      expect(calls).toHaveLength(1);
      expect(up.engine).toBe('vision');
      expect(up.rows).toHaveLength(2);
      expect(up.rows[1]?.student_name).toBe('Fatima Zahra');
    } finally {
      await unlink(file);
    }
  });

  it('no key + no opts: Tesseract stub path, vision never attempted', async () => {
    const { db } = makeFakeDb();
    await seedClass(db);
    delete process.env[VISION_API_KEY_ENV];
    const runOcr = vi.fn(async () => ({
      raw_text: 'Roll No    Student Name\n1    Bilal Ahmed',
      engine: 'tesseract',
      warnings: [] as string[],
    }));
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runOcr },
    );
    expect(runOcr).toHaveBeenCalledTimes(1);
    expect(up.engine).toBe('tesseract');
  });

  it('defect shape gates unreadable: rows with roll/total but no marks (one gate retry, then unreadable)', async () => {
    const { db } = makeFakeDb();
    await seedClass(db);
    const runVision = vi.fn(async () => ({
      headings: ['Roll No', 'Student Name', 'Father Name', 'English', 'Maths', 'Science', 'Total'],
      rows: [
        { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', total_marks: 300 },
        { roll_no: 2, student_name: 'Sana Tariq', father_name: 'Tariq Mehmood', total_marks: 300 },
      ],
    }));
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(runVision).toHaveBeenCalledTimes(2);
    expect(up.engine).toBe('vision');
    expect(up.rows).toEqual([]);
    expect(up.warnings).toContain(VISION_UNREADABLE_MESSAGE);
    expect(up.warnings).toContain(VISION_GATE_RETRY_WARNING);
    const review = await resultsSvc.getSheetForReview(db, SCHOOL, up.result_sheet_id);
    expect(review.gate).toBe('unreadable');
    expect(review.rows).toEqual([]);
  });

  it('gate retry through the service: gated read then good read saves the good rows + marker', async () => {
    const { db, tables } = makeFakeDb();
    await seedClass(db);
    await seedStudents(db);
    const gated = {
      headings: ['Roll No', 'Student Name', 'English', 'Total'],
      rows: [{ roll_no: 1, student_name: 'Bilal Ahmed', total_marks: 300 }],
    };
    const runVision = vi.fn().mockResolvedValueOnce(gated).mockResolvedValueOnce(MODEL_RESPONSE);
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(runVision).toHaveBeenCalledTimes(2);
    expect(up.rows).toHaveLength(2);
    expect(up.warnings).toContain(VISION_GATE_RETRY_WARNING);
    const sheetRow = (tables.resultSheet ?? [])[0]!;
    expect((sheetRow.rowsJson as any).warnings).toContain(VISION_GATE_RETRY_WARNING);
    const review = await resultsSvc.getSheetForReview(db, SCHOOL, up.result_sheet_id);
    expect(review.gate).toBeUndefined();
    expect((review.rows as any[])).toHaveLength(2);
  });

  it('subject ARRAY reply populates subject_marks + derived obtained, no retry needed', async () => {
    const { db } = makeFakeDb();
    await seedClass(db);
    const runVision = vi.fn(async () => ({
      headings: ['Roll No', 'Student Name', 'English', 'Maths', 'Total'],
      rows: [
        {
          roll_no: 1,
          student_name: 'Bilal Ahmed',
          subject_marks: [
            { subject: 'English', marks: 80 },
            { subject: 'Maths', marks: 90 },
          ],
          total_marks: 200,
        },
      ],
    }));
    const up = await resultsSvc.uploadResultSheet(
      db,
      SCHOOL,
      'class-5',
      { exam_name: 'Midterm', file_path: '/tmp/sheet.png' },
      ADMIN,
      { runVision, prepareVisionImage: stubPrep },
    );
    expect(runVision).toHaveBeenCalledTimes(1);
    expect(up.rows).toHaveLength(1);
    expect(up.rows[0]?.subject_marks).toEqual({ English: 80, Maths: 90 });
    expect(up.rows[0]?.obtained_marks).toBe(170);
    expect(up.rows[0]?.percentage).toBe(85);
  });
});
