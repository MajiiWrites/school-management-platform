// Vision-LLM OCR for result-sheet photos (2026-12-04, Majid's "Han").
// Mirrors the PROVEN student-list vision pattern (vision.ts, H3): the
// SAME Gemini REST call, key from GEMINI_API_KEY only, strict-JSON
// responseSchema, temperature 0, 3 attempts with backoff. The ONLY
// provider call lives in vision.ts (`runVisionModel`, generalised to
// take a prompt + schema) — this file holds the result-sheet schema,
// prompt, ingestion, and garbage gate. Without a key the Tesseract
// path runs exactly as before; Tesseract is never removed.
//
// Why this exists: on 2026-12-04 a CLEAN typed result-sheet table
// (Roll/Name/Father/Obt/Total/%/Grade/Position, 7 rows) went through
// the Tesseract path and came back as 6 junk rows parsed from the
// title/subtitle lines ("Resul", "Mont", "2026", "40520"), "No
// heading row was found", zero student rows. A vision model reads
// the table structure directly, so title lines never become rows.
//
// Standing rules, same as the student-list path:
// - Copy spelling exactly as printed; never correct/translate.
// - One printed row = one row; never invent/split/duplicate.
// - An unreadable number becomes null with low confidence, NEVER
//   guessed. The MODEL must not recompute percentages; server-side
//   derivation (finalize, shared with the Tesseract parser) only
//   fills a percentage the sheet did not print.
// - The computed-grade-wins rule stays server-side in
//   results/service.ts and is untouched by this file.
// - The garbage gate is conservative: it fires only on obvious
//   garbage. A messy-but-real read is warned about, never gated.
import { z } from 'zod';
import {
  runVisionModel,
  createVisionRunner,
  prepareVisionImage,
  VisionResponseError,
  VISION_UNREADABLE_MESSAGE,
  VISION_LOW_CONFIDENCE,
} from './vision.js';
import {
  finalize as finalizeResultRows,
  isLowConfidence,
  type ParsedResultRow,
  type ParsedResultSheet,
} from './resultSheets.js';
import type { PreprocessResult } from './ocr-engine.js';

/** The model returned something that is not strict-JSON-per-schema. */
export { VisionResponseError };

// ---------------------------------------------------------------------------
// Strict-JSON model response. Numbers arrive as JSON numbers; a numeric
// STRING is also accepted and coerced in ingestion (a model that
// quotes "432" must not nuke the whole read). Null = unreadable cell.
// Unknown keys are stripped (Zod default).
// ---------------------------------------------------------------------------

const numericField = z.union([z.number(), z.string(), z.null()]).optional();

/**
 * Subject marks, in EITHER shape the model may return:
 * - PREFERRED (what the responseSchema asks for): an ARRAY of
 *   {subject, marks} entries. A free-form OBJECT is what the model
 *   handled poorly live (2026-12-04: subject columns came back with
 *   subject_marks {} and every mark null — silent data loss).
 * - DEFENSIVE fallback: the old free-form OBJECT {Subject: marks}.
 *   An object-shaped reply must still map correctly, never silently
 *   drop. Ingestion normalises both to the same object shape.
 */
const SubjectMarksField = z
  .union([
    z.array(
      z.object({
        subject: z.string(),
        marks: z.union([z.number(), z.string(), z.null()]),
      }),
    ),
    z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
  ])
  .nullable()
  .optional();

const ResultVisionRowSchema = z.object({
  roll_no: numericField,
  student_name: z.string(),
  father_name: z.string().nullable().optional(),
  subject_marks: SubjectMarksField,
  obtained_marks: numericField,
  total_marks: numericField,
  percentage: numericField,
  grade: z.string().nullable().optional(),
  position: numericField,
  remarks: z.string().nullable().optional(),
  confidence: z.union([z.number(), z.record(z.string(), z.number()), z.null()]).optional(),
});

const ResultVisionResponseSchema = z.object({
  headings: z.array(z.string()).nullable().optional(),
  rows: z.array(ResultVisionRowSchema).max(200),
});

