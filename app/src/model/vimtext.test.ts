import { describe, expect, it } from 'vitest';
import { createVim, vimInput, vimKey, vimSelect, vimSelection } from './vimtext';
import type { VimKey, VimText } from './vimtext';

/** `|` marks the cursor: the character after it in NORMAL, the gap in INSERT. */
const at = (marked: string): VimText => {
  const cursor = marked.indexOf('|');
  return { ...createVim(marked.replace('|', ''), cursor), mode: 'normal' };
};
const show = (s: VimText) => `${s.text.slice(0, s.cursor)}|${s.text.slice(s.cursor)}`;

/** Presses keys one character at a time; `<Name>` for the ones with a name, `<C-r>` for Ctrl+R.
 * In INSERT a character is typed, as the textarea would. */
const press = (s: VimText, keys: string): VimText => {
  for (const [token] of keys.matchAll(/<[^>]+>|./gsu)) {
    const name = token.length > 1 && token.startsWith('<') ? token.slice(1, -1) : token;
    const key: VimKey = name === 'C-r' ? { key: 'r', ctrlKey: true } : { key: name === 'Esc' ? 'Escape' : name };
    const r = vimKey(s, key);
    s = r.handled
      ? r.state
      : vimInput(s, s.text.slice(0, s.cursor) + name + s.text.slice(s.cursor), s.cursor + name.length);
  }
  return s;
};
const run = (marked: string, keys: string) => show(press(at(marked), keys));

/** Every offset a repeated motion stops at, from the start of the text. */
const stops = (text: string, key: string) => {
  let s = at(`|${text}`);
  const seen = [0];
  for (;;) {
    const moved = press(s, key);
    if (moved.cursor === s.cursor) return seen;
    seen.push(moved.cursor);
    s = moved;
  }
};

