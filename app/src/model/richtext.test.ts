import { describe, expect, it } from 'vitest';
import { textShapeSize } from './doc';
import { layoutLabel, placeLabel, plainText } from './richtext';
import type { RichLayout } from './richtext';
import { exportSvg } from './svg';

// No canvas in vitest's node environment: every character measures as wide as the font size.
const PX = 14;

const rich = (label: string, w = 0): RichLayout => {
  const l = layoutLabel(label, w);
  if (!l.rich) throw new Error(`not rich: ${label}`);
  return l;
};
const runs = (label: string) => rich(label).rows[0].runs;

describe('inline markup', () => {
  it('reads bold, strike and code, nested too', () => {
    expect(runs('a **b** ~~c~~ `d`')).toEqual([
      { text: 'a ' }, { text: 'b', bold: true }, { text: ' ' }, { text: 'c', strike: true },
      { text: ' ' }, { text: 'd', code: true },
    ]);
    expect(runs('**a ~~b~~**')).toEqual([{ text: 'a ', bold: true }, { text: 'b', bold: true, strike: true }]);
  });

  it('works without spaces around it, as Japanese is written', () => {
    expect(runs('期限は**15分**です')).toEqual([{ text: '期限は' }, { text: '15分', bold: true }, { text: 'です' }]);
  });

  it('leaves code contents alone', () => {
    expect(runs('`a**b**`')).toEqual([{ text: 'a**b**', code: true }]);
  });

  it.each(['2*3*4', 'a ** b ** c', '******', '**open', '``', '~~ x ~~', 'C:\\foo\\bar', '\\\\server\\share', '*it*'])(
    'keeps %s as typed',
    (s) => expect(plainText(s)).toBe(s),
  );

  it('takes a backslash off an escaped marker', () => {
    expect(plainText('\\**a\\**')).toBe('**a**');
    expect(plainText('\\# a')).toBe('# a');
    expect(plainText('\\- a')).toBe('- a');
    expect(plainText('1\\. a')).toBe('1. a');
  });
});

describe('blocks', () => {
  it('leaves plain labels to the plain path', () => {
    for (const s of ['', 'hello\nworld', 'a-b', '#1', '3.14', '-5']) {
      expect(plainText(s)).toBe(s);
    }
    expect(layoutLabel('hello\nworld', 0)).toEqual({ rich: false, lines: ['hello', 'world'] });
  });

  it('sizes headings above body text', () => {
    const [h1, h2, body] = rich('# a\n## b\nc').rows;
    expect([h1.px, h2.px, body.px]).toEqual([PX * 1.5, PX * 1.25, PX]);
    expect(h1.runs[0].bold).toBe(true);
  });

  it('lines list rows up on one left edge, centring the list as a whole', () => {
    const l = rich('- a\n- bbbb\n  - c');
    const { texts } = placeLabel(l, 100, 0, 'middle', 'middle');
    const markers = texts.filter((t) => t.runs[0].text === '•');
    expect(markers).toHaveLength(3);
    expect(markers[0].x).toBe(markers[1].x);
    expect(markers[2].x).toBeGreaterThan(markers[0].x);
    expect(markers[0].x).toBeCloseTo(100 - l.rows[0].list!.w / 2);
  });

  it('wraps a list item under its own text, with one marker', () => {
    const l = rich('- hello world', 9 * PX);
    expect(l.rows.map((r) => r.runs[0].text)).toEqual(['hello', 'world']);
    expect(l.rows.map((r) => r.list!.marker)).toEqual(['•', undefined]);
    expect(l.rows[0].list!.x).toBe(l.rows[1].list!.x);
  });

  it('keeps styling across a wrap', () => {
    const l = rich('**hello world**', 6 * PX);
    expect(l.rows.map((r) => r.runs)).toEqual([[{ text: 'hello', bold: true }], [{ text: 'world', bold: true }]]);
  });

  it('keeps blank lines', () => {
    expect(rich('# a\n\nb').rows).toHaveLength(3);
  });
});

describe('text shape size', () => {
  it('fits the drawn label, with room for the raw one while typing', () => {
    expect(textShapeSize('**abcdef**').w).toBeLessThan(textShapeSize('**abcdef**', undefined, true).w);
    expect(textShapeSize('# abcdef').h).toBeGreaterThan(textShapeSize('abcdef').h);
    expect(textShapeSize('abcdef', undefined, true)).toEqual(textShapeSize('abcdef'));
  });
});

describe('exportSvg', () => {
  it('draws markup and escapes text', () => {
    const svg = exportSvg({
      shapes: [{ id: 'a', kind: 'rect', x: 0, y: 0, w: 400, h: 100, label: '**a<b** `c`' }],
      connectors: [],
    });
    expect(svg).toContain('<tspan font-weight="bold">a&lt;b</tspan>');
    expect(svg).toContain('fill-opacity="0.14"');
    expect(svg).not.toContain('**');
  });
});