export type ResultVisionModelRow = z.infer<typeof ResultVisionRowSchema>;

/**
 * Validate a raw model response against the strict schema. Throws
 * VisionResponseError on malformed JSON, a non-object response, a
 * missing/non-array `rows`, or any row that fails the row schema.
 * Never fabricates: no defaults beyond the schema's own optionality.
 */
export function parseResultVisionResponse(raw: unknown): { headings: string[]; rows: ResultVisionModelRow[] } {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new VisionResponseError('Vision model did not return valid JSON.');
    }
  }
  const parsed = ResultVisionResponseSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new VisionResponseError(
      `Vision model response failed validation: ${first ? `${first.path.join('.') || '(root)'}: ${first.message}` : 'unknown shape'}.`,
    );
  }
  const headings = (parsed.data.headings ?? []).map((h) => h.trim()).filter((h) => h !== '').slice(0, 50);
  return { headings, rows: parsed.data.rows };
}

// ---------------------------------------------------------------------------
// Ingestion: validated model rows -> ParsedResultRow (the SAME shape the
// Tesseract parser produces, so the review screen is unchanged).
// ---------------------------------------------------------------------------

export interface IngestedResultVisionRows {
  rows: ParsedResultRow[];
  /** Model rows dropped for having no name (reported in warnings). */
  droppedEmpty: number;
  /** Title/header-echo rows dropped (reported in warnings). */
  titleEchoDropped: number;
  /** Cells present but unreadable (kept, value null). */
  unreadableNumbers: number;
}

/** A numeric cell: a JSON number, or a numeric string. Anything else
 * (letters, symbols, a negative mark) is unreadable -> null, never
 * guessed. Absent/empty is "no value", not unreadable. */
function coerceNumber(raw: unknown): { value: number | null; unreadable: boolean } {
  if (raw === null || raw === undefined) return { value: null, unreadable: false };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { value: null, unreadable: true };
    return { value: raw, unreadable: false };
  }
  if (typeof raw === 'string') {
    const t = raw.replace(/[,\s%]/g, '').trim();
    if (t === '') return { value: null, unreadable: false };
    if (/^-?\d+(\.\d+)?$/.test(t)) {
      const n = Number(t);
      if (!Number.isFinite(n) || n < 0) return { value: null, unreadable: true };
      return { value: n, unreadable: false };
    }
    return { value: null, unreadable: true };
  }
  return { value: null, unreadable: true };
}

/** Words that can only be a heading/title line, never a student name:
 * the parser's heading vocabulary plus title words and month names. A
 * row whose name consists ONLY of these words (plus an optional year)
 * and which carries no marks at all is a header echo, not a student. */
const TITLE_WORDS = new Set([
  'roll', 'sr', 'no', 'number', 'student', 'name', 'father', 'obtained', 'obt',
  'total', 'max', 'marks', 'mark', 'percent', 'percentage', 'grade', 'position',
  'pos', 'rank', 'remarks', 'remark', 'result', 'sheet', 'monthly', 'test',
  'exam', 'class', 'section', 'school', 'subject', 'subjects', 's', 'o',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
]);

function isTitleEcho(name: string): boolean {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9%\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w !== '');
  if (words.length === 0) return false;
  return words.every((w) => TITLE_WORDS.has(w) || /^\d{4}$/.test(w) || w === '%');
}

function cleanGrade(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const g = raw.replace(/[^A-Za-z+\-]/g, '').toUpperCase();
  return g || null;
}

const CONFIDENCE_FIELDS = [
  'roll_no',
  'student_name',
  'father_name',
  'obtained_marks',
  'total_marks',
  'percentage',
  'grade',
  'position',
  'remarks',
] as const;

/** Marks payload fields: absence here means the cell is blank and
 * must read as low confidence (see expandConfidence). */
const MARK_CONFIDENCE_FIELDS: readonly string[] = [
  'obtained_marks',
  'total_marks',
  'percentage',
  'grade',
  'position',
];

