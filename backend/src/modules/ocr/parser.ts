// Pure parser: turns raw OCR text (Tesseract `eng+urd`) into structured
// student rows. No I/O, no DB — unit-testable in isolation.
//
// A list line may contain, in any order: a roll number, a name (Latin
// and/or Urdu script), and a parent phone number, e.g.
//   "1. Ahmed Raza 0301-2345678"
//   "2. Fatima Khan"
//   "3. احمد رضا 0322-7654321"
//   "Roll No 4, Bilal Ahmed, 0333 1112223"
import { normalizePkPhone, normalizeName, hashPhone } from './phone.js';
import { splitLeadingSerial } from '../../lib/student-names.js';

export interface ExistingStudent {
  id?: string;
  name: string;
  roll_no?: number | null;
  parent_name?: string | null;
  parent_phone_hash?: string | null;
}

export interface ParsedRow {
  name: string;
  roll_no: number | null;
  parent_phone: string | null; // E.164 normalized, or null
  parent_phone_masked: string | null;
  /** Father/guardian name when the list writes it as "Ali s/o Ahmed" — the
   * tail is the PARENT's name, never part of the student's name. */
  parent_name: string | null;
  duplicate?: boolean;
  duplicate_reason?: string | null;
  /** Vision-model row confidence 0..1 (vision path only). Absent =
   * unknown — the review screen never highlights such rows. */
  confidence?: number | null;
}

const URDU_RUN = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?:\s+[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]+)*/g;
// PHONE_RE (2026-12-03): a separator may also sit INSIDE the 7-digit
// part ("0301 234 5678", "0301-234-5678") — the old pattern only allowed
// one separator after the 3-digit prefix, so a spaced number like that
// matched NOTHING and the parent number was silently lost at OCR time
// (the review screen then showed no number, while the Messages list
// later showed a different/masked one). 3 digits + optional separator
// + 3 digits + optional separator + 4 digits still totals exactly the
// 10-digit national number, so normalizePkPhone keeps validating it.
const PHONE_RE = /(\+?92[\s-]?|0)?3\d{2}[\s-]?\d{3}[\s-]?\d{4}/g;
const ROLL_PREFIX_RE = /^\s*(\d{1,3})\s*[.)\-–:]\s*/;
const ROLL_LABEL_RE = /\broll\s*(?:no\.?|#)?\s*(\d{1,3})\b/i;
const HEADER_RE =
  /^(class|student|students|name|roll|sr\.?|no\.?|phone|parent|father|list|نام|طالب|علم|کلاس|فہرست)\b/i;
const NOISE_RE = /^[\s\-_=*#|.,:;()]+$/;

function isHeaderOrNoise(line: string): boolean {
  const t = line.trim();
  if (!t || NOISE_RE.test(t)) return true;
  // A line with no letters at all is not a student row.
  if (!/[A-Za-z\u0600-\u06FF]/.test(t)) return true;
  // Header-like lines: few words and starts with a header keyword.
  if (HEADER_RE.test(t) && t.split(/\s+/).length <= 5) return true;
  return false;
}

/** Extract the first valid PK phone from a line; returns normalized E.164 or null. */
export function extractPhone(line: string): string | null {
  PHONE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PHONE_RE.exec(line)) !== null) {
    const norm = normalizePkPhone(m[0]);
    if (norm) return norm;
  }
  return null;
}

/** Extract a roll number (leading "1." / "1)" or "Roll No 4"), or null. */
export function extractRollNo(line: string): number | null {
  const prefix = line.match(ROLL_PREFIX_RE);
  if (prefix) return parseInt(prefix[1], 10);
  const label = line.match(ROLL_LABEL_RE);
  if (label) return parseInt(label[1], 10);
  return null;
}

/** Extract Urdu-script runs from a line, joined with a space. */
export function extractUrduName(line: string): string | null {
  const runs = line.match(URDU_RUN);
  if (!runs) return null;
  const joined = runs.join(' ').replace(/\s+/g, ' ').trim();
  return joined || null;
}

/**
 * EXACT-SPELLING RULE (FINAL REBUILD, Point 2): a student name is kept
 * EXACTLY as OCR read it — never corrected, translated, shortened,
 * reordered, merged or "improved". The only changes are collapsing runs
 * of whitespace and trimming the ends (OCR line noise, not spelling).
 * Titles (Mr/Miss/Mrs), odd spellings ("McDonald", "O'Brien", "Muhd"),
 * apostrophes, hyphens and digits are all preserved verbatim. The ONE
 * exception is a "s/o | d/o | w/o ..." tail: that is the FATHER's name,
 * not the student's — splitParentTail extracts it into parent_name
 * instead of dropping it or gluing it onto the student name.
 */
export function splitParentTail(text: string): { name: string; parent_name: string | null } {
  const m = text.match(/^(.*?)\b(?:s\/o|d\/o|w\/o)\s+(.+)$/i);
  if (!m) return { name: text, parent_name: null };
  const name = m[1]!.trim();
  const parent_name = m[2]!.trim();
  if (!name) return { name: text, parent_name: null };
  return { name, parent_name: parent_name || null };
}

