import { describe, expect, it } from 'vitest';
import { buildDiagram } from './diagramBuild';
import { parseDiagram } from './diagramText';
import { toMermaid, toOutline } from './diagramWrite';
import type { Connector, Doc, Shape } from './types';
import { emptyDoc } from './types';

const box = (id: string, label: string, x: number, y = 0, extra: Partial<Shape> = {}): Shape => ({
  id, kind: 'rect', x, y, w: 160, h: 64, label, ...extra,
});
const arrow = (from: string, to: string, label = '', extra: Partial<Connector> = {}): Connector => ({
  id: `${from}>${to}`, from: { shapeId: from, x: 0, y: 0 }, to: { shapeId: to, x: 0, y: 0 }, label, ...extra,
});
const readBack = (text: string): Doc => {
  const g = parseDiagram(text);
  if ('error' in g) throw new Error(g.error);
  expect(g.skipped).toEqual([]);
  return buildDiagram(emptyDoc(), g, { x: 0, y: 0, w: 1000, h: 700 })!.doc;
};
/** What survives: the shapes, and arrows between them, whatever the ids and order. */
const gist = (d: Doc, kinds = true) => {
  const name = (id?: string) => {
    const s = d.shapes.find((x) => x.id === id)!;
    return kinds ? `${s.kind} ${s.label}` : s.label;
  };
  return {
    shapes: d.shapes.map((s) => name(s.id)).sort(),
    arrows: d.connectors
      .map((c) => `${name(c.from.shapeId)} ${c.arrowDirection ?? 'end'}${c.dashed ? ' dashed' : ''} ${c.label} ${name(c.to.shapeId)}`)
      .sort(),
  };
};

const awkward = [
  '**重要** な確認', '`a -> b` を実行', 'x -> y', '# 見出し\n- 項目 1\n- 項目 2', '"引用"', 'a | b', '{波}', '[角](丸)', 'C:\\temp\\new',
  '- 箇条', '1. 番号', '<b>&amp;</b> #1;', '末尾 {#3}', '~~旧~~ → 新', '/tidy', 'end', 'graph', 'A & B', '"', '`', 'サーバー', '50%; 100%', '  字下げ',
];

describe('text round trip', () => {
  const doc: Doc = {
    shapes: [
      box('a', '開始', 0, 0, { kind: 'ellipse' }), box('b', '金額は?', 300, 0, { kind: 'diamond' }),
      box('c', '確認', 600, -100), box('d', '確認', 600, 100), box('e', '完了', 900), box('z', '別件', 0, 400),
    ],
    connectors: [
      arrow('a', 'b'), arrow('b', 'c', '10万円以上'), arrow('b', 'd', 'a | "b"\nc'), arrow('c', 'e'), arrow('d', 'e'),
      arrow('e', 'a', '差し戻し', { dashed: true }), arrow('c', 'd', '', { arrowDirection: 'both' }),
      arrow('a', 'z', '', { arrowDirection: 'none' }), arrow('b', 'b', '再計算'),
    ],
  };

  it('Mermaid and list both bring back the same diagram', () => {
    expect(gist(readBack(toMermaid(doc)))).toEqual(gist(doc));
    expect(gist(readBack(toOutline(doc)))).toEqual(gist(doc));
    // The two 確認 stay told apart.
    const again = readBack(toOutline(doc));
    const second = again.connectors.find((c) => c.label.startsWith('a |'))!.to.shapeId;
    expect(again.connectors.filter((c) => c.from.shapeId === second)).toHaveLength(1);
  });

  it('keeps labels full of markup and marks, on shapes and arrows', () => {
    for (const kind of ['rect', 'diamond', 'ellipse'] as const) {
      const d: Doc = {
        shapes: awkward.map((l, i) => box(`s${i}`, l, i * 200, 0, { kind })),
        connectors: awkward.slice(1).map((l, i) => arrow(`s${i}`, `s${i + 1}`, l)),
      };
      // Mermaid trims its labels.
      const trimmed = { shapes: d.shapes.map((s) => ({ ...s, label: s.label.trim() })), connectors: d.connectors.map((c) => ({ ...c, label: c.label.trim() })) };
      expect(gist(readBack(toMermaid(d)))).toEqual(gist(trimmed));
      expect(gist(readBack(toOutline(d)))).toEqual(gist(d));
    }
  });

  it('writes a list anyone can read', () => {
    const d: Doc = {
      shapes: [box('a', '受付', 0), box('b', '審査', 300), box('c', '承認', 600, 0), box('d', '却下', 600, 200)],
      connectors: [arrow('a', 'b'), arrow('b', 'c', 'OK'), arrow('b', 'd'), arrow('d', 'a')],
    };
    expect(toOutline(d)).toBe('- 受付\n  - 審査\n    - |OK| 承認\n    - 却下\n却下 -> 受付\n');
    expect(toMermaid(d)).toBe(
      'flowchart LR\n  n1["受付"]\n  n2["審査"]\n  n3["承認"]\n  n4["却下"]\n' +
        '  n1 --> n2\n  n2 -->|"OK"| n3\n  n2 --> n4\n  n4 --> n1\n',
    );
  });

  it('writes frames as subgraphs, nested', () => {
    const d: Doc = {
      shapes: [
        box('F', '部門', 0, 0, { kind: 'frame', w: 900, h: 500 }), box('G', '', 400, 100, { kind: 'frame', w: 400, h: 300 }),
        box('a', 'a', 50, 100), box('b', 'b', 450, 200), box('t', '三角', 1200, 0, { kind: 'triangle' }), box('n', 'メモ', 1200, 300, { kind: 'text' }),
      ],
      connectors: [arrow('a', 'b'), arrow('F', 't', '', { strokeWidth: 'thick' })],
    };
    const back = readBack(toMermaid(d));
    expect(gist(back)).toEqual(gist(d));
    expect(back.connectors.map((c) => c.strokeWidth)).toContain('thick');
    const inside = (o: Shape, i: Shape) => i.x > o.x && i.x + i.w < o.x + o.w && i.y > o.y && i.y + i.h < o.y + o.h;
    const [f, g] = ['部門', ''].map((l) => back.shapes.find((s) => s.label === l)!);
    expect(inside(f, g)).toBe(true);
    expect(inside(g, back.shapes.find((s) => s.label === 'b')!)).toBe(true);
  });

  it('turns a backward arrow around and leaves loose ones out', () => {
    const d: Doc = {
      shapes: [box('a', 'a', 0), box('b', 'b', 300)],
      connectors: [arrow('b', 'a', '', { arrowDirection: 'start' }), { ...arrow('a', 'q'), to: { x: 9, y: 9 } }],
    };
    expect(toOutline(d)).toBe('- a\n  - b\n');
  });

  it('survives overlapping frames and an empty drawing', () => {
    const f = { kind: 'frame' as const, w: 300, h: 300 };
    expect(toMermaid({ shapes: [box('F', 'F', 0, 0, f), box('G', 'G', 0, 0, f)], connectors: [] })).toContain('subgraph');
    expect(toOutline(emptyDoc())).toBe('');
  });
});
