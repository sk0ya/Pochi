import {
  bboxOf,
  connectorEnds,
  findShape,
  frameContainedIds,
  frameOwners,
  measureLabel,
  SIDE_NORM,
  translateItems,
  updateShape,
} from './doc';
import { layoutLabel, layoutSize } from './richtext';
import type { Connector, Doc, LoopSide, Pt, Shape } from './types';
import { GRID, snap, snapUp } from './types';

/**
 * Automatic placement: boxes and arrows in, positions out. A small layered ("Sugiyama") layout —
 * put each box one step after what points at it, order the boxes of a step so few arrows cross,
 * then line them up — written out here because the whole of it is shorter than the glue a
 * library would need.
 *
 * `layoutGraph` knows nothing about documents, so text turned into a diagram is placed by the
 * same rules as one being tidied (`tidyDoc`).
 */

/** Which way the arrows run. Only these two: the reading directions. */
export type FlowDir = 'right' | 'down';

export interface LayoutNode {
  id: string;
  w: number;
  h: number;
  /** Where it is now, if it's anywhere: boxes keep their relative order where nothing says
   * otherwise. Without it, the order given is the order used. */
  x?: number;
  y?: number;
}

export interface LayoutEdge {
  from: string;
  to: string;
  /** Where on the box the arrow really attaches, relative to its centre — for a frame or group
   * standing in for a shape inside it. */
  fromOff?: Pt;
  toOff?: Pt;
  /** Room the arrow's label needs. */
  label?: { w: number; h: number };
}

/** Room between one step of the flow and the next; the same an arrow grown by hand gets. */
export const FLOW_GAP = GRID * 5;
/** Room between boxes side by side in the same step. */
export const SIBLING_GAP = GRID * 2;
const PART_GAP = GRID * 4;
const LOOSE_GAP = GRID * 3;
/** Clearance kept beside an arrow that runs past a step without stopping. */
const PASS_GAP = GRID * 3;
/** How much harder a passing arrow pulls than an ordinary one: it's drawn straight from end to
 * end, so unless its ends line up with the lane kept clear for it, it cuts through boxes. */
const PASS_WEIGHT = 8;
/** An arrow's label may push the next step away by this much at most. */
const MAX_LABEL_GAP = GRID * 16;

/** A node while it's being placed. `m` = along the flow, `c` = across it. */
interface Cell {
  /** Index into the given nodes; -1 for the lane of a passing arrow. */
  node: number;
  ms: number;
  cs: number;
  layer: number;
  /** Where it should fall in its layer to begin with. */
  hint: number;
  c: number;
  prev: Link[];
  next: Link[];
}

interface Link {
  to: number;
  weight: number;
  /** This cell wants to sit at `cells[to].c + off`. */
  off: number;
}

interface FlowEdge {
  a: number;
  b: number;
  aOff: number;
  bOff: number;
  gap: number;
}

interface Placed {
  /** Top-left corners, by node index. */
  at: Map<number, Pt>;
  w: number;
  h: number;
}

