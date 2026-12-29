import { CODE_FONT, textWidth, wrapRanges, wrapText } from './linebreak';
import { FONT_LINE_H, FONT_SIZE_PX } from './types';
import type { FontSize } from './types';

/**
 * The Markdown a label may be written in, and how it's laid out for drawing.
 *
 * A label stays the plain string the user typed — nothing here is stored — so files, share
 * links and collab rooms carry it unchanged. Supported: `#` / `##` headings, `- ` and `1. `
 * lists (one level of indent), `**bold**`, `~~strike~~` and `` `code` ``. `*italic*` is left
 * out on purpose: it reads poorly in Japanese and would eat text like `2*3*4`.
 *
 * A backslash keeps a marker literal (`\# not a heading`). Anywhere else a backslash is just a
 * backslash, so Windows paths survive.
 */
export interface Run {
  text: string;
  bold?: boolean;
  strike?: boolean;
  code?: boolean;
}

interface Block {
  runs: Run[];
  /** Font size relative to the label's own. */
  scale: number;
  /** Set for a list item. */
  marker?: string;
  indent: number;
}

const HEADING_SCALE = [1.5, 1.25];
/** Fast way out for the vast majority of labels, which have no markup in them. */
const MAYBE_RICH = /\*\*|~~|`|^\s*(#{1,2}|-|\d{1,3}\.)\s|^\s*\\?[#-]|^\s*\d{1,3}\\\./m;

type Style = Omit<Run, 'text'>;

function parseInline(src: string, style: Style = {}): Run[] {
  const runs: Run[] = [];
  let text = '';
  const flush = () => {
    if (text) runs.push({ text, ...style });
    text = '';
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length && '*~`'.includes(src[i + 1])) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        runs.push({ text: src.slice(i + 1, end), ...style, code: true });
        i = end + 1;
        continue;
      }
    }
    if ((ch === '*' || ch === '~') && src[i + 1] === ch) {
      const end = closingMark(src, i + 2, ch + ch);
      if (end > 0) {
        flush();
        runs.push(...parseInline(src.slice(i + 2, end), { ...style, [ch === '*' ? 'bold' : 'strike']: true }));
        i = end + 2;
        continue;
      }
    }
    text += ch;
    i++;
  }
  flush();
  return runs;
}

/** Where the emphasis opened just before `from` closes, or -1 if it doesn't. What's inside may
 * not touch the markers with a space, nor start with another marker character — so `a ** b`
 * and a row of asterisks stay as typed. */
function closingMark(src: string, from: number, mark: string): number {
  if (from >= src.length || /\s/.test(src[from]) || src[from] === mark[0]) return -1;
  for (let i = src.indexOf(mark, from + 1); i > 0; i = src.indexOf(mark, i + 1)) {
    if (!/[\s\\]/.test(src[i - 1])) return i;
  }
  return -1;
}

