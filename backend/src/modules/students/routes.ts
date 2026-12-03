import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { getDb } from '../../lib/db';
import { parseBody, uuidSchema } from '../../lib/validate';
import { ApiError, asyncHandler } from '../../lib/errors';
import { authenticate } from '../../middleware/auth';
import { requireSchool, schoolIdOf } from '../../middleware/tenant';
import { requireAdmin, requireAdminOrClerk } from '../../middleware/rbac';
import { requireQueueable } from '../../middleware/permissions';
import { queueIfClerk } from '../hardening/queueGate';
import * as service from './service';

export const studentsRouter = Router();
export const parentsRouter = Router();
studentsRouter.use(authenticate, requireSchool);
parentsRouter.use(authenticate, requireSchool);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.(csv|xlsx|xls)$/i.test(file.originalname) || file.mimetype.includes('csv') || file.mimetype.includes('sheet');
    if (ok) cb(null, true);
    else cb(new Error('Only CSV or Excel files are accepted'));
  },
});

const studentSchema = z.object({
  name: z.string().min(1, 'Student name is required').max(120),
  name_ur: z.string().max(120).optional().nullable(),
  roll_no: z.number().int().positive().optional().nullable(),
  parent_name: z.string().max(120).optional().nullable(),
  parent_name_ur: z.string().max(120).optional().nullable(),
  parent_phone: z.string().optional().nullable(),
  parent_opt_out: z.boolean().optional(),
  // Messaging Center wiring (2026-11-20): parent email for email delivery.
  parent_email: z.string().email('Enter a valid parent email address').max(254).optional().nullable(),
  // v2 extended profile (contracts/SCHEMA.md §1)
  father_name: z.string().max(120).optional().nullable(),
  admission_no: z.string().max(60).optional().nullable(),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional().nullable(),
  gender: z.enum(['male', 'female', 'other']).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  admission_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional().nullable(),
  parent2_name: z.string().max(120).optional().nullable(),
  parent2_phone: z.string().optional().nullable(),
  parent2_opt_out: z.boolean().optional(),
  allow_exact_duplicate: z.boolean().optional(),
  // Student photo (2026-12-04, item 6): compressed data URL (JPEG/PNG/
  // WebP, <=200KB binary). '' clears the photo. The route schema is the
  // first validation point; the service re-checks (approval replay).
  photo_url: z
    .string()
    .max(service.PHOTO_DATA_URL_MAX_CHARS)
    .refine((v) => v === '' || service.isValidPhotoDataUrl(v), 'Photo must be a JPEG, PNG or WebP image under 200 KB')
    .optional()
    .nullable(),
});
const studentPatchSchema = studentSchema.partial().extend({
  status: z.enum(['active', 'left', 'struck_off', 'graduated']).optional(),
  class_id: uuidSchema.optional(),
});const parentSchema = z.object({
  parent_name: z.string().max(120).optional().nullable(),
  parent_name_ur: z.string().max(120).optional().nullable(),
  parent_phone: z.string().optional().nullable(),
  opt_out: z.boolean().optional(),
  parent_email: z.string().email('Enter a valid parent email address').max(254).optional().nullable(),
});
const idParams = z.object({ id: uuidSchema });
const classIdParams = z.object({ id: uuidSchema });

// --- Students in a class -------------------------------------------------
studentsRouter.post(
  '/classes/:id/students',
  requireAdminOrClerk,
  requireQueueable('students', 'create'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    const body = parseBody(studentSchema, req.body);
    // 6A: clerk creates go to the approval queue (202); admin applies directly.
    if (await queueIfClerk(req, res, { actionType: 'create', entity: 'student', payload: { ...body, class_id: id } })) return;
    const created = await service.createStudent(getDb(), schoolIdOf(req), id, body, req.user!.sub);
    res.status(201).json({ ok: true, data: service.toPublicStudent(created) });
  }),
);

studentsRouter.get(
  '/classes/:id/students',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    const result = await service.listStudents(getDb(), schoolIdOf(req), id, req.query as Record<string, any>);
    res.json({ ok: true, data: result });
  }),
);

// --- Serial-number cleanup (Dec 2026): preview + apply. Admin-only:
// a bulk rename must not bypass the approval-queue design via a clerk
// role, and the preview lets the admin see every change first.
studentsRouter.get(
  '/classes/:id/students/serial-name-cleanup',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    const result = await service.previewSerialNameCleanup(getDb(), schoolIdOf(req), id);
    res.json({ ok: true, data: result });
  }),
);

studentsRouter.post(
  '/classes/:id/students/serial-name-cleanup',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    const body = parseBody(
      z.object({ confirm: z.literal(true), ids: z.array(uuidSchema).max(1100) }),
      req.body,
    );
    const result = await service.cleanupSerialNames(getDb(), schoolIdOf(req), id, body.ids, req.user!.sub);
    res.json({ ok: true, data: result });
  }),
);

