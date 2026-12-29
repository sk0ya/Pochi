import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, ReactNode } from 'react';
import type { RecentFile } from '../App';
import type { ExportTheme } from '../model/svg';
import { ShapeIcon } from './ShapeIcons';
import { TOOL_KEYS } from '../state/reducer';
import type { Action, EditorState, MouseTool } from '../state/reducer';

// The shape tools use the drawn icons (see ShapeIcons.tsx); the rest stay text glyphs, none of
// which is confusable with another.
type ToolDef = [MouseTool, ReactNode, string, string];
const TOOLS: ToolDef[] = [
  ['select', '⬚', 'Select', '選択・移動。空白をドラッグで範囲選択、クリックで図形を追加'],
  ['hand', <HandIcon />, 'Hand', 'ドラッグで画面を動かす。選択中の図形はそのまま動かせる(どのツールでもホイール・Space+ドラッグで動く)'],
  ['sketch', '✏', 'Auto', '手描きで図形を自動判定(丸→楕円、角→四角、三角→三角形)'],
  ['pen', '〰', 'Pen', '手描き線をそのまま残す(図形に変換しない)'],
  ['rect', <ShapeIcon kind="rect" />, 'Rect', 'ドラッグで四角を描く (r)'],
  ['ellipse', <ShapeIcon kind="ellipse" />, 'Ellipse', 'ドラッグで楕円を描く (e)'],
  ['diamond', <ShapeIcon kind="diamond" />, 'Diamond', 'ドラッグでひし形を描く (q)'],
  ['triangle', <ShapeIcon kind="triangle" />, 'Triangle', 'ドラッグで三角形を描く (g)。向きは右クリックメニューで変更'],
  ['frame', <ShapeIcon kind="frame" />, 'Frame', 'ドラッグでフレーム(コンテナ)を描く (o)。移動すると内側の図形も一緒に動く'],
  ['arrow', '→', 'Arrow', '図形から図形へドラッグで矢印 (a)'],
  ['text', 'T', 'Text', 'クリックでテキスト (t)'],
];

/** The bar's tool slots, left to right. Tools that do much the same job share one slot, which
 * shows the one used last. */
const TOOL_SLOTS: MouseTool[][] = [
  ['select'],
  ['hand'],
  ['sketch', 'pen'],
  ['rect', 'ellipse', 'diamond', 'triangle', 'frame'],
  ['arrow'],
  ['text'],
];

const toolDef = (tool: MouseTool) => TOOLS.find(([t]) => t === tool)!;
const toolTitle = ([tool, , name, desc]: ToolDef) => `${name} (${TOOL_KEYS[tool].join(' / ')}) — ${desc}`;

function HandIcon() {
  return (
    <svg className="toolbar-action-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M6.5 10.5V5a1.25 1.25 0 0 1 2.5 0v4V3.6a1.25 1.25 0 0 1 2.5 0V9 4.6a1.25 1.25 0 0 1 2.5 0V10 6.8a1.25 1.25 0 0 1 2.5 0V12a5.5 5.5 0 0 1-5.5 5.5c-2.300 0-3.500-.9-4.600-2.600L3.400 11.700a1.300 1.300 0 0 1 2.100-1.500Z" />
    </svg>
  );
}

function TextBarIcon() {
  return (
    <svg className="toolbar-action-icon" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="2.25" y="3.25" width="15.5" height="13.5" rx="2" />
      <path d="m5.500 7.500 2.500 2.500-2.500 2.500M10 13h4.500" />
    </svg>
  );
}

function TidyIcon() {
  return (
    <svg className="toolbar-action-icon" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="2" y="7.25" width="5.5" height="5.5" rx="1" />
      <rect x="12.5" y="2.5" width="5.5" height="5.5" rx="1" />
      <rect x="12.5" y="12" width="5.5" height="5.5" rx="1" />
      <path d="M7.5 10H10M12.500 5.250H10v9.500h2.500" />
    </svg>
  );
}

function ImageAddIcon() {
  return (
    <svg className="toolbar-action-icon image-add-icon" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="2.25" y="3.25" width="15.5" height="13.5" rx="2" />
      <circle cx="6.5" cy="7.5" r="1.5" />
      <path d="m3.5 14 4.25-4 3 2.75 2.25-2 3.5 3.25" />
    </svg>
  );
}

