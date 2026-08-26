import { useState } from 'react';
import type { LibraryEntry, LibraryIndex } from '../library';
import { readCollapsed, STORAGE_BUDGET_BYTES, writeCollapsed } from '../library';

/** Web-only document switcher: the diagrams kept in this browser (see library.ts), one of
 * which is open in the editor. It's the web counterpart of FilesSidebar — same panel slot,
 * same row layout and CSS — but backed by localStorage instead of a folder on disk, since
 * the web build has no folder to manage.
 *
 * Folders render as collapsible groups above the top-level documents; they're one level
 * deep, so this stays a list with headers rather than a tree. Moving a document is a prompt
 * rather than drag-and-drop, which also makes it the way a new folder gets used the moment
 * it's named — typing an unknown name there creates it.
 *
 * Purely presentational apart from the collapse state: App owns the mutations, because
 * switching away has to flush the open document first (see `switchDoc` there). The usage
 * readout is here because the browser's ~5MB origin quota is now shared by every document —
 * a diagram or two of photos can fill it, and the first sign otherwise is an autosave that
 * quietly stops working. */
export function DocsSidebar({
  index,
  activeId,
  usedBytes,
  onSwitch,
  onCreate,
  onCreateFolder,
  onRename,
  onMove,
  onDuplicate,
  onDelete,
  onRenameFolder,
  onDeleteFolder,
}: {
  index: LibraryIndex;
  activeId: string | null;
  usedBytes: number;
  onSwitch: (id: string) => void;
  /** `folder` is where the new document goes — the group its ＋ button sits in. */
  onCreate: (folder: string | null) => void;
  /** Returns false if the folder name was rejected (blank or already taken). */
  onCreateFolder: (name: string) => boolean;
  /** Returns false if the name was rejected (already used in the same folder). */
  onRename: (id: string, name: string) => boolean;
  onMove: (id: string, folder: string | null) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  /** Returns false if the new folder name was rejected (blank or already taken). */
  onRenameFolder: (from: string, to: string) => boolean;
  onDeleteFolder: (name: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed);

  const applyCollapsed = (next: string[]) => {
    setCollapsed(next);
    writeCollapsed(next);
  };

  const toggle = (folder: string) => {
    applyCollapsed(
      collapsed.includes(folder) ? collapsed.filter((f) => f !== folder) : [...collapsed, folder],
    );
  };

  const rename = (doc: LibraryEntry) => {
    const name = window.prompt('新しい名前', doc.name);
    if (!name || name === doc.name) return;
    if (!onRename(doc.id, name)) window.alert('同じ名前の図面が同じフォルダにあります');
  };

  const move = (doc: LibraryEntry) => {
    const known = index.folders.length ? index.folders.join(' / ') : '(まだありません)';
    const to = window.prompt(
      `移動先のフォルダ名(空欄でフォルダなし。新しい名前を入れると作成します)\n既存のフォルダ: ${known}`,
      doc.folder ?? '',
    );
    if (to === null) return;
    onMove(doc.id, to.trim() || null);
  };

  const remove = (doc: LibraryEntry) => {
    if (!window.confirm(`「${doc.name}」を削除しますか? 元に戻せません。`)) return;
    onDelete(doc.id);
  };

  const addFolder = () => {
    const name = window.prompt('新しいフォルダ名');
    if (!name) return;
    if (!onCreateFolder(name)) window.alert('その名前のフォルダは既にあります');
  };

  // The collapsed list is keyed by folder name, so it has to follow a rename and let go on a
  // delete - otherwise a renamed folder springs open, and a later folder that happens to
  // reuse the name starts collapsed, hiding whatever is moved into it.
  const renameFolder = (folder: string) => {
    const name = window.prompt('新しいフォルダ名', folder);
    if (!name || name === folder) return;
    if (!onRenameFolder(folder, name)) {
      window.alert('その名前のフォルダは既にあります');
      return;
    }
    if (collapsed.includes(folder)) {
      applyCollapsed(collapsed.map((f) => (f === folder ? name.trim() : f)));
    }
  };

  const removeFolder = (folder: string, count: number) => {
    const fate = count ? `中の図面${count}件はフォルダなしに移動します。` : '';
    if (!window.confirm(`フォルダ「${folder}」を削除しますか? ${fate}`)) return;
    onDeleteFolder(folder);
    if (collapsed.includes(folder)) applyCollapsed(collapsed.filter((f) => f !== folder));
  };

  const row = (doc: LibraryEntry, nested: boolean) => (
    <div
      key={doc.id}
      className={`files-item${nested ? ' docs-nested' : ''}${doc.id === activeId ? ' active' : ''}`}
      title={doc.name}
      onClick={() => onSwitch(doc.id)}
    >
      <span className="files-name">{doc.name}</span>
      <span className="files-actions">
        <button title="フォルダへ移動" onClick={stop(() => move(doc))}>📁</button>
        <button title="複製" onClick={stop(() => onDuplicate(doc.id))}>⧉</button>
        <button title="名前を変更" onClick={stop(() => rename(doc))}>✎</button>
        <button title="削除" onClick={stop(() => remove(doc))}>🗑</button>
      </span>
    </div>
  );

  const loose = index.docs.filter((d) => d.folder === null);
  const percent = Math.min(100, Math.round((usedBytes / STORAGE_BUDGET_BYTES) * 100));

  return (
    <div className="files-sidebar">
      <div className="docs-add">
        <button className="files-new" onClick={() => onCreate(null)}>
          ＋ 図面
        </button>
        <button className="files-new" onClick={addFolder}>
          ＋ フォルダ
        </button>
      </div>

      <div className="files-list">
        {index.folders.map((folder) => {
          const inside = index.docs.filter((d) => d.folder === folder);
          const open = !collapsed.includes(folder);
          return (
            <div key={folder}>
              <div className="docs-folder" title={folder} onClick={() => toggle(folder)}>
                <span className="docs-caret">{open ? '▾' : '▸'}</span>
                <span className="files-name">{folder}</span>
                <span className="docs-count">{inside.length}</span>
                <span className="files-actions">
                  <button title="この中に新しい図面" onClick={stop(() => onCreate(folder))}>＋</button>
                  <button title="名前を変更" onClick={stop(() => renameFolder(folder))}>✎</button>
                  <button
                    title="フォルダを削除(中の図面は残る)"
                    onClick={stop(() => removeFolder(folder, inside.length))}
                  >
                    🗑
                  </button>
                </span>
              </div>
              {open && inside.map((doc) => row(doc, true))}
            </div>
          );
        })}
        {loose.map((doc) => row(doc, false))}
      </div>

      <div className="docs-usage" title={`ブラウザの保存容量のうち約${percent}%を使用しています`}>
        <div className="docs-usage-bar">
          <div className="docs-usage-fill" style={{ width: `${percent}%` }} />
        </div>
        <span>
          {formatSize(usedBytes)} / 約{formatSize(STORAGE_BUDGET_BYTES)}
        </span>
      </div>
    </div>
  );
}

/** Wrap a row-button handler so its click doesn't also bubble up to the row's
 * switch-on-click (or, on a folder header, its collapse toggle). */
function stop(fn: () => void) {
  return (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
