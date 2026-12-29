import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { findCommand, slashText, suggest } from '../commands';
import type { Command } from '../commands';
import { useVimText, VimBadge } from './useVimText';

const HISTORY_MAX = 50;
const BULLET = /^(\s*)([-*+•・]|\d{1,3}[.)])(\s*)/;

/** The strip under the canvas where a diagram is written instead of drawn (see
 * model/diagramText.ts for how), and where `/` runs a command. Always mounted, so what was being
 * written is still there when it's opened again. */
export function TextBar({
  open,
  vim: vimOn,
  commands,
  onDraw,
  onCommand,
  onClose,
}: {
  /** Null while hidden. Each opening is a new object; `slash` asks to start on a command. */
  open: { slash: boolean } | null;
  vim: boolean;
  commands: Command[];
  /** False if the text couldn't be made into a diagram, which then stays to be fixed. */
  onDraw: (text: string) => boolean;
  onCommand: (line: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const history = useRef<string[]>([]);
  /** Which history entry is being looked at; null = none, writing something new. */
  const [recall, setRecall] = useState<number | null>(null);
  const [pick, setPick] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const line = slashText(commands, text);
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
    const l = slashText(commands, next);
    setPick(l !== null && /\s$/.test(l) ? -1 : 0);
  };

  const vim = useVimText(ref, vimOn, (next) => {
    setRecall(null);
    change(next);
  });

  useEffect(() => {
    if (!open) return;
    vim.start();
    if (open.slash && slashText(commands, text) === null) {
      remember(text);
      change('/');
    }
    const ta = ref.current;
    ta?.focus();
    ta?.setSelectionRange(ta.value.length, ta.value.length);
    // Only for the opening itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // As tall as what's written, up to the CSS max-height.
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = 'auto';
    // scrollHeight leaves out the border, which the height set here includes.
    ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`;
  }, [text, open]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('.picked')?.scrollIntoView({ block: 'nearest' });
  }, [picked]);

  if (!open) return null;

  const run = (command: string) => {
    remember(`/${command}`);
    change('');
    vim.start('');
    onCommand(command);
  };
  const submit = () => {
    if (line !== null) {
      if (!line.trim()) return;
      const known = findCommand(commands, line.trim().split(/\s+/)[0]);
      const chosen = options[picked];
      run(chosen && (!known || !naming) ? chosen.text : line.trim());
    } else if (text.trim() && onDraw(text)) {
      remember(text);
      change('');
      vim.start('');
    }
  };
  /** Types `s` over the given range, as if by hand so Ctrl+Z in the bar takes it back. */
  const type = (from: number, to: number, s: string) => {
    ref.current?.setSelectionRange(from, to);
    document.execCommand(s ? 'insertText' : 'delete', false, s);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // While an IME is converting every key is its own, above all the Enter that accepts a
    // conversion. 229 is how some of them report that Enter.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const ta = e.currentTarget;
    // A command is typed and run, not edited, and in an empty bar there's nothing to edit: there
    // Esc goes on closing it at once.
    if ((ta.readOnly || (text && line === null)) && vim.onKeyDown(e)) return;
    if (ta.readOnly && e.key === 'Tab') {
      e.preventDefault();
      return;
    }
    const { selectionStart: at, selectionEnd: end } = ta;
    const lineStart = text.lastIndexOf('\n', at - 1) + 1;
    if (e.key === 'Escape' || (e.ctrlKey && e.key === 'k')) {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter' && e.shiftKey) {
      // A list goes on by itself: same indent, same bullet. On an empty item it stops instead.
      const bullet = BULLET.exec(text.slice(lineStart, at));
      const indent = /^\s*/.exec(text.slice(lineStart, at))![0];
      if (!bullet && !indent) return;
      e.preventDefault();
      if (bullet && bullet[0].length === at - lineStart) type(lineStart, end, '');
      else {
        const next = bullet?.[2].replace(/\d+/, (n) => String(Number(n) + 1));
        type(at, end, `\n${bullet ? bullet[1] + next + bullet[3] : indent}`);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Tab' && options.length) {
      e.preventDefault();
      const chosen = options[Math.max(0, picked)];
      change(`/${chosen.text}${naming && chosen.hint ? ' ' : ''}`);
    } else if (e.key === 'Tab' && text) {
      e.preventDefault();
      if (!e.shiftKey) {
        type(lineStart, lineStart, '  ');
        ta.setSelectionRange(at + 2, end + 2);
      } else {
        const lead = /^(?: {1,2}|\t|\u3000)/.exec(text.slice(lineStart))?.[0].length ?? 0;
        if (lead) {
          type(lineStart, lineStart + lead, '');
          const back = (p: number) => Math.max(lineStart, p - lead);
          ta.setSelectionRange(back(at), back(end));
        }
      }
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length && recall === null) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setPick((picked + step + options.length + (picked < 0 && step < 0 ? 1 : 0)) % options.length);
    } else if ((e.key === 'ArrowUp' && (!text || recall !== null)) || (e.key === 'ArrowDown' && recall !== null)) {
      // What was sent before, to fix up and send again.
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
    <div className="textbar">
      {options.length > 0 && recall === null && (
        <ul className="textbar-list" ref={listRef} role="listbox">
          {options.map((o, i) => (
            <li
              key={o.text}
              role="option"
              aria-selected={i === picked}
              className={i === picked ? 'picked' : ''}
              onMouseEnter={() => setPick(i)}
              // Not click: the press would first take the focus out of the text.
              onMouseDown={(e) => {
                e.preventDefault();
                run(o.text);
              }}
            >
              <span className="textbar-name">/{o.text}</span>
              {o.hint && <span className="textbar-args">{o.hint}</span>}
              <span className="textbar-desc">{o.desc}</span>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={ref}
        className="textbar-input"
        rows={1}
        value={text}
        onChange={(e) => {
          setRecall(null);
          change(e.target.value);
        }}
        onKeyDown={onKeyDown}
        onMouseDown={vim.onMouseDown}
        data-vim={vim.status?.mode}
        placeholder="受付 -> 審査 -> 承認    箇条書きやMermaidも可。/ でコマンド"
        aria-label="文字で図を描く"
        spellCheck={false}
      />
      <VimBadge status={vim.status} />
      <span className="textbar-keys">
        {vim.status && vim.status.mode !== 'insert'
          ? 'Enter 描く · i 入力に戻る · Esc 閉じる'
          : 'Enter 描く · Shift+Enter 改行 · Tab 字下げ'}
      </span>
      <button className="textbar-close" onClick={onClose} title="閉じる (Esc)" aria-label="閉じる">
        ✕
      </button>
    </div>
  );
}