// --- Exact-duplicate check (2026-12-03): the manual add/edit form calls
// this as the admin types/saves, so an exact triple match (same name +
// same parent name + same parent number, school-wide) pops a warning
// BEFORE the save. Same name alone returns no matches.
studentsRouter.get(
  '/classes/:id/students/duplicate-check',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    await service.listStudents(getDb(), schoolIdOf(req), id, { page: '1', limit: '1' });
    const q = req.query as Record<string, unknown>;
    const result = await service.checkExactDuplicate(getDb(), schoolIdOf(req), {
      name: String(q.name ?? ''),
      parent_name: q.parent_name ? String(q.parent_name) : null,
      parent_phone: q.parent_phone ? String(q.parent_phone) : null,
      exclude_id: q.exclude_id ? String(q.exclude_id) : undefined,
    });
    res.json({ ok: true, data: result });
  }),
);

/** `allow_exact_duplicate` from query string or a multipart text field
 * (the import form posts FormData). Only an explicit opt-in counts. */
function allowExactDuplicateFlag(req: { query?: Record<string, unknown>; body?: Record<string, unknown> }): boolean {
  const q = req.query?.allow_exact_duplicate;
  const b = req.body?.allow_exact_duplicate;
  return q === '1' || q === 'true' || b === '1' || b === 'true' || b === true;
}

/** The old BIFF `.xls` format is not OOXML — ExcelJS cannot read it and
 * the upload 500s. Reject it with a clear message instead (2026-12-03);
 * `.xlsx` and `.csv` stay supported. */
function isLegacyXls(filename: string): boolean {
  return /\.xls$/i.test(filename) && !/\.xlsx$/i.test(filename);
}

// Downloadable import template (spec Part 2): Name, Parent Name, Roll,
// Phone, Class, Section — UTF-8 WITH BOM so Excel shows Urdu correctly.
// Header-only on purpose: an example row would be imported by mistake.
studentsRouter.get(
  '/classes/:id/students/import-template',
  requireAdminOrClerk,
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    await service.listStudents(getDb(), schoolIdOf(req), id, { page: '1', limit: '1' });
    const csv = String.fromCharCode(0xfeff) + 'Name,Parent Name,Roll,Phone,Class,Section\n';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="student-import-template.csv"');
    res.send(csv);
  }),
);

studentsRouter.post(
  '/classes/:id/students/import-csv',
  requireAdminOrClerk,
  requireQueueable('students', 'create'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    if (!req.file) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'Upload a CSV or Excel file as field "file"' } });
      return;
    }
    if (isLegacyXls(req.file.originalname)) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'The old .xls format is not supported — please save the file as .xlsx or .csv and try again.' } });
      return;
    }
    const allowExactDuplicate = allowExactDuplicateFlag(req as never);
    const isXlsx = /\.(xlsx|xls)$/i.test(req.file.originalname);
    const rows = isXlsx
      ? await service.parseXlsxBuffer(req.file.buffer)
      : service.rowsToImportRows(service.parseCsvText(req.file.buffer.toString('utf8')));
    // 6A: clerk bulk imports go to the approval queue (202) as one bulk request.
    if (await queueIfClerk(req, res, { actionType: 'bulk', entity: 'student', payload: { class_id: id, rows, allow_exact_duplicate: allowExactDuplicate } })) return;
    const result = await service.importStudents(getDb(), schoolIdOf(req), id, rows, req.user!.sub, { allowExactDuplicate });
    res.json({ ok: true, data: result });
  }),
);

// 6B: preview-before-import — same parsing + per-row validation as the real
// import, but writes NOTHING. The UI shows this table first; the admin
// confirms, and only then POST .../import-csv runs.
studentsRouter.post(
  '/classes/:id/students/import-preview',
  requireAdminOrClerk,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(classIdParams, req.params);
    if (!req.file) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'Upload a CSV or Excel file as field "file"' } });
      return;
    }
    if (isLegacyXls(req.file.originalname)) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'The old .xls format is not supported — please save the file as .xlsx or .csv and try again.' } });
      return;
    }
    const isXlsx = /\.(xlsx|xls)$/i.test(req.file.originalname);
    const rows = isXlsx
      ? await service.parseXlsxBuffer(req.file.buffer)
      : service.rowsToImportRows(service.parseCsvText(req.file.buffer.toString('utf8')));
    const preview = await service.previewImport(getDb(), schoolIdOf(req), id, rows, { allowExactDuplicate: allowExactDuplicateFlag(req as never) });
    res.json({ ok: true, data: preview });
  }),
);

// --- Single student ------------------------------------------------------
// 6B: school-wide list (contracts/API.md GET /students?admission_no=&status=).
// Must precede /students/:id so "students" is not parsed as an id.
studentsRouter.get(
  '/students',
  asyncHandler(async (req, res) => {
    const result = await service.listStudentsSchoolWide(getDb(), schoolIdOf(req), req.query as Record<string, any>);
    res.json({ ok: true, data: result });
  }),
);

studentsRouter.get(
  '/students/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    const student = await service.getStudent(getDb(), schoolIdOf(req), id);
    res.json({ ok: true, data: service.toPublicStudent(student, { includePhoto: true }) });
  }),
);

