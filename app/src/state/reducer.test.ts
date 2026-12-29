import { describe, expect, it } from 'vitest';
import { initialState, reduce, TOOL_KEYS } from './reducer';
import type { EditorState } from './reducer';
import { connectorPath, findShape, inscribedBox, labelBox, labelCenter, labelMaxWidth, shapeAt, wrapLabel } from '../model/doc';
import { parseDiagram } from '../model/diagramText';
import { applyOps, SyncEngine } from '../collab/sync';
import type { SyncOps } from '../collab/sync';
import type { Connector, Doc, Pt, Shape } from '../model/types';
import { GRID, snapPt } from '../model/types';

// This suite runs under vitest's `node` environment (no DOM). `measureLabel` — used when
// committing/repeating a text shape — falls back to a character-count width estimate when
// it can't get a canvas 2D context, so a minimal `document` stub is enough to exercise that
// path deterministically without pulling in jsdom.
if (typeof document === 'undefined') {
  (globalThis as unknown as { document: unknown }).document = {
    createElement: () => ({ getContext: () => null }),
  };
}

const rect = (id: string, x: number, y: number, w = GRID * 4, h = GRID * 4): Shape => ({
  id,
  kind: 'rect',
  x,
  y,
  w,
  h,
  label: '',
});

const frame = (id: string, x: number, y: number, w = GRID * 8, h = GRID * 8): Shape => ({
  id,
  kind: 'frame',
  x,
  y,
  w,
  h,
  label: '',
});

const labelCenterOf = labelCenter;

/** Fresh vim-mode state (HINT is a vim-only feature) with `doc` loaded and the
 * cursor at the default `initialState` position. */
function vimState(doc: Doc): EditorState {
  return initialState(doc, true);
}

const key = (state: EditorState, k: string): EditorState => reduce(state, { type: 'KEY', key: k, ctrl: false });
const type = (state: EditorState, s: string): EditorState => [...s].reduce(key, state);

describe('HINT mode: entering', () => {
  it('f enters HINT mode and assigns a label to every shape, nearest to cursor first', () => {
    const cursor = initialState(null, true).cursor;
    const near = rect('near', cursor.x, cursor.y);
    const far = rect('far', cursor.x + GRID * 100, cursor.y + GRID * 100);
    const state = key(vimState({ shapes: [far, near], connectors: [] }), 'f');
    expect(state.mode).toBe('hint');
    expect(state.hint).not.toBeNull();
    expect(state.hint!.typed).toBe('');
    const byId = Object.fromEntries(state.hint!.entries.map((e) => [e.id, e.label]));
    // Nearest shape gets the first (easiest) letter in the home-row-first order.
    expect(byId.near).toBe('a');
    expect(byId.far).toBe('s');
  });

  it('does nothing (no shapes) when the doc is empty', () => {
    const state = key(vimState({ shapes: [], connectors: [] }), 'f');
    expect(state.mode).toBe('normal');
    expect(state.hint).toBeNull();
  });

  it('only hints shapes, not connectors', () => {
    const s = rect('s1', 0, 0);
    const doc: Doc = {
      shapes: [s],
      connectors: [{ id: 'c1', from: { x: 0, y: 0 }, to: { x: 100, y: 100 }, label: '' }],
    };
    const state = key(vimState(doc), 'f');
    expect(state.hint!.entries).toHaveLength(1);
    expect(state.hint!.entries[0].id).toBe('s1');
  });
});

