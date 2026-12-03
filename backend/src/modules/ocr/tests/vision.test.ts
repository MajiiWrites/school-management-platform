// Vision-prep tests (HOLD H3): strict-JSON schema, ingestion rules,
// garbage gate, OSD gate, and image preparation — all with MOCKED model
// responses. No provider is called, no API key exists, no real photo is
// used as a committed fixture. The canned 7-row response mirrors
// Majid's real handwritten photo ONLY as typed test data (names/phones
// transcribed from the photo; Faheem's number is the PHOTO's 10 digits,
// 0311123414 — it must stay missing, never padded to 11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import sharp from 'sharp';
import {
  prepareVisionImage,
  parseVisionResponse,
  ingestVisionRows,
  assessVisionRead,
  VisionResponseError,
  VISION_LOW_CONFIDENCE,
  VISION_MAX_ROWS,
  VISION_PREP_MAX_WIDTH,
  VISION_UNREADABLE_MESSAGE,
} from '../vision.js';
import { osdCorrectionDegrees, OSD_MIN_CONFIDENCE } from '../ocr-engine.js';
import { hashPhone } from '../phone.js';

process.env.PHONE_ENC_KEY = randomBytes(32).toString('base64');

// Canned model response for Majid's 7-row handwritten list (typed test
// data, NOT a photo fixture). Model `roll` values are deliberately
// wrong (99, 7, 5...) — serial-order assignment must ignore them.
const SEVEN_ROW_RESPONSE = {
  rows: [
    { name: 'Ghaus Bux', parent_name: 'ABC', phone: '03012345678', roll: 99, confidence: 0.95 },
    { name: 'Lala', parent_name: 'DEF', phone: '03087654321', roll: 7, confidence: 0.9 },
    { name: 'Raza', parent_name: 'Ali', phone: '03213456789', roll: 5, confidence: 0.88 },
    { name: 'Faheem', parent_name: 'Khan', phone: '0311123414', roll: 4, confidence: 0.6 },
    { name: 'Ali Hassan', parent_name: 'Ahmed', phone: '03193123456', roll: 3, confidence: 0.93 },
    { name: 'Ahmed', parent_name: 'Iftikhar', phone: '03423456789', roll: 2, confidence: 0.91 },
    { name: 'Raza', parent_name: 'Janib Ali', phone: '03333234335', roll: 1, confidence: 0.85 },
  ],
};

test('parseVisionResponse accepts strict JSON (object and JSON string)', () => {
  const fromObject = parseVisionResponse(SEVEN_ROW_RESPONSE);
  assert.equal(fromObject.length, 7);
  assert.equal(fromObject[0].name, 'Ghaus Bux');
  const fromString = parseVisionResponse(JSON.stringify(SEVEN_ROW_RESPONSE));
  assert.equal(fromString.length, 7);
});

test('parseVisionResponse strips unknown keys instead of rejecting', () => {
  const rows = parseVisionResponse({ rows: [{ name: 'A', extra: 'chatter', nested: { x: 1 } }], model: 'x', usage: 42 });
  assert.equal(rows.length, 1);
  assert.equal('extra' in rows[0], false);
});

test('parseVisionResponse rejects malformed responses with VisionResponseError', () => {
  assert.throws(() => parseVisionResponse('not json'), VisionResponseError);
  assert.throws(() => parseVisionResponse({ rows: 'nope' }), VisionResponseError);
  assert.throws(() => parseVisionResponse({ noRows: [] }), VisionResponseError);
  assert.throws(() => parseVisionResponse(null), VisionResponseError);
  assert.throws(() => parseVisionResponse({ rows: [{ name: 42 }] }), VisionResponseError);
  assert.throws(() => parseVisionResponse({ rows: [{ name: 'A', confidence: 1.5 }] }), VisionResponseError);
  assert.throws(
    () => parseVisionResponse({ rows: Array.from({ length: VISION_MAX_ROWS + 1 }, () => ({ name: 'A' })) }),
    VisionResponseError,
  );
});

test('ingestVisionRows returns exactly the 7 photo rows, serial rolls, verbatim names', () => {
  const modelRows = parseVisionResponse(SEVEN_ROW_RESPONSE);
  const { rows, droppedEmpty, unreadablePhones } = ingestVisionRows(modelRows, []);
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.map((r) => r.roll_no), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(rows[0].name, 'Ghaus Bux');
  assert.equal(rows[0].parent_name, 'ABC');
  assert.equal(rows[0].parent_phone, '+923012345678');
  assert.equal(rows[6].name, 'Raza');
  assert.equal(rows[6].parent_name, 'Janib Ali');
  assert.equal(rows[6].parent_phone, '+923333234335');
  assert.equal(droppedEmpty, 0);
  assert.equal(unreadablePhones, 1);
});

test('ingestVisionRows never invents a digit: the 10-digit photo number stays missing', () => {
  const { rows } = ingestVisionRows(parseVisionResponse(SEVEN_ROW_RESPONSE), []);
  const faheem = rows[3];
  assert.equal(faheem.name, 'Faheem');
  assert.equal(faheem.parent_phone, null);
  assert.equal(faheem.parent_phone_masked, null);
});

