// Unit tests for the OCR parser (parser.ts) and phone helpers (phone.ts).
// Run: npx tsx --test tests/parser.test.ts  (from the tests/ harness dir)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLine,
  parseStudentList,
  extractPhone,
  extractRollNo,
  extractUrduName,
} from '../parser.js';
import { normalizePkPhone, maskPhone, normalizeName, hashPhone } from '../phone.js';

// --- phone normalization ---
test('normalizePkPhone accepts 03XX, +92, 92 and bare 3XX forms', () => {
  assert.equal(normalizePkPhone('0301-2345678'), '+923012345678');
  assert.equal(normalizePkPhone('0301 2345678'), '+923012345678');
  assert.equal(normalizePkPhone('+92 301 2345678'), '+923012345678');
  assert.equal(normalizePkPhone('923012345678'), '+923012345678');
  assert.equal(normalizePkPhone('3012345678'), '+923012345678');
});

test('normalizePkPhone rejects landlines, short numbers and non-PK numbers', () => {
  assert.equal(normalizePkPhone('051-1234567'), null);
  assert.equal(normalizePkPhone('03012345'), null);
  assert.equal(normalizePkPhone('+1 555 123 4567'), null);
  assert.equal(normalizePkPhone(''), null);
  assert.equal(normalizePkPhone(null), null);
});

test('maskPhone hides the middle digits', () => {
  assert.equal(maskPhone('+923012345678'), '+92 3XX XXXX678');
  assert.equal(maskPhone(null), null);
});

test('normalizeName is case/space/punctuation-insensitive', () => {
  assert.equal(normalizeName("  Ahmed   Raza "), 'ahmed raza');
  assert.equal(normalizeName("Fatima-Khan"), 'fatimakhan');
});

// --- phone / roll / urdu extraction ---
test('extractPhone finds the first valid PK mobile in a line', () => {
  assert.equal(extractPhone('Ahmed Raza 0301-2345678'), '+923012345678');
  assert.equal(extractPhone('Call 0322 7654321 after 5pm'), '+923227654321');
  assert.equal(extractPhone('No phone here'), null);
});

test('extractRollNo handles "1.", "1)" and "Roll No 4"', () => {
  assert.equal(extractRollNo('1. Ahmed Raza'), 1);
  assert.equal(extractRollNo('12) Fatima Khan'), 12);
  assert.equal(extractRollNo('Roll No 4, Bilal Ahmed'), 4);
  assert.equal(extractRollNo('Ahmed Raza'), null);
});

test('extractUrduName pulls the Arabic-script run', () => {
  assert.equal(extractUrduName('احمد رضا 0301-1122334'), 'احمد رضا');
  assert.equal(extractUrduName('Ahmed Raza'), null);
});

// --- line parsing ---
test('parseLine: English row with roll + phone', () => {
  const row = parseLine('1. Ahmed Raza 0301-2345678');
  assert.ok(row);
  assert.equal(row.name, 'Ahmed Raza');
  assert.equal(row.roll_no, 1);
  assert.equal(row.parent_phone, '+923012345678');
  assert.equal(row.parent_phone_masked, '+92 3XX XXXX678');
});

test('parseLine: name-only row still parses', () => {
  const row = parseLine('Fatima Khan');
  assert.ok(row);
  assert.equal(row.name, 'Fatima Khan');
  assert.equal(row.roll_no, null);
  assert.equal(row.parent_phone, null);
});

test('parseLine: Urdu-only row keeps Urdu as name, with no Urdu-name field', () => {
  const row = parseLine('احمد رضا 0301-1122334');
  assert.ok(row);
  assert.equal(row.name, 'احمد رضا');
  assert.equal('name_ur' in row, false);
  assert.equal(row.parent_phone, '+923011122334');
});

test('parseLine: mixed Urdu + Latin keeps the Latin name, no Urdu-name field', () => {
  const row = parseLine('3. Ahmed Raza احمد رضا 0333-1112223');
  assert.ok(row);
  assert.equal(row.name, 'Ahmed Raza');
  assert.equal('name_ur' in row, false);
  assert.equal(row.roll_no, 3);
});

test('parseLine: bare serial without punctuation is stripped from the name', () => {
  // The reported bug: "1 Ahmed Raza" kept the "1" in the name because the
  // roll regex required punctuation ("1."). A bare leading serial is the
  // same marker — strip it, keep it as the roll number.
  const a = parseLine('1 Ahmed Raza 0301-2345678');
  assert.equal(a?.name, 'Ahmed Raza');
  assert.equal(a?.roll_no, 1);
  const b = parseLine('10 Sana Iqbal');
  assert.equal(b?.name, 'Sana Iqbal');
  assert.equal(b?.roll_no, 10);
  const d = parseLine('S.No. 4 Bilal Ahmed');
  assert.equal(d?.name, 'Bilal Ahmed');
  assert.equal(d?.roll_no, 4);
  // NOTE: "Sr 1 Ahmed Raza" is intentionally NOT covered — the
  // pre-existing header guard skips lines starting with "Sr" (a header
  // row reads "Sr. No. | Student Name"), and real lists write serials as
  // bare numbers ("1", "1."), never "Sr 1 ...". Weakening the guard for
  // that contrived form would risk reading header rows as students.
  // A name starting with letters is untouched — "Noor" is not a serial.
  const e = parseLine('Noor Fatima 0301-2345678');
  assert.equal(e?.name, 'Noor Fatima');
  assert.equal(e?.roll_no, null);
});

