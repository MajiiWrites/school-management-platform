// Unit tests for the posters service (2026-12-04, item 5). Self-contained
// in-memory fake for the schoolPoster delegate only; the Gemini text call
// is stubbed via fetchImpl / polishFn — no network, no key in any file.
// The GEMINI_API_KEY env var is set/restored around the tests that need
// it; each test file runs in its own worker, so this cannot leak.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../lib/db';
import {
  PosterConfigError,
  PosterPolishError,
  assertPosterImage,
  createPoster,
  deletePoster,
  geminiConfigured,
  isValidPosterImage,
  listPosters,
  normalizeDesign,
  polishPosterText,
  regeneratePoster,
  updatePoster,
} from './service';

type Row = Record<string, any>;
let seq = 0;

class FakePosters {
  rows: Row[] = [];
  findMany({ where, orderBy }: any = {}): Row[] {
    let list = this.rows.filter((r) => !where || Object.entries(where).every(([k, v]) => r[k] === v));
    if (orderBy) {
      const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
      list = [...list].sort((a, b) => {
        for (const spec of specs) {
          for (const [field, dir] of Object.entries(spec)) {
            if (a[field] === b[field]) continue;
            return (dir === 'desc' ? -1 : 1) * (a[field] < b[field] ? -1 : 1);
          }
        }
        return 0;
      });
    }
    return list;
  }
  findFirst(args: any): Row | null {
    return this.findMany(args)[0] ?? null;
  }
  create({ data }: any): Row {
    const row: Row = {
      id: `poster-${++seq}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      sourceAnnouncementId: null,
      createdBy: null,
      ...data,
    };
    this.rows.push(row);
    return row;
  }
  update({ where, data }: any): Row {
    const row = this.rows.find((r) => r.id === where.id);
    if (!row) throw new Error('not found');
    Object.assign(row, data, { updatedAt: new Date() });
    return row;
  }
  delete({ where }: any): Row {
    const i = this.rows.findIndex((r) => r.id === where.id);
    if (i < 0) throw new Error('not found');
    return this.rows.splice(i, 1)[0];
  }
}

function makeDb(): { db: Db; posters: FakePosters } {
  const posters = new FakePosters();
  const db = { schoolPoster: posters } as unknown as Db;
  return { db, posters };
}

const KEY_SENTINEL = 'test-key-never-real';

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.GEMINI_API_KEY;
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedKey;
});

function envelopeReply(title: string, body: string) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () =>
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ title, body }) }] } }] }),
  };
}

describe('normalizeDesign', () => {
  it('defaults an empty design', () => {
    expect(normalizeDesign(undefined)).toEqual({ template: 'announcement', size: '4:5' });
    expect(normalizeDesign({})).toEqual({ template: 'announcement', size: '4:5' });
  });
  it('coerces unknown template/size and strips unknown keys', () => {
    expect(normalizeDesign({ template: 'sparkle', size: '9:16', bogus: 1 })).toEqual({
      template: 'announcement',
      size: '4:5',
    });
    expect(normalizeDesign({ template: 'event', size: '1:1' })).toEqual({ template: 'event', size: '1:1' });
  });
  it('keeps original + caps history at 5', () => {
    const history = Array.from({ length: 7 }, (_, i) => ({ title: `t${i}`, body: `b${i}` }));
    const d = normalizeDesign({ template: 'admission', size: '4:5', original: { title: 'o', body: 'ob' }, history });
    expect(d.history).toHaveLength(5);
    expect(d.history![0].title).toBe('t2');
    expect(d.original).toEqual({ title: 'o', body: 'ob' });
  });
  it('keeps the result template and valid custom fields, drops invalid ones', () => {
    const img = 'data:image/jpeg;base64,' + 'A'.repeat(10);
    const d = normalizeDesign({ template: 'result', size: '1:1', accentColor: '#1D4ED8', imageUrl: img });
    expect(d).toEqual({ template: 'result', size: '1:1', accentColor: '#1d4ed8', imageUrl: img });
    expect(normalizeDesign({ accentColor: 'red' })).toEqual({ template: 'announcement', size: '4:5' });
    expect(normalizeDesign({ accentColor: '#12345' })).toEqual({ template: 'announcement', size: '4:5' });
    expect(normalizeDesign({ imageUrl: 'data:image/gif;base64,AAAA' })).toEqual({ template: 'announcement', size: '4:5' });
    expect(normalizeDesign({ imageUrl: '' })).toEqual({ template: 'announcement', size: '4:5' });
  });
  it('rejects an oversize custom image instead of silently dropping it', () => {
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(280_001);
    expect(isValidPosterImage(big)).toBe(false);
    expect(() => assertPosterImage({ imageUrl: big })).toThrow('under 200 KB');
    expect(() => assertPosterImage({ imageUrl: 'data:image/gif;base64,AAAA' })).toThrow('under 200 KB');
    expect(() => assertPosterImage({ imageUrl: '' })).not.toThrow();
    expect(() => assertPosterImage({})).not.toThrow();
  });
});

describe('geminiConfigured', () => {
  it('is false without the env var and true with it', () => {
    delete process.env.GEMINI_API_KEY;
    expect(geminiConfigured()).toBe(false);
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    expect(geminiConfigured()).toBe(true);
  });
});

describe('createPoster', () => {
  it('creates from the admin text with no polish', async () => {
    const { db, posters } = makeDb();
    const { poster, polishFailed } = await createPoster(db, 'school-1', 'admin-1', {
      title: 'Admissions Open',
      body: 'Classes 1 to 5. Visit the school office.',
    });
    expect(polishFailed).toBe(false);
    expect(poster.polished).toBe(false);
    expect(poster.title).toBe('Admissions Open');
    expect(posters.rows).toHaveLength(1);
  });

  it('rejects empty title / overlong body', async () => {
    const { db } = makeDb();
    await expect(createPoster(db, 'school-1', null, { title: ' ', body: 'x' })).rejects.toThrow();
    await expect(createPoster(db, 'school-1', null, { title: 't', body: 'x'.repeat(2001) })).rejects.toThrow();
  });

  it('polishes when a key is set and keeps the original in design', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const { db } = makeDb();
    const polishFn = async () => ({ title: 'Admissions Open!', body: 'Classes 1 to 5 — visit us.' });
    const { poster, polishFailed } = await createPoster(
      db,
      'school-1',
      'admin-1',
      { title: 'Admissions Open', body: 'Classes 1 to 5. Visit the school office.', polish: true },
      { schoolName: 'Demo School', polishFn },
    );
    expect(polishFailed).toBe(false);
    expect(poster.polished).toBe(true);
    expect(poster.title).toBe('Admissions Open!');
    expect(poster.design.original).toEqual({ title: 'Admissions Open', body: 'Classes 1 to 5. Visit the school office.' });
  });

  it('falls back to the admin text when polish fails', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const { db } = makeDb();
    const polishFn = async () => {
      throw new PosterPolishError('boom');
    };
    const { poster, polishFailed } = await createPoster(
      db,
      'school-1',
      null,
      { title: 'Admissions Open', body: 'Visit us.', polish: true },
      { polishFn },
    );
    expect(polishFailed).toBe(true);
    expect(poster.polished).toBe(false);
    expect(poster.title).toBe('Admissions Open');
    expect(poster.body).toBe('Visit us.');
  });

  it('refuses polish when no key is configured', async () => {
    delete process.env.GEMINI_API_KEY;
    const { db } = makeDb();
    await expect(
      createPoster(db, 'school-1', null, { title: 't', body: 'b', polish: true }),
    ).rejects.toThrow('not connected');
  });

  it('persists a custom design (result template, accent, image) and rejects an oversize image', async () => {
    const { db, posters } = makeDb();
    const img = 'data:image/jpeg;base64,' + 'A'.repeat(10);
    const { poster } = await createPoster(db, 'school-1', 'admin-1', {
      title: 'Topper Result',
      body: 'Maryam Bibi — 274/300',
      design: { template: 'result', size: '1:1', accentColor: '#1D4ED8', imageUrl: img },
    });
    expect(poster.design).toEqual({ template: 'result', size: '1:1', accentColor: '#1d4ed8', imageUrl: img });
    expect(posters.rows).toHaveLength(1);
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(280_001);
    await expect(
      createPoster(db, 'school-1', 'admin-1', { title: 't', body: 'b', design: { imageUrl: big } }),
    ).rejects.toThrow('under 200 KB');
  });
});

describe('polishPosterText', () => {
  it('throws PosterConfigError without a key and never calls fetch', async () => {
    delete process.env.GEMINI_API_KEY;
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return envelopeReply('t', 'b');
    }) as any;
    await expect(polishPosterText({ title: 't', body: 'b', schoolName: 'S' }, fetchImpl)).rejects.toBeInstanceOf(
      PosterConfigError,
    );
    expect(called).toBe(false);
  });

  it('returns the parsed polished text', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const out = await polishPosterText(
      { title: 't', body: 'b', schoolName: 'Demo School' },
      (async () => envelopeReply('Better title', 'Better body')) as any,
    );
    expect(out).toEqual({ title: 'Better title', body: 'Better body' });
  });

  it('retries a 429 then succeeds', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 429, headers: { get: () => '0' }, text: async () => '{"error":{"message":"busy"}}' };
      }
      return envelopeReply('T2', 'B2');
    }) as any;
    const out = await polishPosterText({ title: 't', body: 'b', schoolName: 'S' }, fetchImpl);
    expect(out.title).toBe('T2');
    expect(calls).toBe(2);
  });

  it('throws on a non-retryable provider error', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const fetchImpl = (async () => ({
      ok: false,
      status: 400,
      headers: { get: () => null },
      text: async () => '{"error":{"message":"bad key"}}',
    })) as any;
    await expect(polishPosterText({ title: 't', body: 'b', schoolName: 'S' }, fetchImpl)).rejects.toBeInstanceOf(
      PosterPolishError,
    );
  });

  it('throws when the model reply is not the expected JSON shape', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const fetchImpl = (async () => envelopeReply('', '')) as any;
    await expect(polishPosterText({ title: 't', body: 'b', schoolName: 'S' }, fetchImpl)).rejects.toBeInstanceOf(
      PosterPolishError,
    );
  });
});

describe('update / regenerate / delete / list', () => {
  it('edits text and merges design', async () => {
    const { db } = makeDb();
    const { poster } = await createPoster(db, 'school-1', null, { title: 'Old', body: 'Body', design: { size: '1:1' } });
    const updated = await updatePoster(db, 'school-1', poster.id, { title: 'New', design: { template: 'event' } });
    expect(updated.title).toBe('New');
    expect(updated.body).toBe('Body');
    expect(updated.design).toEqual({ template: 'event', size: '1:1' });
    await expect(updatePoster(db, 'school-2', poster.id, { title: 'x' })).rejects.toThrow('not found');
  });

  it('keeps a stored custom image when the patch omits it, clears it on an empty string', async () => {
    const { db } = makeDb();
    const img = 'data:image/png;base64,' + 'A'.repeat(10);
    const { poster } = await createPoster(db, 'school-1', null, {
      title: 'T',
      body: 'B',
      design: { template: 'result', accentColor: '#B45309', imageUrl: img },
    });
    const kept = await updatePoster(db, 'school-1', poster.id, { design: { template: 'announcement' } });
    expect(kept.design.imageUrl).toBe(img);
    expect(kept.design.accentColor).toBe('#b45309');
    const cleared = await updatePoster(db, 'school-1', poster.id, { design: { imageUrl: '' } });
    expect(cleared.design.imageUrl).toBeUndefined();
    expect(cleared.design.template).toBe('announcement');
  });

  it('regenerates with polish, keeps history and original', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const { db } = makeDb();
    const { poster } = await createPoster(db, 'school-1', null, { title: 'V1', body: 'B1' });
    const polishFn = async () => ({ title: 'V2', body: 'B2' });
    const { poster: regen, polishFailed } = await regeneratePoster(
      db,
      'school-1',
      poster.id,
      { polish: true },
      { polishFn },
    );
    expect(polishFailed).toBe(false);
    expect(regen.title).toBe('V2');
    expect(regen.design.history).toEqual([{ title: 'V1', body: 'B1' }]);
    expect(regen.design.original).toEqual({ title: 'V1', body: 'B1' });
  });

  it('regenerate keeps the current text when polish fails', async () => {
    process.env.GEMINI_API_KEY = KEY_SENTINEL;
    const { db } = makeDb();
    const { poster } = await createPoster(db, 'school-1', null, { title: 'V1', body: 'B1' });
    const polishFn = async () => {
      throw new PosterPolishError('down');
    };
    const { poster: kept, polishFailed } = await regeneratePoster(db, 'school-1', poster.id, { polish: true }, { polishFn });
    expect(polishFailed).toBe(true);
    expect(kept.title).toBe('V1');
  });

  it('regenerate without polish is rejected', async () => {
    const { db } = makeDb();
    const { poster } = await createPoster(db, 'school-1', null, { title: 'V1', body: 'B1' });
    await expect(regeneratePoster(db, 'school-1', poster.id, {})).rejects.toThrow();
  });

  it('lists newest first and deletes school-scoped', async () => {
    const { db, posters } = makeDb();
    posters.rows.push(
      { id: 'p-old', schoolId: 'school-1', title: 'Old', body: 'b', design: {}, polished: false, sourceAnnouncementId: null, createdBy: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01') },
      { id: 'p-new', schoolId: 'school-1', title: 'New', body: 'b', design: {}, polished: false, sourceAnnouncementId: null, createdBy: null, createdAt: new Date('2026-02-01'), updatedAt: new Date('2026-02-01') },
      { id: 'p-other', schoolId: 'school-2', title: 'Other', body: 'b', design: {}, polished: false, sourceAnnouncementId: null, createdBy: null, createdAt: new Date('2026-03-01'), updatedAt: new Date('2026-03-01') },
    );
    const list = await listPosters(db, 'school-1');
    expect(list.map((p) => p.id)).toEqual(['p-new', 'p-old']);
    await expect(deletePoster(db, 'school-2', 'p-new')).rejects.toThrow('not found');
    await deletePoster(db, 'school-1', 'p-new');
    expect((await listPosters(db, 'school-1')).map((p) => p.id)).toEqual(['p-old']);
  });
});
