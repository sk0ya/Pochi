import { describe, expect, it } from 'vitest';
import { toMermaid, toOutline } from './diagramWrite';
import type { Connector, Doc, Shape } from './types';
import { emptyDoc } from './types';

const box = (id: string, label: string, x: number, y = 0, extra: Partial<Shape> = {}): Shape => ({
  id, kind: 'rect', x, y, w: 160, h: 64, label, ...extra,
});
const arrow = (from: string, to: string, label = '', extra: Partial<Connector> = {}): Connector => ({
  id: `${from}>${to}`, from: { shapeId: from, x: 0, y: 0 }, to: { shapeId: to, x: 0, y: 0 }, label, ...extra,
});

describe('diagram as text', () => {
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

  it('keeps the kinds of shape and arrow', () => {
    const d: Doc = {
      shapes: [box('a', '開始', 0, 0, { kind: 'ellipse' }), box('b', '金額は?', 300, 0, { kind: 'diamond' }), box('c', '確認', 600)],
      connectors: [
        arrow('a', 'b', '', { dashed: true }), arrow('b', 'c', '10万円以上', { arrowDirection: 'both' }), arrow('a', 'c', '', { arrowDirection: 'none' }),
      ],
    };
    expect(toMermaid(d)).toBe(
      'flowchart LR\n  n1(["開始"])\n  n2{"金額は?"}\n  n3["確認"]\n' +
        '  n1 -.-> n2\n  n2 <-->|"10万円以上"| n3\n  n1 --- n3\n',
    );
    expect(toOutline(d)).toBe('- (開始)\n- {金額は?}\n- 確認\n開始 -.-> 金額は?\n金額は? <-> |10万円以上| 確認\n開始 --- 確認\n');
  });

  it('escapes what Mermaid would take for its own, and keeps a list item on one line', () => {
    const d: Doc = { shapes: [box('a', '"引用" <b>\n#1', 0), box('b', '**重要**', 300)], connectors: [] };
    expect(toMermaid(d)).toBe('flowchart LR\n  n1["#quot;引用#quot; #lt;b#gt;<br/>#35;1"]\n  n2["`**重要**`"]\n');
    expect(toOutline(d)).toBe('- "引用" <b> #1\n- **重要**\n');
  });

  it('tells apart shapes that say the same', () => {
    const d: Doc = { shapes: [box('a', '確認', 0), box('b', '確認', 300)], connectors: [] };
    expect(toOutline(d)).toBe('- 確認\n- 確認 {#2}\n');
  });

  it('writes frames as subgraphs, nested', () => {
    const d: Doc = {
      shapes: [
        box('F', '部門', 0, 0, { kind: 'frame', w: 900, h: 500 }), box('G', '', 400, 100, { kind: 'frame', w: 400, h: 300 }),
        box('a', 'a', 50, 100), box('b', 'b', 450, 200), box('t', '三角', 1200, 0, { kind: 'triangle' }), box('n', 'メモ', 1200, 300, { kind: 'text' }),
      ],
      connectors: [arrow('a', 'b'), arrow('F', 't', '', { strokeWidth: 'thick' })],
    };
    expect(toMermaid(d)).toBe(
      'flowchart LR\n  subgraph n1 ["部門"]\n    n2["a"]\n    subgraph n3 [" "]\n      n4["b"]\n    end\n  end\n' +
        '  n5@{ shape: tri, label: "三角" }\n  n6@{ shape: text, label: "メモ" }\n  n2 --> n4\n  n1 ==> n5\n',
    );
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
