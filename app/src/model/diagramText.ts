import type { ArrowDirection, ShapeKind } from './types';

/**
 * Diagrams written as text. Three ways to write one, told apart by looking at it:
 *
 * - arrows: `受付 -> 審査 -> 承認` — the same name is the same box
 * - an indented list, each item pointed at by the one it's under
 * - a Mermaid flowchart
 *
 * The first two mix freely. This file only reads (what the boxes and arrows are); placing them
 * is model/diagramBuild.ts.
 */
export interface TextNode {
  label: string;
  kind: ShapeKind;
  /** Index of the frame it's in. */
  parent?: number;
  /** Named by an arrow rather than spelled out as an item of its own, so it may mean a box that's
   * already on the canvas. */
  byName?: boolean;
}

export interface TextEdge {
  from: number;
  to: number;
  label: string;
  arrow: ArrowDirection;
  dashed?: boolean;
  thick?: boolean;
}

export interface TextGraph {
  nodes: TextNode[];
  edges: TextEdge[];
  /** Mermaid says which way it runs; the others leave it open. */
  dir?: 'LR' | 'RL' | 'TB' | 'BT';
  /** Lines that made no sense. */
  skipped: string[];
}

/** Reads `text`, or says why it can't. */
export function parseDiagram(text: string): TextGraph | { error: string } {
  const src = unfence(text.replace(/\r\n?/g, '\n'));
  const mermaid = /^\s*(?:flowchart(?:-elk)?|graph)(?:[ \t]+(TB|TD|BT|LR|RL))?[ \t]*(?:;|\n|$)/.exec(src);
  const graph = mermaid && /[\n;]|\s(TB|TD|BT|LR|RL)\s*$/.test(src)
    ? parseMermaid(src.slice(mermaid[0].length), mermaid[1])
    : null;
  if (!graph && OTHER_MERMAID.test(src)) return { error: 'Mermaidで読めるのは flowchart だけです' };
  const out = graph ?? parsePlain(src);
  return out.nodes.length ? out : { error: '図にできる文字がありません' };
}

const OTHER_MERMAID =
  /^\s*(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|mindmap|gitGraph|timeline|quadrantChart)\b.*\n\s*\S/;

/** Takes off what comes along when Mermaid is copied out of a document: the code fence, front
 * matter, and comments ahead of the diagram. */
function unfence(text: string): string {
  let src = text.replace(/^\s*(?:```|~~~)[ \t]*\w*[ \t]*\n([\s\S]*?)(?:\n\s*(?:```|~~~)\s*)?$/, '$1');
  src = src.replace(/^\s*---\n[\s\S]*?\n---[ \t]*\n(?=\s*(?:%%|flowchart|graph))/, '');
  return src.replace(/^(?:\s*%%.*\n)+(?=\s*(?:flowchart|graph))/, '');
}

/* ---- arrows and lists ---- */

/** `->`, `-->`, `→`; `<->` both ways; `---` no head; dots for a dashed line. `－＞` and `ー＞` are
 * what an arrow typed with Japanese input on comes out as. */
const ARROW = /^(?:<-\.+->|<-+>|-\.+->|-\.+-|-+>|-{3,}|→|↔|－＞|ー＞)/;

const BULLET = /^(?:[-*+]\s+|[・•]\s*|\d{1,3}[.)]\s+)/;

interface Link {
  arrow: ArrowDirection;
  dashed: boolean;
  label: string;
}

interface Piece {
  /** The arrow leading to this box, for all but the first. */
  link?: Link;
  text: string;
}

