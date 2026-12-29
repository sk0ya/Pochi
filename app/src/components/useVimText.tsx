import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createVim, vimInput, vimKey, vimNormal, vimSelect, vimSelection } from '../model/vimtext';
import type { VimMode, VimRegister, VimText } from '../model/vimtext';

/** What was last yanked or deleted, shared by every text there is to edit. */
let register: VimRegister = { text: '', linewise: false };

export interface VimField {
  /** Null while vim is off. */
  status: { mode: VimMode; pending: string } | null;
  /** Begins a new edit, in INSERT with the cursor at the end. */
  start: (text?: string) => void;
  /** Begins one with `keys` typed in NORMAL at the start of the text. They should lead to INSERT
   * if vim may be off: it works all the same then, on what is just a plain textarea. */
  startWith: (keys: string) => void;
  /** True if vim took the key. False leaves it to the field — including the Enter or Esc that
   * means the user is done, which each field finishes in its own way. */
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  onMouseDown: (e: React.MouseEvent<HTMLTextAreaElement>) => void;
}

/** Puts the vim layer (model/vimtext.ts) on a textarea. INSERT is the plain textarea, IME and
 * all. In the other modes it's read-only, which is what keeps an IME that was left on from
 * taking the keys, and shows the text and cursor the layer says. */
export function useVimText(
  ref: RefObject<HTMLTextAreaElement | null>,
  enabled: boolean,
  onText: (text: string) => void,
): VimField {
  const vim = useRef<VimText>(createVim(''));
  const [status, setStatus] = useState<{ mode: VimMode; pending: string }>({ mode: 'insert', pending: '' });

  const set = (next: VimText) => {
    vim.current = next;
    register = next.register;
    setStatus((s) => (s.mode === next.mode && s.pending === next.pending ? s : { mode: next.mode, pending: next.pending }));
  };

  const start = (text = ref.current?.value ?? '') => {
    set(createVim(text, text.length, register));
    if (ref.current) ref.current.readOnly = false;
  };
  const startWith = (keys: string) => {
    const ta = ref.current;
    if (!ta) return;
    const opened = vimNormal(createVim(ta.value, 0, register));
    show(ta, [...keys].reduce((s, key) => vimKey(s, { key }).state, opened));
  };

  // Turned on or off with a text open: either way it's a plain textarea from here.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => start(), [enabled]);

  /** Takes over what the user did in the textarea itself: typed, clicked, dragged, Ctrl+A. */
  const pull = (ta: HTMLTextAreaElement): VimText => {
    const { value, selectionStart, selectionEnd, selectionDirection } = ta;
    return vim.current.mode === 'insert'
      ? vimInput(vim.current, value, selectionStart)
      : vimSelect(vim.current, selectionStart, selectionEnd, selectionDirection === 'backward');
  };

  const show = (ta: HTMLTextAreaElement, next: VimText) => {
    const changed = ta.value !== next.text;
    set(next);
    if (changed) ta.value = next.text;
    ta.readOnly = next.mode !== 'insert';
    const { start: from, end } = vimSelection(next);
    ta.setSelectionRange(from, end);
    if (next.mode !== 'insert') reveal(ta, next.cursor);
    if (changed) onText(next.text);
  };

  return {
    status: enabled ? status : null,
    start,
    startWith,
    onKeyDown: (e) => {
      if (!enabled || e.nativeEvent.isComposing || e.keyCode === 229) return false;
      const { state, handled, commit } = vimKey(pull(e.currentTarget), e);
      if (!handled || commit) return false;
      e.preventDefault();
      show(e.currentTarget, state);
      return true;
    },
    onMouseDown: (e) => {
      if (!enabled || e.button !== 0 || vim.current.mode === 'insert') return;
      // The block cursor is a selection, and pressing on one would start dragging its text.
      if (!e.shiftKey) e.currentTarget.setSelectionRange(vim.current.cursor, vim.current.cursor);
      // The release may land outside, and the selection only settles after the event.
      const settle = (up: MouseEvent) =>
        setTimeout(() => {
          const ta = ref.current;
          if (!ta || vim.current.mode === 'insert') return;
          const at = ta.selectionStart;
          if (at === ta.selectionEnd && at > 0 && overCharBefore(ta, at, up)) ta.setSelectionRange(at - 1, at - 1);
          show(ta, pull(ta));
        });
      window.addEventListener('mouseup', settle, { once: true });
    },
  };
}

/** Scrolls to the character at `at`: moving the selection from a script doesn't. Measured on a
 * copy laid out like the textarea, which can't say where its own text is. */
function reveal(ta: HTMLTextAreaElement, at: number) {
  if (ta.scrollHeight <= ta.clientHeight) return;
  const css = getComputedStyle(ta);
  const copy = document.createElement('div');
  copy.style.cssText = 'position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;box-sizing:border-box';
  for (const p of ['font', 'letterSpacing', 'padding', 'textAlign'] as const) copy.style[p] = css[p];
  copy.style.width = `${ta.clientWidth}px`;
  const mark = document.createElement('span');
  mark.textContent = ta.value.slice(at, at + 1).trim() || '.';
  copy.append(ta.value.slice(0, at), mark, ta.value.slice(at + 1));
  document.body.append(copy);
  const top = mark.offsetTop;
  const bottom = top + mark.offsetHeight;
  copy.remove();
  if (top < ta.scrollTop) ta.scrollTop = top - parseFloat(css.paddingTop);
  else if (bottom > ta.scrollTop + ta.clientHeight) ta.scrollTop = bottom + parseFloat(css.paddingBottom) - ta.clientHeight;
}

/** Whether a click that put the caret at `at` was on the character before it. The browser
 * rounds to the nearest gap, so the right half of a character gives the gap after it, while
 * vim's cursor belongs on the character itself. Half its width to the left the answer differs
 * exactly when the click was on it. */
function overCharBefore(ta: HTMLTextAreaElement, at: number, e: MouseEvent): boolean {
  const ch = [...ta.value.slice(0, at)].pop()!;
  if (ch === '\n' || !document.caretPositionFromPoint) return false;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return false;
  const { fontSize, fontFamily } = getComputedStyle(ta);
  ctx.font = `${fontSize} ${fontFamily}`;
  const back = document.caretPositionFromPoint(e.clientX - ctx.measureText(ch).width / 2, e.clientY);
  return back?.offsetNode === ta && back.offset < at;
}

const LABEL: Record<VimMode, string> = {
  insert: 'INSERT',
  normal: 'NORMAL',
  visual: 'VISUAL',
  'visual-line': 'V-LINE',
};

/** Which vim mode a text is in, and the command being typed. */
export function VimBadge({ status, style }: { status: VimField['status']; style?: React.CSSProperties }) {
  if (!status) return null;
  return (
    <span className="vim-badge" data-vim={status.mode} style={style}>
      {LABEL[status.mode]}
      {status.pending && <b>{status.pending}</b>}
    </span>
  );
}
