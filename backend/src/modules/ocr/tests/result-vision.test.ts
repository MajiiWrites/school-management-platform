// Result-sheet vision tests (2026-12-04). The provider HTTP layer is
// STUBBED — no real key, no real network, no real photo. The fake key
// below is test-only and must never be treated as a credential.
// Covers: strict-JSON parsing, ingestion (verbatim names, subject
// columns, unreadable numbers, title-echo drops), the garbage gate,
// and the shared HTTP layer (generalised runVisionModel) for the
// result-sheet prompt/schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFile, unlink } from 'node:fs/promises';
import {
  runVisionModel,
  createVisionRunner,
  VisionConfigError,
  VisionProviderError,
  VISION_API_KEY_ENV,
  VISION_MODEL_ENV,
  VISION_DEFAULT_MODEL,
  VISION_UNREADABLE_MESSAGE,
} from '../vision.js';
import {
  parseResultVisionResponse,
  ingestResultVisionRows,
  assessResultVisionRead,
  headingsDeclareNumericColumns,
  runResultVisionModel,
  createResultVisionRunner,
  processResultVisionImage,
  VISION_GATE_RETRY_WARNING,
  VisionResponseError,
} from '../resultVision.js';

const FAKE_KEY = 'test-only-fake-key';

async function tempImage(): Promise<string> {
  const p = join(tmpdir(), `smp-result-vision-${randomUUID()}.jpg`);
  await writeFile(p, randomBytes(64));
  return p;
}

type StubResponse = {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
};

