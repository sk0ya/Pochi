import { PochiIcon } from './PochiIcons';

export type PanelId = 'files' | 'frameworks' | 'templates' | 'icons' | 'properties';

/** Labelled navigation rail. Each item toggles its panel — clicking the already-active
 * one closes it, clicking another switches to it (see App.tsx's `activePanel`).
 *
 * The first panel (📁) holds whichever document manager this build has: real folders on
 * disk in the desktop shell, the localStorage library on the web. It's hidden when the host
 * owns the document and there is nothing to manage — see `canManageFiles` / `useDocLibrary`
 * in App. `filesLabel` names it accordingly, since "ファイル" would be a lie on the web. */
export function ActivityBar({
  active,
  onSelect,
  showFiles,
  filesLabel,
}: {
  active: PanelId | null;
  onSelect: (panel: PanelId) => void;
  showFiles: boolean;
  filesLabel: string;
}) {
  return (
    <div className="activity-bar">
      {showFiles && (
        <button
          className={`activity-icon${active === 'files' ? ' active' : ''}`}
          onClick={() => onSelect('files')}
          title={filesLabel}
        >
          <PochiIcon name="files" />
          <span className="activity-label">{filesLabel}</span>
        </button>
      )}
      <button
        className={`activity-icon${active === 'frameworks' ? ' active' : ''}`}
        onClick={() => onSelect('frameworks')}
        title="仕事で使う枠 (Pros/Cons・KPT・議事録など) を挿入"
      >
        <PochiIcon name="frameworks" />
        <span className="activity-label">フレーム</span>
      </button>
      <button
        className={`activity-icon${active === 'icons' ? ' active' : ''}`}
        onClick={() => onSelect('icons')}
        title="アイコン挿入"
      >
        <PochiIcon name="icons" />
        <span className="activity-label">アイコン</span>
      </button>
      <button
        className={`activity-icon${active === 'templates' ? ' active' : ''}`}
        onClick={() => onSelect('templates')}
        title="テンプレート挿入"
      >
        <PochiIcon name="templates" />
        <span className="activity-label">テンプレート</span>
      </button>
      <button
        className={`activity-icon${active === 'properties' ? ' active' : ''}`}
        onClick={() => onSelect('properties')}
        title="プロパティ"
      >
        <PochiIcon name="properties" />
        <span className="activity-label">プロパティ</span>
      </button>
    </div>
  );
}
