import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { commandLine, findCommand, suggest } from '../commands';
import type { Command } from '../commands';

const HISTORY_MAX = 50;

/** The strip under the canvas where commands are typed. Always mounted, so what was being typed is
 * still there when it's opened again. */
export function CommandBar({
  open,
  commands,
  onCommand,
  onClose,
}: {
  /** Null while hidden. Each opening is a new object. */
  open: object | null;
  commands: Command[];
  onCommand: (line: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const history = useRef<string[]>([]);
  /** Which history entry is being looked at; null = none, typing something new. */
  const [recall, setRecall] = useState<number | null>(null);
  const [pick, setPick] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const line = commandLine(text);
  const options = line === null ? [] : suggest(commands, line);
  // An option is only ever added to a command that works without it, so none is picked until
  // asked for; a command's name is.
  const naming = line !== null && !/\s/.test(line);
  const picked = Math.min(pick, options.length - 1);

  const remember = (entry: string) => {
    if (entry.trim() && history.current[history.current.length - 1] !== entry) {
      history.current = [...history.current, entry].slice(-HISTORY_MAX);
    }
    setRecall(null);
  };
  const change = (next: string) => {
    setText(next);
    const l = commandLine(next);
    setPick(l !== null && /\s$/.test(l) ? -1 : 0);
  };

  useEffect(() => {
    if (!open) return;
    if (!text) change('/');
    ref.current?.focus();
    // Only for the opening itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('.picked')?.scrollIntoView({ block: 'nearest' });
  }, [picked]);

  if (!open) return null;

  const run = (command: string) => {
    remember(`/${command}`);
    change('');
    onCommand(command);
  };
  const submit = () => {
    if (!line?.trim()) return;
    const known = findCommand(commands, line.trim().split(/\s+/)[0]);
    const chosen = options[picked];
    run(chosen && (!known || !naming) ? chosen.text : line.trim());
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // While an IME is converting every key is its own, above all the Enter that accepts a
    // conversion. 229 is how some of them report that Enter.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' || (e.ctrlKey && e.key === 'k')) {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Tab' && options.length) {
      e.preventDefault();
      const chosen = options[Math.max(0, picked)];
      change(`/${chosen.text}${naming && chosen.hint ? ' ' : ''}`);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length && recall === null) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setPick((picked + step + options.length + (picked < 0 && step < 0 ? 1 : 0)) % options.length);
    } else if ((e.key === 'ArrowUp' && (!text || recall !== null)) || (e.key === 'ArrowDown' && recall !== null)) {
      // What was run before, to fix up and run again.
      const last = history.current.length - 1;
      if (last < 0) return;
      e.preventDefault();
      const to = recall === null ? last : recall + (e.key === 'ArrowUp' ? -1 : 1);
      if (to < 0) return;
      change(history.current[to] ?? '');
      setRecall(to > last ? null : to);
    }
  };

  return (
    <div className="commandbar">
      {options.length > 0 && recall === null && (
        <ul className="commandbar-list" ref={listRef} role="listbox">
          {options.map((o, i) => (
            <li
              key={o.text}
              role="option"
              aria-selected={i === picked}
              className={i === picked ? 'picked' : ''}
              onMouseEnter={() => setPick(i)}
              // Not click: the press would first take the focus out of the input.
              onMouseDown={(e) => {
                e.preventDefault();
                run(o.text);
              }}
            >
              <span className="commandbar-name">/{o.text}</span>
              {o.hint && <span className="commandbar-args">{o.hint}</span>}
              <span className="commandbar-desc">{o.desc}</span>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={ref}
        className="commandbar-input"
        value={text}
        onChange={(e) => {
          setRecall(null);
          change(e.target.value);
        }}
        onKeyDown={onKeyDown}
        placeholder="/ でコマンド"
        aria-label="コマンド"
        autoComplete="off"
        spellCheck={false}
      />
      <span className="commandbar-keys">
        Enter 実行 · Tab 補完 · Esc 閉じる
      </span>
      <button className="commandbar-close" onClick={onClose} title="閉じる (Esc)" aria-label="閉じる">
        ✕
      </button>
    </div>
  );
}
