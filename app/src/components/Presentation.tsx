import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { isTextEntry } from '../dom';
import { cameraFor, cameraPath, presentSteps } from '../model/present';
import type { Camera, PresentStep, Rect } from '../model/present';
import type { Doc } from '../model/types';
import { initialState } from '../state/reducer';
import type { EditorState } from '../state/reducer';
import { Canvas } from './Canvas';
import './presentation.css';

/* Presenting: the drawing full screen, one frame at a time, with the camera travelling over it.
 *
 * It is a layer of its own on top of the editor, holding a second, read-only Canvas. Nothing in
 * the editor is touched while it is up, so ending it needs no restoring: the view, selection and
 * mode behind it are the ones the user left. */

/** How strongly what's outside the current frame is covered while the camera rests. Not fully:
 * a trace of the neighbours is what makes this one drawing rather than separate slides. */
const VEIL = 0.92;
/** Past the frame's edge before the veil starts, so its border isn't cut in half. */
const VEIL_GAP = 1;
/** How long the controls stay after the mouse last moved. The pointer always does: it rests on
 * what is being talked about. */
const IDLE_MS = 2200;

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown', 'PageDown', 'Enter', 'l', 'j', 'w']);
const PREV_KEYS = new Set(['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'h', 'k', 'b']);

const noop = () => {};
const ease = (t: number): number => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Everything but the frame: a huge rect with a hole in it (drawn evenodd). */
function veilPath(r: Rect): string {
  const [x, y, w, h] = [r.x - VEIL_GAP, r.y - VEIL_GAP, r.w + VEIL_GAP * 2, r.h + VEIL_GAP * 2];
  return `M-1e5-1e5H1e5V1e5H-1e5ZM${x} ${y}h${w}v${h}h${-w}Z`;
}

function PresentView({
  doc,
  startId,
  from,
  onEnd,
}: {
  doc: Doc;
  startId: string | null;
  /** What the editor was showing, where the camera sets off from. */
  from: Rect;
  onEnd: () => void;
}) {
  const steps = useMemo(() => presentSteps(doc), [doc]);
  // Held by id, with the index as a fallback: in a shared room others may add, move or delete
  // frames while this one is up.
  const [pos, setPos] = useState(() => ({
    id: startId ?? steps[0]?.frameId ?? null,
    index: Math.max(0, steps.findIndex((s) => s.frameId === startId)),
  }));
  const found = steps.findIndex((s) => s.frameId === pos.id);
  const index = found >= 0 ? found : Math.max(0, Math.min(pos.index, steps.length - 1));
  const step: PresentStep = steps[index] ?? { frameId: null, title: '', ...from };

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<SVGSVGElement | null>(null);
  const veilSvgRef = useRef<SVGSVGElement | null>(null);
  const veilRef = useRef<SVGPathElement | null>(null);
  const stepRef = useRef(step);
  stepRef.current = step;
  const flying = useRef(false);
  const veil = useRef(0);
  const cam = useRef<Camera>({ cx: from.x + from.w / 2, cy: from.y + from.h / 2, w: from.w });

  const aspect = () => {
    const el = rootRef.current;
    return el && el.clientHeight ? el.clientWidth / el.clientHeight : 16 / 9;
  };
  /** Moves the camera by the svgs' viewBox, directly: going through React would re-render the
   * whole drawing for every frame of the animation. */
  const look = (c: Camera) => {
    cam.current = c;
    const h = c.w / aspect();
    const box = `${c.cx - c.w / 2} ${c.cy - h / 2} ${c.w} ${h}`;
    canvasRef.current?.setAttribute('viewBox', box);
    veilSvgRef.current?.setAttribute('viewBox', box);
  };
  const cover = (opacity: number, around?: PresentStep) => {
    veil.current = opacity;
    if (around) veilRef.current?.setAttribute('d', around.frameId ? veilPath(around) : '');
    veilRef.current?.setAttribute('opacity', String(opacity));
  };
  const settle = () => {
    look(cameraFor(stepRef.current, aspect()));
    cover(VEIL, stepRef.current);
  };

  /* Travel to the current frame. A layout effect so that the first paint already has a camera. */
  useLayoutEffect(() => {
    const start = cam.current;
    const startVeil = veil.current;
    const length = cameraPath(start, cameraFor(stepRef.current, aspect())).length;
    if (reducedMotion() || length < 1e-3) {
      settle();
      return;
    }
    const ms = Math.min(1100, Math.max(400, length * 420));
    const t0 = performance.now();
    look(start);
    flying.current = true;
    let raf = requestAnimationFrame(function tick(now) {
      const t = Math.min(1, Math.max(0, (now - t0) / ms));
      // Aimed afresh each time: going full screen changes the screen's shape mid-flight.
      look(cameraPath(start, cameraFor(stepRef.current, aspect())).at(ease(t)));
      // The veil lifts off the old frame, and comes down around the new one on arrival.
      if (t < 0.25) cover(startVeil * (1 - t / 0.25));
      else cover(VEIL * Math.max(0, (t - 0.65) / 0.35), stepRef.current);
      if (t < 1) raf = requestAnimationFrame(tick);
      else flying.current = false;
    });
    return () => {
      cancelAnimationFrame(raf);
      flying.current = false;
    };
  }, [step.frameId]);

  /* At rest, stay on the frame when it or the screen changes size. */
  useLayoutEffect(() => {
    if (!flying.current) settle();
  }, [step.x, step.y, step.w, step.h]);
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      if (!flying.current) settle();
    });
    ro.observe(rootRef.current!);
    return () => ro.disconnect();
  }, []);

  /* Controls show while the mouse moves, and for a moment at the start. */
  const [awake, setAwake] = useState(true);
  const idle = useRef(0);
  const wake = useCallback(() => {
    setAwake(true);
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setAwake(false), IDLE_MS);
  }, []);
  useEffect(() => {
    wake();
    return () => window.clearTimeout(idle.current);
  }, [wake]);

  const go = (i: number) => {
    const to = Math.max(0, Math.min(i, steps.length - 1));
    // Nowhere further to go: bring up the counter, which says why nothing moved.
    if (to === index) wake();
    else setPos({ id: steps[to].frameId, index: to });
  };

  /* Every key belongs to the presentation: caught on the way down, before any of the editor's
   * own listeners, so nothing behind it can be changed. */
  const onKey = useRef<(e: KeyboardEvent) => void>(noop);
  onKey.current = (e) => {
    e.stopImmediatePropagation();
    if (e.ctrlKey || e.metaKey || e.altKey) {
      // The browser's own version of the editor's shortcuts (save page, bookmark…) is no
      // more wanted here than the editor's.
      if (['s', 'o', 'd', 'Enter'].includes(e.key)) e.preventDefault();
      return;
    }
    const act =
      e.key === 'Escape' ? onEnd
      : e.code === 'Space' ? () => go(index + (e.shiftKey ? -1 : 1))
      : NEXT_KEYS.has(e.key) ? () => go(index + 1)
      : PREV_KEYS.has(e.key) ? () => go(index - 1)
      : e.key === 'Home' ? () => go(0)
      : e.key === 'End' ? () => go(steps.length - 1)
      : e.key === 'Tab' ? noop // would walk into the editor behind
      : null;
    if (!act) return;
    e.preventDefault();
    if (!e.repeat) act();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => onKey.current(e);
    const swallow = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const clip = ['copy', 'cut', 'paste'];
    window.addEventListener('keydown', key, true);
    clip.forEach((t) => window.addEventListener(t, swallow, true));
    rootRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', key, true);
      clip.forEach((t) => window.removeEventListener(t, swallow, true));
    };
  }, []);

  // A blank editor around the document: no selection, no mode, no cursor to draw.
  const picture = useMemo(
    () => (
      <Canvas
        state={{ ...initialState(doc, false, null), view: { x: 0, y: 0, scale: 1 } }}
        dispatch={noop}
        svgRef={canvasRef}
      />
    ),
    [doc],
  );

  return (
    <div
      ref={rootRef}
      className={`present${awake ? '' : ' idle'}`}
      role="dialog"
      aria-modal="true"
      aria-label="発表"
      tabIndex={-1}
      onClick={() => go(index + 1)}
      onMouseMove={wake}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="present-picture">{picture}</div>
      <svg ref={veilSvgRef} className="present-veil" aria-hidden="true">
        <path ref={veilRef} fillRule="evenodd" />
      </svg>
      <div
        className="present-bar"
        onClick={(e) => e.stopPropagation()}
        // Keeps the focus off the buttons, where Space and Enter would press them again.
        onMouseDown={(e) => e.preventDefault()}
      >
        <button onClick={() => go(index - 1)} disabled={index === 0} title="前へ (←)" aria-label="前へ">
          ‹
        </button>
        <span className="present-count" aria-live="polite">
          {index + 1} / {Math.max(1, steps.length)}
          {step.title && <span className="present-title">{step.title}</span>}
        </span>
        <button
          onClick={() => go(index + 1)}
          disabled={index >= steps.length - 1}
          title="次へ (→ / Space / クリック)"
          aria-label="次へ"
        >
          ›
        </button>
        <button onClick={onEnd} title="終了 (Esc)" aria-label="終了">
          ✕
        </button>
      </div>
    </div>
  );
}

