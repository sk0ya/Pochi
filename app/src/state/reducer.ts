import {
  addConnector,
  addShape,
  alignShapes,
  anchorPoint,
  bboxOf,
  borderPoint,
  canReorderStep,
  clearConnectorWaypoints,
  connectorAt,
  connectorLabelPos,
  deleteItem,
  dropFlatWaypoint,
  distributeShapes,
  docBounds,
  findConnector,
  findShape,
  frameCardOrder,
  frameContainedIds,
  groupIdOf,
  groupMembers,
  insertConnectorWaypoint,
  insideDepth,
  isSelfLoop,
  itemsInRect,
  labelCenter,
  nearestSide,
  textShapeSize,
  SIDE_NORM,
  type ReorderDir,
  reorderItems,
  scaleShapes,
  setConnectorEndpoint,
  setConnectorWaypoint,
  setConnectorElbowRatio,
  nearestBorderPoint,
  toAnchor,
  shapeAt,
  connectTargetAt,
  translateItems,
  updateShape,
  withinBBox,
} from '../model/doc';
import { plainText } from '../model/richtext';
import { applyOps } from '../collab/sync';
import type { AppliedOps } from '../collab/sync';
import { classifyStroke, strokeToFreedraw } from '../model/sketch';
import type { AlignEdge, DistributeAxis } from '../model/doc';
import { buildBoard, findFramework } from '../model/frameworks';
import { buildDiagram } from '../model/diagramBuild';
import type { TextGraph } from '../model/diagramText';
import { neighbour, spotBeside, stopsOf, tidyDoc } from '../model/layout';
import type { Stop } from '../model/layout';
import type { FlowDir } from '../model/layout';
import { findTemplate } from '../model/templates';
import type { ArrowDirection, Connector, Doc, Endpoint, FontSize, IconAttribution, LoopSide, Pt, Shape, ShapeKind, StrokeWidthLevel, TextAlign, TriangleDirection } from '../model/types';
import { GRID, emptyDoc, newId, snap, snapPt } from '../model/types';

export type Mode = 'normal' | 'insert' | 'draw' | 'arrow' | 'hint' | 'search';

/** A shape's assigned EasyMotion-style jump label, and where its badge/cursor should land. */
export interface HintEntry {
  id: string;
  label: string;
  center: Pt;
}

/** Shape kinds drawn by dragging out a box (excludes text/image, which use other flows). */
export type DrawKind = 'rect' | 'ellipse' | 'diamond' | 'triangle' | 'frame';

/** Active mouse tool: what a drag on empty canvas creates. */
export type MouseTool =
  | 'select'
  | 'hand'
  | 'sketch'
  | 'pen'
  | 'rect'
  | 'ellipse'
  | 'diamond'
  | 'triangle'
  | 'frame'
  | 'arrow'
  | 'text';

/**
 * Keys that pick a mouse tool. Each tool gets a mnemonic letter and (but for the hand, there
 * being only ten) a digit, in the toolbar's left-to-right order. The pen has only its digit and
 * the hand is M (move): P pastes and H is a direction, as in vim.
 *
 * Keyed by tool rather than by key so there's no ordering subtlety: the Toolbar reads it to
 * label each button, `toolForKey` scans it to resolve a press, and neither can drift from the
 * other.
 */
export const TOOL_KEYS: Record<MouseTool, string[]> = {
  select: ['v', '1'],
  hand: ['m'],
  sketch: ['s', '2'],
  pen: ['3'],
  rect: ['r', '4'],
  ellipse: ['e', '5'],
  diamond: ['q', '6'],
  triangle: ['g', '7'],
  frame: ['o', '8'],
  arrow: ['a', '9'],
  text: ['t', '0'],
};

/** Keys that write in the one selected item, and the vim keys that go to the right place in its
 * text: `i` the start, `a` the end. */
export const EDIT_KEYS: Record<string, string | undefined> = { i: 'I', a: 'GA' };

/** Keys that go on from the selected shape to the one next to it: it's edited if an arrow joins
 * the two (see linkedShape), and otherwise grown on `side`. `I` and `A`, the capitals of the keys
 * that write in the shape itself, mean the one before and after along the arrows, wherever that
 * is; `o` and `O`, as in vim, the one below and above. */
export const GROW_KEYS: Record<string, { side: LoopSide; to: LinkedAs } | undefined> = {
  I: { side: 'left', to: 'before' },
  A: { side: 'right', to: 'after' },
  o: { side: 'bottom', to: 'below' },
  O: { side: 'top', to: 'above' },
};
type LinkedAs = 'before' | 'after' | 'below' | 'above';

/** The tool a keypress selects, if any (see {@link TOOL_KEYS}). */
export function toolForKey(key: string): MouseTool | undefined {
  for (const [tool, keys] of Object.entries(TOOL_KEYS)) {
    if (keys.includes(key)) return tool as MouseTool;
  }
  return undefined;
}

export interface View {
  x: number;
  y: number;
  scale: number;
}

export interface Clipboard {
  shapes: Shape[];
  connectors: Connector[];
}

/** Marks text we ourselves wrote to the OS clipboard, so a later paste can
 * tell "our own shape copy echoed back" apart from real external text. */
const CLIPBOARD_MARKER = 'pochi-clipboard-v1';

export function serializeClipboard(clip: Clipboard): string {
  return JSON.stringify({ app: CLIPBOARD_MARKER, clip });
}

/** Parses `text` back into a Clipboard if (and only if) it's our own
 * serialized clipboard echoed back through the OS clipboard; null for any
 * other text (i.e. real external content). */
export function parseClipboard(text: string): Clipboard | null {
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text) as { app?: string; clip?: Clipboard };
    if (parsed.app !== CLIPBOARD_MARKER || !parsed.clip) return null;
    if (!Array.isArray(parsed.clip.shapes) || !Array.isArray(parsed.clip.connectors)) return null;
    return parsed.clip;
  } catch {
    return null;
  }
}

/**
 * The last thing `.` can do again at the pointer: something made, pasted or deleted. Moving,
 * resizing, drawing arrows and editing labels aren't recorded. Survives undo and redo, so `.`
 * after Ctrl+Z still repeats what was undone.
 */
export type LastEdit =
  | { kind: 'draw'; shapeKind: DrawKind; w: number; h: number; direction?: TriangleDirection }
  | { kind: 'text'; text: string }
  | { kind: 'paste'; clip: Clipboard }
  | { kind: 'delete' };

export interface EditorState {
  doc: Doc;
  /** Doc as of the last load/save/new, for detecting unsaved changes (see `isDirty`). */
  savedDoc: Doc;
  undo: Doc[];
  redo: Doc[];
  /** Snapshot taken when a transient op (move/resize/drag/insert) starts. */
  base: Doc | null;
  /** Set only while a Ctrl+drag copy is in flight: the doc from before the copy was made.
   * `base` already contains the copy (every drag move is rebuilt from it), so undo and cancel
   * have to go back to this one instead. */
  undoBase: Doc | null;
  cursor: Pt;
  selectedIds: string[];
  /** The specific item last clicked/dragged, even when it's a member of a group and `selectedIds` was expanded to the whole group. Lets per-item UI (properties sidebar) target one group member instead of bailing out on multi-selection. */
  activeId: string | null;
  /** The group the user has stepped into (double-click). Its members select, drag and edit one
   * at a time; every other group still behaves as one item. Esc steps back out. */
  enteredGroup: string | null;
  mode: Mode;
  draw: { kind: DrawKind; anchor: Pt } | null;
  arrowFrom: Endpoint | null;
  /** While an arrow is being drawn from a shape, which side of that shape it started on —
   * used to pick the exit side if the arrow is closed back onto the same shape (a self-loop). */
  arrowFromSide: LoopSide | null;
  /**
   * The shape a connector would attach to if the gesture in flight — drawing a new arrow, or
   * re-aiming a selected connector's endpoint — were released right now; null when it would land
   * loose on the canvas. Published by the reducer rather than re-derived by the view, because
   * "what will this connect to" is decided by non-obvious rules (an attach margin, a wider
   * keep-margin while a self-loop is being reshaped) and a highlight that disagreed with the
   * outcome would be worse than none. The Canvas draws it as a green ring (see ShapeOutline).
   */
  connectTarget: string | null;
  /** Alt held during a pointer gesture: place exactly where the pointer is — no grid snap and
   * no attaching arrow ends to shapes. The escape hatch for when Pochi's "what did you mean"
   * guesses get in the way of drawing what you mean. */
  free: boolean;
  /** Rubber-band selection rectangle being dragged (Shift+drag). */
  marquee: { a: Pt; b: Pt } | null;
  editingId: string | null;
  editingIsNew: boolean;
  /** The edit was opened to write at a certain place, given as the vim keys that go there from
   * the start of the text (see EDIT_KEYS). '' = no place in particular: the end of the text, or
   * NORMAL with vim on. */
  editingKeys: string;
  /**
   * Size the shape being edited had when the edit started — the floor the label auto-fit
   * (see fitToLabel) may grow past but never shrinks below, so the box can't collapse out
   * from under the caret. Null whenever nothing is being edited.
   */
  editingBox: { w: number; h: number } | null;
  /** Active `f` hint-jump: every shape's assigned label plus the prefix typed so far. */
  hint: { entries: HintEntry[]; typed: string } | null;
  clipboard: Clipboard | null;
  lastEdit: LastEdit | null;
  tool: MouseTool;
  /** Insert tools fall back to Select after one use unless locked (toolbar double-click). */
  toolLocked: boolean;
  /** Freehand stroke being drawn (sketch tool). */
  sketch: Pt[] | null;
  /** Label search prompt: text typed so far. */
  search: string;
  /** Last confirmed search, used by F3; persists until replaced by a new one. */
  lastSearch: string | null;
  /** Id of the match the last search jump landed on. F3 steps relative to this — the selection
   * can't serve that role, since a group jump also selects sibling matches. */
  lastSearchHit: string | null;
  msg: string;
  /** Vim keys while a text is edited (see components/useVimText.tsx). Nothing here depends on it. */
  vim: boolean;
  showHelp: boolean;
  view: View;
  fileName: string | null;
  /** Right-click context menu: screen position to render at, world point for context, target under cursor.
   * `picker` is the compact variant a plain click on empty canvas opens: just the shapes that
   * can be inserted there. One field for both, so everything that dismisses one dismisses the other. */
  contextMenu: { screen: Pt; world: Pt; id?: string; picker?: boolean; link?: string } | null;
}