function parsePlain(src: string): TextGraph {
  const nodes: TextNode[] = [];
  /** Tags of the spelled-out nodes, alongside `nodes`. */
  const tags: Array<string | undefined> = [];
  type Ref = { index: number } | { box: Box };
  const edges: Array<{ from: Ref; to: Ref; link: Link }> = [];
  const mentioned: Ref[] = [];
  /** The items the current line could be under, outermost first. */
  let open: Array<{ indent: number; ref: Ref }> = [];
  let last: Ref | null = null;

  for (const line of src.split('\n')) {
    const body = line.trim();
    if (!body) continue;
    const indent = indentOf(line);
    const bullet = BULLET.exec(body);
    let rest = bullet ? body.slice(bullet[0].length) : body;

    // An item can say what the arrow to it is about: `- |OK| 承認`.
    let label = '';
    if (bullet || indent) {
      const named = readPipe(rest, 0);
      if (named) {
        label = named.label;
        rest = rest.slice(named.end);
      }
    }
    const pieces = splitArrows(rest);
    const boxes = pieces.map((p) => parseBox(p.text));
    if (boxes.every((b) => !b)) continue;

    while (open.length && open[open.length - 1].indent >= indent) open.pop();
    const parent = open[open.length - 1]?.ref;
    // A list item is a box of its own even if another has the same words; anything else goes by
    // name.
    const item = !!bullet || (indent > 0 && !!parent && pieces.length === 1);
    // A line that starts with an arrow goes on from the box before it.
    let prev: Ref | null = boxes[0] ? null : last;
    boxes.forEach((box, i) => {
      if (!box) return;
      let ref: Ref;
      if (i === 0 && item) {
        ref = { index: nodes.length };
        nodes.push({ label: box.label, kind: box.kind });
        tags.push(box.tag);
        if (parent) edges.push({ from: parent, to: ref, link: { arrow: 'end', dashed: false, label } });
      } else {
        ref = { box };
        mentioned.push(ref);
      }
      if (prev && pieces[i].link) edges.push({ from: prev, to: ref, link: pieces[i].link! });
      if (i === 0 && (item || pieces.length === 1)) open.push({ indent, ref });
      prev = ref;
      last = ref;
    });
    // What's indented under `a -> b` hangs off b.
    if (pieces.length > 1 && prev) {
      open = open.filter((o) => o.indent < indent);
      open.push({ indent, ref: prev });
    }
  }

  // Names are looked up only now: an arrow may mention an item listed further down.
  const spelled = nodes.length;
  const named = new Map<string, number>();
  const resolve = (ref: Ref): number => {
    if ('index' in ref) return ref.index;
    const { label, tag, kind } = ref.box;
    const key = `${tag ?? ''}\n${label}`;
    let index = named.get(key);
    if (index === undefined) {
      index = nodes.slice(0, spelled).findIndex((n, i) => n.label === label && (!tag || tags[i] === tag));
      if (index < 0) {
        index = nodes.length;
        nodes.push({ label, kind, ...(tag ? {} : { byName: true }) });
      }
      named.set(key, index);
    }
    // `{審査}` anywhere makes it a diamond everywhere.
    if (kind !== 'rect') nodes[index].kind = kind;
    return index;
  };
  mentioned.forEach(resolve);
  return {
    nodes,
    edges: edges.map(({ from, to, link }) => ({
      from: resolve(from),
      to: resolve(to),
      label: link.label,
      arrow: link.arrow,
      ...(link.dashed ? { dashed: true } : {}),
    })),
    skipped: [],
  };
}

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === '\t') n += 4;
    else if (ch === '\u3000') n += 2;
    else if (/\s/.test(ch)) n++;
    else break;
  }
  return n;
}

