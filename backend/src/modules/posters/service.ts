// AI Poster / Ad (2026-12-04, item 5).
//
// DESIGN DECISION (flagged, per the task constraints): the poster itself
// is rendered LOCALLY in the browser (SVG -> canvas -> PNG) with stylish
// typography — Gemini image generation has no free-tier quota, so no
// image model is ever called. The Gemini TEXT API (same key, same
// runVision-style REST call, key from the GEMINI_API_KEY env var only)
// is used ONLY to polish/expand the admin's entered text, and only when
// the admin asks for it. If polish fails — or no key is configured —
// the poster is still created from the admin's own text. The key is
// never stored, never logged, and never appears in any response: the
// Settings page shows a derived boolean (gemini_configured) only.

import { z } from 'zod';
import { ApiError } from '../../lib/errors.js';
import type { Db } from '../../lib/db.js';
import {
  VISION_API_KEY_ENV,
  VISION_DEFAULT_MODEL,
  VISION_MODEL_ENV,
} from '../ocr/vision.js';

export const POSTER_TEMPLATES = ['announcement', 'admission', 'event', 'result'] as const;
export type PosterTemplate = (typeof POSTER_TEMPLATES)[number];
export const POSTER_SIZES = ['4:5', '1:1'] as const;
export type PosterSize = (typeof POSTER_SIZES)[number];

// Custom-design image (2026-12-04 follow-up): mirrors the student-photo
// precedent exactly — client-compressed JPEG/PNG/WebP data URL, <=200KB
// binary (~280K chars). Kept as a local copy, not an import: the
// validator lives in the students module, and the poster module must
// not depend on it. Keep the two in sync.
export const POSTER_IMAGE_MAX_CHARS = 280_000;
const POSTER_IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function isValidPosterImage(value: string): boolean {
  return value.length <= POSTER_IMAGE_MAX_CHARS && POSTER_IMAGE_RE.test(value);
}

const ACCENT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface PosterDesign {
  template: PosterTemplate;
  size: PosterSize;
  /** Custom accent colour (2026-12-04 follow-up): a #RRGGBB override
   * for the template palette. Absent = template colours. */
  accentColor?: string;
  /** Custom-design image (2026-12-04 follow-up): a compressed data
   * URL rendered as a photo zone below the band. Absent = no image. */
  imageUrl?: string;
  /** The admin's original text before the first AI polish (if any). */
  original?: { title: string; body: string };
  /** Previous versions, newest last, capped at 5 (regenerate history). */
  history?: Array<{ title: string; body: string }>;
}

export interface PosterView {
  id: string;
  title: string;
  body: string;
  design: PosterDesign;
  polished: boolean;
  source_announcement_id: string | null;
  created_at: string;
  updated_at: string;
}

const TITLE_MAX = 120;
const BODY_MAX = 2000;

const CreatePosterSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(TITLE_MAX),
  body: z.string().trim().min(1, 'Content is required').max(BODY_MAX),
  design: z.unknown().optional(),
  polish: z.boolean().optional(),
  source_announcement_id: z.string().uuid().optional(),
});

const UpdatePosterSchema = z.object({
  title: z.string().trim().min(1).max(TITLE_MAX).optional(),
  body: z.string().trim().min(1).max(BODY_MAX).optional(),
  design: z.unknown().optional(),
});

/** Coerce an arbitrary stored/supplied design value to a valid design:
 * unknown templates/sizes fall back to the defaults, unknown keys are
 * stripped. Design is presentational only, so coercion (not rejection)
 * keeps old rows rendering after a template is renamed. New optional
 * fields (accentColor, imageUrl) are preserved only when valid —
 * anything else is dropped, so old rows and hand-written designs keep
 * working. An invalid imageUrl is REJECTED upstream (assertPosterImage)
 * rather than silently dropped, so the admin is told. */
export function normalizeDesign(raw: unknown): PosterDesign {
  const d = (raw ?? {}) as Record<string, unknown>;
  const template = POSTER_TEMPLATES.includes(d.template as PosterTemplate)
    ? (d.template as PosterTemplate)
    : 'announcement';
  const size = POSTER_SIZES.includes(d.size as PosterSize) ? (d.size as PosterSize) : '4:5';
  const out: PosterDesign = { template, size };
  if (typeof d.accentColor === 'string' && ACCENT_COLOR_RE.test(d.accentColor)) {
    out.accentColor = d.accentColor.toLowerCase();
  }
  if (typeof d.imageUrl === 'string' && d.imageUrl !== '' && isValidPosterImage(d.imageUrl)) {
    out.imageUrl = d.imageUrl;
  }
  if (d.original && typeof d.original === 'object') {
    const o = d.original as Record<string, unknown>;
    if (typeof o.title === 'string' && typeof o.body === 'string') out.original = { title: o.title, body: o.body };
  }
  if (Array.isArray(d.history)) {
    out.history = d.history
      .filter((h) => h && typeof h.title === 'string' && typeof h.body === 'string')
      .slice(-5) as Array<{ title: string; body: string }>;
  }
  return out;
}