export type Action =
  | { type: 'KEY'; key: string; ctrl: boolean; shift?: boolean }
  | { type: 'CLICK'; p: Pt; id?: string; shift?: boolean }
  | { type: 'DBL_CLICK'; p: Pt; id?: string }
  | { type: 'MOUSE_CURSOR'; p: Pt }
  | { type: 'SET_FREE'; free: boolean }
  | { type: 'DRAG_START'; id: string }
  /** Ctrl+drag: leaves the originals where they are and carries on dragging a copy. */
  | { type: 'DRAG_DUPLICATE'; id: string }
  /** Clicking a connect dot: the same shape again on that side, already connected. */
  | { type: 'GROW_SHAPE'; id: string; p: Pt }
  /** hjkl: on to the next shape that way. `middle` is the centre of the screen. */
  | { type: 'STEP_SIDE'; side: LoopSide; middle: Pt }
  /** Alt+Shift+hjkl: a new shape that way, connected and ready to be written in. */
  | { type: 'GROW_SIDE'; side: LoopSide; before?: boolean }
  /** After an arrow was dropped on empty canvas: offer a shape to put at its end. */
  | { type: 'OFFER_LINK'; screen: Pt; world: Pt }
  | { type: 'DRAG_MOVE'; id: string; to: Pt }
  | { type: 'CONNECTOR_DRAG_MOVE'; id: string; dx: number; dy: number }
  | { type: 'DRAG_RESIZE'; w: number; h: number; anchor: Pt; keepRatio?: boolean }
  | { type: 'DRAG_END' }
  | { type: 'ENDPOINT_DRAG_START'; id: string; end: 'from' | 'to' }
  | { type: 'ENDPOINT_DRAG_MOVE'; id: string; end: 'from' | 'to'; p: Pt }
  | { type: 'WAYPOINT_DRAG_START'; id: string; index: number }
  | { type: 'WAYPOINT_DRAG_MOVE'; id: string; index: number; p: Pt }
  /** Ends a bend drag; a bend left within `tol` of the straight run is removed. */
  | { type: 'WAYPOINT_DRAG_END'; id: string; index: number; tol: number }
  /** Grabbing an attached connector's line: adds a bend at `p` to be dragged from there. */
  | { type: 'BEND_START'; id: string; p: Pt }
  | { type: 'ELBOW_DRAG_START'; id: string }
  | { type: 'ELBOW_DRAG_MOVE'; id: string; p: Pt }
  | { type: 'ADD_WAYPOINT'; id: string; p: Pt }
  | { type: 'CLEAR_WAYPOINTS'; id: string }
  | { type: 'SET_CONNECTOR_ROUTING'; id: string; routing: 'straight' | 'orthogonal' }
  | { type: 'SET_CONNECTOR_DASHED'; id: string; dashed: boolean }
  | { type: 'SET_CONNECTOR_ARROW_DIRECTION'; id: string; arrowDirection: ArrowDirection }
  | { type: 'SET_CONNECTOR_LOOP_SIDE'; id: string; end: 'from' | 'to'; loopSide: LoopSide }
  | { type: 'START_INSERT'; id: string }
  | { type: 'INSERT_AUTOSIZE'; label: string }
  /** `id` names the item the editor was opened for. A blur firing after the editor has
   * already moved on (Tab to the next card) would otherwise write the old text into the
   * card now being edited. */
  | { type: 'INSERT_COMMIT'; label: string; id?: string }
  /** Commit, then open the next (or, with `back`, previous) card of the frame being filled
   * in — Tab / Shift+Tab in the text editor. */
  | { type: 'INSERT_NEXT'; label: string; back?: boolean }
  | { type: 'SET_LABEL'; id: string; label: string }
  | { type: 'COMMIT_LABEL'; id: string }
  | { type: 'EDIT_COMMIT' }
  | { type: 'SEARCH_OPEN' }
  | { type: 'SEARCH_SET'; text: string }
  | { type: 'SEARCH_CONFIRM' }
  | { type: 'SEARCH_CLOSE' }
  /** F3 / Shift+F3: the next or previous match of the last search. */
  | { type: 'SEARCH_STEP'; dir: 1 | -1 }
  /** `.`: the last edit again, at the pointer. */
  | { type: 'REPEAT'; at?: Pt }
  /** `lock` keeps an insert tool active after use instead of falling back to Select. */
  | { type: 'SET_TOOL'; tool: MouseTool; lock?: boolean }
  | { type: 'START_DRAW_AT'; kind: DrawKind; p: Pt }
  | { type: 'START_ARROW_AT'; p: Pt; shapeId?: string }
  /** `link`: a connector whose loose far end should attach to what's inserted. */
  | { type: 'TEXT_AT'; p: Pt; link?: string }
  | { type: 'INSERT_SHAPE_AT'; kind: DrawKind; p: Pt; link?: string }
  | { type: 'ADD_IMAGE'; src: string; w: number; h: number; at?: Pt; iconAttribution?: IconAttribution }
  /** Swaps in re-encoded bitmaps for the image shapes named in `srcById` (`/optimize` — the
   * re-encoding itself is async and happens in App.tsx, so this stays pure). */
  | { type: 'OPTIMIZE_IMAGES'; srcById: Record<string, string>; msg: string }
  | { type: 'ADD_TEXT'; text: string; at?: Pt }
  /** `view` is the visible part of the canvas, so a paste never lands out of sight. */
  | { type: 'PASTE_CLIP'; clip: Clipboard; view?: { x: number; y: number; w: number; h: number } }
  | { type: 'INSERT_TEMPLATE'; templateId: string; at?: Pt }
  | { type: 'INSERT_FRAMEWORK'; frameworkId: string; at?: Pt }
  | { type: 'CANCEL' }
  | { type: 'SKETCH_START'; p: Pt }
  | { type: 'SKETCH_POINT'; p: Pt }
  | { type: 'SKETCH_END' }
  | { type: 'SKETCH_CANCEL' }
  | { type: 'MARQUEE_START'; p: Pt }
  | { type: 'MARQUEE_MOVE'; p: Pt }
  | { type: 'MARQUEE_END'; add?: boolean }
  | { type: 'MARQUEE_CANCEL' }
  | { type: 'PAN'; dx: number; dy: number }
  | { type: 'ZOOM'; factor: number; center: Pt }
  | { type: 'RESET_ZOOM'; center: Pt }
  | { type: 'FIT'; screenW: number; screenH: number }
  /** Brings the selection into sight, zooming out if it's too big; leaves the view if it's there. */
  | { type: 'REVEAL_SELECTION'; screenW: number; screenH: number }
  /** Centres on the cursor, unless it's in sight already; `always` does it regardless. */
  | { type: 'CENTER'; screenW: number; screenH: number; always?: boolean }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'NEW' }
  /** `resetHistory` drops the undo/redo stacks along with the document. Loading normally
   * keeps them, so New/Open stay recoverable with undo; the web document library sets it
   * when switching documents, where the old document is still safely in the library and
   * an undo would instead paste its contents into the one just opened. */
  | { type: 'LOAD'; doc: Doc; fileName: string | null; resetHistory?: boolean }
  | { type: 'COLLAB_OPS'; ops: AppliedOps }
  | { type: 'COLLAB_DOC'; doc: Doc; msg: string }
  | { type: 'MSG'; msg: string }
  | { type: 'SAVED'; fileName: string }
  | { type: 'SET_FILENAME'; fileName: string | null }
  | { type: 'SET_VIM'; on: boolean }
  | { type: 'TOGGLE_HELP' }
  | { type: 'SET_COLOR'; ids: string[]; color: string | null }
  | { type: 'SET_FONT_SIZE'; ids: string[]; fontSize: FontSize }
  | { type: 'SET_TEXT_ALIGN'; ids: string[]; textAlign: TextAlign }
  | { type: 'SET_TRIANGLE_DIRECTION'; ids: string[]; direction: TriangleDirection }
  | { type: 'SET_FILLED'; ids: string[]; filled: boolean }
  | { type: 'SET_SHAPE_KIND'; ids: string[]; kind: ShapeKind }
  | { type: 'SET_POSITION'; id: string; x: number; y: number }
  | { type: 'SET_SIZE'; id: string; w: number; h: number }
  | { type: 'SET_STROKE_WIDTH'; ids: string[]; strokeWidth: StrokeWidthLevel }
  | { type: 'SET_SHAPE_DASHED'; ids: string[]; dashed: boolean }
  | { type: 'REORDER'; ids: string[]; dir: ReorderDir }
  | { type: 'ALIGN'; ids: string[]; edge: AlignEdge }
  | { type: 'DISTRIBUTE'; ids: string[]; axis: DistributeAxis }
  /** Adds a diagram written as text. `view` is the visible part of the canvas. */
  | { type: 'ADD_DIAGRAM'; graph: TextGraph; view: { x: number; y: number; w: number; h: number } }
  /** Lines the selection (or everything) up along its arrows. */
  | { type: 'TIDY'; dir?: FlowDir }
  | { type: 'DUPLICATE' }
  | { type: 'DELETE_IDS'; ids: string[] }
  | { type: 'COPY' }
  | { type: 'CUT' }
  | { type: 'PASTE_AT'; p: Pt }
  | { type: 'SELECT_ALL' }
  | { type: 'GROUP' }
  | { type: 'UNGROUP' }
  | { type: 'TOGGLE_GROUP' }
  | { type: 'CONTEXT_MENU_OPEN'; screen: Pt; world: Pt; id?: string; picker?: boolean }
  | { type: 'CONTEXT_MENU_CLOSE' };

const DEFAULT_W = GRID * 10;
const DEFAULT_H = GRID * 6;
const UNDO_LIMIT = 200;
/** Shift+move multiplies the grid step by this factor (coordinates stay grid-aligned). */
const BIG_STEP = 4;
/** Max long edge (world px) a newly-imported image is scaled to fit within. */
export const IMAGE_MAX_DIM = GRID * 20;

/** True if the doc has changed since the last load/save/new (see `savedDoc`). */
export function isDirty(state: EditorState): boolean {
  return state.doc !== state.savedDoc;
}

/** `fileName` seeds the name shown in the status bar. The web document library passes the
 * open document's name here so the first render already shows it, rather than flashing
 * "[No Name]" until something dispatches. */
export function initialState(doc: Doc | null, vim: boolean, fileName: string | null = null): EditorState {
  const initialDoc = doc ?? emptyDoc();
  return {
    doc: initialDoc,
    savedDoc: initialDoc,
    undo: [],
    redo: [],
    base: null,
    undoBase: null,
    cursor: { x: GRID * 10, y: GRID * 10 },
    selectedIds: [],
    activeId: null,
    enteredGroup: null,
    mode: 'normal',
    draw: null,
    arrowFrom: null,
    arrowFromSide: null,
    connectTarget: null,
    free: false,
    marquee: null,
    editingId: null,
    editingIsNew: false,
    editingKeys: '',
    editingBox: null,
    hint: null,
    clipboard: null,
    lastEdit: null,
    tool: 'select',
    toolLocked: false,
    sketch: null,
    search: '',
    lastSearch: null,
    lastSearchHit: null,
    msg: 'Press ? for help',
    vim,
    showHelp: false,
    view: { x: 0, y: 0, scale: 1 },
    fileName,
    contextMenu: null,
  };
}

/** Push current doc to undo history and swap in a new one. */
function commit(state: EditorState, doc: Doc, extra?: Partial<EditorState>): EditorState {
  return {
    ...state,
    doc,
    undo: [...state.undo, state.doc].slice(-UNDO_LIMIT),
    redo: [],
    ...extra,
  };
}

/** Ends a live-preview session started by snapshotting `state.base` (drag, or a sidebar field
 * that dispatches on every keystroke — see SET_LABEL/SET_POSITION/SET_SIZE): pushes the
 * pre-session snapshot to undo as a single step (not one per intermediate update) and clears
 * `base`. A no-op if nothing actually changed during the session. */
function commitBase(state: EditorState, extra?: Partial<EditorState>): EditorState {
  const changed = state.base !== null && state.base !== state.doc;
  return {
    ...state,
    // A copy dropped back exactly on its original is no copy at all.
    doc: !changed && state.undoBase ? state.undoBase : state.doc,
    undo: changed ? [...state.undo, state.undoBase ?? (state.base as Doc)].slice(-UNDO_LIMIT) : state.undo,
    redo: changed ? [] : state.redo,
    base: null,
    undoBase: null,
    // An endpoint drag is one of these sessions, and its target ring must go out with it.
    connectTarget: null,
    ...extra,
  };
}

/** How far outside a shape a dragged connector endpoint still counts as dropped "on" it.
 * The endpoint handle is drawn on the shape's border, i.e. right on the boundary of a strict
 * inside-the-bbox test, so aiming at the outline — the obvious target — needs a little slack
 * in both directions: to attach without pushing the cursor into the interior, and to not
 * detach from a hair of jitter. */
const ENDPOINT_ATTACH_MARGIN = 8;

/** The wider band within which an existing self-loop keeps its shape while a foot is dragged
 * (see ENDPOINT_DRAG_MOVE): a loop is reshaped by pulling its feet outward, which has to stay
 * possible well beyond the attach margin before the loop is torn off the shape. */
const SELF_LOOP_KEEP_MARGIN = 40;

/** How deep inside a shape an endpoint may be dropped and still read as aimed at the border.
 * Capped at a quarter of the shape's shorter side so a small shape keeps a floating core
 * rather than being edge all the way through. */
const EDGE_PIN_BAND = 12;

/** The fixed attachment for an endpoint dropped at `p` on `s`, or undefined to leave it
 * floating. Dropping on or just outside the outline — where the endpoint handle is drawn, and
 * where someone aiming at a particular edge puts the cursor — pins to the nearest point on the
 * border, so the connector keeps touching exactly there through moves and resizes. Dropping
 * into the interior keeps the original behaviour, where the end aims at the centre and slides
 * around the border to face whatever it connects to. */
function dropAnchor(s: Shape, p: Pt): Pt | undefined {
  const band = Math.min(EDGE_PIN_BAND, Math.min(s.w, s.h) / 4);
  if (insideDepth(s, p) > band) return undefined;
  return toAnchor(s, nearestBorderPoint(s, p));
}

/** Carry a batch of remote edits through a stack of doc snapshots (see COLLAB_OPS). Runs on
 * every batch — up to ~12/s per peer mid-drag — over up to UNDO_LIMIT entries, which is why
 * applyOps/upsert are written to touch nothing and allocate nothing for a snapshot the batch
 * doesn't reach (a doc that already matches comes back by identity). */
function rebaseHistory(stack: Doc[], ops: AppliedOps): Doc[] {
  return stack.map((d) => applyOps(d, ops));
}

/** Drop hint badges for items a peer deleted; null once there's nothing left to jump to. */
function pruneHint(hint: EditorState['hint'], removed: Set<string>): EditorState['hint'] {
  if (!hint || !hint.entries.some((e) => removed.has(e.id))) return hint;
  const entries = hint.entries.filter((e) => !removed.has(e.id));
  return entries.length ? { ...hint, entries } : null;
}

/** Cancel a transient op: restore the doc snapshot. */
function cancelTransient(state: EditorState, extra?: Partial<EditorState>): EditorState {
  return {
    ...state,
    doc: state.undoBase ?? state.base ?? state.doc,
    base: null,
    undoBase: null,
    mode: 'normal',
    draw: null,
    arrowFrom: null,
    arrowFromSide: null,
    connectTarget: null,
    editingId: null,
    editingIsNew: false,
    editingBox: null,
    marquee: null,
    sketch: null,
    ...extra,
  };
}

/** The `ids` that exist in `doc`. */
function stillIn(doc: Doc, ids: string[]): string[] {
  return ids.filter((id) => findShape(doc, id) || findConnector(doc, id));
}

function arrowDelta(key: string, step: number): Pt | null {
  switch (key) {
    case 'ArrowLeft': return { x: -step, y: 0 };
    case 'ArrowRight': return { x: step, y: 0 };
    case 'ArrowUp': return { x: 0, y: -step };
    case 'ArrowDown': return { x: 0, y: step };
    default: return null;
  }
}

/** Row height for the Tab reading-order walk: shapes whose centers sit within `SHAPE_ROW_H`
 * of the top of their row count as one "row" and are traversed left-to-right before dropping
 * to the next row (about half a default shape height). */
const SHAPE_ROW_H = GRID * 3;

/** Shapes in reading order (top-to-bottom, then left-to-right within a row), plus the
 * comparator that produced it so an arbitrary point — the cursor — can be placed in the same
 * order.
 *
 * Rows are derived from the shapes themselves (sweep top-to-bottom, start a new row when a
 * center drops more than `SHAPE_ROW_H` below the row's first member) rather than quantizing y
 * against fixed global bands: fixed bands split two shapes that sit visually side by side
 * (centers at y=71 and y=73 land in different `round(y / 48)` buckets) and then visit the
 * right-hand one first — the exact inversion the row grouping exists to prevent. Each shape's
 * row is computed once up front, so the comparison is still a proper *total* order —
 * transitive, so a diagonal/staircase layout can't produce an A<B<C<A cycle that makes `sort`
 * return garbage and breaks Shift+Tab as the inverse of Tab. A point in the gap between two rows
 * gets a fractional row key, so it sorts strictly between them. */
function readingOrder(shapes: Shape[]): { sorted: Shape[]; cmp: (a: Pt, b: Pt) => number } {
  const rows: { top: number; bot: number }[] = [];
  for (const y of shapes.map((s) => labelCenter(s).y).sort((p, q) => p - q)) {
    const row = rows[rows.length - 1];
    if (row && y - row.top <= SHAPE_ROW_H) row.bot = y;
    else rows.push({ top: y, bot: y });
  }
  const rowOf = (y: number): number => {
    for (let i = 0; i < rows.length; i++) {
      if (y < rows[i].top) return i - 0.5;
      if (y <= rows[i].bot) return i;
    }
    return rows.length - 0.5;
  };
  const cmp = (a: Pt, b: Pt): number => {
    const ra = rowOf(a.y);
    const rb = rowOf(b.y);
    if (ra !== rb) return ra - rb;
    if (a.x !== b.x) return a.x - b.x;
    return a.y - b.y;
  };
  return { sorted: [...shapes].sort((s1, s2) => cmp(labelCenter(s1), labelCenter(s2))), cmp };
}

