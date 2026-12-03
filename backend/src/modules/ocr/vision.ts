// Vision-LLM OCR for student-list photos (2026-12-03, Majid's Part 1
// spec; provider decision 2026-12-03 21:52 PKT: Gemini, free tier).
// The LIVE call lives in exactly one function — `runVisionModel` below
// — and the key comes ONLY from the GEMINI_API_KEY environment
// variable (Render env, set by Majid; never in code, chat, or files).
// The router injects the runner only when the key is present, so
// without a key the Tesseract path runs exactly as before. The model
// name is overridable via GEMINI_VISION_MODEL without a code change.
//
// Design (unchanged from the prep):
// - Vision input is NOT the Tesseract prep: colour JPEG, EXIF-rotated,
//   2000px cap, NO OSD deskew (the OSD >= 1 flip is a proven root cause
//   of the 15-junk-row failure; a vision model reads orientation
//   itself), NO grayscale (colour cues matter for ruled lines/ink).
// - The model must return STRICT JSON only. Unknown keys are STRIPPED
//   (models chatter; content-level garbage is the gate's job, not the
//   schema's). The schema never accepts a phone at face value: every
//   phone goes through the existing normaliser, which can never pad or
//   invent a digit (a 10-digit photo number stays missing).
// - Rolls are NEVER trusted from the model: `assignSerialRolls` runs
//   server-side (serial-order rule, H2 — photo order only, continuing
//   after the class max), exactly as both Tesseract paths do.
// - Duplicate flagging reuses the ONE shared implementation
//   (`flagDuplicates` from table.ts) — no fourth copy of the rule.
// - The garbage gate is conservative on purpose: it fires only on
//   obvious garbage (no rows, absurd row count, symbol-only /
//   fragment names). A messy-but-real read is warned about, never
//   gated. Dropped rows are always reported in `warnings[]` — the gate
//   never silently drops a row the model returned.
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { unlink, readFile } from 'node:fs/promises';
import sharp from 'sharp';
import {
  assignSerialRolls,
  type ExistingStudent,
  type ParsedRow,
} from './parser.js';
import { flagDuplicates } from './table.js';
import { normalizePkPhone } from './phone.js';
import { isMissingPhoneValue } from './service.js';
import type { PreprocessResult } from './ocr-engine.js';

/** Width cap for the image sent to a vision model (spec Part 1.2). */
export const VISION_PREP_MAX_WIDTH = 2000;
/** Row-count bound: a class-list photo with more rows is garbage by
 * construction (real classes here are far smaller). The gate also
 * enforces this, so a schema rejection and a gate firing agree. */
export const VISION_MAX_ROWS = 200;
/** Low-confidence threshold, matching the results module's
 * `isLowConfidence` (resultSheets.ts). Below this, the review screen
 * highlights the row so the admin checks it against the photo. */
export const VISION_LOW_CONFIDENCE = 0.7;
/** Exact user-facing wording from the spec for an unreadable photo. */
export const VISION_UNREADABLE_MESSAGE = 'Photo could not be read, retake or upload a clearer one';

/**
 * Prepare an uploaded photo for a vision model: EXIF auto-rotate,
 * downscale to <= 2000px, colour JPEG. Never throws: on any error the
 * original file is returned with skipped: true (same discipline as
 * `preprocessImage`). No OSD, no grayscale — see the file header.
 */