function expandConfidence(
  modelRow: ResultVisionModelRow,
  present: Record<string, boolean>,
): Record<string, number> {
  const conf: Record<string, number> = {};
  const clamp = (n: number): number => Math.min(1, Math.max(0, n));
  const perField =
    modelRow.confidence && typeof modelRow.confidence === 'object' && !Array.isArray(modelRow.confidence)
      ? (modelRow.confidence as Record<string, unknown>)
      : null;
  const rowLevel = typeof modelRow.confidence === 'number' ? clamp(modelRow.confidence) : null;
  for (const field of CONFIDENCE_FIELDS) {
    const explicit = perField?.[field];
    if (typeof explicit === 'number' && Number.isFinite(explicit)) conf[field] = clamp(explicit);
    // An absent MARKS cell is never confident, even when the model
    // reports high row-level confidence: a blank-marks row (e.g. an
    // absent student) must still highlight in review. Row-level
    // confidence applies only to marks cells that are actually
    // present. Absence of remarks/father/roll is common (optional
    // columns) and must not tank confidence — those keep the
    // row-level/default value below.
    else if (!present[field] && MARK_CONFIDENCE_FIELDS.includes(field)) conf[field] = 0.3;
    else if (rowLevel !== null) conf[field] = rowLevel;
    else conf[field] = present[field] ? 0.9 : 0.3;
  }
  return conf;
}

/**
 * Normalise the model's subject marks to one {label: rawMark} map,
 * whichever shape arrived: the preferred ARRAY of {subject, marks}
 * entries, or the legacy free-form OBJECT. A duplicate label in the
 * array form keeps the LAST entry. Entries with a blank label or no
 * marks value are skipped here (the caller treats a null/blank mark
 * exactly as the object form always did: skipped, never guessed).
 */
function normalizeSubjectMarks(
  raw: ResultVisionModelRow['subject_marks'],
): Record<string, unknown> {
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const label = item.subject.replace(/\s+/g, ' ').trim();
      if (!label) continue;
      out[label] = item.marks ?? null;
    }
    return out;
  }
  if (raw && typeof raw === 'object') return raw;
  return {};
}

