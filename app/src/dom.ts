import type { LoopSide } from './model/types';

/** Whether a key event's target is somewhere the user is typing, so global shortcuts keep out.
 *
 * The label editor doesn't count while it is merely *armed*: it sits focused and invisible under
 * the shape picker, waiting for a first keystroke (see TextEditOverlay), and until that arrives
 * the keys still belong to the canvas. */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') return false;
  return !isArmedEditor(target);
}

export function isArmedEditor(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.dataset.armed === 'true';
}

const SIDE_OF_KEY: Record<string, LoopSide> = {
  h: 'left', j: 'bottom', k: 'top', l: 'right',
  ArrowLeft: 'left', ArrowDown: 'bottom', ArrowUp: 'top', ArrowRight: 'right',
};

/** hjkl alone: on to the next shape that way. Null for any other key. */
export function stepSide(
  e: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
): LoopSide | null {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.key.length !== 1) return null;
  return SIDE_OF_KEY[e.key.toLowerCase()] ?? null;
}

/** Alt+hjkl (move the selection) and Alt+Shift+hjkl (grow a new one), or null for any other
 * key. With Japanese input on `key` may say only 'Process', so the key's position (`code`) steps
 * in whenever `key` isn't a letter; when it is, it wins, for layouts that move the letters.
 * Alt+arrows do the same: key remappers commonly turn Alt+hjkl into arrows with Alt still held,
 * and then the letters never get here. */
export function flowKey(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
): { side: LoopSide; grow: boolean } | null {
  if (!e.altKey || e.ctrlKey || e.metaKey) return null;
  const letter = /^[a-z]$/i.test(e.key) ? e.key : /^Key([A-Z])$/.exec(e.code)?.[1];
  // The arrow first: a remapper may leave `code` saying which letter was really pressed.
  const side = SIDE_OF_KEY[e.key] ?? SIDE_OF_KEY[letter?.toLowerCase() ?? e.code];
  return side ? { side, grow: e.shiftKey } : null;
}
