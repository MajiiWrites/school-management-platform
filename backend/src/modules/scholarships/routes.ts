// Scholarship routes — mounted at /api/v1/scholarships (see app.ts).
// Read: admin/clerk (Fees page parity). Mutations: admin only — award
// percentages are an admin decision. Policy itself lives in Settings
// (PATCH /settings); GET /policy here just surfaces the derived values.

import { Router } from 'express';
import { getDb } from '../../lib/db';
import { asyncHandler } from '../../lib/errors';
import { authenticate } from '../../middleware/auth';
import { requireAdmin, requireAdminOrClerk } from '../../middleware/rbac';
import { requireSchool, schoolIdOf } from '../../middleware/tenant';
import { confirmAward, createAward, getScholarshipPolicy, listAwards, removeAward, updateAward } from './service';

export const scholarshipsRouter = Router();
scholarshipsRouter.use(authenticate, requireSchool);

scholarshipsRouter.get(
  '/policy',
  requireAdminOrClerk,
  asyncHandler(async (req, res) => {
    const policy = await getScholarshipPolicy(getDb(), schoolIdOf(req));
    res.json({
      ok: true,
      data: {
        enabled: policy.enabled,
        top_n_3_5: policy.topN35,
        top_n_6_10: policy.topN610,
        default_pct: policy.defaultPct,
        pct_1: policy.pct1,
        pct_2: policy.pct2,
        pct_3: policy.pct3,
      },
    });
  }),
);

scholarshipsRouter.get(
  '/',
  requireAdminOrClerk,
  asyncHandler(async (req, res) => {
    const data = await listAwards(getDb(), schoolIdOf(req), {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      group: typeof req.query.group === 'string' ? req.query.group : undefined,
      exam_id: typeof req.query.exam_id === 'string' ? req.query.exam_id : undefined,
    });
    res.json({ ok: true, data });
  }),
);

scholarshipsRouter.post(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await createAward(getDb(), schoolIdOf(req), req.body, req.user?.sub ?? 'unknown');
    res.status(201).json({ ok: true, data });
  }),
);

scholarshipsRouter.patch(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await updateAward(getDb(), schoolIdOf(req), req.params.id, req.body, req.user?.sub ?? 'unknown');
    res.json({ ok: true, data });
  }),
);

// Confirm a proposed candidate (admin only). Optional { percent } in
// the body overrides the proposal's percent at confirm time.
scholarshipsRouter.post(
  '/:id/confirm',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await confirmAward(getDb(), schoolIdOf(req), req.params.id, req.body ?? {}, req.user?.sub ?? 'unknown');
    res.json({ ok: true, data });
  }),
);

scholarshipsRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await removeAward(getDb(), schoolIdOf(req), req.params.id, req.user?.sub ?? 'unknown');
    res.json({ ok: true, data });
  }),
);