test('parseLine: header and blank lines return null', () => {
  assert.equal(parseLine('Class 5-A Student List'), null);
  assert.equal(parseLine('Roll No.   Name   Parent Phone'), null);
  assert.equal(parseLine(''), null);
  assert.equal(parseLine('---'), null);
});

// --- duplicate flagging (exact-triple rule, 2026-12-03) ---
test('parseStudentList flags only the exact triple vs existing students (name + parent + phone)', () => {
  const existing = [
    { name: 'Ahmed Raza', roll_no: 1, parent_name: null, parent_phone_hash: hashPhone('+923012345678') },
    { name: 'Bilal Ahmed', roll_no: 3, parent_name: null, parent_phone_hash: null },
  ];
  const rows = parseStudentList(
    '1. Ahmed Raza 0301-2345678\n2. Fatima Khan\n3. Bilal Ahmed\n4. Bilal Ahmed\n5. Hassan Ali 0301-2345678',
    existing,
  );
  assert.equal(rows.length, 5);
  // Same name + same phone, and no parent name on either side: the
  // parent-name part of the triple is empty on both, so it matches.
  assert.equal(rows[0].duplicate, true);
  assert.equal(rows[0].duplicate_reason, 'already_enrolled');
  assert.equal(rows[1].duplicate, false);
  // No phone, no parent name, same name: triple matches on all three.
  assert.equal(rows[2].duplicate, true);
  assert.equal(rows[2].duplicate_reason, 'already_enrolled');
  assert.equal(rows[3].duplicate, true); // same triple again within the list
  // Same parent phone with a DIFFERENT name is a sibling, not a duplicate.
  assert.equal(rows[4].duplicate, false);
  assert.equal(rows[4].duplicate_reason, null);
});

test('parseStudentList does NOT flag the same name with a different parent number', () => {
  const existing = [
    { name: 'Laiba Khan', roll_no: 1, parent_name: 'Imran Khan', parent_phone_hash: hashPhone('+923001234501') },
  ];
  const rows = parseStudentList('1. Laiba Khan 0301-9998887', existing);
  assert.equal(rows[0].duplicate, false);
  assert.equal(rows[0].duplicate_reason, null);
});

test('parseStudentList assigns serial-order rolls, so repeated serials never flag duplicate_roll_no', () => {
  // Rolls come from serial position (2026-12-02): the same "1." printed
  // twice (an OCR misread) yields rolls 1 and 2, not a collision.
  const rows = parseStudentList('1. Ahmed Raza\n1. Fatima Khan', []);
  assert.equal(rows[0].roll_no, 1);
  assert.equal(rows[1].roll_no, 2);
  assert.equal(rows[1].duplicate, false);
  assert.equal(rows[1].duplicate_reason, null);
});

test('parseStudentList continues rolls after the class existing max roll', () => {
  const existing = [{ name: 'Old Student', roll_no: 5, parent_phone_hash: null }];
  const rows = parseStudentList('1. Ahmed Raza\n2. Fatima Khan\n3. Bilal Ahmed', existing);
  assert.deepEqual(
    rows.map((r) => r.roll_no),
    [6, 7, 8],
  );
  assert.ok(rows.every((r) => !r.duplicate));
});

test('parseStudentList continues rolls after a non-contiguous existing max roll', () => {
  const existing = [
    { name: 'A', roll_no: 1, parent_phone_hash: null },
    { name: 'B', roll_no: 7, parent_phone_hash: null },
  ];
  const rows = parseStudentList('Ahmed Raza\nFatima Khan', existing);
  assert.deepEqual(
    rows.map((r) => r.roll_no),
    [8, 9],
  );
});

// R2-D (b): siblings sharing one parent number — in the same upload and
// against already-enrolled students — are NOT duplicates. Only the exact
// triple (same name + same parent name + same number) flags.
test('parseStudentList does not flag siblings sharing a parent phone', () => {
  const existing = [{ name: 'Ahmed Raza', roll_no: 1, parent_name: 'Imran Raza', parent_phone_hash: hashPhone('+923012345678') }];
  const rows = parseStudentList(
    '1. Ahmed Raza 0301-2345678\n2. Sara Raza 0301-2345678\n3. Omar Raza 0301-2345678',
    existing,
  );
  // Row 1: same name and same phone, but the row carries no parent name
  // while the stored student has one — the triples differ, so no flag.
  assert.equal(rows[0].duplicate, false);
  assert.equal(rows[1].duplicate, false); // sibling: same phone, different name/roll
  assert.equal(rows[2].duplicate, false);
});