describe('HINT mode: label assignment', () => {
  it('assigns single-letter labels for up to 26 shapes', () => {
    const shapes = Array.from({ length: 26 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const labels = state.hint!.entries.map((e) => e.label);
    expect(labels).toHaveLength(26);
    expect(labels.every((l) => l.length === 1)).toBe(true);
    expect(new Set(labels).size).toBe(26); // all unique
  });

  it('clamps to 676 labeled shapes beyond capacity, with every label defined', () => {
    const shapes = Array.from({ length: 700 }, (_, i) => rect(`s${i}`, (i % 50) * GRID * 10, Math.floor(i / 50) * GRID * 10));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const entries = state.hint!.entries;
    expect(entries).toHaveLength(676); // 26 * 26; the farthest shapes get no hint
    expect(entries.every((e) => typeof e.label === 'string' && e.label.length >= 1)).toBe(true);
    expect(new Set(entries.map((e) => e.label)).size).toBe(676); // all unique
  });

  it('falls back to two-letter labels beyond 26 shapes, with no label a prefix of another', () => {
    const shapes = Array.from({ length: 30 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const labels = state.hint!.entries.map((e) => e.label);
    expect(labels).toHaveLength(30);
    expect(new Set(labels).size).toBe(30); // all unique
    // Prefix-free: no label is a strict prefix of another label.
    for (const a of labels) {
      for (const b of labels) {
        if (a === b) continue;
        expect(b.startsWith(a)).toBe(false);
      }
    }
    // At least one two-letter label must exist since 30 > 26.
    expect(labels.some((l) => l.length === 2)).toBe(true);
  });
});

describe('HINT mode: narrowing and jump', () => {
  it('narrows to labels starting with the first typed key of a two-letter hint', () => {
    const shapes = Array.from({ length: 30 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const twoLetter = state.hint!.entries.find((e) => e.label.length === 2)!;
    const prefixKey = twoLetter.label[0];
    const narrowed = key(state, prefixKey);
    expect(narrowed.mode).toBe('hint');
    expect(narrowed.hint!.typed).toBe(prefixKey);
    // Every entry either was consumed as an exact single-letter jump (impossible here since
    // we picked a two-letter prefix) or still starts with the typed prefix conceptually —
    // the caller (Canvas) filters by `label.startsWith(typed)`, so just confirm the target
    // hint's own label still matches.
    expect(twoLetter.label.startsWith(narrowed.hint!.typed)).toBe(true);
  });

  it('typing a full single-letter label jumps the cursor to the shape center and selects it (same as Enter)', () => {
    const s = rect('s1', GRID * 20, GRID * 20);
    const state = key(vimState({ shapes: [s], connectors: [] }), 'f');
    const label = state.hint!.entries[0].label;
    const jumped = type(state, label);
    expect(jumped.mode).toBe('normal');
    expect(jumped.hint).toBeNull();
    expect(jumped.selectedIds).toEqual(['s1']);
    expect(jumped.cursor).toEqual({ x: GRID * 20 + s.w / 2, y: GRID * 20 + s.h / 2 });
  });

  it('typing a full two-letter label jumps to that shape', () => {
    const shapes = Array.from({ length: 30 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const target = state.hint!.entries.find((e) => e.label.length === 2)!;
    const jumped = type(state, target.label);
    expect(jumped.mode).toBe('normal');
    expect(jumped.hint).toBeNull();
    expect(jumped.selectedIds).toEqual([target.id]);
    expect(jumped.cursor).toEqual(target.center);
  });

  it('snaps the jump cursor to the grid for an odd-width shape', () => {
    // w = GRID*3 puts the center at x + 1.5*GRID, off the grid; the jump must snap it.
    const s = rect('s1', GRID * 20, GRID * 20, GRID * 3, GRID * 3);
    const state = key(vimState({ shapes: [s], connectors: [] }), 'f');
    const jumped = type(state, state.hint!.entries[0].label);
    expect(jumped.cursor.x % GRID).toBe(0);
    expect(jumped.cursor.y % GRID).toBe(0);
    expect(jumped.cursor).toEqual({ x: GRID * 22, y: GRID * 22 });
  });

  it('expands the selection to the whole group, like a click would', () => {
    const a = { ...rect('a', 0, 0), groupId: 'g1' };
    const b = { ...rect('b', GRID * 10, 0), groupId: 'g1' };
    const state = key(vimState({ shapes: [a, b], connectors: [] }), 'f');
    const target = state.hint!.entries.find((e) => e.id === 'b')!;
    const jumped = type(state, target.label);
    expect(jumped.selectedIds).toEqual(['a', 'b']);
    // Cursor still lands on the hit shape's own center, not the group's.
    expect(jumped.cursor).toEqual({ x: GRID * 12, y: GRID * 2 });
  });
});

describe('w / b: jump between shapes in reading order', () => {
  // Three shapes below/right of the default cursor ({GRID*10, GRID*10}): s1 and s2 share a
  // row (top→bottom, left→right reading order gives s1, s2, s3).
  const s1 = rect('s1', GRID * 20, GRID * 20);
  const s2 = rect('s2', GRID * 40, GRID * 20);
  const s3 = rect('s3', GRID * 20, GRID * 40);
  const doc: Doc = { shapes: [s3, s1, s2], connectors: [] }; // unsorted on purpose

  it('w from an empty spot jumps to the first shape in reading order and selects it', () => {
    const state = key(vimState(doc), 'w');
    expect(state.selectedIds).toEqual(['s1']);
    expect(state.cursor).toEqual(labelCenterOf(s1));
  });

  it('w walks s1 → s2 → s3, then stops at the last shape', () => {
    let state = key(vimState(doc), 'w');
    expect(state.selectedIds).toEqual(['s1']);
    state = key(state, 'w');
    expect(state.selectedIds).toEqual(['s2']);
    state = key(state, 'w');
    expect(state.selectedIds).toEqual(['s3']);
    const atEnd = key(state, 'w');
    expect(atEnd.selectedIds).toEqual(['s3']); // unchanged
    expect(atEnd.cursor).toEqual(state.cursor);
    expect(atEnd.msg).toBe('no next shape');
  });

  it('b walks back s3 → s2 → s1, then stops at the first shape', () => {
    let state = type(vimState(doc), 'www'); // on s3
    expect(state.selectedIds).toEqual(['s3']);
    state = key(state, 'b');
    expect(state.selectedIds).toEqual(['s2']);
    state = key(state, 'b');
    expect(state.selectedIds).toEqual(['s1']);
    const atStart = key(state, 'b');
    expect(atStart.selectedIds).toEqual(['s1']); // unchanged
    expect(atStart.msg).toBe('no previous shape');
  });

  it('honors a count: 3w lands three shapes forward', () => {
    const state = type(vimState(doc), '3w');
    expect(state.selectedIds).toEqual(['s3']);
    expect(state.cursor).toEqual(labelCenterOf(s3));
  });

  it('does nothing when there are no shapes', () => {
    const state = key(vimState({ shapes: [], connectors: [] }), 'w');
    expect(state.selectedIds).toEqual([]);
    expect(state.msg).toBe('no shapes');
  });

  it('b reverses w even on a diagonal/staircase layout (reading order is a total order)', () => {
    // Three shapes marching down-and-left, each on its own row band (GRID*3 tall). A naive
    // "same row within tolerance" comparator would form an A<B<C<A cycle here and break `b`.
    const top = rect('top', GRID * 60, GRID * 10); // highest, rightmost
    const mid = rect('mid', GRID * 30, GRID * 30);
    const bot = rect('bot', GRID * 0, GRID * 50); // lowest, leftmost
    const d: Doc = { shapes: [mid, bot, top], connectors: [] };
    // Forward: top → mid → bot (top-to-bottom).
    let s = key(vimState(d), 'w');
    expect(s.selectedIds).toEqual(['top']);
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['mid']);
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['bot']);
    // Backward must retrace exactly: bot → mid → top.
    s = key(s, 'b');
    expect(s.selectedIds).toEqual(['mid']);
    s = key(s, 'b');
    expect(s.selectedIds).toEqual(['top']);
  });

  it('expands the selection to the whole group, like a hint jump would', () => {
    const a = { ...rect('a', GRID * 20, GRID * 20), groupId: 'g1' };
    const b = { ...rect('b', GRID * 30, GRID * 20), groupId: 'g1' };
    const state = key(vimState({ shapes: [a, b], connectors: [] }), 'w');
    expect(state.selectedIds).toEqual(['a', 'b']);
    expect(state.cursor).toEqual(labelCenterOf(a));
  });

  it('keeps walking when the shape it landed on is covered by one above it in z-order', () => {
    // `over` sits on top of `big` and contains its center, so "what is under the cursor?" answers
    // `over`, not the shape `w` just jumped to — stepping from that answer walked straight back
    // into `big` and stalled there.
    const big = rect('big', GRID * 20, GRID * 20, GRID * 8, GRID * 8); // center (24, 24)
    const over = rect('over', GRID * 20, GRID * 23, GRID * 6, GRID * 2); // center (23, 24), on top
    const last = rect('last', GRID * 20, GRID * 40);
    const d: Doc = { shapes: [big, over, last], connectors: [] };
    let s = key(vimState(d), 'w');
    expect(s.selectedIds).toEqual(['over']);
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['big']);
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['last']);
  });

  it('steps off a frame in both directions (a frame has no hit-testable interior)', () => {
    const a = rect('a', GRID * 20, GRID * 20);
    const f = frame('f1', GRID * 20, GRID * 40);
    const c = rect('c', GRID * 20, GRID * 60);
    let s = type(vimState({ shapes: [a, f, c], connectors: [] }), 'ww');
    expect(s.selectedIds).toEqual(['f1']);
    // `shapeAt` returns nothing inside a frame, so `b` used to step back onto the frame itself.
    const back = key(s, 'b');
    expect(back.selectedIds).toEqual(['a']);
    expect(back.cursor).toEqual(labelCenterOf(a));
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['c']);
  });

  it('clamps an overshooting count to the last/first shape instead of refusing to move', () => {
    const fwd = type(vimState(doc), '9w');
    expect(fwd.selectedIds).toEqual(['s3']);
    expect(fwd.msg).toBe('');
    const back = type(fwd, '9b');
    expect(back.selectedIds).toEqual(['s1']);
    expect(back.msg).toBe('');
  });

  it('keeps two side-by-side shapes in one row wherever they sit on the canvas', () => {
    // Rows are derived from the shapes, not from fixed `round(y / SHAPE_ROW_H)` bands: these two
    // centers are 2px apart but straddle a band boundary, which used to visit `right` first.
    const left = rect('left', GRID * 20, GRID * 20 + 23);
    const right = rect('right', GRID * 40, GRID * 20 + 21);
    let s = key(vimState({ shapes: [right, left], connectors: [] }), 'w');
    expect(s.selectedIds).toEqual(['left']);
    s = key(s, 'w');
    expect(s.selectedIds).toEqual(['right']);
  });
});

describe('HINT mode: mouse input cancels', () => {
  it('a CLICK during HINT cancels hint mode and applies normal click semantics', () => {
    const s = rect('s1', GRID * 20, GRID * 20);
    const state = key(vimState({ shapes: [s], connectors: [] }), 'f');
    const clicked = reduce(state, { type: 'CLICK', p: { x: GRID * 22, y: GRID * 22 }, id: 's1' });
    expect(clicked.mode).toBe('normal');
    expect(clicked.hint).toBeNull();
    expect(clicked.selectedIds).toEqual(['s1']);
    expect(clicked.cursor).toEqual({ x: GRID * 22, y: GRID * 22 });
  });

  it('a DRAG_START during HINT cancels hint mode before the drag begins', () => {
    const s = rect('s1', GRID * 20, GRID * 20);
    const state = key(vimState({ shapes: [s], connectors: [] }), 'f');
    const dragged = reduce(state, { type: 'DRAG_START', id: 's1' });
    expect(dragged.mode).toBe('normal');
    expect(dragged.hint).toBeNull();
    expect(dragged.selectedIds).toEqual(['s1']);
    expect(dragged.base).not.toBeNull();
  });
});

describe('HINT mode: Esc and invalid keys', () => {
  it('Esc cancels HINT mode without changing selection or cursor', () => {
    const s = rect('s1', GRID * 20, GRID * 20);
    const before = vimState({ shapes: [s], connectors: [] });
    const state = key(before, 'f');
    const cancelled = key(state, 'Escape');
    expect(cancelled.mode).toBe('normal');
    expect(cancelled.hint).toBeNull();
    expect(cancelled.selectedIds).toEqual([]);
    expect(cancelled.cursor).toEqual(before.cursor);
  });

  it('a key matching no remaining hint prefix is ignored, staying in HINT mode', () => {
    const shapes = Array.from({ length: 26 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    // With 26 shapes every letter is a used single-letter label; a digit can never
    // match any label and must be ignored rather than crash or exit HINT mode.
    const afterDigit = key(state, '1');
    expect(afterDigit.mode).toBe('hint');
    expect(afterDigit.hint!.typed).toBe('');
    expect(afterDigit.hint!.entries).toEqual(state.hint!.entries);
  });

  it('a second key that no longer matches the narrowed prefix is ignored (stays narrowed)', () => {
    const shapes = Array.from({ length: 30 }, (_, i) => rect(`s${i}`, i * GRID * 10, 0));
    const state = key(vimState({ shapes, connectors: [] }), 'f');
    const twoLetter = state.hint!.entries.find((e) => e.label.length === 2)!;
    const prefixKey = twoLetter.label[0];
    const narrowed = key(state, prefixKey);
    // A digit still can't match any label extension.
    const ignored = key(narrowed, '2');
    expect(ignored.mode).toBe('hint');
    expect(ignored.hint!.typed).toBe(prefixKey);
  });
});

const withLabel = (id: string, x: number, y: number, label: string): Shape => ({ ...rect(id, x, y), label });
const arrow = (id: string, from: { x: number; y: number }, to: { x: number; y: number }, label = '') => ({
  id,
  from,
  to,
  label,
});

const open = (state: EditorState): EditorState => reduce(state, { type: 'SEARCH_OPEN' });
const setQuery = (state: EditorState, text: string): EditorState => reduce(state, { type: 'SEARCH_SET', text });
const confirm = (state: EditorState): EditorState => reduce(state, { type: 'SEARCH_CONFIRM' });
/** Types a query into a freshly opened search prompt and confirms it in one go. */
const search = (state: EditorState, query: string): EditorState => confirm(setQuery(open(state), query));

describe('search (/) mode: opening and typing', () => {
  it('SEARCH_OPEN enters search mode with an empty query', () => {
    const state = open(vimState({ shapes: [], connectors: [] }));
    expect(state.mode).toBe('search');
    expect(state.search).toBe('');
  });

  it('SEARCH_SET updates the typed query without touching the doc or matching yet', () => {
    const state = setQuery(open(vimState({ shapes: [], connectors: [] })), 'hello');
    expect(state.mode).toBe('search');
    expect(state.search).toBe('hello');
  });

  it('Esc (SEARCH_CLOSE) cancels the prompt, leaving cursor and selection untouched', () => {
    const s = withLabel('s1', GRID * 5, GRID * 5, 'target');
    const before = vimState({ shapes: [s], connectors: [] });
    const opened = setQuery(open(before), 'target');
    const cancelled = reduce(opened, { type: 'SEARCH_CLOSE' });
    expect(cancelled.mode).toBe('normal');
    expect(cancelled.search).toBe('');
    expect(cancelled.cursor).toEqual(before.cursor);
    expect(cancelled.selectedIds).toEqual([]);
    // Esc doesn't count as a confirmed search, so n/N still has nothing to repeat.
    expect(cancelled.lastSearch).toBeNull();
  });

  it('empty query + Enter is a no-op that just closes the prompt', () => {
    const s = withLabel('s1', GRID * 5, GRID * 5, 'target');
    const before = vimState({ shapes: [s], connectors: [] });
    const result = search(before, '');
    expect(result.mode).toBe('normal');
    expect(result.selectedIds).toEqual([]);
    expect(result.cursor).toEqual(before.cursor);
    expect(result.lastSearch).toBeNull();
  });
});

describe('search (/) mode: confirming a match', () => {
  it('jumps to and selects a shape whose label case-insensitively contains the query', () => {
    const s = withLabel('s1', GRID * 5, GRID * 5, 'Hello World');
    const state = search(vimState({ shapes: [s], connectors: [] }), 'hello');
    expect(state.mode).toBe('normal');
    expect(state.selectedIds).toEqual(['s1']);
    expect(state.cursor).toEqual(labelCenterOf(s));
    expect(state.lastSearch).toBe('hello');
  });

  it('matches a connector label and jumps to its label position', () => {
    const c = arrow('c1', { x: 0, y: 0 }, { x: GRID * 20, y: 0 }, 'connects here');
    const state = search(vimState({ shapes: [], connectors: [c] }), 'connects');
    expect(state.mode).toBe('normal');
    expect(state.selectedIds).toEqual(['c1']);
    // Straight connector with no shape endpoints: label position is the segment midpoint,
    // nudged above the line (connectorLabelPos's LABEL_GAP) and snapped to the grid.
    expect(state.cursor).toEqual({ x: GRID * 10, y: -GRID });
  });

  it('jumps to the nearest match by distance from the current cursor, not document order', () => {
    const cursor = initialState(null, true).cursor;
    const far = withLabel('far', cursor.x + GRID * 100, cursor.y, 'match');
    const near = withLabel('near', cursor.x + GRID * 2, cursor.y, 'match');
    const state = search(vimState({ shapes: [far, near], connectors: [] }), 'match');
    expect(state.selectedIds).toEqual(['near']);
  });

  it('expands the selection to the whole group, like a click or hint jump would', () => {
    const a = { ...withLabel('a', 0, 0, 'target'), groupId: 'g1' };
    const b = { ...rect('b', GRID * 10, 0), groupId: 'g1' };
    const state = search(vimState({ shapes: [a, b], connectors: [] }), 'target');
    expect(state.selectedIds).toEqual(['a', 'b']);
    expect(state.cursor).toEqual(labelCenterOf(a));
  });

  it('shows "no match: <query>" and stays put when nothing matches', () => {
    const s = withLabel('s1', GRID * 5, GRID * 5, 'apple');
    const before = vimState({ shapes: [s], connectors: [] });
    const state = search(before, 'banana');
    expect(state.mode).toBe('normal');
    expect(state.msg).toBe('no match: banana');
    expect(state.selectedIds).toEqual([]);
    expect(state.cursor).toEqual(before.cursor);
    // The failed query still becomes the "last search" for n/N.
    expect(state.lastSearch).toBe('banana');
  });
});

describe('n / N: repeat search', () => {
  it('n cycles forward through matches in document order (shapes then connectors), wrapping around', () => {
    // Cursor starts at the default (GRID*10, GRID*10); s1 sits right on top of it while
    // s2 and c1 are placed further away, in increasing distance order.
    const cursor = initialState(null, true).cursor;
    const s1 = withLabel('s1', cursor.x, cursor.y, 'foo-1');
    const s2 = withLabel('s2', cursor.x + GRID * 30, cursor.y, 'foo-2');
    const c1 = arrow(
      'c1',
      { x: cursor.x, y: cursor.y + GRID * 60 },
      { x: cursor.x + GRID * 10, y: cursor.y + GRID * 60 },
      'foo-3',
    );
    const state = search(vimState({ shapes: [s1, s2], connectors: [c1] }), 'foo');
    expect(state.selectedIds).toEqual(['s1']); // nearest to the default cursor

    const n1 = key(state, 'n');
    expect(n1.selectedIds).toEqual(['s2']);
    const n2 = key(n1, 'n');
    expect(n2.selectedIds).toEqual(['c1']);
    const n3 = key(n2, 'n'); // wraps back to the first match
    expect(n3.selectedIds).toEqual(['s1']);
  });

  it('n keeps cycling past grouped sibling matches instead of re-locking onto the group', () => {
    // a and b are grouped and both match, so every jump inside the group selects [a, b].
    // n must still advance a → b → c → a rather than re-finding the first selected match.
    const cursor = initialState(null, true).cursor;
    const a = { ...withLabel('a', cursor.x, cursor.y, 'foo-a'), groupId: 'g1' };
    const b = { ...withLabel('b', cursor.x + GRID * 30, cursor.y, 'foo-b'), groupId: 'g1' };
    const c = withLabel('c', cursor.x + GRID * 60, cursor.y, 'foo-c');
    const state = search(vimState({ shapes: [a, b, c], connectors: [] }), 'foo');
    expect(state.selectedIds).toEqual(['a', 'b']); // landed on a, group-expanded

    const n1 = key(state, 'n');
    expect(n1.selectedIds).toEqual(['a', 'b']); // landed on b, same group
    expect(n1.cursor).toEqual(labelCenterOf(b));
    const n2 = key(n1, 'n');
    expect(n2.selectedIds).toEqual(['c']);
    const n3 = key(n2, 'n'); // wraps back to a
    expect(n3.selectedIds).toEqual(['a', 'b']);
    expect(n3.cursor).toEqual(labelCenterOf(a));
  });

  it('N cycles backward, wrapping around to the last match', () => {
    const s1 = withLabel('s1', 0, 0, 'foo-1');
    const s2 = withLabel('s2', GRID * 30, 0, 'foo-2');
    const state = search(vimState({ shapes: [s1, s2], connectors: [] }), 'foo');
    expect(state.selectedIds).toEqual(['s1']);
    const p1 = key(state, 'N'); // wraps backward past the first match
    expect(p1.selectedIds).toEqual(['s2']);
    const p2 = key(p1, 'N');
    expect(p2.selectedIds).toEqual(['s1']);
  });

  it('re-evaluates against the current doc on every press, so a deleted match does not crash', () => {
    const s1 = withLabel('s1', 0, 0, 'foo-1');
    const s2 = withLabel('s2', GRID * 30, 0, 'foo-2');
    const state = search(vimState({ shapes: [s1, s2], connectors: [] }), 'foo');
    expect(state.selectedIds).toEqual(['s1']);
    // Delete the currently-selected match out from under the search.
    const doc = { shapes: [s2], connectors: [] };
    const afterDelete: EditorState = { ...state, doc, selectedIds: [] };
    const n1 = key(afterDelete, 'n');
    expect(n1.mode).toBe('normal');
    expect(n1.selectedIds).toEqual(['s2']);
  });

  it('shows a message and does nothing when there is no previous search', () => {
    const s = withLabel('s1', 0, 0, 'foo');
    const before = vimState({ shapes: [s], connectors: [] });
    const state = key(before, 'n');
    expect(state.selectedIds).toEqual([]);
    expect(state.msg).toBe('no previous search');
  });

  it('shows "no match" and leaves selection alone if the last search now matches nothing', () => {
    const s = withLabel('s1', 0, 0, 'foo');
    const state = search(vimState({ shapes: [s], connectors: [] }), 'foo');
    expect(state.selectedIds).toEqual(['s1']);
    const doc = { shapes: [{ ...s, label: 'bar' }], connectors: [] };
    const noMatch = key({ ...state, doc }, 'n');
    expect(noMatch.msg).toBe('no match: foo');
    expect(noMatch.selectedIds).toEqual(['s1']); // untouched
  });
});

describe('. (dot repeat)', () => {
  it('is a no-op with a message when there is no prior edit', () => {
    const before = vimState({ shapes: [], connectors: [] });
    const state = key(before, '.');
    expect(state.doc).toBe(before.doc);
    expect(state.msg).toBe('nothing to repeat');
  });

  it('repeats a draw commit: same kind/size, anchored at the new cursor', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'r'); // DRAW rect, default size
    state = key(state, 'Enter'); // commit
    expect(state.doc.shapes).toHaveLength(1);
    const first = state.doc.shapes[0];
    expect(first.kind).toBe('rect');

    state = key(state, 'l');
    state = key(state, 'l');
    state = key(state, 'j');
    const cursorAtRepeat = state.cursor;
    state = key(state, '.');

    expect(state.doc.shapes).toHaveLength(2);
    const second = state.doc.shapes.find((s) => s.id !== first.id)!;
    expect(second.kind).toBe('rect');
    expect(second.w).toBe(first.w);
    expect(second.h).toBe(first.h);
    expect(second.x).toBe(cursorAtRepeat.x);
    expect(second.y).toBe(cursorAtRepeat.y);
    expect(state.selectedIds).toEqual([second.id]);
  });

  it('repeats a resized draw commit with the adjusted size, not the default', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'e'); // DRAW ellipse
    state = key(state, 'l'); // widen
    state = key(state, 'j'); // taller
    state = key(state, 'Enter');
    const first = state.doc.shapes[0];
    state = key(state, '.');
    const second = state.doc.shapes.find((s) => s.id !== first.id)!;
    expect(second.kind).toBe('ellipse');
    expect(second.w).toBe(first.w);
    expect(second.h).toBe(first.h);
  });

  it('repeats a text creation: same text, placed at the new cursor exactly as t would', () => {
    let state = vimState({ shapes: [], connectors: [] });
    const cursorAtCreate = state.cursor;
    state = key(state, 't'); // start text insert
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'hello' });
    expect(state.doc.shapes).toHaveLength(1);
    const first = state.doc.shapes[0];
    expect(first.label).toBe('hello');

    state = key(state, 'l');
    const cursorAtRepeat = state.cursor;
    state = key(state, '.');

    expect(state.doc.shapes).toHaveLength(2);
    const second = state.doc.shapes.find((s) => s.id !== first.id)!;
    expect(second.label).toBe('hello');
    expect(second.w).toBe(first.w);
    expect(second.h).toBe(first.h);
    // The same offset from the point aimed at, not the same corner: `t` centers a
    // TEXT_START_BOX on the cursor and grows right/down, so a repeat that anchored its
    // top-left at the cursor would land down-right of the box it is meant to reproduce.
    expect(second.x - cursorAtRepeat.x).toBe(first.x - cursorAtCreate.x);
    expect(second.y - cursorAtRepeat.y).toBe(first.y - cursorAtCreate.y);
  });

  it('does not record editing an existing shape label as a repeatable text creation', () => {
    const s = rect('s1', GRID * 10, GRID * 10);
    let state = vimState({ shapes: [s], connectors: [] });
    state = key(state, 'i'); // edit existing shape's label
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'renamed' });
    expect(state.lastEdit).toBeNull();
    const before = state;
    state = key(state, '.');
    expect(state.doc).toBe(before.doc);
    expect(state.msg).toBe('nothing to repeat');
  });

  it('repeats a delete: removes whatever is under the cursor now, not the original target', () => {
    const cursor = initialState(null, true).cursor;
    const s1 = rect('s1', cursor.x, cursor.y);
    const s2 = rect('s2', cursor.x, cursor.y); // stacked on the same spot
    let state = vimState({ shapes: [s1, s2], connectors: [] });
    state = key(state, 'd');
    expect(state.doc.shapes).toHaveLength(1);
    state = key(state, '.');
    expect(state.doc.shapes).toHaveLength(0);
  });

  it('delete-repeat is a no-op with a message once nothing remains under the cursor', () => {
    const cursor = initialState(null, true).cursor;
    const s1 = rect('s1', cursor.x, cursor.y);
    let state = vimState({ shapes: [s1], connectors: [] });
    state = key(state, 'd');
    expect(state.doc.shapes).toHaveLength(0);
    state = key(state, '.');
    expect(state.doc.shapes).toHaveLength(0);
    expect(state.msg).toBe('nothing under cursor');
  });

  it('repeats a paste: pastes the yanked clipboard again at the new cursor', () => {
    const cursor = initialState(null, true).cursor;
    const s1 = rect('s1', cursor.x, cursor.y);
    let state = vimState({ shapes: [s1], connectors: [] });
    state = key(state, 'y'); // yank the shape under the cursor
    state = key(state, 'l');
    state = key(state, 'l');
    state = key(state, 'p'); // paste once
    expect(state.doc.shapes).toHaveLength(2);

    state = key(state, 'j');
    const cursorAtRepeat = state.cursor;
    state = key(state, '.');

    expect(state.doc.shapes).toHaveLength(3);
    const pastedAgain = state.doc.shapes.find(
      (s) => s.x === cursorAtRepeat.x && s.y === cursorAtRepeat.y,
    );
    expect(pastedAgain).toBeDefined();
  });

  it('each . is its own undo step', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'r');
    state = key(state, 'Enter');
    state = key(state, '.');
    state = key(state, '.');
    expect(state.doc.shapes).toHaveLength(3);

    state = key(state, 'u');
    expect(state.doc.shapes).toHaveLength(2);
    state = key(state, 'u');
    expect(state.doc.shapes).toHaveLength(1);
    state = key(state, 'u');
    expect(state.doc.shapes).toHaveLength(0);
  });

  it('still repeats after an undo: lastEdit survives UNDO', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'r');
    state = key(state, 'Enter');
    expect(state.doc.shapes).toHaveLength(1);
    state = key(state, 'u');
    expect(state.doc.shapes).toHaveLength(0);
    expect(state.lastEdit).not.toBeNull();

    state = key(state, '.');
    expect(state.doc.shapes).toHaveLength(1);
  });

  it('ignores a count prefix and repeats exactly once', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'r');
    state = key(state, 'Enter');
    state = type(state, '3.');
    expect(state.doc.shapes).toHaveLength(2);
  });
});

