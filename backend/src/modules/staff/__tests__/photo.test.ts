/**
 * Teacher-list photo parsing tests (2026-12-03): pure text in, editable
 * rows out. No Tesseract, no DB — the route test would need the OCR
 * engine, so the parser carries its own coverage here.
 */
import { describe, it, expect } from 'vitest';
import { parseTeacherListText } from '../photo';

describe('parseTeacherListText', () => {
  it('parses name + phone + CNIC + subject from plain lines', () => {
    const rows = parseTeacherListText(
      '1. Ahmed Raza 0301 2345678 35202-1234567-1 Mathematics\n' +
        '2. Ayesha Khan 0302-7654321 35202-7654321-9 English, Urdu\n',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      name: 'Ahmed Raza',
      phone: '+923012345678',
      cnic: '35202-1234567-1',
      subjects: ['Mathematics'],
    });
    expect(rows[1].name).toBe('Ayesha Khan');
    expect(rows[1].phone).toBe('+923027654321');
    expect(rows[1].cnic).toBe('35202-7654321-9');
    expect(rows[1].subjects).toContain('English');
  });

  it('accepts a plain 13-digit CNIC and strips serial prefixes', () => {
    const rows = parseTeacherListText('3) Bilal Hussain 3520212345671 Science');
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Bilal Hussain');
    expect(rows[0].cnic).toBe('35202-1234567-1');
    expect(rows[0].phone).toBeNull();
  });

  it('skips header and blank lines, keeps rows without a phone', () => {
    const rows = parseTeacherListText(
      'Teacher List\nName | Phone | CNIC | Subject\n\nSana Malik Islamiat\n',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Sana Malik');
    expect(rows[0].subjects).toContain('Islamiat');
  });

  it('returns no rows for empty text', () => {
    expect(parseTeacherListText('')).toEqual([]);
    expect(parseTeacherListText('   \n\n')).toEqual([]);
  });
});
