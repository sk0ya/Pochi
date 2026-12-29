import type { TextEdge, TextGraph, TextNode } from './diagramText';
import { docBounds, LABEL_PAD_X, LABEL_PAD_Y, SIDE_NORM } from './doc';
import { textWidth } from './linebreak';
import { connectorLabelSize, docFlow, layoutGraph, spotBeside } from './layout';
import type { FlowDir } from './layout';
import { layoutLabel, plainText } from './richtext';
import type { Connector, Doc, Pt, Shape } from './types';
import { FONT_LINE_H, FONT_SIZE_PX, GRID, newId, snap } from './types';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const MIN_W = GRID * 10;
const MIN_H = GRID * 4;
/** A label longer than this wraps rather than stretching its box further. */
const MAX_LABEL_W = GRID * 18;
/** Room a frame keeps around what's in it; the top also holds its title. */
const FRAME_PAD = GRID * 2;
const FRAME_TOP = GRID * 3;

/**
 * Adds a diagram written as text to `doc`. Returns the new document and what to select: the new
 * shapes, or the new arrows when it only connected what was there. Null if it added nothing.
 *
 * A name an arrow mentions that's on the canvas exactly once means that shape, so a diagram can
 * be carried on a line at a time: with 審査 already drawn, `審査 -> 却下` grows it. New shapes
 * hung on old ones go beside them, moving nothing; a diagram of its own is laid out whole and put
 * in the middle of `view`, or below everything if there's something there.
 */
export function buildDiagram(doc: Doc, graph: TextGraph, view: Rect): { doc: Doc; ids: string[] } | null {
  const linked = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
  const bound = new Map<number, Shape>();
  graph.nodes.forEach((n, i) => {
    if (!n.byName || !linked.has(i)) return;
    const same = doc.shapes.filter((s) => s.kind !== 'freedraw' && plainText(s.label).trim() === plainText(n.label).trim());
    if (same.length === 1) bound.set(i, same[0]);
  });

  const shapes: Array<Shape | undefined> = graph.nodes.map((_, i) => bound.get(i));
  const flow: FlowDir =
    graph.dir === 'TB' || graph.dir === 'BT' ? 'down' : graph.dir ? 'right' : (docFlow(doc) ?? 'right');

  // Outward from the shapes already there, one step at a time.
  let out = doc;
  const add = (i: number, at: Pt, size: { w: number; h: number }) => {
    const shape = makeShape(graph.nodes[i], at, size);
    shapes[i] = shape;
    out = { ...out, shapes: [...out.shapes, shape] };
  };
  if (bound.size) {
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of graph.edges) {
        const [a, b] = [shapes[e.from], shapes[e.to]];
        if (!a === !b) continue;
        const i = a ? e.to : e.from;
        const size = boxSize(graph.nodes[i]);
        const side = a ? (flow === 'right' ? 'right' : 'bottom') : flow === 'right' ? 'left' : 'top';
        add(i, spotBeside(out, (a ?? b)!, side, size.w, size.h), size);
        grew = true;
      }
    }
  }

  const rest = graph.nodes.flatMap((_, i) => (shapes[i] ? [] : [i]));
  if (rest.length) {
    const placed = placeAll(graph, new Set(rest), flow);
    const w = Math.max(...[...placed.values()].map((r) => r.x + r.w));
    const h = Math.max(...[...placed.values()].map((r) => r.y + r.h));
    const at = freePlace(out, { w, h }, view);
    // Frames first, so they lie under what's in them.
    const depth = (i: number): number => {
      const p = graph.nodes[i].parent;
      return p === undefined ? 0 : depth(p) + 1;
    };
    const order = [...rest].sort(
      (a, b) =>
        Number(graph.nodes[b].kind === 'frame') - Number(graph.nodes[a].kind === 'frame') || depth(a) - depth(b) || a - b,
    );
    for (const i of order) {
      const r = placed.get(i)!;
      const x = graph.dir === 'RL' ? w - r.x - r.w : r.x;
      const y = graph.dir === 'BT' ? h - r.y - r.h : r.y;
      add(i, { x: at.x + x, y: at.y + y }, r);
    }
  }

  const connectors: Connector[] = [];
  for (const e of graph.edges) {
    const from = shapes[e.from]!;
    const to = shapes[e.to]!;
    // Saying again what's already drawn (`受付 -> 審査 -> 却下`, to add only the last) is context.
    const drawn = doc.connectors.some(
      (c) => c.from.shapeId === from.id && c.to.shapeId === to.id && (!e.label || c.label === e.label),
    );
    if (!drawn) connectors.push(makeConnector(e, from, to));
  }
  const fresh = shapes.filter((s, i): s is Shape => !!s && !bound.has(i)).map((s) => s.id);
  if (!fresh.length && !connectors.length) return null;
  return {
    doc: { ...out, connectors: [...out.connectors, ...connectors] },
    ids: fresh.length ? fresh : connectors.map((c) => c.id),
  };
}

function makeShape(n: TextNode, at: Pt, size: { w: number; h: number }): Shape {
  return {
    id: newId(),
    kind: n.kind,
    x: at.x,
    y: at.y,
    w: size.w,
    h: size.h,
    label: n.label,
    ...(n.kind === 'triangle' ? { direction: 'up' as const } : {}),
  };
}