describe('marks: m (set) and \' (jump)', () => {
  it('m enters a pending mark-set state without touching the doc/cursor', () => {
    const before = vimState({ shapes: [], connectors: [] });
    const state = key(before, 'm');
    expect(state.pending).toBe('mark-set');
    expect(state.mode).toBe('normal');
    expect(state.cursor).toEqual(before.cursor);
    expect(state.marks).toEqual({});
  });

  it('m then a letter records the current cursor under that letter and clears pending', () => {
    let state = vimState({ shapes: [], connectors: [] });
    const here = state.cursor;
    state = type(state, 'ma');
    expect(state.pending).toBeNull();
    expect(state.marks.a).toEqual(here);
    expect(state.msg).toBe('mark set: a');
  });

  it("' then a letter jumps the cursor back to the recorded mark", () => {
    let state = vimState({ shapes: [], connectors: [] });
    const markedAt = state.cursor;
    state = type(state, 'ma'); // mark a at the starting cursor
    state = key(state, 'l');
    state = key(state, 'l');
    state = key(state, 'j');
    expect(state.cursor).not.toEqual(markedAt); // moved away first

    state = type(state, "'a");
    expect(state.pending).toBeNull();
    expect(state.cursor).toEqual(markedAt);
    expect(state.msg).toBe('');
  });

  it("' to an unset mark reports 'mark not set' and leaves the cursor alone", () => {
    let state = vimState({ shapes: [], connectors: [] });
    const cursor = state.cursor;
    state = type(state, "'z");
    expect(state.pending).toBeNull();
    expect(state.cursor).toEqual(cursor);
    expect(state.msg).toBe('mark not set: z');
  });

  it('Esc cancels a pending mark-set without recording anything', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'm');
    expect(state.pending).toBe('mark-set');
    state = key(state, 'Escape');
    expect(state.pending).toBeNull();
    expect(state.marks).toEqual({});
  });

  it('Esc cancels a pending mark-jump the same way', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = type(state, 'ma'); // so a jump *could* succeed if not cancelled
    const cursor = state.cursor;
    state = key(state, "'");
    expect(state.pending).toBe('mark-jump');
    state = key(state, 'Escape');
    expect(state.pending).toBeNull();
    expect(state.cursor).toEqual(cursor);
  });

  it('a non-letter key silently cancels a pending mark-set (no message, nothing recorded)', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'm');
    state = key(state, '5'); // digit: not a-z
    expect(state.pending).toBeNull();
    expect(state.marks).toEqual({});
    expect(state.msg).toBe(''); // silent: no "cancelled"-style message
  });

  it('a non-letter key silently cancels a pending mark-jump', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = type(state, 'ma'); // mark a at the starting cursor
    state = key(state, 'l');
    state = key(state, 'j'); // move away from the mark
    const movedTo = state.cursor;
    state = key(state, "'");
    state = key(state, '.'); // punctuation-ish key, not a-z
    expect(state.pending).toBeNull();
    expect(state.cursor).toEqual(movedTo); // no jump happened; cursor stayed put
    expect(state.cursor).not.toEqual(state.marks.a);
  });

  it('an uppercase letter (Shift+letter) also cancels silently, not treated as a-z', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'm');
    state = reduce(state, { type: 'KEY', key: 'A', ctrl: false, shift: true });
    expect(state.pending).toBeNull();
    expect(state.marks).toEqual({});
  });

  it('marks survive deleting the shape that was under the cursor when set', () => {
    const s = rect('s1', GRID * 10, GRID * 10);
    let state = vimState({ shapes: [s], connectors: [] });
    state = { ...state, cursor: { x: GRID * 10, y: GRID * 10 } };
    state = type(state, 'ma'); // mark recorded at the shape's position
    const markedPos = state.marks.a;
    state = key(state, 'd'); // delete the shape under the cursor
    expect(state.doc.shapes).toHaveLength(0);
    state = key(state, 'l'); // move away
    state = type(state, "'a");
    expect(state.cursor).toEqual(markedPos); // jump still works, unaffected by the deletion
  });

  it('multiple marks are independent of each other', () => {
    let state = vimState({ shapes: [], connectors: [] });
    const posA = state.cursor;
    state = type(state, 'ma');
    state = key(state, 'l');
    state = key(state, 'l');
    const posB = state.cursor;
    state = type(state, 'mb');
    state = key(state, 'j');

    state = type(state, "'a");
    expect(state.cursor).toEqual(posA);
    state = type(state, "'b");
    expect(state.cursor).toEqual(posB);
  });

  it('m/\' sequences leave count/other pending state uncorrupted afterward', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = type(state, '3'); // count prefix in progress
    expect(state.count).toBe('3');
    state = key(state, 'm'); // m cancels/consumes the count, starts pending
    expect(state.count).toBe('');
    state = key(state, 'a'); // resolves mark-set
    expect(state.pending).toBeNull();
    expect(state.count).toBe('');

    // A plain, uncounted movement afterward should move by exactly one grid step,
    // proving the earlier '3' didn't leak into a later move.
    const before = state.cursor;
    state = key(state, 'l');
    expect(state.cursor.x - before.x).toBe(GRID);

    // Same check for the jump side: a stray count before ' must not survive into
    // the mark-jump resolution or beyond.
    state = type(state, '2');
    state = key(state, "'");
    expect(state.count).toBe('');
    state = key(state, 'a');
    expect(state.pending).toBeNull();
    expect(state.count).toBe('');
  });

  it('m then d sets mark "d" — the letter is consumed by the pending state, nothing is deleted', () => {
    const cursor = initialState(null, true).cursor;
    const s = rect('s1', cursor.x, cursor.y); // a shape under the cursor that d would normally delete
    let state = vimState({ shapes: [s], connectors: [] });
    const here = state.cursor;
    state = type(state, 'md');
    expect(state.pending).toBeNull();
    expect(state.marks.d).toEqual(here);
    expect(state.doc.shapes).toHaveLength(1); // NOT deleted
    expect(state.msg).toBe('mark set: d');
  });

  it("' then f jumps to mark f — the letter is consumed by the pending state, no HINT mode", () => {
    const cursor = initialState(null, true).cursor;
    const s = rect('s1', cursor.x, cursor.y); // a shape exists, so f *could* enter HINT mode
    let state = vimState({ shapes: [s], connectors: [] });
    const markedAt = state.cursor;
    state = type(state, 'mf'); // record mark f
    state = key(state, 'l');
    state = key(state, 'j');
    state = type(state, "'f");
    expect(state.mode).toBe('normal'); // NOT hint
    expect(state.hint).toBeNull();
    expect(state.pending).toBeNull();
    expect(state.cursor).toEqual(markedAt);
  });

  it('a mouse click cancels a pending mark-set, so a following d deletes instead of marking', () => {
    const cursor = initialState(null, true).cursor;
    const s = rect('s1', cursor.x, cursor.y);
    let state = vimState({ shapes: [s], connectors: [] });
    state = key(state, 'm');
    expect(state.pending).toBe('mark-set');
    state = reduce(state, { type: 'CLICK', p: state.cursor }); // click cancels the pending sequence
    expect(state.pending).toBeNull();
    state = key(state, 'd'); // ...so d acts normally again
    expect(state.doc.shapes).toHaveLength(0); // deleted, not recorded as mark "d"
    expect(state.marks.d).toBeUndefined();
  });

  it('other mouse-initiated actions also cancel a pending mark sequence', () => {
    let state = vimState({ shapes: [rect('s1', 0, 0)], connectors: [] });
    state = key(state, "'");
    expect(state.pending).toBe('mark-jump');
    state = reduce(state, { type: 'DRAG_START', id: 's1' });
    expect(state.pending).toBeNull();

    state = key(state, 'm');
    expect(state.pending).toBe('mark-set');
    state = reduce(state, { type: 'CONTEXT_MENU_OPEN', screen: { x: 0, y: 0 }, world: { x: 0, y: 0 } });
    expect(state.pending).toBeNull();
    expect(state.marks).toEqual({});
  });
});

describe('SET_FONT_SIZE', () => {
  const conn = (id: string): Connector => ({
    id,
    from: { x: 0, y: 0 },
    to: { x: 100, y: 100 },
    label: '',
  });

  it('sets fontSize on a single selected shape, storing "m" as undefined (the default)', () => {
    const s1 = rect('s1', 0, 0);
    let state = vimState({ shapes: [s1], connectors: [] });
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['s1'], fontSize: 'l' });
    expect(state.doc.shapes[0].fontSize).toBe('l');
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['s1'], fontSize: 'm' });
    expect(state.doc.shapes[0].fontSize).toBeUndefined();
  });

  it('applies to every id across shapes and connectors when multiple are targeted', () => {
    const s1 = rect('s1', 0, 0);
    const s2 = rect('s2', 100, 100);
    const c1 = conn('c1');
    let state = vimState({ shapes: [s1, s2], connectors: [c1] });
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['s1', 's2', 'c1'], fontSize: 's' });
    expect(state.doc.shapes[0].fontSize).toBe('s');
    expect(state.doc.shapes[1].fontSize).toBe('s');
    expect(state.doc.connectors[0].fontSize).toBe('s');
  });

  it('is a no-op for an empty id list', () => {
    const state = vimState({ shapes: [rect('s1', 0, 0)], connectors: [] });
    const next = reduce(state, { type: 'SET_FONT_SIZE', ids: [], fontSize: 'l' });
    expect(next).toBe(state);
  });

  it('re-fits a text shape\'s box to the new size, mirroring how label edits resize it', () => {
    const text: Shape = { id: 't1', kind: 'text', x: 0, y: 0, w: 32, h: 32, label: 'hello world' };
    let state = vimState({ shapes: [text], connectors: [] });
    const mSize = state.doc.shapes[0];
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['t1'], fontSize: 'l' });
    const lSize = state.doc.shapes[0];
    // 'l' renders bigger than 'm', so the re-fitted box must grow, not just tag fontSize.
    expect(lSize.w).toBeGreaterThan(mSize.w);
    expect(lSize.h).toBeGreaterThanOrEqual(mSize.h);
  });

  it('leaves a non-text shape\'s box untouched (user-controlled size)', () => {
    const s1 = rect('s1', 0, 0, 64, 64);
    let state = vimState({ shapes: [s1], connectors: [] });
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['s1'], fontSize: 'l' });
    expect(state.doc.shapes[0]).toMatchObject({ w: 64, h: 64 });
  });

  it('undoes back to the prior fontSize as one step', () => {
    const s1 = rect('s1', 0, 0);
    let state = vimState({ shapes: [s1], connectors: [] });
    state = reduce(state, { type: 'SET_FONT_SIZE', ids: ['s1'], fontSize: 'l' });
    expect(state.doc.shapes[0].fontSize).toBe('l');
    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes[0].fontSize).toBeUndefined();
    state = reduce(state, { type: 'REDO' });
    expect(state.doc.shapes[0].fontSize).toBe('l');
  });
});

describe('INSERT_AUTOSIZE: a text shape keeps up with the text being typed into it', () => {
  /** Whether `label` stays inside `s` horizontally once wrapped to the room the shape gives it
   * — the containment a shape that never resizes gets from wrapping alone. */
  const holdsLabelWidth = (s: Shape, label: string): boolean => {
    const need = labelBox(wrapLabel(label, labelMaxWidth(s), s.fontSize).join('\n'), s.fontSize);
    return inscribedBox(s).w >= need.w;
  };

  /** Opens the text-edit overlay on `shapes[0]`. */
  const startEditing = (shapes: Shape[]): EditorState =>
    reduce(vimState({ shapes, connectors: [] }), { type: 'START_INSERT', id: shapes[0].id });

  /** Starts editing `shapes[0]`'s label and types `label` into the overlay. */
  const typeInto = (shapes: Shape[], label: string): EditorState =>
    reduce(startEditing(shapes), { type: 'INSERT_AUTOSIZE', label });

  it('never resizes a container: a long label wraps inside the box it already has', () => {
    const label = 'wrap this label instead of stretching the box';
    for (const kind of ['rect', 'ellipse', 'diamond', 'triangle'] as const) {
      const s: Shape = { id: 's1', kind, x: GRID * 10, y: GRID * 10, w: GRID * 16, h: GRID * 4, label: '' };
      const typed = typeInto([s], label).doc.shapes[0];
      expect(typed).toMatchObject({ x: s.x, y: s.y, w: s.w, h: s.h });
      expect(holdsLabelWidth(typed, label)).toBe(true);
    }
  });

  it('leaves a container alone however small it is, and whatever is typed into it', () => {
    const s = rect('s1', 0, 0, GRID * 2, GRID * 2);
    const state = startEditing([s]);
    for (const label of ['x', 'hello world', 'hello world, and a good deal more text after it', 'a\nb\nc\nd']) {
      expect(reduce(state, { type: 'INSERT_AUTOSIZE', label })).toBe(state);
    }
  });

  it('leaves kinds whose box is not a text container alone (frame, image)', () => {
    const f = frame('f1', 0, 0, GRID * 4, GRID * 4);
    const img: Shape = { id: 'i1', kind: 'image', x: 0, y: 0, w: GRID * 4, h: GRID * 4, label: '' };
    expect(typeInto([f], 'a very long frame title').doc.shapes[0]).toMatchObject({ w: f.w, h: f.h });
    expect(typeInto([img], 'a very long caption').doc.shapes[0]).toMatchObject({ w: img.w, h: img.h });
  });

  it('gives growth back when the text shrinks again, down to the size the edit started at', () => {
    const t: Shape = { id: 't1', kind: 'text', x: 0, y: 0, w: GRID * 8, h: GRID * 2, label: '' };
    let state = startEditing([t]);
    state = reduce(state, { type: 'INSERT_AUTOSIZE', label: 'hello world hello world' });
    const long = state.doc.shapes[0].w;
    expect(long).toBeGreaterThan(t.w);
    // Deleting back down gives the extra width back...
    state = reduce(state, { type: 'INSERT_AUTOSIZE', label: 'hello world' });
    const shorter = state.doc.shapes[0].w;
    expect(shorter).toBeLessThan(long);
    expect(shorter).toBeGreaterThan(t.w);
    // ...but never past where the box started, on the last keystroke or on the commit.
    state = reduce(state, { type: 'INSERT_AUTOSIZE', label: 'a' });
    expect(state.doc.shapes[0].w).toBe(t.w);
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'a' });
    expect(state.doc.shapes[0].w).toBe(t.w);
  });

  it('never shrinks a fresh text shape below the box it was created with', () => {
    // `t` on empty canvas makes a roomy box to start typing into; the first character used to
    // snap it down to one character wide the moment it was typed.
    let state = key(vimState({ shapes: [], connectors: [] }), 't');
    const created = state.doc.shapes[0];
    state = reduce(state, { type: 'INSERT_AUTOSIZE', label: 'a' });
    expect(state.doc.shapes[0]).toMatchObject({ w: created.w, h: created.h });
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'a' });
    expect(state.doc.shapes[0]).toMatchObject({ w: created.w, h: created.h });
  });

  it('does the same for the sidebar label field, floored at the size the session started at', () => {
    const t: Shape = { id: 't1', kind: 'text', x: 0, y: 0, w: GRID * 4, h: GRID * 2, label: '' };
    let state = vimState({ shapes: [t], connectors: [] });
    state = reduce(state, { type: 'SET_LABEL', id: 't1', label: 'hello world' });
    expect(state.doc.shapes[0].w).toBeGreaterThan(t.w);
    state = reduce(state, { type: 'SET_LABEL', id: 't1', label: 'hi' });
    expect(state.doc.shapes[0].w).toBe(t.w);
    state = reduce(state, { type: 'COMMIT_LABEL', id: 't1' });
    expect(state.doc.shapes[0].w).toBe(t.w);
  });

  it('is ignored outside insert mode', () => {
    const state = vimState({ shapes: [rect('s1', 0, 0)], connectors: [] });
    expect(reduce(state, { type: 'INSERT_AUTOSIZE', label: 'hello world' })).toBe(state);
  });

  it('folds the growth and the label into one undo step', () => {
    const t: Shape = { id: 't1', kind: 'text', x: 0, y: 0, w: GRID * 4, h: GRID * 2, label: '' };
    let state = startEditing([t]);
    state = reduce(state, { type: 'INSERT_AUTOSIZE', label: 'hello world' });
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'hello world' });
    expect(state.doc.shapes[0].w).toBeGreaterThan(t.w);
    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes[0]).toMatchObject({ x: t.x, y: t.y, w: t.w, h: t.h, label: '' });
  });

  it('fits the box on commit too, for a label that never went through the overlay', () => {
    const t: Shape = { id: 't1', kind: 'text', x: 0, y: 0, w: GRID * 4, h: GRID * 2, label: '' };
    let state = startEditing([t]);
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'hello world' });
    expect(state.doc.shapes[0].w).toBeGreaterThan(t.w);
  });
});

describe('Frame: creation via o', () => {
  it('o enters DRAW mode with kind "frame"; Enter places a frame shape', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'o');
    expect(state.mode).toBe('draw');
    expect(state.draw?.kind).toBe('frame');
    state = key(state, 'Enter');
    expect(state.mode).toBe('normal');
    expect(state.doc.shapes).toHaveLength(1);
    expect(state.doc.shapes[0].kind).toBe('frame');
  });
});

describe('Triangle: creation via g', () => {
  it('g enters DRAW mode with kind "triangle"; Enter places a triangle shape', () => {
    let state = vimState({ shapes: [], connectors: [] });
    state = key(state, 'g');
    expect(state.mode).toBe('draw');
    expect(state.draw?.kind).toBe('triangle');
    state = key(state, 'Enter');
    expect(state.mode).toBe('normal');
    expect(state.doc.shapes).toHaveLength(1);
    expect(state.doc.shapes[0].kind).toBe('triangle');
  });
});

