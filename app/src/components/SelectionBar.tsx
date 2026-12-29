import { useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, ReactNode } from 'react';
import { bboxOf, connectorPath, findConnector, findShape, groupIdOf, groupMembers, isSelfLoop } from '../model/doc';
import { PALETTE } from '../model/palette';
import type { Action, EditorState } from '../state/reducer';
import {
  ARROW_DIRECTIONS,
  CONNECTOR_ROUTINGS,
  FILLABLE_KINDS,
  FONT_SIZES,
  SHAPE_KINDS,
} from './ContextMenu';

/** Clear of the selection by more than the connect dots float (CONNECT_DOT_OFFSET in
 * Canvas.tsx), so the bar never covers the top one. */
const GAP = 34;
const MARGIN = 8;

type Panel = 'color' | 'kind' | 'arrow';

/** The handful of adjustments people make right after selecting something, next to it. The
 * full set stays in the right-click menu and the properties sidebar. Hidden while anything is
 * being dragged, typed or drawn, so it only shows up when there's a decision to make. */
export function SelectionBar({ state, dispatch }: { state: EditorState; dispatch: Dispatch<Action> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const { doc, view, selectedIds: ids } = state;
  const visible =
    !state.vim &&
    state.mode === 'normal' &&
    ids.length > 0 &&
    !state.base &&
    !state.marquee &&
    !state.sketch &&
    !state.contextMenu;

  const shapes = ids.map((id) => findShape(doc, id)).filter((s) => !!s);
  const connectors = ids.map((id) => findConnector(doc, id)).filter((c) => !!c);
  const key = ids.join();

  // A panel left open belongs to the selection it was opened for.
  useLayoutEffect(() => setPanel(null), [key, visible]);

  useLayoutEffect(() => {
    const el = ref.current;
    const wrap = el?.parentElement;
    if (!visible || !el || !wrap) return;
    const box = shapes.length
      ? bboxOf(doc, ids)
      : connectors.length
        ? boundsOf(connectors.flatMap((c) => connectorPath(doc, c)))
        : null;
    if (!box) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const left = (box.x + box.w / 2) * view.scale + view.x - w / 2;
    const above = box.y * view.scale + view.y - GAP - h;
    const below = (box.y + box.h) * view.scale + view.y + GAP;
    const top = above >= MARGIN ? above : below + h + MARGIN <= wrap.clientHeight ? below : MARGIN;
    const next = {
      left: Math.round(Math.max(MARGIN, Math.min(left, wrap.clientWidth - w - MARGIN))),
      top: Math.round(top),
    };
    setPos((p) => (p && p.left === next.left && p.top === next.top ? p : next));
  });

  if (!visible || (!shapes.length && !connectors.length)) return null;

  const one = shapes.length === 1 && !connectors.length ? shapes[0] : undefined;
  const oneConn = connectors.length === 1 && !shapes.length ? connectors[0] : undefined;
  const fillable = shapes.filter((s) => FILLABLE_KINDS.has(s.kind));
  const allFilled = fillable.length > 0 && fillable.every((s) => s.filled);
  const color = (one ?? oneConn)?.color;
  const fontSize = (one ?? oneConn)?.fontSize ?? (one || oneConn ? 'm' : undefined);
  const gid = groupIdOf(doc, ids[0]);
  const members = gid ? groupMembers(doc, gid) : [];
  const isGroup = members.length === ids.length && members.every((m) => ids.includes(m));

  const button = (title: string, content: ReactNode, onClick: () => void, active = false) => (
    <button
      key={title}
      className={`direction-swatch${active ? ' active' : ''}`}
      title={title}
      aria-label={title}
      onClick={onClick}
    >
      {content}
    </button>
  );
  const toggle = (p: Panel) => () => setPanel((cur) => (cur === p ? null : p));
  const pick = (action: Action) => () => {
    dispatch(action);
    setPanel(null);
  };

  return (
    <div
      ref={ref}
      className="selection-bar"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
      // Keeps the focus on the selected item, so typing still goes into it afterwards.
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        className="color-swatch"
        style={{ background: color ?? 'var(--shape-stroke)' }}
        title="色"
        aria-label="色"
        onClick={toggle('color')}
      />
      {fillable.length > 0 &&
        button(allFilled ? '塗りを外す' : '塗る', allFilled ? '▩' : '▢', () =>
          dispatch({ type: 'SET_FILLED', ids: fillable.map((s) => s.id), filled: !allFilled }), allFilled)}
      {one && one.kind !== 'image' && one.kind !== 'freedraw' &&
        button('図形の種類', SHAPE_KINDS.find(([k]) => k === one.kind)?.[1] ?? 'T', toggle('kind'), panel === 'kind')}
      {oneConn && button('線と矢印', '→', toggle('arrow'), panel === 'arrow')}
      <span className="bar-sep" />
      {FONT_SIZES.map(([size, icon, title]) =>
        button(`文字サイズ: ${title}`, icon, () => dispatch({ type: 'SET_FONT_SIZE', ids, fontSize: size }), fontSize === size),
      )}
      {ids.length > 1 && (
        <>
          <span className="bar-sep" />
          <button
            className="bar-text"
            title="Ctrl+G"
            onClick={() => dispatch({ type: isGroup ? 'UNGROUP' : 'GROUP' })}
          >
            {isGroup ? 'グループ解除' : 'グループ化'}
          </button>
        </>
      )}
      {panel && (
        <div className="selection-panel">
          {panel === 'color' && (
            <>
              <button
                className="color-swatch color-default"
                title="デフォルト"
                aria-label="デフォルト"
                onClick={pick({ type: 'SET_COLOR', ids, color: null })}
              />
              {PALETTE.map((p) => (
                <button
                  key={p.key}
                  className="color-swatch"
                  style={{ background: p.hex }}
                  title={p.label}
                  aria-label={p.label}
                  onClick={pick({ type: 'SET_COLOR', ids, color: p.hex })}
                />
              ))}
            </>
          )}
          {panel === 'kind' && one &&
            SHAPE_KINDS.map(([kind, icon, title]) =>
              button(title, icon, pick({ type: 'SET_SHAPE_KIND', ids: [one.id], kind }), one.kind === kind),
            )}
          {panel === 'arrow' && oneConn && (
            <>
              {!isSelfLoop(oneConn) &&
                CONNECTOR_ROUTINGS.map(([routing, icon, title]) =>
                  button(
                    title,
                    icon,
                    pick({ type: 'SET_CONNECTOR_ROUTING', id: oneConn.id, routing }),
                    (oneConn.routing ?? 'straight') === routing,
                  ),
                )}
              {button(
                oneConn.dashed ? '実線にする' : '点線にする',
                '╌╌',
                pick({ type: 'SET_CONNECTOR_DASHED', id: oneConn.id, dashed: !oneConn.dashed }),
                oneConn.dashed,
              )}
              {ARROW_DIRECTIONS.map(([dir, icon, title]) =>
                button(
                  title,
                  icon,
                  pick({ type: 'SET_CONNECTOR_ARROW_DIRECTION', id: oneConn.id, arrowDirection: dir }),
                  (oneConn.arrowDirection ?? 'end') === dir,
                ),
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function boundsOf(pts: { x: number; y: number }[]) {
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
