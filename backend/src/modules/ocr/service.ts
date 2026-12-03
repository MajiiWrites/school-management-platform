// OCR service: upload -> OCR -> parse -> review -> confirm-as-students.
// Depends on the narrow OcrDb interface (see below) so it can be unit-tested
// with a fake; prisma-adapter.ts maps the real Prisma client onto it.
// Multi-tenancy: every call is scoped by schoolId (never trust client input).
import { parseStudentList, type ParsedRow, type ExistingStudent } from './parser.js';
import {
  parseTableWords,
  tableRowsToText,
  parseTableTextLines,
} from './table.js';
import { normalizePkPhone, hashPhone, normalizeName } from './phone.js';
import {
  inspectImage,
  runTesseract,
  runTesseractTsv,
  preprocessImage,
  mergeDualPass,
  OcrUnavailableError,
  type OcrWord,
  type PreprocessResult,
} from './ocr-engine.js';
import {
  prepareVisionImage,
  parseVisionResponse,
  ingestVisionRows,
  assessVisionRead,
  VisionResponseError,
  VISION_UNREADABLE_MESSAGE,
} from './vision.js';
import { encryptPhone } from './crypto.js';

/**
 * SPEED (measured 2026-11-07 on the real 20-row table photo, this VM):
 * the old pipeline ran up to 4-5 sequential Tesseract invocations per
 * upload, each preprocessing the image again (sharp + an OSD Tesseract
 * run, ~1.3s) — table path 8.08s, text path 6.06s locally, ~3-3.5 min
 * live on the Render free tier. The fixes:
 * - ONE preprocess per upload (1000px downscale), shared by all passes.
 * - SINGLE-PASS OCR (2026-12-02): the second verification pass (a full
 *   extra Tesseract run with different settings, plus its confidence
 *   computation) is gone — the review screen is the safety net, and the
 *   pass agreed with the first read even on the rare single-letter
 *   misread, so it caught nothing. The table path is now one TSV read
 *   (plus a full-resolution retry only when no table is found at all);
 *   the text path is one English read (plus the Urdu read only for
 *   mixed/Urdu lists, as before).
 * - English-first text path: the Urdu pass runs only when the English
 *   pass leaves rows unparsed (mixed/Urdu lists).
 * - NO parallel Tesseract: measured 102.5s for two concurrent passes vs
 *   8.08s sequential — two Tesseract processes thrash the CPU (each
 *   spawns OpenMP threads). Sequential + fewer passes wins.
 * - One student-OCR at a time per server process (serial queue below):
 *   two concurrent uploads would thrash the same way.
 */
export const OCR_PREP_MAX_WIDTH = 1000;
export const OCR_PREP_FULL_WIDTH = 3000;

/**
 * "No number" markers: a list with no parent phone shows "-" in the Parent
 * Number field. "-" is NOT a phone — it is never validated, never
 * encrypted, never hashed, and never treated as a valid SMS number. A
 * student saved with "-" (or blank) has parentPhoneEnc = null, so the
 * Students/Parents views flag them 'missing' ("Missing number" list) and
 * the SMS sender skips them with reason 'missing_phone'. Never invent or
 * guess a number.
 */
export const MISSING_PHONE_TOKENS = new Set(['', '-', '—', '--', 'n/a', 'na', 'nil', 'none', 'no number']);

/** True when the value means "no parent number" (not a phone at all). */
export function isMissingPhoneValue(raw: string | null | undefined): boolean {
  if (raw == null) return true;
  return MISSING_PHONE_TOKENS.has(raw.trim().toLowerCase());
}

export { OcrUnavailableError };

export interface UploadRecord {
  id: string;
  school_id: string;
  class_id: string;
  file_path: string;
  /** 'reading' is the live progress stage (polled by the review page
   * while an upload runs); 'processing' is the initial state. */
  status: 'processing' | 'reading' | 'review' | 'saved' | 'failed';
  raw_text: string | null;
  /** Stored JSON of the finished result {rows, warnings, engine} — lets a
   * re-opened review show the same rows + warnings instead of re-parsing
   * raw_text (which drops them). Null for uploads finished before this
   * field existed. */
  result_json?: string | null;
}

