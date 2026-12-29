import { describe, expect, it } from 'vitest';
import { connectorPath, findShape } from './doc';
import { layoutGraph, tidyDoc } from './layout';
import type { Connector, Doc, Shape } from './types';
import { GRID } from './types';

const box = (id: string, x: number, y: number, extra: Partial<Shape> = {}): Shape => ({
  id, kind: 'rect', x, y, w: GRID * 10, h: GRID * 6, label: '', ...extra,
});
const arrow = (from: string, to: string, extra: Partial<Connector> = {}): Connector => ({
  id: `${from}>${to}`, from: { shapeId: from, x: 0, y: 0 }, to: { shapeId: to, x: 0, y: 0 }, label: '', ...extra,
});
const get = (doc: Doc, id: string) => findShape(doc, id)!;
const overlaps = (shapes: Shape[]) =>
  shapes.flatMap((a, i) =>
    shapes.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
      .map((b) => `${a.id}/${b.id}`),
  );
/** Arrows drawn over a box that isn't one of their ends. */
const cuts = (doc: Doc) =>
  doc.connectors.flatMap((c) => {
    const p = connectorPath(doc, c);
    return doc.shapes
      .filter((s) => s.id !== c.from.shapeId && s.id !== c.to.shapeId)
      .filter((s) => {
        for (let t = 0; t <= 1; t += 0.01) {
          const x = p[0].x + (p[p.length - 1].x - p[0].x) * t;
          const y = p[0].y + (p[p.length - 1].y - p[0].y) * t;
          if (x > s.x && x < s.x + s.w && y > s.y && y < s.y + s.h) return true;
        }
        return false;
      })
      .map((s) => `${c.id} over ${s.id}`);
  });