export function ingestResultVisionRows(modelRows: ResultVisionModelRow[]): IngestedResultVisionRows {
  const rows: ParsedResultRow[] = [];
  let droppedEmpty = 0;
  let titleEchoDropped = 0;
  let unreadableNumbers = 0;

  for (const m of modelRows) {
    const name = m.student_name.replace(/\s+/g, ' ').trim();
    if (!name) {
      droppedEmpty += 1;
      continue;
    }
    const fatherName = (m.father_name ?? '').replace(/\s+/g, ' ').trim() || null;
    const roll = coerceNumber(m.roll_no ?? null);
    const obtained = coerceNumber(m.obtained_marks ?? null);
    const total = coerceNumber(m.total_marks ?? null);
    const percentage = coerceNumber(m.percentage ?? null);
    const position = coerceNumber(m.position ?? null);
    if (roll.unreadable || obtained.unreadable || total.unreadable || percentage.unreadable || position.unreadable) {
      unreadableNumbers += [roll, obtained, total, percentage, position].filter((c) => c.unreadable).length;
    }

    const subjectMarks: Record<string, number> = {};
    const extra: Record<string, string> = {};
    const subjectConf: Record<string, number> = {};
    for (const [label, rawMark] of Object.entries(normalizeSubjectMarks(m.subject_marks))) {
      const labelClean = label.replace(/\s+/g, ' ').trim();
      if (!labelClean) continue;
      if (rawMark === null || rawMark === undefined || (typeof rawMark === 'string' && rawMark.trim() === '')) continue;
      const coerced = coerceNumber(rawMark);
      if (coerced.value !== null) {
        subjectMarks[labelClean] = coerced.value;
        subjectConf[`subject:${labelClean}`] = 0.9;
      } else {
        extra[labelClean] = String(rawMark);
        subjectConf[`subject:${labelClean}`] = 0.3;
        unreadableNumbers += 1;
      }
    }

    const grade = cleanGrade(m.grade);
    const remarks = (m.remarks ?? '').replace(/\s+/g, ' ').trim() || null;

    // Header echo: a heading/title-only name carrying no marks, no
    // roll, no grade — the exact failure the Tesseract path showed
    // ("Resul", "Mont", "2026" as rows). Never a real student row:
    // a real row's name is never pure heading vocabulary.
    const hasNumericContent =
      roll.value !== null ||
      obtained.value !== null ||
      total.value !== null ||
      percentage.value !== null ||
      position.value !== null ||
      Object.keys(subjectMarks).length > 0 ||
      grade !== null;
    if (!hasNumericContent && isTitleEcho(name)) {
      titleEchoDropped += 1;
      continue;
    }

    const present: Record<string, boolean> = {
      roll_no: roll.value !== null,
      student_name: true,
      father_name: fatherName !== null,
      obtained_marks: obtained.value !== null,
      total_marks: total.value !== null,
      percentage: percentage.value !== null,
      grade: grade !== null,
      position: position.value !== null,
      remarks: remarks !== null,
    };
    const confidence = expandConfidence(m, present);
    for (const [k, v] of Object.entries(subjectConf)) confidence[k] = v;

    rows.push({
      roll_no: roll.value !== null ? Math.trunc(roll.value) : null,
      student_name: name,
      father_name: fatherName,
      subject_marks: subjectMarks,
      obtained_marks: obtained.value,
      total_marks: total.value,
      percentage: percentage.value,
      grade,
      position: position.value !== null ? Math.trunc(position.value) : null,
      remarks,
      extra,
      confidence,
      flags: [],
    });
  }

  // SAME flags + derivations as the Tesseract parser (finalize is
  // shared, so the two paths can never drift): missing_roll,
  // obtained_gt_total, duplicate_roll, percentage derived only when
  // the sheet did not print one, obtained summed from subjects only
  // when the sheet has no obtained column.
  const finalized: ParsedResultSheet = finalizeResultRows(rows, []);
  return { rows: finalized.rows, droppedEmpty, titleEchoDropped, unreadableNumbers };
}

export interface ResultVisionAssessment {
  gate: 'ok' | 'unreadable';
  warnings: string[];
}

/** A row carries result content when it has any of the actual result
 * payload: obtained marks, subject marks, a percentage, a grade, or
 * a position. A roll number or a total alone is NOT result content —
 * a row of only name + roll + total on a marks sheet is a degraded
 * read (the live 2026-12-04 subject-columns failure: every row had
 * roll/total but no marks at all, and the old gate let it through). */
function rowHasResultContent(row: ParsedResultRow): boolean {
  return (
    row.obtained_marks !== null ||
    Object.keys(row.subject_marks).length > 0 ||
    row.percentage !== null ||
    row.grade !== null ||
    row.position !== null
  );
}

/** Words that can only be an identity/title heading, never a numeric
 * or subject column — mirroring the Tesseract parser's heading
 * vocabulary (resultSheets.ts), English and Urdu. Anything else in a
 * heading is presumed a mark-bearing column (subject names are
 * free-form, so they cannot be enumerated). */
const IDENTITY_HEADING_WORDS = new Set([
  'roll', 'sr', 'no', 'number', 'student', 'name', 'father', 'remarks',
  'remark', 's', 'o', 'class', 'section', 'school', 'result', 'sheet',
  'monthly', 'test', 'exam', 'paper', 'term', 'session',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'رول', 'نمبر', 'شمار', 'طالب', 'علم', 'نام', 'والد', 'ولدیت', 'ریمارکس',
]);

const NUMERIC_HEADING_HINT = /\b(obt|obtained|total|max|marks?|percent|percentage|grade|position|pos|rank|score)\b/;

/** Urdu words that can only mean a numeric column (same vocabulary
 * as the Tesseract parser): حاصل کردہ = obtained, کل/کُل = total,
 * فیصد = percentage, گریڈ = grade, پوزیشن = position. */
const URDU_NUMERIC_WORDS = new Set(['حاصل', 'کردہ', 'کل', 'کُل', 'فیصد', 'گریڈ', 'پوزیشن']);