describe('Frame: containment on move', () => {
  const frame = (id: string, x: number, y: number, w: number, h: number): Shape => ({
    id,
    kind: 'frame',
    x,
    y,
    w,
    h,
    label: '',
  });

  it('DRAG_MOVE (mouse path) carries along a shape whose center was inside the frame at drag start', () => {
    const f = frame('f1', 0, 0, GRID * 10, GRID * 10);
    const inner = rect('in', GRID * 2, GRID * 2, GRID * 2, GRID * 2); // center well inside f1
    let state = vimState({ shapes: [f, inner], connectors: [] });
    state = reduce(state, { type: 'DRAG_START', id: 'f1' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'f1', to: { x: GRID * 5, y: GRID * 5 } });
    const movedFrame = state.doc.shapes.find((s) => s.id === 'f1')!;
    const movedInner = state.doc.shapes.find((s) => s.id === 'in')!;
    expect(movedFrame).toMatchObject({ x: GRID * 5, y: GRID * 5 });
    // moved by the same delta (GRID*5) as the frame
    expect(movedInner).toMatchObject({ x: GRID * 2 + GRID * 5, y: GRID * 2 + GRID * 5 });
    state = reduce(state, { type: 'DRAG_END' });
    expect(state.undo).toHaveLength(1); // the whole drag gesture is a single undo step
  });

  it('DRAG_MOVE does not move a shape whose center is outside the frame', () => {
    const f = frame('f1', 0, 0, GRID * 4, GRID * 4);
    const outside = rect('out', GRID * 20, GRID * 20, GRID * 2, GRID * 2);
    let state = vimState({ shapes: [f, outside], connectors: [] });
    state = reduce(state, { type: 'DRAG_START', id: 'f1' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'f1', to: { x: GRID * 5, y: GRID * 5 } });
    const untouched = state.doc.shapes.find((s) => s.id === 'out')!;
    expect(untouched).toMatchObject({ x: GRID * 20, y: GRID * 20 });
  });

  it('keyboard MOVE mode (v + hjkl) carries along contained shapes on every step', () => {
    const f = frame('f1', 0, 0, GRID * 10, GRID * 10);
    const inner = rect('in', GRID * 2, GRID * 2, GRID * 2, GRID * 2);
    let state = vimState({ shapes: [f, inner], connectors: [] });
    state = { ...state, selectedIds: ['f1'] };
    state = key(state, 'v');
    expect(state.mode).toBe('move');
    state = key(state, 'l');
    let movedFrame = state.doc.shapes.find((s) => s.id === 'f1')!;
    let movedInner = state.doc.shapes.find((s) => s.id === 'in')!;
    expect(movedFrame.x).toBe(GRID);
    expect(movedInner.x).toBe(GRID * 2 + GRID);
    // a second step keeps carrying the same contents (membership stays fixed for the gesture)
    state = key(state, 'l');
    movedFrame = state.doc.shapes.find((s) => s.id === 'f1')!;
    movedInner = state.doc.shapes.find((s) => s.id === 'in')!;
    expect(movedFrame.x).toBe(GRID * 2);
    expect(movedInner.x).toBe(GRID * 2 + GRID * 2);
    state = key(state, 'Enter');
    expect(state.mode).toBe('normal');
  });

  it('plain (vim-off) arrow-key nudge carries along contained shapes', () => {
    const f = frame('f1', 0, 0, GRID * 10, GRID * 10);
    const inner = rect('in', GRID * 2, GRID * 2, GRID * 2, GRID * 2);
    let state = initialState({ shapes: [f, inner], connectors: [] }, false);
    state = { ...state, selectedIds: ['f1'] };
    state = reduce(state, { type: 'KEY', key: 'ArrowRight', ctrl: false });
    const movedFrame = state.doc.shapes.find((s) => s.id === 'f1')!;
    const movedInner = state.doc.shapes.find((s) => s.id === 'in')!;
    expect(movedFrame.x).toBe(GRID);
    expect(movedInner.x).toBe(GRID * 2 + GRID);
  });

  it('nested frames compose: moving the outer frame carries the inner frame and the inner frame\'s own contents', () => {
    const outer = frame('outer', 0, 0, GRID * 20, GRID * 20);
    const inner = frame('inner', GRID * 2, GRID * 2, GRID * 6, GRID * 6); // center inside outer
    const leaf = rect('leaf', GRID * 3, GRID * 3, GRID * 2, GRID * 2); // center inside inner (and outer)
    let state = vimState({ shapes: [outer, inner, leaf], connectors: [] });
    state = reduce(state, { type: 'DRAG_START', id: 'outer' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'outer', to: { x: GRID * 10, y: GRID * 10 } });
    const dx = GRID * 10;
    const at = (id: string) => state.doc.shapes.find((s) => s.id === id)!;
    expect(at('outer')).toMatchObject({ x: dx, y: dx });
    expect(at('inner')).toMatchObject({ x: GRID * 2 + dx, y: GRID * 2 + dx });
    expect(at('leaf')).toMatchObject({ x: GRID * 3 + dx, y: GRID * 3 + dx });
  });

  it('a frame with nothing inside moves by itself without error', () => {
    const f = frame('f1', 0, 0, GRID * 4, GRID * 4);
    let state = vimState({ shapes: [f], connectors: [] });
    state = reduce(state, { type: 'DRAG_START', id: 'f1' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'f1', to: { x: GRID * 3, y: GRID * 3 } });
    expect(state.doc.shapes[0]).toMatchObject({ x: GRID * 3, y: GRID * 3 });
  });
});

describe('Frame: delete leaves contents', () => {
  it('deleting a frame removes only the frame, never the shapes inside it', () => {
    const f: Shape = { id: 'f1', kind: 'frame', x: 0, y: 0, w: GRID * 10, h: GRID * 10, label: '' };
    const inner = rect('in', GRID * 2, GRID * 2, GRID * 2, GRID * 2);
    let state = vimState({ shapes: [f, inner], connectors: [] });
    state = reduce(state, { type: 'DELETE_IDS', ids: ['f1'] });
    expect(state.doc.shapes.map((s) => s.id)).toEqual(['in']);
  });
});

describe('Frame: SET_SHAPE_KIND conversion', () => {
  it('converting a flat-filled shape to frame keeps `filled` (frame interiors may now show a tint)', () => {
    const s: Shape = { ...rect('s1', 0, 0), filled: true };
    let state = vimState({ shapes: [s], connectors: [] });
    state = reduce(state, { type: 'SET_SHAPE_KIND', ids: ['s1'], kind: 'frame' });
    expect(state.doc.shapes[0].kind).toBe('frame');
    expect(state.doc.shapes[0].filled).toBe(true);
  });

  it('converting to a non-frame kind keeps `filled` as-is', () => {
    const s: Shape = { ...rect('s1', 0, 0), filled: true };
    let state = vimState({ shapes: [s], connectors: [] });
    state = reduce(state, { type: 'SET_SHAPE_KIND', ids: ['s1'], kind: 'ellipse' });
    expect(state.doc.shapes[0].kind).toBe('ellipse');
    expect(state.doc.shapes[0].filled).toBe(true);
  });
});

describe('Frame: SET_FILLED', () => {
  it('sets `filled` on a frame (tint is purely visual, never affects hit-testing)', () => {
    const f: Shape = { id: 'f1', kind: 'frame', x: 0, y: 0, w: GRID * 10, h: GRID * 10, label: '' };
    let state = vimState({ shapes: [f], connectors: [] });
    state = reduce(state, { type: 'SET_FILLED', ids: ['f1'], filled: true });
    expect(state.doc.shapes[0].filled).toBe(true);
  });
});

describe('DISTRIBUTE', () => {
  it('distributes 3+ selected shapes along the axis as one undo step', () => {
    const a = rect('a', 0, 0, 10, 10);
    const b = rect('b', 30, 0, 10, 10);
    const c = rect('c', 100, 0, 10, 10);
    let state = vimState({ shapes: [a, b, c], connectors: [] });
    state = reduce(state, { type: 'DISTRIBUTE', ids: ['a', 'b', 'c'], axis: 'h' });
    expect(state.doc.shapes.find((s) => s.id === 'a')).toMatchObject({ x: 0 });
    expect(state.doc.shapes.find((s) => s.id === 'b')).toMatchObject({ x: 50 });
    expect(state.doc.shapes.find((s) => s.id === 'c')).toMatchObject({ x: 100 });

    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes.find((s) => s.id === 'b')).toMatchObject({ x: 30 });

    state = reduce(state, { type: 'REDO' });
    expect(state.doc.shapes.find((s) => s.id === 'b')).toMatchObject({ x: 50 });
  });

  it('shows a status message and no-ops when fewer than 3 shapes are selected', () => {
    const a = rect('a', 0, 0, 10, 10);
    const b = rect('b', 30, 0, 10, 10);
    const state = vimState({ shapes: [a, b], connectors: [] });
    const next = reduce(state, { type: 'DISTRIBUTE', ids: ['a', 'b'], axis: 'h' });
    expect(next.msg).toBe('select 3+ items to distribute');
    expect(next.doc).toEqual(state.doc);
  });
});

describe('pen tool: SKETCH_END keeps the stroke as a freedraw shape', () => {
  /** Fresh state with the pen tool active and a stroke fed through SKETCH_START/POINT. */
  function penStroke(pts: Array<{ x: number; y: number }>): EditorState {
    let state = reduce(initialState(null, false), { type: 'SET_TOOL', tool: 'pen' });
    state = reduce(state, { type: 'SKETCH_START', p: pts[0] });
    for (const p of pts.slice(1)) state = reduce(state, { type: 'SKETCH_POINT', p });
    return reduce(state, { type: 'SKETCH_END' });
  }

  it('creates a selected freedraw shape with quantized points and no text edit', () => {
    const state = penStroke([
      { x: 0, y: 0 },
      { x: 50, y: 40 },
      { x: 100, y: 0 },
    ]);
    expect(state.doc.shapes).toHaveLength(1);
    const s = state.doc.shapes[0];
    expect(s.kind).toBe('freedraw');
    expect(s).toMatchObject({ x: 0, y: 0, w: 100, h: 40 });
    expect(s.points!.length).toBeGreaterThanOrEqual(6);
    expect(state.selectedIds).toEqual([s.id]);
    expect(state.mode).not.toBe('insert'); // unlike the sketch tool, no label edit
    expect(state.sketch).toBeNull();
  });

  it('is undoable as a single edit', () => {
    let state = penStroke([
      { x: 0, y: 0 },
      { x: 50, y: 40 },
      { x: 100, y: 0 },
    ]);
    expect(state.doc.shapes).toHaveLength(1);
    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes).toHaveLength(0);
    state = reduce(state, { type: 'REDO' });
    expect(state.doc.shapes).toHaveLength(1);
  });

  it('discards a stroke too small to keep', () => {
    const state = penStroke([
      { x: 0, y: 0 },
      { x: 3, y: 2 },
    ]);
    expect(state.doc.shapes).toHaveLength(0);
    expect(state.sketch).toBeNull();
  });

  it('leaves the sketch tool behavior unchanged (still classifies)', () => {
    let state = initialState(null, false); // anything but the pen classifies
    state = reduce(state, { type: 'SKETCH_START', p: { x: 0, y: 0 } });
    const pts = [];
    for (let i = 0; i <= 32; i++) {
      const a = (i / 32) * Math.PI * 2;
      pts.push({ x: 50 + 40 * Math.cos(a), y: 50 + 40 * Math.sin(a) });
    }
    for (const p of pts) state = reduce(state, { type: 'SKETCH_POINT', p });
    state = reduce(state, { type: 'SKETCH_END' });
    expect(state.doc.shapes).toHaveLength(1);
    expect(state.doc.shapes[0].kind).toBe('ellipse');
  });
});

describe('INSERT_TEMPLATE', () => {
  it('stamps a line-and-shape template as one new group, selected, centered on the cursor', () => {
    const state = initialState(null, false);
    const next = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'people-1' });
    expect(next.doc.shapes.length).toBeGreaterThan(0);
    expect(next.doc.connectors.length).toBeGreaterThan(0); // limbs are plain (line-art) connectors
    for (const c of next.doc.connectors) expect(c.arrowDirection).toBe('none'); // strokes, not arrows
    // every inserted shape/connector shares one fresh groupId, distinct from the template's own placeholder
    const gids = new Set([...next.doc.shapes.map((s) => s.groupId), ...next.doc.connectors.map((c) => c.groupId)]);
    expect(gids.size).toBe(1);
    expect([...gids][0]).not.toBe('g');
    // selection is exactly the inserted shapes + connectors
    const insertedIds = [...next.doc.shapes.map((s) => s.id), ...next.doc.connectors.map((c) => c.id)];
    expect(new Set(next.selectedIds)).toEqual(new Set(insertedIds));
    // roughly centered on the cursor (bbox center within a shape or two of it)
    const xs = [
      ...next.doc.shapes.flatMap((s) => [s.x, s.x + s.w]),
      ...next.doc.connectors.flatMap((c) => [c.from.x, c.to.x]),
    ];
    const ys = [
      ...next.doc.shapes.flatMap((s) => [s.y, s.y + s.h]),
      ...next.doc.connectors.flatMap((c) => [c.from.y, c.to.y]),
    ];
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    expect(Math.abs(cx - state.cursor.x)).toBeLessThan(1);
    expect(Math.abs(cy - state.cursor.y)).toBeLessThan(1);
  });

  it('is undoable as a single edit', () => {
    let state = initialState(null, false);
    state = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'people-1' });
    expect(state.doc.shapes.length).toBeGreaterThan(0);
    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes).toHaveLength(0);
    state = reduce(state, { type: 'REDO' });
    expect(state.doc.shapes.length).toBeGreaterThan(0);
  });

  it('inserting the same template twice produces two independently-grouped copies', () => {
    let state = initialState(null, false);
    state = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'nature-2' });
    const firstIds = new Set(state.doc.shapes.map((s) => s.id));
    state = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'nature-2' });
    const gids = new Set(state.doc.shapes.map((s) => s.groupId));
    expect(gids.size).toBe(2);
    // no id collisions between the two insertions
    const secondIds = state.doc.shapes.filter((s) => !firstIds.has(s.id));
    expect(secondIds.length).toBe(state.doc.shapes.length - firstIds.size);
  });

  it('centers on an explicit `at` point (drag-and-drop drop location) instead of the cursor', () => {
    const state = initialState(null, false);
    const dropPoint = { x: state.cursor.x + GRID * 25, y: state.cursor.y - GRID * 20 };
    const next = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'nature-2', at: dropPoint });
    const xs = next.doc.shapes.flatMap((s) => [s.x, s.x + s.w]);
    const ys = next.doc.shapes.flatMap((s) => [s.y, s.y + s.h]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    expect(Math.abs(cx - dropPoint.x)).toBeLessThan(1);
    expect(Math.abs(cy - dropPoint.y)).toBeLessThan(1);
  });

  it('is a no-op for an unknown template id', () => {
    const state = initialState(null, false);
    const next = reduce(state, { type: 'INSERT_TEMPLATE', templateId: 'does-not-exist' });
    expect(next).toBe(state);
  });
});

