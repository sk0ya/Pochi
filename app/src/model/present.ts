import { docBounds } from './doc';
import { plainText } from './richtext';
import type { Doc, Shape } from './types';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One stop of a presentation. `frameId` is null for the stand-in shown when the diagram has
 * no frames at all: the whole drawing as a single slide. */
export interface PresentStep extends Rect {
  frameId: string | null;
  title: string;
}

/** Narrowest the whole-drawing slide gets, so a lone small shape isn't blown up to fill a wall. */
const WHOLE_MIN_W = 640;

const contains = (f: Rect, s: Rect): boolean =>
  s.x >= f.x && s.y >= f.y && s.x + s.w <= f.x + f.w && s.y + s.h <= f.y + f.h;

/** Splits `items` into bands along one axis: each band is opened by its earliest member and
 * takes in whatever overlaps that member by at least half of the shorter of the two. */
function bands(items: Shape[], pos: 'x' | 'y', size: 'w' | 'h'): Shape[][] {
  const out: Shape[][] = [];
  for (const s of [...items].sort((a, b) => a[pos] - b[pos])) {
    const band = out.find(([head]) => {
      const overlap = Math.min(head[pos] + head[size], s[pos] + s[size]) - Math.max(head[pos], s[pos]);
      return overlap >= Math.min(head[size], s[size]) / 2;
    });
    if (band) band.push(s);
    else out.push([s]);
  }
  return out;
}

/** Rows top to bottom, left to right within a row, and frames stacked in one column of a row
 * top to bottom. `w`/`b` group rows by how close the *centres* are (readingOrder in
 * state/reducer.ts), which suits shapes of similar size; frames vary far more, and two that
 * line up at the top but differ in height would come out right-to-left. Hence overlap. */
function inReadingOrder(frames: Shape[]): Shape[] {
  return bands(frames, 'y', 'h').flatMap((row) =>
    bands(row, 'x', 'w').flatMap((col) => col.sort((a, b) => a.y - b.y || a.x - b.x)),
  );
}

/** The slides of `doc`, in the order they are shown. A frame holding other frames comes first,
 * then the ones inside it, then its next sibling: the overview, then the details. */
export function presentSteps(doc: Doc): PresentStep[] {
  const frames = doc.shapes.filter((s) => s.kind === 'frame');
  if (!frames.length) {
    const b = docBounds(doc);
    if (!b) return [];
    const w = Math.max(b.w, WHOLE_MIN_W);
    return [{ frameId: null, title: '全体', x: b.x - (w - b.w) / 2, y: b.y, w, h: b.h }];
  }
  // Of two frames with the same bounds, the earlier holds the later. Without that rule each
  // would hold the other and neither would be reachable from the top.
  const order = new Map(frames.map((f, i) => [f.id, i]));
  const area = (f: Shape) => f.w * f.h;
  const holds = (f: Shape, s: Shape) =>
    f.id !== s.id && contains(f, s) && (area(f) > area(s) || order.get(f.id)! < order.get(s.id)!);
  const childrenOf = new Map<string | null, Shape[]>();
  for (const s of frames) {
    let parent: Shape | null = null;
    for (const f of frames) {
      if (holds(f, s) && (!parent || holds(parent, f))) parent = f;
    }
    const key = parent?.id ?? null;
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), s]);
  }
  const walk = (parent: string | null): Shape[] =>
    inReadingOrder(childrenOf.get(parent) ?? []).flatMap((f) => [f, ...walk(f.id)]);
  return walk(null).map((f) => ({
    frameId: f.id,
    title: plainText(f.label).split('\n')[0].trim(),
    x: f.x,
    y: f.y,
    w: f.w,
    h: f.h,
  }));
}

/** Where the camera looks: the world point at the centre of the screen, and how much world
 * width is visible. The height follows from the screen's shape. */
export interface Camera {
  cx: number;
  cy: number;
  w: number;
}

/** Room left around a slide, as a share of its size. */
const MARGIN = 0.06;

/** The camera that fits `r` on a screen of the given aspect ratio (width / height). */
export function cameraFor(r: Rect, aspect: number): Camera {
  return {
    cx: r.x + r.w / 2,
    cy: r.y + r.h / 2,
    w: Math.max(r.w, r.h * aspect, 1) * (1 + MARGIN),
  };
}

/** How readily the camera pulls back to cover distance; higher zooms out more. */
const RHO = 1.2;

/** A camera move from `a` to `b` that pulls back while crossing a long distance and closes in
 * again, so the eye can follow where it went (van Wijk & Nuij, "Smooth and efficient zooming
 * and panning"). `length` is how far it feels, for choosing a duration; `at` takes 0..1. */
export function cameraPath(a: Camera, b: Camera): { length: number; at: (t: number) => Camera } {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const d2 = dx * dx + dy * dy;
  const d = Math.sqrt(d2);
  if (d < a.w * 1e-4) {
    const k = Math.log(b.w / a.w);
    return {
      length: Math.abs(k) / RHO,
      at: (t) => (t >= 1 ? b : { cx: a.cx + dx * t, cy: a.cy + dy * t, w: a.w * Math.exp(k * t) }),
    };
  }
  const r2 = RHO * RHO;
  const b0 = (b.w * b.w - a.w * a.w + r2 * r2 * d2) / (2 * a.w * r2 * d);
  const b1 = (b.w * b.w - a.w * a.w - r2 * r2 * d2) / (2 * b.w * r2 * d);
  const r0 = -Math.asinh(b0);
  const r1 = -Math.asinh(b1);
  const length = (r1 - r0) / RHO;
  return {
    length,
    at: (t) => {
      if (t >= 1) return b;
      const s = RHO * length * t + r0;
      const u = (a.w / (r2 * d)) * (Math.cosh(r0) * Math.tanh(s) - Math.sinh(r0));
      return { cx: a.cx + dx * u, cy: a.cy + dy * u, w: (a.w * Math.cosh(r0)) / Math.cosh(s) };
    },
  };
}
