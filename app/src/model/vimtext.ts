/** Vim keys for editing a piece of text — a label, not the canvas. Pure: a state and a key go
 * in, the next state comes out, and whoever owns the textarea copies the result onto it.
 *
 * Typing itself isn't handled here. In INSERT the textarea (and the IME behind it) edits the
 * text as it always has and reports what it ended up with through `vimInput`; this only needs
 * to know the outcome, to turn one stay in INSERT into one undo step.
 *
 * Positions are UTF-16 offsets, as in `textarea.selectionStart`, and never fall inside a
 * character: an emoji or a combined character is stepped over, and deleted, as one. */

export type VimMode = 'insert' | 'normal' | 'visual' | 'visual-line';

export interface VimRegister {
  text: string;
  /** Whole lines (`yy`, `dd`): pasted below the line rather than into it. `text` has no
   * newline at its end. */
  linewise: boolean;
}

interface VimChange {
  before: string;
  after: string;
  /** Where the cursor was before the change, and returns to when it's undone. */
  cursor: number;
}

export interface VimText {
  text: string;
  mode: VimMode;
  /** NORMAL and VISUAL: the character the cursor is on. INSERT: the gap the caret is in. */
  cursor: number;
  /** The end of the VISUAL selection that stays put. Meaningless in the other modes. */
  anchor: number;
  register: VimRegister;
  /** Keys of a command not finished yet (`2d`), for showing as well as for parsing. */
  pending: string;
  /** Column `j` and `k` aim for while passing through shorter lines. */
  goal: number | null;
  undo: VimChange[];
  redo: VimChange[];
  /** What the text was before the current stay in INSERT, including the command that began it
   * (`cw`, `o`), so that all of it is undone together. */
  insertFrom: { text: string; cursor: number };
}