/** Splits a line at its arrows. One inside `code`, inside quotes or after a backslash is text. */
function splitArrows(line: string): Piece[] {
  const pieces: Piece[] = [];
  let text = '';
  let link: Link | undefined;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '`') {
      const end = line.indexOf('`', i + 1);
      if (end > 0) {
        text += line.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (ch === '"' && /^\s*[[({]?\s*$/.test(text)) {
      const end = closingQuote(line, i);
      if (end > 0) {
        text += line.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const escaped = ch === '\\' ? ARROW.exec(line.slice(i + 1)) : null;
    if (escaped) {
      text += escaped[0];
      i += 1 + escaped[0].length;
      continue;
    }
    const arrow = ARROW.exec(line.slice(i));
    if (arrow) {
      pieces.push({ link, text });
      text = '';
      i += arrow[0].length;
      const a = arrow[0];
      link = {
        arrow: /^(<|↔)/.test(a) ? 'both' : /[>→＞]$/.test(a) ? 'end' : 'none',
        dashed: a.includes('.'),
        label: '',
      };
      const named = readPipe(line, i);
      if (named) {
        link.label = named.label;
        i = named.end;
      }
      continue;
    }
    text += ch;
    i++;
  }
  pieces.push({ link, text });
  return pieces;
}

/** Where the quote opened at `at` closes, if what follows shows it closes a whole name. */
function closingQuote(line: string, at: number): number {
  for (let i = at + 1; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '"') {
      const after = line.slice(i + 1).trimStart();
      return !after || /^[\])}|]|^\{#/.test(after) || ARROW.test(after) ? i : -1;
    }
  }
  return -1;
}

/** `|label|` at `at` (spaces allowed before it). */
function readPipe(line: string, at: number): { label: string; end: number } | null {
  const start = at + /^\s*/.exec(line.slice(at))![0].length;
  if (line[start] !== '|') return null;
  let from = start + 1;
  const quote = /^\s*"/.exec(line.slice(from));
  if (quote) {
    const q = closingQuote(line, from + quote[0].length - 1);
    if (q > 0) from = q + 1;
  }
  const end = line.indexOf('|', from);
  if (end < 0) return null;
  return { label: unquote(line.slice(start + 1, end).trim()), end: end + 1 };
}

function unquote(s: string): string {
  if (s.length < 2 || s[0] !== '"' || closingQuote(s, 0) !== s.length - 1) return s;
  return s.slice(1, -1).replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));
}

interface Box {
  label: string;
  kind: ShapeKind;
  /** `{#2}` after a name: tells apart boxes with the same words. */
  tag?: string;
}

const WRAPPERS: Array<[string, string, ShapeKind]> = [
  ['[', ']', 'rect'],
  ['(', ')', 'ellipse'],
  ['{', '}', 'diamond'],
];

