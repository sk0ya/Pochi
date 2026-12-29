import { parseDiagram } from './diagramText';
import { findShape, frameOwners } from './doc';
import { docFlow } from './layout';
import { plainText } from './richtext';
import type { Connector, Doc, Shape, ShapeKind } from './types';

/**
 * A diagram as text, in forms model/diagramText.ts reads back. Mermaid keeps the kinds of shape,
 * the frames and the line styles; the list is for reading, and keeps just the words, the arrows,
 * and diamonds and ellipses. Neither keeps positions, sizes or colours.
 */

interface Edge {
  from: Shape;
  to: Shape;
  c: Connector;
  arrow: 'end' | 'both' | 'none';
}

/** Arrows between shapes, all pointing forward: one with its head at the start is the other way
 * round. A loose end has nothing to be written as. */
function edgesOf(doc: Doc): Edge[] {
  return doc.connectors.flatMap((c) => {
    const a = c.from.shapeId ? findShape(doc, c.from.shapeId) : undefined;
    const b = c.to.shapeId ? findShape(doc, c.to.shapeId) : undefined;
    if (!a || !b) return [];
    return c.arrowDirection === 'start'
      ? [{ from: b, to: a, c, arrow: 'end' as const }]
      : [{ from: a, to: b, c, arrow: c.arrowDirection ?? ('end' as const) }];
  });
}

/** The shapes worth a mention, in reading order along the flow: a picture or pen stroke only if
 * it's labelled or something points at it. */
function written(doc: Doc, edges: Edge[]): Shape[] {
  const linked = new Set(edges.flatMap((e) => [e.from.id, e.to.id]));
  const down = docFlow(doc) === 'down';
  const along = (s: Shape) => (down ? s.y : s.x);
  const across = (s: Shape) => (down ? s.x : s.y);
  return doc.shapes
    .filter((s) => linked.has(s.id) || s.label.trim() || !['image', 'freedraw', 'text'].includes(s.kind))
    .sort((a, b) => along(a) - along(b) || across(a) - across(b));
}

const nameless: Partial<Record<ShapeKind, string>> = { image: '画像', freedraw: '手描き' };
const labelOf = (s: Shape) => s.label || nameless[s.kind] || '';

/* ---- Mermaid ---- */

const ENTITY: Record<string, string> = { '"': 'quot', '#': '35', '<': 'lt', '>': 'gt', '&': 'amp', '`': '96' };

