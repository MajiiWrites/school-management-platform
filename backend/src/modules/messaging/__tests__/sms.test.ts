/**
 * Messaging Center tests (2026-12-03): SMS-app links (sms: URIs), honest
 * "opened" recording, one-channel rule (SIM never picks up an SMS-app
 * row), and the widened delivery-provider CHECK (migration
 * 20261203030000 — exercised on scratch Postgres, not here).
 *
 * Run: cd backend && npm test
 * In-memory fakes only — no DB, no network, no real SMS.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { smsLink } from '../sms';
import {
  getDeviceQueue,
  prepareSmsLinks,
  recordSmsOpened,
  type ServiceDeps,
} from '../service';
import { FakeStore, testCrypto, enc } from './service.test';

const SCHOOL_ID = 'school-1';
const FRIDAY = '2026-11-06';

function deps(store: FakeStore): ServiceDeps {
  return { store, crypto: testCrypto };
}

async function seedHeldRow(
  store: FakeStore,
  opts: { studentId?: string; date?: string; phone?: string; body?: string } = {},
) {
  const studentId = opts.studentId ?? 'stu-1';
  const date = opts.date ?? FRIDAY;
  const { row } = await store.createQueue({
    schoolId: SCHOOL_ID,
    type: 'absent',
    studentId,
    classId: 'class-1',
    parentPhoneEnc: enc(opts.phone ?? '+923001234567'),
    body: opts.body ?? 'Dear Parent, Ayesha Khan was absent today.',
    dedupeKey: `absent:${studentId}:${date}`,
    scheduledFor: new Date(`${date}T09:00:00Z`),
  });
  return row;
}

describe('sms: links', () => {
  it('builds an sms: link with the E.164 number and encoded body', () => {
    expect(smsLink('+923001234567', 'Hello parent')).toBe(
      'sms:+923001234567?body=Hello%20parent',
    );
  });

  it('normalizes a local 03xx number to +92…', () => {
    expect(smsLink('03001234567', 'hi')).toBe('sms:+923001234567?body=hi');
  });

  it('URL-encodes Urdu text intact', () => {
    const url = smsLink('+923001234567', 'عائشہ آج غیر حاضر تھی');
    expect(url).toContain('sms:+923001234567?body=');
    expect(decodeURIComponent(url!.split('body=')[1])).toBe('عائشہ آج غیر حاضر تھی');
  });

  it('returns null for an invalid phone or an empty body', () => {
    expect(smsLink('0301-123', 'hi')).toBeNull();
    expect(smsLink('+923001234567', '   ')).toBeNull();
    expect(smsLink(null, 'hi')).toBeNull();
  });
});

describe('prepareSmsLinks (Approve & SMS, one tap)', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  it('approves held drafts and returns sms: links', async () => {
    const row = await seedHeldRow(store);
    const res = await prepareSmsLinks(deps(store), {
      schoolId: SCHOOL_ID,
      approvedBy: 'admin-1',
      groupId: `class-1:${FRIDAY}:absent`,
    });
    expect(res.approved).toBe(1);
    expect(res.cancelled).toBe(0);
    expect(res.links).toHaveLength(1);
    expect(res.links[0].queueId).toBe(row.id);
    expect(res.links[0].smsUrl).toBe(
      'sms:+923001234567?body=Dear%20Parent%2C%20Ayesha%20Khan%20was%20absent%20today.',
    );
    expect(res.links[0].parentPhoneMasked).toBe('+92 3XX XXXX567');
    // A pending SMS delivery row marks the channel — the SIM must never
    // pick this row up afterwards.
    expect(store.deliveries).toContainEqual(
      expect.objectContaining({ queueId: row.id, provider: 'sms', status: 'pending' }),
    );
    const after = await store.getQueueById(row.id, SCHOOL_ID);
    expect(after?.approvedAt).not.toBeNull();
  });

  it('refuses a still-held row passed by queue id (approval must go through review)', async () => {
    const row = await seedHeldRow(store);
    await expect(
      prepareSmsLinks(deps(store), {
        schoolId: SCHOOL_ID,
        approvedBy: 'admin-1',
        queueIds: [row.id],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('skips a row whose number became undecryptable instead of linking it', async () => {
    await store.createQueue({
      schoolId: SCHOOL_ID,
      type: 'absent',
      studentId: 'stu-1',
      classId: 'class-1',
      parentPhoneEnc: 'not-valid-base64!!!',
      body: 'Absent today.',
      dedupeKey: `absent:stu-1:${FRIDAY}`,
      scheduledFor: new Date(`${FRIDAY}T09:00:00Z`),
    });
    const res = await prepareSmsLinks(deps(store), {
      schoolId: SCHOOL_ID,
      approvedBy: 'admin-1',
      groupId: `class-1:${FRIDAY}:absent`,
    });
    expect(res.links).toHaveLength(0);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toBe('invalid_phone');
  });
});

describe('recordSmsOpened — honest, never "delivered"', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  it('marks the row handed off and records delivery status opened', async () => {
    const row = await seedHeldRow(store);
    await prepareSmsLinks(deps(store), {
      schoolId: SCHOOL_ID,
      approvedBy: 'admin-1',
      groupId: `class-1:${FRIDAY}:absent`,
    });
    const updated = await recordSmsOpened(deps(store), {
      schoolId: SCHOOL_ID,
      queueId: row.id,
      openedBy: 'admin-1',
    });
    expect(updated.status).toBe('sent');
    const deliveries = await store.listDeliveriesForQueueIds([row.id], SCHOOL_ID);
    expect(deliveries.some((d) => d.provider === 'sms' && d.status === 'opened')).toBe(true);
    // Never recorded as delivered.
    expect(deliveries.some((d) => d.status === 'delivered')).toBe(false);
  });

  it('is idempotent — opening the same link twice records once', async () => {
    const row = await seedHeldRow(store);
    await prepareSmsLinks(deps(store), {
      schoolId: SCHOOL_ID,
      approvedBy: 'admin-1',
      groupId: `class-1:${FRIDAY}:absent`,
    });
    await recordSmsOpened(deps(store), { schoolId: SCHOOL_ID, queueId: row.id, openedBy: 'admin-1' });
    await recordSmsOpened(deps(store), { schoolId: SCHOOL_ID, queueId: row.id, openedBy: 'admin-1' });
    const deliveries = await store.listDeliveriesForQueueIds([row.id], SCHOOL_ID);
    expect(deliveries.filter((d) => d.provider === 'sms' && d.status === 'opened')).toHaveLength(1);
  });
});

describe('one channel per message — SIM never picks up an SMS-app row', () => {
  it('excludes the SMS row from the device queue', async () => {
    const store = new FakeStore();
    await store.upsertDevice({ schoolId: SCHOOL_ID, deviceId: 'dev-1', name: 'Admin phone' });
    const row = await seedHeldRow(store);
    await prepareSmsLinks(deps(store), {
      schoolId: SCHOOL_ID,
      approvedBy: 'admin-1',
      groupId: `class-1:${FRIDAY}:absent`,
    });
    const queue = await getDeviceQueue(deps(store), { schoolId: SCHOOL_ID, deviceId: 'dev-1' });
    expect(queue.map((q) => q.queueId)).not.toContain(row.id);
  });
});
