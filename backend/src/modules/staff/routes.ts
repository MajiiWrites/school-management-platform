// Staff & payroll routes (6C-1).
import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { getDb } from '../../lib/db';
import { parseBody, uuidSchema, dateSchema, monthSchema } from '../../lib/validate';
import { asyncHandler, ApiError } from '../../lib/errors';
import { authenticate } from '../../middleware/auth';
import { requireSchool, schoolIdOf } from '../../middleware/tenant';
import { requireAdminOrClerk } from '../../middleware/rbac';
import { requireQueueable } from '../../middleware/permissions';
import { queueIfClerk } from '../hardening/queueGate';
import * as service from './service';
import { parseTeacherListText } from './photo';
import { runOcr, OcrUnavailableError } from '../ocr/ocr-engine';

export const staffRouter = Router();
staffRouter.use(authenticate, requireSchool);

const staffBody = z.object({
  name: z.string().min(2).max(120),
  role: z.enum(['teacher', 'staff']),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().nullable(),
  joining_date: dateSchema.optional().nullable(),
  subjects: z.array(z.string()).optional(),
  salary_monthly: z.number().int().min(0).optional().nullable(),
  cnic: z.string().optional().nullable(),
  // Staff photo (2026-12-04 follow-up, item 4): compressed data URL
  // (JPEG/PNG/WebP, <=200KB binary). '' clears the photo. The route
  // schema is the first validation point; the service re-checks
  // (approval replay).
  photo_url: z
    .string()
    .max(service.PHOTO_DATA_URL_MAX_CHARS)
    .refine((v) => v === '' || service.isValidPhotoDataUrl(v), 'Photo must be a JPEG, PNG or WebP image under 200 KB')
    .optional()
    .nullable(),
});

// --- Teacher photo parse -------------------------------------------------------
// POST /staff/photo-parse (admin): a photo of a teacher list -> parsed rows
// for review. NOTHING is created here — the Teachers page shows the rows
// for editing and the admin confirms, creating one staff row (role
// 'teacher') per row. Mirrors the OCR upload limits (10 MB, images only).
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(new Error(`Unsupported file type "${file.mimetype}". Upload a JPG, PNG or WebP photo of the teacher list.`));
  },
});

staffRouter.post(
  '/staff/photo-parse',
  requireAdminOrClerk,
  // Multer errors (size/type) bypass asyncHandler — catch them here so a
  // bad upload is a 400 with a readable message, not a 500.
  (req, res, next) => {
    photoUpload.single('image')(req, res, (err: unknown) => {
      if (err) {
        res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: err instanceof Error ? err.message : 'Upload failed.' } });
        return;
      }
      next();
    });
  },
  asyncHandler(async (req, res) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION', message: 'No image uploaded.' } });
      return;
    }
    const tmpPath = join(tmpdir(), `teacher-list-${randomUUID()}.png`);
    try {
      await fs.writeFile(tmpPath, file.buffer);
      const result = await runOcr(tmpPath, { langs: 'eng' });
      const rows = parseTeacherListText(result.raw_text ?? '');
      res.json({ ok: true, data: { rows, lines: (result.raw_text ?? '').split(/\r?\n/).filter(Boolean).length } });
    } catch (err) {
      if (err instanceof OcrUnavailableError) {
        res.status(503).json({ ok: false, error: { code: 'OCR_UNAVAILABLE', message: err.message } });
        return;
      }
      throw err;
    } finally {
      await fs.unlink(tmpPath).catch(() => undefined);
    }
  }),
);

// --- Staff -------------------------------------------------------------------
staffRouter.get(
  '/staff',
  asyncHandler(async (req, res) => {
    const data = await service.listStaff(getDb(), schoolIdOf(req), req.query as Record<string, any>);
    res.json({ ok: true, data });
  }),
);

staffRouter.post(
  '/staff',
  requireAdminOrClerk,
  requireQueueable('staff', 'create'),
  asyncHandler(async (req, res) => {
    const body = parseBody(staffBody, req.body);
    if (await queueIfClerk(req, res, { actionType: 'create', entity: 'staff', payload: body })) return;
    const created = await service.createStaff(getDb(), schoolIdOf(req), body as any, req.user!.sub);
    res.status(201).json({ ok: true, data: created });
  }),
);

staffRouter.get(
  '/staff/:id/photo',
  asyncHandler(async (req, res) => {
    // Staff photo bytes (2026-12-04 follow-up, item 4): mirrors
    // GET /students/:id/photo — the list shows a thumbnail per row
    // without hauling a data URL per row through the list JSON.
    // School-scoped + authenticated; 404 when no photo (or malformed).
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const row: any = await getDb().staff.findFirst({ where: { id, schoolId: schoolIdOf(req) } });
    if (!row) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Staff member not found' } });
      return;
    }
    const dataUrl = (row as { photoUrl?: string | null }).photoUrl;
    const m = typeof dataUrl === 'string' ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl) : null;
    if (!m) throw ApiError.notFound('No photo for this staff member');
    const buf = Buffer.from(m[2], 'base64');
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  }),
);

staffRouter.get(
  '/staff/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const data = await service.getStaff(getDb(), schoolIdOf(req), id);
    res.json({ ok: true, data });
  }),
);

staffRouter.patch(
  '/staff/:id',
  requireAdminOrClerk,
  requireQueueable('staff', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const body = parseBody(staffBody.partial(), req.body);
    if (await queueIfClerk(req, res, { actionType: 'update', entity: 'staff', entityId: id, payload: { id, patch: body } })) return;
    const updated = await service.updateStaff(getDb(), schoolIdOf(req), id, body as any, req.user!.sub);
    res.json({ ok: true, data: updated });
  }),
);