function mermaidText(label: string): string {
  const s = label.replace(/["#<>&`]/g, (c) => `#${ENTITY[c]};`).replace(/\n/g, '<br/>');
  // Mermaid reads Markdown only between backticks; without bold there's no need for them.
  return /\*\*\S/.test(label) ? `"\`${s}\`"` : `"${s || ' '}"`;
}

const MERMAID_MARKS: Partial<Record<ShapeKind, [string, string]>> = { ellipse: ['([', '])'], diamond: ['{', '}'] };
const MERMAID_NAMED: Partial<Record<ShapeKind, string>> = { triangle: 'tri', text: 'text' };

export function toMermaid(doc: Doc): string {
  const edges = edgesOf(doc);
  const shapes = written(doc, edges);
  const ids = new Map(shapes.map((s, i) => [s.id, `n${i + 1}`]));
  const owner = frameOwners(doc);
  const lines = [`flowchart ${docFlow(doc) === 'down' ? 'TB' : 'LR'}`];
  const done = new Set<string>();
  const write = (s: Shape, pad: string) => {
    if (done.has(s.id)) return;
    done.add(s.id);
    const id = ids.get(s.id)!;
    const text = mermaidText(labelOf(s));
    if (s.kind === 'frame') {
      lines.push(`${pad}subgraph ${id} [${text}]`);
      for (const inner of shapes) if (owner.get(inner.id) === s.id) write(inner, `${pad}  `);
      lines.push(`${pad}end`);
      return;
    }
    const named = MERMAID_NAMED[s.kind];
    const [open, close] = MERMAID_MARKS[s.kind] ?? ['[', ']'];
    lines.push(`${pad}${id}${named ? `@{ shape: ${named}, label: ${text} }` : open + text + close}`);
  };
  for (const s of shapes) if (!ids.has(owner.get(s.id) ?? '')) write(s, '  ');
  // Frames lying exactly on each other each own the other, and neither came up above.
  for (const s of shapes) write(s, '  ');
  for (const { from, to, c, arrow } of edges) {
    const thick = c.strokeWidth === 'thick' && !c.dashed;
    const body = c.dashed ? '-.-' : thick ? '==' : '--';
    const tail = c.dashed ? '' : thick ? '=' : '-';
    const link = `${arrow === 'both' ? '<' : ''}${body}${arrow === 'none' ? tail : '>'}`;
    lines.push(`  ${ids.get(from.id)} ${link}${c.label ? `|${mermaidText(c.label)}|` : ''} ${ids.get(to.id)}`);
  }
  return `${lines.join('\n')}\n`;
}

/* ---- list ---- */

const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`;

/** `label` as it has to be written to be read back as itself: plain if it can be. */
function listText(label: string): string {
  const read = parseDiagram(`- ${label}\n${label} -> x`);
  const same =
    !('error' in read) && !read.dir && read.nodes.length === 2 && read.edges.length === 1 &&
    read.nodes[0].label === label && read.nodes[0].kind === 'rect';
  return same && !label.includes('|') ? label : quote(label);
}

const LIST_MARKS: Partial<Record<ShapeKind, [string, string]>> = { ellipse: ['(', ')'], diamond: ['{', '}'] };

/** Each shape once, under the first one that points at it, then the arrows that leaves over. */
export function toOutline(doc: Doc): string {
  const edges = edgesOf(doc);
  const linked = new Set(edges.flatMap((e) => [e.from.id, e.to.id]));
  // A frame is a surrounding rather than an item, unless an arrow makes it one.
  const shapes = written(doc, edges).filter((s) => s.kind !== 'frame' || linked.has(s.id));

  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  const used = new Map<string, string>();
  for (const s of shapes) {
    const label = labelOf(s);
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    const tag = n > 1 ? ` {#${n}}` : '';
    const text = listText(label);
    const [open, close] = LIST_MARKS[s.kind] ?? ['', ''];
    // Within brackets only quotes keep a bracket of the label's own apart.
    const inner = open && (label.includes(open) || label.includes(close)) ? quote(label) : text;
    names.set(s.id, open + inner + close + tag);
    used.set(s.id, text + tag);
  }

  const lines: string[] = [];
  const done = new Set<string>();
  const nested = new Set<Edge>();
  const out = new Map<string, Edge[]>();
  for (const e of edges) out.set(e.from.id, [...(out.get(e.from.id) ?? []), e]);
  const rank = new Map(shapes.map((s, i) => [s.id, i]));
  for (const l of out.values()) l.sort((a, b) => rank.get(a.to.id)! - rank.get(b.to.id)!);
  const plain = (e: Edge) => e.arrow === 'end' && !e.c.dashed;

  const write = (root: Shape) => {
    // Depth first without recursion: a long chain nests as deep as it is long.
    const stack: Array<{ s: Shape; depth: number; via?: Edge }> = [{ s: root, depth: 0 }];
    while (stack.length) {
      const { s, depth, via } = stack.pop()!;
      if (done.has(s.id)) continue;
      done.add(s.id);
      if (via) nested.add(via);
      const label = via?.c.label ? `|${pipeText(via.c.label)}| ` : '';
      lines.push(`${'  '.repeat(depth)}- ${label}${names.get(s.id)}`);
      const next = (out.get(s.id) ?? []).filter((e) => plain(e) && !done.has(e.to.id));
      for (const e of next.reverse()) stack.push({ s: e.to, depth: depth + 1, via: e });
    }
  };
  const pointedAt = new Set(edges.filter((e) => plain(e) && e.from !== e.to).map((e) => e.to.id));
  for (const s of shapes) if (!pointedAt.has(s.id)) write(s);
  for (const s of shapes) write(s);

  for (const e of edges) {
    if (nested.has(e)) continue;
    const dash = e.c.dashed;
    const link =
      e.arrow === 'both' ? (dash ? '<-.->' : '<->') : e.arrow === 'none' ? (dash ? '-.-' : '---') : dash ? '-.->' : '->';
    lines.push(`${used.get(e.from.id)} ${link} ${e.c.label ? `|${pipeText(e.c.label)}| ` : ''}${used.get(e.to.id)}`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

const pipeText = (label: string) => (/[|"\n]|^\s|\s$/.test(label) ? quote(label) : label);

/** Whether there's anything in `doc` to write. */
export function hasText(doc: Doc): boolean {
  return written(doc, edgesOf(doc)).some((s) => s.kind !== 'frame' || plainText(s.label).trim());
}
