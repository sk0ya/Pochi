/** The commands, as run from the text bar (`/svg`) and vim's command line (`:svg`) alike. The
 * table itself is built in App.tsx, where what they do lives; this is what's needed to find one
 * and to suggest them while typing. */
export interface Command {
  /** The first is the one shown; the rest work too. */
  names: string[];
  /** What may follow it. Anything else is answered with the usage. */
  options?: string[];
  /** Shown after the name where what follows is free text. */
  arg?: string;
  desc: string;
  /** Returns false if it can't make sense of `args`. */
  run: (args: string[]) => void | false | Promise<void | false>;
}

export function findCommand(table: Command[], name: string): Command | undefined {
  return table.find((c) => c.names.includes(name));
}

export function usage(c: Command, prefix: string): string {
  const rest = c.options ? ` [${c.options.join('|')}]` : c.arg ? ` ${c.arg}` : '';
  return `usage: ${prefix}${c.names[0]}${rest}`;
}

/** The text after the slash if `text` is a command being typed, else null. A line that goes on
 * like a diagram is one (`/api -> DB`), unless it starts with a real command. Typed with Japanese
 * input on, a command arrives in full-width characters. */
export function slashText(table: Command[], text: string): string | null {
  if (!/^\s*[/／]/.test(text) || text.trim().includes('\n')) return null;
  const line = text.normalize('NFKC').trimStart().slice(1);
  const name = line.trim().split(/\s+/)[0];
  if (/->|→|---/.test(line) && !findCommand(table, name)) return null;
  return line;
}

export interface Suggestion {
  /** What the line becomes when it's taken, without the prefix. */
  text: string;
  /** What's shown for it, if there's more to say than `text`. */
  hint?: string;
  desc: string;
}

/** What `line` (without its prefix) could go on to be. */
export function suggest(table: Command[], line: string): Suggestion[] {
  const [name, ...args] = line.split(/\s+/);
  if (args.length) {
    const c = findCommand(table, name);
    if (!c?.options || args.length > 1) return [];
    return c.options.filter((o) => o.startsWith(args[0])).map((o) => ({ text: `${name} ${o}`, desc: c.desc }));
  }
  const q = name.toLowerCase();
  const starts = (c: Command) => c.names.find((n) => n.startsWith(q));
  const exact = (c: Command) => Number(c.names.includes(q));
  const byName = table.filter(starts).sort((a, b) => exact(b) - exact(a));
  // Failing that, by what it does: `/保存`.
  const byDesc = q ? table.filter((c) => !starts(c) && c.desc.toLowerCase().includes(q)) : [];
  return [...byName, ...byDesc].map((c) => ({
    text: c.names[0],
    hint: c.options ? `[${c.options.join('|')}]` : c.arg,
    desc: c.desc,
  }));
}