/** Reject an invalid custom-design image in a supplied design value.
 * ''/null/absent mean "no image" and pass. Anything else must be a
 * valid compressed data URL — the admin is told, not silently stripped. */
export function assertPosterImage(design: unknown): void {
  const d = (design ?? {}) as Record<string, unknown>;
  const v = d.imageUrl;
  if (v === undefined || v === null || v === '') return;
  if (typeof v !== 'string' || !isValidPosterImage(v)) {
    throw ApiError.validation('Poster image must be a JPEG, PNG or WebP image under 200 KB');
  }
}

function toView(row: {
  id: string;
  title: string;
  body: string;
  design: unknown;
  polished: boolean;
  sourceAnnouncementId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): PosterView {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    design: normalizeDesign(row.design),
    polished: row.polished,
    source_announcement_id: row.sourceAnnouncementId,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** The Gemini key is missing/unset: a config state, never a poster
 * failure — callers fall back to the admin's own text. */
export class PosterConfigError extends Error {
  constructor() {
    super(`AI polish is not configured: ${VISION_API_KEY_ENV} is not set.`);
    this.name = 'PosterConfigError';
  }
}

/** The polish call failed (transport / provider / bad reply). The
 * poster itself must still work — callers catch this and keep the
 * original text. */
export class PosterPolishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PosterPolishError';
  }
}

export function geminiConfigured(): boolean {
  return Boolean(process.env[VISION_API_KEY_ENV]);
}

const POLISH_MODEL_PROMPT = [
  'You improve short school poster text. Return ONLY the JSON described by the response schema — no other text.',
  'Rules:',
  '- Keep the same meaning and facts. Never invent dates, fees, names, or contact details.',
  '- Keep the title short and eye-catching (one line).',
  '- Keep the body short (2-4 lines), warm and clear, in the same language the admin wrote in.',
  '- If the text is already good, return it unchanged.',
].join('\n');

const POLISH_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    body: { type: 'STRING' },
  },
  required: ['title', 'body'],
};

const PolishReplySchema = z.object({
  title: z.string().trim().min(1).max(TITLE_MAX),
  body: z.string().trim().min(1).max(BODY_MAX),
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function providerMessage(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown } };
    return typeof parsed.error?.message === 'string' ? parsed.error.message.slice(0, 200) : null;
  } catch {
    return null;
  }
}

type FetchImpl = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/**
 * Polish poster text with the Gemini text API — the same REST pattern as
 * runVisionModel (plain fetch, x-goog-api-key header, strict-JSON
 * responseSchema, retries on 429/5xx). The key is read from the env at
 * call time and never logged. `fetchImpl` exists only for tests.
 * Throws PosterConfigError (no key) or PosterPolishError (any failure).
 */
