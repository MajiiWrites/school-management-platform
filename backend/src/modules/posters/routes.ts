// Poster routes — mounted at /api/v1/posters (see app.ts).
// All endpoints admin-only (posters are an admin publishing tool);
// the Settings page shows the Gemini status (gemini_configured) to the
// same admins. No endpoint ever returns the Gemini key.

import { Router } from 'express';
import { getDb } from '../../lib/db';
import { asyncHandler } from '../../lib/errors';
import { authenticate } from '../../middleware/auth';
import { requireAdmin } from '../../middleware/rbac';
import { requireSchool, schoolIdOf } from '../../middleware/tenant';
import {
  createPoster,
  deletePoster,
  geminiConfigured,
  listPosters,
  regeneratePoster,
  updatePoster,
} from './service';

export const postersRouter = Router();
postersRouter.use(authenticate, requireSchool, requireAdmin);

postersRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    res.json({ ok: true, data: { gemini_configured: geminiConfigured() } });
  }),
);

postersRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const data = await listPosters(getDb(), schoolIdOf(req));
    res.json({ ok: true, data });
  }),
);

postersRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const school = await getDb().school.findUnique({ where: { id: schoolIdOf(req) } });
    const { poster, polishFailed } = await createPoster(
      getDb(),
      schoolIdOf(req),
      req.user?.sub ?? null,
      req.body,
      { schoolName: school?.name ?? '' },
    );
    res.status(201).json({ ok: true, data: { ...poster, polish_failed: polishFailed } });
  }),
);

postersRouter.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = await updatePoster(getDb(), schoolIdOf(req), req.params.id, req.body);
    res.json({ ok: true, data });
  }),
);

postersRouter.post(
  '/:id/regenerate',
  asyncHandler(async (req, res) => {
    const school = await getDb().school.findUnique({ where: { id: schoolIdOf(req) } });
    const { poster, polishFailed } = await regeneratePoster(
      getDb(),
      schoolIdOf(req),
      req.params.id,
      { polish: req.body?.polish === true },
      { schoolName: school?.name ?? '' },
    );
    res.json({ ok: true, data: { ...poster, polish_failed: polishFailed } });
  }),
);

postersRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = await deletePoster(getDb(), schoolIdOf(req), req.params.id);
    res.json({ ok: true, data });
  }),
);