/** `w` / `b`, or Tab / Shift+Tab: from the selection (or, with none, the last place clicked) to the next (`dir: 1`) or previous shape in reading order,
 * whole group and all. A selected group is stepped over as one. From an arrow it's on to the shape it points
 * at, or back to the one it comes from. */
function stepShape(state: EditorState, dir: 1 | -1): EditorState {
  const { doc, selectedIds: ids } = state;
  const { sorted, cmp } = readingOrder(doc.shapes);
  const here = currentShape(state) ?? sorted.find((s) => ids.includes(s.id));
  const link = here ? undefined : findConnector(doc, ids[0] ?? '');
  const from = here ? labelCenter(here) : link ? connectorLabelPos(doc, link) : state.cursor;
  const at = here ? sorted.indexOf(here) : -1;
  const onward = sorted.filter(
    (s, i) => !ids.includes(s.id) && dir * (here ? i - at : cmp(labelCenter(s), from)) > 0,
  );
  const end = link && findShape(doc, (dir === 1 ? link.to : link.from).shapeId ?? '');
  const target = end ?? (dir === 1 ? onward[0] : onward[onward.length - 1]);
  if (!target) return { ...state, msg: dir === 1 ? '次の図形はありません' : '前の図形はありません' };
  return {
    ...state,
    cursor: snapPt(labelCenter(target)),
    selectedIds: unitOf(state, target.id),
    activeId: target.id,
    msg: '',
  };
}

function normRect(a: Pt, b: Pt): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.max(Math.abs(b.x - a.x), GRID),
    h: Math.max(Math.abs(b.y - a.y), GRID),
  };
}

/** What selecting `id` selects: the item, or its whole group unless that group is entered. */
function unitOf(state: EditorState, id: string): string[] {
  const gid = groupIdOf(state.doc, id);
  return gid && gid !== state.enteredGroup ? groupMembers(state.doc, gid) : [id];
}

/** One step back out of an entered group: the whole group selected. Null if not in one. */
function leaveGroup(state: EditorState): EditorState | null {
  if (!state.enteredGroup) return null;
  const ids = groupMembers(state.doc, state.enteredGroup);
  return ids.length ? { ...state, enteredGroup: null, selectedIds: ids, msg: '' } : null;
}

/** Insert tools are for one use: once something has been made the pointer goes back to being a
 * pointer, so the next drag moves what was just drawn instead of drawing over it. Auto and Pen
 * stay on, since drawing by hand is a string of strokes. */
function releasedTool(state: EditorState): Pick<EditorState, 'tool'> {
  const sticky = state.toolLocked || state.tool === 'sketch' || state.tool === 'pen' || state.tool === 'hand';
  return { tool: sticky ? state.tool : 'select' };
}

/** Picks up a tool. One that makes things lets go of the selection first: a click that clears a
 * selection does only that, so with the last shape still selected the new tool's first click
 * would vanish. Select and Hand act on the selection, so they keep it. */
function pickTool(state: EditorState, tool: MouseTool, lock = false): EditorState {
  const keeps = tool === 'select' || tool === 'hand';
  return { ...state, tool, toolLocked: lock, selectedIds: keeps ? state.selectedIds : [] };
}

function confirmDraw(state: EditorState): EditorState {
  if (!state.draw) return state;
  const r = normRect(state.draw.anchor, state.cursor);
  const shape: Shape = {
    id: newId(),
    kind: state.draw.kind,
    ...r,
    label: '',
    ...(state.draw.kind === 'triangle' ? { direction: 'up' as const } : {}),
  };
  return { ...editNew(state, addShape(state.doc, shape), shape), lastEdit: drawEdit(state.draw.kind, shape) };
}

/** What `.` needs to make `shape` again. */
function drawEdit(shapeKind: DrawKind, { w, h, direction }: Shape): LastEdit {
  return { kind: 'draw', shapeKind, w, h, ...(direction ? { direction } : {}) };
}

/** Shows a just-created shape with its text editor open: making a shape and labelling it is one
 * motion (and one undo step). */
function editNew(state: EditorState, doc: Doc, shape: Shape): EditorState {
  return {
    ...state,
    ...releasedTool(state),
    base: state.doc,
    doc,
    mode: 'insert',
    draw: null,
    editingId: shape.id,
    editingIsNew: true,
    editingBox: { w: shape.w, h: shape.h },
    selectedIds: [shape.id],
    activeId: shape.id,
    enteredGroup: null,
    msg: '',
  };
}

const centerOf = (s: { x: number; y: number; w: number; h: number }): Pt => ({ x: s.x + s.w / 2, y: s.y + s.h / 2 });

/** Attaches `link`'s far end to `shape`, for a shape inserted where an arrow was dropped. */
function attachLink(doc: Doc, link: string | undefined, shape: Shape): Doc {
  return link ? setConnectorEndpoint(doc, link, 'to', { shapeId: shape.id, ...centerOf(shape) }) : doc;
}

/** Centre for a `w`×`h` shape inserted at `p`. At the end of a dropped arrow it sits *beyond*
 * the tip, in the direction the arrow was going, so the arrow keeps the length it was drawn. */
function insertCenter(state: EditorState, p: Pt, w: number, h: number, link?: string): Pt {
  const from = link ? findConnector(state.doc, link)?.from : undefined;
  const c = snapPt(p);
  if (!from) return c;
  const dx = p.x - from.x;
  const dy = p.y - from.y;
  return Math.abs(dx) >= Math.abs(dy)
    ? { x: c.x + (Math.sign(dx) * w) / 2, y: c.y }
    : { x: c.x, y: c.y + (Math.sign(dy) * h) / 2 };
}

/**
 * Places a shape straight onto the canvas at `p` — the shape picker's and the context menu's
 * "insert here". There's no drag to size it, so it lands DEFAULT_W×DEFAULT_H centered on the
 * clicked point (both halves are whole grid steps, so the corners stay snapped). Its text
 * editor opens, as after drawing one.
 */
function insertShapeAt(state: EditorState, kind: DrawKind, p: Pt, link?: string): EditorState {
  const c = insertCenter(state, p, DEFAULT_W, DEFAULT_H, link);
  const direction = kind === 'triangle' ? { direction: 'up' as const } : {};
  const shape: Shape = {
    id: newId(),
    kind,
    x: c.x - DEFAULT_W / 2,
    y: c.y - DEFAULT_H / 2,
    w: DEFAULT_W,
    h: DEFAULT_H,
    label: '',
    ...direction,
  };
  const doc = attachLink(addShape(state.doc, shape), link, shape);
  return { ...editNew(state, doc, shape), lastEdit: drawEdit(kind, shape) };
}

/**
 * Adds a shape like `id` on the given side of it, connected by an arrow — what clicking a
 * connect dot or Alt+Shift+hjkl does, so a flow is built by clicking onward rather than by drawing, sizing and
 * wiring up each box. It copies the look and size but not the text. If the spot is taken (a
 * second branch off the same side), the new shape slides along that side to the first free one.
 */
/** The shape an arrow comes to `id` from ('before') or goes to ('after'), or that is joined to it
 * either way and lies below or above; the nearest of several. */
function linkedShape(doc: Doc, id: string, to: LinkedAs): Shape | undefined {
  const src = findShape(doc, id);
  if (!src) return undefined;
  const at = centerOf(src);
  const away = (s: Shape) => Math.hypot(centerOf(s).x - at.x, centerOf(s).y - at.y);
  return doc.connectors
    .flatMap((c) => {
      const [tail, head] = c.arrowDirection === 'start' ? [c.to, c.from] : [c.from, c.to];
      const ends = to === 'after' ? [[tail, head]] : to === 'before' ? [[head, tail]] : [[tail, head], [head, tail]];
      return ends.flatMap(([here, there]) => {
        const s = here.shapeId === id && there.shapeId && there.shapeId !== id ? findShape(doc, there.shapeId) : undefined;
        return s ? [s] : [];
      });
    })
    .filter((s) => {
      if (to === 'before' || to === 'after') return true;
      return nearestSide(src, centerOf(s)) === (to === 'below' ? 'bottom' : 'top');
    })
    .sort((a, b) => away(a) - away(b))[0];
}

/** With `before` the arrow comes from the new shape instead of going to it. */
function growShape(state: EditorState, id: string, side: LoopSide, before = false): EditorState {
  const src = findShape(state.doc, id);
  if (!src) return state;
  // An image or a pen stroke has no blank version of itself to repeat.
  const plain = src.kind === 'image' || src.kind === 'freedraw' || src.kind === 'text';
  const w = plain ? DEFAULT_W : src.w;
  const h = plain ? DEFAULT_H : src.h;
  const c = centerOf(src);
  const shape: Shape = {
    id: newId(),
    kind: plain ? 'rect' : src.kind,
    ...spotBeside(state.doc, src, side, w, h),
    w,
    h,
    label: '',
    ...(src.color ? { color: src.color } : {}),
    ...(src.fontSize ? { fontSize: src.fontSize } : {}),
    ...(plain
      ? {}
      : {
          ...(src.direction ? { direction: src.direction } : {}),
          ...(src.filled ? { filled: src.filled } : {}),
          ...(src.dashed ? { dashed: src.dashed } : {}),
          ...(src.strokeWidth ? { strokeWidth: src.strokeWidth } : {}),
          ...(src.textAlign ? { textAlign: src.textAlign } : {}),
        }),
  };
  const link: Connector = {
    id: newId(),
    from: before ? { shapeId: shape.id, ...centerOf(shape) } : { shapeId: src.id, ...c },
    to: before ? { shapeId: src.id, ...c } : { shapeId: shape.id, ...centerOf(shape) },
    label: '',
  };
  const doc = addConnector(addShape(state.doc, shape), link);
  return editNew(state, doc, shape);
}

/** The one shape the keyboard acts on: the selected one, or in a selected group the one last
 * clicked. */
function currentShape(state: EditorState): Shape | undefined {
  const { selectedIds, activeId } = state;
  const id = selectedIds.length === 1 ? selectedIds[0] : selectedIds.find((i) => i === activeId);
  return id ? findShape(state.doc, id) : undefined;
}

/** hjkl: selects the next thing over on `side` (see stopsOf). With nothing selected, starts at
 * the one nearest `middle`, the centre of the screen. */
function stepSide(state: EditorState, side: LoopSide, middle: Pt): EditorState {
  const { doc, selectedIds: ids } = state;
  const stops = stopsOf(doc, state.enteredGroup);
  if (!stops.length) return { ...state, msg: '図形がありません' };
  const mid = ({ box }: Stop) => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
  let target: Stop | undefined;
  if (ids.length) {
    // From the one last clicked, if several are selected; else from all of them.
    const at = currentShape(state)?.id ?? (ids.length === 1 ? ids[0] : undefined);
    const here = at && stops.find((s) => s.ids.includes(at));
    // An arrow between shapes is a place to step from too: where its label goes.
    const link = findConnector(doc, ids[0]);
    const from = here ? here.box : (bboxOf(doc, ids) ?? (link && { ...connectorLabelPos(doc, link), w: 0, h: 0 }));
    target = from && neighbour(stops.filter((s) => !s.ids.some((id) => ids.includes(id))), from, side);
    if (!target) return { ...state, msg: 'その方向に図形はありません' };
  } else {
    const far = (s: Stop) => Math.hypot(mid(s).x - middle.x, mid(s).y - middle.y);
    target = stops.reduce((best, s) => (far(s) < far(best) ? s : best));
  }
  const shape = findShape(doc, target.ids[0]);
  return {
    ...state,
    selectedIds: target.ids,
    activeId: target.ids[0],
    cursor: snapPt(shape ? labelCenter(shape) : mid(target)),
    msg: '',
  };
}

/** The shape a new arrow would attach to if confirmed with the cursor where it is now — the
 * same lookup `confirmArrow` performs, so `connectTarget` (and the ring the Canvas draws from
 * it) can never promise a connection the commit wouldn't actually make. */
function arrowTargetId(state: EditorState): string | null {
  return arrowTarget(state)?.id ?? null;
}

function arrowTarget(state: EditorState): Shape | undefined {
  return state.free ? undefined : connectTargetAt(state.doc, state.cursor);
}

/** A pointer position as the reducer should use it: on the grid, unless Alt is held. */
function pointerPt(state: EditorState, p: Pt): Pt {
  return state.free ? { x: p.x, y: p.y } : snapPt(p);
}

function confirmArrow(state: EditorState): EditorState {
  if (!state.arrowFrom) return state;
  const target = arrowTarget(state);
  const selfLoop = !!target && target.id === state.arrowFrom.shapeId;
  let from = state.arrowFrom;
  let to: Endpoint;
  if (selfLoop) {
    // Same shape at both ends → a self-loop: store each end's foot as a bbox-normalized
    // anchor (see Endpoint) — exit on the side the arrow started from, re-enter on the
    // side the cursor dragged toward — so the loop follows the shape on move and resize.
    from = { shapeId: target!.id, ...SIDE_NORM[state.arrowFromSide ?? 'top'] };
    to = { shapeId: target!.id, ...SIDE_NORM[nearestSide(target!, state.cursor)] };
  } else {
    to = target
      ? { shapeId: target.id, x: target.x + target.w / 2, y: target.y + target.h / 2 }
      : { ...pointerPt(state, state.cursor) };
  }
  const c: Connector = { id: newId(), from, to, label: '' };
  return commit(state, addConnector(state.doc, c), {
    mode: 'normal',
    arrowFrom: null,
    arrowFromSide: null,
    connectTarget: null,
    selectedIds: [c.id],
    msg: 'connected',
    ...releasedTool(state),
  });
}

/** Home-row-first key order for hint labels: easiest keys assigned first. */
const HINT_LETTERS = [
  'a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'w', 'e', 'r', 'u', 'i', 'o', 'p', 'q', 't', 'y',
  'z', 'x', 'c', 'v', 'b', 'n', 'm',
];

/** Most targets labelable with 1–2 letter prefix-free labels (every letter used as a prefix). */
const HINT_CAPACITY = HINT_LETTERS.length * HINT_LETTERS.length;