staffRouter.delete(
  '/staff/:id',
  requireAdminOrClerk,
  requireQueueable('staff', 'delete'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    if (await queueIfClerk(req, res, { actionType: 'delete', entity: 'staff', entityId: id, payload: { id } })) return;
    await service.deleteStaff(getDb(), schoolIdOf(req), id, req.user!.sub);
    res.json({ ok: true, data: { message: 'Staff member deleted' } });
  }),
);

// --- Assignments ---------------------------------------------------------------
staffRouter.get(
  '/staff/:id/assignments',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const items = await service.listAssignments(getDb(), schoolIdOf(req), { staff_id: id });
    res.json({ ok: true, data: { items, total: items.length, page: 1, pages: 1 } });
  }),
);

staffRouter.post(
  '/staff/:id/assign',
  requireAdminOrClerk,
  requireQueueable('staff', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const body = parseBody(z.object({ class_id: uuidSchema, subject: z.string().min(1).max(120) }), req.body);
    if (await queueIfClerk(req, res, { actionType: 'create', entity: 'staff_assignment', payload: { staff_id: id, ...body } })) return;
    const created = await service.assignStaff(getDb(), schoolIdOf(req), id, body, req.user!.sub);
    res.status(201).json({ ok: true, data: created });
  }),
);

staffRouter.delete(
  '/staff/:id/assign/:assignment_id',
  requireAdminOrClerk,
  requireQueueable('staff', 'update'),
  asyncHandler(async (req, res) => {
    const { id, assignment_id } = parseBody(z.object({ id: uuidSchema, assignment_id: uuidSchema }), req.params);
    if (await queueIfClerk(req, res, { actionType: 'delete', entity: 'staff_assignment', entityId: assignment_id, payload: { id: assignment_id, staff_id: id } })) return;
    await service.removeAssignment(getDb(), schoolIdOf(req), id, assignment_id, req.user!.sub);
    res.json({ ok: true, data: { message: 'Assignment removed' } });
  }),
);

// --- Payroll (SIMPLIFIED — Module E FINAL REBUILD) ---------------------------
// One payment = { staff_id, month, amount }. No deductions, allowances,
// bonuses, tax, base salary, or payslip numbers. GET /payroll returns one
// summary row per staff member for the month (monthly salary, amount paid,
// remaining, status Paid / Partially Paid / Unpaid, and the payment rows).
// NOTE: /payroll/slip must be registered before /payroll/:id.
staffRouter.get(
  '/payroll',
  asyncHandler(async (req, res) => {
    const data = await service.listPayroll(getDb(), schoolIdOf(req), req.query as Record<string, any>);
    res.json({ ok: true, data });
  }),
);

staffRouter.post(
  '/payroll',
  requireAdminOrClerk,
  requireQueueable('staff', 'create'),
  asyncHandler(async (req, res) => {
    const body = parseBody(
      z.object({ staff_id: uuidSchema, month: monthSchema, amount: z.number().int().min(1) }),
      req.body,
    );
    if (await queueIfClerk(req, res, { actionType: 'create', entity: 'salary_record', payload: body })) return;
    const created = await service.createSalaryRecord(getDb(), schoolIdOf(req), body as any, req.user!.sub);
    res.status(201).json({ ok: true, data: created });
  }),
);

staffRouter.get(
  '/payroll/slip',
  asyncHandler(async (req, res) => {
    const q = parseBody(z.object({ staff_id: uuidSchema, month: monthSchema }), req.query);
    const data = await service.getPayslipData(getDb(), schoolIdOf(req), q.staff_id, q.month);
    if (req.query.format === 'pdf') {
      try {
        const pdf = await service.renderPayslipPdf(data);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="salary-slip-${data.staff_name.replace(/[^A-Za-z0-9]+/g, '-')}-${q.month}.pdf"`);
        res.send(pdf);
        return;
      } catch (err) {
        if ((err as Error & { code?: string }).code !== 'PDF_UNAVAILABLE') throw err;
        // Fall through to HTML when pdfkit is not installed.
      }
    }
    if (req.query.format === 'json') {
      res.json({ ok: true, data });
      return;
    }
    res.type('html').send(service.renderPayslipHtml(data));
  }),
);

staffRouter.get(
  '/payroll/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const data = await service.getSalaryRecord(getDb(), schoolIdOf(req), id);
    res.json({ ok: true, data });
  }),
);

staffRouter.patch(
  '/payroll/:id',
  requireAdminOrClerk,
  requireQueueable('staff', 'update'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    const body = parseBody(z.object({ amount: z.number().int().min(1) }), req.body);
    if (await queueIfClerk(req, res, { actionType: 'update', entity: 'salary_record', entityId: id, payload: { id, patch: body } })) return;
    const updated = await service.updateSalaryRecord(getDb(), schoolIdOf(req), id, body, req.user!.sub);
    res.json({ ok: true, data: updated });
  }),
);

staffRouter.delete(
  '/payroll/:id',
  requireAdminOrClerk,
  requireQueueable('staff', 'delete'),
  asyncHandler(async (req, res) => {
    const { id } = parseBody(z.object({ id: uuidSchema }), req.params);
    if (await queueIfClerk(req, res, { actionType: 'delete', entity: 'salary_record', entityId: id, payload: { id } })) return;
    await service.deleteSalaryRecord(getDb(), schoolIdOf(req), id, req.user!.sub);
    res.json({ ok: true, data: { message: 'Payment deleted' } });
  }),
);