export interface NewStudentInput {
  name: string;
  name_ur?: string | null;
  roll_no?: number | null;
  parent_name?: string | null;
  parent_name_ur?: string | null;
  parent_phone?: string | null; // raw; normalized + hashed by the service. "-" (or blank) = no number, never validated.
}

export interface OcrDb {
  getClass(schoolId: string, classId: string): Promise<{ id: string } | null>;
  listStudents(schoolId: string, classId: string): Promise<ExistingStudent[]>;
  /** School-wide list (all classes) for exact-triple duplicate flagging.
   * Optional for back-compat: callers fall back to `listStudents` when
   * absent (triple checks then stay class-scoped, as before). */
  listSchoolStudents?(schoolId: string): Promise<ExistingStudent[]>;
  createUpload(data: { school_id: string; class_id: string; file_path: string }): Promise<{ id: string }>;
  getUpload(schoolId: string, uploadId: string): Promise<UploadRecord | null>;
  /** Scoped update: only touches the upload when it belongs to `schoolId` (else throws 404). */
  updateUpload(schoolId: string, uploadId: string, data: { status?: UploadRecord['status']; raw_text?: string; result_json?: string }): Promise<void>;
  createStudents(
    schoolId: string,
    classId: string,
    rows: { name: string; name_ur: string | null; roll_no: number | null; parent_name: string | null; parent_name_ur: string | null; parent_phone_enc: string | null; parent_phone_hash: string | null }[],
  ): Promise<{ created: number }>;
  /** Scoped read of the upload's stored file path (for the image endpoint). */
  getUploadFile(schoolId: string, uploadId: string): Promise<{ file_path: string } | null>;  createAuditLog(entry: { school_id: string; actor_id: string | null; actor_type: string; action: string; entity: string; entity_id: string | null; details: Record<string, unknown> }): Promise<void>;
}

export interface UploadResult {
  upload_id: string;
  raw_text: string;
  rows: ParsedRow[];
  engine: string;
  warnings: string[];
  /** Authenticated image endpoint for the zoomable review view. */
  image_url: string;
  /** 'unreadable' when the garbage gate fired: the review screen must
   * show the retake message instead of a table. Absent otherwise. */
  gate?: 'unreadable';
}

export interface ConfirmResult {
  saved: number;
  skipped_duplicates: number;
  skipped: { row: NewStudentInput; reason: string }[];
}

/**
 * Phone encryption uses AES-256-GCM (crypto.ts, key from PHONE_ENC_KEY) per
 * contracts/SCHEMA.md. An encryptPhone override may be injected (e.g. the
 * shared backend lib/crypto.ts) — it must use the identical format.
 */