/** One name: `審査`, `{審査}` a diamond, `(審査)` an ellipse, `"a -> b"` taken as it is. */
function parseBox(src: string): Box | null {
  let s = src.trim();
  const tagged = /^(.*\S)\s*\{#([\w-]+)\}$/.exec(s);
  const tag = tagged?.[2];
  if (tagged) s = tagged[1];
  let kind: ShapeKind = 'rect';
  for (const [open, close, k] of WRAPPERS) {
    if (!s.startsWith(open) || !s.endsWith(close) || s.length < 3) continue;
    const inner = s.slice(1, -1).trim();
    // Only a pair around the whole name; `(A)と(B)` is just words.
    if (!inner || (unquote(inner) === inner && (inner.includes(open) || inner.includes(close)))) continue;
    s = inner;
    kind = k;
    break;
  }
  const label = unquote(s);
  return label || s ? { label, kind, ...(tag ? { tag } : {}) } : null;
}

/* ---- Mermaid ---- */

const IGNORED = /^(?:%%|(?:classDef|class|style|linkStyle|click|direction|accTitle|accDescr)\b(?!\s*(?:--|==|-\.|\[|\()))/;

/** Opening and closing marks of a node's text, longest first. Shapes Pochi has no counterpart for
 * become the nearest one it has. */
const NODE_MARKS: Array<[string, string[], ShapeKind]> = [
  ['(((', [')))'], 'ellipse'],
  ['([', ['])'], 'ellipse'],
  ['((', ['))'], 'ellipse'],
  ['[[', [']]'], 'rect'],
  ['[(', [')]'], 'rect'],
  ['[/', ['/]', '\\]'], 'rect'],
  ['[\\', ['\\]', '/]'], 'rect'],
  ['{{', ['}}'], 'rect'],
  ['[', [']'], 'rect'],
  ['(', [')'], 'rect'],
  ['{', ['}'], 'diamond'],
  ['>', [']'], 'rect'],
];

/** Names in Mermaid's `@{ shape: … }`. */
const NAMED_SHAPES: Record<string, ShapeKind> = {
  tri: 'triangle', triangle: 'triangle', extract: 'triangle',
  text: 'text',
  diam: 'diamond', diamond: 'diamond', decision: 'diamond', question: 'diamond',
  circle: 'ellipse', circ: 'ellipse', stadium: 'ellipse', pill: 'ellipse', terminal: 'ellipse',
  'dbl-circ': 'ellipse', 'double-circle': 'ellipse', 'sm-circ': 'ellipse', start: 'ellipse', stop: 'ellipse',
};

const PLAIN_LINK = /^\s*(<?)(-{2,}[>xo]|-{3,}|={2,}[>xo]|={3,}|-\.+-[>xo]?|~{3,})/;
const TEXT_LINK = /^\s*(<?)(--|==|-\.)\s*("[^"]*"|.+?)\s*(-{2,}[>xo]?|={2,}[>xo]?|\.+-[>xo]?)(?=\s|[^\s\-=.>])/;

function parseMermaid(src: string, dir?: string): TextGraph {
  const nodes: TextNode[] = [];
  const edges: TextEdge[] = [];
  const skipped: string[] = [];
  const ids = new Map<string, number>();
  const frames: number[] = [];

  const node = (id: string): number => {
    let index = ids.get(id);
    if (index === undefined) {
      index = nodes.length;
      ids.set(id, index);
      nodes.push({ label: id, kind: 'rect' });
    }
    const frame = frames[frames.length - 1];
    if (frame !== undefined && nodes[index].parent === undefined && !frames.includes(index)) nodes[index].parent = frame;
    return index;
  };

  for (const raw of statements(src)) {
    const s = raw.trim();
    if (!s || IGNORED.test(s)) continue;
    if (/^end$/i.test(s)) {
      frames.pop();
      continue;
    }
    const sub = /^subgraph(?:\s+([\s\S]*))?$/.exec(s);
    if (sub) {
      const head = (sub[1] ?? '').trim();
      const titled = /^([^\s["]+)\s*\[([\s\S]*)\]$/.exec(head);
      const title = decode(titled ? titled[2] : head);
      const index = node(titled ? titled[1] : unwrapQuotes(head) || `subgraph${nodes.length}`);
      nodes[index].kind = 'frame';
      nodes[index].label = title;
      frames.push(index);
      continue;
    }
    if (!parseStatement(s, node, nodes, edges)) skipped.push(s);
  }
  // Two frames naming each other as contents would never be placed.
  nodes.forEach((n, i) => {
    const seen = new Set([i]);
    for (let p = n.parent; p !== undefined; p = nodes[p].parent) {
      if (seen.has(p)) {
        n.parent = undefined;
        break;
      }
      seen.add(p);
    }
  });
  return { nodes, edges, skipped, dir: dir === 'TD' || !dir ? 'TB' : (dir as TextGraph['dir']) };
}

/** Split at newlines and semicolons, except inside quotes (a quoted label may span lines) and for
 * the semicolon ending an entity like `#35;`. */
function statements(src: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') {
      const end = src.indexOf('"', i + 1);
      if (end > 0) {
        cur += src.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '\n' || (ch === ';' && !/[#&]\w+$/.test(cur))) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseStatement(s: string, node: (id: string) => number, nodes: TextNode[], edges: TextEdge[]): boolean {
  let at = 0;
  const added: TextEdge[] = [];
  const readNode = (): number | null => {
    at += /^\s*/.exec(s.slice(at))![0].length;
    const start = at;
    while (at < s.length) {
      const rest = s.slice(at);
      if (/^(?:[\s[\](){}<>|&"]|:::|@\{|--|==|-\.|~~~)/.test(rest)) break;
      at++;
    }
    if (at === start) return null;
    const index = node(s.slice(start, at));
    const named = /^@\{([^}"]*(?:"[^"]*"[^}"]*)*)\}/.exec(s.slice(at));
    if (named) {
      const shape = /\bshape:\s*"?([\w-]+)/.exec(named[1])?.[1];
      const label = /\blabel:\s*("[^"]*"|[^,]+)/.exec(named[1])?.[1];
      if (shape) nodes[index].kind = NAMED_SHAPES[shape] ?? 'rect';
      if (label) nodes[index].label = decode(label);
      at += named[0].length;
    } else {
      for (const [open, closes, kind] of NODE_MARKS) {
        if (!s.startsWith(open, at)) continue;
        let from = at + open.length;
        const quoted = /^\s*"[^"]*"/.exec(s.slice(from));
        if (quoted) from += quoted[0].length;
        const ends = closes.map((c) => [s.indexOf(c, from), c.length]).filter(([p]) => p >= 0);
        if (!ends.length) continue;
        const [end, len] = ends.reduce((a, b) => (b[0] < a[0] ? b : a));
        nodes[index].label = decode(s.slice(at + open.length, end));
        if (nodes[index].kind !== 'frame') nodes[index].kind = kind;
        at = end + len;
        break;
      }
    }
    const cls = /^:::[\w-]+/.exec(s.slice(at));
    if (cls) at += cls[0].length;
    return index;
  };
  const readGroup = (): number[] | null => {
    const group: number[] = [];
    for (;;) {
      const n = readNode();
      if (n === null) return null;
      group.push(n);
      const amp = /^\s*&/.exec(s.slice(at));
      if (!amp) return group;
      at += amp[0].length;
    }
  };

  let from = readGroup();
  if (!from) return false;
  while (/\S/.test(s.slice(at))) {
    const rest = s.slice(at);
    const plain = PLAIN_LINK.exec(rest);
    const text = plain ? null : TEXT_LINK.exec(rest);
    const m = plain ?? text;
    if (!m) return false;
    at += m[0].length;
    let label = text ? decode(text[3]) : '';
    const pipe = /^\s*\|\s*("[^"]*"|[^|]*)\s*\|/.exec(s.slice(at));
    if (pipe) {
      label = decode(pipe[1]);
      at += pipe[0].length;
    }
    const to = readGroup();
    if (!to) return false;
    const line = m[2];
    const head = /[>xo]$/.test(text ? text[4] : line);
    if (!line.startsWith('~')) {
      for (const a of from) {
        for (const b of to) {
          added.push({
            from: a,
            to: b,
            label,
            arrow: head ? (m[1] ? 'both' : 'end') : 'none',
            ...(line.startsWith('-.') ? { dashed: true } : {}),
            ...(line.startsWith('==') ? { thick: true } : {}),
          });
        }
      }
    }
    from = to;
  }
  edges.push(...added);
  return true;
}

function unwrapQuotes(s: string): string {
  return /^"[^"]*"$/.test(s) ? s.slice(1, -1) : s;
}

const ENTITIES: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ', apos: "'" };

/** A Mermaid label as the text it stands for: quotes and "`markdown`" marks off, `<br>` a new
 * line, entities (`#quot;`, `#35;`, `&lt;`) back to characters. */
function decode(raw: string): string {
  let s = unwrapQuotes(raw.trim());
  const md = /^`([\s\S]*)`$/.exec(s);
  if (md && raw.trim().startsWith('"')) s = md[1];
  return s
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\s*<br\s*\/?>\s*/gi, '\n')
    .replace(/[#&]#?(\w+);/g, (all, name: string) => {
      if (/^\d+$/.test(name)) return Number(name) <= 0x10ffff ? String.fromCodePoint(Number(name)) : all;
      return ENTITIES[name] ?? all;
    });
}