/**
 * EasyMotion-style label assignment: up to `HINT_LETTERS.length` targets each get a single
 * letter (in order, so the first entries — the nearest shapes — get the easiest keys). Beyond
 * that, the last-assigned single letters are "demoted" to two-letter prefixes instead (combined
 * with every letter as a second key), so no label is ever a prefix of another label.
 * `n` must not exceed HINT_CAPACITY (callers clamp).
 */
function assignHintLabels(n: number): string[] {
  const k = HINT_LETTERS.length;
  if (n <= k) return HINT_LETTERS.slice(0, n);
  let prefixCount = 1;
  while (prefixCount < k && k - prefixCount + prefixCount * k < n) prefixCount++;
  const singles = HINT_LETTERS.slice(0, k - prefixCount);
  const prefixes = HINT_LETTERS.slice(k - prefixCount);
  const labels = [...singles];
  for (const prefix of prefixes) {
    for (const second of HINT_LETTERS) {
      if (labels.length >= n) return labels;
      labels.push(prefix + second);
    }
  }
  return labels;
}

/** Enters HINT mode: shapes get jump labels, nearest-to-cursor sorted first so it gets the
 * easiest label. Connectors aren't hinted; past HINT_CAPACITY the farthest shapes get none. */
function startHint(state: EditorState): EditorState {
  const shapes = state.doc.shapes;
  if (!shapes.length) return { ...state, msg: 'no shapes' };
  const dist = (s: Shape) => {
    const c = labelCenter(s);
    return Math.hypot(c.x - state.cursor.x, c.y - state.cursor.y);
  };
  const sorted = [...shapes].sort((a, b) => dist(a) - dist(b)).slice(0, HINT_CAPACITY);
  const labels = assignHintLabels(sorted.length);
  const entries: HintEntry[] = sorted.map((s, i) => ({ id: s.id, label: labels[i], center: labelCenter(s) }));
  return {
    ...state,
    mode: 'hint',
    hint: { entries, typed: '' },
    msg: 'HINT: type a label, Esc to cancel',
  };
}

/** Handles a keystroke while in HINT mode: Esc cancels, a matching letter narrows or (once a
 * full label is typed) jumps the cursor to that shape's center and selects it — expanding to
 * the whole group like a click would. Keys that match no remaining label are ignored. */
function handleHintKey(state: EditorState, key: string): EditorState {
  if (key === 'Escape') return { ...state, mode: 'normal', hint: null, msg: '' };
  if (!state.hint) return state;
  if (key.length !== 1 || !/[a-z]/i.test(key)) return state;
  const typed = state.hint.typed + key.toLowerCase();
  const hit = state.hint.entries.find((e) => e.label === typed);
  if (hit) {
    const gid = groupIdOf(state.doc, hit.id);
    return {
      ...state,
      mode: 'normal',
      hint: null,
      cursor: snapPt(hit.center),
      selectedIds: gid ? groupMembers(state.doc, gid) : [hit.id],
      msg: '',
    };
  }
  const stillPossible = state.hint.entries.some((e) => e.label.startsWith(typed));
  if (!stillPossible) return state;
  return { ...state, hint: { entries: state.hint.entries, typed } };
}

/** Box a fresh text shape is created with: roomy enough to aim at and start typing into, and
 * the floor its auto-fit then grows from but never shrinks below (see fitToLabel). */
export const TEXT_START_BOX = { w: GRID * 8, h: GRID * 2 };

function startTextInsert(state: EditorState, p: Pt, link?: string): EditorState {
  // `p` is where the user aimed (double-click, cursor, context menu), so it becomes the box's
  // *center*, not its corner — same as insertShapeAt. Both TEXT_START_BOX dimensions are *even*
  // multiples of GRID, so half of each is still a whole one and the corner lands back on the
  // grid; an odd multiple would leave it half a step off.
  const c = insertCenter(state, p, TEXT_START_BOX.w, TEXT_START_BOX.h, link);
  const shape: Shape = {
    id: newId(),
    kind: 'text',
    x: c.x - TEXT_START_BOX.w / 2,
    y: c.y - TEXT_START_BOX.h / 2,
    ...TEXT_START_BOX,
    label: '',
  };
  return editNew(state, attachLink(addShape(state.doc, shape), link, shape), shape);
}

function startEdit(state: EditorState, id: string, keys = ''): EditorState {
  const s = findShape(state.doc, id);
  return {
    ...state,
    base: state.doc,
    mode: 'insert',
    editingId: id,
    editingIsNew: false,
    editingKeys: keys,
    editingBox: s ? { w: s.w, h: s.h } : null,
    selectedIds: [id],
    activeId: id,
    // Editing one member of a group is working inside it, so it stays the one selected after.
    enteredGroup: groupIdOf(state.doc, id) ?? null,
    ...releasedTool(state),
  };
}

/** Clipboard from the selection: shapes plus connectors that stay valid. A
 * frame brings what's in it, the same as when it's moved. */
function yankSelection(state: EditorState): Clipboard | null {
  const ids = new Set(frameContainedIds(state.doc, state.selectedIds));
  const shapes = state.doc.shapes.filter((s) => ids.has(s.id));
  const shapeIds = new Set(shapes.map((s) => s.id));
  const selected = new Set(state.selectedIds);
  const connectors = state.doc.connectors.filter((c) => {
    const bound = [c.from, c.to].filter((e) => e.shapeId);
    if (bound.some((e) => !shapeIds.has(e.shapeId as string))) return false;
    return selected.has(c.id) || bound.length === 2;
  });
  if (!shapes.length && !connectors.length) return null;
  return {
    shapes: shapes.map((s) => ({ ...s })),
    connectors: connectors.map((c) => ({ ...c, from: { ...c.from }, to: { ...c.to } })),
  };
}

/** Fresh copies of clipboard items, shifted by (dx, dy): new ids, connectors re-pointed at the
 * copies, and — so a copy never ends up in one group with its original — new group ids. A
 * member copied out of its group on its own is left ungrouped unless `keepLone`. */
function cloneItems(clip: Clipboard, dx: number, dy: number, keepLone = false): Clipboard & { idMap: Map<string, string> } {
  const idMap = new Map<string, string>(clip.shapes.map((s) => [s.id, newId()]));
  const sizes = new Map<string, number>();
  for (const { groupId } of [...clip.shapes, ...clip.connectors]) {
    if (groupId) sizes.set(groupId, (sizes.get(groupId) ?? 0) + 1);
  }
  const groups = new Map<string, string>();
  for (const [gid, n] of sizes) if (n > 1 || keepLone) groups.set(gid, newId());
  // Only a member of a real group carries the key at all; a lone copy taken out of one doesn't.
  const regroup = (gid?: string) => (gid ? { groupId: groups.get(gid) } : {});
  const shapes = clip.shapes.map((s) => ({
    ...s,
    id: idMap.get(s.id) as string,
    x: s.x + dx,
    y: s.y + dy,
    ...regroup(s.groupId),
  }));
  const connectors = clip.connectors.map((c) => {
    // A self-loop's x/y are positions *on* the shape (0..1), not on the canvas: no shifting.
    const loop = isSelfLoop(c);
    const remap = (e: Endpoint): Endpoint => ({
      ...e,
      ...(e.shapeId ? { shapeId: idMap.get(e.shapeId) } : {}),
      ...(loop ? {} : { x: e.x + dx, y: e.y + dy }),
    });
    return {
      ...c,
      id: newId(),
      from: remap(c.from),
      to: remap(c.to),
      ...(c.waypoints ? { waypoints: c.waypoints.map((p) => ({ x: p.x + dx, y: p.y + dy })) } : {}),
      ...regroup(c.groupId),
    };
  });
  return { shapes, connectors, idMap };
}

function pasteClipboard(state: EditorState, clip: Clipboard, atPoint?: Pt): EditorState {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of clip.shapes) {
    xs.push(s.x);
    ys.push(s.y);
  }
  for (const c of clip.connectors) {
    for (const e of [c.from, c.to]) {
      if (!e.shapeId) {
        xs.push(e.x);
        ys.push(e.y);
      }
    }
  }
  if (!xs.length) return { ...state, msg: 'clipboard empty' };
  const at = snapPt(atPoint ?? state.cursor);
  const dx = at.x - Math.min(...xs);
  const dy = at.y - Math.min(...ys);
  const { shapes, connectors } = cloneItems(clip, dx, dy);
  const doc: Doc = {
    shapes: [...state.doc.shapes, ...shapes],
    connectors: [...state.doc.connectors, ...connectors],
  };
  return commit(state, doc, {
    selectedIds: [...shapes.map((s) => s.id), ...connectors.map((c) => c.id)],
    msg: 'pasted',
  });
}

/** Clones a Template's shapes/connectors with fresh ids and a fresh shared groupId (so the
 * stamp lands as one group, and repeated insertions never collide with each other), centered
 * on `at` (a sidebar drag-and-drop's drop point) or, absent that, the cursor (the toolbar's
 * insert path). Mirrors pasteClipboard's id-remap, but also remaps groupId — a template's
 * shapes all deliberately share one groupId in their local definition (see templates.ts).
 *
 * Typed structurally rather than as a `Template` because the framework panel builds its board
 * from a Framework (see model/frameworks.ts) rather than loading a stored stamp, and inserts
 * it through here — a board simply carries no groupId, so the remap is a no-op for it. */
function insertTemplate(
  state: EditorState,
  tpl: { name: string; shapes: Shape[]; connectors: Connector[] },
  at?: Pt,
): EditorState {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const sh of tpl.shapes) {
    minX = Math.min(minX, sh.x);
    minY = Math.min(minY, sh.y);
    maxX = Math.max(maxX, sh.x + sh.w);
    maxY = Math.max(maxY, sh.y + sh.h);
  }
  // Line-heavy templates (see templates.ts) put most of their extent in free connector
  // endpoints rather than shape bboxes, so those need to count toward the bbox too — mirrors
  // pasteClipboard's own xs/ys collection.
  for (const c of tpl.connectors) {
    for (const e of [c.from, c.to]) {
      if (e.shapeId) continue;
      minX = Math.min(minX, e.x);
      minY = Math.min(minY, e.y);
      maxX = Math.max(maxX, e.x);
      maxY = Math.max(maxY, e.y);
    }
  }
  if (minX === Infinity) return state;
  const anchor = snapPt(at ?? state.cursor);
  const dx = anchor.x - (minX + maxX) / 2;
  const dy = anchor.y - (minY + maxY) / 2;
  const { shapes, connectors } = cloneItems(tpl, dx, dy, true);
  const doc: Doc = {
    shapes: [...state.doc.shapes, ...shapes],
    connectors: [...state.doc.connectors, ...connectors],
  };
  return commit(state, doc, {
    selectedIds: [...shapes.map((sh) => sh.id), ...connectors.map((c) => c.id)],
    msg: `inserted ${tpl.name}`,
  });
}

/** Copy clipboard items next to where they came from (Ctrl+D duplicate, or Ctrl+V) — or exactly there if nothing is left in that place, i.e. after a cut. */
function pasteWithOffset(state: EditorState, clip: Clipboard, offset: number): EditorState {
  // Steps on past the original, and any copy already there, instead of hiding exactly over it.
  // An arrow counts by a loose end only: a bound end's stored point needn't be where it's drawn.
  const at = (a: Pt, b: Pt, by: number) => b.x === a.x + by && b.y === a.y + by;
  const looseAt = (a: Endpoint, b: Endpoint, by: number) => !a.shapeId && !b.shapeId && at(a, b, by);
  const taken = (by: number) =>
    clip.shapes.some((s) => state.doc.shapes.some((t) => t.kind === s.kind && at(s, t, by))) ||
    clip.connectors.some((c) =>
      state.doc.connectors.some((t) => looseAt(c.from, t.from, by) || looseAt(c.to, t.to, by)),
    );
  let by = 0;
  while (taken(by)) by += offset;
  const { shapes, connectors } = cloneItems(clip, by, by);
  const doc: Doc = {
    shapes: [...state.doc.shapes, ...shapes],
    connectors: [...state.doc.connectors, ...connectors],
  };
  return commit(state, doc, {
    selectedIds: [...shapes.map((s) => s.id), ...connectors.map((c) => c.id)],
    msg: 'duplicated',
  });
}

function copySelection(state: EditorState): EditorState {
  if (!state.selectedIds.length) return { ...state, msg: 'select something first' };
  const clip = yankSelection(state);
  if (!clip) return { ...state, msg: 'nothing to copy' };
  return { ...state, clipboard: clip, msg: 'copied' };
}

function duplicateSelection(state: EditorState): EditorState {
  const clip = state.selectedIds.length ? yankSelection(state) : null;
  if (!clip) return { ...state, msg: 'select something first' };
  return pasteWithOffset(state, clip, GRID * 2);
}

interface SearchMatch {
  id: string;
  pos: Pt;
}

/** Case-insensitive substring match against shape and connector labels, in document order
 * (shapes then connectors, array order) — this fixed order is what F3 cycles through. */
function searchMatches(doc: Doc, query: string): SearchMatch[] {
  const q = query.toLowerCase();
  // As drawn first (`**JWT**発行` is found by "JWT発行"), then as typed.
  const hit = (label: string) => plainText(label).toLowerCase().includes(q) || label.toLowerCase().includes(q);
  const matches: SearchMatch[] = [];
  for (const s of doc.shapes) {
    if (hit(s.label)) matches.push({ id: s.id, pos: labelCenter(s) });
  }
  for (const c of doc.connectors) {
    if (hit(c.label)) matches.push({ id: c.id, pos: connectorLabelPos(doc, c) });
  }
  return matches;
}

/** Jumps the cursor to `hit` and selects it (whole group, if grouped) — same semantics as a
 * hint-jump landing or a click. Records the hit as the position F3 steps from. */
function jumpToMatch(state: EditorState, hit: SearchMatch): EditorState {
  const gid = groupIdOf(state.doc, hit.id);
  return {
    ...state,
    cursor: snapPt(hit.pos),
    selectedIds: gid ? groupMembers(state.doc, gid) : [hit.id],
    lastSearchHit: hit.id,
    msg: '',
  };
}

/** Confirms the search prompt: empty query closes with no effect; otherwise jumps to
 * whichever match is nearest the current cursor and records the query for F3. */