export async function prepareVisionImage(filePath: string): Promise<PreprocessResult> {
  const noop = async (): Promise<void> => {};
  try {
    const tmpFiles: string[] = [];
    const cleanup = async (): Promise<void> => {
      for (const f of tmpFiles) {
        try {
          await unlink(f);
        } catch {
          /* already gone */
        }
      }
    };
    const applied: string[] = [];
    const meta = await sharp(filePath).metadata();
    if (meta.width && meta.width > VISION_PREP_MAX_WIDTH) applied.push(`downscale:${VISION_PREP_MAX_WIDTH}`);
    const out = join(tmpdir(), `smp-vision-${randomUUID()}.jpg`);
    await sharp(filePath)
      .rotate()
      .resize({ width: VISION_PREP_MAX_WIDTH, withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toFile(out);
    tmpFiles.push(out);
    applied.push('vision-jpeg');
    return { path: out, applied, skipped: false, cleanup };
  } catch {
    return { path: filePath, applied: [], skipped: true, cleanup: noop };
  }
}

// ---------------------------------------------------------------------------
// Strict-JSON model response: {"rows":[{"name","parent_name","phone","roll","confidence"}]}
// `roll` is accepted for validation only and IGNORED for assignment (H2).
// `phone` is the model's raw reading; normalisation happens in ingestion.
// Unknown keys are stripped (Zod default). `confidence` is per-row, 0..1.
// ---------------------------------------------------------------------------

const VisionRowSchema = z.object({
  name: z.string(),
  parent_name: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  roll: z.number().int().nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
});

const VisionResponseSchema = z.object({
  rows: z.array(VisionRowSchema).max(VISION_MAX_ROWS),
});

export type VisionModelRow = z.infer<typeof VisionRowSchema>;

/** The model returned something that is not strict-JSON-per-schema. This
 * is a READ failure (garbage gate), never a provider/config failure:
 * the service stores the unreadable outcome instead of 'failed'. */
export class VisionResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisionResponseError';
  }
}

/**
 * Validate a raw model response (parsed JSON, or a JSON string) against
 * the strict schema. Throws VisionResponseError on malformed JSON, a
 * non-object response, a missing/non-array `rows`, or any row that
 * fails the row schema. Never fabricates: no defaults are invented for
 * missing fields beyond the schema's own optionality.
 */
export function parseVisionResponse(raw: unknown): VisionModelRow[] {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new VisionResponseError('Vision model did not return valid JSON.');
    }
  }
  const parsed = VisionResponseSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new VisionResponseError(
      `Vision model response failed validation: ${first ? `${first.path.join('.') || '(root)'}: ${first.message}` : 'unknown shape'}.`,
    );
  }
  return parsed.data.rows;
}

function maskOf(normalized: string): string {
  const digits = normalized.replace(/\D/g, '');
  return `+92 3XX XXXX${digits.slice(-3)}`;
}

export interface IngestedVisionRows {
  rows: ParsedRow[];
  /** Model rows dropped for having no name (reported in warnings). */
  droppedEmpty: number;
  /** Rows whose phone was present but unreadable (kept, phone null). */
  unreadablePhones: number;
}

/**
 * Ingest validated model rows into ParsedRows, applying the standing
 * rules in the same order as the Tesseract paths:
 *   1. names verbatim (whitespace collapsed + trimmed only — the
 *      exact-spelling rule; never corrected/translated);
 *   2. phones through the normaliser + missing-value tokens (a short
 *      number, e.g. Faheem's 10-digit photo number, normalises to null
 *      — NEVER padded or guessed);
 *   3. serial-order rolls server-side (model `roll` ignored);
 *   4. exact-triple duplicate flagging via the shared implementation,
 *      against the SCHOOL-wide list (triples) with class-scoped rolls.
 * Empty-name rows are dropped and counted (the count is reported, never
 * silent). `schoolExisting` defaults to `existing` when the caller has
 * no school-wide list (back-compat for old fakes).
 */
export function ingestVisionRows(
  modelRows: VisionModelRow[],
  existing: ExistingStudent[],
  schoolExisting: ExistingStudent[] = existing,
): IngestedVisionRows {
  const rows: ParsedRow[] = [];
  let droppedEmpty = 0;
  let unreadablePhones = 0;
  for (const m of modelRows) {
    const name = m.name.replace(/\s+/g, ' ').trim();
    if (!name) {
      droppedEmpty += 1;
      continue;
    }
    const parent_name = (m.parent_name ?? '').replace(/\s+/g, ' ').trim() || null;
    let parent_phone: string | null = null;
    if (!isMissingPhoneValue(m.phone ?? null)) {
      parent_phone = normalizePkPhone(m.phone!);
      if (!parent_phone) unreadablePhones += 1;
    }
    rows.push({
      name,
      roll_no: null,
      parent_phone,
      parent_phone_masked: parent_phone ? maskOf(parent_phone) : null,
      parent_name,
      confidence: m.confidence ?? undefined,
    });
  }
  assignSerialRolls(rows, existing);
  return { rows: flagDuplicates(rows, existing, schoolExisting), droppedEmpty, unreadablePhones };
}

