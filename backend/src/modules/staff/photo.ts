/**
 * Teacher-list photo parsing (Teachers section, 2026-12-03).
 *
 * A photo of a handwritten or printed teacher list is OCR'd to text
 * (see the /staff/photo-parse route, which runs Tesseract via the OCR
 * engine); this module turns that text into editable rows. NOTHING here
 * writes to the database — every row is reviewed and edited on the
 * Teachers page before the admin confirms, and a row with no usable name
 * is flagged instead of created.
 *
 * One line = one teacher, in the usual list shape:
 *   "1. Ahmed Raza 0301 2345678 35202-1234567-1 Mathematics"
 * Phone numbers use the OCR phone extractor (same rules as student
 * lists); CNICs are 13 digits, dashed or plain; subjects come from a
 * known-subject keyword match plus any leftover words on the line.
 */
import { extractPhone } from '../ocr/parser';
import { normalizeCnic } from './service';
import { stripLeadingSerial } from '../../lib/student-names';

export interface ParsedTeacherRow {
  name: string;
  phone: string | null;
  cnic: string | null;
  subjects: string[];
  raw: string;
}

const CNIC_RE = /(\d{5})[-\s]?(\d{7})[-\s]?(\d{1})/;

const HEADER_RE = /\b(name|teacher|teachers|phone|number|contact|cnic|subject|subjects|list|sr\.?|s\.?\s?no)\b/i;

/** Subject words recognised on a list line (English + common variants). */
const SUBJECT_KEYWORDS = [
  'english', 'urdu', 'mathematics', 'maths', 'math', 'science', 'physics',
  'chemistry', 'biology', 'islamiat', 'islamiyat', 'computer', 'pak studies',
  'pakistan studies', 'sindhi', 'arabic', 'history', 'geography', 'art',
  'sports', 'quran', 'nazira', 'hifz', 'social studies', 'economics',
];

function findSubjects(text: string): string[] {
  const lower = ` ${text.toLowerCase()} `;
  const found: string[] = [];
  for (const kw of SUBJECT_KEYWORDS) {
    if (lower.includes(` ${kw} `) || lower.includes(` ${kw},`) || lower.endsWith(` ${kw}`)) {
      found.push(kw.replace(/\b\w/g, (c) => c.toUpperCase()));
    }
  }
  return [...new Set(found)];
}

/** Parse OCR text into teacher rows. Header/blank lines are skipped. */
export function parseTeacherListText(text: string): ParsedTeacherRow[] {
  const rows: ParsedTeacherRow[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // A line with no letters is noise (page numbers, rules, totals).
    if (!/[A-Za-z\u0600-\u06FF]/.test(line)) continue;

    // CNIC first: a 13-digit CNIC can otherwise be misread as a phone
    // number (it starts with 3). Blank it out before phone extraction.
    const cnicMatch = CNIC_RE.exec(line.replace(/\s+/g, ' '));
    const cnic = cnicMatch ? normalizeCnic(cnicMatch[0]) : null;
    const lineNoCnic = cnicMatch ? line.replace(cnicMatch[0], ' ') : line;
    const phone = extractPhone(lineNoCnic);

    // Remove the phone + CNIC spans (digit-heavy runs), then split the
    // remainder on common column separators. The first segment is the
    // name; the rest are subject candidates.
    let rest = line;
    rest = rest.replace(/\+?92[\s-]?\d[\d\s-]{8,}\d/g, ' ');
    rest = rest.replace(/\d{5}[-\s]?\d{7}[-\s]?\d/g, ' ');
    rest = rest.replace(/03\d{2}[\s-]?\d{3}[\s-]?\d{4}/g, ' ');
    rest = stripLeadingSerial(rest).trim();
    rest = rest.replace(/^[.,:;|•·\-–—\s]+/, '').replace(/[.,:;|•·\-–—\s]+$/, '').trim();
    if (!rest) continue;
    // Header rows (column titles) carry no teacher data.
    const segments = rest.split(/[,|;]|\s{2,}|\s+-\s+/).map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const headerLike = segments.every((s) => HEADER_RE.test(s) && s.split(/\s+/).length <= 3);
    if (headerLike && !phone && !cnic) continue;

    const nameRaw = segments[0].replace(/\s+/g, ' ').trim();
    if (!nameRaw || HEADER_RE.test(nameRaw) && nameRaw.split(/\s+/).length <= 2 && !phone && !cnic) continue;
    const subjectText = segments.slice(1).join(' ');
    // Subjects are recognised across the whole remainder (a subject word
    // may sit in the same segment as the name, e.g. "Sana Malik
    // Islamiat") — then strip those words out of the name itself.
    const subjects = findSubjects(`${nameRaw} ${subjectText}`);
    const name = nameRaw
      .replace(new RegExp(`\\b(${SUBJECT_KEYWORDS.join('|')})\\b`, 'gi'), ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name) continue;
    // Words after the name that are not recognised subjects are kept as
    // a free-text subject — the admin edits them in review either way.
    const leftover = subjectText.replace(new RegExp(SUBJECT_KEYWORDS.join('|'), 'gi'), ' ').replace(/[^A-Za-z\u0600-\u06FF ]/g, ' ').trim();
    const extra = leftover.split(/\s+/).filter((w) => w.length > 2);
    if (extra.length > 0 && subjects.length === 0) {
      subjects.push(extra.join(' ').replace(/\b\w/g, (c) => c.toUpperCase()));
    }
    rows.push({ name, phone: phone ?? null, cnic, subjects, raw: line });
  }
  return rows;
}