export class OcrService {
  constructor(
    private db: OcrDb,
    private opts: {
      encryptPhone?: (normalized: string) => string;
      /**
       * Override the ENGLISH text OCR pass (tests inject a stub;
       * production runs Tesseract `eng` psm 6 on the prepared file).
       * This is the single text pass — the Urdu pass runs only when the
       * English pass leaves rows unparsed (see runUrdOcr).
       */
      runOcr?: (filePath: string, preparedPath?: string) => Promise<{ raw_text: string; engine: string; warnings: string[] }>;
      /** Override the URDU text pass (tests inject a stub). */
      runUrdOcr?: (filePath: string, preparedPath?: string) => Promise<{ raw_text: string }>;
      /** Override the TABLE pass (TSV word boxes; tests inject a stub). */
      runTableOcr?: (filePath: string, preparedPath?: string) => Promise<OcrWord[]>;
      /**
       * Vision-model call (HOLD H3 prep): when present, the student-list
       * upload takes the vision branch instead of Tesseract. Receives the
       * vision-prepared image path and returns the model's RAW response
       * (parsed JSON or a JSON string) — validation, normalisation,
       * roll assignment, duplicate flagging and the garbage gate all run
       * in this service (see vision.ts). Production injects nothing
       * until the provider + key decision lands; tests inject a stub.
       * Provider/config/transport failures throw and mark the upload
       * 'failed'; malformed model output is a gate outcome, not a
       * failure (see runVisionBranch).
       */
      runVision?: (preparedPath: string) => Promise<unknown>;
      /** Override the vision image preparation (tests inject a stub). */
      prepareVisionImage?: (filePath: string) => Promise<PreprocessResult>;
      /** Override the pre-OCR image inspection (rotation warnings). */
      inspectImage?: (filePath: string) => Promise<string[]>;
      /** Override the one-per-upload preprocessing (tests inject a stub). */
      preprocessImage?: (filePath: string, opts?: { maxWidth?: number }) => Promise<PreprocessResult>;
    } = {},
  ) {}

  private encrypt(normalized: string): string {
    return this.opts.encryptPhone ? this.opts.encryptPhone(normalized) : encryptPhone(normalized);
  }

  private async prepare(filePath: string, maxWidth: number): Promise<PreprocessResult> {
    return this.opts.preprocessImage
      ? this.opts.preprocessImage(filePath, { maxWidth })
      : preprocessImage(filePath, { maxWidth });
  }

  /** English text pass on the shared prepared file. */
  private async ocr(filePath: string, preparedPath: string) {
    return this.opts.runOcr
      ? this.opts.runOcr(filePath, preparedPath)
      : runTesseract(filePath, 'eng', 180_000, '6', { preparedPath });
  }

  /** Urdu text pass on the shared prepared file (mixed/Urdu lists only). */
  private async ocrUrd(filePath: string, preparedPath: string): Promise<string> {
    if (this.opts.runUrdOcr) return (await this.opts.runUrdOcr(filePath, preparedPath)).raw_text;
    const res = await runTesseract(filePath, 'urd', 180_000, '6', { preparedPath });
    return res.raw_text;
  }

  private async tableOcr(filePath: string, preparedPath: string): Promise<OcrWord[]> {
    return this.opts.runTableOcr
      ? this.opts.runTableOcr(filePath, preparedPath)
      : runTesseractTsv(filePath, 'eng', '11', 180_000, { preparedPath });
  }

  /**
   * Serial queue: ONE student-OCR at a time per server process. Two
   * concurrent Tesseract runs thrash the CPU (measured 2026-11-07:
   * 102.5s for two parallel passes vs 8.08s sequential — each Tesseract
   * process spawns OpenMP threads) — uploads queue instead of slowing
   * each other down. The queue only gates the OCR work, never the HTTP
   * response: the route returns 202 immediately and the review page polls
   * the upload status (reading → review).
   */
  private static ocrQueue: Promise<void> = Promise.resolve();

  /** Create the upload record (class check + row) without running OCR. */
  async beginUpload(
    schoolId: string,
    classId: string,
    actorId: string | null,
    filePath: string,
  ): Promise<{ upload_id: string }> {
    const klass = await this.db.getClass(schoolId, classId);
    if (!klass) {
      const err = new Error('Class not found') as Error & { status?: number; code?: string };
      err.status = 404; err.code = 'NOT_FOUND';
      throw err;
    }
    const upload = await this.db.createUpload({ school_id: schoolId, class_id: classId, file_path: filePath });
    return { upload_id: upload.id };
  }

