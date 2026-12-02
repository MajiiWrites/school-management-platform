/**
 * Leading serial numbers in student names (Dec 2026).
 *
 * Printed class lists number their rows ("1 Ahmed Raza", "20. Laiba Shah",
 * "Sr 3 Sana Ahmed"). The serial is the row's ORDER, never part of the
 * name — storing it in the name field makes parent messages read
 * "your child 20 Laiba Shah". One shared helper so the OCR line parser,
 * the OCR table parser, the CSV/XLSX import and the serial-name cleanup
 * tool all strip exactly the same way.
 *
 * Rules: strip a leading 1-3 digit serial (Latin, Urdu-Indic ۰-۹ or
 * Arabic-Indic ٠-٩ digits) optionally preceded by Sr/S.No and optionally
 * followed by . ) - – or :, but ONLY when a letter follows — a bare
 * number, a year ("2019 Batch"), an ordinal ("1st Position") or a code
 * ("2A Ahmed") is left untouched.
 */
const SERIAL_RE =
  /^\s*(?:(?:sr\.?|s\.?\s?no\.?)\s*\.?\s*)?(\d{1,3})\s*(?:[.)\-–:]\s*|\s+)(?=[A-Za-z\u0600-\u06FF])/i;

function normalizeLeadingDigits(text: string): string {
  return text.replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0);
    return String(code - 0x0660);
  });
}

export function splitLeadingSerial(text: string): {
  serial: number | null;
  name: string;
} {
  const normalized = normalizeLeadingDigits(text);
  const m = normalized.match(SERIAL_RE);
  if (!m) return { serial: null, name: text };
  // Digit replacement is 1 char -> 1 char, so match indices in the
  // normalized copy line up with the original: slice the ORIGINAL so
  // the kept name is byte-for-byte untouched.
  return { serial: parseInt(m[1]!, 10), name: text.slice(m[0].length) };
}

export function stripLeadingSerial(text: string): string {
  return splitLeadingSerial(text).name;
}