describe('INSERT_FRAMEWORK', () => {
  it('inserts the framework as an empty table, centered on the cursor', () => {
    const state = initialState(null, false);
    const next = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'proscons' });
    const shapes = next.doc.shapes;
    expect(shapes.filter((s) => s.kind === 'frame').map((s) => s.label)).toEqual(['Pros / Cons']);
    // headings and row names arrive written; the cells beside them are what you fill in
    expect(shapes.filter((s) => s.kind === 'text').map((s) => s.label)).toEqual(['観点', 'Pros', 'Cons']);
    // every cell is blank — the 観点 column included, since those are the user's own and a
    // suggestion there would only be something to delete
    const cells = shapes.filter((s) => s.kind === 'rect');
    expect(cells).toHaveLength(9);
    for (const cell of cells) expect(cell.label).toBe('');
    // it opens the title for typing straight away — a board is about something, and that is
    // the first thing to write — so the selection is the frame, not the whole board
    expect(next.mode).toBe('insert');
    expect(findShape(next.doc, next.editingId as string)?.kind).toBe('frame');
    expect(next.selectedIds).toEqual([next.editingId]);
    const xs = shapes.flatMap((s) => [s.x, s.x + s.w]);
    const ys = shapes.flatMap((s) => [s.y, s.y + s.h]);
    expect(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - state.cursor.x)).toBeLessThan(1);
    expect(Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - state.cursor.y)).toBeLessThan(1);
  });

  it('builds whichever framework is named', () => {
    const next = reduce(initialState(null, false), { type: 'INSERT_FRAMEWORK', frameworkId: 'priority' });
    expect(next.doc.shapes[0].label).toBe('緊急度 × 重要度');
    expect(next.doc.shapes.filter((s) => s.kind === 'text').map((s) => s.label)).toEqual([
      '重要度 ＼ 緊急度',
      '緊急',
      '緊急でない',
    ]);
  });

  it('centers on an explicit `at` point (the panel drag-and-drop drop location)', () => {
    const state = initialState(null, false);
    const at = { x: state.cursor.x + GRID * 30, y: state.cursor.y + GRID * 12 };
    const next = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'kpt', at });
    const xs = next.doc.shapes.flatMap((s) => [s.x, s.x + s.w]);
    const ys = next.doc.shapes.flatMap((s) => [s.y, s.y + s.h]);
    expect(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - at.x)).toBeLessThan(1);
    expect(Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - at.y)).toBeLessThan(1);
  });

  it('gives two insertions independent ids, and is undoable as a single edit', () => {
    let state = initialState(null, false);
    state = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'kpt' });
    const first = state.doc.shapes.length;
    state = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'kpt' });
    expect(new Set(state.doc.shapes.map((s) => s.id)).size).toBe(first * 2);
    state = reduce(state, { type: 'UNDO' });
    expect(state.doc.shapes).toHaveLength(first);
  });

  it('is a no-op for an unknown framework id', () => {
    const state = initialState(null, false);
    expect(reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'does-not-exist' })).toBe(state);
  });

  it('Tab fills the whole table in: title, headings, then each row left to right', () => {
    let state = reduce(initialState(null, false), { type: 'INSERT_FRAMEWORK', frameworkId: 'scope' });
    const typed: string[] = [];
    for (let i = 0; i < 20 && state.mode === 'insert'; i++) {
      typed.push(`書いた${i}`);
      state = reduce(state, { type: 'INSERT_NEXT', label: `書いた${i}` });
    }
    // title + 2 headings + 3 rows x 2 cells
    expect(typed).toHaveLength(9);
    const board = state.doc.shapes.find((s) => s.kind === 'frame') as { label: string };
    expect(board.label).toBe('書いた0');
    expect(state.doc.shapes.filter((s) => s.kind === 'text').map((s) => s.label)).toEqual(['書いた1', '書いた2']);
    // the six cells, in reading order
    expect(state.doc.shapes.filter((s) => s.kind === 'rect').map((s) => s.label)).toEqual([
      '書いた3', '書いた4', '書いた5', '書いた6', '書いた7', '書いた8',
    ]);
    // walking off the last cell ends the pass instead of looping back
    expect(state.mode).toBe('normal');
    expect(state.editingId).toBeNull();
  });

  it('keeps going when the committed item is a heading the user cleared', () => {
    // An emptied text shape is deleted on commit; the walk must not lose its place with it.
    let state = reduce(initialState(null, false), { type: 'INSERT_FRAMEWORK', frameworkId: 'kpt' });
    state = reduce(state, { type: 'INSERT_NEXT', label: '9月ふりかえり' }); // title -> 'Keep'
    const cleared = state.editingId as string;
    state = reduce(state, { type: 'INSERT_NEXT', label: '   ' }); // clears 'Keep' -> next heading
    expect(findShape(state.doc, cleared)).toBeUndefined();
    expect(state.mode).toBe('insert');
    expect(findShape(state.doc, state.editingId as string)?.label).toBe('Problem');
  });

  it('does not hang when a second board lands exactly on the first', () => {
    // Two frames with identical bounds own each other; Tab used to spin forever on that.
    let state = initialState(null, false);
    state = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'scope' });
    state = reduce(state, { type: 'INSERT_FRAMEWORK', frameworkId: 'scope' });
    state = reduce(state, { type: 'INSERT_NEXT', label: '2枚目' });
    expect(state.doc.shapes.filter((s) => s.kind === 'frame')).toHaveLength(2);
    expect(state.mode).toBe('insert');
  });

  it('Shift+Tab walks back to the previous cell', () => {
    let state = reduce(initialState(null, false), { type: 'INSERT_FRAMEWORK', frameworkId: 'kpt' });
    const title = state.editingId;
    state = reduce(state, { type: 'INSERT_NEXT', label: '9月ふりかえり' });
    const heading = state.editingId;
    expect(heading).not.toBe(title);
    state = reduce(state, { type: 'INSERT_NEXT', label: 'Keep', back: true });
    expect(state.editingId).toBe(title);
    expect(findShape(state.doc, heading as string)?.label).toBe('Keep');
  });
});

describe('tool shortcuts (vim off)', () => {
  const press = (state: ReturnType<typeof initialState>, key: string) =>
    reduce(state, { type: 'KEY', key, ctrl: false });

  it('picks a tool by its letter and by its digit', () => {
    let st = initialState(null, false);
    expect(st.tool).toBe('select');
    expect(press(st, 'r').tool).toBe('rect');
    expect(press(st, '4').tool).toBe('rect');
    expect(press(st, 'v').tool).toBe('select');
    expect(press(st, '0').tool).toBe('text');
    st = press(st, 'o');
    expect(st.tool).toBe('frame');
  });

  it('covers every tool, so no toolbar button is unreachable by key', () => {
    const st = initialState(null, false);
    for (const [tool, keys] of Object.entries(TOOL_KEYS)) {
      for (const key of keys) expect(press(st, key).tool).toBe(tool);
    }
  });

  it('leaves the arrow-key nudge alone', () => {
    const doc: Doc = {
      shapes: [{ id: 's1', kind: 'rect', x: 100, y: 100, w: 40, h: 40, label: '' }],
      connectors: [],
    };
    let st = { ...initialState(doc, false), selectedIds: ['s1'] };
    st = press(st, 'ArrowRight');
    expect(st.tool).toBe('select');
    expect(st.doc.shapes[0].x).toBeGreaterThan(100);
  });

  it('does not hijack the keys in vim mode, where they are the modal commands', () => {
    const st = initialState(null, true);
    const drawing = press(st, 'r');
    expect(drawing.tool).toBe('select'); // unchanged
    expect(drawing.mode).toBe('draw'); // vim's draw command still runs
  });
});

describe('connectTarget: the shape a gesture in flight would attach to', () => {
  const twoShapes: Doc = {
    shapes: [
      { id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' },
      { id: 's2', kind: 'rect', x: 400, y: 100, w: 120, h: 80, label: '' },
    ],
    connectors: [],
  };

  it('tracks the shape under the cursor while an arrow is dragged, and matches what gets connected', () => {
    let st = initialState(twoShapes, false);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 140 }, shapeId: 's1' });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 300, y: 140 } }); // empty canvas between them
    expect(st.connectTarget).toBe(null);
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 460, y: 140 } }); // over s2
    expect(st.connectTarget).toBe('s2');
    // The ring promised s2; the commit must deliver s2.
    st = reduce(st, { type: 'CLICK', p: { x: 460, y: 140 }, id: 's2' });
    expect(st.doc.connectors[0].to.shapeId).toBe('s2');
    expect(st.connectTarget).toBe(null);
  });

  it('points back at the arrow\'s own source when the cursor returns to it (a self-loop)', () => {
    let st = initialState(twoShapes, false);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 140 }, shapeId: 's1' });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 300, y: 140 } });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 210, y: 170 } });
    expect(st.connectTarget).toBe('s1');
  });

  it('follows a dragged endpoint on and off a shape, and clears when the drag ends', () => {
    const doc: Doc = {
      ...twoShapes,
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 160, y: 140 }, to: { x: 300, y: 300 }, label: '' }],
    };
    let st = initialState(doc, false);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    expect(st.connectTarget).toBe(null);
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 460, y: 140 } });
    expect(st.connectTarget).toBe('s2');
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 300, y: 300 } });
    expect(st.connectTarget).toBe(null);
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 460, y: 140 } });
    st = reduce(st, { type: 'DRAG_END' });
    expect(st.connectTarget).toBe(null);
  });

  it('connects to the shape the ring promised when the cursor sits just off its edge', () => {
    // s2's left edge is deliberately off-grid: a cursor one pixel outside it snaps to a grid
    // point *inside* the shape. The ring is drawn from the snapped cursor, so committing from
    // the raw click point used to hand back a free endpoint while the ring said 's2'.
    const offGrid: Doc = {
      shapes: [
        { id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' },
        { id: 's2', kind: 'rect', x: 410, y: 100, w: 120, h: 80, label: '' },
      ],
      connectors: [],
    };
    const p = { x: 409, y: 140 };
    expect(shapeAt(offGrid, p)).toBeUndefined();
    expect(shapeAt(offGrid, snapPt(p))?.id).toBe('s2');
    let st = initialState(offGrid, false);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 140 }, shapeId: 's1' });
    st = reduce(st, { type: 'MOUSE_CURSOR', p });
    expect(st.connectTarget).toBe('s2');
    st = reduce(st, { type: 'CLICK', p });
    expect(st.doc.connectors[0].to.shapeId).toBe('s2');
  });

  it('is cleared when the gesture is cancelled', () => {
    let st = initialState(twoShapes, true);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 140 }, shapeId: 's1' });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 460, y: 140 } });
    expect(st.connectTarget).toBe('s2');
    st = reduce(st, { type: 'CANCEL' });
    expect(st.connectTarget).toBe(null);
  });
});

describe('self-loop arrows', () => {
  const twoShapes: Doc = {
    shapes: [
      { id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' },
      { id: 's2', kind: 'rect', x: 400, y: 100, w: 120, h: 80, label: '' },
    ],
    connectors: [],
  };
  const norm = (v: number | undefined) => v !== undefined && v >= 0 && v <= 1;

  it('creates a self-loop when an arrow starts and ends on the same shape, with normalized anchors', () => {
    let st = initialState(twoShapes, true);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 90 }, shapeId: 's1' }); // start near top
    st = reduce(st, { type: 'CLICK', p: { x: 215, y: 140 }, id: 's1' }); // release near right edge
    const c = st.doc.connectors[0];
    expect(c.from.shapeId).toBe('s1');
    expect(c.to.shapeId).toBe('s1');
    // Both feet are stored as bbox-normalized anchors (0..1), not absolute centres.
    expect(norm(c.from.x) && norm(c.from.y) && norm(c.to.x) && norm(c.to.y)).toBe(true);
  });

  it('slides a self-loop foot along the border when its endpoint handle is dragged, staying a self-loop', () => {
    const doc: Doc = {
      ...twoShapes,
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 0.5, y: 0 }, to: { shapeId: 's1', x: 1, y: 0.5 }, label: '' }],
    };
    let st = initialState(doc, true);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 160, y: 175 } }); // toward bottom
    const c = st.doc.connectors[0];
    expect(c.from.shapeId).toBe('s1');
    expect(c.to.shapeId).toBe('s1');
    expect(c.to.y).toBeCloseTo(1, 5); // snapped to the bottom edge
    expect(norm(c.to.x) && norm(c.to.y)).toBe(true);
  });

  it('turns a normal arrow into a self-loop when an end is dragged onto the other end\'s shape', () => {
    const doc: Doc = {
      ...twoShapes,
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 160, y: 140 }, to: { shapeId: 's2', x: 460, y: 140 }, label: '' }],
    };
    let st = initialState(doc, true);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 210, y: 140 } }); // onto s1
    const c = st.doc.connectors[0];
    expect(c.from.shapeId).toBe('s1');
    expect(c.to.shapeId).toBe('s1');
    // The previously centre-bound `from` end is re-normalized so both ends agree.
    expect(norm(c.from.x) && norm(c.from.y) && norm(c.to.x) && norm(c.to.y)).toBe(true);
  });

  it('keeps sliding a self-loop foot when it is dragged outside the shape', () => {
    const doc: Doc = {
      ...twoShapes,
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 0.5, y: 0 }, to: { shapeId: 's1', x: 1, y: 0.5 }, label: '' }],
    };
    let st = initialState(doc, true);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    // 30px clear of s1's right edge — pulling a foot outward is how a loop is reshaped.
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 250, y: 110 } });
    const c = st.doc.connectors[0];
    expect(c.to.shapeId).toBe('s1');
    expect(norm(c.to.x) && norm(c.to.y)).toBe(true);
  });

  it('breaks a self-loop once a foot is dragged well clear of the shape', () => {
    const doc: Doc = {
      ...twoShapes,
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 0.5, y: 0 }, to: { shapeId: 's1', x: 1, y: 0.5 }, label: '' }],
    };
    let st = initialState(doc, true);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 320, y: 140 } });
    const c = st.doc.connectors[0];
    expect(c.to.shapeId).toBeUndefined();
    expect(c.to).toEqual({ x: 320, y: 140 });
  });
});

describe('connector endpoint drag', () => {
  const doc = (): Doc => ({
    shapes: [
      { id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' },
      { id: 's2', kind: 'rect', x: 400, y: 100, w: 120, h: 80, label: '' },
      { id: 's3', kind: 'rect', x: 250, y: 300, w: 120, h: 80, label: '' },
    ],
    connectors: [
      { id: 'c1', from: { shapeId: 's1', x: 160, y: 140 }, to: { shapeId: 's2', x: 460, y: 140 }, label: '' },
    ],
  });

  const drag = (points: Pt[], end: 'from' | 'to' = 'to') => {
    let st = initialState(doc(), true);
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end });
    for (const p of points) st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end, p });
    return st.doc.connectors[0];
  };

  it('drops a detached endpoint exactly on the cursor, not on the grid', () => {
    // Grid-snapping a handle the user is dragging directly would leave it visibly
    // lagging the pointer by up to half a grid step.
    expect(drag([{ x: 331, y: 247 }]).to).toEqual({ x: 331, y: 247 });
  });

  it('attaches to a shape whose outline the cursor only came close to', () => {
    // 5px left of s3's left edge: the endpoint handle is aimed at the outline, so a
    // strict inside-the-bbox test would leave the arrow floating unattached.
    expect(drag([{ x: 245, y: 340 }]).to.shapeId).toBe('s3');
  });

  it('does not detach from its shape on a hair of movement across the border', () => {
    expect(drag([{ x: 398, y: 140 }]).to.shapeId).toBe('s2');
  });

  it('restores the other end after the cursor sweeps over its shape and off again', () => {
    // Passing over s1 makes the connector a momentary self-loop, which re-anchors `from`;
    // carrying on past s1 has to put `from` back exactly as it was.
    const c = drag([{ x: 300, y: 140 }, { x: 160, y: 140 }, { x: 40, y: 140 }]);
    expect(c.from).toEqual({ shapeId: 's1', x: 160, y: 140 });
    expect(c.to).toEqual({ x: 40, y: 140 });
  });

  it('pins to the edge when dropped on it, and stays floating when dropped inside', () => {
    // s2 spans x 400..520, y 100..180. Dropping on its left edge a third of the way down
    // fixes the attachment exactly there; dropping into the middle leaves it floating.
    const pinned = drag([{ x: 402, y: 115 }]);
    expect(pinned.to.anchor).toEqual({ x: 0, y: 0.1875 });
    expect(drag([{ x: 460, y: 140 }]).to.anchor).toBeUndefined();
  });

  it('touches a pinned edge point exactly, and aims the other end at it', () => {
    const st = initialState(doc(), true);
    let s = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    s = reduce(s, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 402, y: 115 } });
    const path = connectorPath(s.doc, s.doc.connectors[0]);
    expect(path[path.length - 1]).toEqual({ x: 400, y: 115 });
    // The still-floating `from` end slides up its border to face the pin rather than
    // staying on the old centre-to-centre line (which left it at y = 140).
    expect(path[0].y).toBeLessThan(140);
  });

  it('carries a pinned edge point through moves and resizes of its shape', () => {
    let s = reduce(initialState(doc(), true), { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    s = reduce(s, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 402, y: 115 } });
    s = reduce(s, { type: 'DRAG_END' });
    s = reduce(s, { type: 'DRAG_START', id: 's2' });
    s = reduce(s, { type: 'DRAG_MOVE', id: 's2', to: { x: 400, y: 300 } });
    s = reduce(s, { type: 'DRAG_END' });
    const moved = connectorPath(s.doc, s.doc.connectors[0]);
    expect(moved[moved.length - 1]).toEqual({ x: 400, y: 315 }); // 300 + 0.1875 * 80
    s = reduce(s, { type: 'DRAG_START', id: 's2' });
    s = reduce(s, { type: 'DRAG_RESIZE', w: 240, h: 160, anchor: { x: 400, y: 300 } });
    s = reduce(s, { type: 'DRAG_END' });
    const resized = connectorPath(s.doc, s.doc.connectors[0]);
    expect(resized[resized.length - 1]).toEqual({ x: 400, y: 330 }); // 300 + 0.1875 * 160
  });

  it('keeps a broken self-loop attached where its foot was', () => {
    const looped: Doc = {
      ...doc(),
      connectors: [{ id: 'c1', from: { shapeId: 's1', x: 0.5, y: 1 }, to: { shapeId: 's1', x: 1, y: 0.5 }, label: '' }],
    };
    let s = reduce(initialState(looped, true), { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    s = reduce(s, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 460, y: 140 } }); // onto s2
    const c = s.doc.connectors[0];
    expect(c.to.shapeId).toBe('s2');
    // `from` was the loop's bottom foot; it stays pinned to the bottom edge rather than
    // reverting to a centre-aimed attachment.
    expect(c.from.anchor).toEqual({ x: 0.5, y: 1 });
    expect(connectorPath(s.doc, c)[0]).toEqual({ x: 160, y: 180 });
  });

  it('drags a bend point to the cursor, but still snaps one added by click', () => {
    const doc: Doc = {
      shapes: [{ id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' }],
      connectors: [{ id: 'c1', from: { x: 100, y: 100 }, to: { x: 400, y: 400 }, label: '' }],
    };
    let st = initialState(doc, true);
    st = reduce(st, { type: 'ADD_WAYPOINT', id: 'c1', p: { x: 251, y: 249 } });
    expect(st.doc.connectors[0].waypoints).toEqual([{ x: 256, y: 256 }]); // snapped to GRID
    st = reduce(st, { type: 'WAYPOINT_DRAG_START', id: 'c1', index: 0 });
    st = reduce(st, { type: 'WAYPOINT_DRAG_MOVE', id: 'c1', index: 0, p: { x: 331, y: 247 } });
    expect(st.doc.connectors[0].waypoints).toEqual([{ x: 331, y: 247 }]);
  });
});

