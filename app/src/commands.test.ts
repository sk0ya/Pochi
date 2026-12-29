import { describe, expect, it } from 'vitest';
import { commandLine, findCommand, suggest, usage } from './commands';
import type { Command } from './commands';

const run = () => {};
const table: Command[] = [
  { names: ['w', 'write'], arg: '[名前]', desc: '保存', run },
  { names: ['optimize'], desc: '画像を縮小', run },
  { names: ['open', 'o', 'e'], desc: '開く', run },
  { names: ['svg'], options: ['light', 'dark'], desc: 'SVGで書き出し', run },
];

describe('commands', () => {
  it('finds by any name and prints usage', () => {
    expect(findCommand(table, 'write')).toBe(table[0]);
    expect(findCommand(table, 'nope')).toBeUndefined();
    expect(usage(table[3])).toBe('usage: /svg [light|dark]');
  });

  it('reads a command with or without its slash, full-width too', () => {
    expect(commandLine('/svg dark')).toBe('svg dark');
    expect(commandLine('svg dark')).toBe('svg dark');
    expect(commandLine('／ｓｖｇ')).toBe('svg');
    expect(commandLine('/')).toBe('');
    expect(commandLine(' ')).toBeNull();
  });

  it('suggests by name, exact ones first, then by what a command does, then options', () => {
    const texts = (line: string) => suggest(table, line).map((s) => s.text);
    expect(texts('')).toHaveLength(4);
    expect(texts('o')).toEqual(['open', 'optimize']);
    expect(texts('縮小')).toEqual(['optimize']);
    expect(texts('svg ')).toEqual(['svg light', 'svg dark']);
    expect(texts('svg d')).toEqual(['svg dark']);
    expect(texts('w foo')).toEqual([]);
  });
});
