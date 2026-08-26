import { beforeEach, describe, expect, it } from 'vitest';
import {
  adoptName,
  createDoc,
  createFolder,
  deleteDoc,
  deleteFolder,
  duplicateDoc,
  ensureLibrary,
  findEntry,
  libraryBytes,
  moveDoc,
  readActiveId,
  readDoc,
  readIndex,
  renameDoc,
  renameFolder,
  setActiveId,
  writeDoc,
} from './library';
import type { Doc } from './model/types';

/** Minimal localStorage stand-in: the test environment is node, and these tests need to
 * drive the failure modes library.ts is written around (a full quota, a corrupt value). */
class FakeStorage {
  private map = new Map<string, string>();
  /** Keys matching this throw on write, the way an exceeded quota does. */
  failOn: RegExp | null = null;

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    if (this.failOn?.test(key)) throw new Error('QuotaExceededError');
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  has(key: string): boolean {
    return this.map.has(key);
  }
}

let storage: FakeStorage;

beforeEach(() => {
  storage = new FakeStorage();
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage = storage;
});

const doc = (label: string): Doc => ({
  shapes: [{ id: 's1', kind: 'rect', x: 0, y: 0, w: 100, h: 60, label }],
  connectors: [],
});

/** Names of the documents in a folder (null = the top level), in index order. */
const namesIn = (folder: string | null) =>
  readIndex()
    .docs.filter((e) => e.folder === folder)
    .map((e) => e.name);

describe('ensureLibrary', () => {
  it('creates one document when there is nothing stored', () => {
    const { docs } = ensureLibrary();
    expect(docs).toHaveLength(1);
    expect(docs[0].folder).toBeNull();
    expect(readActiveId()).toBe(docs[0].id);
  });

  it('is idempotent - a second call returns the same document', () => {
    const first = ensureLibrary();
    expect(ensureLibrary()).toEqual(first);
  });

  it('adopts the pre-library autosave slot as the first document', () => {
    // Written by a build that predates the library: the plain (non-compact) form.
    storage.setItem('pochi.autosave', JSON.stringify(doc('legacy')));
    const entry = ensureLibrary().docs[0];
    expect(readDoc(entry.id)?.shapes[0].label).toBe('legacy');
    expect(storage.has('pochi.autosave')).toBe(false); // migrated, not duplicated
  });

  it('keeps the old autosave when the migrating write fails', () => {
    // Dropping it on a failed write would lose the only copy of the user's diagram.
    storage.setItem('pochi.autosave', JSON.stringify(doc('legacy')));
    storage.failOn = /^pochi\.doc\./;
    ensureLibrary();
    expect(storage.has('pochi.autosave')).toBe(true);
  });

  it('retries a failed migration on the next start', () => {
    // The copy briefly needs room for two copies of the diagram, so a nearly-full quota can
    // fail it. Giving up after one attempt would strand the diagram: migration only ever ran
    // on an empty library, and that first run leaves one behind.
    storage.setItem('pochi.autosave', JSON.stringify(doc('legacy')));
    storage.failOn = /^pochi\.doc\./;
    ensureLibrary();

    storage.failOn = null; // the user freed some space
    const { docs } = ensureLibrary();
    expect(docs.map((e) => readDoc(e.id)?.shapes[0].label)).toContain('legacy');
    expect(storage.has('pochi.autosave')).toBe(false);
  });

  it('does not move the canvas when a retry lands beside existing documents', () => {
    storage.setItem('pochi.autosave', JSON.stringify(doc('legacy')));
    storage.failOn = /^pochi\.doc\./;
    ensureLibrary(); // migration fails; a blank document is created and opened
    const open = readActiveId();

    storage.failOn = null;
    const migrated = ensureLibrary().docs.find((e) => readDoc(e.id)?.shapes[0].label === 'legacy');
    expect(migrated).toBeDefined();
    expect(readActiveId()).toBe(open); // it appears in the list, it doesn't take over
  });

  it('names a late-migrated document around one that already took the default name', () => {
    storage.setItem('pochi.autosave', JSON.stringify(doc('legacy')));
    storage.failOn = /^pochi\.doc\./;
    ensureLibrary();
    storage.failOn = null;
    expect(ensureLibrary().docs.map((e) => e.name)).toEqual(['無題 2', '無題']);
  });

  it('rebuilds from a corrupt index instead of throwing', () => {
    storage.setItem('pochi.docs', '{not json');
    expect(ensureLibrary().docs).toHaveLength(1);
  });
});