function PngCopyIcon() {
  return (
    <svg className="toolbar-action-icon" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="6.5" y="6.5" width="10.5" height="10.5" rx="1.5" />
      <path d="M13.5 4.5V4A1.5 1.5 0 0 0 12 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h.5" />
    </svg>
  );
}

/** Closes `menu` on outside click or Escape. Shared by every toolbar dropdown. */
function useCloseOnOutside(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ref, onClose]);
}

/** A button with a menu under it. The outside-click ref covers the button too, so that pressing
 * it again closes the menu rather than closing and reopening it. */
function Dropdown({
  label,
  title,
  className,
  menuClass = '',
  before,
  children,
}: {
  label: ReactNode;
  title: string;
  className?: string;
  menuClass?: string;
  /** Sits left of the button, under the same anchor. */
  before?: ReactNode;
  /** Gets a wrapper that closes the menu and then runs the item's action. */
  children: (run: (fn: () => void) => () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useCloseOnOutside(ref, close);
  const run = (fn: () => void) => () => {
    close();
    fn();
  };
  return (
    <span className="menu-anchor" ref={ref}>
      {before}
      <button className={className} onClick={() => setOpen((v) => !v)} title={title} aria-label={title} aria-expanded={open}>
        {label}
      </button>
      {open && <div className={`context-menu file-menu ${menuClass}`}>{children(run)}</div>}
    </span>
  );
}

/** One slot of the bar: a tool, or several behind a ▾ (see {@link TOOL_SLOTS}). */
function ToolSlot({ tools, current, onPick }: { tools: MouseTool[]; current: MouseTool; onPick: (tool: MouseTool) => void }) {
  const [last, setLast] = useState(tools[0]);
  const active = tools.includes(current);
  // Followed here rather than in the click handler, since keys change the tool as well.
  if (active && last !== current) setLast(current);
  const shown = toolDef(active ? current : last);
  const button = (
    <button
      className={`icon-btn${active ? ' active' : ''}`}
      onClick={() => onPick(shown[0])}
      title={toolTitle(shown)}
    >
      {shown[1]}
    </button>
  );
  if (tools.length === 1) return button;
  return (
    <Dropdown
      before={button}
      label="▾"
      className="tool-more"
      title={`ほかのツール: ${tools.map((t) => toolDef(t)[2]).join('・')}`}
    >
      {(run) =>
        tools.map((t) => {
          const def = toolDef(t);
          return (
            <button key={t} className={`menu-row${t === current ? ' active' : ''}`} onClick={run(() => onPick(t))} title={def[3]}>
              <span className="menu-icon">{def[1]}</span>
              {def[2]}
              <span className="menu-key">{TOOL_KEYS[t].join(' / ')}</span>
            </button>
          );
        })
      }
    </Dropdown>
  );
}

/** "File ▾" dropdown: new/open/save/export actions plus recent-files history.
 * Recent files only ever has entries when `isDesktop` (see RecentFile in App.tsx) - a
 * path-backed history makes no sense against a browser's file-input picker, which can't
 * be reopened without a fresh user gesture. */
function FileMenu({
  onNew,
  onOpen,
  onSave,
  onExportSvg,
  onExportExcalidraw,
  onCopyText,
  onShare,
  recentFiles,
  onOpenRecent,
  onRemoveRecent,
  canOpenFiles,
  run,
}: {
  onNew: () => void;
  onOpen: () => void;
  onSave: () => void;
  onExportSvg: () => void;
  onExportExcalidraw: () => void;
  onCopyText: (format: 'mermaid' | 'outline') => void;
  onShare: () => void;
  recentFiles: RecentFile[];
  onOpenRecent: (path: string) => void;
  onRemoveRecent: (path: string) => void;
  /** False when the host owns the open file (see hostOwnsDoc in App.tsx): choosing which
   * file is open is then the host's job, so New/Open/recent are hidden rather than dead. */
  canOpenFiles: boolean;
  run: (fn: () => void) => () => void;
}) {
  return (
    <>
      {canOpenFiles && (
        <>
          <button onClick={run(onNew)} title=":new — 新規作成">New</button>
          <button onClick={run(onOpen)} title=":o — Pochi (.pochi.json) / Excalidraw (.excalidraw) を開く">
            Open...
          </button>
          {recentFiles.length > 0 && (
            <>
              <div className="context-sep" />
              <div className="context-label">最近使ったファイル</div>
              {recentFiles.map((f) => (
                <div key={f.path} className="recent-item">
                  <button title={f.path} onClick={run(() => onOpenRecent(f.path))}>
                    {f.name}
                  </button>
                  <button className="recent-remove" title="一覧から削除" onClick={() => onRemoveRecent(f.path)}>
                    ✕
                  </button>
                </div>
              ))}
            </>
          )}
          <div className="context-sep" />
        </>
      )}
      <button onClick={run(onSave)} title=":w / Ctrl+S">Save</button>
      <button onClick={run(onExportSvg)} title="/svg">Export SVG</button>
      <button onClick={run(onExportExcalidraw)} title=":export excalidraw — .excalidraw として書き出す">
        Export Excalidraw
      </button>
      <div className="context-sep" />
      <button onClick={run(() => onCopyText('mermaid'))} title=":mermaid — 選択範囲、なければ全体をMermaidのflowchartとしてコピー">
        Copy as Mermaid
      </button>
      <button onClick={run(() => onCopyText('outline'))} title=":outline — 選択範囲、なければ全体を箇条書きとしてコピー">
        Copy as 箇条書き
      </button>
      <div className="context-sep" />
      <button onClick={run(onShare)} title=":share — 共有URLをクリップボードにコピー">
        Share
      </button>
    </>
  );
}

export function Toolbar({
  state,
  dispatch,
  viewport,
  onNew,
  onSave,
  onOpen,
  onExportSvg,
  onExportExcalidraw,
  onCopyText,
  onCopyPng,
  onImportImage,
  onShare,
  onPresent,
  theme,
  onToggleTheme,
  recentFiles,
  onOpenRecent,
  onRemoveRecent,
  textBarOpen,
  onToggleTextBar,
  canOpenFiles,
  collab,
  onToggleCollab,
}: {
  state: EditorState;
  dispatch: Dispatch<Action>;
  /** The canvas's live on-screen size — Fit has to frame the content in *that* box, not the
   * window's (see the comment on `viewport` in App.tsx). */
  viewport: () => { screenW: number; screenH: number };
  onNew: () => void;
  onSave: () => void;
  onOpen: () => void;
  onExportSvg: () => void;
  onExportExcalidraw: () => void;
  onCopyText: (format: 'mermaid' | 'outline') => void;
  onCopyPng: () => void;
  onImportImage: () => void;
  onShare: () => void;
  onPresent: () => void;
  theme: ExportTheme;
  onToggleTheme: () => void;
  recentFiles: RecentFile[];
  onOpenRecent: (path: string) => void;
  onRemoveRecent: (path: string) => void;
  textBarOpen: boolean;
  onToggleTextBar: () => void;
  /** See FileMenu: false hides New/Open/recent because the host chooses the file. */
  canOpenFiles: boolean;
  /** Active collab room, if any; `peers` counts the *other* participants, and `locked`
   * says the room was started with a password. */
  collab: { roomId: string; locked: boolean; peers: number } | null;
  onToggleCollab: () => void;
}) {
  const collabTitle = collab
    ? `共同編集中 (room: ${collab.roomId}, 他${collab.peers}人, ${
        collab.locked ? 'パスワードあり' : 'パスワードなし'
      }) — クリックで終了 (/collab off)`
    : '共同編集を開始 — パスワードあり/なしを選んでP2Pルームを作り、URLをコピーする (/collab)';
  return (
    <div className="toolbar">
      <span className="brand">Pochi</span>
      <Dropdown label="File ▾" title="File — 新規作成・開く・保存・書き出し・コピー・共有">
        {(run) => (
          <FileMenu
            onNew={onNew}
            onOpen={onOpen}
            onSave={onSave}
            onExportSvg={onExportSvg}
            onExportExcalidraw={onExportExcalidraw}
            onCopyText={onCopyText}
            onShare={onShare}
            recentFiles={recentFiles}
            onOpenRecent={onOpenRecent}
            onRemoveRecent={onRemoveRecent}
            canOpenFiles={canOpenFiles}
            run={run}
          />
        )}
      </Dropdown>
      <span className="sep" />
      {TOOL_SLOTS.map((tools) => (
        <ToolSlot
          key={tools[0]}
          tools={tools}
          current={state.tool}
          onPick={(tool) => dispatch({ type: 'SET_TOOL', tool })}
        />
      ))}
      <span className="sep" />
      <button className="icon-btn" onClick={() => dispatch({ type: 'UNDO' })} title="Undo (Ctrl+Z)">
        ↶
      </button>
      <button className="icon-btn" onClick={() => dispatch({ type: 'REDO' })} title="Redo (Ctrl+R / Ctrl+Y)">
        ↷
      </button>
      <span className="spacer" />
      {/* Only while a room is open: that others are in the drawing has to stay in sight. */}
      {collab && (
        <button className="collab-on" onClick={onToggleCollab} title={collabTitle}>
          {`👥${collab.locked ? '🔒' : ''} ${collab.peers + 1}`}
        </button>
      )}
      <button
        className="png-copy-btn"
        onClick={onCopyPng}
        title="PNGコピー — 選択範囲を画像としてコピー。未選択時は全体 (/png / Ctrl+Alt+C)"
        aria-label="PNGとしてコピー"
      >
        <PngCopyIcon />
        <span>PNG</span>
      </button>
      <button
        className="icon-btn"
        onClick={onPresent}
        title="発表 (Ctrl+Enter) — フレームを1枚ずつ全画面で見せる。フレームを選んでいればそこから"
        aria-label="発表"
      >
        ▶
      </button>
      <Dropdown label="⋯" title="その他" className="icon-btn" menuClass="align-right">
        {(run) => (
          <>
            <button className="menu-row" onClick={run(onImportImage)} title="ファイルを選んで配置。貼り付けでも置ける">
              <span className="menu-icon"><ImageAddIcon /></span>
              画像を追加
            </button>
            <button
              className={`menu-row${textBarOpen ? ' active' : ''}`}
              onClick={run(onToggleTextBar)}
              title="画面の下に入力欄を出す。「受付 -> 審査」、箇条書き、Mermaid、/ でコマンド"
            >
              <span className="menu-icon"><TextBarIcon /></span>
              文字で描く
              <span className="menu-key">Ctrl+K</span>
            </button>
            <button
              className="menu-row"
              onClick={run(() => dispatch({ type: 'TIDY' }))}
              title="矢印の向きに沿って並べ直す。選択範囲だけ、未選択なら全体 (/tidy)"
            >
              <span className="menu-icon"><TidyIcon /></span>
              自動整形
            </button>
            <button className="menu-row" onClick={run(() => dispatch({ type: 'FIT', ...viewport() }))} title="/fit">
              <span className="menu-icon">⤢</span>
              全体を画面に収める
            </button>
            <div className="context-sep" />
            {!collab && (
              <button className="menu-row" onClick={run(onToggleCollab)} title={collabTitle}>
                <span className="menu-icon">👥</span>
                共同編集を始める
              </button>
            )}
            <button
              className="menu-row"
              onClick={run(onToggleTheme)}
              title="画面と書き出しのテーマを切替 (/theme)。書き出しのみ変えるなら /svg dark / /png light"
            >
              <span className="menu-icon">{theme === 'dark' ? '☀' : '🌙'}</span>
              {theme === 'dark' ? 'ライトテーマにする' : 'ダークテーマにする'}
            </button>
            <button
              className="menu-row"
              onClick={run(() => dispatch({ type: 'SET_VIM', on: !state.vim }))}
              title="文字を編集するときにVimのキーを使う (/vim on・/vim off)。図形の操作は変わらない"
            >
              <span className="menu-icon">{state.vim ? '✓' : ''}</span>
              文字編集でVimのキーを使う
            </button>
          </>
        )}
      </Dropdown>
      <button className="icon-btn" onClick={() => dispatch({ type: 'TOGGLE_HELP' })} title="Help (?)">
        ?
      </button>
    </div>
  );
}
