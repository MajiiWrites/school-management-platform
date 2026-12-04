// Staff/teacher photo tests (2026-12-04 follow-up, item 4). Same
// precedent as the student photo: compressed data URL, <=200KB,
// validated in the service (approval replay re-checks), has_photo on
// lists, full data URL only on the single-staff GET.
import { describe, expect, it } from 'vitest';
import type { Db } from '../../../lib/db';
import { FakeDb, seed6C1 } from '../../sessions/__tests__/fake-db';
import * as svc from '../service';

const PHOTO = 'data:image/jpeg;base64,' + 'A'.repeat(100);
const OVERSIZE = 'data:image/jpeg;base64,' + 'A'.repeat(280_001);

function fresh(): Db {
  const fake = new FakeDb();
  seed6C1(fake);
  return fake as unknown as Db;
}

describe('staff photo', () => {
  it('creates with a photo: has_photo set, data URL not in the list shape', async () => {
    const db = fresh();
    const s = await svc.createStaff(db, 'school-6c1', { name: 'Photo Teacher', role: 'teacher', photo_url: PHOTO }, 'admin-1');
    expect(s.has_photo).toBe(true);
    expect(s).not.toHaveProperty('photo_url');
    const single = await svc.getStaff(db, 'school-6c1', s.id as string);
    expect(single.photo_url).toBe(PHOTO);
  });

  it('lists carry has_photo only; a teacher without a photo reports false', async () => {
    const db = fresh();
    await svc.createStaff(db, 'school-6c1', { name: 'With Photo', role: 'teacher', photo_url: PHOTO }, 'admin-1');
    await svc.createStaff(db, 'school-6c1', { name: 'No Photo', role: 'teacher' }, 'admin-1');
    const list = await svc.listStaff(db, 'school-6c1', {});
    expect(list.items.find((i: any) => i.name === 'With Photo')!.has_photo).toBe(true);
    expect(list.items.find((i: any) => i.name === 'No Photo')!.has_photo).toBe(false);
    expect(list.items.every((i: any) => !('photo_url' in i))).toBe(true);
  });

  it('rejects oversize and non-image data URLs at create and update', async () => {
    const db = fresh();
    await expect(svc.createStaff(db, 'school-6c1', { name: 'Big', role: 'teacher', photo_url: OVERSIZE }, 'admin-1')).rejects.toThrow('under 200 KB');
    await expect(svc.createStaff(db, 'school-6c1', { name: 'Gif', role: 'teacher', photo_url: 'data:image/gif;base64,AAAA' }, 'admin-1')).rejects.toThrow('under 200 KB');
    const s = await svc.createStaff(db, 'school-6c1', { name: 'Ok', role: 'teacher', photo_url: PHOTO }, 'admin-1');
    await expect(svc.updateStaff(db, 'school-6c1', s.id as string, { photo_url: OVERSIZE }, 'admin-1')).rejects.toThrow('under 200 KB');
  });

  it('updates the photo and clears it with an empty string', async () => {
    const db = fresh();
    const s = await svc.createStaff(db, 'school-6c1', { name: 'Changer', role: 'teacher' }, 'admin-1');
    expect(s.has_photo).toBe(false);
    const withPhoto = await svc.updateStaff(db, 'school-6c1', s.id as string, { photo_url: PHOTO }, 'admin-1');
    expect(withPhoto.has_photo).toBe(true);
    const cleared = await svc.updateStaff(db, 'school-6c1', s.id as string, { photo_url: '' }, 'admin-1');
    expect(cleared.has_photo).toBe(false);
    expect((await svc.getStaff(db, 'school-6c1', s.id as string)).photo_url).toBeNull();
  });
});