function makeConnector(e: TextEdge, from: Shape, to: Shape): Connector {
  const loop = from.id === to.id;
  const end = (s: Shape, side: 'top' | 'right') => ({
    shapeId: s.id,
    ...(loop ? SIDE_NORM[side] : { x: s.x + s.w / 2, y: s.y + s.h / 2 }),
  });
  return {
    id: newId(),
    from: end(from, 'top'),
    to: end(to, 'right'),
    label: e.label,
    ...(e.arrow !== 'end' ? { arrowDirection: e.arrow } : {}),
    ...(e.dashed ? { dashed: true } : {}),
    ...(e.thick ? { strokeWidth: 'thick' as const } : {}),
  };
}

/** A box that holds the node's label. Widths go up in double grid steps, so boxes of different
 * widths can still share a centre line on the grid. */
function boxSize(n: TextNode): { w: number; h: number } {
  // How much bigger than its text area each kind is (see inscribedBox).
  const k = n.kind === 'ellipse' ? Math.SQRT2 : n.kind === 'diamond' || n.kind === 'triangle' ? 2 : 1;
  const measure = (max: number) => {
    const l = layoutLabel(n.label, max);
    return l.rich
      ? { w: l.w, h: l.h }
      : { w: Math.max(...l.lines.map((s) => textWidth(s, FONT_SIZE_PX.m))), h: l.lines.length * FONT_LINE_H.m };
  };
  let text = measure(0);
  if (text.w > MAX_LABEL_W) text = { ...measure(MAX_LABEL_W), w: MAX_LABEL_W };
  const up = (v: number) => Math.ceil(v / (GRID * 2)) * GRID * 2;
  return {
    // A pixel to spare: measured widths are fractions, and a label that only just misses wraps.
    w: Math.max(MIN_W, up((text.w + LABEL_PAD_X * 2 + 1) * k)),
    h: Math.max(k === 2 ? GRID * 6 : MIN_H, up((text.h + LABEL_PAD_Y * 2) * k)),
  };
}

/** Lays out the nodes in `ids` from (0, 0): the inside of each frame first, then the frames among
 * everything else. */
function placeAll(graph: TextGraph, ids: Set<number>, flow: FlowDir): Map<number, Rect> {
  const children = new Map<number | undefined, number[]>();
  for (const i of ids) {
    const p = graph.nodes[i].parent;
    children.set(p, [...(children.get(p) ?? []), i]);
  }
  const under = (i: number, parent: number | undefined): number | undefined => {
    for (let at: number | undefined = i; at !== undefined; at = graph.nodes[at].parent) {
      if (graph.nodes[at].parent === parent) return at;
    }
    return undefined;
  };

  /** Everything within `parent`, relative to the top-left of its contents. */
  const place = (parent: number | undefined): Map<number, Rect> => {
    const own = children.get(parent) ?? [];
    const inside = new Map<number, Map<number, Rect>>();
    const sizes = new Map<number, { w: number; h: number }>();
    for (const i of own) {
      if (graph.nodes[i].kind !== 'frame') {
        sizes.set(i, boxSize(graph.nodes[i]));
        continue;
      }
      const within = place(i);
      const rects = [...within.values()];
      const title = textWidth(plainText(graph.nodes[i].label), FONT_SIZE_PX.m) + GRID * 2;
      const w = Math.max(GRID * 10, title, ...rects.map((r) => r.x + r.w + FRAME_PAD * 2));
      const h = Math.max(GRID * 6, ...rects.map((r) => r.y + r.h + FRAME_TOP + FRAME_PAD));
      const up = (v: number) => Math.ceil(v / (GRID * 2)) * GRID * 2;
      sizes.set(i, { w: up(w), h: up(h) });
      inside.set(i, new Map([...within].map(([k, r]) => [k, { ...r, x: r.x + FRAME_PAD, y: r.y + FRAME_TOP }])));
    }
    /** Centre of `i` seen from the centre of the frame `top` it's in. */
    const offset = (top: number, i: number): Pt | undefined => {
      const r = inside.get(top)?.get(i);
      const s = sizes.get(top)!;
      return r && { x: r.x + r.w / 2 - s.w / 2, y: r.y + r.h / 2 - s.h / 2 };
    };
    const edges = graph.edges.flatMap((e) => {
      if (!ids.has(e.from) || !ids.has(e.to)) return [];
      const from = under(e.from, parent);
      const to = under(e.to, parent);
      if (from === undefined || to === undefined || from === to) return [];
      return [{
        from: String(from),
        to: String(to),
        fromOff: offset(from, e.from),
        toOff: offset(to, e.to),
        label: connectorLabelSize({ label: e.label }),
      }];
    });
    const at = layoutGraph(own.map((i) => ({ id: String(i), ...sizes.get(i)! })), edges, flow);
    const out = new Map<number, Rect>();
    for (const i of own) {
      const p = at.get(String(i))!;
      out.set(i, { ...p, ...sizes.get(i)! });
      for (const [k, r] of inside.get(i) ?? []) out.set(k, { ...r, x: r.x + p.x, y: r.y + p.y });
    }
    return out;
  };
  return place(undefined);
}

/** Top-left for a `size` block: the middle of the view if that's clear, else under everything. */
function freePlace(doc: Doc, size: { w: number; h: number }, view: Rect): Pt {
  const at = { x: snap(view.x + (view.w - size.w) / 2), y: snap(view.y + (view.h - size.h) / 2) };
  const m = GRID * 2;
  const clear = !doc.shapes.some(
    (s) => s.x < at.x + size.w + m && s.x + s.w > at.x - m && s.y < at.y + size.h + m && s.y + s.h > at.y - m,
  );
  const all = docBounds(doc);
  return clear || !all ? at : { x: snap(all.x), y: snap(all.y + all.h + GRID * 4) };
}