function confirmSearch(state: EditorState): EditorState {
  const query = state.search.trim();
  if (!query) return { ...state, mode: 'normal', search: '' };
  const matches = searchMatches(state.doc, query);
  if (!matches.length) {
    return {
      ...state,
      mode: 'normal',
      search: '',
      lastSearch: query,
      lastSearchHit: null,
      msg: `no match: ${query}`,
    };
  }
  const dist = (m: SearchMatch) => Math.hypot(m.pos.x - state.cursor.x, m.pos.y - state.cursor.y);
  const nearest = matches.reduce((best, m) => (dist(m) < dist(best) ? m : best));
  return { ...jumpToMatch(state, nearest), mode: 'normal', search: '', lastSearch: query };
}

/** F3 / Shift+F3: re-evaluates the last search against the current doc (so a deleted shape can't crash
 * it) and steps to the next/previous match in document order, wrapping around. Steps relative
 * to the match the last jump landed on (`lastSearchHit`, not the selection — a group jump also
 * selects sibling matches); if that hit no longer matches (deleted, relabeled, or a fresh
 * no-match search), it starts at the first match, or backwards at the last. */
function stepSearch(state: EditorState, dir: 1 | -1): EditorState {
  const query = state.lastSearch;
  if (!query) return { ...state, msg: 'no previous search' };
  const matches = searchMatches(state.doc, query);
  if (!matches.length) return { ...state, msg: `no match: ${query}` };
  const curIdx = matches.findIndex((m) => m.id === state.lastSearchHit);
  const n = matches.length;
  const nextIdx = curIdx === -1 ? (dir === 1 ? 0 : n - 1) : (curIdx + dir + n) % n;
  return jumpToMatch(state, matches[nextIdx]);
}

/**
 * `.`: does `lastEdit` again at the cursor, which the caller has put where the pointer is. What
 * it makes isn't left selected, so stamping several doesn't keep opening the selection's bar.
 */
function repeatLastEdit(state: EditorState): EditorState {
  const edit = state.lastEdit;
  if (!edit) return { ...state, msg: '繰り返す操作がありません' };
  const done = { selectedIds: [], msg: '直前の操作を繰り返しました' };
  const c = snapPt(state.cursor);
  switch (edit.kind) {
    case 'draw': {
      const shape: Shape = {
        id: newId(),
        kind: edit.shapeKind,
        x: c.x - snap(edit.w / 2),
        y: c.y - snap(edit.h / 2),
        w: edit.w,
        h: edit.h,
        label: '',
        ...(edit.direction ? { direction: edit.direction } : {}),
      };
      return commit(state, addShape(state.doc, shape), done);
    }
    case 'text': {
      // Same size and placement the original ended up with: typed into a TEXT_START_BOX centred
      // on its point, which then grows right and down for a long label.
      const size = textShapeSize(edit.text);
      const shape: Shape = {
        id: newId(),
        kind: 'text',
        x: c.x - TEXT_START_BOX.w / 2,
        y: c.y - TEXT_START_BOX.h / 2,
        w: Math.max(TEXT_START_BOX.w, size.w),
        h: Math.max(TEXT_START_BOX.h, size.h),
        label: edit.text,
      };
      return commit(state, addShape(state.doc, shape), done);
    }
    case 'paste':
      return { ...pasteClipboard(state, edit.clip), ...done };
    case 'delete': {
      const id = shapeAt(state.doc, state.cursor)?.id ?? connectorAt(state.doc, state.cursor)?.id;
      if (!id) return { ...state, msg: 'ポインタの下に図形がありません' };
      return commit(state, deleteItem(state.doc, id), done);
    }
  }
}

function handleKey(state: EditorState, key: string, ctrl: boolean, shift: boolean): EditorState {
  if (ctrl) {
    if (key === 'z') return reduceCore(state, { type: 'UNDO' });
    if (key === 'y' || key === 'r') return reduceCore(state, { type: 'REDO' });
    return state;
  }
  if (state.mode === 'draw' || state.mode === 'arrow') {
    return key === 'Escape' ? cancelTransient(state, { msg: 'cancelled' }) : state;
  }
  if (key === 'Escape') {
    if (state.base !== null || state.marquee !== null || state.sketch !== null) {
      return cancelTransient(state, { selectedIds: [], msg: 'cancelled', showHelp: false });
    }
    return leaveGroup(state) ?? { ...state, selectedIds: [], msg: '', showHelp: false };
  }
  if (key === 'Delete' || key === 'Backspace' || key === 'd' || key === 'x') {
    if (!state.selectedIds.length) return state;
    const doc = state.selectedIds.reduce((d, id) => deleteItem(d, id), state.doc);
    // Nothing takes the deleted item's place as the selection: a second Delete, or the next
    // letter typed, must not land on something the user didn't pick.
    return commit(state, doc, { selectedIds: [], msg: 'deleted', lastEdit: { kind: 'delete' } });
  }
  if (key === 'Tab') return stepShape(state, shift ? -1 : 1);
  if (key === 'w') return stepShape(state, 1);
  if (key === 'b') return stepShape(state, -1);
  if (key === 'f') return startHint(state);
  if (key === 'u') return reduceCore(state, { type: 'UNDO' });
  if (key === 'y') return reduceCore(state, { type: 'COPY' });
  if (key === '?') return { ...state, showHelp: !state.showHelp };
  // Before the tools: with a shape selected `a` writes in it and `o` goes on from it.
  const grow = GROW_KEYS[key];
  const from = grow && currentShape(state);
  if (from) {
    const there = linkedShape(state.doc, from.id, grow.to);
    if (there) return startEdit(state, there.id, EDIT_KEYS.a);
    return reduceCore(state, { type: 'GROW_SIDE', side: grow.side, before: grow.to === 'before' || grow.to === 'above' });
  }
  const editKeys = key === 'F2' || key === 'Enter' ? '' : EDIT_KEYS[key];
  if (editKeys !== undefined && state.selectedIds.length === 1) return startEdit(state, state.selectedIds[0], editKeys);
  // Tool shortcuts (see TOOL_KEYS).
  const tool = toolForKey(key);
  if (tool) return { ...pickTool(state, tool), msg: `tool: ${tool}` };
  const delta = arrowDelta(key, GRID * (shift ? BIG_STEP : 1));
  if (delta && state.selectedIds.length) {
    // Each arrow-key nudge here is its own atomic move (no transient/base to freeze), so
    // containment is decided fresh against the current doc every press — which for a single
    // press *is* "at move start".
    const ids = frameContainedIds(state.doc, state.selectedIds);
    return commit(state, translateItems(state.doc, ids, delta.x, delta.y));
  }
  return state;
}

/**
 * Size patch keeping `label` inside `s`, or null when there's nothing to change.
 *
 * Only a text shape is ever resized by its label, because a text shape *is* its label: there's
 * no outline around it for the text to stay inside, so it takes whatever room the text needs,
 * anchored at its top-left the way every label edit has always sized it. Every other kind keeps
 * exactly the box it was drawn with — a label too long for it wraps inside it instead (see
 * wrapLabel), rather than the shape resizing itself to chase the text.
 *
 * `floor` is the size the shape had when the edit began (`editingBox`, or the pre-edit doc for
 * the sidebar field). The box grows past it as the text needs, and gives that growth back when
 * the text shrinks again — but never goes below it. Without that floor a box would collapse out
 * from under the caret: a fresh text shape is created roomy to type into, then sized to its
 * label, so the very first character used to snap it down to one character wide.
 */
function fitToLabel(
  s: Shape,
  label: string,
  floor: { w: number; h: number },
  typing = false,
): Partial<Shape> | null {
  if (s.kind !== 'text') return null;
  const need = textShapeSize(label, s.fontSize, typing);
  const w = Math.max(floor.w, need.w);
  const h = Math.max(floor.h, need.h);
  if (w === s.w && h === s.h) return null;
  return { w, h };
}

/** The floor `fitToLabel` sizes against for the shape currently in the text-edit overlay. */
function editFloor(state: EditorState, s: Shape): { w: number; h: number } {
  return state.editingBox ?? { w: s.w, h: s.h };
}

function commitInsert(state: EditorState, label: string): EditorState {
  const id = state.editingId;
  if (!id) return { ...state, mode: 'normal' };
  const trimmed = label.replace(/\s+$/, '');
  const conn = state.doc.connectors.find((c) => c.id === id);
  let doc: Doc;
  // `.` repeats making a text, not editing the label of something that was there.
  let textCreate: LastEdit | undefined;
  if (conn) {
    doc = {
      ...state.doc,
      connectors: state.doc.connectors.map((c) => (c.id === id ? { ...c, label: trimmed } : c)),
    };
  } else {
    const s = findShape(state.doc, id);
    if (!s) return cancelTransient(state);
    if (s.kind === 'text' && trimmed === '') {
      doc = deleteItem(state.doc, id);
    } else {
      // Re-fit on commit as well as live (INSERT_AUTOSIZE): trimming the trailing whitespace
      // can change the size, and a label can reach here without a keystroke ever passing
      // through the overlay's input handler.
      const patch: Partial<Shape> = { label: trimmed, ...(fitToLabel(s, trimmed, editFloor(state, s)) ?? {}) };
      doc = updateShape(state.doc, id, patch);
      if (state.editingIsNew && s.kind === 'text' && trimmed !== '') {
        textCreate = { kind: 'text', text: trimmed };
      }
    }
  }
  const changed = state.base !== null && doc !== state.base;
  return {
    ...state,
    doc,
    undo: changed ? [...state.undo, state.base as Doc].slice(-UNDO_LIMIT) : state.undo,
    redo: changed ? [] : state.redo,
    base: null,
    mode: 'normal',
    editingId: null,
    editingIsNew: false,
    editingBox: null,
    selectedIds: state.selectedIds.filter(
      (sid) => doc.shapes.some((s) => s.id === sid) || doc.connectors.some((c) => c.id === sid),
    ),
    ...(textCreate ? { lastEdit: textCreate } : {}),
  };
}

export function reduce(state: EditorState, action: Action): EditorState {
  let result = reduceCore(state, action);
  // Selecting anything outside the entered group (or nothing at all) is leaving it.
  if (
    result.enteredGroup &&
    !result.selectedIds.some((id) => groupIdOf(result.doc, id) === result.enteredGroup)
  ) {
    result = { ...result, enteredGroup: null };
  }
  return result;
}

/** Mouse-initiated actions that implicitly cancel HINT mode (like other transient modes),
 * so a click/drag never operates while stale hint badges are shown. */
const MOUSE_CANCEL_ACTIONS = new Set<Action['type']>([
  'CLICK', 'DBL_CLICK', 'DRAG_START', 'DRAG_DUPLICATE', 'GROW_SHAPE', 'BEND_START', 'SKETCH_START', 'MARQUEE_START',
  'ENDPOINT_DRAG_START', 'WAYPOINT_DRAG_START', 'ELBOW_DRAG_START',
  'START_DRAW_AT', 'START_ARROW_AT', 'TEXT_AT', 'CONTEXT_MENU_OPEN',
]);