export async function polishPosterText(
  input: { title: string; body: string; schoolName: string },
  fetchImpl: FetchImpl = fetch as unknown as FetchImpl,
): Promise<{ title: string; body: string }> {
  const apiKey = process.env[VISION_API_KEY_ENV];
  if (!apiKey) throw new PosterConfigError();
  const model = process.env[VISION_MODEL_ENV] || VISION_DEFAULT_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify({
    contents: [
      {
        parts: [
          {
            text: `${POLISH_MODEL_PROMPT}\n\nSchool: ${input.schoolName}\nTitle: ${input.title}\nContent: ${input.body}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: POLISH_RESPONSE_SCHEMA,
      temperature: 0.7,
      maxOutputTokens: 1024,
    },
  });

  let lastError: PosterPolishError | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let res: Awaited<ReturnType<FetchImpl>>;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      lastError = new PosterPolishError(`AI polish request failed: ${err instanceof Error ? err.message : 'network error'}`);
      if (attempt < 3) await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      let envelope: { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>; promptFeedback?: { blockReason?: string } };
      try {
        envelope = JSON.parse(text) as typeof envelope;
      } catch {
        throw new PosterPolishError('AI polish returned an unreadable reply.');
      }
      if (envelope.promptFeedback?.blockReason) {
        throw new PosterPolishError(`AI polish was refused (${envelope.promptFeedback.blockReason}).`);
      }
      const partText = envelope.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof partText !== 'string') throw new PosterPolishError('AI polish returned no text.');
      let parsed: unknown;
      try {
        parsed = JSON.parse(partText);
      } catch {
        throw new PosterPolishError('AI polish returned text that is not JSON.');
      }
      const valid = PolishReplySchema.safeParse(parsed);
      if (!valid.success) throw new PosterPolishError('AI polish returned text in an unexpected shape.');
      return valid.data;
    }
    const detail = providerMessage(text);
    const message = `AI polish returned HTTP ${res.status}${detail ? `: ${detail}` : ''}.`;
    if (res.status === 429 || res.status >= 500) {
      lastError = new PosterPolishError(message);
      if (attempt < 3) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 20_000) : 2000 * attempt;
        await sleep(waitMs);
        continue;
      }
      throw lastError;
    }
    throw new PosterPolishError(message);
  }
  throw lastError ?? new PosterPolishError('AI polish request failed.');
}

export async function listPosters(db: Db, schoolId: string): Promise<PosterView[]> {
  const rows = await db.schoolPoster.findMany({
    where: { schoolId },
    orderBy: [{ createdAt: 'desc' }],
  });
  return rows.map(toView);
}

export interface CreatePosterResult {
  poster: PosterView;
  /** True when polish was requested but failed — the poster was still
   * created from the admin's own text. */
  polishFailed: boolean;
}

export async function createPoster(
  db: Db,
  schoolId: string,
  createdBy: string | null,
  input: unknown,
  opts: { schoolName?: string; polishFn?: typeof polishPosterText } = {},
): Promise<CreatePosterResult> {
  const parsed = CreatePosterSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw ApiError.validation(first ? `${first.path.join('.') || 'poster'}: ${first.message}` : 'Invalid poster.');
  }
  const { title, body, design, polish, source_announcement_id } = parsed.data;
  let finalTitle = title;
  let finalBody = body;
  let polished = false;
  let polishFailed = false;
  assertPosterImage(design);
  let designOut = normalizeDesign(design);
  if (polish) {
    if (!geminiConfigured()) {
      throw ApiError.validation('Gemini key is not connected — add it in Settings to use AI polish.');
    }
    try {
      const polishedText = await (opts.polishFn ?? polishPosterText)({
        title,
        body,
        schoolName: opts.schoolName ?? '',
      });
      designOut = { ...designOut, original: { title, body } };
      finalTitle = polishedText.title;
      finalBody = polishedText.body;
      polished = true;
    } catch {
      // Poster must work even if polish fails: keep the admin's text.
      polishFailed = true;
    }
  }
  const row = await db.schoolPoster.create({
    data: {
      schoolId,
      title: finalTitle,
      body: finalBody,
      design: designOut,
      polished,
      ...(source_announcement_id ? { sourceAnnouncementId: source_announcement_id } : {}),
      ...(createdBy ? { createdBy } : {}),
    },
  });
  return { poster: toView(row), polishFailed };
}

export async function updatePoster(
  db: Db,
  schoolId: string,
  id: string,
  input: unknown,
): Promise<PosterView> {
  const parsed = UpdatePosterSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw ApiError.validation(first ? `${first.path.join('.') || 'poster'}: ${first.message}` : 'Invalid poster.');
  }
  const existing = await db.schoolPoster.findFirst({ where: { id, schoolId } });
  if (!existing) throw ApiError.notFound('Poster not found');
  const data: Record<string, unknown> = {};
  if (parsed.data.title !== undefined) data.title = parsed.data.title;
  if (parsed.data.body !== undefined) data.body = parsed.data.body;
  if (parsed.data.design !== undefined) {
    // Merge the RAW patch over the stored design, then normalise once:
    // normalising the patch alone would re-default its missing fields
    // (e.g. size) and clobber the stored values. An explicit '' imageUrl
    // clears a stored image (normalise drops it); omitting the key
    // keeps the stored image.
    assertPosterImage(parsed.data.design);
    data.design = normalizeDesign({ ...normalizeDesign(existing.design), ...(parsed.data.design as Record<string, unknown>) });
  }
  const row = await db.schoolPoster.update({ where: { id }, data });
  return toView(row);
}

export async function regeneratePoster(
  db: Db,
  schoolId: string,
  id: string,
  input: { polish?: boolean },
  opts: { schoolName?: string; polishFn?: typeof polishPosterText } = {},
): Promise<CreatePosterResult> {
  const existing = await db.schoolPoster.findFirst({ where: { id, schoolId } });
  if (!existing) throw ApiError.notFound('Poster not found');
  if (!input.polish) {
    throw ApiError.validation('Regenerate needs AI polish — nothing else changes.');
  }
  if (!geminiConfigured()) {
    throw ApiError.validation('Gemini key is not connected — add it in Settings to regenerate with AI.');
  }
  const design = normalizeDesign(existing.design);
  try {
    const polishedText = await (opts.polishFn ?? polishPosterText)({
      title: existing.title,
      body: existing.body,
      schoolName: opts.schoolName ?? '',
    });
    const history = [...(design.history ?? []), { title: existing.title, body: existing.body }].slice(-5);
    const row = await db.schoolPoster.update({
      where: { id },
      data: {
        title: polishedText.title,
        body: polishedText.body,
        polished: true,
        design: { ...design, original: design.original ?? { title: existing.title, body: existing.body }, history },
      },
    });
    return { poster: toView(row), polishFailed: false };
  } catch {
    // Keep the current text; the admin can retry.
    return { poster: toView(existing), polishFailed: true };
  }
}

export async function deletePoster(db: Db, schoolId: string, id: string): Promise<{ deleted: true }> {
  const existing = await db.schoolPoster.findFirst({ where: { id, schoolId } });
  if (!existing) throw ApiError.notFound('Poster not found');
  await db.schoolPoster.delete({ where: { id } });
  return { deleted: true as const };
}
