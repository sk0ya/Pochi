import { useEffect, useRef, useState } from 'react';
import type { Dispatch } from 'react';
import {
  connectorLabelPos,
  findShape,
  inscribedBox,
  labelBox,
  LABEL_PAD_Y,
  labelMaxWidth,
  wrapLabel,
} from '../model/doc';
import { FONT_LINE_H, FONT_SIZE_PX } from '../model/types';
import type { LoopSide } from '../model/types';
import { flowKey, isTextEntry } from '../dom';
import { TEXT_START_BOX } from '../state/reducer';
import type { Action, EditorState } from '../state/reducer';
import { useVimText, VimBadge } from './useVimText';

/** Border + padding of `.text-edit` in styles.css, in screen px. Under the global
 * `box-sizing: border-box` this chrome eats into the textarea's *text* area, so the element is
 * drawn inflated by this much on every side: what's left for the text then matches the world
 * box exactly, instead of being ~11px narrower and wrapping text the box was grown to fit.
 * Screen px rather than world px on purpose — the chrome doesn't scale with the zoom. */
const CHROME_PX = 5.5;

/** Default edit box for a connector label, which has no shape to take a size from. */
const CONNECTOR_BOX_W = 160;
const CONNECTOR_BOX_H = 40;

/** Textarea floated over the shape being edited (insert mode).
 *
 * With vim mode off it is also there — focused but invisible — whenever exactly one item is
 * selected, so that simply starting to type writes into it. It has to be the *same* element
 * before and after that first keystroke: an IME starts composing in whatever has the focus, and
 * swapping in an editor at that point would lose the first character of anything typed in
 * Japanese. While armed it leaves every other key to the canvas (see isTextEntry in dom.ts).
 *
 * The shape picker arms it too, over the clicked point with no item behind it yet: typing
 * instead of picking a shape puts a text box there. Not the picker at the loose end of an arrow
 * just drawn, though: the arrow is selected then, and typing labels it. */
