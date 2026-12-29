import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { isDesktop } from '../bridge';
import type { Command } from '../commands';
import { helpTabs, keyParts, searchHelp, type HelpGroup, type HelpItem } from '../help';

const START = 'start';
const ALL = 'all';

function Keys({ combo }: { combo: string }) {
  return (
    <span className="help-combo">
      {keyParts(combo).map((k, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="help-plus">+</span>}
          <kbd>{k}</kbd>
        </Fragment>
      ))}
    </span>
  );
}

function Item({ item }: { item: HelpItem }) {
  return (
    <li className="help-item">
      <div className="help-what">
        {item.what}
        {item.note && <div className="help-note">{item.note}</div>}
      </div>
      <div className="help-how">
        {item.how?.map((h) => <span key={h} className="help-gesture">{h}</span>)}
        {item.keys?.map((k) => <Keys key={k} combo={k} />)}
      </div>
    </li>
  );
}

function Groups({ groups }: { groups: HelpGroup[] }) {
  return groups.map((g) => (
    <section key={g.title} className="help-group">
      <h4>{g.title}</h4>
      <ul>{g.items.map((i) => <Item key={i.what} item={i} />)}</ul>
    </section>
  ));
}

const pointer = (x: number, y: number) => (
  <path className="pic-pointer" d="M0 0V15L4 11.5L6.5 17L9 16L6.5 10.5H11.5Z" transform={`translate(${x} ${y})`} />
);

/** The first things to know, each a picture and the tab with the rest. */
const STEPS: Array<{ title: string; body: ReactNode; tab: string; pic: ReactNode }> = [
  {
    title: '図形を置く',
    body: '空白をクリックして、出てきた候補から選ぶ',
    tab: 'draw',
    pic: (
      <>
        <rect className="pic-menu" x="52" y="14" width="96" height="28" rx="6" />
        <rect className="pic-shape" x="61" y="22" width="16" height="12" rx="2" />
        <ellipse className="pic-shape" cx="100" cy="28" rx="9" ry="6.5" />
        <path className="pic-shape" d="M131 20L140 28L131 36L122 28Z" />
        {pointer(70, 46)}
      </>
    ),
  },
  {
    title: '文字を書く',
    body: <>図形をダブルクリック。<kbd>Enter</kbd> で確定、改行は <kbd>Shift</kbd>+<kbd>Enter</kbd></>,
    tab: 'text',
    pic: (
      <>
        <rect className="pic-shape" x="55" y="17" width="90" height="42" rx="4" />
        <text x="98" y="43">受付</text>
        <path className="pic-caret" d="M116 29V47" />
      </>
    ),
  },
  {
    title: 'つなげて増やす',
    body: '図形にマウスを乗せ、緑の点をクリック。ドラッグなら別の図形へ',
    tab: 'connect',
    pic: (
      <>
        <rect className="pic-shape" x="18" y="22" width="58" height="32" rx="4" />
        <rect className="pic-shape pic-new" x="124" y="22" width="58" height="32" rx="4" />
        <path className="pic-line" d="M84 38H121M114 33L121 38L114 43" />
        <circle className="pic-dot" cx="80" cy="38" r="4.5" />
        {pointer(81, 41)}
      </>
    ),
  },
  {
    title: '文字から図を作る',
    body: <><kbd>Ctrl</kbd>+<kbd>K</kbd> を押して <code>受付 -&gt; 審査 -&gt; 承認</code> と書く</>,
    tab: 'text-diagram',
    pic: (
      <>
        {['受付', '審査', '承認'].map((t, i) => (
          <Fragment key={t}>
            <rect className="pic-shape" x={12 + i * 64} y="24" width="46" height="28" rx="4" />
            <text x={35 + i * 64} y="43">{t}</text>
            {i > 0 && <path className="pic-line" d={`M${i * 64 - 4} 38H${i * 64 + 9}M${i * 64 + 4} 34L${i * 64 + 9} 38L${i * 64 + 4} 42`} />}
          </Fragment>
        ))}
      </>
    ),
  },
  {
    title: '画面を動かす',
    body: <>ホイールで上下、<kbd>Space</kbd>+ドラッグで自由に。<kbd>Ctrl</kbd>+ホイールで拡大</>,
    tab: 'view',
    pic: (
      <>
        <rect className="pic-shape" x="84" y="28" width="32" height="20" rx="3" />
        <path className="pic-line" d="M100 20V6M95 11L100 6L105 11M100 56V70M95 65L100 70L105 65M76 38H56M61 33L56 38L61 43M124 38H144M139 33L144 38L139 43" />
      </>
    ),
  },
  {
    title: '画像で渡す',
    body: <><kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>C</kbd> でコピーして、資料やチャットに貼る</>,
    tab: 'share',
    pic: (
      <>
        <rect className="pic-shape" x="28" y="16" width="56" height="44" rx="4" />
        <path className="pic-line" d="M34 52L48 36L58 46L66 39L78 52M92 38H114M108 33L114 38L108 43" />
        <rect className="pic-menu" x="124" y="12" width="48" height="52" rx="4" />
        <path className="pic-line" d="M132 22H164M132 29H156" />
        <rect className="pic-shape pic-new" x="132" y="36" width="32" height="20" rx="2" />
      </>
    ),
  },
];

