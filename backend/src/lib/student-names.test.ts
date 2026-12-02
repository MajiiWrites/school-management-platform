import { describe, it, expect } from 'vitest';
import { splitLeadingSerial, stripLeadingSerial } from './student-names';

describe('splitLeadingSerial', () => {
  it('strips a bare serial and returns it', () => {
    expect(splitLeadingSerial('20 Laiba Shah')).toEqual({ serial: 20, name: 'Laiba Shah' });
    expect(splitLeadingSerial('1 Ahmed Raza')).toEqual({ serial: 1, name: 'Ahmed Raza' });
  });

  it('strips dotted, parenthesised, dashed and colon serials', () => {
    expect(stripLeadingSerial('20. Laiba Shah')).toBe('Laiba Shah');
    expect(stripLeadingSerial('1) Ahmed Raza')).toBe('Ahmed Raza');
    expect(stripLeadingSerial('1 - Ahmed Raza')).toBe('Ahmed Raza');
    expect(stripLeadingSerial('3: Sana Ahmed')).toBe('Sana Ahmed');
    expect(stripLeadingSerial('1.Ahmed Raza')).toBe('Ahmed Raza');
  });

  it('strips Sr / S.No prefixes', () => {
    expect(splitLeadingSerial('Sr. 3 Sana Ahmed')).toEqual({ serial: 3, name: 'Sana Ahmed' });
    expect(splitLeadingSerial('S.No 5 Bilal Khan')).toEqual({ serial: 5, name: 'Bilal Khan' });
  });

  it('strips Urdu-Indic and Arabic-Indic digit serials', () => {
    expect(splitLeadingSerial('۲۰ Ahmed Raza')).toEqual({ serial: 20, name: 'Ahmed Raza' });
    expect(splitLeadingSerial('٣ Fatima Khan')).toEqual({ serial: 3, name: 'Fatima Khan' });
  });

  it('keeps Urdu names after the serial', () => {
    expect(splitLeadingSerial('20 احمد رضا')).toEqual({ serial: 20, name: 'احمد رضا' });
  });

  it('leaves non-serial leading numbers alone', () => {
    expect(stripLeadingSerial('2019 Batch')).toBe('2019 Batch');
    expect(stripLeadingSerial('Class 5 Ahmed')).toBe('Class 5 Ahmed');
    expect(stripLeadingSerial('Ahmed 20')).toBe('Ahmed 20');
    expect(stripLeadingSerial('2A Ahmed')).toBe('2A Ahmed');
    expect(stripLeadingSerial('1st Position')).toBe('1st Position');
    expect(stripLeadingSerial('20')).toBe('20');
    expect(stripLeadingSerial('')).toBe('');
  });
});