function stubFetch(responses: StubResponse[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {} });
    const next = responses.shift();
    assert.ok(next, 'unexpected extra fetch call');
    return next as unknown as Response;
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(status: number, body: unknown): StubResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  return fn().finally(() => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

/** The 7-row sample sheet (typed, clean): headings + rows as printed. */
function sampleModelResponse() {
  return {
    headings: ['Roll No', 'Student Name', 'Father Name', 'Obtained Marks', 'Total Marks', 'Percentage', 'Grade', 'Position'],
    rows: [
      { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', obtained_marks: 432, total_marks: 500, percentage: 86.4, grade: 'A', position: 3, confidence: 0.95 },
      { roll_no: 2, student_name: 'Sana Tariq', father_name: 'Tariq Mehmood', obtained_marks: 389, total_marks: 500, percentage: 77.8, grade: 'B', position: 5, confidence: 0.95 },
      { roll_no: 3, student_name: 'Usman Ghani', father_name: 'Abdul Ghani', obtained_marks: 356, total_marks: 500, percentage: 71.2, grade: 'B', position: 6, confidence: 0.95 },
      { roll_no: 4, student_name: 'Ayesha Khan', father_name: 'Imran Khan', obtained_marks: 301, total_marks: 500, percentage: 60.2, grade: 'C', position: 7, confidence: 0.95 },
      { roll_no: 5, student_name: 'Hassan Ali', father_name: 'Ali Nawaz', obtained_marks: 445, total_marks: 500, percentage: 89.0, grade: 'A', position: 2, confidence: 0.95 },
      { roll_no: 6, student_name: 'Fatima Zahra', father_name: 'Zahid Hussain', obtained_marks: 478, total_marks: 500, percentage: 95.6, grade: 'A+', position: 1, confidence: 0.95 },
      { roll_no: 7, student_name: 'Omar Farooq', father_name: 'Farooq Ahmed', obtained_marks: 412, total_marks: 500, percentage: 82.4, grade: 'A', position: 4, confidence: 0.95 },
    ],
  };
}

test('parse: sample sheet incl. headings validates', () => {
  const out = parseResultVisionResponse(sampleModelResponse());
  assert.equal(out.rows.length, 7);
  assert.deepEqual(out.headings.slice(0, 3), ['Roll No', 'Student Name', 'Father Name']);
  assert.equal(out.rows[5]?.student_name, 'Fatima Zahra');
  assert.equal(out.rows[5]?.percentage, 95.6);
});

test('parse: subject columns validate; unknown keys stripped', () => {
  const out = parseResultVisionResponse({
    headings: ['Name', 'English', 'Maths'],
    rows: [{ student_name: 'Ali', subject_marks: { English: 80, Maths: 90 }, chatter: 'ignore me' }],
  });
  assert.deepEqual(out.rows[0]?.subject_marks, { English: 80, Maths: 90 });
  assert.equal((out.rows[0] as Record<string, unknown>).chatter, undefined);
});

test('parse: malformed JSON and wrong shapes throw VisionResponseError', () => {
  assert.throws(() => parseResultVisionResponse('not json at all'), VisionResponseError);
  assert.throws(() => parseResultVisionResponse({ rows: 'nope' }), VisionResponseError);
  assert.throws(() => parseResultVisionResponse({ rows: [{ obtained_marks: 10 }] }), VisionResponseError);
  assert.deepEqual(parseResultVisionResponse({ rows: [] }), { headings: [], rows: [] });
});

test('ingest: sample rows verbatim, percentages kept as printed', () => {
  const { rows, droppedEmpty, titleEchoDropped } = ingestResultVisionRows(sampleModelResponse().rows as never);
  assert.equal(rows.length, 7);
  assert.equal(droppedEmpty, 0);
  assert.equal(titleEchoDropped, 0);
  const fatima = rows.find((r) => r.student_name === 'Fatima Zahra')!;
  assert.equal(fatima.father_name, 'Zahid Hussain');
  assert.equal(fatima.obtained_marks, 478);
  assert.equal(fatima.total_marks, 500);
  assert.equal(fatima.percentage, 95.6);
  assert.equal(fatima.grade, 'A+');
  assert.equal(fatima.position, 1);
  assert.deepEqual(fatima.flags, []);
  // A printed percentage is never recomputed: 432/500 = 86.4 either way,
  // so prove it with a deliberately inconsistent print instead.
  const { rows: odd } = ingestResultVisionRows([
    { student_name: 'Odd One', obtained_marks: 100, total_marks: 500, percentage: 42.5, confidence: 0.9 },
  ] as never);
  assert.equal(odd[0]?.percentage, 42.5);
});

test('ingest: numeric strings coerce, unreadable numbers become null, subject sums derive obtained', () => {
  const { rows, unreadableNumbers } = ingestResultVisionRows([
    { student_name: 'Quoted', obtained_marks: '432', total_marks: '500', percentage: '86.4', confidence: 0.9 },
    { student_name: 'Absent Mark', obtained_marks: 'AB', total_marks: 500, confidence: 0.9 },
    { student_name: 'Subjects Only', subject_marks: { English: 80, Maths: 90 }, total_marks: 200, confidence: 0.9 },
  ] as never);
  assert.equal(rows[0]?.obtained_marks, 432);
  assert.equal(rows[0]?.percentage, 86.4);
  assert.equal(rows[1]?.obtained_marks, null);
  assert.equal(rows[1]?.total_marks, 500);
  assert.ok(unreadableNumbers >= 1);
  assert.equal(rows[2]?.obtained_marks, 170);
  assert.deepEqual(rows[2]?.subject_marks, { English: 80, Maths: 90 });
});

test('ingest: title-echo and empty-name rows are dropped and counted', () => {
  const { rows, titleEchoDropped, droppedEmpty } = ingestResultVisionRows([
    { student_name: 'Result Sheet', confidence: 0.9 },
    { student_name: 'Monthly Test December 2026', confidence: 0.9 },
    { student_name: '   ', confidence: 0.9 },
    { student_name: 'Real Student', obtained_marks: 10, total_marks: 100, confidence: 0.9 },
  ] as never);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.student_name, 'Real Student');
  assert.equal(titleEchoDropped, 2);
  assert.equal(droppedEmpty, 1);
});

test('ingest: a heading-named row WITH marks is kept (echo rule needs no content)', () => {
  const { rows } = ingestResultVisionRows([
    { student_name: 'Test', obtained_marks: 50, total_marks: 100, confidence: 0.9 },
  ] as never);
  assert.equal(rows.length, 1);
});

test('ingest: grade letters verbatim, per-field confidence expands', () => {
  const { rows } = ingestResultVisionRows([
    { student_name: 'Low One', obtained_marks: 10, total_marks: 100, grade: 'b+', confidence: 0.4 },
    { student_name: 'Mixed', obtained_marks: 10, total_marks: 100, confidence: { obtained_marks: 0.2, student_name: 0.95 } },
  ] as never);
  assert.equal(rows[0]?.grade, 'B+');
  assert.equal(rows[0]?.confidence.obtained_marks, 0.4);
  assert.equal(rows[1]?.confidence.obtained_marks, 0.2);
  assert.equal(rows[1]?.confidence.student_name, 0.95);
});

test('gate: zero rows, symbol-only, and fragment majorities gate unreadable', () => {
  const zero = assessResultVisionRead([], { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 });
  assert.equal(zero.gate, 'unreadable');
  assert.deepEqual(zero.warnings, [VISION_UNREADABLE_MESSAGE]);

  const symbols = assessResultVisionRead(
    ingestResultVisionRows([
      { student_name: '!!!', obtained_marks: 1, total_marks: 2 },
      { student_name: '???', obtained_marks: 1, total_marks: 2 },
    ] as never).rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
  );
  assert.equal(symbols.gate, 'unreadable');

  const fragments = assessResultVisionRead(
    ingestResultVisionRows([
      { student_name: 'Re', obtained_marks: 1, total_marks: 2 },
      { student_name: 'Mo', obtained_marks: 1, total_marks: 2 },
    ] as never).rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
  );
  assert.equal(fragments.gate, 'unreadable');
});

test('gate: good rows pass with warnings for echoes, unreadable cells, low confidence', () => {
  // NOTE (2026-12-04 headings-independent gate): the blank-marks row
  // must stay a MINORITY here. With only two surviving rows and one
  // blank, the >= 50% no-result-content rule correctly gates — that
  // boundary is covered by the empty-headings degraded test. A third
  // good row keeps this fixture an unambiguous passing read, so the
  // warnings below are exercised on the 'ok' path.
  const ingested = ingestResultVisionRows([
    { student_name: 'Result Sheet' },
    { student_name: 'Good One', obtained_marks: '??', total_marks: 100, confidence: 0.5 },
    { student_name: 'Good Two', obtained_marks: 50, total_marks: 100, confidence: 0.95 },
    { student_name: 'Good Three', obtained_marks: 75, total_marks: 100, confidence: 0.95 },
  ] as never);
  const assessment = assessResultVisionRead(ingested.rows, {
    droppedEmpty: ingested.droppedEmpty,
    titleEchoDropped: ingested.titleEchoDropped,
    unreadableNumbers: ingested.unreadableNumbers,
  });
  assert.equal(assessment.gate, 'ok');
  assert.ok(assessment.warnings.some((w) => w.includes('title/header')));
  assert.ok(assessment.warnings.some((w) => w.includes('could not be read clearly')));
  assert.ok(assessment.warnings.some((w) => w.includes('low confidence')));
});

test('runResultVisionModel: no key -> VisionConfigError, no call', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([]);
      try {
        await assert.rejects(runResultVisionModel(file), VisionConfigError);
        assert.equal(stub.calls.length, 0);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('runResultVisionModel: success uses result prompt/schema, default model, header-only key', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const model = sampleModelResponse();
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(model) }] } }] }),
      ]);
      try {
        const out = await runResultVisionModel(file);
        assert.deepEqual(out, model);
        assert.equal(stub.calls.length, 1);
        const call = stub.calls[0]!;
        assert.ok(call.url.includes(VISION_DEFAULT_MODEL), `URL uses default model: ${call.url}`);
        const headers = call.init.headers as Record<string, string>;
        assert.equal(headers['x-goog-api-key'], FAKE_KEY);
        const body = JSON.parse(String(call.init.body));
        assert.match(body.contents[0].parts[0].text, /result sheet/i);
        assert.match(body.contents[0].parts[0].text, /subject_marks/);
        const schemaProps = Object.keys(body.generationConfig.responseSchema.properties.rows.items.properties);
        assert.ok(schemaProps.includes('subject_marks'));
        assert.ok(schemaProps.includes('percentage'));
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('runResultVisionModel: malformed model text returned raw; 429 retried; 404 throws', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] }),
      ]);
      try {
        assert.equal(await runResultVisionModel(file), 'not json at all');
      } finally {
        stub.restore();
      }

      const retry = stubFetch([
        jsonResponse(429, { error: { message: 'high demand' } }),
        jsonResponse(429, { error: { message: 'high demand' } }),
        jsonResponse(429, { error: { message: 'high demand' } }),
      ]);
      try {
        await assert.rejects(runResultVisionModel(file), VisionProviderError);
        assert.equal(retry.calls.length, 3);
      } finally {
        retry.restore();
      }

      const notFound = stubFetch([jsonResponse(404, { error: { message: 'model not found' } })]);
      try {
        await assert.rejects(runResultVisionModel(file), VisionProviderError);
        assert.equal(notFound.calls.length, 1);
      } finally {
        notFound.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('createResultVisionRunner: undefined without a key, the runner with one', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: undefined }, async () => {
    assert.equal(createResultVisionRunner(), undefined);
  });
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY }, async () => {
    assert.equal(createResultVisionRunner(), runResultVisionModel);
  });
});

