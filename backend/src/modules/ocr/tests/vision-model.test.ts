// Live Gemini call tests (H3, provider decided 2026-12-03: Gemini free
// tier). The provider HTTP layer is STUBBED — no real key, no real
// network, no real photo. The fake key below is test-only and must
// never be treated as a credential.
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
} from '../vision.js';

const FAKE_KEY = 'test-only-fake-key';

async function tempImage(): Promise<string> {
  const p = join(tmpdir(), `smp-vision-model-${randomUUID()}.jpg`);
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

test('no key configured: VisionConfigError and no provider call', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([]);
      try {
        await assert.rejects(runVisionModel(file), VisionConfigError);
        assert.equal(stub.calls.length, 0);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('success: parsed JSON returned, key sent only as auth header', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: undefined }, async () => {
    const file = await tempImage();
    try {
      const modelRows = { rows: [{ name: 'Ghaus Bux', parent_name: 'ABC', phone: '03012345678', roll: 1, confidence: 0.9 }] };
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(modelRows) }] } }] }),
      ]);
      try {
        const out = await runVisionModel(file);
        assert.deepEqual(out, modelRows);
        assert.equal(stub.calls.length, 1);
        const call = stub.calls[0]!;
        assert.ok(call.url.includes(VISION_DEFAULT_MODEL), `URL uses default model: ${call.url}`);
        const headers = call.init.headers as Record<string, string>;
        assert.equal(headers['x-goog-api-key'], FAKE_KEY);
        const body = JSON.parse(String(call.init.body));
        assert.equal(body.generationConfig.responseMimeType, 'application/json');
        assert.ok(body.contents[0].parts[1].inline_data.data.length > 0);
        assert.ok(!String(call.init.body).includes('test-only'), 'request body carries no key material');
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('malformed model text: raw string returned for the service gate', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] }),
      ]);
      try {
        assert.equal(await runVisionModel(file), 'not json at all');
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('429 then success: retries once and returns rows', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY }, async () => {
    const file = await tempImage();
    try {
      const modelRows = { rows: [{ name: 'Lala', parent_name: 'DEF', phone: '03087654321', roll: 2, confidence: 0.8 }] };
      const stub = stubFetch([
        jsonResponse(429, { error: { message: 'quota' } }),
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(modelRows) }] } }] }),
      ]);
      try {
        assert.deepEqual(await runVisionModel(file), modelRows);
        assert.equal(stub.calls.length, 2);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('404 unknown model: throws once, message names the model, never the key', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY, [VISION_MODEL_ENV]: 'gemini-nope-404' }, async () => {
    const file = await tempImage();
    try {
      const stub = stubFetch([jsonResponse(404, { error: { message: 'models/gemini-nope-404 is not found' } })]);
      try {
        await assert.rejects(runVisionModel(file), (err: unknown) => {
          assert.ok(err instanceof VisionProviderError);
          assert.match(err.message, /404/);
          assert.match(err.message, /gemini-nope-404/);
          assert.ok(!err.message.includes(FAKE_KEY), 'error never carries the key');
          return true;
        });
        assert.equal(stub.calls.length, 1);
      } finally {
        stub.restore();
      }
    } finally {
      await unlink(file);
    }
  });
});

test('createVisionRunner: undefined without a key, the runner with one', async () => {
  await withEnv({ [VISION_API_KEY_ENV]: undefined }, async () => {
    assert.equal(createVisionRunner(), undefined);
  });
  await withEnv({ [VISION_API_KEY_ENV]: FAKE_KEY }, async () => {
    assert.equal(createVisionRunner(), runVisionModel);
  });
});