describe('tidyDoc', () => {
  it('straightens a rough left-to-right chain, keeping its top-left', () => {
    const doc: Doc = {
      shapes: [box('a', 37, 50), box('b', 300, 90), box('c', 590, 20)],
      connectors: [arrow('a', 'b'), arrow('b', 'c')],
    };
    const t = tidyDoc(doc);
    expect(new Set(t.shapes.map((s) => s.y))).toEqual(new Set([GRID]));
    expect(t.shapes.map((s) => s.x)).toEqual([32, 32 + 240, 32 + 480]);
  });

  it('follows the way the arrows run, or the way asked for', () => {
    const doc: Doc = { shapes: [box('a', 0, 0), box('b', 40, 200)], connectors: [arrow('a', 'b')] };
    expect(get(tidyDoc(doc), 'b').x).toBe(0);
    expect(get(tidyDoc(doc), 'b').y).toBeGreaterThan(96);
    expect(get(tidyDoc(doc, undefined, 'right'), 'b')).toMatchObject({ y: 0, x: 240 });
  });

  it('centres a box over the branches leaving it, in the order they were in', () => {
    const doc: Doc = {
      shapes: [box('a', 0, 0), box('x', 250, 400), box('y', 270, -100), box('z', 260, 130)],
      connectors: [arrow('a', 'x'), arrow('a', 'y'), arrow('a', 'z')],
    };
    const t = tidyDoc(doc);
    expect(get(t, 'y').y).toBeLessThan(get(t, 'z').y);
    expect(get(t, 'z').y).toBeLessThan(get(t, 'x').y);
    expect(get(t, 'a').y).toBe(get(t, 'z').y);
  });

  it('is stable: tidying a tidy drawing changes nothing', () => {
    const doc: Doc = {
      shapes: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map((id, i) => box(id, i * 130, (i * 97) % 300)),
      connectors: ['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => arrow('a', id)).concat(arrow('h', 'i'), arrow('i', 'j')),
    };
    const once = tidyDoc(doc);
    expect(once).not.toBe(doc);
    expect(tidyDoc(once)).toBe(once);
  });

  it('copes with cycles, two-way arrows and self-loops', () => {
    const doc: Doc = {
      shapes: [box('a', 0, 0), box('b', 200, 30), box('c', 420, 10)],
      connectors: [
        arrow('a', 'b'), arrow('b', 'a'), arrow('b', 'c'), arrow('c', 'a'),
        { ...arrow('b', 'b'), from: { shapeId: 'b', x: 0.5, y: 0 }, to: { shapeId: 'b', x: 1, y: 0.5 } },
      ],
    };
    const t = tidyDoc(doc);
    expect(t.shapes.map((s) => s.x)).toEqual([0, 240, 480]);
    expect(t.connectors).toEqual(doc.connectors);
    expect(cuts(t)).toEqual([]);
  });

  it('keeps an arrow that skips steps clear of the boxes it passes', () => {
    const doc: Doc = {
      shapes: ['a', 'b', 'c', 'd'].map((id, i) => box(id, i * 250, 0)),
      connectors: [arrow('a', 'b'), arrow('b', 'c'), arrow('c', 'd'), arrow('d', 'a')],
    };
    expect(cuts(tidyDoc(doc))).toEqual([]);
    expect(cuts(tidyDoc(doc, undefined, 'down'))).toEqual([]);
  });

  it('puts separate parts and unconnected boxes clear of each other', () => {
    const doc: Doc = {
      shapes: [
        box('title', 0, -100, { kind: 'text', h: 32 }),
        box('a', 0, 0), box('b', 90, 40), box('p', 10, 60), box('q', 200, 80), box('lone', 50, 90),
      ],
      connectors: [arrow('a', 'b'), arrow('p', 'q')],
    };
    const t = tidyDoc(doc);
    expect(overlaps(t.shapes)).toEqual([]);
    expect(get(t, 'title').y).toBeLessThan(get(t, 'a').y);
    expect(get(t, 'lone').y).toBeGreaterThan(get(t, 'q').y);
  });

  it('lines up unconnected boxes in the rows they roughly form', () => {
    const doc: Doc = { shapes: [box('a', 0, 0), box('b', 220, 20), box('c', 10, 170), box('d', 230, 150)], connectors: [] };
    const t = tidyDoc(doc);
    expect([get(t, 'a').y, get(t, 'c').x]).toEqual([get(t, 'b').y, get(t, 'a').x]);
    expect([get(t, 'c').y, get(t, 'd').x]).toEqual([get(t, 'd').y, get(t, 'b').x]);
  });

  it('moves a frame, a group and a bent arrow without disturbing them', () => {
    const doc: Doc = {
      shapes: [
        box('F', 0, 0, { kind: 'frame', w: 500, h: 300 }), box('in1', 50, 50), box('in2', 260, 90),
        box('g1', 600, 33, { groupId: 'g' }), box('g2', 650, 200, { groupId: 'g' }),
        box('m', 900, 10), box('n', 1200, 90),
      ],
      connectors: [
        arrow('in1', 'in2'), arrow('in2', 'g1'), arrow('g2', 'm'),
        arrow('m', 'n', { waypoints: [{ x: 1100, y: 300 }] }),
      ],
    };
    const t = tidyDoc(doc);
    expect(t).not.toBe(doc);
    const rel = (d: Doc, a: string, b: string) => [get(d, b).x - get(d, a).x, get(d, b).y - get(d, a).y];
    for (const [a, b] of [['F', 'in1'], ['F', 'in2'], ['g1', 'g2'], ['m', 'n']]) expect(rel(t, a, b)).toEqual(rel(doc, a, b));
    const bend = (d: Doc) => d.connectors[3].waypoints![0].x - get(d, 'm').x;
    expect(bend(t)).toBe(bend(doc));
    expect(overlaps(['F', 'g1', 'g2', 'm', 'n'].map((id) => get(t, id)))).toEqual([]);
  });

  it('touches only the selection; one selected thing means everything', () => {
    const doc: Doc = {
      shapes: [box('a', 0, 0), box('b', 230, 50), box('c', 500, 77)],
      connectors: [arrow('a', 'b'), arrow('b', 'c')],
    };
    const t = tidyDoc(doc, ['a', 'b']);
    expect(get(t, 'c')).toBe(get(doc, 'c'));
    expect(get(t, 'b').y).toBe(get(t, 'a').y);
    expect(tidyDoc(doc, ['b'])).toEqual(tidyDoc(doc));
  });

  it('leaves a shape alone when a bent arrow ties it to something unselected', () => {
    const doc: Doc = {
      shapes: [box('a', 0, 0), box('b', 230, 50), box('c', 500, 77), box('z', 900, 0)],
      connectors: [arrow('a', 'b'), arrow('b', 'c'), arrow('c', 'z', { waypoints: [{ x: 700, y: 300 }] })],
    };
    expect(get(tidyDoc(doc, ['a', 'b', 'c']), 'c')).toBe(get(doc, 'c'));
  });

  it('lines up shapes picked inside a frame there, growing the frame to hold them', () => {
    const doc: Doc = {
      shapes: [box('F', 0, 0, { kind: 'frame', w: 420, h: 300 }), box('a', 20, 40), box('b', 150, 60), box('c', 200, 180), box('out', 900, 0)],
      connectors: [arrow('a', 'b'), arrow('b', 'c')],
    };
    const t = tidyDoc(doc, ['a', 'b', 'c'], 'right');
    const f = get(t, 'F');
    expect(overlaps(['a', 'b', 'c'].map((id) => get(t, id)))).toEqual([]);
    for (const id of ['a', 'b', 'c']) expect(get(t, id).x + get(t, id).w).toBeLessThanOrEqual(f.x + f.w);
    expect(get(t, 'out')).toBe(get(doc, 'out'));
  });

  it('takes a mark on a shape, and a loose arrow end, along with it', () => {
    const doc: Doc = {
      shapes: [box('a', 0, 0), box('b', 230, 50), box('badge', 240, 60, { w: 32, h: 32 })],
      connectors: [arrow('a', 'b'), { ...arrow('b', 'x'), id: 'loose', to: { x: 500, y: 150 } }],
    };
    const t = tidyDoc(doc);
    const dy = get(t, 'b').y - 50;
    expect(dy).not.toBe(0);
    expect(get(t, 'badge').y).toBe(60 + dy);
    expect(t.connectors[1].to.y).toBe(150 + dy);
  });

  it('never overlaps boxes, whatever the graph, and handles big ones', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let round = 0; round < 60; round++) {
      const n = 2 + rnd(14);
      const shapes = Array.from({ length: n }, (_, i) =>
        box(`s${i}`, rnd(1200), rnd(900), { w: GRID * (3 + rnd(12)), h: GRID * (2 + rnd(8)) }));
      const connectors = Array.from({ length: rnd(n * 2) }, (_, i) => ({ ...arrow(`s${rnd(n)}`, `s${rnd(n)}`), id: `c${i}` }));
      for (const dir of ['right', 'down'] as const) {
        const nodes = shapes.map(({ id, w, h }) => ({ id, w, h }));
        const at = layoutGraph(nodes, connectors.map((c) => ({ from: c.from.shapeId!, to: c.to.shapeId! })), dir);
        expect(overlaps(shapes.map((s) => ({ ...s, ...at.get(s.id)! })))).toEqual([]);
      }
    }
    const big = Array.from({ length: 1500 }, (_, i) => box(`s${i}`, i, i));
    const start = performance.now();
    layoutGraph(big, big.slice(1).map((s, i) => ({ from: `s${i}`, to: s.id })), 'right');
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