  /**
   * Run OCR on an existing upload record and store the result. Queued
   * behind any OCR already running on this process (see ocrQueue).
   * Marks the upload 'failed' on error (the route's background call
   * swallows the rejection — the status row is the signal).
   */
  async processUpload(
    schoolId: string,
    classId: string,
    actorId: string | null,
    uploadId: string,
    filePath: string,
  ): Promise<UploadResult> {
    const run = OcrService.ocrQueue.then(() =>
      this.doProcessUpload(schoolId, classId, actorId, uploadId, filePath),
    );
    OcrService.ocrQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doProcessUpload(
    schoolId: string,
    classId: string,
    actorId: string | null,
    uploadId: string,
    filePath: string,
  ): Promise<UploadResult> {
    try {
      const imageWarnings = this.opts.inspectImage
        ? await this.opts.inspectImage(filePath)
        : await inspectImage(filePath);
      const existing = await this.db.listStudents(schoolId, classId);
      // School-wide list for exact-triple flagging (a triple enrolled in
      // another class must still flag); rolls stay class-scoped via
      // `existing`. Falls back to the class list when the adapter has no
      // school-wide read (old fakes) — flagging then stays class-scoped.
      const schoolExisting = this.db.listSchoolStudents
        ? await this.db.listSchoolStudents(schoolId)
        : existing;
      const warnings = [...imageWarnings];
      let rows: ParsedRow[] = [];
      let raw_text = '';
      let engine = 'tesseract';

      await this.db.updateUpload(schoolId, uploadId, { status: 'reading' });

      // VISION branch (H3 prep): when a vision implementation is
      // injected, it replaces the whole Tesseract pipeline below. The
      // Tesseract path is untouched when no implementation is present.
      // `return await` on purpose: a bare `return` of the branch promise
      // would let a provider rejection bypass this method's catch (and
      // its 'failed' status write) — the rejection must be caught here.
      if (this.opts.runVision) {
        return await this.runVisionBranch(
          schoolId,
          classId,
          actorId,
          uploadId,
          filePath,
          imageWarnings,
          existing,
          schoolExisting,
        );
      }
      // Preprocess ONCE (1000px downscale) and share the prepared file
      // across every pass below — the old code preprocessed per pass
      // (sharp + an OSD Tesseract run each time, ~1.3s a go).
      const prep = await this.prepare(filePath, OCR_PREP_MAX_WIDTH);
      let fullPrep: PreprocessResult | null = null;
      const getFullPrep = async (): Promise<PreprocessResult> => {
        if (!fullPrep) fullPrep = await this.prepare(filePath, OCR_PREP_FULL_WIDTH);
        return fullPrep;
      };
      try {
        // 1. TABLE path first (bordered/column tables): the plain-text pass
        // (psm 6) returns EMPTY text for grid tables, so the line parser saw
        // 0 rows even on perfectly readable photos. TSV word boxes keep the
        // geometry — rows by vertical overlap, columns by x position.
        // Best-effort: any failure here falls through to the text path.
        let tableUsed = false;
        try {
          const tableWords = await this.tableOcr(filePath, prep.path);
          let table = parseTableWords(tableWords, existing, schoolExisting);
          if (!table.detected) {
            // Fast-path miss: the 1000px read found no table — retry once
            // at full resolution before giving up on tables (small print).
            const fp = await getFullPrep();
            const words2 = await this.tableOcr(filePath, fp.path);
            const table2 = parseTableWords(words2, existing, schoolExisting);
            if (table2.detected) {
              table = table2;
            }
          }
          if (table.detected && table.rows.length > 0) {
            // Single-pass read: no second verification pass (2026-12-02).
            // The review screen is the safety net — check rows against
            // the photo as usual before confirming.
            rows = table.rows;
            raw_text = tableRowsToText(rows);
            warnings.push(
              `Table layout detected — ${rows.length} rows read from ${table.columns.length} columns (${table.columns.join(' / ')}).`,
            );
            tableUsed = true;
          }
        } catch {
          tableUsed = false;
        }

        // 2. TEXT path: English first; the Urdu pass runs ONLY when the
        // English pass leaves rows unparsed (mixed/Urdu lists). The old
        // code always ran both passes sequentially. The Urdu pass is also
        // skipped when the English read is empty at 1000px but succeeds
        // at full resolution (tiny print, not Urdu — an Urdu list still
        // yields garbage Latin text from the English pass, never empty).
        if (!tableUsed) {
          const eng = await this.ocr(filePath, prep.path);
          let engText = eng.raw_text;
          let engWarnings = eng.warnings;
          engine = eng.engine;
          if (engText.trim() === '') {
            const fp = await getFullPrep();
            const engFull = await this.ocr(filePath, fp.path);
            if (engFull.raw_text.trim() !== '') {
              engText = engFull.raw_text;
              engWarnings = engFull.warnings;
              engine = engFull.engine;
            }
          }
          let rawText = engText;
          let parsed = parseStudentList(rawText, existing, schoolExisting);
          const lines = rawText.split(/\r?\n/).filter((l) => l.trim() !== '');
          // The Urdu pass runs only when the English pass looks incomplete:
          // no rows at all, most lines unparsed, or a parsed row that looks
          // like OCR garbage (no vowel, or weird characters — what the
          // English pass produces on Urdu-script lines). A clean
          // English-only list skips the Urdu pass entirely. Running it when
          // unsure is harmless (mergeDualPass discards Urdu-pass garbage),
          // but skipping it when the list is English-only saves a pass.
          const looksLikeGarbage = (r: ParsedRow): boolean => {
            const letters = r.name.replace(/[^A-Za-z]/g, '');
            if (letters.length === 0) return true;
            if (!/[aeiouAEIOU]/.test(letters)) return true;
            if (/[^A-Za-z\s.'-]/.test(r.name)) return true;
            return false;
          };
          const needsUrd =
            parsed.length === 0 ||
            (lines.length > 0 && parsed.length / lines.length < 0.6) ||
            parsed.some(looksLikeGarbage);
          if (needsUrd) {
            try {
              const urdText = await this.ocrUrd(filePath, prep.path);
              if (urdText.trim() !== '') rawText = mergeDualPass(engText, urdText);
              parsed = parseStudentList(rawText, existing, schoolExisting);
            } catch {
              // Urdu pass is best-effort; the English parse stands.
            }
          }
          // Single-pass read: no second verification pass (2026-12-02).
          rows = parsed;
          raw_text = rawText;
          warnings.push(...engWarnings);
        }

        // Persist the finished result so a re-opened review (and the
        // polling review page) shows the same rows + warnings instead of
        // re-parsing raw_text (which drops them).
        const resultJson = JSON.stringify({ rows, warnings, engine });
        await this.db.updateUpload(schoolId, uploadId, { status: 'review', raw_text, result_json: resultJson });
        await this.db.createAuditLog({
          school_id: schoolId,
          actor_id: actorId,
          actor_type: 'user',
          action: 'ocr.upload',
          entity: 'ocr_upload',
          entity_id: uploadId,
          details: { class_id: classId, engine, rows_found: rows.length },
        });
        return { upload_id: uploadId, raw_text, rows, engine, warnings, image_url: `/ocr-uploads/${uploadId}/image` };
      } finally {
        await prep.cleanup();
        // (fullPrep is assigned inside the getFullPrep closure, which
        // control-flow analysis cannot see — the assertion restores its
        // declared type here.)
        await (fullPrep as PreprocessResult | null)?.cleanup();
      }
    } catch (err) {
      // Log the real error server-side: the route swallows the rejection
      // and the review page only sees status 'failed', so without this the
      // cause is invisible (2026-11-07: a CHECK violation failed every
      // upload and nothing in the logs said why).
      // eslint-disable-next-line no-console
      console.error('[ocr] upload failed', uploadId, err);
      await this.db.updateUpload(schoolId, uploadId, { status: 'failed' }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Vision branch (H3 prep, 2026-12-03): validate the model's strict-JSON
   * response, ingest rows through the standing rules, run the garbage
   * gate, and persist the result through the SAME result_json / review
   * path as Tesseract. Failure taxonomy:
   * - provider/config/transport throw from runVision -> propagates to
   *   doProcessUpload's catch -> upload 'failed' (the photo is NOT
   *   blamed for a provider error);
   * - malformed model output (VisionResponseError) or a gate firing ->
   *   the UNREADABLE outcome: status 'review', zero rows, gate flag,
   *   exact spec message in warnings. The review screen renders the
   *   retake message and hides Confirm/Add-row for gated uploads.
   * Nothing is saved as a student before Confirm, exactly as before.
   */
  private async runVisionBranch(
    schoolId: string,
    classId: string,
    actorId: string | null,
    uploadId: string,
    filePath: string,
    imageWarnings: string[],
    existing: ExistingStudent[],
    schoolExisting: ExistingStudent[],
  ): Promise<UploadResult> {
    const vprep = this.opts.prepareVisionImage
      ? await this.opts.prepareVisionImage(filePath)
      : await prepareVisionImage(filePath);
    try {
      const raw = await this.opts.runVision!(vprep.path);
      let modelRows;
      try {
        modelRows = parseVisionResponse(raw);
      } catch (err) {
        if (err instanceof VisionResponseError) {
          // Malformed model output reads as an unreadable photo.
          return this.finishVisionUpload(schoolId, classId, actorId, uploadId, {
            rows: [],
            warnings: [...imageWarnings, VISION_UNREADABLE_MESSAGE],
            raw_text: '',
            gate: 'unreadable',
          });
        }
        throw err;
      }
      const { rows, droppedEmpty, unreadablePhones } = ingestVisionRows(modelRows, existing, schoolExisting);
      const assessment = assessVisionRead(rows, { droppedEmpty, unreadablePhones });
      const warnings = [...imageWarnings, ...assessment.warnings];
      if (assessment.gate === 'unreadable') {
        return this.finishVisionUpload(schoolId, classId, actorId, uploadId, {
          rows: [],
          warnings,
          raw_text: '',
          gate: 'unreadable',
        });
      }
      const raw_text = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 20000);
      return this.finishVisionUpload(schoolId, classId, actorId, uploadId, {
        rows,
        warnings,
        raw_text,
      });
    } finally {
      await vprep.cleanup();
    }
  }

  private async finishVisionUpload(
    schoolId: string,
    classId: string,
    actorId: string | null,
    uploadId: string,
    result: { rows: ParsedRow[]; warnings: string[]; raw_text: string; gate?: 'unreadable' },
  ): Promise<UploadResult> {
    const resultJson = JSON.stringify({
      rows: result.rows,
      warnings: result.warnings,
      engine: 'vision',
      ...(result.gate ? { gate: result.gate } : {}),
    });
    await this.db.updateUpload(schoolId, uploadId, { status: 'review', raw_text: result.raw_text, result_json: resultJson });
    await this.db.createAuditLog({
      school_id: schoolId,
      actor_id: actorId,
      actor_type: 'user',
      action: 'ocr.upload',
      entity: 'ocr_upload',
      entity_id: uploadId,
      details: { class_id: classId, engine: 'vision', rows_found: result.rows.length, ...(result.gate ? { gate: result.gate } : {}) },
    });
    return {
      upload_id: uploadId,
      raw_text: result.raw_text,
      rows: result.rows,
      engine: 'vision',
      warnings: result.warnings,
      image_url: `/ocr-uploads/${uploadId}/image`,
      ...(result.gate ? { gate: result.gate } : {}),
    };
  }

  /**
   * Synchronous wrapper (tests + any direct callers): create the upload
   * and await the full OCR run. The HTTP route instead calls beginUpload
   * + processUpload in the background and returns 202 immediately.
   */
  async uploadAndParse(
    schoolId: string,
    classId: string,
    actorId: string | null,
    filePath: string,
  ): Promise<UploadResult> {
    const { upload_id } = await this.beginUpload(schoolId, classId, actorId, filePath);
    return this.processUpload(schoolId, classId, actorId, upload_id, filePath);
  }

  /** Scoped file path for the image endpoint (404 when not this school's upload). */
  async getUploadImage(schoolId: string, uploadId: string): Promise<{ file_path: string }> {
    const upload = await this.db.getUploadFile(schoolId, uploadId);
    if (!upload) {
      const err = new Error('OCR upload not found') as Error & { status?: number; code?: string };
      err.status = 404; err.code = 'NOT_FOUND';
      throw err;
    }
    return { file_path: upload.file_path };
  }

  async getUploadForReview(schoolId: string, uploadId: string): Promise<UploadResult & { class_id: string; status: string }> {
    const upload = await this.db.getUpload(schoolId, uploadId);
    if (!upload) {
      const err = new Error('OCR upload not found') as Error & { status?: number; code?: string };
      err.status = 404; err.code = 'NOT_FOUND';
      throw err;
    }
    // Finished uploads store the full result (rows + warnings) as JSON —
    // return it as-is so a re-opened review (and the polling review page)
    // shows exactly what the first review showed. Uploads finished before
    // this field existed fall back to re-parsing raw_text below.
    if (upload.result_json) {
      try {
        const stored = JSON.parse(upload.result_json) as {
          rows: ParsedRow[];
          warnings: string[];
          engine: string;
          gate?: 'unreadable';
        };
        if (Array.isArray(stored.rows)) {
          return {
            upload_id: upload.id,
            class_id: upload.class_id,
            status: upload.status,
            raw_text: upload.raw_text ?? '',
            rows: stored.rows,
            engine: stored.engine ?? 'tesseract',
            warnings: stored.warnings ?? [],
            image_url: `/ocr-uploads/${upload.id}/image`,
            ...(stored.gate ? { gate: stored.gate } : {}),
          };
        }
      } catch {
        // Corrupt stored JSON — fall through to the re-parse below.
      }
    }
    const existing = await this.db.listStudents(schoolId, upload.class_id);
    const schoolExisting = this.db.listSchoolStudents
      ? await this.db.listSchoolStudents(schoolId)
      : existing;
    // Table uploads store raw_text as `name | parent | phone` lines: re-parse
    // that format first — the flat line parser would merge the parent name
    // into the student name. Falls back to the line parser for text uploads.
    const tableRows = parseTableTextLines(upload.raw_text ?? '', existing, schoolExisting);
    const rows = tableRows ?? parseStudentList(upload.raw_text ?? '', existing, schoolExisting);
    return {
      upload_id: upload.id,
      class_id: upload.class_id,
      status: upload.status,
      raw_text: upload.raw_text ?? '',
      rows,
      engine: 'tesseract',
      warnings: [],
      image_url: `/ocr-uploads/${upload.id}/image`,
    };
  }

  /** Save admin-edited rows as students. Merge semantics: skip duplicates, never overwrite. */
  async confirmRows(
    schoolId: string,
    classId: string,
    uploadId: string,
    actorId: string | null,
    rows: NewStudentInput[],
  ): Promise<ConfirmResult> {
    const klass = await this.db.getClass(schoolId, classId);
    if (!klass) {
      const err = new Error('Class not found') as Error & { status?: number; code?: string };
      err.status = 404; err.code = 'NOT_FOUND';
      throw err;
    }
    const upload = await this.db.getUpload(schoolId, uploadId);
    if (!upload || upload.class_id !== classId) {
      const err = new Error('OCR upload not found') as Error & { status?: number; code?: string };
      err.status = 404; err.code = 'NOT_FOUND';
      throw err;
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      const err = new Error('rows must be a non-empty array') as Error & { status?: number; code?: string };
      err.status = 400; err.code = 'VALIDATION';
      throw err;
    }

    const existing = await this.db.listStudents(schoolId, classId);
    // Exact-triple check is SCHOOL-wide (a triple enrolled in another
    // class must still skip — the Class 5 vs Class Matric case). Roll
    // collisions below stay class-scoped via `existing`.
    const schoolExisting = this.db.listSchoolStudents
      ? await this.db.listSchoolStudents(schoolId)
      : existing;
    const existingTriples = new Set(
      schoolExisting.map((s) => `${normalizeName(s.name)}|${normalizeName(s.parent_name ?? '')}|${s.parent_phone_hash ?? ''}`),
    );
    const existingRolls = new Set(existing.map((s) => s.roll_no).filter((r): r is number => r != null));

    const seenTriples = new Set<string>();
    const seenRolls = new Set<number>();
    const toCreate: { name: string; name_ur: string | null; roll_no: number | null; parent_name: string | null; parent_name_ur: string | null; parent_phone_enc: string | null; parent_phone_hash: string | null }[] = [];
    const skipped: { row: NewStudentInput; reason: string }[] = [];

    for (const [i, row] of rows.entries()) {
      const name = (row.name ?? '').trim();
      if (!name) {
        skipped.push({ row, reason: `row ${i}: name is required` });
        continue;
      }
      // "-" (or blank / "n/a" / ...) means NO parent number: save the
      // student with no phone (parentPhoneEnc null) — never validate "-"
      // as a phone, never encrypt it, never skip the row for it.
      let phoneNorm: string | null = null;
      if (!isMissingPhoneValue(row.parent_phone)) {
        phoneNorm = normalizePkPhone(row.parent_phone!);
        if (!phoneNorm) {
          skipped.push({ row, reason: `row ${i}: invalid parent phone "${row.parent_phone}"` });
          continue;
        }
      }
      const phoneHash = phoneNorm ? hashPhone(phoneNorm) : null;
      const nameNorm = normalizeName(name);
      const roll = row.roll_no ?? null;

      // Exact-triple rule (2026-12-03): skip ONLY a row that is the
      // same student already enrolled — same name + same parent name +
      // same parent number. Same name alone SAVES (a second Laiba Khan
      // with a different parent/number is a different child). A shared
      // parent phone alone never skips (siblings). Roll collisions
      // still skip (rolls are unique per class).
      const tripleKey = `${nameNorm}|${normalizeName(row.parent_name?.trim() ?? '')}|${phoneHash ?? ''}`;
      let reason: string | null = null;
      if (existingTriples.has(tripleKey) || seenTriples.has(tripleKey)) reason = 'already_enrolled';
      else if (roll !== null && (existingRolls.has(roll) || seenRolls.has(roll))) reason = 'duplicate_roll_no';
      if (reason) {
        skipped.push({ row, reason });
        continue;
      }

      seenTriples.add(tripleKey);
      if (roll !== null) seenRolls.add(roll);
      // OCR uploads never populate Urdu names (2026-12-02): name_ur and
      // parent_name_ur are always null here, whatever the client sent.
      // (The student record's own Urdu-name fields still exist for the
      // manual add/edit form — this flow simply never fills them.)
      toCreate.push({
        name,
        name_ur: null,
        roll_no: roll,
        parent_name: row.parent_name?.trim() || null,
        parent_name_ur: null,
        parent_phone_enc: phoneNorm ? this.encrypt(phoneNorm) : null,
        parent_phone_hash: phoneHash,
      });
    }

    let saved = 0;
    if (toCreate.length > 0) {
      const res = await this.db.createStudents(schoolId, classId, toCreate);
      saved = res.created;
    }
    await this.db.updateUpload(schoolId, uploadId, { status: 'saved' });
    await this.db.createAuditLog({
      school_id: schoolId,
      actor_id: actorId,
      actor_type: 'user',
      action: 'ocr.confirm',
      entity: 'ocr_upload',
      entity_id: uploadId,
      details: { class_id: classId, saved, skipped_duplicates: skipped.length },
    });

    return { saved, skipped_duplicates: skipped.length, skipped };
  }
}