/** Starts and ends a presentation, by `start` or Ctrl+Enter. `view` is the layer to render. */
export function usePresentation(
  state: EditorState,
  visibleRect: () => Rect,
  /** Called instead when there is nothing to show. */
  onEmpty: () => void,
): { presenting: boolean; start: () => void; view: ReactNode } {
  const [run, setRun] = useState<{ startId: string | null; from: Rect } | null>(null);
  const active = useRef(false);

  const end = useCallback(() => {
    active.current = false;
    setRun(null);
    if (document.fullscreenElement) void document.exitFullscreen().catch(noop);
  }, []);

  const start = () => {
    if (active.current) return;
    if (!presentSteps(state.doc).length) {
      onEmpty();
      return;
    }
    // With a frame selected, from that one; otherwise from the beginning.
    const only = state.selectedIds.length === 1 ? state.selectedIds[0] : null;
    const frame = state.doc.shapes.find((s) => s.id === only && s.kind === 'frame');
    active.current = true;
    setRun({ startId: frame?.id ?? null, from: visibleRect() });
    // Where full screen is refused, the layer still fills the window.
    document.documentElement
      .requestFullscreen?.()
      .then(() => {
        // Ended before the browser got there.
        if (!active.current) void document.exitFullscreen().catch(noop);
      })
      .catch(noop);
  };

  const startRef: RefObject<() => void> = useRef(start);
  startRef.current = start;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (active.current || e.key !== 'Enter' || !e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.isComposing || e.repeat || isTextEntry(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      startRef.current();
    };
    // The browser takes Esc for itself in full screen; leaving it is all we get to see.
    const left = () => {
      if (active.current && !document.fullscreenElement) end();
    };
    window.addEventListener('keydown', key, true);
    document.addEventListener('fullscreenchange', left);
    return () => {
      window.removeEventListener('keydown', key, true);
      document.removeEventListener('fullscreenchange', left);
    };
  }, [end]);

  return {
    presenting: !!run,
    start,
    view: run && <PresentView doc={state.doc} startId={run.startId} from={run.from} onEnd={end} />,
  };
}