const BASICS: HelpItem[] = [
  { what: '元に戻す', keys: ['Ctrl+Z'] },
  { what: 'やめる・選択を外す', keys: ['Esc'] },
  { what: '削除', keys: ['Delete'] },
  { what: '複製', keys: ['Ctrl+D'] },
  { what: 'コマンドを打つ', keys: ['/'] },
  { what: 'このヘルプ', keys: ['?'] },
];

function Start({ onOpen }: { onOpen: (tab: string) => void }) {
  return (
    <>
      <div className="help-steps">
        {STEPS.map((s) => (
          <button key={s.tab} className="help-step" onClick={() => onOpen(s.tab)}>
            <svg viewBox="0 0 200 76" aria-hidden="true">{s.pic}</svg>
            <strong>{s.title}</strong>
            <span>{s.body}</span>
            <em>くわしく ›</em>
          </button>
        ))}
      </div>
      <section className="help-group help-basics">
        <h4>これだけ覚えれば大丈夫</h4>
        <ul>{BASICS.map((i) => <Item key={i.what} item={i} />)}</ul>
      </section>
    </>
  );
}

export function HelpOverlay({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [tab, setTab] = useState(START);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tabs = useMemo(() => helpTabs(commands, isDesktop), [commands]);
  const searching = query.trim() !== '';
  const shown = searching ? searchHelp(tabs, query) : tab === ALL ? tabs : tabs.filter((t) => t.id === tab);

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    // Not returned: newer browsers give a promise, which React would take for a cleanup.
    bodyRef.current?.scrollTo(0, 0);
  }, [tab, query]);

  const openTab = (id: string) => {
    setQuery('');
    setTab(id);
  };

  // The app's own key handling leaves fields alone, so closing from here is up to the field.
  const onSearchKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const body = bodyRef.current;
    const page = (body?.clientHeight ?? 0) * 0.9;
    const scroll = { ArrowDown: 48, ArrowUp: -48, PageDown: page, PageUp: -page }[e.key];
    if (e.key === 'Escape' && query) setQuery('');
    else if (e.key === 'Escape' || (e.key === '?' && !query)) onClose();
    else if (scroll) body?.scrollBy(0, scroll);
    else if (e.ctrlKey && ['s', 'o', 'd', 'f'].includes(e.key)) { /* not the browser's dialogs */ }
    else return;
    e.preventDefault();
  };

  return (
    <div className="help-overlay" onClick={onClose}>
      <div className="help-panel" role="dialog" aria-modal="true" aria-label="ヘルプ" onClick={(e) => e.stopPropagation()}>
        <header className="help-head">
          <h2>使い方</h2>
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="やりたいこと・キーで検索(例: 複製、Ctrl+G)"
            aria-label="ヘルプを検索"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
          />
          <button className="help-close" onClick={onClose} title="閉じる (Esc)" aria-label="閉じる">✕</button>
        </header>
        <div className="help-main">
          <nav className="help-tabs">
            {[{ id: START, label: 'はじめに' }, ...tabs, { id: ALL, label: 'すべて' }].map((t) => (
              <button
                key={t.id}
                className={!searching && t.id === tab ? 'active' : ''}
                aria-current={!searching && t.id === tab ? 'page' : undefined}
                onClick={() => openTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <div className="help-body" ref={bodyRef}>
            {!searching && tab === START ? (
              <Start onOpen={openTab} />
            ) : (
              shown.map((t) => (
                <div key={t.id} className="help-section">
                  {(searching || tab === ALL) && <h3>{t.label}</h3>}
                  <Groups groups={t.groups} />
                </div>
              ))
            )}
            {searching && !shown.length && <p className="help-none">「{query.trim()}」は見つかりませんでした</p>}
          </div>
        </div>
        <footer className="help-foot">
          <kbd>?</kbd> でいつでも開く<span>·</span><kbd>Esc</kbd> で閉じる
        </footer>
      </div>
    </div>
  );
}
