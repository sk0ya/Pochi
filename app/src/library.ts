/**
 * The web build's document library: several diagrams kept side by side in localStorage,
 * with exactly one of them open in the editor at a time (see DocsSidebar / App's
 * `useDocLibrary`).
 *
 * The desktop shell doesn't use this — there the documents are real files in a real folder
 * and the file-manager panel edits them directly (bridge.ts's folder ops). The web build has
 * no such folder: before this, the whole app shared one autosave slot, so the only way to
 * keep a second diagram was to download it and open it again later. The library replaces
 * that single slot with an index plus one slot per document.
 *
 * Folders are one level deep and listed explicitly, so an empty one stays put instead of
 * disappearing the moment its last diagram moves out. Nesting was left out deliberately: the
 * desktop side is a single flat working folder too, and a tree would cost the panel its
 * one-glance list for organisation this app's scale doesn't need.
 *
 * Layout in localStorage:
 *   pochi.docs       -> { folders: [name, …], docs: [{ id, name, folder }, …] }
 *                       both in display order; `folder` is null at the top level
 *   pochi.doc.<id>   -> that document, in share.ts's compact form
 *   pochi.activeDoc  -> the id currently open in the editor
 *
 * Every read tolerates missing/corrupt values (a hand-edited or half-written slot must not
 * brick the app), and every write reports failure rather than throwing: localStorage caps a
 * whole origin at ~5MB, and several image-bearing diagrams reach that far sooner than one
 * did. Callers surface that instead of silently dropping the edit.
 */

import { emptyDoc } from './model/types';
import type { Doc } from './model/types';
import { fromCompactDoc, toCompactDoc } from './share';
import type { CompactDoc } from './share';

const INDEX_KEY = 'pochi.docs';
const ACTIVE_KEY = 'pochi.activeDoc';
const DOC_PREFIX = 'pochi.doc.';
/** Folders the user has collapsed in the panel. UI state, kept out of the index so a
 * collapse never rewrites the document list. */
const COLLAPSED_KEY = 'pochi.docsCollapsed';
/** The pre-library single autosave slot, adopted as the first library document on first
 * run (see `ensureLibrary`) so an upgrade never looks like a lost diagram. */
const LEGACY_AUTOSAVE_KEY = 'pochi.autosave';

/** Rough localStorage budget per origin. Only used to show the panel's usage bar — the
 * real limit is browser-specific, and a write failing is what actually decides. */
export const STORAGE_BUDGET_BYTES = 5 * 1024 * 1024;

const DEFAULT_NAME = '無題';

/** One document in the library. The name is the user-visible title (also what a `/w`
 * download is named); the id is what the slot key is built from and never changes. */
export interface LibraryEntry {
  id: string;
  name: string;
  /** The folder it sits in, or null for the top level. Always one of `LibraryIndex.folders`. */
  folder: string | null;
}

/** The whole library listing: folders (including empty ones) and documents, each in
 * display order. Grouping happens when the panel renders, so moving a document between
 * folders doesn't disturb the order of anything else. */
export interface LibraryIndex {
  folders: string[];
  docs: LibraryEntry[];
}

const EMPTY_INDEX: LibraryIndex = { folders: [], docs: [] };

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage disabled (private mode / blocked cookies)
  }
}

function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false; // quota exceeded, or storage unavailable
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

/** The index as stored, or an empty one when absent/corrupt. Callers that need it to exist
 * use `ensureLibrary`, which creates the first document.
 *
 * Self-heals as it reads: duplicate folder names collapse, and a document pointing at a
 * folder the index no longer lists falls back to the top level rather than becoming
 * invisible in a group nothing renders. */