/**
 * True when the sheet's headings declare at least one numeric or
 * subject column: a heading carrying a numeric hint word (English or
 * Urdu), or any heading that is not purely identity/title vocabulary
 * (a subject name). Retained as an exported diagnostic helper; it is
 * NO LONGER a gate condition — since the 2026-12-04 fix the
 * all-null-marks gate fires regardless of headings, because the model
 * does not reliably return them (live run 1: headings [], every row's
 * marks null, and the old headings-conditioned rule let it through).
 */
export function headingsDeclareNumericColumns(headings: string[]): boolean {
  return headings.some((h) => {
    const tokens = [...(h.toLowerCase().match(/[a-z%]+/g) ?? []), ...(h.match(/[\u0600-\u06FF]+/g) ?? [])];
    if (tokens.length === 0) return false;
    if (tokens.some((w) => w === '%' || NUMERIC_HEADING_HINT.test(w) || URDU_NUMERIC_WORDS.has(w))) {
      return true;
    }
    return !tokens.every((w) => IDENTITY_HEADING_WORDS.has(w) || /^\d+$/.test(w));
  });
}

/**
 * Garbage gate (result vision path only). Fires ONLY on obvious
 * garbage: zero rows, >= 50% of rows with symbol-only names (no
 * letters at all), >= 50% of rows with fragment names (<= 2
 * letters), or — the 2026-12-04 silent-loss fix, made
 * headings-independent the same day — >= 50% of rows with NO result
 * content at all, REGARDLESS of whether the model returned headings:
 * the live run 1 proved the model does not reliably return headings
 * (headings [], every row's marks null), so conditioning this rule on
 * headings let a degraded read through to review. Anything else
 * passes with warnings — a real sheet with a few unreadable cells
 * must still reach review, and a single legitimately blank row (e.g.
 * an absent student) on an otherwise populated sheet is kept, with
 * low confidence and a warning.
 *
 * `headings` is accepted for call-site compatibility and is NOT
 * consulted by the gate.
 */
export function assessResultVisionRead(
  rows: ParsedResultRow[],
  stats: { droppedEmpty: number; titleEchoDropped: number; unreadableNumbers: number },
  headings: string[] = [],
): ResultVisionAssessment {
  void headings;
  const warnings: string[] = [];
  if (rows.length === 0) {
    return { gate: 'unreadable', warnings: [VISION_UNREADABLE_MESSAGE] };
  }
  const lettersOf = (name: string): string => name.replace(/[^A-Za-z\u0600-\u06FF]/g, '');
  const symbolOnly = rows.filter((r) => lettersOf(r.student_name).length === 0).length;
  const fragments = rows.filter((r) => lettersOf(r.student_name).length <= 2).length;
  if (symbolOnly / rows.length >= 0.5 || fragments / rows.length >= 0.5) {
    warnings.push(VISION_UNREADABLE_MESSAGE);
    return { gate: 'unreadable', warnings };
  }
  const emptyContent = rows.filter((r) => !rowHasResultContent(r)).length;
  if (emptyContent / rows.length >= 0.5) {
    warnings.push(VISION_UNREADABLE_MESSAGE);
    warnings.push(
      `${emptyContent} of ${rows.length} rows have no marks at all — the read looks incomplete.`,
    );
    return { gate: 'unreadable', warnings };
  }
  if (stats.titleEchoDropped > 0) {
    warnings.push(`${stats.titleEchoDropped} title/header line(s) ignored.`);
  }
  if (stats.droppedEmpty > 0) {
    warnings.push(`${stats.droppedEmpty} unclear line(s) ignored.`);
  }
  if (stats.unreadableNumbers > 0) {
    warnings.push(
      `${stats.unreadableNumbers} number(s) could not be read clearly — left blank, not guessed.`,
    );
  }
  if (emptyContent > 0) {
    warnings.push(`${emptyContent} row(s) have no marks at all — left blank, not guessed.`);
  }
  const missingObtained = rows.filter((r) => r.obtained_marks === null).length;
  if (missingObtained / rows.length >= 0.5) {
    warnings.push(`${missingObtained} of ${rows.length} rows have no obtained marks.`);
  }
  const lowConfidence = rows.filter((r) => isLowConfidence(r, VISION_LOW_CONFIDENCE)).length;
  if (lowConfidence > 0) {
    warnings.push(`${lowConfidence} row(s) read with low confidence — check against the photo.`);
  }
  return { gate: 'ok', warnings };
}