test('parseStudentList flags a true duplicate: same name + same parent name + same phone', () => {
  const rows = parseStudentList('1. Ahmed Raza 0301-2345678\n2. Ahmed Raza 0301-2345678', []);
  assert.equal(rows[1].duplicate, true);
  assert.equal(rows[1].duplicate_reason, 'already_enrolled');
});

// Spaced/dashed numbers inside the last 7 digits (2026-12-03): "0301 234
// 5678" and "0301-234-5678" must still extract to the full number — a
// list photo with spaced numbers must not lose the number.
test('extractPhone reads spaced and dashed parent numbers', () => {
  assert.equal(extractPhone('Ahmed Raza 0301 234 5678'), '+923012345678');
  assert.equal(extractPhone('Ahmed Raza 0301-234-5678'), '+923012345678');
  assert.equal(extractPhone('Ahmed Raza 0301 2345678'), '+923012345678');
  const rows = parseStudentList('1. Ahmed Raza 0301 234 5678', []);
  assert.equal(rows[0].parent_phone, '+923012345678');
});

// --- FINAL REBUILD Point 2: EXACT spelling — never correct, translate,
// shorten, reorder, merge or "improve" a name --------------------------
import { splitParentTail } from '../parser.js';

test('parseLine keeps odd spellings exactly as read (no correction)', () => {
  // "Muhd" stays "Muhd" (not "Muhammad"); "McDonald" keeps its capitals;
  // "O'Brien" keeps its apostrophe; double spaces only collapse.
  const a = parseLine('1. Muhd Ali 0301-2345678');
  assert.equal(a?.name, 'Muhd Ali');
  const b = parseLine('2. McDonald O\'Brien');
  assert.equal(b?.name, "McDonald O'Brien");
  const c = parseLine('3. Ahmed   Raza');
  assert.equal(c?.name, 'Ahmed Raza');
});

test('parseLine keeps titles (Mr/Miss) — they are part of the spelling as read', () => {
  const row = parseLine('1. Mr Ahmed Raza 0301-2345678');
  assert.equal(row?.name, 'Mr Ahmed Raza');
  const row2 = parseLine('2. Miss Fatima Khan');
  assert.equal(row2?.name, 'Miss Fatima Khan');
});

test('parseLine keeps hyphens and digits in a name verbatim', () => {
  const row = parseLine('1. Abdul-Rehman Khan 0301-2345678');
  assert.equal(row?.name, 'Abdul-Rehman Khan');
});

test('splitParentTail extracts "s/o" into parent_name, never into the name', () => {
  assert.deepEqual(splitParentTail('Ali s/o Ahmed'), { name: 'Ali', parent_name: 'Ahmed' });
  assert.deepEqual(splitParentTail('Ali d/o Fatima Bibi'), { name: 'Ali', parent_name: 'Fatima Bibi' });
  assert.deepEqual(splitParentTail('Ali w/o Hassan'), { name: 'Ali', parent_name: 'Hassan' });
  assert.deepEqual(splitParentTail('Ahmed Raza'), { name: 'Ahmed Raza', parent_name: null });
  // No name before the tail: do not mangle the line.
  assert.deepEqual(splitParentTail('s/o Ahmed'), { name: 's/o Ahmed', parent_name: null });
});

test('parseLine: "Ali s/o Ahmed" saves student "Ali" + parent "Ahmed"', () => {
  const row = parseLine('1. Ali s/o Ahmed 0301-2345678');
  assert.equal(row?.name, 'Ali');
  assert.equal(row?.parent_name, 'Ahmed');
  assert.equal(row?.parent_phone, '+923012345678');
});

test('parseLine: Urdu name spelling is kept exactly as read', () => {
  const row = parseLine('2. محمد علی');
  assert.equal(row?.name, 'محمد علی');
  assert.equal('name_ur' in row, false);
});

// Dec 2026: a serial printed with the name ("20 Laiba Shah") is ORDER,
// never part of the name — the same strip the table parser, CSV import
// and cleanup tool apply. Urdu-Indic digits ("۲۰") are serials too.
test('parseLine strips a bare serial from the name and keeps it as the roll', () => {
  const row = parseLine('20 Laiba Shah');
  assert.equal(row?.name, 'Laiba Shah');
  assert.equal(row?.roll_no, 20);
});

test('parseLine strips Urdu-Indic digit serials', () => {
  const row = parseLine('۲۰ Ahmed Raza');
  assert.equal(row?.name, 'Ahmed Raza');
  assert.equal(row?.roll_no, 20);
});
