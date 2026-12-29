import { describe, expect, it } from 'vitest';
import { buildDiagram } from './diagramBuild';
import { parseDiagram } from './diagramText';
import type { TextGraph } from './diagramText';
import type { Doc, Shape } from './types';
import { emptyDoc, GRID } from './types';

const read = (text: string): TextGraph => {
  const g = parseDiagram(text);
  if ('error' in g) throw new Error(g.error);
  return g;
};
/** `a>b`, `a>b:label`, by label. */
const links = (g: TextGraph) =>
  g.edges.map((e) => `${g.nodes[e.from].label}>${g.nodes[e.to].label}${e.label ? `:${e.label}` : ''}`);
const names = (g: TextGraph) => g.nodes.map((n) => n.label);

describe('arrows', () => {
  it('chains boxes, one per name', () => {
    const g = read('受付 -> 審査 -> 承認\n審査->却下\n却下 → 受付');
    expect(names(g)).toEqual(['受付', '審査', '承認', '却下']);
    expect(links(g)).toEqual(['受付>審査', '審査>承認', '審査>却下', '却下>受付']);
  });

  it('takes labels, line styles, and arrows typed full-width', () => {
    const g = read('a -> |OK| b <-> c --- d -.-> e ー＞ f');
    expect(g.edges.map((e) => [e.label, e.arrow, !!e.dashed])).toEqual([
      ['OK', 'end', false], ['', 'both', false], ['', 'none', false], ['', 'end', true], ['', 'end', false],
    ]);
  });

  it('goes on from the line before when a line starts with an arrow', () => {
    expect(links(read('受付\n-> 審査\n-> 承認'))).toEqual(['受付>審査', '審査>承認']);
  });

  it('reads shapes', () => {
    const g = read('(開始) -> {金額は?} -> [承認]\n金額は? -> (A)と(B)');
    expect(g.nodes.map((n) => [n.label, n.kind])).toEqual([
      ['開始', 'ellipse'], ['金額は?', 'diamond'], ['承認', 'rect'], ['(A)と(B)', 'rect'],
    ]);
  });

  it('leaves Markdown, and arrows that are text, alone', () => {
    expect(names(read('**重要** -> `a -> b` -> "x -> y\\n2行目" -> C\\->D'))).toEqual([
      '**重要**', '`a -> b`', 'x -> y\n2行目', 'C->D',
    ]);
    expect(names(read('"引用" と本文 -> サーバー->DB'))).toEqual(['"引用" と本文', 'サーバー', 'DB']);
    expect(names(read('~~旧~~ -> a-b'))).toEqual(['~~旧~~', 'a-b']);
  });
});

describe('lists', () => {
  it('points from each item to the ones under it', () => {
    const g = read('- 受付\n  - 審査\n    - |OK| 承認\n  - 却下\n- 別件');
    expect(links(g)).toEqual(['受付>審査', '審査>承認:OK', '受付>却下']);
    expect(names(g)).toContain('別件');
  });

  it('takes other bullets, tabs, full-width spaces and bare indents', () => {
    expect(links(read('* a\n\t1. b\n\t2. c'))).toEqual(['a>b', 'a>c']);
    expect(links(read('・親\n　・子\n　　・孫'))).toEqual(['親>子', '子>孫']);
    expect(links(read('親\n  子1\n  子2'))).toEqual(['親>子1', '親>子2']);
  });

  it('keeps items with the same words apart; arrows refer back to items', () => {
    const g = read('- 設計\n  - 確認\n- 実装\n  - 確認 {#2}\n確認 {#2} -> 設計\n確認 -> 実装');
    expect(names(g)).toEqual(['設計', '確認', '実装', '確認']);
    expect(g.edges.slice(2)).toMatchObject([{ from: 3, to: 0 }, { from: 1, to: 2 }]);
  });
});