describe('readIndex', () => {
  it('reads the bare array a build from before folders wrote', () => {
    storage.setItem('pochi.docs', JSON.stringify([{ id: 'a', name: '図A' }]));
    expect(readIndex()).toEqual({ folders: [], docs: [{ id: 'a', name: '図A', folder: null }] });
  });

  it('drops a document into the top level when its folder is not listed', () => {
    // Otherwise the row renders in a group nothing draws, i.e. vanishes.
    storage.setItem(
      'pochi.docs',
      JSON.stringify({ folders: [], docs: [{ id: 'a', name: '図A', folder: '消えたフォルダ' }] }),
    );
    expect(readIndex().docs[0].folder).toBeNull();
  });

  it('collapses duplicate folder names', () => {
    storage.setItem('pochi.docs', JSON.stringify({ folders: ['設計', '設計'], docs: [] }));
    expect(readIndex().folders).toEqual(['設計']);
  });
});

describe('createDoc', () => {
  it('puts the new document at the top of the list and stores its content', () => {
    const first = ensureLibrary().docs[0];
    const entry = createDoc('図A', doc('a'));
    expect(readIndex().docs.map((e) => e.id)).toEqual([entry.id, first.id]);
    expect(readDoc(entry.id)?.shapes[0].label).toBe('a');
  });

  it('uniquifies a name that is already taken in the same folder', () => {
    createDoc('図A');
    expect(createDoc('図A').name).toBe('図A 2');
    expect(createDoc('図A').name).toBe('図A 3');
  });

  it('allows the same name in a different folder', () => {
    createDoc('図A');
    const inFolder = createDoc('図A', undefined, '設計');
    expect(inFolder.name).toBe('図A');
    expect(inFolder.folder).toBe('設計');
  });

  it('creates a folder named for the first time', () => {
    createDoc('図A', undefined, '設計');
    expect(readIndex().folders).toEqual(['設計']);
  });

  it('falls back to the default name for a blank one', () => {
    ensureLibrary(); // already holds the default-named document
    expect(createDoc('   ').name).toBe('無題 2');
  });
});

describe('readActiveId', () => {
  it('falls back to the first document when the stored id is gone', () => {
    const first = ensureLibrary().docs[0];
    setActiveId('vanished');
    expect(readActiveId()).toBe(first.id);
  });
});

describe('writeDoc / readDoc', () => {
  it('round-trips a document through its slot', () => {
    const entry = createDoc('図');
    writeDoc(entry.id, doc('drawn'));
    expect(readDoc(entry.id)?.shapes[0].label).toBe('drawn');
  });

  it('reports a failed write rather than throwing', () => {
    const entry = createDoc('図');
    storage.failOn = /^pochi\.doc\./;
    expect(writeDoc(entry.id, doc('drawn'))).toBe(false);
  });

  it('treats a corrupt slot as empty', () => {
    const entry = createDoc('図');
    storage.setItem(`pochi.doc.${entry.id}`, 'garbage');
    expect(readDoc(entry.id)).toBeNull();
  });
});

