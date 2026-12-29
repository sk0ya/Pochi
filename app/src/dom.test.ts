import { describe, expect, it } from 'vitest';
import { flowKey } from './dom';

const press = (key: string, code: string, mods: Partial<KeyboardEvent> = {}) =>
  flowKey({ key, code, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });

describe('flowKey', () => {
  it('reads Alt+hjkl, with Shift for growing', () => {
    expect(press('l', 'KeyL')).toEqual({ side: 'right', grow: false });
    expect(press('J', 'KeyJ', { shiftKey: true })).toEqual({ side: 'bottom', grow: true });
  });

  it('goes by position when an IME hides the letter, by letter on other layouts', () => {
    expect(press('Process', 'KeyH')).toEqual({ side: 'left', grow: false });
    expect(press('く', 'KeyH')).toEqual({ side: 'left', grow: false });
    expect(press('d', 'KeyH')).toBeNull();
  });

  it('leaves everything else alone', () => {
    expect(press('l', 'KeyL', { altKey: false })).toBeNull();
    expect(press('l', 'KeyL', { ctrlKey: true })).toBeNull();
    expect(press('Enter', 'Enter')).toBeNull();
  });
});