describe('INSERT_SHAPE_AT: context-menu insert on empty canvas', () => {
  const empty: Doc = { shapes: [], connectors: [] };

  it('places a default-sized shape centered on the clicked point, snapped to the grid', () => {
    const st = reduce(initialState(empty, false), {
      type: 'INSERT_SHAPE_AT',
      kind: 'rect',
      p: { x: 405, y: 301 },
    });
    const s = st.doc.shapes[0];
    // 405/301 snap to 400/304, then the shape is centered on that point.
    expect({ x: s.x, y: s.y, w: s.w, h: s.h }).toEqual({
      x: 400 - GRID * 5,
      y: 304 - GRID * 3,
      w: GRID * 10,
      h: GRID * 6,
    });
    expect(s.kind).toBe('rect');
    expect(st.selectedIds).toEqual([s.id]);
  });

  it('gives a triangle a default direction, like the draw flow does', () => {
    const st = reduce(initialState(empty, false), {
      type: 'INSERT_SHAPE_AT',
      kind: 'triangle',
      p: { x: 200, y: 200 },
    });
    expect(st.doc.shapes[0].direction).toBe('up');
  });

  it('drops into text entry in plain mode, but stays in normal mode under vim', () => {
    const plain = reduce(initialState(empty, false), {
      type: 'INSERT_SHAPE_AT',
      kind: 'ellipse',
      p: { x: 200, y: 200 },
    });
    expect(plain.mode).toBe('insert');
    expect(plain.editingId).toBe(plain.doc.shapes[0].id);
    expect(plain.editingIsNew).toBe(true);

    const vim = reduce(initialState(empty, true), {
      type: 'INSERT_SHAPE_AT',
      kind: 'ellipse',
      p: { x: 200, y: 200 },
    });
    expect(vim.mode).toBe('normal');
    expect(vim.editingId).toBeNull();
    // Recorded as a repeatable edit, so `.` stamps another one at the cursor.
    expect(vim.lastEdit).toEqual({ kind: 'draw', shapeKind: 'ellipse', w: GRID * 10, h: GRID * 6 });
  });

  it('ignores the vim cursor: two inserts at different points land where each was clicked', () => {
    let st = reduce(initialState(empty, true), { type: 'INSERT_SHAPE_AT', kind: 'rect', p: { x: 0, y: 0 } });
    st = reduce(st, { type: 'INSERT_SHAPE_AT', kind: 'rect', p: { x: GRID * 40, y: GRID * 40 } });
    expect(st.doc.shapes.map((s) => s.x)).toEqual([-GRID * 5, GRID * 35]);
  });
});

describe('DBL_CLICK / TEXT_AT: where a new text box lands', () => {
  const empty: Doc = { shapes: [], connectors: [] };

  it('centers the box on the clicked point, snapped to the grid', () => {
    const st = reduce(initialState(empty, false), { type: 'DBL_CLICK', p: { x: 405, y: 301 } });
    const s = st.doc.shapes[0];
    // 405/301 snap to 400/304, and that point is the box's center — not its corner, so the
    // caret comes up under the pointer instead of down and to the right of it.
    expect(s.kind).toBe('text');
    expect({ x: s.x + s.w / 2, y: s.y + s.h / 2 }).toEqual({ x: 400, y: 304 });
    expect(st.mode).toBe('insert');
    expect(st.editingId).toBe(s.id);
  });

  it('centers a context-menu insert the same way', () => {
    const st = reduce(initialState(empty, false), { type: 'TEXT_AT', p: { x: GRID * 10, y: GRID * 6 } });
    const s = st.doc.shapes[0];
    expect({ x: s.x + s.w / 2, y: s.y + s.h / 2 }).toEqual({ x: GRID * 10, y: GRID * 6 });
  });
});

describe('OPTIMIZE_IMAGES', () => {
  const image = (id: string, src: string): Shape => ({
    id,
    kind: 'image',
    x: 0,
    y: 0,
    w: GRID * 4,
    h: GRID * 4,
    label: '',
    src,
  });

  const doc = (): Doc => ({
    shapes: [image('a', 'data:image/png;base64,AAA'), image('b', 'data:image/png;base64,BBB'), rect('r', 0, 0)],
    connectors: [],
  });

  it('swaps in the re-encoded sources it was given, leaving everything else alone', () => {
    const before = doc();
    const st = reduce(initialState(before, true), {
      type: 'OPTIMIZE_IMAGES',
      srcById: { a: 'data:image/webp;base64,SMALL' },
      msg: 'done',
    });
    expect(st.doc.shapes[0].src).toBe('data:image/webp;base64,SMALL');
    expect(st.doc.shapes[1].src).toBe(before.shapes[1].src);
    expect(st.doc.shapes[2]).toEqual(before.shapes[2]);
    expect(st.msg).toBe('done');
  });

  it('lands as one undo step, so a lossy re-encode can be reverted', () => {
    const before = doc();
    const st = reduce(initialState(before, true), {
      type: 'OPTIMIZE_IMAGES',
      srcById: { a: 'x', b: 'y' },
      msg: 'done',
    });
    const undone = reduce(st, { type: 'KEY', key: 'u', ctrl: false, shift: false });
    expect(undone.doc.shapes.map((s) => s.src)).toEqual(before.shapes.map((s) => s.src));
  });

  it('ignores ids that are no longer in the doc (deleted while re-encoding)', () => {
    const before = doc();
    const st = reduce(initialState(before, true), {
      type: 'OPTIMIZE_IMAGES',
      srcById: { gone: 'x' },
      msg: 'done',
    });
    expect(st.doc.shapes).toEqual(before.shapes);
  });
});

describe('SET_TEXT_ALIGN', () => {
  it('sets a shape alignment and stores center as the backwards-compatible default', () => {
    let state = vimState({ shapes: [rect('s1', 0, 0)], connectors: [] });
    state = reduce(state, { type: 'SET_TEXT_ALIGN', ids: ['s1'], textAlign: 'right' });
    expect(state.doc.shapes[0].textAlign).toBe('right');
    state = reduce(state, { type: 'SET_TEXT_ALIGN', ids: ['s1'], textAlign: 'center' });
    expect(state.doc.shapes[0].textAlign).toBeUndefined();
  });

  it('applies to shapes only when a mixed selection includes connectors', () => {
    const connector: Connector = { id: 'c1', from: { x: 0, y: 0 }, to: { x: 100, y: 100 }, label: '' };
    let state = vimState({ shapes: [rect('s1', 0, 0)], connectors: [connector] });
    state = reduce(state, { type: 'SET_TEXT_ALIGN', ids: ['s1', 'c1'], textAlign: 'left' });
    expect(state.doc.shapes[0].textAlign).toBe('left');
    expect(state.doc.connectors[0]).toEqual(connector);
  });
});

/* ------------------------------------------------------------------------------------
 * Collaboration: the reducer half of the sync loop (the engine's own half is covered in
 * collab/sync.test.ts). Everything here guards one failure mode — a local live-preview
 * session (`state.base`) outliving the doc it was snapshotted from. Since every diff sent
 * to the room is taken from `state.doc`, a doc rebuilt from a stale snapshot is not a
 * local display glitch: it goes out as a delete of the other peers' work.
 * ---------------------------------------------------------------------------------- */

/** Mouse-mode state — the flows below (click-to-create, drag, resize) are the mouse ones. */
const mouseState = (doc: Doc): EditorState => initialState(doc, false);

const ids = (doc: Doc): string[] => doc.shapes.map((s) => s.id).sort();

/** The room's document, as a joiner receives it in the snapshot. */
const roomDoc = (): Doc => ({ shapes: [rect('host1', 0, 0), rect('host2', GRID * 10, 0)], connectors: [] });

/** The joiner's own document from before the join (their autosave). */
const preJoinDoc = (): Doc => ({ shapes: [rect('mine', GRID * 30, GRID * 30)], connectors: [] });

const join = (state: EditorState, doc: Doc): EditorState =>
  reduce(state, { type: 'COLLAB_DOC', doc, msg: 'loaded diagram from room' });

describe('COLLAB_DOC: adopting the room document', () => {
  it('replaces the doc and wipes undo/redo, so no pre-join state is reachable by u', () => {
    const room = roomDoc();
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID, y: GRID } });
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'before joining' });
    expect(state.undo.length).toBeGreaterThan(0);
    state = join(state, room);
    expect(state.doc).toBe(room);
    expect(state.undo).toEqual([]);
    expect(state.redo).toEqual([]);
    expect(reduce(state, { type: 'UNDO' }).doc).toBe(room);
  });

  it('drops an insert session in flight, base included', () => {
    let state = mouseState(preJoinDoc());
    // Clicking out a shape opens a text-edit session that lasts as long as the typing does —
    // by far the likeliest thing to be in flight while a joiner waits for the snapshot.
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID, y: GRID } });
    expect(state.base).not.toBeNull();
    expect(state.mode).toBe('insert');
    state = join(state, roomDoc());
    expect(state.base).toBeNull();
    expect(state.mode).toBe('normal');
    expect(state.editingId).toBeNull();
    expect(state.editingIsNew).toBe(false);
    expect(state.editingBox).toBeNull();
    expect(state.selectedIds).toEqual([]);
    expect(state.activeId).toBeNull();
  });

  it('committing that insert session afterwards keeps the room document', () => {
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID, y: GRID } });
    state = join(state, roomDoc());
    // The overlay commits on Enter/Esc/blur — and its shape is gone from the room's doc, so
    // commitInsert takes its cancel path. That must not restore the pre-join snapshot.
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'typed while joining' });
    expect(ids(state.doc)).toEqual(['host1', 'host2']);
    expect(state.undo).toEqual([]);
  });

  it('drops a drag in flight, so a late mouse move cannot rebuild the pre-join doc', () => {
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 32, y: GRID * 30 } });
    state = join(state, roomDoc());
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 34, y: GRID * 30 } });
    expect(ids(state.doc)).toEqual(['host1', 'host2']);
    state = reduce(state, { type: 'DRAG_END' });
    expect(ids(state.doc)).toEqual(['host1', 'host2']);
    expect(state.undo).toEqual([]);
  });

  it('drops a resize in flight', () => {
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    const anchor = { x: GRID * 30, y: GRID * 30 };
    state = reduce(state, { type: 'DRAG_RESIZE', w: GRID * 8, h: GRID * 8, anchor });
    state = join(state, roomDoc());
    expect(state.base).toBeNull();
    state = reduce(state, { type: 'DRAG_RESIZE', w: GRID * 10, h: GRID * 10, anchor });
    expect(ids(state.doc)).toEqual(['host1', 'host2']);
  });

  it('drops a sketch and a marquee in flight', () => {
    let sketching = mouseState(preJoinDoc());
    sketching = reduce(sketching, { type: 'SKETCH_START', p: { x: GRID, y: GRID } });
    sketching = reduce(sketching, { type: 'SKETCH_POINT', p: { x: GRID * 3, y: GRID * 3 } });
    expect(sketching.sketch).not.toBeNull();
    expect(join(sketching, roomDoc()).sketch).toBeNull();

    let marqueeing = mouseState(preJoinDoc());
    marqueeing = reduce(marqueeing, { type: 'MARQUEE_START', p: { x: 0, y: 0 } });
    marqueeing = reduce(marqueeing, { type: 'MARQUEE_MOVE', p: { x: GRID * 40, y: GRID * 40 } });
    expect(marqueeing.marquee).not.toBeNull();
    expect(join(marqueeing, roomDoc()).marquee).toBeNull();
  });

  it('keeps a command line or a search prompt open — neither one is bound to the doc', () => {
    const room = roomDoc();
    let cmd = reduce(mouseState(preJoinDoc()), { type: 'CMD_OPEN' });
    cmd = reduce(cmd, { type: 'CMD_SET', text: 'w diagram' });
    cmd = join(cmd, room);
    expect(cmd.mode).toBe('command');
    expect(cmd.cmd).toBe('w diagram');

    let search = reduce(mouseState(preJoinDoc()), { type: 'SEARCH_OPEN' });
    search = reduce(search, { type: 'SEARCH_SET', text: 'host' });
    search = join(search, room);
    expect(search.mode).toBe('search');
    expect(search.search).toBe('host');
  });

  it('drops a hint jump and a context menu opened over the doc that just went away', () => {
    const hinting = key(vimState(preJoinDoc()), 'f');
    expect(hinting.hint).not.toBeNull();
    expect(join(hinting, roomDoc()).hint).toBeNull();

    const menued = reduce(mouseState(preJoinDoc()), {
      type: 'CONTEXT_MENU_OPEN',
      screen: { x: 1, y: 1 },
      world: { x: GRID * 30, y: GRID * 30 },
      id: 'mine',
    });
    expect(menued.contextMenu).not.toBeNull();
    expect(join(menued, roomDoc()).contextMenu).toBeNull();
  });
});

describe('COLLAB_OPS: a peer edit landing during a local session', () => {
  const theirs = rect('theirs', GRID * 20, 0);
  const localDoc = (): Doc => ({ shapes: [rect('mine', 0, 0), rect('other', GRID * 5, 0)], connectors: [] });
  const remoteAdd = { shapes: [theirs], connectors: [], deletes: [] };

  it('leaves base null when no session is open', () => {
    const state = reduce(mouseState(localDoc()), { type: 'COLLAB_OPS', ops: remoteAdd });
    expect(state.base).toBeNull();
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
  });

  it('is not rolled back by the next mouse move of a drag', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 2, y: 0 } });
    state = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 4, y: 0 } });
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
    expect(state.doc.shapes.find((s) => s.id === 'mine')!.x).toBe(GRID * 4);
  });

  it('a peer delete is not resurrected by the next mouse move of a drag', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 2, y: 0 } });
    state = reduce(state, { type: 'COLLAB_OPS', ops: { shapes: [], connectors: [], deletes: ['other'] } });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 4, y: 0 } });
    expect(ids(state.doc)).toEqual(['mine']);
  });

  it('survives the undo of the session it landed in', () => {
    let state = mouseState(localDoc());
    // Sidebar X/Y typing: one live-preview session, coalesced into a single undo step.
    state = reduce(state, { type: 'SET_POSITION', id: 'mine', x: GRID * 2, y: 0 });
    state = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    state = reduce(state, { type: 'SET_POSITION', id: 'mine', x: GRID * 4, y: 0 });
    state = reduce(state, { type: 'EDIT_COMMIT' });
    state = reduce(state, { type: 'UNDO' });
    // My move is undone; their shape is not.
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
    expect(state.doc.shapes.find((s) => s.id === 'mine')!.x).toBe(0);
  });

  it('survives the undo of a local edit made before it arrived', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'SET_POSITION', id: 'mine', x: GRID * 2, y: 0 });
    state = reduce(state, { type: 'EDIT_COMMIT' }); // one undo step, taken before the peer's edit
    state = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    state = reduce(state, { type: 'UNDO' });
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
    expect(state.doc.shapes.find((s) => s.id === 'mine')!.x).toBe(0);
    // …and redoing puts my edit back without dropping theirs a second time.
    state = reduce(state, { type: 'REDO' });
    expect(ids(state.doc)).toEqual(['mine', 'other', 'theirs']);
    expect(state.doc.shapes.find((s) => s.id === 'mine')!.x).toBe(GRID * 2);
  });

  it('a peer delete stays deleted across undo and redo', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'SET_POSITION', id: 'mine', x: GRID * 2, y: 0 });
    state = reduce(state, { type: 'EDIT_COMMIT' });
    state = reduce(state, { type: 'COLLAB_OPS', ops: { shapes: [], connectors: [], deletes: ['other'] } });
    expect(ids(reduce(state, { type: 'UNDO' }).doc)).toEqual(['mine']);
    expect(ids(reduce(reduce(state, { type: 'UNDO' }), { type: 'REDO' }).doc)).toEqual(['mine']);
  });

  it('drops a context menu aimed at an item a peer deleted, and keeps one that survives', () => {
    let state = mouseState(localDoc());
    const openMenu = (id: string): EditorState =>
      reduce(state, { type: 'CONTEXT_MENU_OPEN', screen: { x: 1, y: 1 }, world: { x: 0, y: 0 }, id });
    const del = { shapes: [], connectors: [], deletes: ['other'] };
    expect(reduce(openMenu('other'), { type: 'COLLAB_OPS', ops: del }).contextMenu).toBeNull();
    expect(reduce(openMenu('mine'), { type: 'COLLAB_OPS', ops: del }).contextMenu).not.toBeNull();
    // A menu opened on empty canvas (no id) is about the canvas, not an item: it stays.
    state = reduce(state, { type: 'CONTEXT_MENU_OPEN', screen: { x: 1, y: 1 }, world: { x: 0, y: 0 } });
    expect(reduce(state, { type: 'COLLAB_OPS', ops: del }).contextMenu).not.toBeNull();
  });

  it('drops hint badges for items a peer deleted', () => {
    let state = key(vimState(localDoc()), 'f');
    expect(state.hint!.entries.map((e) => e.id).sort()).toEqual(['mine', 'other']);
    state = reduce(state, { type: 'COLLAB_OPS', ops: { shapes: [], connectors: [], deletes: ['other'] } });
    expect(state.mode).toBe('hint');
    expect(state.hint!.entries.map((e) => e.id)).toEqual(['mine']);
  });

  it('leaves hint mode when the peer deletes every hinted shape', () => {
    let state = key(vimState(localDoc()), 'f');
    state = reduce(state, { type: 'COLLAB_OPS', ops: { shapes: [], connectors: [], deletes: ['mine', 'other'] } });
    expect(state.hint).toBeNull();
    expect(state.mode).toBe('normal');
  });

  it('leaves an untouched hint alone, identity included', () => {
    const state = key(vimState(localDoc()), 'f');
    const next = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    expect(next.hint).toBe(state.hint);
    expect(next.mode).toBe('hint');
  });

  it('does not turn an untouched session into an empty undo step', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    state = reduce(state, { type: 'DRAG_END' });
    expect(state.undo).toEqual([]);
  });

  it('still leaves one undo step when the session did change something', () => {
    let state = mouseState(localDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'COLLAB_OPS', ops: remoteAdd });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 4, y: 0 } });
    state = reduce(state, { type: 'DRAG_END' });
    expect(state.undo).toHaveLength(1);
  });

  it('pushes no undo step of its own', () => {
    const state = reduce(mouseState(localDoc()), { type: 'COLLAB_OPS', ops: remoteAdd });
    expect(state.undo).toEqual([]);
  });
});