export interface VisionReadAssessment {
  gate: 'ok' | 'unreadable';
  warnings: string[];
}

/**
 * Garbage gate (vision path only). Fires ONLY on obvious garbage:
 * zero rows, or >= 50% of rows with symbol-only names (no letters at
 * all), or >= 50% of rows with fragment names (<= 2 letters). Anything
 * else passes with warnings: phone coverage, dropped rows, and
 * low-confidence rows are reported, never gated — a real list with few
 * numbers must still reach review.
 */
export function assessVisionRead(
  rows: ParsedRow[],
  stats: { droppedEmpty: number; unreadablePhones: number },
): VisionReadAssessment {
  const warnings: string[] = [];
  if (rows.length === 0) {
    return { gate: 'unreadable', warnings: [VISION_UNREADABLE_MESSAGE] };
  }
  const lettersOf = (name: string): string => name.replace(/[^A-Za-z\u0600-\u06FF]/g, '');
  const symbolOnly = rows.filter((r) => lettersOf(r.name).length === 0).length;
  const fragments = rows.filter((r) => lettersOf(r.name).length <= 2).length;
  if (symbolOnly / rows.length >= 0.5 || fragments / rows.length >= 0.5) {
    warnings.push(VISION_UNREADABLE_MESSAGE);
    return { gate: 'unreadable', warnings };
  }
  const missingPhones = rows.filter((r) => !r.parent_phone).length;
  if (missingPhones / rows.length >= 0.5) {
    warnings.push(
      `${missingPhones} of ${rows.length} rows have no parent number — the photo may not have read clearly. Check every name and number against the photo before confirming, or retake the photo.`,
    );
  }
  if (stats.droppedEmpty > 0) {
    warnings.push(`${stats.droppedEmpty} unclear line(s) from the photo were ignored. Check the photo for missing students.`);
  }
  if (stats.unreadablePhones > 0) {
    warnings.push(
      `${stats.unreadablePhones} row(s) had a parent number that could not be read clearly — the number was left blank rather than guessed. Check them against the photo.`,
    );
  }
  const lowConfidence = rows.filter(
    (r) => r.confidence !== undefined && r.confidence !== null && r.confidence < VISION_LOW_CONFIDENCE,
  ).length;
  if (lowConfidence > 0) {
    warnings.push(
      `${lowConfidence} row(s) were read with low confidence and are highlighted — check them against the photo before confirming.`,
    );
  }
  return { gate: 'ok', warnings };
}

// ---------------------------------------------------------------------------
// Live Gemini call (H3, decided 2026-12-03: Gemini free tier). This is
// the ONLY place a provider is called. The key is read from the
// GEMINI_API_KEY environment variable at call time and is never
// logged, never included in any error, and never leaves this process
// except as the auth header of the provider request itself.
// ---------------------------------------------------------------------------

/** Environment variable carrying the Gemini API key (Render env). */
export const VISION_API_KEY_ENV = 'GEMINI_API_KEY';
/** Environment variable overriding the vision model id. */
export const VISION_MODEL_ENV = 'GEMINI_VISION_MODEL';
/** Default vision model: Flash-Lite (chosen 2026-12-03 after the
 * Flash default returned HTTP 503 "high demand" on the free tier;
 * Lite carries higher free-tier limits per third-party tables,
 * unverified). Verify against the provider's model list if the
 * smoke test 404s — change GEMINI_VISION_MODEL, no code change. */
export const VISION_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const VISION_REQUEST_TIMEOUT_MS = 60_000;
const VISION_MAX_ATTEMPTS = 3;

/** The key is missing/unset: a config failure, never a photo failure. */
export class VisionConfigError extends Error {
  constructor() {
    super(`Vision OCR is not configured: ${VISION_API_KEY_ENV} is not set.`);
    this.name = 'VisionConfigError';
  }
}

/** The provider refused or failed the call (transport/rate-limit). */
export class VisionProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisionProviderError';
  }
}

/**
 * The exact spec rules, as the model prompt. Mirrors the ingestion
 * rules in this file so the model's output needs no second-guessing:
 * verbatim spelling, one written line = one row, column meanings,
 * unreadable phone -> null (never guessed).
 */
