import { describe, it, expect } from 'vitest';
import { escapeCell, toCsv } from '../src/export/csv.js';

describe('formula injection', () => {
  // The attack: a product name in the database begins with "=". Nothing in the
  // API is compromised; the payload executes when an administrator opens the
  // export in a spreadsheet. It is an output-boundary problem.
  it.each([
    ['=HYPERLINK("http://x.test","win")'],
    ['+1+1'],
    ['@SUM(A1:A9)'],
    ['-2+3'],
    ['\t=cmd'],
  ])('neutralises %s', (payload) => {
    expect(escapeCell(payload)).toBe(`"'${payload.replace(/"/g, '""')}"`);
  });

  it('leaves a genuine negative number alone', () => {
    // Quoting "-42" would turn a number into text and break every downstream
    // sum, so the guard has to distinguish a formula from a negative.
    expect(escapeCell('-42')).toBe('"-42"');
    expect(escapeCell(-42)).toBe('"-42"');
    expect(escapeCell('-3.5')).toBe('"-3.5"');
  });

  it('escapes embedded quotes by doubling them', () => {
    expect(escapeCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('renders null and undefined as empty, not as the word null', () => {
    expect(escapeCell(null)).toBe('""');
    expect(escapeCell(undefined)).toBe('""');
  });
});

describe('toCsv', () => {
  it('starts with a BOM so Excel reads it as UTF-8', () => {
    const { content } = toCsv([{ name: 'Müller' }]);
    expect(content.codePointAt(0)).toBe(0xfeff);
    expect(content).toContain('Müller');
  });

  it('takes the union of keys, so a column missing from the first row survives', () => {
    const { content } = toCsv([{ a: 1 }, { a: 2, b: 'late' }]);
    const header = content.replace('﻿', '').split('\r\n')[0];
    expect(header).toBe('"a";"b"');
    expect(content).toContain('"late"');
  });

  it('preserves row order and duplicate rows exactly', () => {
    // The same product at two prices is legitimate data, not a mistake to
    // deduplicate. Row N out must be row N in.
    const rows = [
      { sku: 'SKU-100', price: '41.00' },
      { sku: 'SKU-100', price: '38.00' },
    ];
    const lines = toCsv(rows).content.replace('﻿', '').split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('41.00');
    expect(lines[2]).toContain('38.00');
  });

  it('reports partial so the caller is obliged to mention it', () => {
    expect(toCsv([{ a: 1 }], { partial: true }).partial).toBe(true);
  });

  it('respects an explicit label order', () => {
    const { content } = toCsv([{ b: 2, a: 1 }], { labels: ['a', 'b'] });
    expect(content.replace('﻿', '').split('\r\n')[0]).toBe('"a";"b"');
  });
});