/* The end-to-end shape of the bug: the damage isn't that the local canvas looks wrong for a
 * moment, it's that the next diff turns the wrong canvas into ops that delete the room's
 * document on every peer. These drive the reducer and a real SyncEngine together and assert
 * on what would actually go out on the wire. */
describe('collab: what a joiner broadcasts right after joining', () => {
  const snapshotOf = (doc: Doc, peer: string, clock: number) => ({
    doc,
    clock,
    versions: Object.fromEntries(doc.shapes.map((s) => [s.id, { clock, peer }])),
  });

  it('a text-edit session in flight when the snapshot lands broadcasts nothing', () => {
    const engine = new SyncEngine('joiner', preJoinDoc());
    let state = mouseState(preJoinDoc());
    // Waiting for the snapshot, the joiner clicks out a shape and starts typing…
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID, y: GRID } });
    // …the room's document lands mid-typing…
    state = join(state, engine.loadSnapshot(snapshotOf(roomDoc(), 'host', 7)));
    // …and the overlay commits on the next Enter/Esc/blur.
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'hello' });
    expect(ids(state.doc)).toEqual(['host1', 'host2']);
    expect(engine.diffLocal(state.doc)).toBeNull();
  });

  it('a drag in flight when the snapshot lands broadcasts nothing', () => {
    const engine = new SyncEngine('joiner', preJoinDoc());
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 32, y: GRID * 30 } });
    state = join(state, engine.loadSnapshot(snapshotOf(roomDoc(), 'host', 7)));
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 34, y: GRID * 30 } });
    state = reduce(state, { type: 'DRAG_END' });
    expect(engine.diffLocal(state.doc)).toBeNull();
  });

  it('the first edit after joining goes out as an edit, never as a delete of the room', () => {
    const room = roomDoc();
    const engine = new SyncEngine('joiner', preJoinDoc());
    let state = mouseState(preJoinDoc());
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID, y: GRID } });
    state = join(state, engine.loadSnapshot(snapshotOf(room, 'host', 7)));
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'typed while joining' });
    // Now a real edit, made on the room's document.
    state = reduce(state, { type: 'DBL_CLICK', p: { x: GRID * 4, y: GRID * 4 } });
    const added = state.editingId!;
    state = reduce(state, { type: 'INSERT_COMMIT', label: 'added by the joiner' });
    const ops = engine.diffLocal(state.doc)!;
    expect(ops.deletes).toEqual([]);
    expect(ops.shapes.map((s) => s.id)).toEqual([added]);
    // And the host, applying that batch, keeps its own document.
    const host = new SyncEngine('host', room);
    const applied = host.filterRemote(JSON.parse(JSON.stringify(ops)) as SyncOps)!;
    expect(ids(applyOps(room, applied))).toEqual([added, 'host1', 'host2'].sort());
  });

  it('an undo taken after a peer edit does not broadcast a delete of it', () => {
    const start: Doc = { shapes: [rect('mine', 0, 0)], connectors: [] };
    const engine = new SyncEngine('me', start);
    let state = mouseState(start);
    // A local edit, committed to the undo stack before the peer's edit arrives.
    state = reduce(state, { type: 'SET_POSITION', id: 'mine', x: GRID * 2, y: 0 });
    state = reduce(state, { type: 'EDIT_COMMIT' });
    engine.diffLocal(state.doc);
    const incoming: SyncOps = {
      clock: 5,
      peer: 'peer',
      shapes: [rect('theirs', GRID * 20, 0)],
      connectors: [],
      deletes: [],
    };
    state = reduce(state, { type: 'COLLAB_OPS', ops: engine.filterRemote(incoming)! });
    state = reduce(state, { type: 'UNDO' });
    const ops = engine.diffLocal(state.doc)!;
    expect(ops.deletes).toEqual([]);
    expect(ops.shapes.map((s) => s.id)).toEqual(['mine']);
  });

  it('a peer edit received mid-drag is not broadcast back as a delete', () => {
    const start: Doc = { shapes: [rect('mine', 0, 0)], connectors: [] };
    const engine = new SyncEngine('me', start);
    let state = mouseState(start);
    state = reduce(state, { type: 'DRAG_START', id: 'mine' });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 2, y: 0 } });
    const incoming: SyncOps = {
      clock: 1,
      peer: 'peer',
      shapes: [rect('theirs', GRID * 20, 0)],
      connectors: [],
      deletes: [],
    };
    state = reduce(state, { type: 'COLLAB_OPS', ops: engine.filterRemote(incoming)! });
    state = reduce(state, { type: 'DRAG_MOVE', id: 'mine', to: { x: GRID * 4, y: 0 } });
    state = reduce(state, { type: 'DRAG_END' });
    const ops = engine.diffLocal(state.doc)!;
    expect(ops.deletes).toEqual([]);
    expect(ops.shapes.map((s) => s.id)).toEqual(['mine']);
  });
});

describe('free placement (Alt) and frames as arrow targets', () => {
  const doc: Doc = {
    shapes: [
      { id: 'f', kind: 'frame', x: 0, y: 0, w: 400, h: 300, label: 'zone' },
      { id: 's1', kind: 'rect', x: 100, y: 100, w: 120, h: 80, label: '' },
    ],
    connectors: [],
  };

  it("doesn't bind an arrow end to a frame's border, only to its label", () => {
    let st = initialState(doc, false);
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 160, y: 140 }, shapeId: 's1' });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 400, y: 160 } }); // on the frame's right border
    expect(st.connectTarget).toBe(null);
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 32, y: 16 } }); // on its label
    expect(st.connectTarget).toBe('f');
  });

  it('with Alt, an arrow end lands loose and off-grid even over a shape', () => {
    let st = initialState(doc, false);
    st = reduce(st, { type: 'SET_FREE', free: true });
    st = reduce(st, { type: 'START_ARROW_AT', p: { x: 300, y: 250 } });
    st = reduce(st, { type: 'MOUSE_CURSOR', p: { x: 150, y: 141 } });
    expect(st.connectTarget).toBe(null);
    st = reduce(st, { type: 'CLICK', p: { x: 150, y: 141 } });
    const c = st.doc.connectors[0];
    expect(c.to).toEqual({ x: 150, y: 141 });
    expect(c.from).toEqual({ x: 300, y: 250 });
  });

  it('with Alt, a dragged endpoint stays loose over a shape', () => {
    const d: Doc = { ...doc, connectors: [{ id: 'c1', from: { x: 300, y: 250 }, to: { x: 350, y: 260 }, label: '' }] };
    let st = initialState(d, false);
    st = reduce(st, { type: 'SET_FREE', free: true });
    st = reduce(st, { type: 'ENDPOINT_DRAG_START', id: 'c1', end: 'to' });
    st = reduce(st, { type: 'ENDPOINT_DRAG_MOVE', id: 'c1', end: 'to', p: { x: 150, y: 140 } });
    expect(st.doc.connectors[0].to.shapeId).toBeUndefined();
    expect(st.connectTarget).toBe(null);
  });
});

/* ---- pointer model: what a gesture does depends on what it's on, not on the active tool ---- */

const plain = (doc: Doc, selectedIds: string[] = []): EditorState => ({ ...initialState(doc, false), selectedIds });
const conn = (id: string, from: Connector['from'], to: Connector['to'], extra: Partial<Connector> = {}): Connector => ({
  id,
  from,
  to,
  label: '',
  ...extra,
});
const at = (shapeId: string) => ({ shapeId, x: 0, y: 0 });

describe('copies', () => {
  const pair = [rect('a', 0, 0), rect('b', GRID * 20, 0)];

  it('puts a duplicated group in a group of its own', () => {
    let st = reduce(plain({ shapes: pair, connectors: [] }, ['a', 'b']), { type: 'GROUP' });
    const original = st.doc.shapes[0].groupId;
    st = reduce(st, { type: 'DUPLICATE' });
    const gids = st.doc.shapes.map((s) => s.groupId);
    expect(gids.slice(0, 2)).toEqual([original, original]);
    expect(gids[2]).toBe(gids[3]);
    expect(gids[2]).toBeTruthy();
    expect(gids[2]).not.toBe(original);
  });

  it('keeps pinned ends, bends and self-loops intact, shifted with the copy', () => {
    const doc: Doc = {
      shapes: pair,
      connectors: [
        conn('c', { ...at('a'), anchor: { x: 1, y: 0.1 } }, at('b'), { waypoints: [{ x: 100, y: 200 }] }),
        conn('l', { shapeId: 'a', x: 0.5, y: 0 }, { shapeId: 'a', x: 1, y: 0.5 }),
      ],
    };
    const st = reduce(plain(doc, ['a', 'b', 'c', 'l']), { type: 'DUPLICATE' });
    for (const [i, orig] of doc.connectors.entries()) {
      const shifted = connectorPath(doc, orig).map((p) => ({ x: p.x + GRID * 2, y: p.y + GRID * 2 }));
      const copy = connectorPath(st.doc, st.doc.connectors[i + 2]);
      expect(copy).toHaveLength(shifted.length);
      copy.forEach((p, k) => {
        expect(p.x).toBeCloseTo(shifted[k].x);
        expect(p.y).toBeCloseTo(shifted[k].y);
      });
    }
  });

  it('brings a frame its contents', () => {
    const doc: Doc = { shapes: [frame('F', 0, 0, GRID * 20, GRID * 20), rect('in', GRID * 2, GRID * 2)], connectors: [] };
    const st = reduce(plain(doc, ['F']), { type: 'DUPLICATE' });
    expect(st.doc.shapes.map((s) => s.kind)).toEqual(['frame', 'rect', 'frame', 'rect']);
  });

  it('does not stack repeated pastes on top of each other', () => {
    let st = reduce(plain({ shapes: [pair[0]], connectors: [] }, ['a']), { type: 'COPY' });
    const clip = st.clipboard!;
    st = reduce(st, { type: 'PASTE_CLIP', clip });
    st = reduce(st, { type: 'PASTE_CLIP', clip });
    expect(new Set(st.doc.shapes.map((s) => s.x)).size).toBe(3);
  });

  it('pastes into view when what was copied has been scrolled away', () => {
    let st = reduce(plain({ shapes: [pair[0]], connectors: [] }, ['a']), { type: 'COPY' });
    st = reduce(st, { type: 'PASTE_CLIP', clip: st.clipboard!, view: { x: 5000, y: 5000, w: 800, h: 600 } });
    const p = st.doc.shapes[1];
    expect(p.x).toBeGreaterThan(5000);
    expect(p.y).toBeGreaterThan(5000);
  });

  it('cuts in one undoable step', () => {
    let st = reduce(plain({ shapes: pair, connectors: [] }, ['a']), { type: 'CUT' });
    expect(st.doc.shapes.map((s) => s.id)).toEqual(['b']);
    expect(st.clipboard?.shapes[0].id).toBe('a');
    st = reduce(st, { type: 'UNDO' });
    expect(st.doc.shapes).toHaveLength(2);
  });
});

describe('Ctrl+drag copy (DRAG_DUPLICATE)', () => {
  const doc: Doc = {
    shapes: [frame('F', 0, 0, GRID * 20, GRID * 20), rect('in', GRID * 2, GRID * 2)],
    connectors: [],
  };
  const start = () => reduce(plain(doc), { type: 'DRAG_DUPLICATE', id: 'F' });

  it('leaves the originals alone and moves only the copies', () => {
    const st = reduce(start(), { type: 'DRAG_MOVE', id: 'F', to: { x: GRID * 30, y: 0 } });
    expect(st.doc.shapes.map((s) => s.x)).toEqual([0, GRID * 2, GRID * 30, GRID * 32]);
  });

  it('is one undo step, and Esc drops the copy', () => {
    const moved = reduce(start(), { type: 'DRAG_MOVE', id: 'F', to: { x: GRID * 30, y: 0 } });
    const done = reduce(moved, { type: 'DRAG_END' });
    expect(done.undo).toHaveLength(1);
    expect(reduce(done, { type: 'UNDO' }).doc).toBe(doc);
    expect(key(moved, 'Escape').doc).toBe(doc);
  });

  it('leaves nothing behind when dropped where it started', () => {
    const st = reduce(start(), { type: 'DRAG_END' });
    expect(st.doc).toBe(doc);
    expect(st.undo).toHaveLength(0);
  });
});

describe('groups: stepping in and out', () => {
  const g = { groupId: 'g' };
  const doc: Doc = {
    shapes: [{ ...rect('a', 0, 0), ...g }, { ...rect('b', GRID * 10, 0), ...g }, rect('c', GRID * 30, 0)],
    connectors: [],
  };
  const click = (st: EditorState, id?: string, shift = false) =>
    reduce(st, { type: 'CLICK', p: { x: 4000, y: 4000 }, id, shift });
  const enter = () => reduce(click(plain(doc), 'a'), { type: 'DBL_CLICK', p: { x: 0, y: 0 }, id: 'a' });

  it('double-click enters the group, a second one edits the member', () => {
    const inside = enter();
    expect(inside.selectedIds).toEqual(['a']);
    expect(inside.mode).toBe('normal');
    expect(reduce(inside, { type: 'DBL_CLICK', p: { x: 0, y: 0 }, id: 'a' }).mode).toBe('insert');
  });

  it('drags one member while inside', () => {
    let st = reduce(enter(), { type: 'DRAG_START', id: 'b' });
    st = reduce(st, { type: 'DRAG_MOVE', id: 'b', to: { x: GRID * 10, y: GRID * 9 } });
    expect(st.doc.shapes.map((s) => s.y)).toEqual([0, GRID * 9, 0]);
  });

  it('Esc goes back out one level at a time', () => {
    const group = key(enter(), 'Escape');
    expect(group.selectedIds).toEqual(['a', 'b']);
    expect(group.enteredGroup).toBeNull();
    expect(key(group, 'Escape').selectedIds).toEqual([]);
  });

  it('selecting something else leaves the group', () => {
    const st = click(click(enter(), 'c'), 'a');
    expect(st.selectedIds).toEqual(['a', 'b']);
  });

  it('shift-click adds and removes the whole group', () => {
    const both = click(click(plain(doc), 'c'), 'a', true);
    expect(both.selectedIds).toEqual(['c', 'a', 'b']);
    expect(click(both, 'b', true).selectedIds).toEqual(['c']);
  });
});

describe('marquee', () => {
  const sweep = (st: EditorState, a: Pt, b: Pt, add = false) =>
    [
      { type: 'MARQUEE_START', p: a } as const,
      { type: 'MARQUEE_MOVE', p: b } as const,
      { type: 'MARQUEE_END', add } as const,
    ].reduce<EditorState>(reduce, st).selectedIds;

  it('takes what it encloses, not what it touches', () => {
    const doc: Doc = {
      shapes: [frame('F', 0, 0, GRID * 40, GRID * 40), rect('in', GRID * 4, GRID * 4), rect('edge', GRID * 9, GRID * 4)],
      connectors: [],
    };
    expect(sweep(plain(doc), { x: GRID * 3, y: GRID * 3 }, { x: GRID * 10, y: GRID * 10 })).toEqual(['in']);
  });

  it('never picks part of a group, and adds with shift', () => {
    const doc: Doc = {
      shapes: [{ ...rect('a', 0, 0), groupId: 'g' }, { ...rect('b', GRID * 20, 0), groupId: 'g' }, rect('c', 0, GRID * 10)],
      connectors: [],
    };
    const left = [{ x: -10, y: -10 }, { x: GRID * 10, y: GRID * 20 }] as const;
    expect(sweep(plain(doc), left[0], left[1])).toEqual(['c']);
    expect(sweep(plain(doc, ['a', 'b']), left[0], left[1], true)).toEqual(['a', 'b', 'c']);
  });
});