export function readIndex(): LibraryIndex {
  const raw = read(INDEX_KEY);
  if (!raw) return EMPTY_INDEX;
  try {
    const parsed: unknown = JSON.parse(raw);
    // A build from before folders stored the bare array of documents.
    const stored = (Array.isArray(parsed) ? { folders: [], docs: parsed } : parsed) as {
      folders?: unknown;
      docs?: unknown;
    };
    if (!Array.isArray(stored?.docs)) return EMPTY_INDEX;

    const folders: string[] = [];
    if (Array.isArray(stored.folders)) {
      for (const f of stored.folders) {
        if (typeof f === 'string' && f && !folders.includes(f)) folders.push(f);
      }
    }
    const docs = (stored.docs as Partial<LibraryEntry>[])
      .filter((e) => !!e && typeof e.id === 'string' && typeof e.name === 'string')
      .map((e) => ({
        id: e.id as string,
        name: e.name as string,
        folder: typeof e.folder === 'string' && folders.includes(e.folder) ? e.folder : null,
      }));
    return { folders, docs };
  } catch {
    return EMPTY_INDEX;
  }
}

function writeIndex(index: LibraryIndex): boolean {
  return write(INDEX_KEY, JSON.stringify(index));
}

/** Parses a document slot. Accepts the compact form written here and the plain
 * `{shapes,connectors}` an older build's autosave used, so a migrated slot still opens. */
function parseDoc(raw: string | null): Doc | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CompactDoc & Doc>;
    if (Array.isArray(parsed.s) && Array.isArray(parsed.c)) {
      return fromCompactDoc({ s: parsed.s, c: parsed.c });
    }
    if (Array.isArray(parsed.shapes) && Array.isArray(parsed.connectors)) {
      return { shapes: parsed.shapes, connectors: parsed.connectors };
    }
  } catch {
    /* corrupt slot — treated as an empty document rather than blocking the load */
  }
  return null;
}

export function readDoc(id: string): Doc | null {
  return parseDoc(read(DOC_PREFIX + id));
}

/** Stores `doc` in `id`'s slot. False means the write failed (storage full or unavailable)
 * and the document now only exists in memory — the caller warns rather than staying quiet,
 * since with several documents the user can no longer tell which one is at risk. */
export function writeDoc(id: string, doc: Doc): boolean {
  return write(DOC_PREFIX + id, JSON.stringify(toCompactDoc(doc)));
}

/** Makes `base` unique against an explicit set of names by appending " 2", " 3", … Kept
 * separate from `uniqueName` so a batch that renames several documents at once can add each
 * result to `taken` as it goes, instead of measuring them all against the same stale list. */
function uniqueAgainst(taken: ReadonlySet<string>, base: string): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Names taken in `folder`, ignoring `exceptId` (the document being renamed/moved itself). */
function namesIn(docs: readonly LibraryEntry[], folder: string | null, exceptId?: string): Set<string> {
  return new Set(docs.filter((e) => e.folder === folder && e.id !== exceptId).map((e) => e.name));
}

/** Makes `base` unique among the names in `folder`. Names only have to be unique within
 * their folder — that's the level the user reads them at. */
function uniqueName(docs: readonly LibraryEntry[], folder: string | null, base: string, exceptId?: string): string {
  return uniqueAgainst(namesIn(docs, folder, exceptId), base);
}

/** The index, creating the first document if the library is empty.
 *
 * The pre-library autosave slot becomes a document of its own, moved verbatim — no
 * re-encode, so nothing can be lost in the round trip — and dropped only once the new slot
 * is safely written. That copy is retried on every start for as long as the key is there,
 * rather than attempted once: the copy is the part that can fail (it briefly needs room for
 * two copies of the diagram, which a nearly-full quota won't give), and a single attempt
 * would strand the user's only diagram behind an entry whose slot was never written. */
export function ensureLibrary(): LibraryIndex {
  const stored = readIndex();
  let { folders, docs } = stored;

  const legacy = read(LEGACY_AUTOSAVE_KEY);
  if (legacy !== null) {
    const entry: LibraryEntry = { id: newId(), name: uniqueName(docs, null, DEFAULT_NAME), folder: null };
    if (write(DOC_PREFIX + entry.id, legacy)) {
      remove(LEGACY_AUTOSAVE_KEY);
      docs = [entry, ...docs];
      writeIndex({ folders, docs });
      // Only when it's the library's first document. A retry that finally succeeds beside
      // documents the user already has must not yank the canvas over to it.
      if (!stored.docs.length) write(ACTIVE_KEY, entry.id);
    }
  }
  if (docs.length) return { folders, docs };

  const entry: LibraryEntry = { id: newId(), name: DEFAULT_NAME, folder: null };
  const index: LibraryIndex = { folders, docs: [entry] };
  writeIndex(index);
  write(ACTIVE_KEY, entry.id);
  return index;
}

