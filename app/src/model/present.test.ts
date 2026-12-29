import { describe, expect, it } from 'vitest';
import { cameraFor, cameraPath, presentSteps } from './present';
import type { Doc, Shape } from './types';

const box = (id: string, x: number, y: number, w = 400, h = 300, kind: Shape['kind'] = 'frame'): Shape => ({
  id, kind, x, y, w, h, label: id,
});
const doc = (...shapes: Shape[]): Doc => ({ shapes, connectors: [] });
const ids = (d: Doc) => presentSteps(d).map((s) => s.frameId);

describe('presentSteps', () => {
  it('goes top to bottom, left to right within a row', () => {
    expect(ids(doc(box('d', 500, 400), box('b', 500, 10), box('c', 0, 400), box('a', 0, 0)))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps frames of different heights in one row', () => {
    expect(ids(doc(box('right', 500, 0, 400, 200), box('left', 0, 0, 400, 800)))).toEqual(['left', 'right']);
  });

  it('reads a stack beside a tall frame downwards even when not quite aligned', () => {
    expect(ids(doc(box('low', 500, 400), box('tall', 0, 0, 400, 800), box('high', 516, 0)))).toEqual(['tall', 'high', 'low']);
  });

  it('shows an outer frame, then what is inside it, then the next one', () => {
    const d = doc(
      box('next', 1200, 0, 400, 300),
      box('in2', 500, 50),
      box('in1', 50, 50),
      box('outer', 0, 0, 1000, 400),
      box('deep', 60, 60, 100, 100),
    );
    expect(ids(d)).toEqual(['outer', 'in1', 'deep', 'in2', 'next']);
  });

  it('shows every one of several frames with identical bounds', () => {
    expect(ids(doc(box('a', 0, 0), box('b', 0, 0), box('c', 0, 0)))).toEqual(['a', 'b', 'c']);
  });

  it('falls back to the whole drawing, and to nothing when empty', () => {
    const [whole, ...rest] = presentSteps(doc(box('r', 0, 0, 1000, 300, 'rect')));
    expect(rest).toEqual([]);
    expect(whole).toMatchObject({ frameId: null, x: 0, w: 1000 });
    expect(presentSteps(doc())).toEqual([]);
  });

  it('titles a slide with the first line of the label, without its Markdown', () => {
    const [s] = presentSteps(doc({ ...box('a', 0, 0), label: '# 見出し\n説明' }));
    expect(s.title).toBe('見出し');
  });
});

describe('camera', () => {
  it('fits the whole rect whichever side is the tight one', () => {
    for (const r of [{ x: 0, y: 0, w: 1000, h: 100 }, { x: 0, y: 0, w: 100, h: 1000 }]) {
      const c = cameraFor(r, 16 / 9);
      expect(c.w).toBeGreaterThan(r.w);
      expect(c.w / (16 / 9)).toBeGreaterThan(r.h);
    }
  });

  it('starts and ends exactly where asked, pulling back on the way across', () => {
    const a = { cx: 0, cy: 0, w: 400 };
    const b = { cx: 3000, cy: 500, w: 600 };
    const p = cameraPath(a, b);
    expect(p.at(0).cx).toBeCloseTo(0);
    expect(p.at(0).w).toBeCloseTo(400);
    expect(p.at(0.99999).cx).toBeCloseTo(3000, 0);
    expect(p.at(0.99999).w).toBeCloseTo(600, 0);
    expect(p.at(1)).toEqual(b);
    expect(p.at(0.5).w).toBeGreaterThan(600);
  });

  it('zooms straight in when the centre does not move', () => {
    const p = cameraPath({ cx: 5, cy: 5, w: 1000 }, { cx: 5, cy: 5, w: 250 });
    expect(p.at(0.5)).toEqual({ cx: 5, cy: 5, w: expect.closeTo(500) });
    expect(cameraPath({ cx: 0, cy: 0, w: 9 }, { cx: 0, cy: 0, w: 9 }).length).toBe(0);
  });
});
