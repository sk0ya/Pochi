import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  downloadFile,
  hasOp,
  hostDoc,
  hostDocChanged,
  hostSave,
  isDesktop,
  openFileDialog,
  openImageDialog,
  pickFile,
  pickImageFile,
  readFile,
  saveFileDialog,
  writeFile,
} from './bridge';
import { findCommand, usage } from './commands';
import type { Command } from './commands';
import { CollabSession } from './collab/session';
import { fetchIceServers } from './collab/ice';
import { ActivityBar } from './components/ActivityBar';
import type { PanelId } from './components/ActivityBar';
import { Canvas } from './components/Canvas';
import { FilesSidebar } from './components/FilesSidebar';
import { SelectionBar } from './components/SelectionBar';
import { CollabDialog } from './components/CollabDialog';
import type { CollabPrompt } from './components/CollabDialog';
import { ContextMenu } from './components/ContextMenu';
import { DocsSidebar } from './components/DocsSidebar';
import { HelpOverlay } from './components/HelpOverlay';
import { IconSidebar } from './components/IconSidebar';
import { usePresentation } from './components/Presentation';
import { PropertiesSidebar } from './components/PropertiesSidebar';
import { FrameworkSidebar } from './components/FrameworkSidebar';
import { RemoteCursors } from './components/RemoteCursors';
import { StatusBar } from './components/StatusBar';
import { TemplateSidebar } from './components/TemplateSidebar';
import { TextBar } from './components/TextBar';
import { TextEditOverlay } from './components/TextEditOverlay';
import { Toolbar } from './components/Toolbar';
import { docToExcalidraw, excalidrawToDoc } from './excalidraw';
import { flowKey, isArmedEditor, isTextEntry, stepSide } from './dom';
import * as library from './library';
import type { LibraryEntry, LibraryIndex } from './library';
import { parseDiagram } from './model/diagramText';
import { hasText, toMermaid, toOutline } from './model/diagramWrite';
import { findShape, frameContainedIds, subsetDoc } from './model/doc';
import { encodeImageForStorage, heavyImageShapes, shouldReencodeImage } from './model/image';
import { exportBackground, exportSvg, exportViewport } from './model/svg';
import type { ExportTheme } from './model/svg';
import type { Doc, LoopSide, Pt } from './model/types';
import { emptyDoc, GRID } from './model/types';
import { copySvgAsPng } from './pngClipboard';
import { decodeShareDoc, encodeShareDoc, fromCompactDoc, SHARE_URL_WARN_CHARS, toCompactDoc } from './share';
import type { CompactDoc } from './share';
import { IMAGE_MAX_DIM, initialState, isDirty, parseClipboard, reduce, serializeClipboard, EDIT_KEYS, GROW_KEYS, TOOL_KEYS } from './state/reducer';
import type { Action, EditorState } from './state/reducer';

const AUTOSAVE_KEY = 'pochi.autosave';
const VIM_KEY = 'pochi.vim';
const THEME_KEY = 'pochi.theme';
const RECENT_KEY = 'pochi.recentFiles';
const RECENT_MAX = 8;
/** Desktop-only: the working folder shown in the file-manager panel (see FilesSidebar). */
const FILES_FOLDER_KEY = 'pochi.filesFolder';
const SHARE_HASH_PREFIX = '#d=';
const ROOM_HASH_PREFIX = '#room=';
/** Appended to the room id in a room URL when the room was started with a password. The
 * password itself never travels in the link — the marker only tells a joiner to ask for
 * one, instead of joining with the wrong key and silently finding an empty room. */
const ROOM_LOCK_SUFFIX = '~pw';
/** Room ids we mint are 10 base36 chars; accept a superset so hand-shared ids stay lenient. */
const ROOM_ID_RE = /^[a-zA-Z0-9-]{4,64}$/;

function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

/** Splits a `#room=<id>` / `#room=<id>~pw` hash into the room id and whether the room
 * wants a password. Null = the id is malformed (the caller checks the prefix first). */
function parseRoomHash(hash: string): { roomId: string; locked: boolean } | null {
  const rest = hash.slice(ROOM_HASH_PREFIX.length);
  const locked = rest.endsWith(ROOM_LOCK_SUFFIX);
  const roomId = locked ? rest.slice(0, -ROOM_LOCK_SUFFIX.length) : rest;
  return ROOM_ID_RE.test(roomId) ? { roomId, locked } : null;
}

function roomHash(roomId: string, locked: boolean): string {
  return ROOM_HASH_PREFIX + roomId + (locked ? ROOM_LOCK_SUFFIX : '');
}
// The desktop shell hosts app/dist at a local virtual origin (see bridge.ts's `isDesktop`
// detection) - a `https://app.pochi/...` URL is meaningless outside that WebView2 instance,
// so shared links from the desktop build point at the public GitHub Pages deployment instead.
const PUBLIC_BASE_URL = 'https://sk0ya.github.io/Pochi/';

/** Whether the host implements the folder ops behind the file-manager panel. Read once here
 * (not per render) because bridge.ts settles its handshake before App is imported - see
 * main.tsx boot(). Any host that implements the ops gets the panel, Pochi's shell or not. */
const canManageFiles = hasOp('pickFolder') && hasOp('listFiles');

/** Whether the host owns the open file and hands it to us (see hostDoc in bridge.ts). Then
 * the document isn't ours to open, autosave or name: the startup effect takes it from the
 * host, every edit is reported back, Save delegates, and the localStorage autosave is off
 * (it would otherwise mix unrelated host files into one shared slot). */
const hostOwnsDoc = hasOp('hostDoc');

/** Whether this build keeps its documents in the browser instead of on disk — i.e. the web
 * build, and any host that answers the handshake but implements neither the folder ops nor
 * a host-owned document. Those are exactly the cases with nowhere else to put a second
 * diagram, so they get the localStorage document library (see library.ts): several diagrams
 * side by side, switched from the same panel slot the desktop shell fills with real files.
 * The desktop shell keeps managing real files; a host that owns the document manages none. */
const useDocLibrary = !hostOwnsDoc && !canManageFiles;

/** The on-disk envelope: what Save writes and what the host is handed back.
 *
 * Written without indentation: pretty-printing a Doc costs roughly 3x the bytes (one line
 * per field, and a Doc is almost entirely short numeric fields), which is the single largest
 * avoidable factor in a saved file's size. Nothing reads the file by eye, and `JSON.parse`
 * accepts either form, so files written by older builds still open unchanged. */
function serializeDoc(doc: Doc): string {
  return JSON.stringify({ app: 'pochi', version: 1, doc });
}

/** The autosave is stored in share.ts's compact form (positional tuples + short ids) rather
 * than as a plain Doc, which costs roughly half the characters. It can't also be deflated the
 * way a share link is, because `init()` has to read it back synchronously and
 * CompressionStream is async — and loading it from an effect instead would flash an empty
 * canvas on every start. Halving it still matters: localStorage caps a whole origin at ~5MB,
 * and the write below fails silently once that's hit.
 *
 * Reads either form, so an autosave written by an older build survives the upgrade: a compact
 * doc has `s`/`c` arrays, a legacy one `shapes`/`connectors`. */
function readAutosave(): Doc | null {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CompactDoc & Doc>;
    if (Array.isArray(parsed.s) && Array.isArray(parsed.c)) return fromCompactDoc({ s: parsed.s, c: parsed.c });
    if (Array.isArray(parsed.shapes) && Array.isArray(parsed.connectors)) {
      return { shapes: parsed.shapes, connectors: parsed.connectors };
    }
  } catch {
    /* first run / corrupt storage */
  }
  return null;
}

/** "Recent files" is desktop-only: `openFileDialog`/`saveFileDialog` return a real
 * filesystem path there (so it can be reopened later via `readFile`), whereas on the
 * web build the same field is just a suggested download name with nothing behind it. */
export interface RecentFile {
  path: string;
  name: string;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function readRecentFiles(): RecentFile[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((f) => typeof f?.path === 'string');
  } catch {
    /* first run / corrupt storage */
  }
  return [];
}

/** Moves `path` to the front (adding it if new), capped at RECENT_MAX. */
function addRecent(list: RecentFile[], path: string): RecentFile[] {
  const rest = list.filter((f) => f.path !== path);
  return [{ path, name: basename(path) }, ...rest].slice(0, RECENT_MAX);
}

function removeRecent(list: RecentFile[], path: string): RecentFile[] {
  return list.filter((f) => f.path !== path);
}

/** Parses picked file content into a Doc, accepting either Pochi's own `{app,version,doc}`
 * envelope or a raw Excalidraw scene (`{type:'excalidraw',...}`) - so "Open" works as a
 * single unified action regardless of which app produced the file, rather than needing a
 * separate import command. Returns null (never throws) if `content` is neither. */
function parseOpenedFile(content: string): { doc: Doc; source: 'pochi' | 'excalidraw'; version?: unknown } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const p = parsed as { app?: string; version?: unknown; doc?: Doc; shapes?: unknown; connectors?: unknown };
  const doc = p.doc ?? (parsed as Doc);
  if (Array.isArray(doc?.shapes) && Array.isArray(doc?.connectors)) {
    return { doc, source: 'pochi', version: p.version };
  }
  const excalidrawDoc = excalidrawToDoc(parsed);
  if (excalidrawDoc) return { doc: excalidrawDoc, source: 'excalidraw' };
  return null;
}

/** Files are saved with an envelope `{ app, version, doc }`; `version` is bumped when the
 * on-disk format changes. All changes so far are additive, so a newer version still loads
 * fine here - this just warns the user their file may not render correctly, in case a future
 * version drops/renames something this build doesn't know about. */
function newerVersionWarning(parsed: { version?: unknown }): string | null {
  return typeof parsed.version === 'number' && parsed.version > 1
    ? '新しいバージョンの Pochi で保存されたファイルです。正しく表示されない可能性があります'
    : null;
}