describe('Mermaid', () => {
  it('reads nodes, links and direction', () => {
    const g = read(`flowchart LR
      A[受付] --> B{金額は?}
      B -->|10万円以上| C(部長承認)
      B -- 未満 --> D([自動承認])
      C & D ==> E((完了))
      E -.-> A; A --- E
      A <--> C %% nothing
    `.replace(' %% nothing', ''));
    expect(g.dir).toBe('LR');
    expect(g.skipped).toEqual([]);
    expect(g.nodes.map((n) => `${n.label}/${n.kind}`)).toEqual([
      '受付/rect', '金額は?/diamond', '部長承認/rect', '自動承認/ellipse', '完了/ellipse',
    ]);
    expect(links(g)).toEqual([
      '受付>金額は?', '金額は?>部長承認:10万円以上', '金額は?>自動承認:未満',
      '部長承認>完了', '自動承認>完了', '完了>受付', '受付>完了', '受付>部長承認',
    ]);
    expect(g.edges.slice(3).map((e) => [e.arrow, !!e.dashed, !!e.thick])).toEqual([
      ['end', false, true], ['end', false, true], ['end', true, false], ['none', false, false], ['both', false, false],
    ]);
  });

  it('reads the tight and the wordy ways of writing links', () => {
    expect(links(read('graph TD\nA-->B-->C\nB-.注意.->D\nC== 太字 ==>D\nA---->D\nA --text--- D\nmy-node --> A'))).toEqual([
      'A>B', 'B>C', 'B>D:注意', 'C>D:太字', 'A>D', 'A>D:text', 'my-node>A',
    ]);
  });

  it('decodes quoted labels', () => {
    const g = read('flowchart TB\na["x --> y; [z]<br/>#quot;q#quot; #35;1 &lt;b&gt;"] --> b["`**太字**`"]');
    expect(names(g)).toEqual(['x --> y; [z]\n"q" #1 <b>', '**太字**']);
  });

  it('turns subgraphs into frames, nested, and skips styling', () => {
    const g = read(`\`\`\`mermaid
%%{init: {}}%%
flowchart TB
  subgraph one [営業部]
    direction LR
    a --> b
    subgraph two
      c
    end
  end
  classDef x fill:#fff
  style a fill:#f9f
  d:::x --> one
  e@{ shape: tri, label: "三角" }
\`\`\``);
    const at = (l: string) => g.nodes.findIndex((n) => n.label === l);
    expect(g.nodes[at('営業部')].kind).toBe('frame');
    expect(g.nodes[at('a')].parent).toBe(at('営業部'));
    expect(g.nodes[at('two')].parent).toBe(at('営業部'));
    expect(g.nodes[at('c')].parent).toBe(at('two'));
    expect(g.nodes[at('d')].parent).toBeUndefined();
    expect(g.nodes[at('三角')].kind).toBe('triangle');
    expect(links(g)).toEqual(['a>b', 'd>営業部']);
    expect(g.skipped).toEqual([]);
  });

  it('says what it could not read', () => {
    expect(read('flowchart LR\na --> b\n?? !! ??').skipped).toEqual(['?? !! ??']);
    expect(parseDiagram('sequenceDiagram\nA->>B: hi')).toHaveProperty('error');
    expect(parseDiagram('  \n ')).toHaveProperty('error');
    expect(names(read('graph -> pie'))).toEqual(['graph', 'pie']);
  });
});