/** The part of a KeyboardEvent that matters here. */
export interface VimKey {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface VimResult {
  state: VimText;
  /** False: not a key of ours. Leave it to the textarea or the app; the state is unchanged. */
  handled: boolean;
  /** The user is done: write the text back and close the editor. */
  commit: boolean;
}

/** Editing starts in INSERT (see `vimNormal` for the other way). Pass the previous edit's register to carry a yank across labels. */
export function createVim(
  text: string,
  cursor = text.length,
  register: VimRegister = { text: '', linewise: false },
): VimText {
  return {
    text,
    mode: 'insert',
    cursor,
    anchor: cursor,
    register,
    pending: '',
    goal: null,
    undo: [],
    redo: [],
    insertFrom: { text, cursor },
  };
}

/** `s`, just created, in NORMAL instead: for opening a text that's already written. */
export function vimNormal(s: VimText): VimText {
  return { ...s, mode: 'normal' };
}

/** What the textarea holds in INSERT, after typing or after the caret was moved. Call it before
 * `vimKey` too, as the caret can move without an input event. Ignored outside INSERT, where the
 * state decides what the textarea shows and not the other way round. */
export function vimInput(s: VimText, text: string, cursor: number): VimText {
  return s.mode === 'insert' ? { ...s, text, cursor } : s;
}

/** What the mouse selected in the textarea outside INSERT: a click moves the cursor, a drag (or a
 * double click) starts VISUAL. Half a command is dropped. `backward` as in `selectionDirection`.
 *
 * Only for selections the user made. The block cursor is a selection too, and reporting that one
 * back changes nothing. Collapse it on mousedown, though: the browser takes a press on selected
 * text for the start of dragging that text. In INSERT the caret goes through `vimInput`. */
export function vimSelect(s: VimText, start: number, end: number, backward = false): VimText {
  if (s.mode === 'insert') return s;
  const shown = vimSelection(s);
  if (start === shown.start && end === shown.end) return s;
  const moved = { ...s, pending: '', goal: null };
  if (start === end) return { ...moved, mode: 'normal', cursor: clamp(s.text, start) };
  const first = floor(s.text, start);
  const last = prev(s.text, end);
  return { ...moved, mode: 'visual', anchor: backward ? last : first, cursor: backward ? first : last };
}

/** The range to select in the textarea. In NORMAL that's the character under the cursor, which
 * makes a block cursor of it; empty where there is no character (a blank line). */
export function vimSelection(s: VimText): { start: number; end: number } {
  switch (s.mode) {
    case 'insert':
      return { start: s.cursor, end: s.cursor };
    case 'normal':
      return { start: s.cursor, end: onChar(s.text, s.cursor) };
    default: {
      const { start, end } = visualRange(s);
      return { start, end };
    }
  }
}

// ---- characters and lines ----

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Start of the character `at` falls in. */
function floor(text: string, at: number): number {
  return at >= text.length ? text.length : graphemes.segment(text).containing(at)!.index;
}

function next(text: string, at: number): number {
  if (at >= text.length) return text.length;
  const seg = graphemes.segment(text).containing(at)!;
  return seg.index + seg.segment.length;
}

function prev(text: string, at: number): number {
  return at <= 0 ? 0 : graphemes.segment(text).containing(at - 1)!.index;
}

const lineStart = (text: string, at: number) => (at <= 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1);

/** The line's newline, or the end of the text. */
function lineEnd(text: string, at: number): number {
  const i = text.indexOf('\n', at);
  return i < 0 ? text.length : i;
}

/** End of the character at `at`, not counting a newline as one. */
const onChar = (text: string, at: number) => (text[at] === '\n' ? at : next(text, at));

function firstNonBlank(text: string, at: number): number {
  const start = lineStart(text, at);
  const line = text.slice(start, lineEnd(text, at));
  const indent = line.search(/\S/);
  return start + (indent < 0 ? line.length : indent);
}

/** NORMAL's cursor sits on a character, so it can't be past the last one of its line. */
function clamp(text: string, at: number): number {
  const i = floor(text, Math.max(0, at));
  return i === lineEnd(text, i) && i > lineStart(text, i) ? prev(text, i) : i;
}

/** Start of the nth line (from 0), stopping at the last. */
function nthLine(text: string, n: number): number {
  let at = 0;
  for (; n > 0; n--) {
    const end = lineEnd(text, at);
    if (end === text.length) break;
    at = end + 1;
  }
  return at;
}

/** The position `column` characters into the line starting at `start`. */
function atColumn(text: string, start: number, column: number): number {
  const end = lineEnd(text, start);
  let at = start;
  for (let i = 0; i < column && at < end; i++) at = next(text, at);
  return clamp(text, at);
}

// ---- words ----

type CharClass = 'space' | 'kanji' | 'hiragana' | 'katakana' | 'word' | 'symbol';

/** Marks that belong to whichever kana they follow: らーめん is one word, and so is サーバー. */
const KANA_MARK = /[ー゛゜ｰ]/;

/** Japanese has no spaces to tell words apart, so a change of script stands in for one. */
function classAt(text: string, at: number): CharClass {
  let i = at;
  while (i > 0 && KANA_MARK.test(text[i])) i--;
  const ch = String.fromCodePoint(text.codePointAt(floor(text, i))!);
  if (/\p{Script=Hiragana}/u.test(ch)) return 'hiragana';
  if (/\p{Script=Katakana}/u.test(ch) || KANA_MARK.test(text[at])) return 'katakana';
  if (/\s/.test(ch)) return 'space';
  if (/[\p{Script=Han}〆]/u.test(ch)) return 'kanji';
  return /[\p{L}\p{N}_]/u.test(ch) ? 'word' : 'symbol';
}

const isSpace = (text: string, at: number) => classAt(text, at) === 'space';
/** A blank line counts as a word: `w` and `b` stop there. */
const isBlankLine = (text: string, at: number) => lineStart(text, at) === at && lineEnd(text, at) === at;

/** End of the run of same-class characters `at` is in, within its line. */
function runEnd(text: string, at: number): number {
  const end = lineEnd(text, at);
  if (at >= end) return at;
  const cls = classAt(text, at);
  let i = next(text, at);
  while (i < end && classAt(text, i) === cls) i = next(text, i);
  return i;
}

function runStart(text: string, at: number): number {
  const start = lineStart(text, at);
  if (at >= lineEnd(text, at)) return at;
  const cls = classAt(text, at);
  let i = at;
  while (i > start && classAt(text, prev(text, i)) === cls) i = prev(text, i);
  return i;
}

function wordForward(text: string, at: number): number {
  let i = isBlankLine(text, at) ? next(text, at) : runEnd(text, at);
  while (i < text.length && isSpace(text, i) && !isBlankLine(text, i)) i = next(text, i);
  return i;
}

function wordBack(text: string, at: number): number {
  let i = prev(text, at);
  while (i > 0 && isSpace(text, i) && !isBlankLine(text, i)) i = prev(text, i);
  return runStart(text, i);
}

/** The last character of this word, or of the next one when already on it. */
function wordEnd(text: string, at: number): number {
  let i = next(text, at);
  while (i < text.length && isSpace(text, i)) i = next(text, i);
  return i >= text.length ? prev(text, i) : prev(text, runEnd(text, i));
}

// ---- motions ----

interface Motion {
  to: number;
  /** For an operator: the character at `to` is part of the range. */
  inclusive?: boolean;
  /** For an operator: takes the whole of both lines. */
  linewise?: boolean;
  goal?: number;
}

function repeat(n: number, at: number, step: (at: number) => number): number {
  for (; n > 0; n--) {
    const to = step(at);
    if (to === at) break;
    at = to;
  }
  return at;
}

/** Where a motion leads, or null when it can't move that way at all — which cancels an operator
 * waiting for it (`dj` on the last line deletes nothing). `count` is null if none was given. */
function motion(s: VimText, key: string, count: number | null, op: string | null): Motion | null {
  const { text, cursor } = s;
  const n = count ?? 1;
  const start = lineStart(text, cursor);
  switch (key) {
    case 'h': {
      const to = repeat(n, cursor, (i) => (i > start ? prev(text, i) : i));
      return to === cursor ? null : { to };
    }
    case 'l':
      return { to: repeat(n, cursor, (i) => onChar(text, i)) };
    case 'j':
    case 'k': {
      const down = key === 'j';
      const line = repeat(n, start, (i) => {
        if (!down) return lineStart(text, i - 1);
        const end = lineEnd(text, i);
        return end < text.length ? end + 1 : i;
      });
      if (line === start) return null;
      const goal = s.goal ?? [...graphemes.segment(text.slice(start, cursor))].length;
      return { to: atColumn(text, line, goal), linewise: true, goal };
    }
    case '0':
      return { to: start };
    case '$': {
      const line = repeat(n - 1, start, (i) => {
        const end = lineEnd(text, i);
        return end < text.length ? end + 1 : i;
      });
      return { to: lineEnd(text, line), inclusive: true, goal: Infinity };
    }
    case 'gg':
    case 'G': {
      const line = count === null && key === 'G' ? lineStart(text, text.length) : nthLine(text, n - 1);
      return { to: firstNonBlank(text, line), linewise: true };
    }
    case 'b':
      return { to: repeat(n, cursor, (i) => wordBack(text, i)) };
    case 'e':
      return { to: repeat(n, cursor, (i) => wordEnd(text, i)), inclusive: true };
    case 'w': {
      if (!op) return { to: repeat(n, cursor, (i) => wordForward(text, i)) };
      // `cw` leaves the space after the word alone, unless it starts on a space.
      if (op === 'c' && cursor < lineEnd(text, cursor) && !isSpace(text, cursor)) {
        const first = prev(text, runEnd(text, cursor));
        return { to: repeat(n - 1, first, (i) => wordEnd(text, i)), inclusive: true };
      }
      // The last word of a line is deleted without the newline after it.
      const last = repeat(n - 1, cursor, (i) => wordForward(text, i));
      return { to: Math.min(wordForward(text, last), lineEnd(text, last)) };
    }
    default:
      return null;
  }
}

// ---- operators ----

interface Range {
  start: number;
  end: number;
  linewise: boolean;
}

/** The whole lines from `a` to `b`, without the last one's newline. */
function lines(text: string, a: number, b: number): Range {
  return { start: lineStart(text, Math.min(a, b)), end: lineEnd(text, Math.max(a, b)), linewise: true };
}

function visualRange(s: VimText): Range {
  const { text, anchor, cursor, mode } = s;
  if (mode === 'visual-line') return lines(text, anchor, cursor);
  return { start: Math.min(anchor, cursor), end: next(text, Math.max(anchor, cursor)), linewise: false };
}

function motionRange(text: string, from: number, m: Motion): Range {
  if (m.linewise) return lines(text, from, m.to);
  const start = Math.min(from, m.to);
  const end = Math.max(from, m.to);
  if (m.inclusive) return { start, end: onChar(text, end), linewise: false };
  // Reaching back from the very start of a line (`db`): the newline before it stays, and if
  // that leaves whole lines they're taken as such.
  if (end > start && lineStart(text, end) === end) {
    return start <= firstNonBlank(text, start) ? lines(text, start, end - 1) : { start, end: end - 1, linewise: false };
  }
  return { start, end, linewise: false };
}

/** `iw`: the word, or the stretch of spaces, that `from` is in; a count takes on the next ones. */
function innerWord(text: string, from: number, n: number): Range {
  return { start: runStart(text, from), end: repeat(n, from, (i) => runEnd(text, i)), linewise: false };
}

/** Text replaced as one undo step, leaving NORMAL's cursor at `cursor`. */
function change(s: VimText, text: string, cursor: number, undoTo = s.cursor): VimText {
  const undo = text === s.text ? s.undo : [...s.undo, { before: s.text, after: text, cursor: undoTo }];
  const redo = text === s.text ? s.redo : [];
  return { ...s, text, mode: 'normal', cursor: clamp(text, cursor), undo, redo };
}

/** Into INSERT with `text`, whose difference from the current text joins what's typed next. */
function insert(s: VimText, cursor: number, text = s.text, undoTo = s.cursor): VimText {
  return { ...s, text, mode: 'insert', cursor, insertFrom: { text: s.text, cursor: undoTo } };
}

function operate(s: VimText, op: string, { start, end, linewise }: Range): VimText {
  const { text } = s;
  if (start === end && !linewise) return op === 'c' ? insert(s, start) : toNormal(s);
  const undoTo = s.mode === 'normal' ? s.cursor : start;
  const taken = { ...s, register: { text: text.slice(start, end), linewise } };
  if (op === 'y') return { ...taken, mode: 'normal', cursor: clamp(text, linewise && s.mode === 'normal' ? s.cursor : start) };
  if (op === 'c') return insert(taken, start, text.slice(0, start) + text.slice(end), undoTo);
  if (!linewise) return change(taken, text.slice(0, start) + text.slice(end), start, undoTo);
  // The lines go with one newline: the one after them, or the one before when they're the last.
  const rest = end < text.length ? text.slice(0, start) + text.slice(end + 1) : text.slice(0, Math.max(0, start - 1));
  return change(taken, rest, firstNonBlank(rest, Math.min(start, rest.length)), undoTo);
}

/** `register` in place of `start`–`end`, which is empty for a plain `p`. */
function put(s: VimText, { start, end, linewise }: Range, n: number, undoTo: number): VimText {
  const { text, register: reg } = s;
  const body = Array<string>(n).fill(reg.text).join(reg.linewise || linewise ? '\n' : '');
  const lead = reg.linewise && !linewise ? '\n' : '';
  const tail = lead && end > start ? '\n' : '';
  const out = text.slice(0, start) + lead + body + tail + text.slice(end);
  const at = start + lead.length;
  const cursor =
    reg.linewise || linewise ? firstNonBlank(out, at) : body.includes('\n') ? at : prev(out, at + body.length);
  return change(s, out, cursor, undoTo);
}

function paste(s: VimText, n: number): VimText {
  if (!s.register.text && !s.register.linewise) return toNormal(s);
  if (s.mode === 'normal') {
    const at = s.register.linewise ? lineEnd(s.text, s.cursor) : onChar(s.text, s.cursor);
    return put(s, { start: at, end: at, linewise: false }, n, s.cursor);
  }
  // Pasting over a selection swaps it with the register.
  const range = visualRange(s);
  const over = { text: s.text.slice(range.start, range.end), linewise: range.linewise };
  return { ...put(s, range, n, range.start), register: over };
}

// ---- undo ----

function undo(s: VimText): VimText {
  const last = s.undo.at(-1);
  if (!last) return s;
  return {
    ...s,
    text: last.before,
    cursor: clamp(last.before, last.cursor),
    undo: s.undo.slice(0, -1),
    redo: [...s.redo, last],
  };
}

function redo(s: VimText): VimText {
  const last = s.redo.at(-1);
  if (!last) return s;
  let at = 0;
  while (at < last.after.length && last.after[at] === last.before[at]) at++;
  return {
    ...s,
    text: last.after,
    cursor: clamp(last.after, at),
    undo: [...s.undo, last],
    redo: s.redo.slice(0, -1),
  };
}

function leaveInsert(s: VimText): VimText {
  const { text, cursor, insertFrom } = s;
  const back = cursor > lineStart(text, cursor) ? prev(text, cursor) : cursor;
  return change({ ...s, text: insertFrom.text }, text, back, insertFrom.cursor);
}

// ---- keys ----

/** Ctrl+R in `pending`, where every other key is the character it types. */
const CTRL_R = '\x12';
/** Keys with no character of their own that still mean a command. */
const NAMED: Record<string, string> = {
  ArrowLeft: 'h',
  ArrowDown: 'j',
  ArrowUp: 'k',
  ArrowRight: 'l',
  Home: '0',
  End: '$',
  Delete: 'x',
};

const COUNT = '([1-9]\\d*)?';
/** `0` right after a digit is part of the count, not a motion. */
const MOTION = 'gg|(?<!\\d)0|[hjklwbeG$]';
const NORMAL_COMMAND = new RegExp(`^${COUNT}(?:([dcy])${COUNT}(\\2|iw|${MOTION})|(${MOTION}|[iIaAoOxDpuvV${CTRL_R}]))$`);
const NORMAL_PARTIAL = new RegExp(`^${COUNT}(?:[dcy]${COUNT}[gi]?|g)?$`);
const VISUAL_COMMAND = new RegExp(`^${COUNT}(iw|${MOTION}|[dxcypvV])$`);
const VISUAL_PARTIAL = new RegExp(`^${COUNT}[gi]?$`);

/** Counts beyond this are slips of the finger; `99999999p` shouldn't hang the page. */
const MAX_COUNT = 999;

function toCount(...given: Array<string | undefined>): number | null {
  const counts = given.filter((c) => c !== undefined).map(Number);
  return counts.length ? Math.min(MAX_COUNT, counts.reduce((a, b) => a * b)) : null;
}

/** A finished NORMAL command. */
function runNormal(s: VimText, [, count1, op, count2, target, simple]: RegExpExecArray): VimText {
  const { text, cursor } = s;
  const count = toCount(count1, count2);
  const n = count ?? 1;

  if (op) {
    if (target === op) {
      return operate(s, op, lines(text, cursor, nthLineFrom(text, cursor, n - 1)));
    }
    if (target === 'iw') return operate(s, op, innerWord(text, cursor, n));
    const m = motion(s, target, count, op);
    if (!m) return s;
    const done = operate(s, op, motionRange(text, cursor, m));
    // Yanking upwards leaves the cursor at the top of what was taken.
    return op === 'y' && m.linewise ? { ...done, cursor: Math.min(cursor, m.to) } : done;
  }

  switch (simple) {
    case 'i':
      return insert(s, cursor);
    case 'I':
      return insert(s, firstNonBlank(text, cursor));
    case 'a':
      return insert(s, onChar(text, cursor));
    case 'A':
      return insert(s, lineEnd(text, cursor));
    case 'o': {
      const at = lineEnd(text, cursor);
      return insert(s, at + 1, `${text.slice(0, at)}\n${text.slice(at)}`);
    }
    case 'O': {
      const at = lineStart(text, cursor);
      return insert(s, at, `${text.slice(0, at)}\n${text.slice(at)}`);
    }
    case 'x':
      return operate(s, 'd', motionRange(text, cursor, motion(s, 'l', count, 'd')!));
    case 'D':
      return operate(s, 'd', motionRange(text, cursor, motion(s, '$', count, 'd')!));
    case 'p':
      return paste(s, n);
    case 'u':
    case CTRL_R: {
      let out = s;
      for (let i = 0; i < n; i++) out = simple === 'u' ? undo(out) : redo(out);
      return out;
    }
    case 'v':
      return { ...s, mode: 'visual', anchor: cursor };
    case 'V':
      return { ...s, mode: 'visual-line', anchor: cursor };
    default: {
      const m = motion(s, simple, count, null);
      return m ? { ...s, cursor: clamp(text, m.to), goal: m.goal ?? null } : s;
    }
  }
}

/** Start of the line `n` below the one `at` is on, stopping at the last. */
function nthLineFrom(text: string, at: number, n: number): number {
  const start = lineStart(text, at);
  return start + nthLine(text.slice(start), n);
}

/** A finished VISUAL command. */
function runVisual(s: VimText, [, count1, key]: RegExpExecArray): VimText {
  const { text } = s;
  const count = toCount(count1);
  switch (key) {
    case 'd':
    case 'x':
      return operate(s, 'd', visualRange(s));
    case 'c':
    case 'y':
      return operate(s, key, visualRange(s));
    case 'p':
      return paste(s, count ?? 1);
    case 'v':
    case 'V': {
      const mode = key === 'v' ? 'visual' : 'visual-line';
      return s.mode === mode ? toNormal(s) : { ...s, mode };
    }
    case 'iw': {
      const { start, end } = innerWord(text, s.cursor, count ?? 1);
      return { ...s, mode: 'visual', anchor: start, cursor: end > start ? prev(text, end) : start };
    }
    default: {
      const m = motion(s, key, count, null);
      if (!m) return s;
      // Unlike NORMAL, `$` here reaches the newline itself, so `v$d` joins the next line on.
      return { ...s, cursor: key === '$' || m.to === s.cursor ? m.to : clamp(text, m.to), goal: m.goal ?? null };
    }
  }
}

const toNormal = (s: VimText): VimText => ({ ...s, mode: 'normal', cursor: clamp(s.text, s.cursor) });

/** One key press. Not for keys an IME is composing with (`isComposing`): those are its own. */
export function vimKey(s: VimText, e: VimKey): VimResult {
  const ignored: VimResult = { state: s, handled: false, commit: false };
  const to = (state: VimText, commit = false): VimResult => ({ state, handled: true, commit });
  // Ctrl+Z and Ctrl+Y as everywhere else in the app, and because a host that shows it in a browser
  // may take Ctrl+R for reloading. INSERT leaves them to the textarea.
  const ctrl = (!!e.ctrlKey || !!e.metaKey) && !e.altKey && s.mode !== 'insert';
  const letter = e.key.toLowerCase();
  const undoKey = ctrl && letter === 'z' && !e.shiftKey;
  const redoKey = ctrl && (letter === 'y' || (letter === 'r' && !e.shiftKey) || (letter === 'z' && !!e.shiftKey));
  if ((e.ctrlKey || e.metaKey || e.altKey) && !undoKey && !redoKey && e.key !== 'Enter') return ignored;

  // Enter means the same in every mode: done. Only INSERT has a use for Shift+Enter (and
  // Alt+Enter), the newline, and that's typing. Elsewhere it's swallowed, not let through to
  // change text the user isn't typing in. Half a command makes Enter cancel that instead, as
  // Esc does: whoever is in the middle of `d` isn't done.
  if (e.key === 'Enter') {
    if (e.ctrlKey || e.metaKey) return ignored;
    const newline = !!e.shiftKey || !!e.altKey;
    if (s.mode === 'insert') return newline ? ignored : to(s, true);
    if (s.pending) return to({ ...s, pending: '' });
    return to(s, !newline);
  }

  if (e.key === 'Escape') {
    if (s.mode === 'insert') return to(leaveInsert(s));
    if (s.pending) return to({ ...s, pending: '' });
    return s.mode === 'normal' ? to(s, true) : to(toNormal(s));
  }

  if (s.mode === 'insert') return ignored;

  const key = redoKey ? CTRL_R : undoKey ? 'u' : (NAMED[e.key] ?? e.key);
  // Shift on its own, Tab, F-keys, or a key an IME took ("Process"): none of them end a
  // command under way.
  if ([...key].length > 1) return ignored;

  const keys = s.pending + key;
  const visual = s.mode !== 'normal';
  const command = (visual ? VISUAL_COMMAND : NORMAL_COMMAND).exec(keys);
  if (command) {
    // The column being kept for `j`/`k` survives only those; motions set it again themselves.
    const ready = { ...s, pending: '', goal: /^\d*[jk]$/.test(keys) ? s.goal : null };
    return to((visual ? runVisual : runNormal)(ready, command));
  }
  // Anything else is no command. It's still ours: a stray letter mustn't end up in the text.
  return to({ ...s, pending: (visual ? VISUAL_PARTIAL : NORMAL_PARTIAL).test(keys) ? keys : '' });
}