/** The `/optimize` recommendation for a document that was just loaded from outside, or '' when
 * nothing in it is worth re-encoding. Opening is only ever the *suggestion*: re-encoding is
 * lossy, so it stays something the user asks for (see doOptimize / heavyImageShapes). */
function optimizeHint(doc: Doc): string {
  const { ids, bytes } = heavyImageShapes(doc);
  if (!ids.length) return '';
  return `画像${ids.length}枚で${formatKb(bytes)} — /optimize で縮小できます`;
}

/** KB up to a megabyte, then MB — data URL lengths span both by a wide margin. */
function formatKb(chars: number): string {
  return chars < 1024 * 1024
    ? `${Math.round(chars / 1024)} KB`
    : `${(chars / (1024 * 1024)).toFixed(1)} MB`;
}

function init(): EditorState {
  let doc: Doc | null = null;
  let fileName: string | null = null;
  let vim = false;
  try {
    // A `#d=` share link takes priority over what's stored locally, but decoding it is
    // async (CompressionStream), so it can't be resolved here in the synchronous reducer
    // init - the startup effect below loads it and dispatches LOAD once decoded. Skip the
    // stored read in that case so it can't win a race by rendering first; if the share
    // payload turns out corrupt, that same effect falls back to the stored document itself.
    // Nor when the host owns the document: the startup effect below fetches it, and the
    // local slots hold some *other* file's leftovers (see hostOwnsDoc above).
    const hashWins = location.hash.startsWith(SHARE_HASH_PREFIX);
    if (useDocLibrary) {
      // Runs even when the hash wins: the library has to exist - and the pre-library
      // autosave has to be migrated into it - before the share-link effect can add the
      // shared diagram to it as a document of its own.
      const entries = library.ensureLibrary();
      const id = library.readActiveId();
      if (!hashWins) {
        doc = library.readDoc(id);
        fileName = entries.docs.find((e) => e.id === id)?.name ?? null;
      }
    } else if (!hashWins && !hostOwnsDoc) {
      doc = readAutosave();
    }
    vim = localStorage.getItem(VIM_KEY) === 'on';
  } catch {
    /* first run */
  }
  return initialState(doc, vim, fileName);
}

/** Optional export-theme argument of /svg / /png / /export — absent (undefined) means
 * "follow the app theme" (WYSIWYG); anything other than light/dark is a usage error (null). */
function parseExportTheme(arg: string | undefined): ExportTheme | undefined | null {
  if (arg === undefined) return undefined;
  return arg === 'light' || arg === 'dark' ? arg : null;
}

/** Keys the reducer acts on (prevent browser defaults). */
const HANDLED = new Set([
  ...Object.values(TOOL_KEYS).flat(),
  ...Object.keys(EDIT_KEYS),
  ...Object.keys(GROW_KEYS),
  'f', 'd', 'x', 'y', 'u', '?', 'Enter', 'Escape', 'F2', 'Delete', 'Backspace',
]);

const ARROW_SIDE: Record<string, LoopSide | undefined> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom',
};

/** Keys on the way to typing a character that aren't one themselves. */
const TEXT_LEAD_KEYS = new Set([
  'Shift', 'CapsLock', 'Process', 'Unidentified', 'Dead', 'ZenkakuHankaku', 'Zenkaku', 'Hankaku', 'KanjiMode',
  'HiraganaKatakana', 'Hiragana', 'Katakana', 'Romaji', 'Convert', 'NonConvert', 'Alphanumeric', 'Eisu',
]);