// ---------------------------------------------------------------------------
// Prompt + provider wiring (the HTTP layer is runVisionModel in
// vision.ts — this file only supplies the result-sheet prompt/schema).
// ---------------------------------------------------------------------------

/**
 * The exact spec rules, as the model prompt. The sheet's OWN headings
 * decide columns; unknown headings are subjects; percentages are
 * copied, never recomputed; unreadable numbers are null, never guessed.
 */
export const RESULT_VISION_MODEL_PROMPT = [
  'Read this photo of a handwritten or printed result sheet (a table of student marks). Return ONLY the JSON described by the response schema — no other text.',
  '',
  'Rules:',
  '- The sheet\'s OWN headings decide what each column means. Headings may be in English or Urdu. A heading that is not roll/name/father/obtained/total/percentage/grade/position/remarks is a SUBJECT name: return one entry in subject_marks for it, {"subject": "<the exact heading>", "marks": <the number or null>}. Return subject_marks as an ARRAY of {subject, marks} entries — never as a free-form object. If a subject mark cannot be read clearly, use marks: null, never guess.',
  '- Copy every name, subject name, and grade letter EXACTLY as printed (English, Urdu, or Roman Urdu). Never correct, translate, or re-spell a name.',
  '- One printed row is one row. Never invent, split, or duplicate a row. Ignore title lines, subtitles, and repeated header lines — they are not rows.',
  '- If a number cannot be read clearly, set it to null. Never guess or complete a number.',
  '- percentage is copied exactly as printed. Never recompute it from the marks.',
  '- confidence is your 0-to-1 confidence for that row (below 0.7 means unsure).',
].join('\n');

const RESULT_VISION_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    headings: { type: 'ARRAY', items: { type: 'STRING' } },
    rows: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          roll_no: { type: 'NUMBER' },
          student_name: { type: 'STRING' },
          father_name: { type: 'STRING' },
          // Subjects as an ARRAY of {subject, marks}: the free-form
          // OBJECT shape was handled poorly live (subject_marks {}
          // with every mark null). The parser still accepts the
          // object shape defensively (see SubjectMarksField).
          subject_marks: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                subject: { type: 'STRING' },
                marks: { type: 'NUMBER' },
              },
              required: ['subject', 'marks'],
            },
          },
          obtained_marks: { type: 'NUMBER' },
          total_marks: { type: 'NUMBER' },
          percentage: { type: 'NUMBER' },
          grade: { type: 'STRING' },
          position: { type: 'NUMBER' },
          remarks: { type: 'STRING' },
          confidence: { type: 'NUMBER' },
        },
        required: ['student_name'],
      },
    },
  },
  required: ['rows'],
};

export type VisionRunner = (preparedPath: string) => Promise<unknown>;

/** The result-sheet model call through the shared HTTP layer. */
export async function runResultVisionModel(preparedPath: string): Promise<unknown> {
  return runVisionModel(preparedPath, RESULT_VISION_MODEL_PROMPT, RESULT_VISION_RESPONSE_SCHEMA);
}

/**
 * The runner the results service uses: present only when the key is
 * configured, so without a key the Tesseract path runs exactly as
 * before and no provider call can happen. (The clerk-queue applier
 * calls uploadResultSheet with no opts, so the runner is resolved
 * inside the service call — the same env gate as the router-level
 * student-list injection, evaluated at call time.)
 */
export function createResultVisionRunner(): VisionRunner | undefined {
  if (!createVisionRunner()) return undefined;
  return runResultVisionModel;
}

