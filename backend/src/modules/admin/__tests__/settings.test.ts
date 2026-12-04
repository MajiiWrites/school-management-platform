// Settings PATCH tolerance (2026-12-04 follow-up, item 2). Pure-function
// tests for validateSettings — no DB. Regression: the frontend's
// School & SMS save echoed the server-derived `gemini_configured`
// field back in the PATCH, and validateSettings rejected the WHOLE
// save with "Unknown setting: gemini_configured" (logo included).
import { describe, expect, it } from 'vitest';
import { validateSettings } from '../service';

describe('validateSettings derived-key tolerance', () => {
  it('accepts a PATCH echoing gemini_configured and persists the real keys only', () => {
    const out = validateSettings({
      school_name: 'Ali Khan Public School',
      logo_url: 'data:image/jpeg;base64,AAAA',
      gemini_configured: true,
    });
    expect(out).toEqual({
      school_name: 'Ali Khan Public School',
      logo_url: 'data:image/jpeg;base64,AAAA',
    });
    expect(out).not.toHaveProperty('gemini_configured');
  });

  it('ignores every other read-only key a GET response carries', () => {
    const out = validateSettings({
      school_name: 'Demo School',
      tehsil: 'T',
      district: 'D',
      province: 'P',
      category: 'C',
      org_type: 'O',
      admin_name: 'A',
      admin_phone_masked: '+92 3XX',
      archived_session_ids: ['s1'],
    });
    expect(out).toEqual({ school_name: 'Demo School' });
  });

  it('still rejects genuinely unknown keys (typo guard preserved)', () => {
    expect(() => validateSettings({ school_nam: 'X' })).toThrow('Unknown setting: school_nam');
    expect(() => validateSettings({ gemini_configured_typo: true })).toThrow('Unknown setting');
  });

  it('validates the three per-position scholarship percents', () => {
    expect(validateSettings({ scholarship_pct_1: 80, scholarship_pct_2: 60, scholarship_pct_3: 40 })).toEqual({
      scholarship_pct_1: 80,
      scholarship_pct_2: 60,
      scholarship_pct_3: 40,
    });
    expect(() => validateSettings({ scholarship_pct_1: 101 })).toThrow('scholarship_pct_1');
    expect(() => validateSettings({ scholarship_pct_2: -1 })).toThrow('scholarship_pct_2');
    expect(() => validateSettings({ scholarship_pct_3: 12.5 })).toThrow('scholarship_pct_3');
  });
});