export default function App() {
  const [state, dispatch] = useReducer(reduce, undefined, init);
  const stateRef = useRef(state);
  stateRef.current = state;
  // True from mount until the share-hash startup effect below resolves (success or failure).
  // `init()` already skipped the localStorage autosave read in this case (see its comment);
  // this flag keeps the autosave *write* effect from firing on the still-empty initial doc
  // in the meantime, so a slow decode can never clobber a real autosave with an empty one.
  const hashPendingRef = useRef(location.hash.startsWith(SHARE_HASH_PREFIX));
  // One-shot latch for that effect, separate from hashPendingRef (which must stay true until
  // the decode *resolves*, so it can't double as the latch): StrictMode double-invokes
  // effects, and run #1 clears the hash synchronously, so an unlatched run #2 would decode
  // the now-empty hash to null and race a stale autosave-fallback LOAD against the real one.
  const hashLoadStartedRef = useRef(false);
  // Host-doc mode (see hostOwnsDoc): the doc as the host last gave it to us, so the reporting
  // effect below can tell "nothing has been edited yet" from a real edit by identity. Seeded
  // with the initial empty doc so the pre-load render never reports over the host's file.
  const hostLoadedDocRef = useRef<Doc | null>(stateRef.current.doc);
  // One-shot latch for the host-doc startup effect (StrictMode double-invokes effects).
  const hostLoadStartedRef = useRef(false);

  /* App-wide theme (editor UI + canvas), persisted like the vim toggle. Defaults to dark
   * (the historical look). Exports follow it for WYSIWYG — what you see on the canvas is
   * what /svg / /png produce — unless an explicit `/svg dark` / `/png light` argument
   * overrides it for that one export. The CSS lives in styles.css: the light values are
   * selected by the data-theme attribute stamped on <html> below. */
  const [theme, setTheme] = useState<ExportTheme>(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const themeRef = useRef(theme);
  themeRef.current = theme;
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);

  /* The canvas's own on-screen box. Every zoom/centre command has to be measured against *it*,
   * not the window: the canvas is inset by the toolbar, the status bar, the 79px activity bar
   * and — when a panel is open — another 208px of sidebar, so window/2 sits well right of and
   * below the visible centre (over 120px off horizontally with a panel open). Read live on each
   * use rather than tracked as state; these are one-shot commands, not render inputs. */
  const canvasRef = useRef<SVGSVGElement | null>(null);
  const viewport = useCallback(() => {
    const r = canvasRef.current?.getBoundingClientRect();
    return { screenW: r?.width ?? window.innerWidth, screenH: r?.height ?? window.innerHeight };
  }, []);
  /** The part of the canvas on screen, in world coordinates. */
  const visibleRect = useCallback(() => {
    const { screenW, screenH } = viewport();
    const { view } = stateRef.current;
    return { x: -view.x / view.scale, y: -view.y / view.scale, w: screenW / view.scale, h: screenH / view.scale };
  }, [viewport]);
  const presentation = usePresentation(state, visibleRect, () => dispatch({ type: 'MSG', msg: '発表する図がありません' }));
  /** Where to put something inserted without pointing at a spot: undefined (the reducer's own
   * default, the last place clicked) if that's on screen, else the middle of the screen. */
  const insertPoint = useCallback((): Pt | undefined => {
    const s = stateRef.current;
    const v = visibleRect();
    const { x, y } = s.cursor;
    if (x >= v.x && x <= v.x + v.w && y >= v.y && y <= v.y + v.h) return undefined;
    return { x: v.x + v.w / 2, y: v.y + v.h / 2 };
  }, [visibleRect]);
  /* Where the pointer was last seen, for `.`. */
  const pointerRef = useRef<Pt | null>(null);
  useEffect(() => {
    const move = (e: MouseEvent) => (pointerRef.current = { x: e.clientX, y: e.clientY });
    window.addEventListener('mousemove', move);
    return () => window.removeEventListener('mousemove', move);
  }, []);
  /** The point on the canvas under the pointer; off the canvas, wherever else is good. */
  const pointerOnCanvas = useCallback((): Pt | undefined => {
    const r = canvasRef.current?.getBoundingClientRect();
    const p = pointerRef.current;
    if (!r || !p || p.x < r.left || p.x > r.right || p.y < r.top || p.y > r.bottom) return insertPoint();
    const { view } = stateRef.current;
    return { x: (p.x - r.left - view.x) / view.scale, y: (p.y - r.top - view.y) / view.scale };
  }, [insertPoint]);
  /** `dispatch` for the insert sidebars: a card that was clicked rather than dragged names no
   * place, so it gets one that can be seen. */
  const insertDispatch = useCallback(
    (action: Action) => {
      const placeless =
        (action.type === 'INSERT_TEMPLATE' || action.type === 'INSERT_FRAMEWORK' || action.type === 'ADD_IMAGE') &&
        !action.at;
      dispatch(placeless ? { ...action, at: insertPoint() } : action);
    },
    [insertPoint],
  );
  /** Canvas-local centre point, for the zoom actions that anchor on it (ZOOM/RESET_ZOOM take
   * `center` in canvas coordinates — see the wheel handler in Canvas.tsx). */
  const viewportCenter = useCallback(() => {
    const { screenW, screenH } = viewport();
    return { x: screenW / 2, y: screenH / 2 };
  }, [viewport]);

  /* Which ActivityBar panel is open (see ActivityBar/TemplateSidebar/PropertiesSidebar), if any.
   * Session-only UI state, not persisted. */
  const [activePanel, setActivePanel] = useState<PanelId | null>(null);

  /* "Recent files" (desktop only - see RecentFile above). Persisted like theme/vim; updated
   * from `save`/`open`/`openRecent` below whenever a real path is involved. */
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>(() =>
    isDesktop ? readRecentFiles() : [],
  );
  useEffect(() => {
    if (!isDesktop) return;
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recentFiles));
    } catch {
      /* storage unavailable */
    }
  }, [recentFiles]);

  /* Working folder for the file-manager panel. Persisted so the same folder reopens next
   * launch. Gated on the host actually implementing the folder ops rather than on isDesktop:
   * the panel is useless - and its buttons silently dead - without them (see bridge.ts). */
  const [filesFolder, setFilesFolder] = useState<string | null>(() => {
    try {
      return canManageFiles ? localStorage.getItem(FILES_FOLDER_KEY) : null;
    } catch {
      return null;
    }
  });
  const pickFilesFolder = useCallback((dir: string) => {
    setFilesFolder(dir);
    try {
      localStorage.setItem(FILES_FOLDER_KEY, dir);
    } catch {
      /* storage unavailable */
    }
  }, []);

  /* ---- web document library (see library.ts) ---- */

  /* The diagrams this browser holds and which one is open. Empty on builds that manage real
   * files instead (see useDocLibrary). localStorage stays the source of truth; this state is
   * a mirror so the panel re-renders, and is re-read from it after every mutation. */
  const [docIndex, setDocIndex] = useState<LibraryIndex>(() =>
    useDocLibrary ? library.readIndex() : { folders: [], docs: [] },
  );
  const [activeDocId, setActiveDocId] = useState<string | null>(() =>
    useDocLibrary ? library.readActiveId() : null,
  );
  const activeDocIdRef = useRef(activeDocId);
  activeDocIdRef.current = activeDocId;
  /* Bytes the library occupies, shown in the panel. Measured lazily - see the effect below. */
  const [usedBytes, setUsedBytes] = useState(0);
  /* Latches the "storage is full" warning so a failing autosave says so once rather than
   * every 300ms for as long as the user keeps drawing. */
  const quotaWarnedRef = useRef(false);
  /* The document a URL join filed the room under, and the placeholder name it was given,
   * until the room's snapshot arrives with a name of its own (see adoptRoomName). */
  const collabDocRef = useRef<{ id: string; placeholder: string } | null>(null);

  /** Writes a document into its library slot, warning once if storage is full.
   *
   * A full quota used to be invisible: one document, one slot, and the failure was
   * swallowed. With several documents sharing the ~5MB origin budget it is reachable, and
   * the user has to be told which way out they have - the canvas still holds the work until
   * the tab closes. Latched so the debounced autosave says it once rather than every 300ms
   * for as long as the user keeps drawing. */
  const persistDoc = useCallback((id: string, doc: Doc): boolean => {
    if (library.writeDoc(id, doc)) {
      quotaWarnedRef.current = false;
      return true;
    }
    if (!quotaWarnedRef.current) {
      quotaWarnedRef.current = true;
      dispatch({
        type: 'MSG',
        msg: 'この図面を保存できません — ブラウザの保存容量が上限です。不要な図面を削除するか、/w で書き出してください',
      });
    }
    return false;
  }, []);

  /** Writes the open document into its library slot right now. The autosave below is
   * debounced, and everything that leaves the current document (switching, New, Open, a
   * share link) cancels that pending write - so each of them flushes first, or the last
   * 300ms of edits would go down with the document being left.
   *
   * Does nothing while a `#d=` share link is still decoding: until it resolves the canvas
   * is the empty startup document, not the open document's content (init() skipped reading
   * it for the hash's sake), and writing that back would erase the real one. */
  const flushActiveDoc = useCallback(() => {
    const id = activeDocIdRef.current;
    if (useDocLibrary && id && !hashPendingRef.current) persistDoc(id, stateRef.current.doc);
  }, [persistDoc]);

  /** Makes `entry` the open document and puts `doc` on the canvas. */
  const adoptDoc = useCallback((entry: LibraryEntry, doc: Doc) => {
    library.setActiveId(entry.id);
    setActiveDocId(entry.id);
    // Also assigned on render; set here so a flush later in the same handler targets the
    // document we just opened rather than the one we left.
    activeDocIdRef.current = entry.id;
    setDocIndex(library.readIndex());
    // resetHistory: the document being left is still safe in the library, so undo should work
    // within the newly-opened one instead of pulling the old one's contents into it.
    dispatch({ type: 'LOAD', doc, fileName: entry.name, resetHistory: true });
  }, []);

  /** A live room broadcasts the open document, so swapping documents rewrites what every
   * participant sees. That used to take a deliberate New/Open; the switcher makes it one
   * click, which is worth a question first. */
  const confirmCollabSwap = useCallback(() => {
    return (
      !collabRef.current ||
      window.confirm('共同編集中です。別の図面を開くと参加者全員の画面も切り替わります。続けますか?')
    );
  }, []);

  /** Opens another document from the library. */
  const switchDoc = useCallback(
    (id: string) => {
      if (id === activeDocIdRef.current) return;
      if (!confirmCollabSwap()) return;
      const entry = library.findEntry(id);
      if (!entry) {
        setDocIndex(library.readIndex()); // deleted in another tab - just resync the list
        return;
      }
      flushActiveDoc();
      adoptDoc(entry, library.readDoc(id) ?? emptyDoc());
    },
    [flushActiveDoc, adoptDoc, confirmCollabSwap],
  );

  /** Adds a document to the library and opens it: New, Open (an imported file becomes its
   * own document rather than overwriting the open one), and the share-link importer.
   * `folder` defaults to the one being worked in, so New from inside a folder stays there
   * rather than dropping the document at the top level. */
  const addDoc = useCallback(
    (name?: string, doc?: Doc, folder?: string | null) => {
      flushActiveDoc();
      const inherited =
        folder === undefined ? (library.findEntry(activeDocIdRef.current)?.folder ?? null) : folder;
      const entry = library.createDoc(name, doc, inherited);
      adoptDoc(entry, doc ?? emptyDoc());
      return entry;
    },
    [flushActiveDoc, adoptDoc],
  );

  /** Mirrors the open document's library name into the status bar (it's also what `/w`
   * names the download), for the operations that can change it. */
  const syncActiveName = useCallback((index: LibraryIndex) => {
    const entry = index.docs.find((e) => e.id === activeDocIdRef.current);
    if (entry) dispatch({ type: 'SET_FILENAME', fileName: entry.name });
  }, []);

  /** Names the document a URL join filed the room under after what the room calls it, once
   * the snapshot brings that along. The *initial* name only: rename it afterwards and it
   * stays yours - the room is never told, and a second snapshot never arrives.
   *
   * Left alone if the user got there first and renamed it during the seconds the snapshot
   * took, or if the room had no name to offer (a desktop peer with an unsaved file). */
  const adoptRoomName = useCallback(
    (name?: string) => {
      const filed = collabDocRef.current;
      collabDocRef.current = null; // one shot, whatever happens below
      if (!filed || !name) return;
      if (library.findEntry(filed.id)?.name !== filed.placeholder) return;
      const next = library.adoptName(filed.id, name);
      setDocIndex(next);
      syncActiveName(next);
    },
    [syncActiveName],
  );

  /** False if the name is already taken - the panel says so rather than listing two rows
   * the user can't tell apart. */
  const renameLibraryDoc = useCallback(
    (id: string, name: string): boolean => {
      const next = library.renameDoc(id, name);
      if (!next) return false;
      setDocIndex(next);
      syncActiveName(next);
      return true;
    },
    [syncActiveName],
  );

  /** Moves a document into a folder (null = the top level); an unknown name creates it.
   * Can rename the document, if the folder it lands in already has that name. */
  const moveLibraryDoc = useCallback(
    (id: string, folder: string | null) => {
      const next = library.moveDoc(id, folder);
      setDocIndex(next);
      syncActiveName(next);
    },
    [syncActiveName],
  );

  const createLibraryFolder = useCallback((name: string): boolean => {
    const next = library.createFolder(name);
    if (!next) return false;
    setDocIndex(next);
    return true;
  }, []);

  const renameLibraryFolder = useCallback((from: string, to: string): boolean => {
    const next = library.renameFolder(from, to);
    if (!next) return false;
    setDocIndex(next);
    return true;
  }, []);

  /** Removes the folder only - its documents move back to the top level (see deleteFolder). */
  const deleteLibraryFolder = useCallback(
    (name: string) => {
      const next = library.deleteFolder(name);
      setDocIndex(next);
      syncActiveName(next);
    },
    [syncActiveName],
  );

  const duplicateLibraryDoc = useCallback(
    (id: string) => {
      // Copying the open document must copy what's on the canvas, not its last autosave.
      if (id === activeDocIdRef.current) flushActiveDoc();
      if (!library.duplicateDoc(id)) {
        dispatch({ type: 'MSG', msg: '複製できません — ブラウザの保存容量が足りません' });
        return;
      }
      setDocIndex(library.readIndex());
    },
    [flushActiveDoc],
  );

  const deleteLibraryDoc = useCallback(
    (id: string) => {
      // Deleting the open one moves the editor to another document, which a live room
      // broadcasts just like an ordinary switch does.
      if (id === activeDocIdRef.current && !confirmCollabSwap()) return;
      setDocIndex(library.deleteDoc(id));
      if (id !== activeDocIdRef.current) return;
      // The open document went with it: open whatever the library moved on to, so the editor
      // is never left autosaving into a slot that no longer exists.
      const entry = library.findEntry(library.readActiveId());
      if (entry) adoptDoc(entry, library.readDoc(entry.id) ?? emptyDoc());
    },
    [adoptDoc, confirmCollabSwap],
  );

  /** "New" in library mode: adds a document rather than clearing this one - the diagram
   * that was open is still there, one row down in the switcher, so there is nothing to
   * confirm away except what it does to a live collab room. `folder` is which group the
   * panel's ＋ was pressed in; undefined keeps the one being worked in. */
  const newLibraryDoc = useCallback(
    (folder?: string | null) => {
      if (!confirmCollabSwap()) return;
      const entry = addDoc(undefined, undefined, folder);
      dispatch({ type: 'MSG', msg: `new document: ${entry.name}` });
    },
    [confirmCollabSwap, addDoc],
  );

  /* Measure the library only while its panel is on screen - the readout re-reads every slot,
   * which is not something to do on each keystroke. The delay clears the autosave's own
   * 300ms debounce so the figure includes the edit that triggered it. */
  useEffect(() => {
    if (!useDocLibrary || activePanel !== 'files') return;
    const t = setTimeout(() => setUsedBytes(library.libraryBytes()), 350);
    return () => clearTimeout(t);
  }, [activePanel, docIndex, state.doc]);

  /** New/Open/joining a collab room all replace the current doc wholesale - confirm first if
   * there are changes since the last load/save, so a stray click/`/new`/`/o`/room link doesn't
   * silently blow away work in progress. New/Open leave it undo-recoverable; joining a room
   * deliberately does not (see the COLLAB_DOC reducer case), so this confirm is the only
   * safety net there. */
  const confirmDiscard = useCallback((message: string) => {
    return !isDirty(stateRef.current) || window.confirm(message);
  }, []);

  /* P2P collaboration (see collab/session.ts). The session lives in a ref — it's an
   * imperative connection, not render state; React state only mirrors what the UI
   * shows (room id, peer list, remote cursors). */
  const collabRef = useRef<CollabSession | null>(null);
  // Guards the async gap in joinCollab (fetching TURN credentials) so a second join
  // can't slip in before collabRef is set — collabRef alone only becomes truthy after.
  const joiningRef = useRef(false);
  const [collabRoom, setCollabRoom] = useState<{ roomId: string; locked: boolean } | null>(null);
  const [collabPeers, setCollabPeers] = useState<string[]>([]);
  const [peerCursors, setPeerCursors] = useState<Record<string, Pt>>({});
  /** Open when the user is choosing a password for a new room, or entering one for a
   * locked room's URL. Non-null means no session exists yet — the join happens on submit. */
  const [collabPrompt, setCollabPrompt] = useState<CollabPrompt | null>(null);

  const joinCollab = useCallback(async (roomId: string, viaUrl: boolean, password: string | null) => {
    if (collabRef.current || joiningRef.current) return;
    joiningRef.current = true;
    try {
      // Joining someone else's room replaces the canvas with theirs, and the autosave would
      // then write that over whichever library document happened to be open - the same loss
      // a `#d=` link would cause, so it gets the same answer: the room lands in a document
      // of its own. Inside the joiningRef latch so a StrictMode double-invoke (or a second
      // hashchange) can't mint two of them. Starting a room from your own diagram
      // (viaUrl=false) shares what is already open and must not move anywhere.
      if (viaUrl && useDocLibrary) {
        const entry = addDoc('共同編集');
        // The room's own name replaces this placeholder when the snapshot lands.
        collabDocRef.current = { id: entry.id, placeholder: entry.name };
      }
      // TURN credentials come from a Worker; fetch before joining so peers behind a VPN
      // can relay. Best-effort (STUN-only fallback) — this never blocks joining a room.
      const iceServers = await fetchIceServers();
      if (collabRef.current) return; // left/rejoined during the fetch — abandon this join
      collabRef.current = new CollabSession(
        roomId,
        password,
        stateRef.current.doc,
        viaUrl,
        {
          applyOps: (ops) => dispatch({ type: 'COLLAB_OPS', ops }),
          applySnapshot: (doc, name) => {
            dispatch({ type: 'COLLAB_DOC', doc, msg: 'loaded diagram from room' });
            adoptRoomName(name);
          },
          // Basename, not state.fileName as-is: on the desktop that field is a full path,
          // and a room is other people's browsers - they get the diagram's name, not a
          // local directory layout. On the web the two are already the same string.
          docName: () => {
            const f = stateRef.current.fileName;
            return f ? basename(f) : null;
          },
          onPeersChange: (peers) => setCollabPeers(peers),
          onCursor: (peerId, p) =>
            setPeerCursors((prev) => {
              if (!p) {
                const { [peerId]: _gone, ...rest } = prev;
                return rest;
              }
              return { ...prev, [peerId]: p };
            }),
          // A password mismatch reads as an empty room otherwise: trystero can't decrypt
          // the other side's offer, so nobody ever shows up and nothing looks wrong.
          onJoinError: (error) =>
            dispatch({
              type: 'MSG',
              msg: /password/i.test(error)
                ? 'collab: wrong room password — could not connect to the room'
                : `collab: ${error}`,
            }),
        },
        { iceServers },
      );
      setCollabRoom({ roomId, locked: password !== null });
      setCollabPeers([]);
      history.replaceState(null, '', location.pathname + location.search + roomHash(roomId, password !== null));
    } finally {
      joiningRef.current = false;
    }
  }, [addDoc, adoptRoomName]);

  const leaveCollab = useCallback(() => {
    if (!collabRef.current) return;
    collabRef.current.leave();
    collabRef.current = null;
    // Left before the snapshot ever arrived: the placeholder name is the document's name now.
    collabDocRef.current = null;
    setCollabRoom(null);
    setCollabPeers([]);
    setPeerCursors({});
    history.replaceState(null, '', location.pathname + location.search);
    dispatch({ type: 'MSG', msg: 'left collab room' });
  }, []);

  /** Puts a room's URL on the clipboard. For an open room that URL is the whole key; for a
   * password-protected one it only identifies the room, and the password has to be passed
   * along by some other channel. */
  const copyRoomUrl = useCallback(async (roomId: string, locked: boolean) => {
    const base = isDesktop ? PUBLIC_BASE_URL : location.origin + location.pathname;
    const url = `${base}${roomHash(roomId, locked)}`;
    const who = locked ? 'the URL and the password are both needed to join' : 'anyone with the URL can join';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard API unavailable');
      await navigator.clipboard.writeText(url);
      dispatch({ type: 'MSG', msg: `collab room URL copied — ${who}` });
    } catch {
      window.prompt('collab room URL (copy manually):', url);
      dispatch({ type: 'MSG', msg: 'collab room ready — clipboard unavailable, copy from the dialog' });
    }
  }, []);

  /** Creates the room the start dialog was configured for and shares its URL. */
  const beginCollab = useCallback(
    async (password: string | null) => {
      const roomId = newRoomId();
      void joinCollab(roomId, false, password);
      await copyRoomUrl(roomId, password !== null);
    },
    [joinCollab, copyRoomUrl],
  );

  /** Toolbar/`/collab` entry point: asks for the new room's password setting, or — when a
   * room is already running — just re-copies its URL. */
  const startCollab = useCallback(async () => {
    const session = collabRef.current;
    if (session) await copyRoomUrl(session.roomId, session.password !== null);
    else setCollabPrompt({ kind: 'start' });
  }, [copyRoomUrl]);

  /* Join a `#room=<id>` URL at startup, or when one is pasted into the address bar of an
   * already-open tab (that's a same-document navigation — only a hashchange fires, the app
   * doesn't remount). The hash is kept (unlike `#d=` share links) so a reload rejoins the
   * same room and the URL stays shareable from the address bar. */
  useEffect(() => {
    const tryJoinFromHash = () => {
      if (!location.hash.startsWith(ROOM_HASH_PREFIX) || collabRef.current) return;
      const room = parseRoomHash(location.hash);
      if (!room) {
        dispatch({ type: 'MSG', msg: 'invalid collab room URL' });
        return;
      }
      // In library mode nothing is discarded: joinCollab puts the room in its own document
      // and the one that was open stays in the library.
      if (!useDocLibrary && !confirmDiscard('保存されていない変更があります。共同編集ルームに参加しますか?')) {
        return;
      }
      // A locked room's password isn't in the URL — ask, then join from the dialog.
      if (room.locked) {
        setCollabPrompt({ kind: 'join', roomId: room.roomId });
        return;
      }
      void joinCollab(room.roomId, true, null);
      dispatch({ type: 'MSG', msg: `joining collab room ${room.roomId}…` });
    };
    tryJoinFromHash();
    window.addEventListener('hashchange', tryJoinFromHash);
    return () => window.removeEventListener('hashchange', tryJoinFromHash);
  }, [joinCollab, confirmDiscard]);

  /* Feed every doc change into the collab session (batched/diffed inside). */
  useEffect(() => {
    collabRef.current?.docChanged(state.doc);
  }, [state.doc]);

  /* Share the local cursor with peers (throttled inside). */
  useEffect(() => {
    collabRef.current?.cursorMoved(state.cursor);
  }, [state.cursor]);

  /* Best-effort flush + goodbye when the tab closes: peers see the departure immediately
   * instead of waiting for the WebRTC connection to time out, and the library keeps the
   * last edits rather than losing whatever the 300ms autosave debounce still held. */
  useEffect(() => {
    const onUnload = () => {
      flushActiveDoc();
      collabRef.current?.leave();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [flushActiveDoc]);

  /* Mirror the internal shape clipboard onto the real OS clipboard (tagged so
   * we can recognize our own echo on paste) whenever it changes. This makes
   * the OS clipboard the single source of truth for "what was copied last" -
   * internal shape copy and external text copy can then alternate freely. */
  useEffect(() => {
    if (!state.clipboard) return;
    navigator.clipboard?.writeText?.(serializeClipboard(state.clipboard)).catch(() => {
      /* no permission; internal paste (`p`, `.`) still works via state.clipboard */
    });
  }, [state.clipboard]);

  /* Load a `#d=<payload>` share link at startup, in place of the localStorage autosave
   * (see init()/hashPendingRef above for why the autosave read was skipped). Clears the
   * hash immediately so a later reload doesn't re-import the same snapshot over newer
   * edits. Runs once on mount; intentionally ignores subsequent hash changes. */
  useEffect(() => {
    if (!hashPendingRef.current || hashLoadStartedRef.current) return;
    hashLoadStartedRef.current = true;
    const payload = location.hash.slice(SHARE_HASH_PREFIX.length);
    history.replaceState(null, '', location.pathname + location.search);
    // If the user manages to edit before the (async) decode resolves, their edit wins:
    // a doc identity change from this initial reference means "don't clobber it below".
    const docAtStart = stateRef.current.doc;
    void (async () => {
      const doc = await decodeShareDoc(payload);
      hashPendingRef.current = false;
      if (stateRef.current.doc !== docAtStart) {
        dispatch({ type: 'MSG', msg: 'share link ignored: document was edited while it loaded' });
        return;
      }
      let loaded: Doc | null = doc;
      if (doc && useDocLibrary) {
        // The shared diagram joins the library as a document of its own instead of taking
        // the open one's place - following a link can't cost the user what they already had.
        // Deliberately not addDoc: its flush would write this canvas - still the empty
        // startup document, since init() skipped the stored read - over the open one's slot.
        adoptDoc(library.createDoc('共有された図面', doc), doc);
      } else {
        // No library (the desktop shell), or the payload was corrupt: fall back to the
        // stored document that init() skipped for the hash's sake.
        const entry = useDocLibrary ? library.findEntry(activeDocIdRef.current) : null;
        loaded = doc ?? (entry ? library.readDoc(entry.id) : readAutosave());
        if (loaded) dispatch({ type: 'LOAD', doc: loaded, fileName: entry?.name ?? null });
      }
      const hint = loaded ? optimizeHint(loaded) : '';
      dispatch({
        type: 'MSG',
        msg: [doc ? 'loaded diagram from share link' : 'share link is invalid or corrupted', hint]
          .filter(Boolean)
          .join(' / '),
      });
    })();
  }, []);

  /* Host-owned document: take the initial content from the host, in place of the localStorage
   * autosave that init() skipped for that reason. Empty content is a new, still-empty file —
   * keep the blank doc and just adopt the host's path. Runs once on mount. */
  useEffect(() => {
    if (!hostOwnsDoc || hostLoadStartedRef.current) return;
    hostLoadStartedRef.current = true;
    // As with the share link: if the user manages to draw before this resolves, their work
    // wins rather than being replaced by the host's copy of the file.
    const docAtStart = stateRef.current.doc;
    void (async () => {
      const picked = await hostDoc();
      if (!picked) return;
      if (stateRef.current.doc !== docAtStart) {
        dispatch({ type: 'MSG', msg: 'host document ignored: canvas was edited while it loaded' });
        return;
      }
      if (!picked.content.trim()) {
        dispatch({ type: 'SET_FILENAME', fileName: picked.name });
        return;
      }
      const result = parseOpenedFile(picked.content);
      if (!result) {
        dispatch({ type: 'MSG', msg: `not a pochi or excalidraw file: ${picked.name}` });
        return;
      }
      hostLoadedDocRef.current = result.doc;
      dispatch({ type: 'LOAD', doc: result.doc, fileName: picked.name });
      const notes = [newerVersionWarning({ version: result.version }), optimizeHint(result.doc)]
        .filter((n): n is string => !!n);
      if (notes.length) dispatch({ type: 'MSG', msg: `opened ${picked.name} — ${notes.join(' / ')}` });
    })();
  }, []);

  /* Host-owned document: report each edit back to the host, which holds the file (and its
   * unsaved state). Debounced like the autosave it replaces. Skipped while the doc is still
   * exactly what the host gave us, so merely opening a file never marks it modified — our
   * re-serialization may differ from the bytes on disk. */
  useEffect(() => {
    if (!hostOwnsDoc || state.doc === hostLoadedDocRef.current) return;
    const t = setTimeout(() => {
      void hostDocChanged(serializeDoc(state.doc));
    }, 300);
    return () => clearTimeout(t);
  }, [state.doc]);

  /* autosave */
  useEffect(() => {
    if (hostOwnsDoc) return; // the host is the document's home, not localStorage
    const t = setTimeout(() => {
      if (hashPendingRef.current) return; // let the share-link load above resolve first
      if (useDocLibrary) {
        if (activeDocId) persistDoc(activeDocId, state.doc);
        return;
      }
      try {
        localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(toCompactDoc(state.doc)));
      } catch {
        /* storage full/unavailable */
      }
    }, 300);
    return () => clearTimeout(t);
  }, [state.doc, activeDocId, persistDoc]);

  useEffect(() => {
    try {
      localStorage.setItem(VIM_KEY, state.vim ? 'on' : 'off');
    } catch {
      /* ignore */
    }
  }, [state.vim]);

  const save = useCallback(async (nameArg?: string) => {
    const s = stateRef.current;
    const json = serializeDoc(s.doc);
    if (hostOwnsDoc) {
      // The host owns the path (and any save-as/rename UI of its own), so `/w <name>` has
      // nowhere to go here — hand it the content and let it write.
      const ok = await hostSave(json);
      if (ok) dispatch({ type: 'SAVED', fileName: s.fileName ?? 'document' });
      else dispatch({ type: 'MSG', msg: 'save failed' });
      return;
    }
    if (isDesktop) {
      if (!nameArg && s.fileName) {
        await writeFile(s.fileName, json);
        dispatch({ type: 'SAVED', fileName: s.fileName });
        setRecentFiles((r) => addRecent(r, s.fileName!));
        return;
      }
      const path = await saveFileDialog(nameArg ?? 'diagram.pochi.json', 'json', json);
      if (path) {
        dispatch({ type: 'SAVED', fileName: path });
        setRecentFiles((r) => addRecent(r, path));
      }
    } else {
      // On the web "save" is a download. In library mode the document already lives in the
      // library, so the download only borrows its name: state.fileName keeps naming the
      // library entry instead of becoming the downloaded file's name.
      const base = nameArg ?? s.fileName ?? 'diagram.pochi.json';
      const file = /\.(json|excalidraw)$/i.test(base) ? base : `${base}.pochi.json`;
      downloadFile(file, json, 'application/json');
      dispatch({ type: 'SAVED', fileName: useDocLibrary ? (s.fileName ?? file) : file });
    }
  }, []);

  const open = useCallback(async () => {
    if (hostOwnsDoc) {
      // Which file is open is the host's call (it opened this one) - see hostOwnsDoc.
      dispatch({ type: 'MSG', msg: 'この画面ではファイルはホスト側から開きます' });
      return;
    }
    // With the document library nothing is discarded - the picked file becomes a new
    // document and whatever was open stays in the library, one row down. What it does still
    // do is change the document under a live collab room, hence the other confirm.
    if (useDocLibrary ? !confirmCollabSwap() : !confirmDiscard('保存されていない変更があります。開きますか?')) {
      return;
    }
    const picked = hasOp('openFileDialog')
      ? await openFileDialog('json')
      : await pickFile('.json,.pochi.json,.excalidraw,application/json');
    if (!picked) return;
    const result = parseOpenedFile(picked.content);
    if (!result) {
      dispatch({ type: 'MSG', msg: `not a pochi or excalidraw file: ${picked.name}` });
      return;
    }
    if (useDocLibrary) addDoc(picked.name, result.doc);
    else dispatch({ type: 'LOAD', doc: result.doc, fileName: picked.name });
    // The status bar shows one message, so everything the open path has to say has to share it
    // — including LOAD's own `opened <name>`, which is why the filename is repeated here
    // rather than letting a note replace it.
    const notes = result.source === 'excalidraw'
      ? ['imported from Excalidraw']
      : [newerVersionWarning({ version: result.version })];
    notes.push(optimizeHint(result.doc));
    const shown = notes.filter((n): n is string => !!n);
    if (shown.length) dispatch({ type: 'MSG', msg: `opened ${picked.name} — ${shown.join(' / ')}` });
    if (isDesktop) setRecentFiles((r) => addRecent(r, picked.name));
  }, [confirmDiscard, confirmCollabSwap, addDoc]);

  const requestNew = useCallback(() => {
    if (useDocLibrary) {
      newLibraryDoc();
      return;
    }
    if (!confirmDiscard('保存されていない変更があります。新規作成しますか?')) return;
    // In host-doc mode this clears *this* file's canvas rather than starting an untitled
    // document, so re-apply the host's path afterwards (NEW drops it) — the next save still
    // goes there. Read before dispatching: stateRef only catches up on the next render.
    const hostPath = hostOwnsDoc ? stateRef.current.fileName : null;
    dispatch({ type: 'NEW' });
    if (hostPath) dispatch({ type: 'SET_FILENAME', fileName: hostPath });
  }, [confirmDiscard, newLibraryDoc]);

  /** Reopens a path from the "recent files" list directly, without a dialog. Desktop only -
   * see RecentFile above. Self-heals a stale entry (file moved/deleted) by dropping it. */
  const openRecent = useCallback(async (path: string) => {
    if (!hasOp('readFile')) return; // a host without it never answers, so never wait on it
    if (!confirmDiscard('保存されていない変更があります。開きますか?')) return;
    const picked = await readFile(path);
    if (!picked) {
      dispatch({ type: 'MSG', msg: `file not found: ${path}` });
      setRecentFiles((r) => removeRecent(r, path));
      return;
    }
    const result = parseOpenedFile(picked.content);
    if (!result) {
      dispatch({ type: 'MSG', msg: `not a pochi or excalidraw file: ${picked.name}` });
      setRecentFiles((r) => removeRecent(r, path));
      return;
    }
    dispatch({ type: 'LOAD', doc: result.doc, fileName: picked.name });
    if (result.source === 'excalidraw') dispatch({ type: 'MSG', msg: `imported Excalidraw file: ${picked.name}` });
    else {
      const warning = newerVersionWarning({ version: result.version });
      if (warning) dispatch({ type: 'MSG', msg: warning });
    }
    setRecentFiles((r) => addRecent(r, picked.name));
  }, [confirmDiscard]);

  const removeRecentFile = useCallback((path: string) => {
    setRecentFiles((r) => removeRecent(r, path));
  }, []);

  /** The file-manager panel renamed the file that's currently open: repoint state.fileName
   * (so the next Save writes the new path, not the old) and fix up the recent-files list. */
  const onFileRenamed = useCallback((oldPath: string, newPath: string) => {
    dispatch({ type: 'SET_FILENAME', fileName: newPath });
    setRecentFiles((r) => addRecent(removeRecent(r, oldPath), newPath));
  }, []);

  /** The currently-open file was deleted from disk: keep the doc in the editor but drop its
   * path so the next Save prompts for a new location, and forget it in recents. */
  const onFileDeleted = useCallback((path: string) => {
    dispatch({ type: 'SET_FILENAME', fileName: null });
    setRecentFiles((r) => removeRecent(r, path));
  }, []);

  const doExportSvg = useCallback(async (themeArg?: ExportTheme) => {
    const svg = exportSvg(stateRef.current.doc, themeArg ?? themeRef.current);
    // Gated on the op, not isDesktop: a host that owns the document implements no save
    // dialog, and a call it never answers would hang the export silently (see bridge.ts).
    if (hasOp('saveFileDialog')) {
      const path = await saveFileDialog('diagram.svg', 'svg', svg);
      if (path) dispatch({ type: 'MSG', msg: `exported ${path}` });
    } else {
      downloadFile('diagram.svg', svg, 'image/svg+xml');
      dispatch({ type: 'MSG', msg: 'exported diagram.svg' });
    }
  }, []);

  /** Exports the current doc as a standalone `.excalidraw` scene (see excalidraw.ts for
   * the shape/connector mapping) - a lossy but visually-faithful alternate format,
   * unlike Save which always round-trips Pochi's own model exactly. */
  const doExportExcalidraw = useCallback(async () => {
    const json = JSON.stringify(docToExcalidraw(stateRef.current.doc), null, 2);
    if (hasOp('saveFileDialog')) {
      const path = await saveFileDialog('diagram.excalidraw', 'excalidraw', json);
      if (path) dispatch({ type: 'MSG', msg: `exported ${path}` });
    } else {
      downloadFile('diagram.excalidraw', json, 'application/json');
      dispatch({ type: 'MSG', msg: 'exported diagram.excalidraw' });
    }
  }, []);

  /** Copies the current selection (or, absent one, the whole doc) as a PNG to the OS
   * clipboard, falling back to a download; reuses the /svg serializer for pixel parity. */
  const doCopyPng = useCallback(async (themeArg?: ExportTheme) => {
    const theme = themeArg ?? themeRef.current;
    const s = stateRef.current;
    const target = s.selectedIds.length ? subsetDoc(s.doc, s.selectedIds) : s.doc;
    const svg = exportSvg(target, theme);
    const { w, h } = exportViewport(target);
    try {
      const result = await copySvgAsPng(svg, { w, h }, exportBackground(theme));
      dispatch({
        type: 'MSG',
        msg: result === 'clipboard' ? 'copied PNG to clipboard' : 'clipboard unavailable, downloaded diagram.png',
      });
    } catch {
      dispatch({ type: 'MSG', msg: 'PNG export failed' });
    }
  }, []);

  /** Copies the selection (or everything) as text the text bar can read back. */
  const doCopyText = useCallback(async (format: 'mermaid' | 'outline') => {
    const s = stateRef.current;
    const target = s.selectedIds.length ? subsetDoc(s.doc, frameContainedIds(s.doc, s.selectedIds)) : s.doc;
    if (!hasText(target)) {
      dispatch({ type: 'MSG', msg: '書き出す図形がありません' });
      return;
    }
    const text = format === 'mermaid' ? toMermaid(target) : toOutline(target);
    const what = format === 'mermaid' ? 'Mermaid' : '箇条書き';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard API unavailable');
      await navigator.clipboard.writeText(text);
      dispatch({ type: 'MSG', msg: `${what}としてコピーしました` });
    } catch {
      const file = format === 'mermaid' ? 'diagram.mmd' : 'diagram.txt';
      downloadFile(file, text, 'text/plain');
      dispatch({ type: 'MSG', msg: `クリップボードが使えないため ${file} をダウンロードしました` });
    }
  }, []);

  /** Builds a `#d=<payload>` share URL for the current doc and copies it to the OS clipboard,
   * falling back to a `prompt()` dialog (so the user can still copy it manually) when the
   * Clipboard API is unavailable or denied. The base URL is the public GitHub Pages
   * deployment when running in the desktop shell, since a `https://app.pochi/...` URL only
   * resolves inside that WebView2 instance - see PUBLIC_BASE_URL above. */
  const doShare = useCallback(async () => {
    const s = stateRef.current;
    let payload: string;
    try {
      payload = await encodeShareDoc(s.doc);
    } catch {
      dispatch({ type: 'MSG', msg: 'share failed: could not encode diagram' });
      return;
    }
    const base = isDesktop ? PUBLIC_BASE_URL : location.origin + location.pathname;
    const url = `${base}${SHARE_HASH_PREFIX}${payload}`;
    const kb = (payload.length / 1024).toFixed(1);
    const warn = payload.length > SHARE_URL_WARN_CHARS ? ' — may be too long for some apps' : '';
    let copied = false;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard API unavailable');
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      /* no permission / API unavailable; fall back to a prompt below */
    }
    if (copied) {
      dispatch({ type: 'MSG', msg: `share URL copied (${kb} KB${warn})` });
    } else {
      window.prompt('share URL (copy manually):', url);
      dispatch({ type: 'MSG', msg: `share URL ready, ${kb} KB${warn} — clipboard unavailable, copy from the dialog` });
    }
  }, []);

  /* Resamples the bitmap down to a sane storage resolution on the way in (see model/image.ts)
   * — it is only ever drawn at IMAGE_MAX_DIM, and keeping the original was what made
   * image-heavy diagrams huge. The layout below is unchanged: it still works from the
   * *source* dimensions, so where the image lands and how it's proportioned don't depend on
   * whether the re-encode happened. An undecodable image keeps the old default box. */
  const addImageFromDataUrl = useCallback(async (dataUrl: string, at?: Pt) => {
    const stored = await encodeImageForStorage(dataUrl);
    const dims = stored ?? { w: IMAGE_MAX_DIM, h: IMAGE_MAX_DIM };
    const scale = Math.min(1, IMAGE_MAX_DIM / Math.max(dims.w, dims.h, 1));
    const w = Math.max(GRID, Math.round((dims.w * scale) / GRID) * GRID);
    const h = Math.max(GRID, Math.round((dims.h * scale) / GRID) * GRID);
    dispatch({ type: 'ADD_IMAGE', src: stored?.src ?? dataUrl, w, h, at: at ?? insertPoint() });
  }, [insertPoint]);

  /* `/optimize` — re-encode the bitmaps a document already contains, for the images that
   * predate the insert-time re-encode above (an older file, an Excalidraw import, a share link
   * from someone else). Opening such a document only *suggests* this (see optimizeHint): the
   * re-encode is lossy, so it stays an explicit request, and it lands as one undo step so Ctrl+Z
   * brings the originals back if the result isn't good enough.
   *
   * Every re-encodable image is offered, not just the ones over the hint's threshold, since
   * running the command is already a deliberate act — but `encodeImageForStorage` still keeps
   * whichever of the two is smaller per image, so a document that is already optimized reports
   * that rather than churning its images. */
  const doOptimize = useCallback(async () => {
    const shapes = stateRef.current.doc.shapes.filter(
      (s) => s.kind === 'image' && s.src && shouldReencodeImage(s.src),
    );
    if (!shapes.length) {
      dispatch({ type: 'MSG', msg: '縮小できる画像がありません' });
      return;
    }
    dispatch({ type: 'MSG', msg: `画像${shapes.length}枚を縮小中…` });
    const srcById: Record<string, string> = {};
    let before = 0;
    let after = 0;
    for (const s of shapes) {
      const src = s.src as string;
      const stored = await encodeImageForStorage(src);
      before += src.length;
      if (stored && stored.src !== src) {
        srcById[s.id] = stored.src;
        after += stored.src.length;
      } else {
        after += src.length;
      }
    }
    const changed = Object.keys(srcById).length;
    if (!changed) {
      dispatch({ type: 'MSG', msg: `画像${shapes.length}枚はすでに最小です` });
      return;
    }
    const saved = Math.round((1 - after / before) * 100);
    dispatch({
      type: 'OPTIMIZE_IMAGES',
      srcById,
      msg: `画像${changed}枚を縮小: ${formatKb(before)} → ${formatKb(after)} (${saved}% 削減) — Ctrl+Z で元に戻せます`,
    });
  }, []);

  const importImage = useCallback(async (at?: Pt) => {
    const picked = hasOp('openImageDialog') ? await openImageDialog() : await pickImageFile();
    if (!picked) return;
    await addImageFromDataUrl(picked.dataUrl, at);
  }, [addImageFromDataUrl]);

  /** Goes to what was typed into the search prompt. */
  const search = useCallback(() => {
    dispatch({ type: 'SEARCH_CONFIRM' });
    dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
  }, [viewport]);

  const [textBar, setTextBar] = useState<{ slash: boolean } | null>(null);
  const closeTextBar = useCallback(() => setTextBar(null), []);

  /** Every command there is, for the text bar's `/`. */
  const commands = useMemo((): Command[] => {
    const themes = ['light', 'dark'];
    /** Runs an export with its optional theme argument (see parseExportTheme). */
    const themed = (arg: string | undefined, run: (theme?: ExportTheme) => Promise<void>) => {
      const theme = parseExportTheme(arg);
      return theme === null ? false : run(theme);
    };
    return [
      {
        names: ['tidy'],
        options: ['right', 'down'],
        desc: '矢印の向きに沿って並べ直す(選択範囲、なければ全体)',
        run: ([dir]) => {
          if (dir !== undefined && dir !== 'right' && dir !== 'down') return false;
          dispatch({ type: 'TIDY', dir });
        },
      },
      { names: ['fit'], desc: '全体を画面に収める', run: () => dispatch({ type: 'FIT', ...viewport() }) },
      {
        names: ['find'],
        arg: '[文字]',
        desc: '文字で図形や矢印を探す',
        run: (words) => {
          // Out of the bar, so that the prompt gets the keys.
          if (!words.length) closeTextBar();
          dispatch({ type: 'SEARCH_OPEN' });
          if (!words.length) return;
          dispatch({ type: 'SEARCH_SET', text: words.join(' ') });
          search();
        },
      },
      { names: ['svg'], options: themes, desc: 'SVGで書き出す', run: ([theme]) => themed(theme, doExportSvg) },
      { names: ['png'], options: themes, desc: 'PNGでコピー(選択範囲、なければ全体)', run: ([theme]) => themed(theme, doCopyPng) },
      {
        names: ['export'],
        options: ['svg', 'png', 'excalidraw'],
        desc: '形式を選んで書き出す',
        run: ([format, theme]) => {
          if (format === 'excalidraw') return doExportExcalidraw();
          if (format === 'svg') return themed(theme, doExportSvg);
          return format === 'png' ? themed(theme, doCopyPng) : false;
        },
      },
      { names: ['mermaid'], desc: 'Mermaidとしてコピー(選択範囲、なければ全体)', run: () => doCopyText('mermaid') },
      { names: ['outline', 'list'], desc: '箇条書きとしてコピー(選択範囲、なければ全体)', run: () => doCopyText('outline') },
      { names: ['share'], desc: '共有URLをコピー', run: doShare },
      { names: ['save', 'w', 'write'], arg: '[名前]', desc: '保存', run: ([name]) => save(name) },
      { names: ['open', 'o', 'e'], desc: 'ファイルを開く', run: open },
      { names: ['new', 'clear'], desc: '新しい図面', run: requestNew },
      {
        names: ['theme'],
        options: themes,
        desc: '画面のテーマを切り替える',
        run: ([to]) => {
          if (to === undefined) setTheme((t) => (t === 'light' ? 'dark' : 'light'));
          else if (to === 'light' || to === 'dark') setTheme(to);
          else return false;
        },
      },
      {
        names: ['collab'],
        options: ['off'],
        desc: '共同編集を始める / やめる',
        run: ([off]) => {
          if (off === 'off') leaveCollab();
          else if (off === undefined) return startCollab();
          else return false;
        },
      },
      { names: ['optimize'], desc: '画像を縮小して図面を軽くする', run: doOptimize },
      {
        names: ['vim'],
        options: ['on', 'off'],
        desc: '文字を編集するときのVimキーを切り替える',
        run: ([to]) => {
          if (to !== undefined && to !== 'on' && to !== 'off') return false;
          dispatch({ type: 'SET_VIM', on: to ? to === 'on' : !stateRef.current.vim });
        },
      },
      {
        names: ['help', 'h'],
        desc: '使い方',
        run: () => {
          // Out of the bar, so that Esc closes the help.
          closeTextBar();
          dispatch({ type: 'TOGGLE_HELP' });
        },
      },
      {
        names: ['wq'],
        arg: '[名前]',
        desc: '保存して終了',
        run: async ([name]) => {
          await save(name);
          window.close();
        },
      },
      { names: ['q', 'quit'], desc: '終了', run: () => window.close() },
    ];
  }, [save, open, requestNew, doExportSvg, doExportExcalidraw, doCopyPng, doCopyText, doShare, doOptimize, startCollab, leaveCollab, closeTextBar, search, viewport]);

  const runLine = useCallback(
    async (raw: string) => {
      const [name, ...args] = raw.trim().split(/\s+/);
      if (!name) return;
      const command = findCommand(commands, name);
      if (!command) dispatch({ type: 'MSG', msg: `unknown command: ${name}` });
      else if ((await command.run(args)) === false) dispatch({ type: 'MSG', msg: usage(command) });
    },
    [commands],
  );
  const drawText = useCallback(
    (text: string): boolean => {
      const graph = parseDiagram(text);
      if ('error' in graph) {
        dispatch({ type: 'MSG', msg: graph.error });
        return false;
      }
      dispatch({ type: 'ADD_DIAGRAM', graph, view: visibleRect() });
      dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
      if (graph.skipped.length) {
        dispatch({ type: 'MSG', msg: `${graph.skipped.length}行は読めませんでした: ${graph.skipped[0]}` });
      }
      return true;
    },
    [viewport, visibleRect],
  );

  /** An arrow key, or Alt+hjkl: moves the selection; with none, the canvas. */
  const nudge = useCallback((side: LoopSide, big: boolean) => {
    if (stateRef.current.selectedIds.length) {
      const key = { left: 'ArrowLeft', right: 'ArrowRight', top: 'ArrowUp', bottom: 'ArrowDown' }[side];
      dispatch({ type: 'KEY', key, ctrl: false, shift: big });
      return;
    }
    const step = big ? 240 : 60;
    const [dx, dy] = { left: [step, 0], right: [-step, 0], top: [0, step], bottom: [0, -step] }[side];
    dispatch({ type: 'PAN', dx, dy });
  }, []);

  /** Alt+hjkl / Alt+Shift+hjkl (see flowKey). */
  const nudgeOrGrow = useCallback(
    ({ side, grow }: { side: LoopSide; grow: boolean }) => {
      if (grow) dispatch({ type: 'GROW_SIDE', side });
      else nudge(side, false);
    },
    [nudge],
  );

  /* global keyboard */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const s = stateRef.current;
      if (isTextEntry(e.target)) return;
      if (s.mode === 'insert' || s.mode === 'search') return;
      if (s.contextMenu) {
        // Typing over the shape picker writes a text box there (see TextEditOverlay), so what
        // leads up to a character — Shift, switching the IME on, the IME's own keydown, which
        // arrives as 'Process' — must leave the picker open.
        if (
          s.contextMenu.picker && !s.contextMenu.link &&
          isArmedEditor(e.target) &&
          !e.ctrlKey && !e.altKey && !e.metaKey &&
          (e.key.length === 1 || TEXT_LEAD_KEYS.has(e.key))
        ) return;
        dispatch({ type: 'CONTEXT_MENU_CLOSE' });
        if (e.key === 'Escape') return;
      }
      // The help covers the canvas: nothing behind it may change unseen. Keys the browser has a use
      // for there (scrolling, copying, finding) are left to it, bar the ones that would open a
      // dialog of its own.
      if (s.showHelp) {
        if (e.key === 'Escape' || e.key === '?') {
          e.preventDefault();
          dispatch({ type: 'TOGGLE_HELP' });
        } else if (e.ctrlKey && ['s', 'o', 'd'].includes(e.key)) {
          e.preventDefault();
        }
        return;
      }
      // HINT mode needs the full alphabet for two-letter labels, not just the
      // fixed HANDLED set below.
      if (s.mode === 'hint') {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.key === 'Escape' || /^[a-zA-Z]$/.test(e.key)) {
          e.preventDefault();
          dispatch({ type: 'KEY', key: e.key, ctrl: false, shift: e.shiftKey });
          if (e.key !== 'Escape') dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
        }
        return;
      }
      // Ahead of everything that lets Alt combinations go by.
      const flow = flowKey(e);
      if (flow) {
        e.preventDefault();
        // A held key goes on moving but doesn't go on spawning boxes.
        if (!(flow.grow && e.repeat)) nudgeOrGrow(flow);
        return;
      }

      // Ctrl+Alt+C, not Ctrl+Shift+C: the latter is Chromium's "inspect element"
      // shortcut, which pages can't preventDefault (applies to WebView2 too).
      if (e.ctrlKey && e.altKey && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        void doCopyPng();
        return;
      }
      if (e.ctrlKey && e.key === 'c') {
        e.preventDefault();
        dispatch({ type: 'COPY' });
        return;
      }
      // Ctrl+V is handled entirely by the native 'paste' listener below (it
      // has direct access to what's actually on the OS clipboard right now,
      // so it can pick correctly between an image, our own shape copy, or
      // fresh external text without guessing).
      if (e.ctrlKey && e.key === 'x') {
        e.preventDefault();
        dispatch({ type: 'CUT' });
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (s.mode === 'normal') dispatch({ type: 'REDO' });
        return;
      }
      if (e.ctrlKey && e.key === 'd') {
        e.preventDefault();
        dispatch({ type: 'DUPLICATE' });
        return;
      }
      if (e.ctrlKey && e.key === 's') {
        e.preventDefault();
        void save();
        return;
      }
      if (e.ctrlKey && e.key === 'o') {
        e.preventDefault();
        void open();
        return;
      }
      if (e.ctrlKey && e.key === 'a') {
        e.preventDefault();
        dispatch({ type: 'SELECT_ALL' });
        return;
      }
      if (e.ctrlKey && e.key === 'g') {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_GROUP' });
        return;
      }
      if (e.ctrlKey && (e.key === ']' || e.key === '[')) {
        e.preventDefault();
        if (s.selectedIds.length) {
          dispatch({ type: 'REORDER', ids: s.selectedIds, dir: e.key === ']' ? 'forward' : 'backward' });
        }
        return;
      }
      if ((e.key === '/' || e.key === '／' || e.key === ':') && s.mode === 'normal' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        setTextBar({ slash: true });
        return;
      }
      if (e.ctrlKey && e.key === 'f' && s.mode === 'normal') {
        e.preventDefault();
        dispatch({ type: 'SEARCH_OPEN' });
        return;
      }
      const next = e.key === 'F3' || (e.key.toLowerCase() === 'n' && !e.ctrlKey && !e.altKey && !e.metaKey);
      if (next && s.mode === 'normal') {
        e.preventDefault();
        dispatch({ type: 'SEARCH_STEP', dir: e.shiftKey ? -1 : 1 });
        dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
        return;
      }
      if (e.ctrlKey && e.key === 'k' && s.mode === 'normal') {
        e.preventDefault();
        setTextBar({ slash: false });
        return;
      }
      if (e.ctrlKey && e.key === '0') {
        e.preventDefault();
        dispatch({ type: 'RESET_ZOOM', center: viewportCenter() });
        return;
      }
      const step = s.mode === 'normal' ? stepSide(e) : null;
      if (step) {
        e.preventDefault();
        const v = visibleRect();
        dispatch({ type: 'STEP_SIDE', side: step, middle: { x: v.x + v.w / 2, y: v.y + v.h / 2 } });
        dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
        return;
      }
      const arrow = ARROW_SIDE[e.key];
      if (arrow && s.mode === 'normal' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        nudge(arrow, e.shiftKey);
        return;
      }
      if (e.key === '+' || e.key === '=' || e.key === '-') {
        e.preventDefault();
        dispatch({ type: 'ZOOM', factor: e.key === '-' ? 1 / 1.2 : 1.2, center: viewportCenter() });
        return;
      }
      if (e.ctrlKey && (e.key === 'r' || e.key === 'z' || e.key === 'y')) {
        e.preventDefault();
        dispatch({ type: 'KEY', key: e.key, ctrl: true });
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === '.' && s.mode === 'normal') {
        e.preventDefault();
        dispatch({ type: 'REPEAT', at: pointerOnCanvas() });
        return;
      }
      if (e.key === 'p' && s.mode === 'normal') {
        e.preventDefault();
        if (s.clipboard) dispatch({ type: 'PASTE_CLIP', clip: s.clipboard, view: visibleRect() });
        return;
      }
      if (e.key === 'z' && s.mode === 'normal') {
        e.preventDefault();
        dispatch({ type: 'CENTER', ...viewport() });
        return;
      }
      // On through the shapes. Tab only from a selection, and not from a button or field:
      // otherwise it goes on moving the focus around the page.
      const tab = e.key === 'Tab' && s.selectedIds.length > 0 && e.target === document.body;
      if ((tab || e.key === 'w' || e.key === 'b') && s.mode === 'normal') {
        e.preventDefault();
        dispatch({ type: 'KEY', key: e.key, ctrl: false, shift: e.shiftKey });
        dispatch({ type: 'REVEAL_SELECTION', ...viewport() });
        return;
      }
      if (HANDLED.has(e.key)) {
        e.preventDefault();
        dispatch({ type: 'KEY', key: e.key, ctrl: false, shift: e.shiftKey });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [save, open, doCopyPng, nudge, nudgeOrGrow, pointerOnCanvas, viewport, viewportCenter, visibleRect]);

  /* Bring what's being written into view: clicking onward with the connect dots, or Tab-ing
   * through a frame, soon runs past the edge of the screen. Slides just far enough, and only
   * when a new edit starts, so scrolling away while typing is left alone. */
  useEffect(() => {
    const s = stateRef.current;
    const shape = s.editingId ? findShape(s.doc, s.editingId) : undefined;
    if (!shape) return;
    const { screenW, screenH } = viewport();
    const shift = (pos: number, size: number, screen: number) => {
      const m = 48;
      if (size + m * 2 > screen) return 0; // doesn't fit anyway; leave the view where it is
      return pos < m ? m - pos : pos + size > screen - m ? screen - m - pos - size : 0;
    };
    const { x, y, scale } = s.view;
    const dx = shift(shape.x * scale + x, shape.w * scale, screenW);
    const dy = shift(shape.y * scale + y, shape.h * scale, screenH);
    if (!dx && !dy) return;
    const start = performance.now();
    let done = 0;
    let frame = requestAnimationFrame(function step(now) {
      const t = Math.min(1, Math.max(0, (now - start) / 180));
      const eased = 1 - (1 - t) ** 3;
      dispatch({ type: 'PAN', dx: dx * (eased - done), dy: dy * (eased - done) });
      done = eased;
      if (t < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [state.editingId, viewport]);

  /* paste an image or plain text from the OS clipboard */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (isTextEntry(e.target) || stateRef.current.showHelp) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageItem = Array.from(items).find((it) => it.type.startsWith('image/'));
      if (imageItem) {
        const file = imageItem.getAsFile();
        if (!file) return;
        e.preventDefault();
        const reader = new FileReader();
        reader.onload = () => void addImageFromDataUrl(reader.result as string);
        reader.readAsDataURL(file);
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (!text?.trim()) return;
      // Our own shape copy, echoed back through the OS clipboard: paste it as
      // shapes instead of literal text.
      const clip = parseClipboard(text);
      if (clip) {
        e.preventDefault();
        dispatch({ type: 'PASTE_CLIP', clip, view: visibleRect() });
        return;
      }
      // Over the shape picker it lands in the armed editor, like typed text (see TextEditOverlay).
      if (isArmedEditor(e.target)) return;
      e.preventDefault();
      dispatch({ type: 'ADD_TEXT', text, at: insertPoint() });
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addImageFromDataUrl, insertPoint, visibleRect]);

  return (
    <div className="app">
      <Toolbar
        state={state}
        dispatch={dispatch}
        viewport={viewport}
        onNew={requestNew}
        onSave={() => void save()}
        onOpen={() => void open()}
        onExportSvg={() => void doExportSvg()}
        onExportExcalidraw={() => void doExportExcalidraw()}
        onCopyText={(format) => void doCopyText(format)}
        onCopyPng={() => void doCopyPng()}
        onImportImage={() => void importImage()}
        onShare={() => void doShare()}
        onPresent={presentation.start}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
        recentFiles={isDesktop ? recentFiles : []}
        onOpenRecent={(path) => void openRecent(path)}
        onRemoveRecent={removeRecentFile}
        textBarOpen={!!textBar}
        onToggleTextBar={() => (textBar ? closeTextBar() : setTextBar({ slash: false }))}
        canOpenFiles={!hostOwnsDoc}
        collab={collabRoom ? { ...collabRoom, peers: collabPeers.length } : null}
        onToggleCollab={() => {
          if (!collabRoom) void startCollab();
          else if (window.confirm('共同編集を終了しますか?')) leaveCollab();
        }}
      />
      <div className="app-body">
        <ActivityBar
          active={activePanel}
          onSelect={(panel) => setActivePanel((p) => (p === panel ? null : panel))}
          showFiles={canManageFiles || useDocLibrary}
          filesLabel={canManageFiles ? 'ファイル' : '図面'}
        />
        {activePanel === 'frameworks' && <FrameworkSidebar theme={theme} dispatch={insertDispatch} />}
        {activePanel === 'files' && useDocLibrary && (
          <DocsSidebar
            index={docIndex}
            activeId={activeDocId}
            usedBytes={usedBytes}
            onSwitch={switchDoc}
            onCreate={newLibraryDoc}
            onCreateFolder={createLibraryFolder}
            onRename={renameLibraryDoc}
            onMove={moveLibraryDoc}
            onDuplicate={duplicateLibraryDoc}
            onDelete={deleteLibraryDoc}
            onRenameFolder={renameLibraryFolder}
            onDeleteFolder={deleteLibraryFolder}
          />
        )}
        {activePanel === 'files' && canManageFiles && (
          <FilesSidebar
            folder={filesFolder}
            onPickFolder={pickFilesFolder}
            activePath={state.fileName}
            onOpenFile={(path) => void openRecent(path)}
            onFileRenamed={onFileRenamed}
            onFileDeleted={onFileDeleted}
          />
        )}
        {activePanel === 'templates' && <TemplateSidebar theme={theme} dispatch={insertDispatch} />}
        <IconSidebar dispatch={insertDispatch} hidden={activePanel !== 'icons'} />
        {activePanel === 'properties' && <PropertiesSidebar state={state} dispatch={dispatch} />}
        <div className="canvas-wrap">
          <Canvas state={state} dispatch={dispatch} svgRef={canvasRef} />
          <RemoteCursors cursors={peerCursors} view={state.view} />
          <SelectionBar state={state} dispatch={dispatch} />
          {/* Holds the keyboard focus while something is being written, so it steps aside. */}
          {!presentation.presenting && <TextEditOverlay state={state} dispatch={dispatch} onFlowKey={nudgeOrGrow} />}
          <ContextMenu state={state} dispatch={dispatch} onInsertImage={(at) => void importImage(at)} />
        </div>
      </div>
      <TextBar
        open={textBar}
        vim={state.vim}
        commands={commands}
        onDraw={drawText}
        onCommand={(line) => void runLine(line)}
        onClose={closeTextBar}
      />
      <StatusBar
        state={state}
        dispatch={dispatch}
        onSearch={search}
        viewportCenter={viewportCenter}
      />
      {state.showHelp && <HelpOverlay commands={commands} onClose={() => dispatch({ type: 'TOGGLE_HELP' })} />}
      {presentation.view}
      {collabPrompt && (
        <CollabDialog
          // Start and join dialogs disagree about whether a password is optional, so a
          // switch between them (cancel + reopen, or a room URL pasted mid-dialog) has to
          // remount rather than carry the old choice over.
          key={collabPrompt.kind}
          prompt={collabPrompt}
          onCancel={() => setCollabPrompt(null)}
          onSubmit={(password) => {
            setCollabPrompt(null);
            if (collabPrompt.kind === 'start') {
              void beginCollab(password);
            } else {
              void joinCollab(collabPrompt.roomId, true, password);
              dispatch({ type: 'MSG', msg: `joining collab room ${collabPrompt.roomId}…` });
            }
          }}
        />
      )}
    </div>
  );
}
