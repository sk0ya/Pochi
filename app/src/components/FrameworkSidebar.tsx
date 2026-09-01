import type { Dispatch } from 'react';
import { buildBoard, FRAMEWORKS, FRAMEWORK_DRAG_MIME } from '../model/frameworks';
import { exportSvg } from '../model/svg';
import type { ExportTheme } from '../model/svg';
import type { Action } from '../state/reducer';

/** Framework-insert panel (opened from ActivityBar.tsx). The frames people reach for at work —
 * Pros/Cons, KPT, 議事録, 緊急度×重要度, … — as ready-to-place empty tables.
 *
 * Same interaction as the template panel next to it: cards show a live SVG preview (reusing
 * the same exportSvg the app uses for :svg/:png, so the thumbnail is never out of sync with
 * what actually gets inserted), drag one onto the canvas to place it there, or click to insert
 * at the cursor. The board arrives empty on purpose — the text is typed into it on the canvas,
 * not into this panel. One card per row, unlike the template panel's two: a board is wide, and
 * a thumbnail at half the panel's width would show nothing legible. */
export function FrameworkSidebar({ theme, dispatch }: { theme: ExportTheme; dispatch: Dispatch<Action> }) {
  return (
    <div className="framework-sidebar">
      <div className="sidebar-title">フレーム</div>
      <div className="framework-grid">
        {FRAMEWORKS.map((fw) => {
          const board = buildBoard(fw);
          const svg = exportSvg({ shapes: board.shapes, connectors: board.connectors }, theme);
          return (
            <div
              key={fw.id}
              className="framework-card"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(FRAMEWORK_DRAG_MIME, fw.id);
                e.dataTransfer.effectAllowed = 'copy';
              }}
              onClick={() => dispatch({ type: 'INSERT_FRAMEWORK', frameworkId: fw.id })}
              title={`${fw.name} — ${fw.description}。ドラッグしてキャンバスに配置、またはクリックでカーソル位置に挿入`}
            >
              <div className="framework-thumb" dangerouslySetInnerHTML={{ __html: svg }} />
              <div className="framework-card-name">{fw.name}</div>
              <div className="framework-card-note">{fw.description}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
