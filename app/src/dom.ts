/** Whether a key event's target is somewhere the user is typing, so global shortcuts keep out.
 *
 * The label editor doesn't count while it is merely *armed*: it sits focused and invisible over
 * a selected item, waiting for a first keystroke (see TextEditOverlay), and until that arrives
 * Delete, the arrows and Ctrl+C still belong to the canvas. */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') return false;
  return !isArmedEditor(target);
}

export function isArmedEditor(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.dataset.armed === 'true';
}