export const VISION_MODEL_PROMPT = [
  'Read this photo of a handwritten or printed student list. Return ONLY the JSON described by the response schema — no other text.',
  '',
  'Rules:',
  '- Copy every name EXACTLY as written (English, Urdu, or Roman Urdu). Never correct, translate, or re-spell a name.',
  '- One written line is one row. Never invent, split, or duplicate a row.',
  '- Columns: with 2 columns the columns are Name + Phone; with 3 columns they are Name + Parent Name + Phone.',
  '- If a phone number cannot be read clearly, set phone to null. Never guess or complete a number.',
  '- roll is the written serial number if one is visible, otherwise null.',
  '- confidence is your 0-to-1 confidence for that row (below 0.7 means unsure).',
].join('\n');

const VISION_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    rows: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          parent_name: { type: 'STRING' },
          phone: { type: 'STRING' },
          roll: { type: 'INTEGER' },
          confidence: { type: 'NUMBER' },
        },
        required: ['name'],
      },
    },
  },
  required: ['rows'],
};

function visionMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.heic') return 'image/heic';
  if (ext === '.heif') return 'image/heif';
  return 'image/jpeg';
}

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

/**
 * Call the Gemini vision model with the prepared image and return the
 * model's RAW response: the parsed JSON object on success, or the raw
 * text when the model did not return parseable JSON (the service's
 * parseVisionResponse then turns that into the unreadable outcome —
 * a malformed model reply is never thrown as a provider failure).
 * Provider/config/transport failures throw VisionConfigError /
 * VisionProviderError and mark the upload 'failed' upstream.
 */
export async function runVisionModel(preparedPath: string): Promise<unknown> {
  const apiKey = process.env[VISION_API_KEY_ENV];
  if (!apiKey) throw new VisionConfigError();
  const model = process.env[VISION_MODEL_ENV] || VISION_DEFAULT_MODEL;
  const imageBase64 = (await readFile(preparedPath)).toString('base64');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { text: VISION_MODEL_PROMPT },
          { inline_data: { mime_type: visionMimeType(preparedPath), data: imageBase64 } },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: VISION_RESPONSE_SCHEMA,
      temperature: 0,
      maxOutputTokens: 8192,
    },
  });

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= VISION_MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal: AbortSignal.timeout(VISION_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Transport failure (DNS, socket, timeout): retryable.
      lastError = new VisionProviderError(`Vision provider request failed: ${err instanceof Error ? err.message : 'network error'}`);
      if (attempt < VISION_MAX_ATTEMPTS) await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      let envelope: { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> }; finishReason?: string }>; promptFeedback?: { blockReason?: string } };
      try {
        envelope = JSON.parse(text) as typeof envelope;
      } catch {
        return text;
      }
      if (envelope.promptFeedback?.blockReason) {
        throw new VisionProviderError(`Vision provider refused the image (${envelope.promptFeedback.blockReason}).`);
      }
      const candidate = envelope.candidates?.[0];
      const partText = candidate?.content?.parts?.[0]?.text;
      if (typeof partText !== 'string') {
        throw new VisionProviderError(
          `Vision provider returned no readable text${candidate?.finishReason ? ` (finishReason ${candidate.finishReason})` : ''}.`,
        );
      }
      try {
        return JSON.parse(partText);
      } catch {
        return partText;
      }
    }
    const detail = providerMessage(text);
    const message = `Vision provider returned HTTP ${res.status}${detail ? `: ${detail}` : ''}.`;
    if (res.status === 429 || res.status >= 500) {
      lastError = new VisionProviderError(message);
      if (attempt < VISION_MAX_ATTEMPTS) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 20_000) : 2000 * attempt;
        await sleep(waitMs);
        continue;
      }
      throw lastError;
    }
    throw new VisionProviderError(message);
  }
  throw lastError ?? new VisionProviderError('Vision provider request failed.');
}

/**
 * The runner the router injects into OcrService: present only when the
 * key is configured, so without a key the Tesseract path runs exactly
 * as before and no provider call can happen.
 */
export function createVisionRunner(): ((preparedPath: string) => Promise<unknown>) | undefined {
  if (!process.env[VISION_API_KEY_ENV]) return undefined;
  return runVisionModel;
}