export interface ResultVisionOutcome {
  headings: string[];
  rows: ParsedResultRow[];
  warnings: string[];
  gate?: 'unreadable';
  /** Raw model JSON (sliced), stored as the sheet's rawText for debugging. */
  rawText: string;
}

/** Marker recorded in warnings whenever the one gate retry was used,
 * so a re-read is visible in logs and on the review screen. */
export const VISION_GATE_RETRY_WARNING =
  'The photo was re-read once because the first read was unclear.';

interface ResultVisionAttempt {
  outcome: ResultVisionOutcome;
  /** True when the attempt produced an unreadable outcome for a
   * reason a second model call might fix: the gate fired, or the
   * reply was malformed. Provider/config/transport errors throw
   * out of the attempt instead and are never retried here. */
  retryable: boolean;
}

/** One model call + validate + ingest + gate. Never throws for a
 * fumbled read: gate-fired and malformed replies both come back as
 * the unreadable outcome (retryable); only provider/config errors
 * propagate. */
async function attemptResultVisionRead(
  runVision: VisionRunner,
  preparedPath: string,
): Promise<ResultVisionAttempt> {
  const raw = await runVision(preparedPath);
  let model: { headings: string[]; rows: ResultVisionModelRow[] };
  try {
    model = parseResultVisionResponse(raw);
  } catch (err) {
    if (err instanceof VisionResponseError) {
      // Malformed model output reads as an unreadable photo.
      return {
        outcome: { headings: [], rows: [], warnings: [VISION_UNREADABLE_MESSAGE], gate: 'unreadable', rawText: '' },
        retryable: true,
      };
    }
    throw err;
  }
  const ingested = ingestResultVisionRows(model.rows);
  const assessment = assessResultVisionRead(
    ingested.rows,
    {
      droppedEmpty: ingested.droppedEmpty,
      titleEchoDropped: ingested.titleEchoDropped,
      unreadableNumbers: ingested.unreadableNumbers,
    },
    model.headings,
  );
  if (assessment.gate === 'unreadable') {
    return {
      outcome: { headings: [], rows: [], warnings: assessment.warnings, gate: 'unreadable', rawText: '' },
      retryable: true,
    };
  }
  const rawText = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 20000);
  return {
    outcome: { headings: model.headings, rows: ingested.rows, warnings: assessment.warnings, rawText },
    retryable: false,
  };
}

/**
 * Run the full vision read for one result-sheet photo: prepare, call,
 * validate, ingest, gate — plus ONE retry when the first read comes
 * back unreadable (gate fired or malformed reply). The retry uses the
 * same prepared image and the same prompt/schema, lives ONLY in this
 * result path (the shared runVisionModel and the student-list path
 * are untouched), and adds at most one extra model call: provider /
 * transport retries (3 attempts, backoff) stay inside runVisionModel
 * and never stack beyond that. A retry that succeeds is used, with
 * the retry marker in warnings; two failed reads return the
 * unreadable outcome, also with the marker.
 *
 * Failure taxonomy (mirrors the student-list branch): provider/config/
 * transport errors PROPAGATE (the upload is marked 'failed' upstream
 * — the photo is not blamed for a provider error); a malformed model
 * reply or a fired gate returns the UNREADABLE outcome (zero rows +
 * the exact retake message + the gate flag), never junk rows.
 */
export async function processResultVisionImage(
  filePath: string,
  deps: { runVision: VisionRunner; prepareVisionImage?: (filePath: string) => Promise<PreprocessResult> },
): Promise<ResultVisionOutcome> {
  const vprep = deps.prepareVisionImage
    ? await deps.prepareVisionImage(filePath)
    : await prepareVisionImage(filePath);
  try {
    const first = await attemptResultVisionRead(deps.runVision, vprep.path);
    if (!first.retryable) return first.outcome;
    const second = await attemptResultVisionRead(deps.runVision, vprep.path);
    return {
      ...second.outcome,
      warnings: [...second.outcome.warnings, VISION_GATE_RETRY_WARNING],
    };
  } finally {
    await vprep.cleanup();
  }
}