function parseLine(line: string): Block {
  const heading = /^(#{1,2})\s+(\S.*)$/.exec(line);
  if (heading) {
    return { runs: parseInline(heading[2], { bold: true }), scale: HEADING_SCALE[heading[1].length - 1], indent: 0 };
  }
  const item = /^(\s*)(-|\d{1,3}\.)\s+(\S.*)$/.exec(line);
  if (item) {
    return {
      runs: parseInline(item[3]),
      scale: 1,
      marker: item[2] === '-' ? '•' : item[2],
      indent: /\t| {2}|\u3000/.test(item[1]) ? 1 : 0,
    };
  }
  const literal = line.replace(/^(\s*)\\([#-])/, '$1$2').replace(/^(\s*\d{1,3})\\\./, '$1.');
  return { runs: parseInline(literal), scale: 1, indent: 0 };
}

/** The label's text with its markup taken off, for searching. */
export function plainText(label: string): string {
  if (!MAYBE_RICH.test(label)) return label;
  return label
    .split('\n')
    .map((line) => parseLine(line).runs.map((r) => r.text).join(''))
    .join('\n');
}

interface Row {
  runs: Run[];
  px: number;
  /** Row height. */
  h: number;
  w: number;
  /** Set for a list item's rows: they line up on the left of the list, which is placed as a
   * whole — each row centred by itself would leave the bullets ragged. */
  list?: { w: number; x: number; marker?: string; markerX: number };
}

export interface RichLayout {
  rich: true;
  rows: Row[];
  w: number;
  h: number;
}

/** A label without markup is just its wrapped lines, drawn the way labels always were. */
export type LabelLayout = { rich: false; lines: string[] } | RichLayout;

const runWidth = (r: Run, px: number) => textWidth(r.text, px, r.bold, r.code ? CODE_FONT : undefined);
const runsWidth = (runs: Run[], px: number) => runs.reduce((w, r) => w + runWidth(r, px), 0);

/** The part of `runs` between two offsets into their joined text. */
function sliceRuns(runs: Run[], start: number, end: number): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const r of runs) {
    const text = r.text.slice(Math.max(0, start - at), Math.max(0, end - at));
    if (text) out.push({ ...r, text });
    at += r.text.length;
  }
  return out;
}

function wrapRuns(runs: Run[], maxWidth: number, px: number): Run[][] {
  const text = runs.map((r) => r.text).join('');
  return wrapRanges(text, maxWidth, (a, b) => runsWidth(sliceRuns(runs, a, b), px)).map(([a, b]) =>
    sliceRuns(runs, a, b),
  );
}

/** `label` laid out to at most `maxWidth` px (`<= 0` = don't wrap). */
export function layoutLabel(label: string, maxWidth: number, fontSize?: FontSize): LabelLayout {
  const px = FONT_SIZE_PX[fontSize ?? 'm'];
  const lineH = FONT_LINE_H[fontSize ?? 'm'];
  if (!MAYBE_RICH.test(label)) {
    return { rich: false, lines: wrapText(label, maxWidth, px) };
  }

  const blocks = label.split('\n').map(parseLine);
  const rows: Row[] = [];
  for (let i = 0; i < blocks.length; ) {
    const b = blocks[i];
    if (b.marker === undefined) {
      const size = px * b.scale;
      for (const runs of wrapRuns(b.runs, maxWidth, size)) {
        rows.push({ runs, px: size, h: lineH * b.scale, w: runsWidth(runs, size) });
      }
      i++;
      continue;
    }
    // A run of consecutive items is one list, sharing one left edge.
    let j = i;
    while (j < blocks.length && blocks[j].marker !== undefined) j++;
    const items = blocks.slice(i, j);
    const markerW = Math.max(...items.map((it) => textWidth(it.marker!, px))) + px * 0.45;
    const listRows: Row[] = [];
    const list = { w: 0 };
    for (const it of items) {
      const markerX = it.indent * px * 1.25;
      const x = markerX + markerW;
      const room = maxWidth > 0 ? Math.max(maxWidth - x, px) : 0;
      wrapRuns(it.runs, room, px).forEach((runs, k) => {
        const w = runsWidth(runs, px);
        list.w = Math.max(list.w, x + w);
        listRows.push({ runs, px, h: lineH, w, list: { w: 0, x, markerX, marker: k === 0 ? it.marker : undefined } });
      });
    }
    for (const r of listRows) r.list!.w = list.w;
    rows.push(...listRows);
    i = j;
  }
  return {
    rich: true,
    rows,
    w: Math.ceil(Math.max(...rows.map((r) => r.list?.w ?? r.w))),
    h: rows.reduce((h, r) => h + r.h, 0),
  };
}

/** Size of a label with markup, or null for a plain one (see `measureLabel`). */
export function layoutSize(layout: LabelLayout): { w: number; h: number } | null {
  return layout.rich ? { w: layout.w, h: layout.h } : null;
}

type Anchor = 'start' | 'middle' | 'end';

export interface PlacedText {
  x: number;
  y: number;
  px: number;
  anchor: Anchor;
  runs: Run[];
}

/** Tint behind `code`, drawn in the label's own colour so it works on any fill or theme. */
export const CHIP_OPACITY = 0.14;
const CHIP_PAD = 2;

/** Everything to draw for a label anchored at (x, y): centred vertically on `y` for baseline
 * 'middle', running down from it for 'hanging'. The canvas and the SVG export both draw exactly
 * this, so an export is what was on screen. */
export function placeLabel(
  layout: RichLayout,
  x: number,
  y: number,
  anchor: Anchor,
  baseline: 'middle' | 'hanging',
): { chips: Array<{ x: number; y: number; w: number; h: number }>; texts: PlacedText[] } {
  const chips: Array<{ x: number; y: number; w: number; h: number }> = [];
  const texts: PlacedText[] = [];
  const leftOf = (w: number) => (anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2);
  let top = baseline === 'middle' ? y - layout.h / 2 : y;
  for (const r of layout.rows) {
    const ty = baseline === 'middle' ? top + r.h / 2 : top;
    const left = r.list ? leftOf(r.list.w) + r.list.x : leftOf(r.w);
    if (r.list?.marker) {
      texts.push({ x: leftOf(r.list.w) + r.list.markerX, y: ty, px: r.px, anchor: 'start', runs: [{ text: r.list.marker }] });
    }
    if (r.runs.length) {
      texts.push(r.list ? { x: left, y: ty, px: r.px, anchor: 'start', runs: r.runs } : { x, y: ty, px: r.px, anchor, runs: r.runs });
    }
    let cx = left;
    for (const run of r.runs) {
      const w = runWidth(run, r.px);
      if (run.code) {
        const h = r.px * 1.3;
        chips.push({ x: cx - CHIP_PAD, y: baseline === 'middle' ? ty - h / 2 : ty - r.px * 0.2, w: w + CHIP_PAD * 2, h });
      }
      cx += w;
    }
    top += r.h;
  }
  return { chips, texts };
}