// Student photo bytes (2026-12-04, item 6): the class list shows a
// thumbnail per row without hauling a data URL per row through the
// list JSON. School-scoped + authenticated like the single-student
// GET; 404 when the student has no photo (or a malformed stored value).
studentsRouter.get(
  '/students/:id/photo',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    const student = await service.getStudent(getDb(), schoolIdOf(req), id);
    const dataUrl = (student as { photoUrl?: string | null }).photoUrl;
    const m = typeof dataUrl === 'string' ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl) : null;
    if (!m) throw ApiError.notFound('No photo for this student');
    const buf = Buffer.from(m[2], 'base64');
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  }),
);

studentsRouter.patch(
  '/students/:id',
  requireAdminOrClerk,
  requireQueueable('students', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    const patch = parseBody(studentPatchSchema, req.body);
    if (await queueIfClerk(req, res, { actionType: 'update', entity: 'student', entityId: id, payload: { id, patch } })) return;
    const updated = await service.updateStudent(getDb(), schoolIdOf(req), id, patch, req.user!.sub);
    res.json({ ok: true, data: service.toPublicStudent(updated) });
  }),
);

studentsRouter.delete(
  '/students/:id',
  requireAdminOrClerk,
  requireQueueable('students', 'delete'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    if (await queueIfClerk(req, res, { actionType: 'delete', entity: 'student', entityId: id, payload: { id } })) return;
    await service.deleteStudent(getDb(), schoolIdOf(req), id, req.user!.sub);
    res.json({ ok: true, data: { message: 'Student deleted (moved to recycle bin — restorable for 30 days)' } });
  }),
);

studentsRouter.patch(
  '/students/:id/parent',
  requireAdminOrClerk,
  requireQueueable('students', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    const body = parseBody(parentSchema, req.body);
    if (await queueIfClerk(req, res, { actionType: 'update', entity: 'student', entityId: id, payload: { id, parent: body } })) return;
    const updated = await service.updateParent(getDb(), schoolIdOf(req), id, body, req.user!.sub);
    res.json({ ok: true, data: service.toPublicStudent(updated) });
  }),
);

// 6B: move a student to another section/class (ConfirmDialog in the UI;
// clerk moves go through the approval queue as a student update).
studentsRouter.post(
  '/students/:id/move',
  requireAdminOrClerk,
  requireQueueable('students', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(idParams, req.params);
    const body = parseBody(z.object({ class_id: uuidSchema }), req.body);
    if (await queueIfClerk(req, res, { actionType: 'update', entity: 'student', entityId: id, payload: { id, patch: { class_id: body.class_id } } })) return;
    const updated = await service.moveStudent(getDb(), schoolIdOf(req), id, body.class_id, req.user!.sub);
    res.json({ ok: true, data: service.toPublicStudent(updated) });
  }),
);

// NOTE (6B): POST /students/:id/issue-id-card lives in the 6C-2
// certificates router (same path, same queueing) — not duplicated here.

// --- Parents section ------------------------------------------------------
parentsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const result = await service.listParents(getDb(), schoolIdOf(req), req.query as Record<string, any>);
    res.json({ ok: true, data: result });
  }),
);

// Phase 9 fix: bulk import of parent numbers (CSV/Excel) — the Parents page
// had no import control. Same preview-first pattern as the student import:
// POST .../import-preview validates and shows the table, POST .../import-csv
// writes only the 'ok' rows. Columns: admission_no, student, parent_name,
// parent_phone. Clerk imports go through the approval queue like the
// student import.
parentsRouter.post(
  '/import-preview',
  requireAdminOrClerk,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'Upload a CSV or Excel file as field "file"' } });
      return;
    }
    const isXlsx = /\.(xlsx|xls)$/i.test(req.file.originalname);
    const rows = isXlsx
      ? service.parentRowsFromGrid(await service.parseXlsxGrid(req.file.buffer))
      : service.parentRowsFromGrid(service.parseCsvText(req.file.buffer.toString('utf8')));
    const preview = await service.previewParentsImport(getDb(), schoolIdOf(req), rows);
    res.json({ ok: true, data: preview });
  }),
);

parentsRouter.post(
  '/import-csv',
  requireAdminOrClerk,
  requireQueueable('students', 'update'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'Upload a CSV or Excel file as field "file"' } });
      return;
    }
    const isXlsx = /\.(xlsx|xls)$/i.test(req.file.originalname);
    const rows = isXlsx
      ? service.parentRowsFromGrid(await service.parseXlsxGrid(req.file.buffer))
      : service.parentRowsFromGrid(service.parseCsvText(req.file.buffer.toString('utf8')));
    if (await queueIfClerk(req, res, { actionType: 'bulk', entity: 'student', payload: { parent_import_rows: rows } })) return;
    const result = await service.importParents(getDb(), schoolIdOf(req), rows, req.user!.sub);
    res.json({ ok: true, data: result });
  }),
);