function cleanLatinName(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Serial-order roll numbers (2026-12-02): every uploaded row gets the roll
 * number of its serial position in the list (Sr# order). When the class
 * already has students, numbering continues after the class's highest
 * existing roll — a list roll never duplicates or overwrites an existing
 * one. Serials printed in the photo only fix the ORDER; the assigned roll
 * always comes from this rule, so a misread or repeated serial can never
 * create a duplicate roll number.
 */
export function assignSerialRolls<T extends { roll_no: number | null }>(
  rows: T[],
  existing: ExistingStudent[],
): T[] {
  const maxExisting = existing.reduce((m, s) => Math.max(m, s.roll_no ?? 0), 0);
  rows.forEach((r, i) => {
    r.roll_no = maxExisting + i + 1;
  });
  return rows;
}

/**
 * Parse one OCR line into a ParsedRow, or null if the line is not a student row.
 * `lineNo` is only used for stable ordering/debugging.
 */
export function parseLine(line: string): Omit<ParsedRow, 'duplicate' | 'duplicate_reason'> | null {
  const raw = line.trim();
  if (isHeaderOrNoise(raw)) return null;

  let roll_no = extractRollNo(raw);
  const parent_phone = extractPhone(raw);
  const urduText = extractUrduName(raw);

  // Remove phone, roll prefix/label, Urdu run and separators; what is left is the Latin name.
  let rest = raw;
  if (parent_phone) {
    // Remove any phone-like token (the raw form, not the normalized one).
    rest = rest.replace(PHONE_RE, ' ');
  }
  rest = rest.replace(ROLL_PREFIX_RE, ' ').replace(ROLL_LABEL_RE, ' ');
  if (roll_no === null) {
    // A bare serial with no punctuation ("1 Ahmed Raza", "Sr 1 Ahmed
    // Raza") is the same serial marker as "1." — strip it from the name
    // and keep it as the roll number. Shared helper (lib/student-names):
    // the OCR table parser, CSV import and the cleanup tool strip
    // exactly the same way, including Urdu-Indic digits ("۲۰ احمد").
    const { serial, name: stripped } = splitLeadingSerial(rest);
    if (serial !== null) {
      roll_no = serial;
      rest = stripped;
    }
  }
  rest = rest.replace(URDU_RUN, ' ');
  rest = rest.replace(/[,;|]/g, ' ');
  const nameLatin = cleanLatinName(rest);
  const { name: nameNoTail, parent_name } = splitParentTail(nameLatin);

  let name = nameNoTail;
  if (!name && urduText) {
    // Urdu-only row: keep the Urdu name as the display name too, exactly
    // as read — never transliterated, and no Urdu name is generated.
    name = urduText;
  }
  if (!name) return null;

  return {
    name,
    roll_no,
    parent_phone: parent_phone ?? null,
    parent_phone_masked: parent_phone ? maskOf(parent_phone) : null,
    parent_name: parent_name ?? null,
  };
}

function maskOf(normalized: string): string {
  const digits = normalized.replace(/\D/g, '');
  return `+92 3XX XXXX${digits.slice(-3)}`;
}

/**
 * Parse full OCR text into rows, flagging duplicates against the class's
 * existing students AND within the parsed list itself.
 * Duplicate rule (2026-12-03, same as students/service.ts): the EXACT
 * triple — same normalized name + same normalized parent name + same
 * parent phone hash. Same name alone is NOT a duplicate and is never
 * flagged; a shared parent phone alone is NOT a duplicate either
 * (siblings share a number). Roll collisions are still flagged.
 * `duplicate_reason` is 'already_enrolled' for a triple match,
 * 'duplicate_roll_no' for a roll collision.
 * `schoolExisting` (optional): the SCHOOL-wide student list used ONLY
 * for triple flagging — a triple enrolled in another class must still
 * flag (the Class 5 vs Class Matric case). Rolls keep coming from
 * `existing` (this class only): roll numbers are per-class, so the
 * class max must not see other classes' rolls. Defaults to `existing`
 * when the caller has no school-wide list.
 */
export function parseStudentList(
  rawText: string,
  existing: ExistingStudent[] = [],
  schoolExisting: ExistingStudent[] = existing,
): ParsedRow[] {
  const parsed: ParsedRow[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const row = parseLine(line);
    if (row) parsed.push({ ...row, duplicate: false, duplicate_reason: null });
  }

  // Rolls come from serial position (continuing after the class's
  // existing max roll) — assigned BEFORE duplicate flagging, so a
  // misread serial in the photo can never flag a roll collision.
  assignSerialRolls(parsed, existing);

  const seenTriples = new Set<string>();
  const seenRolls = new Set<number>();

  // Triple key: normalized name | normalized parent name | phone hash.
  // Parsed rows carry the E.164 phone (hash it here); existing rows
  // carry the stored hash directly — both end up at the same key.
  const tripleOf = (name: string, parentName: string | null, phoneHash: string | null): string =>
    `${normalizeName(name)}|${normalizeName(parentName ?? '')}|${phoneHash ?? ''}`;
  const existingTriples = new Set(
    schoolExisting.map((s) => tripleOf(s.name, s.parent_name ?? null, s.parent_phone_hash ?? null)),
  );
  const existingRolls = new Set(
    existing.map((s) => s.roll_no).filter((r): r is number => r !== null && r !== undefined),
  );

  for (const row of parsed) {
    const rowKey = tripleOf(row.name, row.parent_name, row.parent_phone ? hashPhone(row.parent_phone) : null);
    if (existingTriples.has(rowKey) || seenTriples.has(rowKey)) {
      row.duplicate = true;
      row.duplicate_reason = 'already_enrolled';
    } else if (
      row.roll_no !== null &&
      (existingRolls.has(row.roll_no) || seenRolls.has(row.roll_no))
    ) {
      row.duplicate = true;
      row.duplicate_reason = 'duplicate_roll_no';
    }

    seenTriples.add(rowKey);
    if (row.roll_no !== null) seenRolls.add(row.roll_no);
  }
  return parsed;
}
