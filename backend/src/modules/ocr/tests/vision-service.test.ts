// Vision-branch tests for OcrService (HOLD H3 prep): the `runVision`
// opt replaces the Tesseract pipeline; provider errors fail the upload,
// malformed model output and garbage reads produce the UNREADABLE gate
// outcome (status 'review', zero rows) — never a silent save, never a
// crash. Uses the same fake-OcrDb pattern as service.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { OcrService, type OcrDb, type UploadRecord } from '../service.js';
import { hashPhone } from '../phone.js';
import { VISION_UNREADABLE_MESSAGE } from '../vision.js';

process.env.PHONE_ENC_KEY = randomBytes(32).toString('base64');

function makeFakeDb(opts: {
  classStudents?: { name: string; roll_no?: number | null; parent_phone_hash?: string | null; parent_name?: string | null }[];
  schoolStudents?: { name: string; roll_no?: number | null; parent_phone_hash?: string | null; parent_name?: string | null }[];
} = {}) {
  const uploads = new Map<string, UploadRecord>();
  const created: unknown[] = [];
  let seq = 0;
  const db: OcrDb = {
    async getClass() {
      return { id: 'class-1' };
    },
    async listStudents() {
      return (opts.classStudents ?? []).map((s) => ({ ...s }));
    },
    async listSchoolStudents() {
      return (opts.schoolStudents ?? opts.classStudents ?? []).map((s) => ({ ...s }));
    },
    async createUpload(data) {
      const id = `upload-${++seq}`;
      uploads.set(id, { id, school_id: data.school_id, class_id: data.class_id, file_path: data.file_path, status: 'processing', raw_text: null });
      return { id };
    },
    async getUpload(schoolId, uploadId) {
      const u = uploads.get(uploadId) ?? null;
      return u && u.school_id === schoolId ? u : null;
    },
    async updateUpload(schoolId, uploadId, data) {
      const u = uploads.get(uploadId);
      if (u && u.school_id === schoolId) uploads.set(uploadId, { ...u, ...data });
    },
    async createStudents(_s, _c, rows) {
      created.push(...rows);
      return { created: rows.length };
    },
    async getUploadFile(schoolId, uploadId) {
      const u = uploads.get(uploadId) ?? null;
      return u && u.school_id === schoolId ? { file_path: u.file_path } : null;
    },
    async createAuditLog() {},
  };
  return { db, uploads, created };
}

const SEVEN_ROWS = {
  rows: [
    { name: 'Ghaus Bux', parent_name: 'ABC', phone: '03012345678', confidence: 0.95 },
    { name: 'Lala', parent_name: 'DEF', phone: '03087654321', confidence: 0.9 },
    { name: 'Raza', parent_name: 'Ali', phone: '03213456789', confidence: 0.88 },
    { name: 'Faheem', parent_name: 'Khan', phone: '0311123414', confidence: 0.6 },
    { name: 'Ali Hassan', parent_name: 'Ahmed', phone: '03193123456', confidence: 0.93 },
    { name: 'Ahmed', parent_name: 'Iftikhar', phone: '03423456789', confidence: 0.91 },
    { name: 'Raza', parent_name: 'Janib Ali', phone: '03333234335', confidence: 0.85 },
  ],
};

function visionService(db: OcrDb, runVision: (p: string) => Promise<unknown>, cleanupFlag?: { called: boolean }) {
  return new OcrService(db, {
    inspectImage: async () => [],
    prepareVisionImage: async (p) => ({
      path: `${p}.vision.jpg`,
      applied: ['vision-jpeg'],
      skipped: false,
      cleanup: async () => {
        if (cleanupFlag) cleanupFlag.called = true;
      },
    }),
    runVision,
  });
}

test('vision branch: good model response stores 7 review rows and cleans up', async () => {
  const { db, uploads, created } = makeFakeDb();
  const cleanupFlag = { called: false };
  const svc = visionService(db, async () => SEVEN_ROWS, cleanupFlag);
  const res = await svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png');
  assert.equal(res.engine, 'vision');
  assert.equal(res.rows.length, 7);
  assert.equal(res.rows[0].name, 'Ghaus Bux');
  assert.equal(res.rows[3].parent_phone, null); // Faheem: 10 digits, never padded
  assert.equal(res.gate, undefined);
  assert.equal(uploads.get(res.upload_id)?.status, 'review');
  assert.equal(created.length, 0); // nothing saved before Confirm
  assert.equal(cleanupFlag.called, true);
  const stored = JSON.parse((uploads.get(res.upload_id) as unknown as { result_json: string }).result_json);
  assert.equal(stored.engine, 'vision');
  assert.equal('gate' in stored, false);
});

test('vision branch: garbage model output produces the unreadable gate, not a table', async () => {
  const { db, uploads } = makeFakeDb();
  const svc = visionService(db, async () => ({
    rows: [
      { name: '##', confidence: 0.4 },
      { name: 'ee', confidence: 0.3 },
      { name: 'SEG', confidence: 0.3 },
    ],
  }));
  const res = await svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png');
  assert.equal(res.gate, 'unreadable');
  assert.deepEqual(res.rows, []);
  assert.ok(res.warnings.includes(VISION_UNREADABLE_MESSAGE));
  assert.equal(uploads.get(res.upload_id)?.status, 'review');
  const stored = JSON.parse((uploads.get(res.upload_id) as unknown as { result_json: string }).result_json);
  assert.equal(stored.gate, 'unreadable');
  assert.deepEqual(stored.rows, []);
});

test('vision branch: malformed model output is a gate outcome, not a failure', async () => {
  const { db, uploads } = makeFakeDb();
  const svc = visionService(db, async () => 'this is not json');
  const res = await svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png');
  assert.equal(res.gate, 'unreadable');
  assert.equal(uploads.get(res.upload_id)?.status, 'review');
});

test('vision branch: provider/transport errors fail the upload (photo is not blamed)', async () => {
  const { db, uploads } = makeFakeDb();
  const svc = visionService(db, async () => {
    throw new Error('provider timeout');
  });
  await assert.rejects(() => svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png'), /provider timeout/);
  assert.equal(uploads.get('upload-1')?.status, 'failed');
});

test('vision branch: school-wide triple flags at parse and skips at confirm', async () => {
  const triple = { name: 'Ghaus Bux', roll_no: 1, parent_name: 'ABC', parent_phone_hash: hashPhone('+923012345678') };
  const { db, created } = makeFakeDb({ classStudents: [], schoolStudents: [triple] });
  const svc = visionService(db, async () => SEVEN_ROWS);
  const res = await svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png');
  assert.equal(res.rows[0].duplicate, true);
  const confirm = await svc.confirmRows('school-1', 'class-1', res.upload_id, 'admin-1', res.rows as never);
  assert.equal(confirm.saved, 6);
  assert.equal(created.length, 6);
  assert.equal(confirm.skipped_duplicates, 1);
});

test('vision branch is unreachable without an injected runVision (Tesseract path unchanged)', async () => {
  const { db } = makeFakeDb();
  const svc = new OcrService(db, {
    runOcr: async () => ({ raw_text: '1. Ahmed Raza 0301-2345678', engine: 'tesseract', warnings: [] }),
  });
  const res = await svc.uploadAndParse('school-1', 'class-1', 'admin-1', '/tmp/list.png');
  assert.equal(res.engine, 'tesseract');
  assert.equal(res.rows.length, 1);
});