test('ingestVisionRows continues rolls after the class max and keeps low-confidence values', () => {
  const existing = [{ name: 'Old Student', roll_no: 12, parent_name: null, parent_phone_hash: null }];
  const { rows } = ingestVisionRows(parseVisionResponse(SEVEN_ROW_RESPONSE), existing);
  assert.deepEqual(rows.map((r) => r.roll_no), [13, 14, 15, 16, 17, 18, 19]);
  assert.equal(rows[3].confidence, 0.6);
  assert.ok((rows[3].confidence ?? 1) < VISION_LOW_CONFIDENCE);
});

test('ingestVisionRows drops empty-name rows and counts them (never silent)', () => {
  const { rows, droppedEmpty } = ingestVisionRows(
    parseVisionResponse({ rows: [{ name: '  ' }, { name: 'Real Name', phone: '03012345678' }] }),
    [],
  );
  assert.equal(rows.length, 1);
  assert.equal(droppedEmpty, 1);
  assert.equal(rows[0].name, 'Real Name');
});

test('ingestVisionRows flags the exact triple school-wide, not same-name alone', () => {
  // The triple lives in ANOTHER class: the class list is empty, the
  // school-wide list holds it (hash of the normalized number). The row
  // must still flag — the Class 5 vs Class Matric case.
  const { rows } = ingestVisionRows(
    parseVisionResponse({ rows: [{ name: 'Ghaus Bux', parent_name: 'ABC', phone: '03012345678' }] }),
    [],
    [{ name: 'Ghaus Bux', roll_no: 1, parent_name: 'ABC', parent_phone_hash: hashPhone('+923012345678') }],
  );
  assert.equal(rows[0].duplicate, true);
  // Same name + same number but a DIFFERENT parent name is NOT the
  // exact triple and must import normally.
  const { rows: rows2 } = ingestVisionRows(
    parseVisionResponse({ rows: [{ name: 'Ghaus Bux', parent_name: 'XYZ', phone: '03012345678' }] }),
    [],
    [{ name: 'Ghaus Bux', roll_no: 1, parent_name: 'ABC', parent_phone_hash: hashPhone('+923012345678') }],
  );
  assert.equal(rows2[0].duplicate, false);
});

test('assessVisionRead gates zero rows, symbol-only and fragment reads', () => {
  assert.equal(assessVisionRead([], { droppedEmpty: 0, unreadablePhones: 0 }).gate, 'unreadable');
  const garbage = assessVisionRead(
    [
      { name: '##', roll_no: 1, parent_phone: null, parent_phone_masked: null, parent_name: null },
      { name: 'SEG', roll_no: 2, parent_phone: null, parent_phone_masked: null, parent_name: null },
      { name: 'ee', roll_no: 3, parent_phone: null, parent_phone_masked: null, parent_name: null },
    ],
    { droppedEmpty: 0, unreadablePhones: 0 },
  );
  assert.equal(garbage.gate, 'unreadable');
  assert.ok(garbage.warnings.includes(VISION_UNREADABLE_MESSAGE));
});

test('assessVisionRead passes a real 7-row read with warnings, never gating on phone coverage', () => {
  const { rows, droppedEmpty, unreadablePhones } = ingestVisionRows(parseVisionResponse(SEVEN_ROW_RESPONSE), []);
  const assessment = assessVisionRead(rows, { droppedEmpty, unreadablePhones });
  assert.equal(assessment.gate, 'ok');
  assert.ok(assessment.warnings.some((w) => w.includes('could not be read clearly')));
  assert.ok(assessment.warnings.some((w) => w.includes('low confidence')));
  assert.equal(assessment.warnings.includes(VISION_UNREADABLE_MESSAGE), false);
});

test('OSD gate: low-confidence answers never rotate, high-confidence answers do', () => {
  // Measured on the real photo: OSD answered 180 deg at confidence
  // 1.51 (wrong — flipped the photo); printed fixtures answer
  // 6.34-13.52 (correct). The gate sits at 5.
  assert.equal(OSD_MIN_CONFIDENCE, 5);
  assert.equal(osdCorrectionDegrees({ degrees: 180, confidence: 1.51 }), 0);
  assert.equal(osdCorrectionDegrees({ degrees: 180, confidence: 1.94 }), 0);
  assert.equal(osdCorrectionDegrees({ degrees: 90, confidence: 6.34 }), 270);
  assert.equal(osdCorrectionDegrees({ degrees: 90, confidence: 5 }), 270);
  assert.equal(osdCorrectionDegrees({ degrees: 0, confidence: 13.52 }), 0);
  assert.equal(osdCorrectionDegrees(null), 0);
});

test('prepareVisionImage caps at 2000px, outputs JPEG, and cleanup removes the temp file', async () => {
  const src = join(tmpdir(), `smp-vision-test-${randomBytes(4).toString('hex')}.png`);
  await sharp({
    create: { width: 3000, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toFile(src);
  const prep = await prepareVisionImage(src);
  assert.equal(prep.skipped, false);
  assert.ok(prep.applied.includes('vision-jpeg'));
  const meta = await sharp(prep.path).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok((meta.width ?? 0) <= VISION_PREP_MAX_WIDTH);
  assert.equal(meta.width, 2000);
  await prep.cleanup();
  await assert.rejects(() => access(prep.path));
});
