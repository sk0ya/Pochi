import { describe, expect, it } from 'vitest';
import type { Command } from './commands';
import { helpTabs, keyParts, searchHelp } from './help';
import { TOOL_KEYS } from './state/reducer';

const commands: Command[] = [
  { names: ['tidy'], options: ['right', 'down'], desc: '並べ直す', run: () => {} },
  { names: ['q', 'quit'], desc: '終了', run: () => {} },
];
const tabs = helpTabs(commands, false);
const found = (query: string) =>
  searchHelp(tabs, query).flatMap((t) => t.groups.flatMap((g) => g.items.map((i) => i.what)));

describe('help', () => {
  it('lists every command with what may follow it', () => {
    const list = tabs.find((t) => t.id === 'commands')!.groups.find((g) => g.title === '一覧')!;
    expect(list.items.flatMap((i) => i.how ?? [])).toEqual(['/tidy [right|down]', '/q']);
  });

  it('lists the keys of every tool', () => {
    const tools = tabs.find((t) => t.id === 'draw')!.groups.find((g) => g.title === 'ツールを選ぶ')!;
    expect(tools.items.map((i) => i.keys)).toEqual(expect.arrayContaining(Object.values(TOOL_KEYS)));
  });

  it('is found by what it does, by key, and in full-width or either case', () => {
    expect(found('元に戻す')).toContain('元に戻す');
    expect(found('ctrl+z')).toContain('元に戻す');
    expect(found('ＣＴＲＬ＋Ｚ')).toContain('元に戻す');
  });

  it('needs every word, wherever each one is', () => {
    expect(found('発表 esc')).toEqual(['終わる']);
    expect(found('発表 ありえない語')).toEqual([]);
  });

  it('is not found by its heading alone', () => {
    expect(found('コピー')).toContain('コピー');
    expect(found('コピー')).not.toContain('元に戻す');
  });

  it('gives everything for an empty search', () => {
    expect(searchHelp(tabs, '  ')).toBe(tabs);
  });

  it('splits a combination, but not the plus key', () => {
    expect(keyParts('Ctrl+Shift+Z')).toEqual(['Ctrl', 'Shift', 'Z']);
    expect(keyParts('+')).toEqual(['+']);
    expect(keyParts('Ctrl++')).toEqual(['Ctrl', '+']);
  });
});
