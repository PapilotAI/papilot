import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './task-commit.css';

// A task whose result is in the manuscript: one quiet line with the result and
// an optional next step as a link, then archive or delete as icon buttons.
// Its changes stay in the manuscript either way.
export function TaskSaved({ message, next, disabled, onArchive, onDelete }: { message: string; next?: { label: string; title: string; run: () => void }; disabled: boolean; onArchive?: () => void; onDelete?: () => void }) {
  return <div className="task-commit task-saved">
    <span className="commit-state task-save-result"><Icon name="check" size={14}/><span>{message}</span>
      {next && <><span className="task-saved-separator" aria-hidden="true">·</span><button type="button" className="task-saved-next" title={next.title} disabled={disabled} onClick={next.run}>{next.label}</button></>}</span>
    {(onArchive || onDelete) && <div className="task-commit-actions">
      {onArchive && <button type="button" className="task-saved-icon" aria-label={t('Archive task')} title={t('Archive the task. Its edits stay in your paper.')} disabled={disabled} onClick={onArchive}><Icon name="archive" size={14}/></button>}
      {onDelete && <button type="button" className="task-saved-icon task-delete" aria-label={t('Delete task')} title={t('Delete the task. Its edits stay in your paper.')} disabled={disabled} onClick={onDelete}><Icon name="trash" size={14}/></button>}
    </div>}
  </div>;
}