/** The id of the document to open. Falls back to the first document if the stored id names
 * one that no longer exists (deleted in another tab, or storage half-cleared). */
export function readActiveId(): string {
  const { docs } = ensureLibrary();
  const id = read(ACTIVE_KEY);
  return id && docs.some((e) => e.id === id) ? id : docs[0].id;
}

export function setActiveId(id: string): void {
  write(ACTIVE_KEY, id);
}

export function findEntry(id: string | null): LibraryEntry | null {
  if (!id) return null;
  return readIndex().docs.find((e) => e.id === id) ?? null;
}

/** Adds a document to the top of `folder`'s group and returns its entry. `doc` seeds the
 * slot — that's how an opened file or a share link enters the library without displacing
 * whatever was already open. An unknown folder name is created, so the same call covers
 * "put this somewhere new". */
export function createDoc(name?: string, doc?: Doc, folder?: string | null): LibraryEntry {
  const index = ensureLibrary();
  const target = folder?.trim() || null;
  const folders = target && !index.folders.includes(target) ? [...index.folders, target] : index.folders;
  const entry: LibraryEntry = {
    id: newId(),
    name: uniqueName(index.docs, target, name?.trim() || DEFAULT_NAME),
    folder: target,
  };
  writeDoc(entry.id, doc ?? emptyDoc());
  writeIndex({ folders, docs: [entry, ...index.docs] });
  return entry;
}

/** Renames a document. Returns the updated index, or null if another document in the same
 * folder already has that name (the caller says so — two identically-named rows side by
 * side are worse than a rejected rename). */
export function renameDoc(id: string, name: string): LibraryIndex | null {
  const index = ensureLibrary();
  const entry = index.docs.find((e) => e.id === id);
  const trimmed = name.trim();
  if (!entry || !trimmed) return null;
  if (index.docs.some((e) => e.id !== id && e.folder === entry.folder && e.name === trimmed)) return null;
  const next = { ...index, docs: index.docs.map((e) => (e.id === id ? { ...e, name: trimmed } : e)) };
  writeIndex(next);
  return next;
}

/** Renames a document to `name`, or as close as its folder allows (" 2", " 3", …). Unlike
 * `renameDoc` this never fails: it's for a name that arrived from elsewhere — the title a
 * collab room's other participants use — where there is nobody to tell that it was taken. */
export function adoptName(id: string, name: string): LibraryIndex {
  const index = ensureLibrary();
  const entry = index.docs.find((e) => e.id === id);
  const trimmed = name.trim();
  if (!entry || !trimmed) return index;
  const next: LibraryIndex = {
    ...index,
    docs: index.docs.map((e) =>
      e.id === id ? { ...e, name: uniqueName(index.docs, e.folder, trimmed, id) } : e,
    ),
  };
  writeIndex(next);
  return next;
}

/** Moves a document into `folder` (null = the top level), creating the folder if the name
 * is new. The list order is untouched: the panel groups on render, so a move never shuffles
 * anything else around. */
export function moveDoc(id: string, folder: string | null): LibraryIndex {
  const index = ensureLibrary();
  const entry = index.docs.find((e) => e.id === id);
  const target = folder?.trim() || null;
  if (!entry || entry.folder === target) return index;
  const folders = target && !index.folders.includes(target) ? [...index.folders, target] : index.folders;
  const next: LibraryIndex = {
    folders,
    // The name has to stay unique in the folder it lands in, not the one it left.
    docs: index.docs.map((e) =>
      e.id === id ? { ...e, folder: target, name: uniqueName(index.docs, target, e.name, id) } : e,
    ),
  };
  writeIndex(next);
  return next;
}

/** Copies a document, placing the copy directly below its source in the same folder.
 * Returns the new entry, or null if the source is gone or the copy didn't fit in storage. */