describe('renameDoc', () => {
  it('renames a document', () => {
    const entry = createDoc('前');
    expect(renameDoc(entry.id, '後')).not.toBeNull();
    expect(findEntry(entry.id)?.name).toBe('後');
  });

  it('rejects a name another document in the same folder has', () => {
    createDoc('取られている名前');
    const entry = createDoc('自分');
    expect(renameDoc(entry.id, '取られている名前')).toBeNull();
    expect(findEntry(entry.id)?.name).toBe('自分');
  });

  it('allows a name that is only taken in another folder', () => {
    createDoc('共通', undefined, '設計');
    const entry = createDoc('自分');
    expect(renameDoc(entry.id, '共通')).not.toBeNull();
  });

  it('accepts a rename to its own current name', () => {
    const entry = createDoc('同じ');
    expect(renameDoc(entry.id, '同じ')).not.toBeNull();
  });

  it('rejects a blank name', () => {
    const entry = createDoc('図');
    expect(renameDoc(entry.id, '  ')).toBeNull();
  });
});

describe('adoptName', () => {
  it('takes the name it is given', () => {
    const entry = createDoc('共同編集');
    adoptName(entry.id, '認証フロー');
    expect(findEntry(entry.id)?.name).toBe('認証フロー');
  });

  it('settles for a variant instead of failing when the name is taken', () => {
    // Unlike renameDoc: the name came from a collab room, so there is nobody to tell.
    createDoc('認証フロー');
    const entry = createDoc('共同編集');
    adoptName(entry.id, '認証フロー');
    expect(findEntry(entry.id)?.name).toBe('認証フロー 2');
  });

  it('only has to be unique within its own folder', () => {
    createDoc('認証フロー', undefined, '設計');
    const entry = createDoc('共同編集');
    adoptName(entry.id, '認証フロー');
    expect(findEntry(entry.id)?.name).toBe('認証フロー');
  });

  it('ignores a blank name and an unknown document', () => {
    const entry = createDoc('共同編集');
    adoptName(entry.id, '   ');
    adoptName('vanished', '認証フロー');
    expect(findEntry(entry.id)?.name).toBe('共同編集');
  });
});

describe('moveDoc', () => {
  it('moves a document into an existing folder', () => {
    createFolder('設計');
    const entry = createDoc('図A');
    moveDoc(entry.id, '設計');
    expect(findEntry(entry.id)?.folder).toBe('設計');
  });

  it('creates the folder when the name is new', () => {
    const entry = createDoc('図A');
    expect(moveDoc(entry.id, '新設').folders).toContain('新設');
  });

  it('moves a document back to the top level', () => {
    const entry = createDoc('図A', undefined, '設計');
    moveDoc(entry.id, null);
    expect(findEntry(entry.id)?.folder).toBeNull();
  });

  it('renames on arrival if the destination already has that name', () => {
    createDoc('図A', undefined, '設計');
    const moving = createDoc('図A');
    moveDoc(moving.id, '設計');
    expect(findEntry(moving.id)?.name).toBe('図A 2');
  });

  it('leaves the list order alone', () => {
    const a = createDoc('A');
    const b = createDoc('B');
    createFolder('設計');
    moveDoc(a.id, '設計');
    expect(readIndex().docs.map((e) => e.name)).toEqual(['B', 'A', '無題']);
    expect(b.id).toBeTruthy();
  });
});

describe('duplicateDoc', () => {
  it('copies the content and lands directly below the source', () => {
    const older = ensureLibrary().docs[0];
    const source = createDoc('図A', doc('a'));
    const copy = duplicateDoc(source.id);
    expect(copy?.name).toBe('図A のコピー');
    expect(readDoc(copy!.id)?.shapes[0].label).toBe('a');
    expect(readIndex().docs.map((e) => e.id)).toEqual([source.id, copy!.id, older.id]);
  });

  it('keeps the copy in the source folder', () => {
    const source = createDoc('図A', undefined, '設計');
    expect(duplicateDoc(source.id)?.folder).toBe('設計');
  });

  it('returns null when the copy does not fit in storage', () => {
    const source = createDoc('図A', doc('a'));
    storage.failOn = /^pochi\.doc\./;
    expect(duplicateDoc(source.id)).toBeNull();
    expect(readIndex().docs).toHaveLength(2); // unchanged: no entry without its slot
  });
});