/** Places every node, the top-left of the whole at (0, 0). */
export function layoutGraph(nodes: LayoutNode[], edges: LayoutEdge[], dir: FlowDir): Map<string, Pt> {
  const right = dir === 'right';
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const links: FlowEdge[] = [];
  for (const e of edges) {
    const a = index.get(e.from);
    const b = index.get(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    const across = (p?: Pt) => (p ? (right ? p.y : p.x) : 0);
    const label = e.label ? (right ? e.label.w : e.label.h) + GRID * 2 : 0;
    links.push({
      a,
      b,
      aOff: across(e.fromOff),
      bOff: across(e.toOff),
      gap: Math.max(FLOW_GAP, Math.min(MAX_LABEL_GAP, snapUp(label))),
    });
  }

  const part = unionFind(nodes.length);
  for (const l of links) part.join(l.a, l.b);
  const parts = new Map<number, number[]>();
  nodes.forEach((_, i) => {
    const root = part.find(i);
    const p = parts.get(root);
    if (p) p.push(i);
    else parts.set(root, [i]);
  });
  const connected = [...parts.values()].filter((p) => p.length > 1);
  const loose = [...parts.values()].filter((p) => p.length === 1).map(([i]) => i);

  // Unconnected boxes: a title over the drawing stays over it, everything else goes below.
  const top = Math.min(...connected.flat().map((i) => nodes[i].y ?? -Infinity));
  const isAbove = (i: number) => connected.length > 0 && (nodes[i].y ?? Infinity) + nodes[i].h <= top;
  const above = looseRows(nodes, loose.filter(isAbove));
  const below = looseRows(nodes, loose.filter((i) => !isAbove(i)));

  // The connected parts go side by side across the flow, in the order they're in now.
  const across = (i: number) => (right ? nodes[i].y : nodes[i].x);
  const middle = (p: number[]) => p.reduce((sum, i) => sum + (across(i) ?? 0), 0) / p.length;
  if (connected.every((p) => p.every((i) => across(i) !== undefined))) {
    connected.sort((p, q) => middle(p) - middle(q));
  }
  const flows: Placed = { at: new Map(), w: 0, h: 0 };
  for (const p of connected) {
    const placed = layoutPart(nodes, p, links.filter((l) => part.find(l.a) === part.find(p[0])), right);
    const start = right ? (flows.h ? flows.h + PART_GAP : 0) : flows.w ? flows.w + PART_GAP : 0;
    for (const [i, at] of placed.at) {
      flows.at.set(i, right ? { x: at.x, y: at.y + start } : { x: at.x + start, y: at.y });
    }
    flows.w = right ? Math.max(flows.w, placed.w) : start + placed.w;
    flows.h = right ? start + placed.h : Math.max(flows.h, placed.h);
  }

  const out = new Map<string, Pt>();
  let y = 0;
  for (const block of [above, flows, below]) {
    if (!block.at.size) continue;
    for (const [i, at] of block.at) out.set(nodes[i].id, { x: at.x, y: at.y + y });
    y += snapUp(block.h) + LOOSE_GAP;
  }
  return out;
}

/** Boxes no arrow touches, in rows and columns: the rows they roughly form already, or, with no
 * positions to go by, rows of a handful. */
function looseRows(nodes: LayoutNode[], ids: number[]): Placed {
  const at = new Map<number, Pt>();
  if (!ids.length) return { at, w: 0, h: 0 };
  const rows: number[][] = [];
  if (ids.every((i) => nodes[i].x !== undefined && nodes[i].y !== undefined)) {
    const mid = (i: number) => nodes[i].y! + nodes[i].h / 2;
    let rowMid = 0;
    let rowH = 0;
    for (const i of [...ids].sort((a, b) => mid(a) - mid(b))) {
      if (rows.length && mid(i) - rowMid <= Math.max(rowH, nodes[i].h) / 2) {
        rows[rows.length - 1].push(i);
      } else {
        rows.push([i]);
        rowMid = mid(i);
        rowH = nodes[i].h;
      }
    }
    for (const r of rows) r.sort((a, b) => nodes[a].x! - nodes[b].x!);
  } else {
    const per = Math.max(4, Math.ceil(Math.sqrt(ids.length)));
    for (let i = 0; i < ids.length; i += per) rows.push(ids.slice(i, i + per));
  }
  const colW: number[] = [];
  for (const r of rows) r.forEach((i, k) => (colW[k] = Math.max(colW[k] ?? 0, nodes[i].w)));
  let y = 0;
  for (const r of rows) {
    const h = Math.max(...r.map((i) => nodes[i].h));
    let x = 0;
    r.forEach((i, k) => {
      at.set(i, { x: snap(x + (colW[k] - nodes[i].w) / 2), y: snap(y + (h - nodes[i].h) / 2) });
      x += snapUp(colW[k]) + LOOSE_GAP;
    });
    y += snapUp(h) + LOOSE_GAP;
  }
  return { at, w: colW.reduce((w, c) => w + snapUp(c) + LOOSE_GAP, -LOOSE_GAP), h: y - LOOSE_GAP };
}

/** One connected part. */
function layoutPart(nodes: LayoutNode[], ids: number[], links: FlowEdge[], right: boolean): Placed {
  const local = new Map(ids.map((n, i) => [n, i]));
  const forward = breakCycles(
    ids.map((n, i) => ({ m: (right ? nodes[n].x : nodes[n].y) ?? i })),
    links.map((l) => ({ ...l, a: local.get(l.a)!, b: local.get(l.b)! })),
  );
  const layerOf = assignLayers(ids.length, forward);

  const cells: Cell[] = ids.map((n, i) => {
    const { w, h, x, y } = nodes[n];
    const start = right ? y : x;
    const cs = right ? h : w;
    return {
      node: n,
      ms: right ? w : h,
      cs,
      layer: layerOf[i],
      hint: start === undefined ? i : start + cs / 2,
      c: 0,
      prev: [],
      next: [],
    };
  });
  const connect = (a: number, b: number, off: number, weight: number) => {
    cells[a].next.push({ to: b, weight, off: -off });
    cells[b].prev.push({ to: a, weight, off });
  };
  const passing = new Set<string>();
  for (const e of forward) {
    const from = cells[e.a];
    const to = cells[e.b];
    const steps = to.layer - from.layer;
    if (steps === 1) {
      connect(e.a, e.b, e.aOff - e.bOff, 1);
      continue;
    }
    // Arrows running the same way past the same boxes can share a lane.
    const key = `${e.a}:${e.b}`;
    if (passing.has(key)) continue;
    passing.add(key);
    let last = e.a;
    for (let k = 1; k < steps; k++) {
      const hint = from.hint + ((to.hint - from.hint) * k) / steps;
      cells.push({ node: -1, ms: 0, cs: 0, layer: from.layer + k, hint, c: 0, prev: [], next: [] });
      connect(last, cells.length - 1, last === e.a ? e.aOff : 0, PASS_WEIGHT);
      last = cells.length - 1;
    }
    connect(last, e.b, -e.bOff, PASS_WEIGHT);
  }

  const layers: number[][] = [];
  cells.forEach((c, i) => (layers[c.layer] ??= []).push(i));
  for (const l of layers) l.sort((a, b) => cells[a].hint - cells[b].hint || a - b);
  uncross(cells, layers);
  alignLayers(cells, layers, right ? SIBLING_GAP : LOOSE_GAP);

  // On the grid, by the size most boxes have; centres are what's rounded, so a row of boxes of
  // different heights still has a straight arrow through it.
  const phases = new Map<number, number>();
  for (const c of cells) {
    if (c.node < 0) continue;
    const phase = (c.cs / 2) % GRID;
    phases.set(phase, (phases.get(phase) ?? 0) + 1);
  }
  const phase = [...phases].reduce((best, p) => (p[1] > best[1] ? p : best))[0];
  for (const c of cells) c.c = snap(c.c - phase) + phase;
  const real = cells.filter((c) => c.node >= 0);
  const minC = Math.floor(Math.min(...real.map((c) => c.c - c.cs / 2)) / GRID) * GRID;

  const gaps = layers.map(() => FLOW_GAP);
  for (const e of forward) {
    if (layerOf[e.b] - layerOf[e.a] === 1) gaps[layerOf[e.a]] = Math.max(gaps[layerOf[e.a]], e.gap);
  }
  const at = new Map<number, Pt>();
  let m = 0;
  let mEnd = 0;
  layers.forEach((l, k) => {
    const size = Math.max(...l.map((i) => cells[i].ms));
    for (const i of l) {
      const c = cells[i];
      if (c.node < 0) continue;
      const along = snap(m + (size - c.ms) / 2);
      const across = c.c - c.cs / 2 - minC;
      at.set(c.node, right ? { x: along, y: across } : { x: across, y: along });
    }
    mEnd = m + size;
    m += snapUp(size) + gaps[k];
  });
  const cEnd = Math.max(...real.map((c) => c.c + c.cs / 2)) - minC;
  return right ? { at, w: mEnd, h: cEnd } : { at, w: cEnd, h: mEnd };
}

/** The edges with the ones that close a cycle turned around, so there's a first step to start
 * from. Walks from the box furthest up the flow (or written first): going by what has nothing
 * pointing at it instead would let a side note feeding into a loop decide where the loop starts. */
function breakCycles(nodes: { m: number }[], edges: FlowEdge[]): FlowEdge[] {
  const out: number[][] = nodes.map(() => []);
  edges.forEach((e, i) => out[e.a].push(i));
  const starts = nodes.map((_, i) => i);
  starts.sort((a, b) => nodes[a].m - nodes[b].m || a - b);
  const state = nodes.map(() => 0); // 0 = new, 1 = on the current path, 2 = done
  const back = new Set<number>();
  for (const s of starts) {
    if (state[s]) continue;
    state[s] = 1;
    // An explicit stack: a long enough chain would overflow a recursive walk.
    const path = [{ n: s, i: 0 }];
    while (path.length) {
      const top = path[path.length - 1];
      if (top.i === out[top.n].length) {
        state[top.n] = 2;
        path.pop();
        continue;
      }
      const e = out[top.n][top.i++];
      const to = edges[e].b;
      if (state[to] === 1) back.add(e);
      else if (state[to] === 0) {
        state[to] = 1;
        path.push({ n: to, i: 0 });
      }
    }
  }
  return edges.map((e, i) => (back.has(i) ? { ...e, a: e.b, b: e.a, aOff: e.bOff, bOff: e.aOff } : e));
}

/** Each box one step after the last of what points at it. Expects no cycles. */
function assignLayers(n: number, edges: FlowEdge[]): number[] {
  const out: number[][] = Array.from({ length: n }, () => []);
  const incoming = new Array<number>(n).fill(0);
  for (const e of edges) {
    out[e.a].push(e.b);
    incoming[e.b]++;
  }
  const layer = new Array<number>(n).fill(0);
  const waiting = [...incoming];
  const queue = incoming.flatMap((k, i) => (k ? [] : [i]));
  for (let q = 0; q < queue.length; q++) {
    for (const to of out[queue[q]]) {
      layer[to] = Math.max(layer[to], layer[queue[q]] + 1);
      if (--waiting[to] === 0) queue.push(to);
    }
  }
  // Something that only feeds into a late step belongs just before it, not back at the start.
  incoming.forEach((k, i) => {
    if (!k && out[i].length) layer[i] = Math.min(...out[i].map((to) => layer[to])) - 1;
  });
  return layer;
}

/** Reorders each layer to lessen crossings, by moving boxes toward the average of what they're
 * connected to. The order they came in stands unless that finds a strictly better one. */
function uncross(cells: Cell[], layers: number[][]): void {
  let best = crossings(cells, layers);
  for (let improved = true; improved && best > 0; ) {
    improved = false;
    const trial = layers.map((l) => [...l]);
    const rank = new Array<number>(cells.length);
    const note = (l: number[]) => l.forEach((i, k) => (rank[i] = k));
    trial.forEach(note);
    for (let sweep = 0; sweep < 8 && best > 0; sweep++) {
      const down = sweep % 2 === 0;
      for (let k = 1; k < trial.length; k++) {
        const l = trial[down ? k : trial.length - 1 - k];
        const goal = new Map(
          l.map((i) => {
            const near = down ? cells[i].prev : cells[i].next;
            return [i, near.length ? near.reduce((s, x) => s + rank[x.to], 0) / near.length : rank[i]];
          }),
        );
        l.sort((a, b) => goal.get(a)! - goal.get(b)! || rank[a] - rank[b]);
        note(l);
      }
      const count = crossings(cells, trial);
      if (count < best) {
        best = count;
        improved = true;
        trial.forEach((l, k) => (layers[k] = [...l]));
      }
    }
  }
}

function crossings(cells: Cell[], layers: number[][]): number {
  const rank = new Array<number>(cells.length);
  for (const l of layers) l.forEach((i, k) => (rank[i] = k));
  let total = 0;
  for (let k = 0; k + 1 < layers.length; k++) {
    // Edges by their near end; every pair whose far ends are the other way round crosses.
    // Counted with a Fenwick tree over the far layer.
    const size = layers[k + 1].length;
    const tree = new Array<number>(size + 1).fill(0);
    let seen = 0;
    for (const i of layers[k]) {
      const ends = cells[i].next.map((x) => rank[x.to]);
      for (const end of ends) {
        let upTo = 0;
        for (let t = end + 1; t > 0; t -= t & -t) upTo += tree[t];
        total += seen - upTo;
      }
      for (const end of ends) for (let t = end + 1; t <= size; t += t & -t) tree[t]++;
      seen += ends.length;
    }
  }
  return total;
}

/** Sets each cell's place across the flow: as near as can be to the middle of what it's connected
 * to, keeping the order and the gaps. Works layer by layer, down the flow and back up, each time
 * lining a layer up with the one just done. */
function alignLayers(cells: Cell[], layers: number[][], gap: number): void {
  const place = (l: number[], goal: number[]) => {
    // Distance of each cell from the first one if packed tight; what's left to solve is then
    // only "never decreasing", which pooling neighbours that violate it does exactly.
    const packed: number[] = [0];
    for (let i = 1; i < l.length; i++) {
      const a = cells[l[i - 1]];
      const b = cells[l[i]];
      const between = a.node < 0 && b.node < 0 ? GRID : a.node < 0 || b.node < 0 ? PASS_GAP : gap;
      packed.push(packed[i - 1] + (a.cs + b.cs) / 2 + between);
    }
    const pools: { sum: number; weight: number; n: number }[] = [];
    l.forEach((i, k) => {
      const weight = cells[i].node < 0 ? PASS_WEIGHT : 1;
      let pool = { sum: (goal[k] - packed[k]) * weight, weight, n: 1 };
      for (
        let last = pools[pools.length - 1];
        last && last.sum / last.weight > pool.sum / pool.weight;
        last = pools[pools.length - 1]
      ) {
        pools.pop();
        pool = { sum: last.sum + pool.sum, weight: last.weight + pool.weight, n: last.n + pool.n };
      }
      pools.push(pool);
    });
    let k = 0;
    for (const p of pools) for (let j = 0; j < p.n; j++, k++) cells[l[k]].c = p.sum / p.weight + packed[k];
  };
  const toward = (l: number[], side: 'prev' | 'next') =>
    place(
      l,
      l.map((i) => {
        const near = cells[i][side];
        const weight = near.reduce((s, x) => s + x.weight, 0);
        return weight ? near.reduce((s, x) => s + (cells[x.to].c + x.off) * x.weight, 0) / weight : cells[i].c;
      }),
    );
  for (const l of layers) place(l, l.map(() => 0));
  for (let i = 0; i < 12; i++) {
    for (let k = 1; k < layers.length; k++) toward(layers[k], 'prev');
    for (let k = layers.length - 2; k >= 0; k--) toward(layers[k], 'next');
  }
  for (let k = 1; k < layers.length; k++) toward(layers[k], 'prev');
}

/** Where a `w`×`h` box grown out of `src` toward `side` goes: one step along, level with it — or,
 * where that's taken (a second branch), slid along that side to the first free place. */
export function spotBeside(doc: Doc, src: Shape, side: LoopSide, w: number, h: number): Pt {
  const norm = SIDE_NORM[side];
  const sign = { x: Math.sign(norm.x - 0.5), y: Math.sign(norm.y - 0.5) };
  const c = centre(src);
  const at = {
    x: c.x + sign.x * (src.w / 2 + FLOW_GAP + w / 2) - w / 2,
    y: c.y + sign.y * (src.h / 2 + FLOW_GAP + h / 2) - h / 2,
  };
  const taken = () =>
    doc.shapes.some(
      (s) => s.kind !== 'frame' && s.x < at.x + w && s.x + s.w > at.x && s.y < at.y + h && s.y + s.h > at.y,
    );
  // 0, +1, -1, +2, -2 … steps along the side.
  for (let i = 1; i < 40 && taken(); i++) {
    const step = i % 2 ? i : -i;
    if (sign.x) at.y += step * (h + SIBLING_GAP);
    else at.x += step * (w + SIBLING_GAP);
  }
  return at;
}

/** Something Alt+hjkl can land on: a shape, a line drawn on its own, or a whole group of them. */
export interface Stop {
  ids: string[];
  /** What it's measured by, a group's lines included: a stamp of a person is mostly lines. */
  box: { x: number; y: number; w: number; h: number };
}

/** Every stop in `doc`. The group being worked in (`entered`) is taken apart into its members. A
 * line attached to a shape isn't one, being how two stops are joined; nor is a frame with
 * something in it, where it's what's in it that's next. */
export function stopsOf(doc: Doc, entered?: string | null): Stop[] {
  const filled = new Set(frameOwners(doc).values());
  const units = new Map<string, { shapes: Shape[]; connectors: Connector[] }>();
  const unit = (item: Shape | Connector) => {
    const key = item.groupId && item.groupId !== entered ? `group ${item.groupId}` : item.id;
    if (!units.has(key)) units.set(key, { shapes: [], connectors: [] });
    return units.get(key)!;
  };
  for (const s of doc.shapes) unit(s).shapes.push(s);
  for (const c of doc.connectors) {
    const grouped = c.groupId && c.groupId !== entered;
    if (grouped || (!c.from.shapeId && !c.to.shapeId)) unit(c).connectors.push(c);
  }
  return [...units.values()].flatMap(({ shapes, connectors }) => {
    if (shapes.length === 1 && filled.has(shapes[0].id)) return [];
    const box = unitBox(doc, shapes, connectors);
    return [{ ids: [...shapes, ...connectors].map((i) => i.id), box }];
  });
}

function unitBox(doc: Doc, shapes: Shape[], connectors: Connector[]): Stop['box'] {
  const pts = [
    ...shapes.flatMap((s) => [{ x: s.x, y: s.y }, { x: s.x + s.w, y: s.y + s.h }]),
    ...connectors.flatMap((c) => [...connectorEnds(doc, c), ...(c.waypoints ?? [])]),
  ];
  const x = Math.min(...pts.map((p) => p.x));
  const y = Math.min(...pts.map((p) => p.y));
  return { x, y, w: Math.max(...pts.map((p) => p.x)) - x, h: Math.max(...pts.map((p) => p.y)) - y };
}

/** The one of `stops` next to `from` on `side`: the nearest that way, one straight across
 * counting as nearer than one off to the side. */
export function neighbour(stops: Stop[], from: Stop['box'], side: LoopSide): Stop | undefined {
  const across = side === 'left' || side === 'right';
  const sign = side === 'left' || side === 'top' ? -1 : 1;
  const o = centre(from);
  let best: Stop | undefined;
  let bestScore = Infinity;
  for (const stop of stops) {
    const s = stop.box;
    const c = centre(s);
    let along = sign * (across ? c.x - o.x : c.y - o.y);
    const aside = Math.abs(across ? c.y - o.y : c.x - o.x);
    // Centred on each other, as an icon in a box, neither is any way from the other: down goes
    // into the smaller, up back out.
    if (!across && !along && !aside && sign * (from.w * from.h - s.w * s.h) > 0) along = 1;
    if (along <= 0) continue;
    // Room between the two, seen along and across the way we're going.
    const gapAlong = Math.max(0, along - (across ? from.w + s.w : from.h + s.h) / 2);
    const gapAside = Math.max(0, aside - (across ? from.h + s.h : from.w + s.w) / 2);
    let score = gapAlong + gapAside * 2 + aside * 0.2 + along * 0.01;
    // More sideways than ahead, clear of this one that way: another direction's neighbour, and
    // this one's only if there's nothing better and it does lie beyond our edge.
    if (gapAside > 0 && aside > along * 2) {
      if (along <= (across ? from.w : from.h) / 2) continue;
      score += 1e6;
    }
    if (score < bestScore) {
      best = stop;
      bestScore = score;
    }
  }
  return best;
}

function unionFind(n: number): { find: (i: number) => number; join: (a: number, b: number) => void } {
  const up = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  return { find, join: (a, b) => void (up[find(a)] = find(b)) };
}

/** Something tidying moves as one: a shape, or shapes whose arrangement isn't its to change. */
interface Unit {
  ids: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

const centre = (b: { x: number; y: number; w: number; h: number }): Pt => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

const holds = (a: Shape, b: Shape) =>
  b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;

/**
 * The shapes of `scope` as units. Kept together: a group; a frame and what's in it; two shapes
 * joined by an arrow bent by hand (moving one but not the other would spoil the bend); and
 * something unconnected lying on top of another shape — a badge, a label, a pen mark.
 *
 * Left out, so they stay where they are: shapes tied by a bent arrow to something outside the
 * scope.
 */
function unitsOf(doc: Doc, scope: Set<string>): Unit[] {
  const shapes = doc.shapes.filter((s) => scope.has(s.id));
  const at = new Map(shapes.map((s, i) => [s.id, i]));
  const { find, join } = unionFind(shapes.length);
  const together = (ids: string[]) => {
    const known = ids.flatMap((id) => at.get(id) ?? []);
    for (const i of known) join(known[0], i);
  };

  const groups = new Map<string, string[]>();
  for (const s of shapes) {
    if (s.kind === 'frame') together([s.id, ...frameContainedIds(doc, [s.id])]);
    if (s.groupId) groups.set(s.groupId, [...(groups.get(s.groupId) ?? []), s.id]);
  }
  for (const ids of groups.values()) together(ids);

  const linked = new Set<string>();
  const pinned: number[] = [];
  for (const c of doc.connectors) {
    const ends = [c.from.shapeId, c.to.shapeId].filter((id): id is string => !!id);
    for (const id of ends) linked.add(id);
    if (!c.waypoints?.length) continue;
    together(ends);
    if (ends.some((id) => !scope.has(id))) pinned.push(...ends.flatMap((id) => at.get(id) ?? []));
  }
  shapes.forEach((s, i) => {
    if (linked.has(s.id) || s.kind === 'frame') return;
    const under = shapes.findIndex((o, k) => k !== i && o.kind !== 'frame' && o.w * o.h > s.w * s.h && holds(o, s));
    if (under >= 0) join(under, i);
  });

  const fixed = new Set(pinned.map(find));
  const members = new Map<number, string[]>();
  shapes.forEach((s, i) => {
    const root = find(i);
    if (!fixed.has(root)) members.set(root, [...(members.get(root) ?? []), s.id]);
  });
  // A loose arrow end travels with the shape at its other end, or with its group.
  for (const c of doc.connectors) {
    if (c.from.shapeId && c.to.shapeId) continue;
    const anchor = c.from.shapeId ?? c.to.shapeId ?? (c.groupId && groups.get(c.groupId)?.[0]);
    const i = anchor ? at.get(anchor) : undefined;
    if (i !== undefined) members.get(find(i))?.push(c.id);
  }
  return [...members.values()].map((ids) => ({ ids, ...bboxOf(doc, ids)! }));
}

/** An arrow drawn backwards (its head at the start) flows the other way. */
function flowEnds(c: Connector): [string | undefined, string | undefined] {
  const { from, to } = c;
  return c.arrowDirection === 'start' ? [to.shapeId, from.shapeId] : [from.shapeId, to.shapeId];
}

/** The way the arrows mostly run already. Goes by how many agree on a direction before how far
 * they reach: boxes fanning out from one step spread wide across the flow, but to both sides. */
function flowDir(steps: Array<[Unit, Unit]>): FlowDir {
  let agreeX = 0;
  let agreeY = 0;
  let farX = 0;
  let farY = 0;
  for (const [a, b] of steps) {
    const dx = centre(b).x - centre(a).x;
    const dy = centre(b).y - centre(a).y;
    if (Math.abs(dx) >= (a.w + b.w) / 2) agreeX += Math.sign(dx);
    if (Math.abs(dy) >= (a.h + b.h) / 2) agreeY += Math.sign(dy);
    farX += Math.abs(dx);
    farY += Math.abs(dy);
  }
  const x = Math.abs(agreeX);
  const y = Math.abs(agreeY);
  return x > y || (x === y && farX >= farY) ? 'right' : 'down';
}

/** The way `doc`'s arrows run, or null if it has none between shapes. */
export function docFlow(doc: Doc): FlowDir | null {
  const steps = doc.connectors.flatMap((c): Array<[Unit, Unit]> => {
    const [a, b] = flowEnds(c).map((id) => (id ? findShape(doc, id) : undefined));
    return a && b && a !== b ? [[{ ...a, ids: [] }, { ...b, ids: [] }]] : [];
  });
  return steps.length ? flowDir(steps) : null;
}

/**
 * Lines the shapes in `ids` (all of them when omitted) up along their arrows. The top-left of
 * the drawing stays where it is. When `ids` comes down to a single thing — the box just drawn is
 * still selected, say — there's nothing within it to line up, so the whole drawing is meant.
 * Returns `doc` itself when nothing has to move.
 */
export function tidyDoc(doc: Doc, ids?: string[], dir?: FlowDir): Doc {
  const owner = frameOwners(doc);
  let scope = new Set((ids ? frameContainedIds(doc, ids) : doc.shapes.map((s) => s.id)).filter((id) => findShape(doc, id)));
  // Shapes picked out of a frame are lined up inside it. Picked along with shapes from elsewhere
  // they stay put: lining them all up together would pull them out of their frame.
  const homes = new Set<string | undefined>();
  for (const id of scope) if (!scope.has(owner.get(id) ?? '')) homes.add(owner.get(id));
  const home = homes.size === 1 ? [...homes][0] : undefined;
  if (homes.size > 1) scope = new Set([...scope].filter((id) => !owner.has(id) || scope.has(owner.get(id)!)));

  const units = unitsOf(doc, scope);
  if (units.length < 2) return ids ? tidyDoc(doc, undefined, dir) : doc;
  const unitAt = new Map(units.flatMap((u, i) => u.ids.map((id) => [id, i] as const)));
  const edges: LayoutEdge[] = [];
  const steps: Array<[Unit, Unit]> = [];
  for (const c of doc.connectors) {
    const [from, to] = flowEnds(c);
    const a = from ? unitAt.get(from) : undefined;
    const b = to ? unitAt.get(to) : undefined;
    if (a === undefined || b === undefined || a === b) continue;
    const off = (u: Unit, id: string): Pt => {
      const p = centre(findShape(doc, id)!);
      return { x: p.x - centre(u).x, y: p.y - centre(u).y };
    };
    edges.push({
      from: String(a),
      to: String(b),
      fromOff: off(units[a], from!),
      toOff: off(units[b], to!),
      label: connectorLabelSize(c),
    });
    steps.push([units[a], units[b]]);
  }

  const placed = layoutGraph(
    units.map((u, i) => ({ id: String(i), x: u.x, y: u.y, w: u.w, h: u.h })),
    edges,
    dir ?? flowDir(steps),
  );
  const left = snap(Math.min(...units.map((u) => u.x)));
  const top = snap(Math.min(...units.map((u) => u.y)));
  let out = doc;
  units.forEach((u, i) => {
    const p = placed.get(String(i))!;
    const dx = left + p.x - u.x;
    const dy = top + p.y - u.y;
    if (dx || dy) out = translateItems(out, u.ids, dx, dy);
  });
  return out === doc || !home ? out : growFrames(out, home, owner, bboxOf(out, units.flatMap((u) => u.ids))!);
}

/** Makes frame `id`, and any it's nested in, big enough to go on holding `box`. */
function growFrames(
  doc: Doc,
  id: string,
  owner: Map<string, string>,
  box: { x: number; y: number; w: number; h: number },
): Doc {
  const seen = new Set<string>();
  for (let at: string | undefined = id; at && !seen.has(at); at = owner.get(at)) {
    seen.add(at);
    const f: Shape = findShape(doc, at)!;
    const w = Math.max(f.w, snapUp(box.x + box.w - f.x + GRID));
    const h = Math.max(f.h, snapUp(box.y + box.h - f.y + GRID));
    if (w === f.w && h === f.h) break;
    doc = updateShape(doc, at, { w, h });
    box = { x: f.x, y: f.y, w, h };
  }
  return doc;
}

/** Size of a connector's label as drawn, or undefined if it has none. */
export function connectorLabelSize(c: Pick<Connector, 'label' | 'fontSize'>): { w: number; h: number } | undefined {
  if (!c.label) return undefined;
  return layoutSize(layoutLabel(c.label, 0, c.fontSize)) ?? measureLabel(c.label, c.fontSize);
}