describe('insert tools', () => {
  const draw = (st: EditorState) => {
    const s = reduce(st, { type: 'START_DRAW_AT', kind: 'rect', p: { x: 0, y: 0 } });
    return reduce(s, { type: 'CLICK', p: { x: GRID * 5, y: GRID * 5 } });
  };

  it('hand back to Select after one use unless locked', () => {
    const st = initialState(null, false);
    expect(draw(reduce(st, { type: 'SET_TOOL', tool: 'rect' })).tool).toBe('select');
    expect(draw(reduce(st, { type: 'SET_TOOL', tool: 'rect', lock: true })).tool).toBe('rect');
  });
});

describe('GROW_SHAPE', () => {
  const doc: Doc = { shapes: [{ ...rect('a', 0, 0), color: '#e5484d', label: 'x' }], connectors: [] };
  const grow = (st: EditorState) =>
    reduce(reduce(st, { type: 'GROW_SHAPE', id: 'a', p: { x: GRID * 5, y: GRID * 2 } }), { type: 'INSERT_COMMIT', label: '' });

  it('adds a connected look-alike on the clicked side as one undo step', () => {
    const st = grow(plain(doc));
    const [a, b] = st.doc.shapes;
    expect(b).toMatchObject({ kind: 'rect', w: a.w, h: a.h, y: a.y, color: a.color, label: '' });
    expect(b.x).toBeGreaterThan(a.x + a.w);
    expect(st.doc.connectors[0]).toMatchObject({ from: { shapeId: 'a' }, to: { shapeId: b.id } });
    expect(reduce(st, { type: 'UNDO' }).doc).toBe(doc);
  });

  it('finds a free spot for further branches', () => {
    const st = grow(grow(grow(plain(doc))));
    const [, ...grown] = st.doc.shapes;
    expect(new Set(grown.map((s) => s.y)).size).toBe(3);
    expect(new Set(grown.map((s) => s.x)).size).toBe(1);
  });
});

describe('dropping an arrow on empty canvas', () => {
  const doc: Doc = { shapes: [rect('a', 0, 0)], connectors: [] };
  const drop = (free = false) => {
    let st = reduce(plain(doc), { type: 'START_ARROW_AT', p: { x: GRID * 4, y: GRID * 2 }, shapeId: 'a' });
    st = reduce(st, { type: 'SET_FREE', free });
    st = reduce(st, { type: 'CLICK', p: { x: GRID * 14, y: GRID * 2 } });
    return reduce(st, { type: 'OFFER_LINK', screen: { x: 0, y: 0 }, world: { x: GRID * 14, y: GRID * 2 } });
  };

  it('offers a shape, which lands at the tip and is attached', () => {
    const st = drop();
    const link = st.contextMenu?.link;
    expect(link).toBe(st.doc.connectors[0].id);
    const next = reduce(st, { type: 'INSERT_SHAPE_AT', kind: 'ellipse', p: st.contextMenu!.world, link });
    const added = next.doc.shapes[1];
    expect(added.x).toBe(GRID * 14);
    expect(next.doc.connectors[0].to.shapeId).toBe(added.id);
  });

  it('keeps the loose arrow if nothing is picked, and offers nothing with Alt', () => {
    expect(reduce(drop(), { type: 'CONTEXT_MENU_CLOSE' }).doc.connectors).toHaveLength(1);
    expect(drop(true).contextMenu).toBeNull();
  });
});

describe('bending a connector by its line', () => {
  const doc: Doc = {
    shapes: [rect('a', 0, 0), rect('b', GRID * 20, 0)],
    connectors: [conn('c', at('a'), at('b'))],
  };
  const bend = (to: Pt) => {
    let st = reduce(plain(doc), { type: 'BEND_START', id: 'c', p: { x: GRID * 12, y: GRID * 2 } });
    st = reduce(st, { type: 'WAYPOINT_DRAG_MOVE', id: 'c', index: 0, p: to });
    return reduce(st, { type: 'WAYPOINT_DRAG_END', id: 'c', index: 0, tol: 6 });
  };

  it('adds the bend, and straightens when it is dragged back onto the line', () => {
    const bent = bend({ x: GRID * 12, y: GRID * 10 });
    expect(bent.doc.connectors[0].waypoints).toEqual([{ x: GRID * 12, y: GRID * 10 }]);
    expect(bent.undo).toHaveLength(1);
    expect(bend({ x: GRID * 12, y: GRID * 2 + 3 }).doc.connectors[0].waypoints).toBeUndefined();
  });

  it('carries the bend along when both shapes move, not when one does', () => {
    const bent = bend({ x: GRID * 12, y: GRID * 10 });
    const move = (ids: string[]) => {
      const st = reduce({ ...bent, selectedIds: ids }, { type: 'DRAG_START', id: 'a' });
      return reduce(st, { type: 'DRAG_MOVE', id: 'a', to: { x: 0, y: GRID * 5 } }).doc.connectors[0].waypoints![0].y;
    };
    expect(move(['a', 'b'])).toBe(GRID * 15);
    expect(move(['a'])).toBe(GRID * 10);
  });
});

describe('DRAG_RESIZE with keepRatio', () => {
  it('scales both sides alike', () => {
    const doc: Doc = { shapes: [rect('a', 0, 0, GRID * 10, GRID * 5)], connectors: [] };
    let st = reduce(plain(doc, ['a']), { type: 'DRAG_START', id: 'a' });
    st = reduce(st, { type: 'DRAG_RESIZE', w: GRID * 20, h: GRID * 6, anchor: { x: 0, y: 0 }, keepRatio: true });
    expect(st.doc.shapes[0]).toMatchObject({ w: GRID * 20, h: GRID * 10 });
  });
});

describe('plain-mode keys on a selection', () => {
  const doc: Doc = { shapes: [rect('a', 0, 0)], connectors: [] };
  it('Enter and F2 open the text editor; ? opens help', () => {
    expect(key(plain(doc, ['a']), 'Enter').mode).toBe('insert');
    expect(key(plain(doc, ['a']), 'F2').mode).toBe('insert');
    expect(key(plain(doc), '?').showHelp).toBe(true);
  });
});

describe('selection never moves to something the user did not pick', () => {
  const doc: Doc = { shapes: [rect('a', 0, 0), rect('b', 320, 0), rect('c', 640, 0)], connectors: [] };
  const click = (st: EditorState, id: string) => reduce(st, { type: 'CLICK', p: { x: 0, y: 0 }, id });
  const ids = (st: EditorState) => st.doc.shapes.map((s) => s.id);

  it.each([true, false])('Delete leaves nothing selected, so a second one does nothing (vim: %s)', (vim) => {
    let st = click(click(initialState(doc, vim), 'a'), 'b');
    // Park vim's cursor on empty canvas: with nothing selected Delete means what's under it.
    st = { ...st, cursor: { x: 2000, y: 2000 } };
    st = key(st, 'Delete');
    expect(st.selectedIds).toEqual([]);
    expect(ids(key(st, 'Delete'))).toEqual(['a', 'c']);
  });

  it('undo and redo keep what is still there selected', () => {
    let st = key(click(initialState(doc, false), 'a'), 'ArrowRight');
    st = reduce(st, { type: 'UNDO' });
    expect(st.selectedIds).toEqual(['a']);
    expect(reduce(st, { type: 'REDO' }).selectedIds).toEqual(['a']);
    const added = reduce(st, { type: 'ADD_TEXT', text: 'x' });
    expect(reduce(added, { type: 'UNDO' }).selectedIds).toEqual([]);
  });

  it('picking a drawing tool lets go of the selection; Select and Hand keep it', () => {
    const st = click(initialState(doc, false), 'a');
    expect(reduce(st, { type: 'SET_TOOL', tool: 'rect' }).selectedIds).toEqual([]);
    expect(key(st, 'r').selectedIds).toEqual([]);
    expect(reduce(st, { type: 'SET_TOOL', tool: 'hand' }).selectedIds).toEqual(['a']);
    expect(key(st, 'v').selectedIds).toEqual(['a']);
  });
});

describe('plain paste after a cut', () => {
  const doc: Doc = { shapes: [rect('a', 160, 160)], connectors: [] };

  it('goes back where it was, then steps on', () => {
    let st = reduce({ ...initialState(doc, false), selectedIds: ['a'] }, { type: 'CUT' });
    const clip = st.clipboard!;
    st = reduce(st, { type: 'PASTE_CLIP', clip });
    st = reduce(st, { type: 'PASTE_CLIP', clip });
    expect(st.doc.shapes.map((s) => s.x)).toEqual([160, 160 + GRID * 2]);
  });

  it('never hides a copied loose arrow over its original', () => {
    const line: Connector = { id: 'l', from: { x: 0, y: 0 }, to: { x: 160, y: 0 }, label: '' };
    const st = reduce(
      { ...initialState({ shapes: [], connectors: [line] }, false), selectedIds: ['l'] },
      { type: 'DUPLICATE' },
    );
    expect(st.doc.connectors.map((c) => c.from.x)).toEqual([0, GRID * 2]);
  });
});

describe('vim cursor', () => {
  const doc: Doc = { shapes: [rect('a', 0, 0), rect('b', 320, 0)], connectors: [] };
  const at = (x: number, y: number, selectedIds: string[]): EditorState => ({
    ...initialState(doc, true),
    cursor: { x, y },
    selectedIds,
  });

  it('d deletes what the cursor walked onto, not what was left behind', () => {
    const st = key(at(320 - GRID, 32, ['a']), 'l');
    expect(st.selectedIds).toEqual([]);
    expect(key(st, 'd').doc.shapes.map((s) => s.id)).toEqual(['a']);
  });

  it('keeps the selection while moving inside it, and a multi-selection anywhere', () => {
    expect(key(at(16, 32, ['a']), 'l').selectedIds).toEqual(['a']);
    expect(key(at(160, 160, ['a', 'b']), 'l').selectedIds).toEqual(['a', 'b']);
  });

  it('Ctrl+Z / Ctrl+Y undo and redo', () => {
    const ctrl = (st: EditorState, k: string) => reduce(st, { type: 'KEY', key: k, ctrl: true });
    const gone = key(at(16, 32, ['a']), 'd');
    const back = ctrl(gone, 'z');
    expect(back.doc).toBe(doc);
    expect(ctrl(back, 'y').doc).toBe(gone.doc);
  });

  it('REVEAL_CURSOR scrolls only as far as needed', () => {
    const screen = { screenW: 800, screenH: 600 };
    const inside = at(400, 300, []);
    expect(reduce(inside, { type: 'REVEAL_CURSOR', ...screen })).toBe(inside);
    const st = reduce(at(900, 300, []), { type: 'REVEAL_CURSOR', ...screen });
    expect(st.view).toEqual({ x: 800 - GRID * 2 - 900, y: 0, scale: 1 });
  });
});

describe('TIDY', () => {
  const link = (from: string, to: string): Connector => ({
    id: from + to, from: { shapeId: from, x: 0, y: 0 }, to: { shapeId: to, x: 0, y: 0 }, label: '',
  });
  const doc: Doc = {
    shapes: [rect('a', 0, 0), rect('b', GRID * 9, GRID * 2), rect('c', GRID * 20, GRID)],
    connectors: [link('a', 'b'), link('b', 'c')],
  };

  it('lines everything up as one undo step', () => {
    const st = reduce(plain(doc), { type: 'TIDY' });
    expect(new Set(st.doc.shapes.map((s) => s.y)).size).toBe(1);
    expect(reduce(st, { type: 'UNDO' }).doc).toBe(doc);
  });

  it('leaves no undo step when nothing moves', () => {
    const st = reduce(plain(doc), { type: 'TIDY' });
    expect(reduce(st, { type: 'TIDY' }).undo).toBe(st.undo);
  });
});

describe('Alt+hjkl', () => {
  const doc: Doc = {
    shapes: [
      rect('a', 0, 0), rect('b', GRID * 10, GRID), rect('far', GRID * 30, 0), rect('below', GRID, GRID * 12),
      frame('F', GRID * 9, -GRID, GRID * 40, GRID * 8),
    ],
    connectors: [],
  };
  const middle = { x: GRID * 31, y: 0 };
  const step = (st: EditorState, side: 'left' | 'right' | 'top' | 'bottom') => reduce(st, { type: 'STEP_SIDE', side, middle });

  it('steps to the neighbour on that side, past the frame around it', () => {
    let st = step(plain(doc, ['a']), 'right');
    expect(st.selectedIds).toEqual(['b']);
    st = step(st, 'right');
    expect(st.selectedIds).toEqual(['far']);
    expect(step(st, 'right').selectedIds).toEqual(['far']);
    expect(step(plain(doc, ['a']), 'bottom').selectedIds).toEqual(['below']);
  });

  it('starts from the middle of the screen with nothing selected', () => {
    expect(step(plain(doc), 'left').selectedIds).toEqual(['far']);
  });

  it('reaches a stamp by all of it, lines drawn on their own, and what is only diagonally over', () => {
    const line = (id: string, x1: number, y1: number, x2: number, y2: number, groupId?: string) => ({
      id, from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, label: '', groupId,
    });
    const box = { kind: 'rect' as const, w: 116, h: 116, label: '' };
    const d: Doc = {
      shapes: [
        { id: 'head', kind: 'ellipse', x: 400, y: 400, w: 36, h: 36, label: '', groupId: 'person' },
        { ...box, id: 'low', x: 600, y: 520 },
        { ...box, id: 'far', x: 1400, y: 300 },
      ],
      connectors: [line('body', 418, 436, 418, 600, 'person'), line('x1', 600, 700, 700, 800, 'x'), line('x2', 700, 700, 600, 800, 'x'), line('own', 0, 500, 100, 500)],
    };
    // Level with the legs, nowhere near the head.
    const person = step(plain(d, ['low']), 'left');
    expect(person.selectedIds).toEqual(['head', 'body']);
    expect(step(person, 'left').selectedIds).toEqual(['own']);
    expect(step(person, 'right').selectedIds).toEqual(['low']);
    expect(step(plain(d, ['low']), 'bottom').selectedIds).toEqual(['x1', 'x2']);
    // Up and a long way over, but nothing better lies up from here.
    const two = { shapes: d.shapes.slice(1), connectors: [] };
    expect(step(plain(two, ['low']), 'top').selectedIds).toEqual(['far']);
  });

  it('goes into something centred in a box, and out again', () => {
    const d: Doc = {
      shapes: [
        { id: 'box', kind: 'rect', x: 0, y: 0, w: 200, h: 200, label: '' },
        { id: 'icon', kind: 'freedraw', x: 60, y: 60, w: 80, h: 80, label: '' },
        { id: 'next', kind: 'rect', x: 400, y: 0, w: 200, h: 200, label: '' },
      ],
      connectors: [],
    };
    expect(step(plain(d, ['box']), 'right').selectedIds).toEqual(['next']);
    const inside = step(plain(d, ['box']), 'bottom');
    expect(inside.selectedIds).toEqual(['icon']);
    expect(step(inside, 'top').selectedIds).toEqual(['box']);
  });

  it('selects a group whole', () => {
    const grouped = { ...doc, shapes: doc.shapes.map((s) => (s.id === 'b' || s.id === 'far' ? { ...s, groupId: 'g' } : s)) };
    expect(step(plain(grouped, ['a']), 'right').selectedIds).toEqual(['b', 'far']);
  });

  it('grows a connected shape and starts writing in it, vim on or off', () => {
    for (const vim of [false, true]) {
      const start = { ...initialState(doc, vim), selectedIds: ['below'] };
      const st = reduce(start, { type: 'GROW_SIDE', side: 'right' });
      expect(st.mode).toBe('insert');
      const grown = findShape(st.doc, st.editingId!)!;
      expect(grown.x).toBeGreaterThan(GRID * 5);
      expect(st.doc.connectors[0]).toMatchObject({ from: { shapeId: 'below' }, to: { shapeId: grown.id } });
      const done = reduce(st, { type: 'INSERT_COMMIT', label: '次' });
      expect(reduce(done, { type: 'UNDO' }).doc).toBe(doc);
    }
  });

  it('needs a shape to grow from', () => {
    expect(reduce(plain(doc), { type: 'GROW_SIDE', side: 'right' }).doc).toBe(doc);
  });
});

describe('ADD_DIAGRAM', () => {
  const view = { x: 0, y: 0, w: 1000, h: 700 };
  const add = (st: EditorState, text: string) => {
    const graph = parseDiagram(text);
    if ('error' in graph) throw new Error(graph.error);
    return reduce(st, { type: 'ADD_DIAGRAM', graph, view });
  };

  it('adds and selects the diagram as one undo step', () => {
    const empty = plain({ shapes: [], connectors: [] });
    const st = add(empty, 'a -> b -> c');
    expect(st.selectedIds).toEqual(st.doc.shapes.map((s) => s.id));
    expect(st.msg).toBe('図形3個、矢印2本を追加');
    expect(reduce(st, { type: 'UNDO' }).doc).toBe(empty.doc);
    expect(add(st, 'a -> b').undo).toBe(st.undo);
  });

  it('REVEAL_SELECTION moves the view only when it has to', () => {
    const st = add(plain({ shapes: [], connectors: [] }), 'a -> b');
    expect(reduce(st, { type: 'REVEAL_SELECTION', screenW: 1000, screenH: 700 })).toBe(st);
    const small = reduce(st, { type: 'REVEAL_SELECTION', screenW: 200, screenH: 200 });
    expect(small.view.scale).toBeLessThan(1);
  });
});