test('runVisionModel defaults unchanged: one-arg call sends the student-list prompt/schema', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const modelRows = { rows: [{ name: 'Ghaus Bux', phone: '03012345678' }] };
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(modelRows) }] } }] }),
      ]);
      try {
        assert.deepEqual(await runVisionModel(file), modelRows);
        const body = JSON.parse(String(stub.calls[0]!.init.body));
        assert.match(body.contents[0].parts[0].text, /student list/i);
        const schemaProps = Object.keys(body.generationConfig.responseSchema.properties.rows.items.properties);
        assert.ok(schemaProps.includes('phone'));
        assert.ok(!schemaProps.includes('subject_marks'));
        assert.equal(createVisionRunner(), runVisionModel);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

// --- 2026-12-04 fixes: subjects-as-array, all-null-marks gate, gate retry ---

test('parse: subject_marks as ARRAY validates; OBJECT shape still accepted defensively', () => {
  const arrayForm = parseResultVisionResponse({
    headings: ['Name', 'English', 'Maths'],
    rows: [
      {
        student_name: 'Ali',
        subject_marks: [
          { subject: 'English', marks: 80 },
          { subject: 'Maths', marks: '90' },
          { subject: 'Science', marks: null },
        ],
      },
    ],
  });
  assert.deepEqual(arrayForm.rows[0]?.subject_marks, [
    { subject: 'English', marks: 80 },
    { subject: 'Maths', marks: '90' },
    { subject: 'Science', marks: null },
  ]);
  const objectForm = parseResultVisionResponse({
    rows: [{ student_name: 'Ali', subject_marks: { English: 80, Maths: 90 } }],
  });
  assert.deepEqual(objectForm.rows[0]?.subject_marks, { English: 80, Maths: 90 });
});

test('parse: malformed subject entries throw VisionResponseError', () => {
  assert.throws(
    () => parseResultVisionResponse({ rows: [{ student_name: 'Ali', subject_marks: [{ marks: 80 }] }] }),
    VisionResponseError,
  );
  assert.throws(
    () => parseResultVisionResponse({ rows: [{ student_name: 'Ali', subject_marks: 'nope' }] }),
    VisionResponseError,
  );
});

test('ingest: ARRAY subjects map to the object shape, obtained summed, empty array stays {}', () => {
  const { rows } = ingestResultVisionRows([
    {
      student_name: 'Array Kid',
      subject_marks: [
        { subject: 'English', marks: 80 },
        { subject: 'Maths', marks: '90' },
        { subject: 'Science', marks: null },
      ],
      total_marks: 300,
      confidence: 0.9,
    },
    { student_name: 'No Subjects', subject_marks: [], total_marks: 100, confidence: 0.9 },
  ] as never);
  assert.deepEqual(rows[0]?.subject_marks, { English: 80, Maths: 90 });
  assert.equal(rows[0]?.obtained_marks, 170);
  assert.equal(rows[0]?.percentage, 56.67);
  assert.deepEqual(rows[1]?.subject_marks, {});
  assert.equal(rows[1]?.obtained_marks, null);
});

test('ingest: duplicate subject labels in ARRAY keep the last entry', () => {
  const { rows } = ingestResultVisionRows([
    {
      student_name: 'Dup',
      subject_marks: [
        { subject: 'English', marks: 10 },
        { subject: 'English', marks: 42 },
      ],
      total_marks: 100,
    },
  ] as never);
  assert.deepEqual(rows[0]?.subject_marks, { English: 42 });
});

test('gate: all-null-marks read on a subject-column sheet gates unreadable (live defect shape)', () => {
  const headings = ['Roll No', 'Student Name', 'Father Name', 'English', 'Maths', 'Science', 'Total'];
  const ingested = ingestResultVisionRows([
    { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', total_marks: 300, confidence: 0.9 },
    { roll_no: 2, student_name: 'Sana Tariq', father_name: 'Tariq Mehmood', total_marks: 300, confidence: 0.9 },
    { roll_no: 3, student_name: 'Usman Ghani', father_name: 'Abdul Ghani', total_marks: 300, confidence: 0.9 },
  ] as never);
  assert.equal(ingested.rows.length, 3);
  const assessment = assessResultVisionRead(
    ingested.rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
    headings,
  );
  assert.equal(assessment.gate, 'unreadable');
  assert.ok(assessment.warnings.includes(VISION_UNREADABLE_MESSAGE));
});

test('gate: Urdu numeric headings declare numeric columns; identity-only headings do not', () => {
  assert.equal(headingsDeclareNumericColumns(['رول نمبر', 'نام', 'حاصل کردہ', 'کل']), true);
  assert.equal(headingsDeclareNumericColumns(['رول نمبر', 'نام', 'والد']), false);
  assert.equal(headingsDeclareNumericColumns(['Roll No', 'Student Name', 'Father Name']), false);
  assert.equal(headingsDeclareNumericColumns(['Roll No', 'Student Name', 'English', 'Total']), true);
  assert.equal(headingsDeclareNumericColumns([]), false);
});

test('gate: mixed reply keeps the blank-marks row with low confidence + warning', () => {
  const headings = ['Roll No', 'Student Name', 'Obtained Marks', 'Total Marks'];
  const modelRows = [
    { roll_no: 1, student_name: 'Pop One', obtained_marks: 432, total_marks: 500, confidence: 0.95 },
    { roll_no: 2, student_name: 'Pop Two', obtained_marks: 389, total_marks: 500, confidence: 0.95 },
    { roll_no: 3, student_name: 'Pop Three', obtained_marks: 356, total_marks: 500, confidence: 0.95 },
    { roll_no: 4, student_name: 'Pop Four', obtained_marks: 301, total_marks: 500, confidence: 0.95 },
    { roll_no: 5, student_name: 'Pop Five', obtained_marks: 445, total_marks: 500, confidence: 0.95 },
    { roll_no: 6, student_name: 'Pop Six', obtained_marks: 478, total_marks: 500, confidence: 0.95 },
    { roll_no: 7, student_name: 'Absent Kid', father_name: 'Some Dad', total_marks: 500, confidence: 0.9 },
  ] as never;
  const ingested = ingestResultVisionRows(modelRows);
  assert.equal(ingested.rows.length, 7);
  const blank = ingested.rows.find((r) => r.student_name === 'Absent Kid')!;
  assert.equal(blank.obtained_marks, null);
  assert.ok(blank.confidence.obtained_marks < 0.7);
  const assessment = assessResultVisionRead(
    ingested.rows,
    { droppedEmpty: ingested.droppedEmpty, titleEchoDropped: ingested.titleEchoDropped, unreadableNumbers: ingested.unreadableNumbers },
    headings,
  );
  assert.equal(assessment.gate, 'ok');
  assert.ok(assessment.warnings.some((w) => w.includes('no marks at all')));
  assert.ok(assessment.warnings.some((w) => w.includes('low confidence')));
});

test('gate: name-only rows gate unreadable even with identity-only headings (no usable result read)', () => {
  // Justification (2026-12-04 headings-independent fix): in the
  // RESULTS flow a read of name-only rows carries no result data at
  // all — it is a degraded read, not a conservative pass. The old
  // expectation (pass with warnings) let such rows reach review with
  // every mark null. Gating fires the one gate-retry, and only a
  // second degraded read reaches the user as unreadable.
  const ingested = ingestResultVisionRows([
    { student_name: 'Only Names One' },
    { student_name: 'Only Names Two' },
  ] as never);
  const assessment = assessResultVisionRead(
    ingested.rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
    ['Student Name'],
  );
  assert.equal(assessment.gate, 'unreadable');
  assert.ok(assessment.warnings.includes(VISION_UNREADABLE_MESSAGE));
});

test('gate: empty headings + all rows null marks gates unreadable (live run-1 shape)', () => {
  // Live 2026-12-04 run 1: the model returned headings [] and 7 rows
  // with names/fathers/rolls/total exact but obtained, percentage,
  // grade, and position all null — and the old headings-conditioned
  // rule let it through to review with gate null.
  const ingested = ingestResultVisionRows([
    { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', total_marks: 500, confidence: 0.9 },
    { roll_no: 2, student_name: 'Sana Tariq', father_name: 'Tariq Mehmood', total_marks: 500, confidence: 0.9 },
    { roll_no: 3, student_name: 'Usman Ghani', father_name: 'Abdul Ghani', total_marks: 500, confidence: 0.9 },
    { roll_no: 4, student_name: 'Ayesha Khan', father_name: 'Imran Khan', total_marks: 500, confidence: 0.9 },
    { roll_no: 5, student_name: 'Hassan Ali', father_name: 'Ali Nawaz', total_marks: 500, confidence: 0.9 },
    { roll_no: 6, student_name: 'Fatima Zahra', father_name: 'Zahid Hussain', total_marks: 500, confidence: 0.9 },
    { roll_no: 7, student_name: 'Omar Farooq', father_name: 'Farooq Ahmed', total_marks: 500, confidence: 0.9 },
  ] as never);
  assert.equal(ingested.rows.length, 7);
  assert.ok(ingested.rows.every((r) => r.obtained_marks === null && r.percentage === null && r.grade === null && r.position === null));
  const assessment = assessResultVisionRead(
    ingested.rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
    [],
  );
  assert.equal(assessment.gate, 'unreadable');
  assert.ok(assessment.warnings.includes(VISION_UNREADABLE_MESSAGE));
});

test('gate: empty headings + populated rows pass (headings are not required for a good read)', () => {
  const ingested = ingestResultVisionRows(sampleModelResponse().rows as never);
  const assessment = assessResultVisionRead(
    ingested.rows,
    { droppedEmpty: 0, titleEchoDropped: 0, unreadableNumbers: 0 },
    [],
  );
  assert.equal(assessment.gate, 'ok');
  assert.equal(ingested.rows.length, 7);
});

test('schema: responseSchema declares subject_marks as an ARRAY of {subject, marks}', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const model = sampleModelResponse();
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(model) }] } }] }),
      ]);
      try {
        await runResultVisionModel(file);
        const body = JSON.parse(String(stub.calls[0]!.init.body));
        assert.match(body.contents[0].parts[0].text, /ARRAY of \{subject, marks\}/);
        const subjectMarks = body.generationConfig.responseSchema.properties.rows.items.properties.subject_marks;
        assert.equal(subjectMarks.type, 'ARRAY');
        assert.deepEqual(Object.keys(subjectMarks.items.properties), ['subject', 'marks']);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

const stubPrep = async (filePath: string) => ({ path: filePath, applied: [], skipped: true, cleanup: async () => {} });

test('retry: gated read then good read uses the good rows, one extra call, marker recorded', async () => {
  const gated = {
    headings: ['Roll No', 'Student Name', 'English', 'Total'],
    rows: [
      { roll_no: 1, student_name: 'Bilal Ahmed', total_marks: 300 },
      { roll_no: 2, student_name: 'Sana Tariq', total_marks: 300 },
    ],
  };
  let calls = 0;
  const runVision = async () => {
    calls += 1;
    return calls === 1 ? gated : sampleModelResponse();
  };
  const out = await processResultVisionImage('/tmp/sheet.png', {
    runVision: runVision as never,
    prepareVisionImage: stubPrep as never,
  });
  assert.equal(calls, 2);
  assert.equal(out.rows.length, 7);
  assert.equal(out.gate, undefined);
  assert.ok(out.warnings.includes(VISION_GATE_RETRY_WARNING));
});

test('retry: empty-headings degraded read then good read uses the good rows (live run-1 shape)', async () => {
  // The gate now fires regardless of headings, so the one gate-retry
  // engages for the degraded empty-headings read too — exactly the
  // live run-1 case, where no retry fired at all.
  const degraded = {
    headings: [],
    rows: [
      { roll_no: 1, student_name: 'Bilal Ahmed', father_name: 'Muhammad Ahmed', total_marks: 500 },
      { roll_no: 2, student_name: 'Sana Tariq', father_name: 'Tariq Mehmood', total_marks: 500 },
    ],
  };
  let calls = 0;
  const runVision = async () => {
    calls += 1;
    return calls === 1 ? degraded : sampleModelResponse();
  };
  const out = await processResultVisionImage('/tmp/sheet.png', {
    runVision: runVision as never,
    prepareVisionImage: stubPrep as never,
  });
  assert.equal(calls, 2);
  assert.equal(out.rows.length, 7);
  assert.equal(out.gate, undefined);
  assert.ok(out.warnings.includes(VISION_GATE_RETRY_WARNING));
});

test('retry: two gated reads return unreadable with the marker, exactly two calls', async () => {
  let calls = 0;
  const runVision = async () => {
    calls += 1;
    return { headings: [], rows: [] };
  };
  const out = await processResultVisionImage('/tmp/sheet.png', {
    runVision: runVision as never,
    prepareVisionImage: stubPrep as never,
  });
  assert.equal(calls, 2);
  assert.deepEqual(out.rows, []);
  assert.equal(out.gate, 'unreadable');
  assert.ok(out.warnings.includes(VISION_UNREADABLE_MESSAGE));
  assert.ok(out.warnings.includes(VISION_GATE_RETRY_WARNING));
});

test('retry: malformed first reply then good read uses the good rows', async () => {
  let calls = 0;
  const runVision = async () => {
    calls += 1;
    return calls === 1 ? 'not json at all' : sampleModelResponse();
  };
  const out = await processResultVisionImage('/tmp/sheet.png', {
    runVision: runVision as never,
    prepareVisionImage: stubPrep as never,
  });
  assert.equal(calls, 2);
  assert.equal(out.rows.length, 7);
  assert.ok(out.warnings.includes(VISION_GATE_RETRY_WARNING));
});

test('retry: provider 429 then good consumes no gate retry (two fetch calls total)', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([
        jsonResponse(429, { error: { message: 'high demand' } }),
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(sampleModelResponse()) }] } }] }),
      ]);
      try {
        const out = await processResultVisionImage(file, {
          runVision: runResultVisionModel,
          prepareVisionImage: (async () => ({ path: file, applied: [], skipped: true, cleanup: async () => {} })) as never,
        });
        assert.equal(stub.calls.length, 2);
        assert.equal(out.rows.length, 7);
        assert.ok(!out.warnings.includes(VISION_GATE_RETRY_WARNING));
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});