describe('moving', () => {
  it.each([
    ['ab|c', 'h', 'a|bc'],
    ['|abc', 'h', '|abc'],
    ['a|b\ncd', 'l', 'a|b\ncd'],
    ['|abcdef', '3l', 'abc|def'],
    ['|abcdefghijklm', '10l', 'abcdefghij|klm'],
    ['ab|c', '0', '|abc'],
    ['|abc\nd', '$', 'ab|c\nd'],
    ['|a\nbc', '2$', 'a\nb|c'],
    ['a\n  b\n|c', 'gg', '|a\n  b\nc'],
    ['|a\n  b\n  c', 'G', 'a\n  b\n  |c'],
    ['|a\n  b\nc', '2G', 'a\n  |b\nc'],
    ['a\nb\n|c', '2gg', 'a\n|b\nc'],
    ['|a\nb', '9G', 'a\n|b'],
    ['|a\nb\nc', '9j', 'a\nb\n|c'],
    ['a|bc', '<ArrowRight>', 'ab|c'],
    ['a|bc', '<Home>', '|abc'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it('keeps the column through a shorter line, and the line end after $', () => {
    expect(run('abc|d\nx\nabcd', 'jj')).toBe('abcd\nx\nabc|d');
    expect(run('abc|d\n\nabcd', 'jj')).toBe('abcd\n\nabc|d');
    expect(run('|ab\nabcd', '$j')).toBe('ab\nabc|d');
    expect(run('abc|d\nx\nabcd', 'jhj')).toBe('abcd\nx\n|abcd');
  });
});

describe('words', () => {
  it('w b e as in Vim, blank lines included', () => {
    expect(run('|foo.bar baz', 'w')).toBe('foo|.bar baz');
    expect(run('|foo.bar baz', '3w')).toBe('foo.bar |baz');
    expect(run('|a\n\nb', 'w')).toBe('a\n|\nb');
    expect(run('|a\n\nb', '2w')).toBe('a\n\n|b');
    expect(run('a\n\n|b', 'b')).toBe('a\n|\nb');
    expect(run('foo ba|r', 'b')).toBe('foo |bar');
    expect(run('foo |bar', 'b')).toBe('|foo bar');
    expect(run('|foo bar', 'e')).toBe('fo|o bar');
    expect(run('fo|o\n\nbar', 'e')).toBe('foo\n\nba|r');
  });

  it('stops where Japanese changes script', () => {
    const text = '受注データをAPIへ送る、3回';
    const words = ['受注', 'データ', 'を', 'API', 'へ', '送', 'る', '、', '3', '回'];
    const starts = words.map((_, i) => words.slice(0, i).join('').length);
    expect(stops(text, 'w')).toEqual(starts);
    const back = press(at(`${text.slice(0, -1)}|${text.slice(-1)}`), '4b');
    expect(back.cursor).toBe(text.indexOf('送'));
    expect(run('|受注データを', 'e')).toBe('受|注データを');
    expect(run('受|注データを', 'e')).toBe('受注デー|タを');
  });

  it('gives a long-vowel mark to the kana before it', () => {
    expect(run('|らーめんとサーバー群', 'w')).toBe('らーめんと|サーバー群');
    expect(run('らーめんと|サーバー群', 'w')).toBe('らーめんとサーバー|群');
    expect(run('人々|の', 'b')).toBe('|人々の');
  });
});

describe('characters outside the BMP', () => {
  it.each([
    ['|😀a', 'l', '😀|a'],
    ['😀|a', 'h', '|😀a'],
    ['|😀a', 'x', '|a'],
    ['a|👨‍👩‍👧b', 'x', 'a|b'],
    ['a|か\u3099b', 'x', 'a|b'],
    ['|a😀', '$', 'a|😀'],
    ['|𠮷野家', 'dw', '|'],
    ['a|😀', 'yyp', 'a😀\n|a😀'],
    ['x|😀y', 'ylp', 'x😀|😀y'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it('undo and redo land on a whole character', () => {
    // 😀 and 😁 share their first half.
    expect(run('|😀', 'cl😁<Esc>u<C-r>')).toBe('|😁');
  });

  it('selects the whole character as the block cursor', () => {
    expect(vimSelection(at('a|😀b'))).toEqual({ start: 1, end: 3 });
    expect(vimSelection(at('a\n|\nb'))).toEqual({ start: 2, end: 2 });
  });
});

describe('operators', () => {
  it.each([
    ['|foo bar', 'dw', '|bar'],
    ['|a b c d', '2dw', '|c d'],
    ['|a b c d e f g', '2d3w', '|g'],
    ['foo |bar\nbaz', 'dw', 'foo| \nbaz'],
    ['f|oo bar', 'de', 'f| bar'],
    ['fo|o bar', 'de', 'f|o'],
    ['foo b|ar', 'db', 'foo |ar'],
    ['x foo\n|bar', 'db', 'x| \nbar'],
    ['foo\n|bar', 'db', '|bar'],
    ['ab|cd\ne', 'd$', 'a|b\ne'],
    ['ab|cd\ne', 'D', 'a|b\ne'],
    ['ab|cd', 'd0', '|cd'],
    ['|abcdefghijkl', 'd10l', '|kl'],
    ['ab|cd', '9x', 'a|b'],
    ['ab|c', 'x', 'a|b'],
    ['ab|c', '<Delete>', 'a|b'],
    ['a\n|\nb', 'x', 'a\n|\nb'],
    ['a\n|b\nc', 'dd', 'a\n|c'],
    ['a\n|b', 'dd', '|a'],
    ['|a', 'dd', '|'],
    ['|a\nb\nc', '2dd', '|c'],
    ['|a\nb\nc', 'dj', '|c'],
    ['a\n|b', 'dj', 'a\n|b'],
    ['a\nb|b\nc', 'dgg', '|c'],
    ['a\n|b\nc', 'dG', '|a'],
    ['foo b|ar baz', 'diw', 'foo | baz'],
    ['foo| bar', 'diw', 'foo|bar'],
    ['受|注データを', 'diw', '|データを'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it.each([
    ['|foo bar', 'cwX<Esc>', '|X bar'],
    ['|a bc d', '2cwX<Esc>', '|X d'],
    ['|a b', 'cwX<Esc>', '|X b'],
    ['a| b', 'cwX<Esc>', 'a|Xb'],
    ['ab|cd', 'c$X<Esc>', 'ab|X'],
    ['a\nb|b\nc', 'ccX<Esc>', 'a\n|X\nc'],
    ['受注デ|ータを', 'ciw表<Esc>', '受注|表を'],
    ['a\n|\nb', 'ciwX<Esc>', 'a\n|X\nb'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));
});

describe('yank and paste', () => {
  it.each([
    ['a|b\nc', 'yyp', 'ab\n|ab\nc'],
    ['|a\nb\nc', '2yyGp', 'a\nb\nc\n|a\nb'],
    ['|a\nb', 'yy2p', 'a\n|a\na\nb'],
    ['|a\nb', 'ddp', 'b\n|a'],
    ['|foo bar', 'dwep', 'barfoo| '],
    ['|ab', 'xp', 'b|a'],
    ['|ab', 'x3p', 'baa|a'],
    ['a\nb|c', 'yk', '|a\nbc'],
    ['|ab', 'p', '|ab'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it('takes the register along to the next text', () => {
    const { register } = press(at('|foo\nbar'), 'yy');
    const other = createVim('x', 1, register);
    expect(show(press(other, '<Esc>p'))).toBe('x\n|foo');
  });
});

describe('visual', () => {
  it.each([
    ['|abcd', 'vld', '|cd'],
    ['ab|cd', 'vhd', 'a|d'],
    ['|abc\nd', 'v$d', '|d'],
    ['a|b\ncd', 'vjy', 'a|b\ncd'],
    ['a\n|b\nc\nd', 'Vjd', 'a\n|d'],
    ['a|b\nc', 'VcX<Esc>', '|X\nc'],
    ['foo b|ar', 'viwcX<Esc>', 'foo |X'],
    ['|a b', 'ywwviwp', 'a a| '],
    ['|a\nb', 'yyjVp', 'a\n|a'],
    ['|ab', 'vlv', 'a|b'],
    ['|ab\nc', 'v$<Esc>', 'a|b\nc'],
    ['|ab', 'v$p', 'a|b'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it('reports the selection to show', () => {
    expect(vimSelection(press(at('ab|cd'), 'vh'))).toEqual({ start: 1, end: 3 });
    expect(vimSelection(press(at('a|b\ncd\ne'), 'Vj'))).toEqual({ start: 0, end: 5 });
  });

  it('swaps what it pastes over with the register', () => {
    expect(press(at('|a b'), 'ylwvp').register).toEqual({ text: 'b', linewise: false });
  });
});

describe('mouse', () => {
  it('a click moves the cursor the next key starts from', () => {
    expect(show(press(vimSelect(at('|abc\ndef'), 5, 5), 'x'))).toBe('abc\nd|f');
    expect(show(vimSelect(at('|abc\ndef'), 3, 3))).toBe('ab|c\ndef');
    expect(show(vimSelect(at('|a\n\nb'), 2, 2))).toBe('a\n|\nb');
    expect(show(vimSelect(at('|a😀'), 3, 3))).toBe('a|😀');
  });

  it('a click ends a selection and drops half a command and the kept column', () => {
    const s = vimSelect(press(at('|abc'), 'vl'), 2, 2);
    expect([s.mode, s.cursor]).toEqual(['normal', 2]);
    expect(show(press(vimSelect(press(at('|abc def'), 'd'), 4, 4), 'w'))).toBe('abc de|f');
    expect(show(press(vimSelect(press(at('|abc\nabc'), '$'), 1, 1), 'j'))).toBe('abc\na|bc');
  });

  it('a drag selects exactly what it covered, extending from the end it stopped at', () => {
    const s = vimSelect(at('|abcdef'), 1, 4);
    expect([s.mode, vimSelection(s)]).toEqual(['visual', { start: 1, end: 4 }]);
    expect(vimSelection(press(s, 'l'))).toEqual({ start: 1, end: 5 });
    expect(vimSelection(press(vimSelect(at('|abcdef'), 1, 4, true), 'h'))).toEqual({ start: 0, end: 4 });
    expect(show(press(vimSelect(at('|a😀b'), 1, 3), 'd'))).toBe('a|b');
  });

  it('changes nothing for the block cursor itself, or in INSERT', () => {
    const s = at('a|bc');
    expect(vimSelect(s, 1, 2)).toBe(s);
    const typing = createVim('abc');
    expect(vimSelect(typing, 0, 0)).toBe(typing);
  });
});

describe('insert', () => {
  it.each([
    ['a|b', 'iX<Esc>', 'a|Xb'],
    ['a|b', 'aX<Esc>', 'ab|X'],
    ['  a|b', 'IX<Esc>', '  |Xab'],
    ['|ab\nc', 'AX<Esc>', 'ab|X\nc'],
    ['|a\nb', 'oX<Esc>', 'a\n|X\nb'],
    ['a\n|b', 'OX<Esc>', 'a\n|X\nb'],
    ['a\n|\nb', 'aX<Esc>', 'a\n|X\nb'],
  ])('%j %s → %j', (from, keys, to) => expect(run(from, keys)).toBe(to));

  it('starts there, and leaves the typing to the textarea', () => {
    const s = createVim('ab');
    expect(s.mode).toBe('insert');
    for (const key of ['x', 'Backspace', 'ArrowLeft', 'Tab', 'Process']) {
      expect(vimKey(s, { key })).toEqual({ state: s, handled: false, commit: false });
    }
    expect(vimKey(s, { key: 'r', ctrlKey: true }).handled).toBe(false);
    expect(show(press(vimInput(s, '日本語', 3), '<Esc>'))).toBe('日本|語');
  });

  it('ignores input reported outside it', () => {
    const s = at('|ab');
    expect(vimInput(s, 'zzz', 3)).toBe(s);
  });
});

describe('undo', () => {
  it('takes one stay in INSERT as one step', () => {
    let s = createVim('a');
    s = vimInput(s, 'aに', 2);
    s = vimInput(s, 'a日本', 3);
    s = press(s, '<Esc>');
    expect(press(s, 'u').text).toBe('a');
    expect(show(press(s, 'u<C-r>'))).toBe('a|日本');
  });

  it.each(['cwX<Esc>', 'oX<Esc>', 'ccX<Esc>', 'dd', 'vld', 'x', 'yyp'])('undoes %s in one step', (keys) => {
    const s = press(at('fo|o bar\nb'), keys);
    expect(s.undo).toHaveLength(1);
    expect(show(press(s, 'u'))).toBe('fo|o bar\nb');
    expect(press(s, 'u<C-r>').text).toBe(s.text);
  });

  it('counts, stops at the ends, and forgets the redo after a new change', () => {
    expect(run('|abcd', 'xxx2u')).toBe('|bcd');
    expect(run('|abcd', 'x9u')).toBe('|abcd');
    expect(run('|abcd', 'xxuix<Esc><C-r>')).toBe('|xbcd');
  });

  it('takes Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z too, but not while inserting', () => {
    const s = press(at('|ab'), 'x');
    const undone = vimKey(s, { key: 'z', ctrlKey: true }).state;
    expect(undone.text).toBe('ab');
    expect(vimKey(undone, { key: 'y', ctrlKey: true }).state.text).toBe('b');
    expect(vimKey(undone, { key: 'Z', ctrlKey: true, shiftKey: true }).state.text).toBe('b');
    for (const key of ['z', 'y']) expect(vimKey(createVim('ab'), { key, ctrlKey: true }).handled).toBe(false);
  });

  it('has no step for an INSERT that changed nothing', () => {
    const s = press(at('|abc'), 'xi<Esc>');
    expect(s.undo).toHaveLength(1);
    expect(press(press(at('|abc'), 'xu'), 'i<Esc>').redo).toHaveLength(1);
  });
});

describe('finishing', () => {
  const key = (s: VimText, key: string, mods: Partial<VimKey> = {}) => vimKey(s, { key, ...mods });

  it('takes Esc twice from INSERT', () => {
    const first = key(createVim('ab'), 'Escape');
    expect([first.commit, first.state.mode]).toEqual([false, 'normal']);
    expect(key(first.state, 'Escape').commit).toBe(true);
  });

  it('Esc drops half a command or a selection first', () => {
    const half = key(press(at('|ab'), '2d'), 'Escape');
    expect([half.commit, half.state.pending]).toEqual([false, '']);
    const selecting = key(press(at('|ab'), 'v'), 'Escape');
    expect([selecting.commit, selecting.state.mode]).toEqual([false, 'normal']);
  });

  it('Enter finishes from every mode, but only cancels half a command', () => {
    for (const s of [createVim('ab'), at('|ab'), press(at('|ab'), 'v'), press(at('|ab'), 'V')]) {
      const r = key(s, 'Enter');
      expect([r.commit, r.state.text]).toEqual([true, 'ab']);
    }
    const half = key(press(at('|ab'), 'd'), 'Enter');
    expect([half.commit, half.state.pending]).toEqual([false, '']);
  });

  it('Shift+Enter is a newline in INSERT and nothing in NORMAL', () => {
    expect(key(createVim('ab'), 'Enter', { shiftKey: true })).toMatchObject({ handled: false, commit: false });
    expect(key(at('|ab'), 'Enter', { shiftKey: true })).toEqual({ state: at('|ab'), handled: true, commit: false });
  });
});

describe('keys that are no command', () => {
  it('swallows stray letters, so they never reach the text', () => {
    for (const k of ['z', 'あ', ' ', '?']) {
      expect(vimKey(at('|ab'), { key: k })).toEqual({ state: at('|ab'), handled: true, commit: false });
    }
    expect(run('|ab cd', 'dzw')).toBe('ab |cd');
  });

  it('leaves the app its own keys, and half a command its place', () => {
    const s = press(at('|ab'), 'd');
    for (const k of ['Shift', 'Tab', 'F2', 'Process']) {
      expect(vimKey(s, { key: k })).toEqual({ state: s, handled: false, commit: false });
    }
    expect(vimKey(s, { key: 'c', ctrlKey: true }).handled).toBe(false);
  });

  it('has a ceiling on counts', () => {
    expect(press(at('|a'), 'yl99999999p').text).toHaveLength(1000);
  });
});