export function TextEditOverlay({
  state,
  dispatch,
  onFlowKey,
}: {
  state: EditorState;
  dispatch: Dispatch<Action>;
  /** Alt+hjkl pressed while writing: what's written has been committed by then. */
  onFlowKey: (flow: { side: LoopSide; grow: boolean }) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const editing = state.mode === 'insert';
  // The item just written in. It stays selected but isn't armed again until it's clicked:
  // having finished a label, the next letter is a shortcut (R for another box), not more text.
  const [finishedId, setFinishedId] = useState<string | null>(null);
  const only = state.selectedIds.length === 1 ? state.selectedIds[0] : null;
  const canArm = !state.vim && state.mode === 'normal' && !state.showHelp;
  const picker = canArm && state.contextMenu?.picker && !state.contextMenu.link ? state.contextMenu : null;
  const armedId = canArm && !picker && only !== finishedId ? only : null;
  const id = editing ? state.editingId : armedId;
  const shape = id ? findShape(state.doc, id) : undefined;
  const conn = id ? state.doc.connectors.find((c) => c.id === id) : undefined;
  // What's in the textarea right now, mirrored here only to size the box below. The textarea
  // itself stays uncontrolled (defaultValue): feeding the value back in on every keystroke
  // would put React between an IME and its own composition buffer.
  const [text, setText] = useState('');

  /** The text changed, by typing or by vim: the box follows. */
  const resize = (typed: string) => {
    setText(typed);
    dispatch({ type: 'INSERT_AUTOSIZE', label: typed });
  };
  const vim = useVimText(ref, state.vim, resize);

  // The value is uncontrolled, so a label changed from outside (undo, the sidebar, a peer)
  // needs a fresh textarea — but never in the middle of an edit, which would drop it.
  const label = shape?.label ?? conn?.label ?? '';
  const mount = useRef({ id, key: '' });
  // Set while typing over the picker is turning into a text box: that box's id is new, but the
  // textarea has to stay the one being typed in.
  const adopting = useRef(false);
  if (picker) {
    mount.current = { id: null, key: `picker:${picker.world.x},${picker.world.y}` };
  } else if (editing && adopting.current) {
    mount.current = { id, key: mount.current.key };
  } else if (!editing || mount.current.id !== id) {
    mount.current = { id, key: `${id}:${label}` };
  }
  const mountKey = mount.current.key;

  useEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    setText(ta.value);
    vim.start();
    // Arming is a convenience and never takes the focus away from a field in use.
    if (!editing && isTextEntry(document.activeElement)) return;
    ta.focus({ preventScroll: true });
    // Caret at the end, not the whole label selected. This editor opens over an *existing*
    // label as often as a fresh shape (double-click, `i`, F2, the context menu), and with
    // everything selected the first keystroke silently replaced a label the user only meant to
    // extend. Ctrl+A is still there for a deliberate replace.
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
    // Deliberately not on `editing`: armed → editing keeps the element, caret and all.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mountKey]);

  // An armed editor the double-click's own press just took the focus from is the same element
  // when it turns into the real one, so the mount effect above doesn't run again for it.
  useEffect(() => {
    const ta = ref.current;
    if (editing && ta && document.activeElement !== ta) ta.focus({ preventScroll: true });
  }, [editing]);

  // Adopted: from here on it's an ordinary edit, and a move to another item (Tab) remounts.
  useEffect(() => {
    if (editing) adopting.current = false;
  }, [editing, id]);

  useEffect(() => {
    if (finishedId && only !== finishedId) setFinishedId(null);
  }, [finishedId, only]);
  // Only a click on the item itself arms it again; panning or using the toolbar in between
  // mustn't quietly turn the next shortcut into text. On release, not press: the press is what
  // ends an edit in progress (by blurring it).
  useEffect(() => {
    if (!finishedId) return;
    const clear = (e: MouseEvent) => {
      const on = e.target instanceof Element ? e.target.closest('[data-id]')?.getAttribute('data-id') : null;
      if (e.button === 0 && on === finishedId) setFinishedId(null);
    };
    window.addEventListener('mouseup', clear);
    return () => window.removeEventListener('mouseup', clear);
  }, [finishedId]);

  // Pressing on the canvas takes the focus off the armed editor even when the selection stays
  // the same (dragging the selected shape, clicking it again), so it's handed back afterwards.
  useEffect(() => {
    if (editing || !id) return;
    const refocus = () =>
      setTimeout(() => {
        if (!document.activeElement || document.activeElement === document.body) {
          ref.current?.focus({ preventScroll: true });
        }
      });
    window.addEventListener('mouseup', refocus);
    return () => window.removeEventListener('mouseup', refocus);
  }, [editing, id]);

  if (!picker && !shape && !conn) return null;

  const { view } = state;
  const fontSize = shape?.fontSize ?? conn?.fontSize;
  // Room the text typed so far needs, unwrapped — what a text shape and a connector label, the
  // two things here with no box around them to wrap to, size their edit box by. Every other kind
  // wraps instead (below), so it sizes off the wrapped lines rather than this.
  const need = labelBox(text, fontSize);
  let rect: { x: number; y: number; w: number; h: number };
  let textAlign: React.CSSProperties['textAlign'];
  if (picker) {
    // Where the text box will open, so an IME's candidate window comes up in the right place.
    const { w, h } = TEXT_START_BOX;
    rect = { x: picker.world.x - w / 2, y: picker.world.y - h / 2, w, h };
    textAlign = 'center';
  } else if (shape) {
    const inner = inscribedBox(shape);
    let w: number;
    let h: number;
    if (shape.kind === 'text') {
      // A text shape *is* its label and has no outline to stay inside: it just keeps getting
      // wider under the caret (see fitToLabel), so the box being typed into does too.
      w = Math.max(inner.w, need.w);
      h = Math.max(inner.h, need.h);
    } else {
      // Every other kind keeps its box and draws its label wrapped to the room that box gives
      // it (fitToLabel), so type at exactly that width — the same one shapeLabelLines draws at,
      // so the lines break here where they'll break once committed. Only the height grows, and
      // only so what's being typed stays visible: the shape underneath doesn't move.
      w = labelMaxWidth(shape);
      const lines = wrapLabel(text, w, fontSize);
      h = Math.max(inner.h, lines.length * FONT_LINE_H[fontSize ?? 'm'] + LABEL_PAD_Y * 2);
    }
    rect =
      shape.kind === 'frame'
        ? // A frame's label hangs off its top-left corner, so its box grows right/down from
          // there — growing around the centre would walk it off the corner it's anchored to.
          { ...inner, w, h }
        : shape.kind === 'text'
          ? // Its box grows right/down from the top-left as it's typed into (fitToLabel). Raw
            // Markdown can start out wider than the box, so opening it from the same corner
            // keeps the first keystroke from shifting the text sideways.
            { x: inner.x, y: inner.y, w, h }
          : // Everything else centres its label: grow around the centre, matching how the label
            // renders.
            { x: inner.x + (inner.w - w) / 2, y: inner.y - (h - inner.h) / 2, w, h };
    textAlign = shape.kind === 'frame' ? (shape.textAlign ?? 'left') : (shape.textAlign ?? 'center');
  } else {
    // connector label: small box on where the label renders, growing away from the
    // line on whichever side the label itself is anchored to (see connectorLabelPos)
    const pos = connectorLabelPos(state.doc, conn!);
    const w = Math.max(CONNECTOR_BOX_W, need.w);
    const h = Math.max(CONNECTOR_BOX_H, need.h);
    if (pos.anchor === 'start') {
      rect = { x: pos.x, y: pos.y - h / 2, w, h };
      textAlign = 'left';
    } else {
      rect = { x: pos.x - w / 2, y: pos.y - h / 2, w, h };
    }
  }
  const style: React.CSSProperties = {
    position: 'absolute',
    left: rect.x * view.scale + view.x - CHROME_PX,
    top: rect.y * view.scale + view.y - CHROME_PX,
    width: rect.w * view.scale + CHROME_PX * 2,
    height: rect.h * view.scale + CHROME_PX * 2,
    fontSize: FONT_SIZE_PX[fontSize ?? 'm'] * view.scale,
    // Same per-line height the canvas renders the label at, so the box measured from the text
    // (`labelBox`, which counts in FONT_LINE_H) is the box the text actually occupies here.
    lineHeight: `${FONT_LINE_H[fontSize ?? 'm'] * view.scale}px`,
    ...(textAlign ? { textAlign } : {}),
    ...(editing ? {} : { opacity: 0, pointerEvents: 'none' }),
  };

  /** First sign of typing into a merely selected item, or over the picker: from here on it's
   * being edited. */
  const begin = () => {
    if (picker) {
      if (adopting.current) return;
      adopting.current = true;
      dispatch({ type: 'TEXT_AT', p: picker.world });
      dispatch({ type: 'CONTEXT_MENU_CLOSE' });
      return;
    }
    if (!editing && id) dispatch({ type: 'START_INSERT', id });
  };

  const commit = () => {
    if (!editing) return;
    setFinishedId(id);
    dispatch({ type: 'INSERT_COMMIT', label: ref.current?.value ?? '', id: id ?? undefined });
  };

  return (
    <>
    {editing && (
      <VimBadge
        status={vim.status}
        style={{ position: 'absolute', left: style.left, top: `calc(${style.top}px - 22px)` }}
      />
    )}
    <textarea
      // Remount per edited item: the value is uncontrolled, so without this a second edit
      // opened without leaving insert mode would keep the previous item's text.
      key={mountKey}
      ref={ref}
      className="text-edit"
      data-armed={!editing}
      data-vim={editing ? vim.status?.mode : undefined}
      aria-hidden={!editing}
      style={style}
      defaultValue={label}
      onCompositionStart={begin}
      onInput={(e) => {
        // Space is for grabbing the canvas while nothing is being typed; an IME gets its own
        // (full-width) one in here regardless.
        if (!editing && !e.currentTarget.value.slice(label.length).trim()) {
          e.currentTarget.value = label;
          return;
        }
        begin();
        resize(e.currentTarget.value);
      }}
      onMouseDown={vim.onMouseDown}
      onKeyDown={(e) => {
        if (!editing || e.nativeEvent.isComposing) return;
        // Esc *commits* here, unlike the draw/move/resize modes where it cancels — this
        // deliberately follows vim, whose insert mode also keeps what you typed on the way out.
        // The whole point of the auto-recognise and double-click flows is "shape appears, type,
        // leave", so having Esc discard the text would break the app's main path.
        const flow = flowKey(e.nativeEvent);
        if (!flow && vim.onKeyDown(e)) {
          e.stopPropagation();
          return;
        }
        if (flow) {
          // Straight on to the next box, without an Enter in between.
          e.preventDefault();
          if (!e.repeat) {
            commit();
            onFlowKey(flow);
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Enter' && e.altKey) {
          // Chromium has no default "insert newline" action for Alt+Enter
          // (unlike Shift+Enter), so it must be inserted manually.
          e.preventDefault();
          document.execCommand('insertText', false, '\n');
        } else if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          commit();
        } else if (e.key === 'Tab') {
          // Inside a frame, Tab walks to the next card (Shift+Tab back) instead of moving the
          // browser's focus — how a framework board (model/frameworks.ts) gets filled in
          // without reaching for the mouse between every card. Outside one it just commits.
          e.preventDefault();
          dispatch({ type: 'INSERT_NEXT', label: ref.current?.value ?? '', back: e.shiftKey });
        }
        e.stopPropagation();
      }}
      onBlur={commit}
      spellCheck={false}
    />
    </>
  );
}
