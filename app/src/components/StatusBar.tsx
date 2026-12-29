import { useEffect, useRef } from 'react';
import type { Dispatch } from 'react';
import { GRID } from '../model/types';
import type { Action, EditorState } from '../state/reducer';

export function StatusBar({
  state,
  dispatch,
  onSearch,
  viewportCenter,
}: {
  state: EditorState;
  dispatch: Dispatch<Action>;
  /** Goes to the match nearest the last place clicked. */
  onSearch: () => void;
  /** Centre of the canvas in its own coordinates — the anchor the zoom reset holds still (see
   * the comment on `viewport` in App.tsx for why the window's centre is the wrong point). */
  viewportCenter: () => { x: number; y: number };
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state.mode === 'search') inputRef.current?.focus();
  }, [state.mode]);

  if (state.mode === 'search') {
    return (
      <div className="statusbar">
        <span className="cmd-colon">検索</span>
        <input
          ref={inputRef}
          className="cmd-input"
          value={state.search}
          onChange={(e) => dispatch({ type: 'SEARCH_SET', text: e.target.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              onSearch();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              dispatch({ type: 'SEARCH_CLOSE' });
            }
            e.stopPropagation();
          }}
          spellCheck={false}
        />
      </div>
    );
  }

  return (
    <div className="statusbar">
      <span className="msg">{state.msg}</span>
      <span className="spacer" />
      <span className="meta">{state.fileName ?? '[No Name]'}</span>
      <span className="meta">
        {Math.round(state.cursor.x / GRID)},{Math.round(state.cursor.y / GRID)}
      </span>
      <button
        className="zoom-btn"
        onClick={() => dispatch({ type: 'RESET_ZOOM', center: viewportCenter() })}
        title="クリックで100%にリセット"
      >
        {Math.round(state.view.scale * 100)}%
      </button>
    </div>
  );
}