export function duplicateDoc(id: string): LibraryEntry | null {
  const index = ensureLibrary();
  const i = index.docs.findIndex((e) => e.id === id);
  if (i < 0) return null;
  const source = index.docs[i];
  const entry: LibraryEntry = {
    id: newId(),
    name: uniqueName(index.docs, source.folder, `${source.name} のコピー`),
    folder: source.folder,
  };
  const raw = read(DOC_PREFIX + id) ?? JSON.stringify(toCompactDoc(emptyDoc()));
  if (!write(DOC_PREFIX + entry.id, raw)) return null;
  writeIndex({ ...index, docs: [...index.docs.slice(0, i + 1), entry, ...index.docs.slice(i + 1)] });
  return entry;
}

/** Deletes a document and its slot. The library is never left empty — removing the last
 * document immediately creates a fresh blank one — so the editor always has somewhere to
 * autosave. Returns the resulting index; read `readActiveId()` afterwards, which may have
 * moved on if the deleted document was the open one. */
export function deleteDoc(id: string): LibraryIndex {
  const index = ensureLibrary();
  const docs = index.docs.filter((e) => e.id !== id);
  remove(DOC_PREFIX + id);
  if (!docs.length) {
    const entry: LibraryEntry = { id: newId(), name: DEFAULT_NAME, folder: null };
    writeDoc(entry.id, emptyDoc());
    writeIndex({ folders: index.folders, docs: [entry] });
    write(ACTIVE_KEY, entry.id);
    return { folders: index.folders, docs: [entry] };
  }
  const next = { folders: index.folders, docs };
  writeIndex(next);
  if (read(ACTIVE_KEY) === id) write(ACTIVE_KEY, docs[0].id);
  return next;
}

/* ---- folders ---- */

/** Creates an empty folder. Returns null if the name is blank or already taken. */
export function createFolder(name: string): LibraryIndex | null {
  const index = ensureLibrary();
  const trimmed = name.trim();
  if (!trimmed || index.folders.includes(trimmed)) return null;
  const next = { ...index, folders: [...index.folders, trimmed] };
  writeIndex(next);
  return next;
}

/** Renames a folder, carrying its documents with it. Null if the new name is blank or
 * taken, or the folder is gone. */
export function renameFolder(from: string, to: string): LibraryIndex | null {
  const index = ensureLibrary();
  const trimmed = to.trim();
  if (!index.folders.includes(from) || !trimmed) return null;
  if (trimmed !== from && index.folders.includes(trimmed)) return null;
  const next: LibraryIndex = {
    folders: index.folders.map((f) => (f === from ? trimmed : f)),
    docs: index.docs.map((e) => (e.folder === from ? { ...e, folder: trimmed } : e)),
  };
  writeIndex(next);
  return next;
}

/** Removes a folder and moves its documents back to the top level. Deleting a folder never
 * deletes diagrams — losing a group of drawings to a misread confirm is not a mistake worth
 * making possible; the documents themselves are deleted one at a time. */
export function deleteFolder(name: string): LibraryIndex {
  const index = ensureLibrary();
  // Accumulating: several documents arrive at the top level in one pass, and each has to be
  // unique against the ones that landed before it as well as the ones already there.
  const taken = namesIn(index.docs, null);
  const next: LibraryIndex = {
    folders: index.folders.filter((f) => f !== name),
    docs: index.docs.map((e) => {
      if (e.folder !== name) return e;
      const renamed = uniqueAgainst(taken, e.name);
      taken.add(renamed);
      return { ...e, folder: null, name: renamed };
    }),
  };
  writeIndex(next);
  return next;
}

/* ---- panel state ---- */

/** Which folders the user has collapsed. Persisted so the panel looks the same each time
 * it's reopened — it unmounts while closed, so component state alone would forget. */
export function readCollapsed(): string[] {
  try {
    const parsed: unknown = JSON.parse(read(COLLAPSED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

export function writeCollapsed(folders: readonly string[]): void {
  write(COLLAPSED_KEY, JSON.stringify(folders));
}

/** Total size of the stored documents, for the panel's usage readout. Counted in UTF-16
 * code units (what browsers actually charge against the quota), not bytes on the wire. */
export function libraryBytes(): number {
  return readIndex().docs.reduce((sum, e) => sum + (read(DOC_PREFIX + e.id)?.length ?? 0) * 2, 0);
}