describe('deleteDoc', () => {
  it('removes the document and its slot', () => {
    const keep = createDoc('残す', doc('keep'));
    const drop = createDoc('消す', doc('drop'));
    expect(deleteDoc(drop.id).docs.map((e) => e.id)).not.toContain(drop.id);
    expect(storage.has(`pochi.doc.${drop.id}`)).toBe(false);
    expect(readDoc(keep.id)?.shapes[0].label).toBe('keep');
  });

  it('moves the active id off a deleted document', () => {
    const other = ensureLibrary().docs[0];
    const active = createDoc('開いている');
    setActiveId(active.id);
    deleteDoc(active.id);
    expect(readActiveId()).toBe(other.id);
  });

  it('never leaves the library empty', () => {
    const only = ensureLibrary().docs[0];
    const { docs } = deleteDoc(only.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].id).not.toBe(only.id);
    expect(readActiveId()).toBe(docs[0].id);
  });

  it('keeps the folders when the last document goes', () => {
    createFolder('設計');
    const only = ensureLibrary().docs[0];
    expect(deleteDoc(only.id).folders).toEqual(['設計']);
  });
});

describe('createFolder', () => {
  it('creates an empty folder', () => {
    expect(createFolder('設計')?.folders).toEqual(['設計']);
    expect(namesIn('設計')).toEqual([]);
  });

  it('rejects a blank or duplicate name', () => {
    createFolder('設計');
    expect(createFolder('設計')).toBeNull();
    expect(createFolder('  ')).toBeNull();
  });
});

describe('renameFolder', () => {
  it('carries its documents with it', () => {
    const entry = createDoc('図A', undefined, '設計');
    expect(renameFolder('設計', '設計v2')?.folders).toEqual(['設計v2']);
    expect(findEntry(entry.id)?.folder).toBe('設計v2');
  });

  it('rejects a name another folder has', () => {
    createFolder('設計');
    createFolder('運用');
    expect(renameFolder('設計', '運用')).toBeNull();
  });

  it('rejects an unknown folder', () => {
    expect(renameFolder('ない', '別')).toBeNull();
  });
});

describe('deleteFolder', () => {
  it('removes the folder and keeps its documents at the top level', () => {
    const entry = createDoc('図A', undefined, '設計');
    const next = deleteFolder('設計');
    expect(next.folders).toEqual([]);
    expect(findEntry(entry.id)?.folder).toBeNull();
    expect(readDoc(entry.id)).not.toBeNull(); // the diagram itself survives
  });

  it('renames a document that collides at the top level', () => {
    createDoc('図A'); // top level
    const inside = createDoc('図A', undefined, '設計');
    deleteFolder('設計');
    expect(findEntry(inside.id)?.name).toBe('図A 2');
  });

  it('keeps every arriving document distinct from the others arriving with it', () => {
    // Each new name has to count against the ones assigned earlier in the same pass, not
    // just against what was already at the top level - otherwise two rows end up identical.
    createDoc('図A');
    createDoc('図A 2', undefined, '旧');
    createDoc('図A', undefined, '旧');
    deleteFolder('旧');
    // The suffix stacks rather than renumbering ('図A 2 2', not '図A 3') - a name that
    // genuinely ends in a number is a name, not a counter. Distinctness is the contract.
    const names = namesIn(null);
    expect(names.sort()).toEqual(['図A', '図A 2', '図A 2 2', '無題']);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('libraryBytes', () => {
  it('grows with what the library holds', () => {
    const empty = libraryBytes();
    createDoc('図', doc('x'.repeat(500)));
    expect(libraryBytes()).toBeGreaterThan(empty + 500);
  });
});