function reduceCore(state: EditorState, action: Action): EditorState {
  if (state.mode === 'hint' && MOUSE_CANCEL_ACTIONS.has(action.type)) {
    state = { ...state, mode: 'normal', hint: null, msg: '' };
  }
  switch (action.type) {
    case 'KEY': {
      if (state.mode === 'insert' || state.mode === 'search') return state;
      if (state.mode === 'hint') return handleHintKey(state, action.key);
      return handleKey(state, action.key, action.ctrl, !!action.shift);
    }

    case 'CLICK': {
      const p = pointerPt(state, action.p);
      if (state.mode === 'draw') return confirmDraw({ ...state, cursor: p });
      // Snapped, like MOUSE_CURSOR: the green connect ring is drawn from the *snapped*
      // cursor's `shapeAt`, so committing from the raw point let the two disagree within
      // half a grid step of a shape's edge — the ring promising a connection the release
      // didn't make, or the reverse.
      if (state.mode === 'arrow') return confirmArrow({ ...state, cursor: p });
      const conn = action.id ? undefined : connectorAt(state.doc, action.p);
      const hit = action.id ?? conn?.id ?? null;
      if (action.shift) {
        if (!hit) return { ...state, cursor: p };
        const unit = unitOf(state, hit);
        const has = unit.every((i) => state.selectedIds.includes(i));
        return {
          ...state,
          cursor: p,
          selectedIds: has
            ? state.selectedIds.filter((i) => !unit.includes(i))
            : [...new Set([...state.selectedIds, ...unit])],
          activeId: has ? state.activeId : hit,
          msg: '',
        };
      }
      return {
        ...state,
        cursor: p,
        selectedIds: hit ? unitOf(state, hit) : [],
        activeId: hit,
        msg: '',
      };
    }

    case 'DBL_CLICK': {
      if (!action.id) return startTextInsert(state, action.p);
      // Each double-click goes one level in: the group, then the text of the member.
      const gid = groupIdOf(state.doc, action.id);
      if (gid && gid !== state.enteredGroup) {
        return { ...state, enteredGroup: gid, selectedIds: [action.id], activeId: action.id, msg: '' };
      }
      return startEdit(state, action.id);
    }

    case 'MOUSE_CURSOR': {
      if (state.mode !== 'draw' && state.mode !== 'arrow') return state;
      const moved = { ...state, cursor: pointerPt(state, action.p) };
      if (state.mode !== 'arrow') return moved;
      return { ...moved, connectTarget: arrowTargetId(moved) };
    }

    case 'SET_FREE': {
      if (state.free === action.free) return state;
      const next = { ...state, free: action.free };
      return state.mode === 'arrow' ? { ...next, connectTarget: arrowTargetId(next) } : next;
    }

    case 'DRAG_START': {
      if (state.selectedIds.includes(action.id)) return { ...state, base: state.doc, activeId: action.id };
      // Dragging an unselected item reselects it (or its whole group, if grouped).
      return { ...state, base: state.doc, selectedIds: unitOf(state, action.id), activeId: action.id };
    }

    case 'DRAG_DUPLICATE': {
      const selectedIds = state.selectedIds.includes(action.id) ? state.selectedIds : unitOf(state, action.id);
      const clip = yankSelection({ ...state, selectedIds });
      if (!clip) return state;
      const { shapes, connectors, idMap } = cloneItems(clip, 0, 0);
      const doc: Doc = {
        shapes: [...state.doc.shapes, ...shapes],
        connectors: [...state.doc.connectors, ...connectors],
      };
      return {
        ...state,
        doc,
        base: doc,
        undoBase: state.doc,
        selectedIds: [...shapes.map((s) => s.id), ...connectors.map((c) => c.id)],
        activeId: idMap.get(action.id) ?? null,
      };
    }

    case 'GROW_SHAPE': {
      const src = findShape(state.doc, action.id);
      return src ? growShape(state, action.id, nearestSide(src, action.p)) : state;
    }

    case 'STEP_SIDE':
      return state.mode === 'normal' ? stepSide(state, action.side, action.middle) : state;

    case 'GROW_SIDE': {
      if (state.mode !== 'normal') return state;
      const src = currentShape(state);
      if (!src) return { ...state, msg: '伸ばす元の図形を1つ選んでください' };
      const grown = growShape(state, src.id, action.side, action.before);
      const shape = currentShape(grown);
      return shape ? { ...grown, cursor: snapPt(centerOf(shape)) } : grown;
    }

    case 'OFFER_LINK': {
      const c = state.selectedIds.length === 1 ? findConnector(state.doc, state.selectedIds[0]) : undefined;
      // Alt says "exactly there, attached to nothing", so there's nothing to offer.
      if (!c || !c.from.shapeId || c.to.shapeId || state.free) return state;
      return { ...state, contextMenu: { screen: action.screen, world: action.world, picker: true, link: c.id } };
    }

    case 'DRAG_MOVE': {
      const src = state.base ?? state.doc;
      // While copying, the pointer still names the original; what moves is its copy.
      const id = state.undoBase ? state.activeId : action.id;
      const orig = id ? findShape(src, id) : undefined;
      if (!orig) return state;
      const baseIds = state.selectedIds.includes(orig.id) ? state.selectedIds : [orig.id];
      // `src` is the doc snapshot taken at DRAG_START, so re-deriving frame membership from it
      // on every move event yields the same set throughout the drag — containment is decided
      // once, at drag start. The one thing that does move it is a peer's edit arriving mid-drag
      // (COLLAB_OPS rebases `base` onto it, deliberately: the alternative is rolling their work
      // back out of the doc and broadcasting that as a delete), so a shape a peer drops inside
      // the frame mid-drag joins the drag.
      // A copy brought its frame contents along already — and starts out exactly on top of the
      // original, where asking what the frame contains would pick up the original's too.
      const ids = state.undoBase ? baseIds : frameContainedIds(src, baseIds);
      return {
        ...state,
        doc: translateItems(src, ids, action.to.x - orig.x, action.to.y - orig.y),
      };
    }

    case 'CONNECTOR_DRAG_MOVE': {
      const src = state.base ?? state.doc;
      const ids = state.selectedIds.includes(action.id) ? state.selectedIds : [action.id];
      return { ...state, doc: translateItems(src, ids, action.dx, action.dy) };
    }

    case 'DRAG_RESIZE': {
      const ids = state.selectedIds;
      const base = state.base ?? state.doc;
      const box = bboxOf(base, ids);
      if (!box) return state;
      if (action.keepRatio && box.w > 0 && box.h > 0) {
        const w = box.w * Math.max(action.w / box.w, action.h / box.h);
        // Only one side can sit on the grid without bending the ratio; let it be the longer.
        const min = Math.max(GRID / box.w, GRID / box.h);
        const long = box.w >= box.h ? box.w : box.h;
        const want = (w / box.w) * long;
        const k = Math.max(min, (state.free ? want : snap(want)) / long);
        return { ...state, doc: scaleShapes(base, ids, box.w * k, box.h * k, action.anchor, box.w, box.h) };
      }
      const newW = state.free ? Math.max(1, action.w) : Math.max(GRID, snap(action.w));
      const newH = state.free ? Math.max(1, action.h) : Math.max(GRID, snap(action.h));
      return {
        ...state,
        doc: scaleShapes(base, ids, newW, newH, action.anchor, box.w, box.h),
      };
    }

    case 'DRAG_END':
      return commitBase(state);

    case 'ENDPOINT_DRAG_START':
      return {
        ...state,
        base: state.doc,
        selectedIds: [action.id],
        connectTarget: null,
      };

    case 'ENDPOINT_DRAG_MOVE': {
      // Resolved against the pre-drag doc (`base`, snapshotted on ENDPOINT_DRAG_START) rather
      // than the running one, so every move is idempotent with respect to the gesture so far:
      // sweeping the cursor over the other end's shape and off again leaves that other end
      // exactly as it started, instead of stranding it with whatever anchor the momentary
      // self-loop rewrote it to.
      const origDoc = state.base ?? state.doc;
      const conn = findConnector(origDoc, action.id);
      if (!conn) return state;
      const other = action.end === 'from' ? conn.to : conn.from;
      const otherEnd = action.end === 'from' ? 'to' : 'from';
      const wasLoop = isSelfLoop(conn);
      const near = state.free ? undefined : connectTargetAt(origDoc, action.p, ENDPOINT_ATTACH_MARGIN);
      // A self-loop's feet sit ON the shape's border, so dragging one outward — the natural
      // way to reshape the loop — would detach it on the very first pixel under a plain
      // inside-the-bbox test, collapsing the loop into a stub arrow. While the connector is
      // already a loop, its shape stays the target across a wider band; the loop only breaks
      // by dragging onto another shape or clear of that band.
      const loopShape =
        !state.free && wasLoop && other.shapeId && (!near || near.id === other.shapeId)
          ? findShape(origDoc, other.shapeId)
          : undefined;
      const target =
        loopShape && withinBBox(loopShape, action.p, SELF_LOOP_KEEP_MARGIN) ? loopShape : near;
      if (target && target.id === other.shapeId) {
        // Dragged onto the shape the other end is already bound to → a self-loop:
        // store this foot as a bbox-normalized anchor on the border toward the cursor
        // (see Endpoint), so the foot slides around the shape and the loop follows
        // move/resize. Drag onto a *different* shape (below) to break the loop.
        const bp = borderPoint(target, action.p);
        const anchor = toAnchor(target, bp);
        let doc = setConnectorEndpoint(state.doc, action.id, action.end, { shapeId: target.id, ...anchor });
        // If the connector wasn't a self-loop before this drag, its other end is still stored
        // as an absolute centre point; give it a normalized anchor too so both ends agree —
        // keeping where it was already pinned, if the user had fixed it to an edge.
        const otherFoot = other.anchor ?? SIDE_NORM.top;
        doc = setConnectorEndpoint(doc, action.id, otherEnd, wasLoop ? other : { shapeId: target.id, ...otherFoot });
        return { ...state, doc, connectTarget: target.id };
      }
      // Deliberately unsnapped: the endpoint handle is 6px and the user is dragging it
      // directly, so quantizing to the grid would leave it visibly lagging the cursor
      // (up to a grid half-step away) instead of tracking the pointer.
      const endpoint: Endpoint = target
        ? { shapeId: target.id, x: target.x + target.w / 2, y: target.y + target.h / 2, anchor: dropAnchor(target, action.p) }
        : { ...action.p };
      // Breaking a self-loop leaves the other end still holding its foot as normalized x/y
      // (the loop representation). Promote that to a proper fixed attachment so the arrow
      // goes on touching where the foot was, instead of snapping back to a centre-aimed
      // guess the moment the loop opens up.
      const loopFootShape = wasLoop && other.shapeId ? findShape(origDoc, other.shapeId) : undefined;
      const otherKept: Endpoint = loopFootShape
        ? {
            shapeId: loopFootShape.id,
            ...anchorPoint(loopFootShape, { x: other.x, y: other.y }),
            anchor: { x: other.x, y: other.y },
          }
        : other;
      let doc = setConnectorEndpoint(state.doc, action.id, action.end, endpoint);
      doc = setConnectorEndpoint(doc, action.id, otherEnd, otherKept);
      return { ...state, doc, connectTarget: target?.id ?? null };
    }

    case 'START_INSERT':
      return startEdit(state, action.id);

    // Live re-fit while the text-edit overlay is being typed into, so the box keeps up with the
    // text instead of the text running out of it. Folds into the edit's existing undo step
    // (`base` was snapshotted when the edit started), so — like SET_LABEL — it deliberately
    // pushes no undo entry of its own, and returns `state` untouched when nothing has to move.
    case 'INSERT_AUTOSIZE': {
      if (state.mode !== 'insert' || !state.editingId) return state;
      const s = findShape(state.doc, state.editingId);
      if (!s) return state;
      const patch = fitToLabel(s, action.label, editFloor(state, s), true);
      if (!patch) return state;
      return { ...state, doc: updateShape(state.doc, state.editingId, patch) };
    }

    case 'INSERT_NEXT': {
      const id = state.editingId;
      const committed = commitInsert(state, action.label);
      if (!id) return committed;
      // Order comes from the committed doc: the label just typed can have grown the item, and
      // the walk sorts by position. Unless committing *removed* it — clearing a heading deletes
      // the text shape — in which case only the doc as it was still knows where the walk had
      // got to, and the pass would otherwise end right there.
      const order = findShape(committed.doc, id)
        ? frameCardOrder(committed.doc, id)
        : frameCardOrder(state.doc, id);
      const from = order.indexOf(id);
      const step = action.back ? -1 : 1;
      for (let i = from + step; from >= 0 && i >= 0 && i < order.length; i += step) {
        if (findShape(committed.doc, order[i])) return startEdit(committed, order[i]);
      }
      // Past either end this is just a commit — walking off the last card ends the pass
      // rather than looping back over what was already filled in.
      return committed;
    }

    case 'INSERT_COMMIT':
      if (action.id && action.id !== state.editingId) return state;
      return commitInsert(state, action.label);

    // Live preview while the PropertiesSidebar text field is being typed into — dispatched on
    // every keystroke, so this must NOT push undo per-keystroke (that's COMMIT_LABEL's job) and
    // must NOT trim/delete-on-empty (that would yank the shape out from under a still-focused
    // field mid-edit). It snapshots `base` on the first keystroke of a session, same as DRAG_MOVE.
    case 'SET_LABEL': {
      const base = state.base ?? state.doc;
      const conn = findConnector(state.doc, action.id);
      let doc: Doc;
      if (conn) {
        doc = {
          ...state.doc,
          connectors: state.doc.connectors.map((c) => (c.id === action.id ? { ...c, label: action.label } : c)),
        };
      } else {
        const s = findShape(state.doc, action.id);
        if (!s) return state;
        // Floor at the size the shape had when this typing session started (`base`), so the
        // field can grow the box and give the growth back without ever shrinking past that.
        const before = findShape(base, action.id) ?? s;
        const patch: Partial<Shape> = {
          label: action.label,
          ...(fitToLabel(s, action.label, { w: before.w, h: before.h }) ?? {}),
        };
        doc = updateShape(state.doc, action.id, patch);
      }
      return { ...state, doc, base };
    }

    // Ends a SET_LABEL live session (sidebar field losing focus, or the field unmounting because
    // the selection changed): trims trailing whitespace, deletes a text shape left empty, re-fits
    // the box to the trimmed label, and folds the whole typing session into one undo step via
    // commitBase.
    case 'COMMIT_LABEL': {
      const conn = findConnector(state.doc, action.id);
      let doc = state.doc;
      if (conn) {
        const trimmed = conn.label.replace(/\s+$/, '');
        if (trimmed !== conn.label) {
          doc = { ...doc, connectors: doc.connectors.map((c) => (c.id === action.id ? { ...c, label: trimmed } : c)) };
        }
      } else {
        const s = findShape(state.doc, action.id);
        if (s) {
          const trimmed = s.label.replace(/\s+$/, '');
          if (s.kind === 'text' && trimmed === '') {
            doc = deleteItem(doc, action.id);
          } else if (trimmed !== s.label) {
            // Same floor SET_LABEL sized against, so trimming can't drop the box below the size
            // the session started at (see fitToLabel).
            const before = findShape(state.base ?? state.doc, action.id) ?? s;
            const size = fitToLabel(s, trimmed, { w: before.w, h: before.h });
            doc = updateShape(doc, action.id, { label: trimmed, ...(size ?? {}) });
          }
        }
      }
      return commitBase(
        { ...state, doc },
        {
          selectedIds: state.selectedIds.filter(
            (sid) => doc.shapes.some((s) => s.id === sid) || doc.connectors.some((c) => c.id === sid),
          ),
        },
      );
    }

    // Ends any other live-preview session (SET_POSITION/SET_SIZE) the same way COMMIT_LABEL
    // ends a label edit, minus the label-specific trim/delete step.
    case 'EDIT_COMMIT':
      return commitBase(state);

    case 'SEARCH_OPEN':
      return { ...state, mode: 'search', search: '' };

    case 'SEARCH_SET':
      return { ...state, search: action.text };

    case 'SEARCH_CONFIRM':
      return confirmSearch(state);

    case 'SEARCH_CLOSE':
      return { ...state, mode: 'normal', search: '' };

    case 'SEARCH_STEP':
      return state.mode === 'normal' ? stepSearch(state, action.dir) : state;

    case 'REPEAT':
      return state.mode === 'normal' ? repeatLastEdit(action.at ? { ...state, cursor: action.at } : state) : state;

    case 'SET_TOOL':
      return pickTool(state, action.tool, action.lock);

    case 'START_DRAW_AT': {
      const p = pointerPt(state, action.p);
      return {
        ...state,
        mode: 'draw',
        draw: { kind: action.kind, anchor: p },
        cursor: p,
        selectedIds: [],
        msg: 'drag to size',
      };
    }

    case 'START_ARROW_AT': {
      const s = action.shapeId ? findShape(state.doc, action.shapeId) : undefined;
      const from: Endpoint = s
        ? { shapeId: s.id, x: s.x + s.w / 2, y: s.y + s.h / 2 }
        : { ...pointerPt(state, action.p) };
      return {
        ...state,
        mode: 'arrow',
        arrowFrom: from,
        connectTarget: arrowTargetId({ ...state, cursor: pointerPt(state, action.p) }),
        // The pointer starts at/near a connect dot, so its side of the shape is the
        // side a self-loop should exit from if the drag closes back onto this shape.
        arrowFromSide: s ? nearestSide(s, action.p) : null,
        cursor: pointerPt(state, action.p),
        selectedIds: [],
        msg: 'drag to target',
      };
    }

    case 'TEXT_AT':
      return startTextInsert(state, action.p, action.link);

    case 'INSERT_SHAPE_AT':
      return insertShapeAt(state, action.kind, action.p, action.link);

    case 'CANCEL':
      return cancelTransient(state, { msg: '' });

    case 'SKETCH_START':
      return { ...state, sketch: [action.p], selectedIds: [] };

    case 'SKETCH_POINT':
      return state.sketch ? { ...state, sketch: [...state.sketch, action.p] } : state;

    case 'SKETCH_CANCEL':
      return { ...state, sketch: null };

    case 'SKETCH_END': {
      const pts = state.sketch;
      if (!pts) return state;
      // Pen tool: keep the stroke as-is (simplified + quantized) instead of
      // classifying it into a shape. No text edit — a squiggle rarely wants a
      // label right away, and the label can still be added by double-click.
      if (state.tool === 'pen') {
        const res = strokeToFreedraw(pts);
        if (!res) return { ...state, sketch: null, msg: '' };
        const shape: Shape = { id: newId(), kind: 'freedraw', ...res, label: '' };
        return commit(state, addShape(state.doc, shape), {
          sketch: null,
          selectedIds: [shape.id],
          msg: 'pen',
        });
      }
      const res = classifyStroke(pts);
      if (!res) return { ...state, sketch: null, msg: '' };
      if (res.kind === 'line') {
        return { ...state, sketch: null, msg: '' };
      }
      const shape: Shape = {
        id: newId(),
        kind: res.kind,
        x: snap(res.x),
        y: snap(res.y),
        w: Math.max(GRID * 2, snap(res.w)),
        h: Math.max(GRID * 2, snap(res.h)),
        label: '',
        ...(res.kind === 'triangle' ? { direction: res.direction } : {}),
      };
      // Like any other way of making a shape, drop
      // straight into text edit — same as double-click-to-create.
      return {
        ...state,
        base: state.doc,
        doc: addShape(state.doc, shape),
        sketch: null,
        mode: 'insert',
        editingId: shape.id,
        editingIsNew: true,
        editingBox: { w: shape.w, h: shape.h },
        selectedIds: [shape.id],
        msg: `auto: ${res.kind}`,
      };
    }

    case 'MARQUEE_START':
      return { ...state, marquee: { a: action.p, b: action.p } };

    case 'MARQUEE_MOVE':
      return state.marquee ? { ...state, marquee: { ...state.marquee, b: action.p } } : state;

    case 'MARQUEE_CANCEL':
      return { ...state, marquee: null };

    case 'MARQUEE_END': {
      if (!state.marquee) return state;
      const { a, b } = state.marquee;
      const r = {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        w: Math.abs(b.x - a.x),
        h: Math.abs(b.y - a.y),
      };
      const inside = new Set(itemsInRect(state.doc, r));
      // A group is caught whole or not at all; picking out part of one would tear it on the
      // next drag. An arrow between two caught members may stick out without counting against it.
      const caught = [...inside].filter((id) =>
        unitOf(state, id).every((m) => inside.has(m) || !findShape(state.doc, m)),
      );
      const ids = [...new Set([...(action.add ? state.selectedIds : []), ...caught.flatMap((id) => unitOf(state, id))])];
      return {
        ...state,
        marquee: null,
        selectedIds: ids,
        msg: ids.length ? `${ids.length} selected` : '',
      };
    }

    case 'PAN':
      return { ...state, view: { ...state.view, x: state.view.x + action.dx, y: state.view.y + action.dy } };

    case 'ZOOM': {
      const scale = Math.min(4, Math.max(0.2, state.view.scale * action.factor));
      const wx = (action.center.x - state.view.x) / state.view.scale;
      const wy = (action.center.y - state.view.y) / state.view.scale;
      return {
        ...state,
        view: { scale, x: action.center.x - wx * scale, y: action.center.y - wy * scale },
      };
    }

    case 'RESET_ZOOM': {
      const wx = (action.center.x - state.view.x) / state.view.scale;
      const wy = (action.center.y - state.view.y) / state.view.scale;
      return {
        ...state,
        view: { scale: 1, x: action.center.x - wx, y: action.center.y - wy },
        msg: '100%',
      };
    }

    case 'FIT': {
      const b = docBounds(state.doc);
      if (!b) return { ...state, view: { x: 0, y: 0, scale: 1 }, msg: 'nothing to fit' };
      const PAD = 60;
      const scale = Math.min(
        4,
        Math.max(0.2, Math.min((action.screenW - PAD * 2) / Math.max(b.w, 1), (action.screenH - PAD * 2) / Math.max(b.h, 1))),
      );
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      return {
        ...state,
        view: { scale, x: action.screenW / 2 - cx * scale, y: action.screenH / 2 - cy * scale },
        msg: 'fit to content',
      };
    }

    case 'REVEAL_SELECTION': {
      const link = findConnector(state.doc, state.selectedIds[0] ?? '');
      const b = bboxOf(state.doc, state.selectedIds) ?? (link && { ...connectorLabelPos(state.doc, link), w: 0, h: 0 });
      if (!b) return state;
      const m = GRID * 2;
      const { x, y, scale } = state.view;
      const left = b.x * scale + x;
      const top = b.y * scale + y;
      const fits =
        left >= m && top >= m && left + b.w * scale <= action.screenW - m && top + b.h * scale <= action.screenH - m;
      if (fits) return state;
      const s = Math.max(0.2, Math.min(scale, (action.screenW - m * 2) / Math.max(b.w, 1), (action.screenH - m * 2) / Math.max(b.h, 1)));
      return {
        ...state,
        view: {
          scale: s,
          x: action.screenW / 2 - (b.x + b.w / 2) * s,
          y: action.screenH / 2 - (b.y + b.h / 2) * s,
        },
      };
    }

    case 'CENTER': {
      // Not when it's in sight: centring on every hop would make the canvas lurch under the user
      // each time they step between two neighbouring shapes.
      const m = GRID * 4; // breathing room, so a landing right at the edge still re-centers
      const x = state.cursor.x * state.view.scale + state.view.x;
      const y = state.cursor.y * state.view.scale + state.view.y;
      if (!action.always && x >= m && x <= action.screenW - m && y >= m && y <= action.screenH - m) return state;
      return {
        ...state,
        view: {
          ...state.view,
          x: action.screenW / 2 - state.cursor.x * state.view.scale,
          y: action.screenH / 2 - state.cursor.y * state.view.scale,
        },
      };
    }

    case 'UNDO': {
      const prev = state.undo[state.undo.length - 1];
      if (!prev) return { ...state, msg: 'already at oldest change' };
      return {
        ...state,
        doc: prev,
        undo: state.undo.slice(0, -1),
        redo: [...state.redo, state.doc],
        selectedIds: stillIn(prev, state.selectedIds),
        msg: 'undo',
      };
    }

    case 'REDO': {
      const next = state.redo[state.redo.length - 1];
      if (!next) return { ...state, msg: 'already at newest change' };
      return {
        ...state,
        doc: next,
        redo: state.redo.slice(0, -1),
        undo: [...state.undo, state.doc],
        selectedIds: stillIn(next, state.selectedIds),
        msg: 'redo',
      };
    }

    case 'NEW': {
      const doc = emptyDoc();
      return commit(state, doc, { savedDoc: doc, selectedIds: [], fileName: null, msg: 'new document' });
    }

    case 'LOAD':
      return commit(state, action.doc, {
        savedDoc: action.doc,
        selectedIds: [],
        fileName: action.fileName,
        ...(action.resetHistory ? { undo: [], redo: [] } : null),
        msg: action.fileName ? `opened ${action.fileName}` : 'opened',
      });

    /* Remote peers' edits, already arbitrated by the collab SyncEngine. Merged into the
     * *current* doc (never a snapshot from when the message arrived) and deliberately not
     * pushed onto the undo stack: undo should revert your own edits, not a teammate's. */
    case 'COLLAB_OPS': {
      const doc = applyOps(state.doc, action.ops);
      const removed = new Set(action.ops.deletes);
      // A hint badge or a context menu aimed at an item a peer just deleted goes with it, for
      // the same reason selectedIds is filtered below: the badge stays drawn otherwise, and
      // typing its letter selects an id the doc no longer has.
      const hint = pruneHint(state.hint, removed);
      return {
        ...state,
        doc,
        hint,
        mode: state.mode === 'hint' && !hint ? 'normal' : state.mode,
        contextMenu: state.contextMenu?.id && removed.has(state.contextMenu.id) ? null : state.contextMenu,
        // A live-preview session in flight (drag, resize, sidebar field) rebuilds the doc
        // from `base` on every update, so the peer's edits have to land there too. Without
        // this the next mouse move rolls them back out of the doc — and the next diff
        // broadcasts that rollback as a *delete* of their work. Identity is preserved when
        // the session hasn't changed anything yet (`base === doc`), so commitBase can still
        // tell "nothing happened" from a real edit and skip the empty undo step.
        base: state.base === null ? null : state.base === state.doc ? doc : applyOps(state.base, action.ops),
        // Same reasoning one step further back: every snapshot already on the history stacks
        // predates this batch, so undoing onto one would take the peer's edit back out along
        // with the local edit it exists to undo — and broadcast that as a delete. Rebasing
        // them keeps undo meaning "take back *my* edit", which is what the comment above says
        // undo is for.
        undoBase: state.undoBase && applyOps(state.undoBase, action.ops),
        undo: rebaseHistory(state.undo, action.ops),
        redo: rebaseHistory(state.redo, action.ops),
        selectedIds: state.selectedIds.filter((id) => !removed.has(id)),
      };
    }

    /* The room's document adopted on join. Undo/redo are wiped rather than pushed onto
     * (App.tsx already confirms before joining if there are unsaved changes): every doc
     * reachable via undo while in a room must itself be a room-derived state, or an undo
     * back to pre-join content would get diffed and broadcast like a real edit — silently
     * replacing every other peer's work with clock values that win LWW.
     *
     * The gesture/edit session in flight goes out with them, and for the same reason: `base`
     * is the pre-join doc, and every live-preview action rebuilds the doc from it — DRAG_MOVE
     * and friends on every update, cancelTransient/commitInsert wholesale when the session
     * ends on a shape the room's doc doesn't have. A joiner who was mid-drag — or just
     * mid-label, since clicking out a shape opens an insert session that lasts as long as the
     * typing does — would otherwise replace the room's document with their pre-join one on the
     * very next event, and broadcast that as a delete of everyone else's work. `base: null`
     * before cancelTransient so it drops the session instead of restoring it.
     *
     * Doesn't touch savedDoc — the adopted doc counts as unsaved changes. */
    case 'COLLAB_DOC':
      return cancelTransient(
        { ...state, doc: action.doc, base: null, undoBase: null },
        {
          undo: [],
          redo: [],
          selectedIds: [],
          activeId: null,
          // The search prompt isn't a doc-bound session, and the snapshot can land seconds into
          // typing in it (SNAPSHOT_HOLD_MS), so it survives the swap rather than silently eating
          // the keystrokes that went into it.
          mode: state.mode === 'search' ? 'search' : 'normal',
          // Both index into the doc that just got replaced.
          hint: null,
          contextMenu: null,
          msg: action.msg,
        },
      );

    case 'MSG':
      return { ...state, msg: action.msg };

    case 'SAVED':
      return { ...state, savedDoc: state.doc, fileName: action.fileName, msg: `saved ${action.fileName}` };

    // Repoint the current file's path without touching the doc/dirty state — used when the
    // file-manager panel renames the file that's currently open, so the next Save writes to
    // the new path rather than recreating the old one.
    case 'SET_FILENAME':
      return { ...state, fileName: action.fileName };

    case 'SET_VIM':
      return { ...state, vim: action.on, msg: `文字編集のVim: ${action.on ? 'ON' : 'OFF'}` };

    case 'TOGGLE_HELP':
      return { ...state, showHelp: !state.showHelp };

    case 'SET_COLOR': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const color = action.color ?? undefined;
      const doc: Doc = {
        shapes: state.doc.shapes.map((s) => (idSet.has(s.id) ? { ...s, color } : s)),
        connectors: state.doc.connectors.map((c) => (idSet.has(c.id) ? { ...c, color } : c)),
      };
      return commit(state, doc, { msg: color ? 'color set' : 'color reset' });
    }

    case 'SET_FONT_SIZE': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const fontSize = action.fontSize === 'm' ? undefined : action.fontSize;
      const doc: Doc = {
        shapes: state.doc.shapes.map((s) => {
          if (!idSet.has(s.id)) return s;
          // Text shapes auto-size their box from the label (like commitInsert does on
          // every label edit); a font-size change must re-fit the box the same way, or
          // the label would visually overflow/underflow it. Other kinds keep a
          // user-controlled box, so only fontSize changes for them.
          if (s.kind === 'text' && s.label) {
            return { ...s, fontSize, ...textShapeSize(s.label, fontSize) };
          }
          return { ...s, fontSize };
        }),
        connectors: state.doc.connectors.map((c) => (idSet.has(c.id) ? { ...c, fontSize } : c)),
      };
      return commit(state, doc, { msg: `font size: ${action.fontSize}` });
    }

    case 'SET_TEXT_ALIGN': {
      const idSet = new Set(action.ids);
      if (!idSet.size || !state.doc.shapes.some((s) => idSet.has(s.id))) return state;
      const textAlign = action.textAlign === 'center' ? undefined : action.textAlign;
      const doc: Doc = {
        ...state.doc,
        shapes: state.doc.shapes.map((s) => (idSet.has(s.id) ? { ...s, textAlign } : s)),
      };
      return commit(state, doc, { msg: `text align: ${action.textAlign}` });
    }

    case 'SET_TRIANGLE_DIRECTION': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const doc: Doc = {
        ...state.doc,
        shapes: state.doc.shapes.map((s) =>
          idSet.has(s.id) && s.kind === 'triangle' ? { ...s, direction: action.direction } : s,
        ),
      };
      return commit(state, doc, { msg: 'direction set' });
    }

    case 'SET_FILLED': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const doc: Doc = {
        ...state.doc,
        shapes: state.doc.shapes.map((s) =>
          idSet.has(s.id) && s.kind !== 'text' && s.kind !== 'image'
            ? { ...s, filled: action.filled }
            : s,
        ),
      };
      return commit(state, doc, { msg: action.filled ? '塗り: ベタ塗り' : '塗り: アウトライン' });
    }

    case 'SET_SHAPE_KIND': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const doc: Doc = {
        ...state.doc,
        shapes: state.doc.shapes.map((s) => {
          if (!idSet.has(s.id) || s.kind === 'image') return s;
          // `filled` carries straight through a kind change, including into/out of 'frame':
          // a frame's interior tint is rendered pointer-events:none (see Canvas.tsx), so it
          // stays purely visual and never affects the frame's click-through hit-testing.
          return { ...s, kind: action.kind };
        }),
      };
      return commit(state, doc, { msg: '図形の種類を変更' });
    }

    // Live preview while the PropertiesSidebar X/Y fields are being typed into (same
    // dispatch-per-keystroke, snapshot-`base`-once, coalesce-on-EDIT_COMMIT pattern as
    // SET_LABEL/COMMIT_LABEL above and DRAG_MOVE/DRAG_END elsewhere in this file).
    case 'SET_POSITION': {
      const orig = findShape(state.doc, action.id);
      if (!orig) return state;
      const base = state.base ?? state.doc;
      const ids = frameContainedIds(state.doc, [action.id]);
      const doc = translateItems(state.doc, ids, action.x - orig.x, action.y - orig.y);
      return { ...state, doc, base };
    }

    // Live preview while the PropertiesSidebar width/height fields are being typed into; see
    // SET_POSITION above.
    case 'SET_SIZE': {
      const orig = findShape(state.doc, action.id);
      if (!orig) return state;
      const base = state.base ?? state.doc;
      const newW = Math.max(GRID, snap(action.w));
      const newH = Math.max(GRID, snap(action.h));
      const doc = scaleShapes(state.doc, [action.id], newW, newH, { x: orig.x, y: orig.y }, orig.w, orig.h);
      return { ...state, doc, base };
    }

    case 'SET_STROKE_WIDTH': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const strokeWidth = action.strokeWidth === 'm' ? undefined : action.strokeWidth;
      const doc: Doc = {
        shapes: state.doc.shapes.map((s) => (idSet.has(s.id) ? { ...s, strokeWidth } : s)),
        connectors: state.doc.connectors.map((c) => (idSet.has(c.id) ? { ...c, strokeWidth } : c)),
      };
      return commit(state, doc, { msg: `線の太さ: ${action.strokeWidth}` });
    }

    case 'SET_SHAPE_DASHED': {
      const idSet = new Set(action.ids);
      if (!idSet.size) return state;
      const doc: Doc = {
        ...state.doc,
        shapes: state.doc.shapes.map((s) =>
          idSet.has(s.id) && s.kind !== 'text' && s.kind !== 'image' ? { ...s, dashed: action.dashed } : s,
        ),
      };
      return commit(state, doc, { msg: action.dashed ? '線種: 破線' : '線種: 実線' });
    }

    case 'REORDER': {
      if (!action.ids.length) return state;
      if (
        (action.dir === 'forward' || action.dir === 'backward') &&
        !canReorderStep(state.doc, action.ids, action.dir)
      ) {
        return state;
      }
      const msg = {
        front: 'brought to front',
        back: 'sent to back',
        forward: 'moved forward',
        backward: 'moved backward',
      }[action.dir];
      return commit(state, reorderItems(state.doc, action.ids, action.dir), { msg });
    }

    case 'ALIGN': {
      if (action.ids.length < 2) return state;
      const msg = {
        left: '左揃え',
        'center-h': '左右中央揃え',
        right: '右揃え',
        top: '上揃え',
        'center-v': '上下中央揃え',
        bottom: '下揃え',
      }[action.edge];
      return commit(state, alignShapes(state.doc, action.ids, action.edge), { msg });
    }

    case 'DISTRIBUTE': {
      // Distributing needs a first/middle/last shape to space out; mirrors GROUP's
      // "select 2+ items to group" style of feedback when the selection is too small.
      if (action.ids.length < 3) return { ...state, msg: 'select 3+ items to distribute' };
      const msg = action.axis === 'h' ? '横に等間隔' : '縦に等間隔';
      return commit(state, distributeShapes(state.doc, action.ids, action.axis), { msg });
    }

    case 'ADD_DIAGRAM': {
      const built = buildDiagram(state.doc, action.graph, action.view);
      if (!built) return { ...state, msg: 'どれもすでに描かれています' };
      const shapes = built.doc.shapes.length - state.doc.shapes.length;
      const arrows = built.doc.connectors.length - state.doc.connectors.length;
      const said = [shapes && `図形${shapes}個`, arrows && `矢印${arrows}本`].filter(Boolean).join('、');
      return commit(state, built.doc, {
        selectedIds: built.ids,
        activeId: null,
        enteredGroup: null,
        msg: `${said}を追加`,
      });
    }

    case 'TIDY': {
      const doc = tidyDoc(state.doc, state.selectedIds.length ? state.selectedIds : undefined, action.dir);
      if (doc === state.doc) return { ...state, msg: '整列するものはありません' };
      return commit(state, doc, { msg: '整列しました' });
    }

    case 'DUPLICATE':
      return duplicateSelection(state);

    case 'DELETE_IDS': {
      if (!action.ids.length) return state;
      const doc = action.ids.reduce((d, id) => deleteItem(d, id), state.doc);
      return commit(state, doc, {
        selectedIds: state.selectedIds.filter((id) => !action.ids.includes(id)),
        msg: action.ids.length > 1 ? `deleted ${action.ids.length} items` : 'deleted',
      });
    }

    case 'COPY':
      return copySelection(state);

    case 'CUT': {
      const copied = copySelection(state);
      if (copied.clipboard === state.clipboard) return copied;
      return { ...reduceCore(copied, { type: 'DELETE_IDS', ids: state.selectedIds }), msg: 'cut' };
    }

    case 'PASTE_AT': {
      if (!state.clipboard) return { ...state, msg: 'clipboard empty' };
      return pasteClipboard(state, state.clipboard, action.p);
    }

    case 'SELECT_ALL': {
      const ids = [...state.doc.shapes.map((s) => s.id), ...state.doc.connectors.map((c) => c.id)];
      if (!ids.length) return state;
      return { ...state, selectedIds: ids, enteredGroup: null, msg: `${ids.length} selected` };
    }

    case 'GROUP': {
      if (state.selectedIds.length < 2) return { ...state, msg: 'select 2+ items to group' };
      const gid = newId();
      const idSet = new Set(state.selectedIds);
      const doc: Doc = {
        shapes: state.doc.shapes.map((s) => (idSet.has(s.id) ? { ...s, groupId: gid } : s)),
        connectors: state.doc.connectors.map((c) => (idSet.has(c.id) ? { ...c, groupId: gid } : c)),
      };
      return commit(state, doc, { msg: 'grouped' });
    }

    case 'UNGROUP': {
      if (!state.selectedIds.length) return state;
      const idSet = new Set(state.selectedIds);
      const doc: Doc = {
        shapes: state.doc.shapes.map((s) => (idSet.has(s.id) ? { ...s, groupId: undefined } : s)),
        connectors: state.doc.connectors.map((c) => (idSet.has(c.id) ? { ...c, groupId: undefined } : c)),
      };
      return commit(state, doc, { msg: 'ungrouped' });
    }

    case 'TOGGLE_GROUP': {
      const ids = state.selectedIds;
      if (ids.length < 2) return { ...state, msg: 'select 2+ items to group' };
      const gids = new Set(ids.map((id) => groupIdOf(state.doc, id)).filter((g): g is string => !!g));
      if (gids.size === 1) {
        const [gid] = gids;
        const members = groupMembers(state.doc, gid);
        if (members.length === ids.length && members.every((m) => ids.includes(m))) {
          return reduceCore(state, { type: 'UNGROUP' });
        }
      }
      return reduceCore(state, { type: 'GROUP' });
    }

    case 'WAYPOINT_DRAG_START':
      return { ...state, base: state.doc, selectedIds: [action.id] };

    case 'WAYPOINT_DRAG_MOVE':
      // Unsnapped for the same reason as a dragged endpoint: the bend handle is small and
      // held directly under the pointer, so quantizing it to the grid would leave it
      // trailing the cursor. ADD_WAYPOINT still snaps — that one places a point by click,
      // where grid alignment costs nothing to aim for.
      return { ...state, doc: setConnectorWaypoint(state.doc, action.id, action.index, { ...action.p }) };

    case 'WAYPOINT_DRAG_END':
      return commitBase({ ...state, doc: dropFlatWaypoint(state.doc, action.id, action.index, action.tol) });

    case 'BEND_START':
      return {
        ...state,
        base: state.doc,
        doc: insertConnectorWaypoint(state.doc, action.id, action.p),
        selectedIds: [action.id],
        activeId: action.id,
      };

    case 'ELBOW_DRAG_START':
      return { ...state, base: state.doc, selectedIds: [action.id] };

    case 'ELBOW_DRAG_MOVE':
      return { ...state, doc: setConnectorElbowRatio(state.doc, action.id, action.p) };

    case 'ADD_WAYPOINT':
      return commit(state, insertConnectorWaypoint(state.doc, action.id, snapPt(action.p)), {
        msg: 'bend point added',
      });

    case 'CLEAR_WAYPOINTS':
      return commit(state, clearConnectorWaypoints(state.doc, action.id), { msg: 'bend points cleared' });

    case 'SET_CONNECTOR_ROUTING': {
      const doc: Doc = {
        ...state.doc,
        connectors: state.doc.connectors.map((c) => (c.id === action.id ? { ...c, routing: action.routing } : c)),
      };
      return commit(state, doc, { msg: action.routing === 'orthogonal' ? 'routing: orthogonal' : 'routing: straight' });
    }

    case 'SET_CONNECTOR_DASHED': {
      const doc: Doc = {
        ...state.doc,
        connectors: state.doc.connectors.map((c) => (c.id === action.id ? { ...c, dashed: action.dashed } : c)),
      };
      return commit(state, doc, { msg: action.dashed ? 'line: dashed' : 'line: solid' });
    }

    case 'SET_CONNECTOR_ARROW_DIRECTION': {
      const doc: Doc = {
        ...state.doc,
        connectors: state.doc.connectors.map((c) =>
          c.id === action.id ? { ...c, arrowDirection: action.arrowDirection } : c,
        ),
      };
      return commit(state, doc, { msg: `arrow: ${action.arrowDirection}` });
    }

    case 'SET_CONNECTOR_LOOP_SIDE': {
      // Move one end's foot to the chosen side's edge midpoint, keeping its shape
      // binding; anchors are bbox-normalized (see Endpoint) so this follows resize.
      const anchor = SIDE_NORM[action.loopSide];
      const doc: Doc = {
        ...state.doc,
        connectors: state.doc.connectors.map((c) =>
          c.id === action.id
            ? { ...c, [action.end]: { ...c[action.end], x: anchor.x, y: anchor.y } }
            : c,
        ),
      };
      return commit(state, doc, { msg: `loop ${action.end}: ${action.loopSide}` });
    }

    case 'ADD_IMAGE': {
      const w = Math.max(GRID, snap(action.w));
      const h = Math.max(GRID, snap(action.h));
      // A point picked on the canvas (the context menu's insert) means "put it here", so the
      // image is centered on it; the cursor fallback keeps the toolbar's top-left drop.
      const at = action.at
        ? { x: snap(action.at.x - w / 2), y: snap(action.at.y - h / 2) }
        : snapPt(state.cursor);
      const shape: Shape = {
        id: newId(),
        kind: 'image',
        x: at.x,
        y: at.y,
        w,
        h,
        label: '',
        src: action.src,
        iconAttribution: action.iconAttribution,
      };
      return commit(state, addShape(state.doc, shape), { selectedIds: [shape.id], msg: 'image added' });
    }

    case 'OPTIMIZE_IMAGES': {
      // Shapes deleted while the (async) re-encode ran simply aren't in `srcById` any more,
      // and ones added meanwhile aren't either — both fall through unchanged. Goes through
      // `commit`, so this lossy swap is a single undo step like any other edit.
      const shapes = state.doc.shapes.map((s) => {
        const src = action.srcById[s.id];
        return src === undefined ? s : { ...s, src };
      });
      return commit(state, { ...state.doc, shapes }, { msg: action.msg });
    }

    case 'ADD_TEXT': {
      const trimmed = action.text.replace(/\s+$/, '');
      if (!trimmed) return state;
      const size = textShapeSize(trimmed);
      const at = action.at
        ? { x: snap(action.at.x - size.w / 2), y: snap(action.at.y - size.h / 2) }
        : snapPt(state.cursor);
      const shape: Shape = {
        id: newId(),
        kind: 'text',
        x: at.x,
        y: at.y,
        ...size,
        label: trimmed,
      };
      return commit(state, addShape(state.doc, shape), { selectedIds: [shape.id], msg: 'text added' });
    }

    case 'PASTE_CLIP': {
      const lastEdit: LastEdit = { kind: 'paste', clip: action.clip };
      const v = action.view;
      const box = bboxOf(action.clip, action.clip.shapes.map((s) => s.id));
      const visible =
        !v || !box || (box.x < v.x + v.w && box.x + box.w > v.x && box.y < v.y + v.h && box.y + box.h > v.y);
      const pasted = visible
        ? pasteWithOffset(state, action.clip, GRID * 2)
        : pasteClipboard(state, action.clip, { x: v.x + (v.w - box.w) / 2, y: v.y + (v.h - box.h) / 2 });
      return { ...pasted, lastEdit };
    }

    case 'INSERT_TEMPLATE': {
      const tpl = findTemplate(action.templateId);
      return tpl ? insertTemplate(state, tpl, action.at) : state;
    }

    case 'INSERT_FRAMEWORK': {
      const fw = findFramework(action.frameworkId);
      if (!fw) return state;
      const inserted = insertTemplate(state, buildBoard(fw), action.at);
      // Open the board's title straight away, the same "it appears, you type" path a drawn
      // shape takes: a board is about something, and that something is the first thing to
      // write. Tab walks on from here through the headings and the rows.
      const title = inserted.selectedIds[0];
      return title ? startEdit(inserted, title, EDIT_KEYS.a) : inserted;
    }

    case 'CONTEXT_MENU_OPEN': {
      const selectedIds =
        action.id && !state.selectedIds.includes(action.id) ? unitOf(state, action.id) : state.selectedIds;
      return {
        ...state,
        contextMenu: { screen: action.screen, world: action.world, id: action.id, picker: action.picker },
        selectedIds,
      };
    }

    case 'CONTEXT_MENU_CLOSE':
      return state.contextMenu ? { ...state, contextMenu: null } : state;

    default:
      return state;
  }
}
