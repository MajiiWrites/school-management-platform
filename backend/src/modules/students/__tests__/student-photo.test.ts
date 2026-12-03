// Student photo (2026-12-04, item 6): validation, list/detail
// serialisation, create/update storage, and exclusion from change
// history. No DB, no network — fakes in the style of the neighbouring
// student tests.
import { describe, expect, it } from 'vitest';
import {
  PHOTO_DATA_URL_MAX_CHARS,
  createStudent,
  isValidPhotoDataUrl,
  toPublicStudent,
  updateStudent,
} from '../service';

const SCHOOL = 'school-1';
const CLASS = 'class-5a';
const PHOTO_JPEG = `data:image/jpeg;base64,${'A'.repeat(100)}`;
const PHOTO_PNG = `data:image/png;base64,${'B'.repeat(100)}`;

function row(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'stu-1',
    schoolId: SCHOOL,
    classId: CLASS,
    rollNo: 1,
    name: 'Ahmed Raza',
    nameUr: null,
    parentName: 'Muhammad Raza',
    parentPhoneEnc: null,
    parentPhoneHash: null,
    parentOptOut: false,
    status: 'active',
    fatherName: null,
    admissionNo: null,
    dateOfBirth: null,
    gender: null,
    address: null,
    admissionDate: null,
    parent2Name: null,
    parent2PhoneEnc: null,
    parent2PhoneHash: null,
    parent2OptOut: false,
    photoUrl: null,
    idCardIssuedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('isValidPhotoDataUrl', () => {
  it('accepts JPEG/PNG/WebP data URLs within the cap', () => {
    expect(isValidPhotoDataUrl(PHOTO_JPEG)).toBe(true);
    expect(isValidPhotoDataUrl(PHOTO_PNG)).toBe(true);
    expect(isValidPhotoDataUrl(`data:image/webp;base64,${'C'.repeat(50)}`)).toBe(true);
  });
  it('rejects other schemes, GIF, and non-base64 payloads', () => {
    expect(isValidPhotoDataUrl('https://example.com/photo.jpg')).toBe(false);
    expect(isValidPhotoDataUrl(`data:image/gif;base64,${'A'.repeat(10)}`)).toBe(false);
    expect(isValidPhotoDataUrl('data:image/jpeg;base64,not base64!!!')).toBe(false);
    expect(isValidPhotoDataUrl('')).toBe(false);
  });
  it('rejects values over the cap', () => {
    expect(isValidPhotoDataUrl(`data:image/jpeg;base64,${'A'.repeat(PHOTO_DATA_URL_MAX_CHARS)}`)).toBe(false);
  });
});

describe('toPublicStudent photo fields', () => {
  it('lists only has_photo=false when no photo is stored', () => {
    const pub = toPublicStudent(row());
    expect(pub.has_photo).toBe(false);
    expect(pub).not.toHaveProperty('photo_url');
  });
  it('lists has_photo=true without the data URL (list shape)', () => {
    const pub = toPublicStudent(row({ photoUrl: PHOTO_JPEG }));
    expect(pub.has_photo).toBe(true);
    expect(pub).not.toHaveProperty('photo_url');
  });
  it('returns the data URL on the single-student shape only', () => {
    const pub = toPublicStudent(row({ photoUrl: PHOTO_JPEG }), { includePhoto: true });
    expect(pub.has_photo).toBe(true);
    expect(pub.photo_url).toBe(PHOTO_JPEG);
    const none = toPublicStudent(row(), { includePhoto: true });
    expect(none.photo_url).toBeNull();
  });
});

describe('photo storage', () => {
  function updateDb(existing: any) {
    let updatedData: any = null;
    const changePayloads: unknown[] = [];
    const db: any = {
      class: { findFirst: async () => ({ id: CLASS }) },
      student: {
        findMany: async () => [],
        findFirst: async ({ where }: any) => (where?.id === existing.id ? existing : null),
        update: async ({ data }: any) => {
          updatedData = data;
          return { ...existing, ...data };
        },
        create: async ({ data }: any) => ({ id: 'stu-new', ...data, createdAt: new Date(), updatedAt: new Date() }),
      },
      changeLog: {
        create: async (args: any) => {
          changePayloads.push(args);
          return {};
        },
      },
      auditLog: { create: async () => ({}) },
    };
    return { db, getUpdatedData: () => updatedData, changePayloads };
  }

  it('createStudent stores the photo and keeps it out of change history', async () => {
    const { db, changePayloads } = updateDb(row());
    const saved = await createStudent(db, SCHOOL, CLASS, { name: 'Test Kid', roll_no: 2, photo_url: PHOTO_JPEG });
    expect(saved.photoUrl).toBe(PHOTO_JPEG);
    expect(JSON.stringify(changePayloads)).not.toContain('data:image/jpeg');
  });

  it('updateStudent stores the photo and keeps it out of change history', async () => {
    const existing = row();
    const { db, getUpdatedData, changePayloads } = updateDb(existing);
    await updateStudent(db, SCHOOL, 'stu-1', { photo_url: PHOTO_PNG });
    expect(getUpdatedData().photoUrl).toBe(PHOTO_PNG);
    expect(JSON.stringify(changePayloads)).not.toContain('data:image/png');
  });

  it('updateStudent clears the photo on an empty string', async () => {
    const existing = row({ photoUrl: PHOTO_JPEG });
    const { db, getUpdatedData } = updateDb(existing);
    await updateStudent(db, SCHOOL, 'stu-1', { photo_url: '' });
    expect(getUpdatedData().photoUrl).toBeNull();
  });

  it('updateStudent rejects an invalid photo instead of writing it', async () => {
    const { db, getUpdatedData } = updateDb(row());
    await expect(updateStudent(db, SCHOOL, 'stu-1', { photo_url: 'https://example.com/x.jpg' })).rejects.toThrow(
      'under 200 KB',
    );
    expect(getUpdatedData()).toBeNull();
  });

  it('createStudent rejects an invalid photo', async () => {
    const { db } = updateDb(row());
    await expect(
      createStudent(db, SCHOOL, CLASS, { name: 'Test Kid', roll_no: 2, photo_url: 'data:image/gif;base64,AAAA' }),
    ).rejects.toThrow('under 200 KB');
  });
});