describe('buildDiagram', () => {
  const view = { x: 0, y: 0, w: 1200, h: 800 };
  const box = (id: string, label: string, x: number, y: number): Shape => ({ id, kind: 'rect', x, y, w: 160, h: 96, label });
  const by = (doc: Doc, label: string) => doc.shapes.find((s) => s.label === label)!;

  it('lays a chain out in the middle of the view', () => {
    const { doc, ids } = buildDiagram(emptyDoc(), read('a -> b -> c'), view)!;
    expect(ids).toHaveLength(3);
    expect(new Set(doc.shapes.map((s) => s.y)).size).toBe(1);
    expect(doc.shapes.map((s) => s.x)).toEqual([...doc.shapes.map((s) => s.x)].sort((p, q) => p - q));
    expect(Math.abs(by(doc, 'b').x + 80 - 600)).toBeLessThanOrEqual(GRID);
    expect(doc.connectors).toHaveLength(2);
  });

  it('grows what is already drawn, moving none of it', () => {
    const start: Doc = { shapes: [box('1', '受付', 0, 0), box('2', '**審査**', 240, 0)], connectors: [] };
    const { doc } = buildDiagram(start, read('受付 -> 審査 -> 却下 -> 通知'), view)!;
    expect(doc.shapes.slice(0, 2)).toEqual(start.shapes);
    expect(doc.shapes).toHaveLength(4);
    expect(by(doc, '却下').x).toBeGreaterThan(400);
    expect(by(doc, '通知').x).toBeGreaterThan(by(doc, '却下').x);
    expect(doc.connectors[0]).toMatchObject({ from: { shapeId: '1' }, to: { shapeId: '2' } });
    // Said again, nothing is added twice.
    expect(buildDiagram(doc, read('受付 -> 審査 -> 却下'), view)).toBeNull();
  });

  it('starts afresh for a name on its own, and for one that could be several shapes', () => {
    const start: Doc = { shapes: [box('1', 'x', 2000, 0), box('2', 'x', 2000, 200)], connectors: [] };
    expect(buildDiagram(start, read('x -> y'), view)!.doc.shapes).toHaveLength(4);
    const one: Doc = { shapes: [box('1', 'x', 2000, 0)], connectors: [] };
    expect(buildDiagram(one, read('x'), view)!.doc.shapes).toHaveLength(2);
  });

  it('goes below what is in the way', () => {
    const start: Doc = { shapes: [box('1', 'x', 560, 360)], connectors: [] };
    expect(by(buildDiagram(start, read('a -> b'), view)!.doc, 'a').y).toBeGreaterThan(456);
  });

  it('puts frames around their contents and under them', () => {
    const { doc } = buildDiagram(emptyDoc(), read('flowchart LR\nx --> a\nsubgraph s [枠]\na --> b\nsubgraph t\nc\nend\nend'), view)!;
    const frame = by(doc, '枠');
    for (const l of ['a', 'b', 't', 'c']) {
      const s = by(doc, l);
      expect(s.x).toBeGreaterThan(frame.x);
      expect(s.y).toBeGreaterThan(frame.y);
      expect(s.x + s.w).toBeLessThan(frame.x + frame.w);
      expect(s.y + s.h).toBeLessThan(frame.y + frame.h);
    }
    expect(doc.shapes.indexOf(frame)).toBeLessThan(doc.shapes.indexOf(by(doc, 't')));
    expect(by(doc, 'x').x + 160).toBeLessThan(frame.x);
  });

  it('runs right to left and bottom to top when Mermaid says so', () => {
    const rl = buildDiagram(emptyDoc(), read('graph RL\na --> b'), view)!.doc;
    expect(by(rl, 'b').x).toBeLessThan(by(rl, 'a').x);
    const bt = buildDiagram(emptyDoc(), read('graph BT\na --> b'), view)!.doc;
    expect(by(bt, 'b').y).toBeLessThan(by(bt, 'a').y);
  });

  it('starts a loop at the box written first, whatever else feeds into it', () => {
    const { doc } = buildDiagram(emptyDoc(), read('開始 -> 受付 -> 台帳 -> 開始\n注意 -> 台帳'), view)!;
    expect(by(doc, '開始').x).toBeLessThan(by(doc, '受付').x);
    expect(by(doc, '受付').x).toBeLessThan(by(doc, '台帳').x);
  });

  it('makes a self-loop with feet on the shape', () => {
    const { doc } = buildDiagram(emptyDoc(), read('a -> a'), view)!;
    expect(doc.shapes).toHaveLength(1);
    expect(doc.connectors[0].from).toMatchObject({ x: 0.5, y: 0 });
  });
});
