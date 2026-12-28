import { useEffect, useSyncExternalStore } from 'react';
import { t } from './i18n.ts';
import type { TaskApplyState } from './task-apply-state.ts';
import './task-commit.css';

// A finished review's accepted edits go into the paper only when the author
// applies them. Apply and commit also commits them, and only them; otherwise
// committing happens later, in Uncommitted, with the author's other edits.
export function TaskApply({ draft, merging, keepCurrent, disabled, pending, apply, commit, shown }: {
  draft: TaskApplyState; merging: boolean; keepCurrent?: boolean; disabled: boolean;
  /** An unfinished delivery recorded by the review engine, also after reload. */
  pending?: 'workspace' | 'commit';
  apply: () => Promise<unknown>;
  /** Opens the commit dialog for this task's accepted edits. */
  commit?: () => void;
  /** Called once when this step appears, to prepare what applying will need. */
  shown?: () => void;
}) {
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot), busy = disabled || state.busy;
  useEffect(() => { shown?.(); }, []);
  const label = pending === 'commit' ? (state.busy ? t('Committing…') : t('Retry commit'))
    : state.busy ? t('Applying…') : pending ? t('Retry apply') : keepCurrent ? t('Keep latest wording and apply') : merging ? t('Confirm and apply') : t('Apply');
  const commitLabel = keepCurrent ? t('Keep latest wording and commit…') : merging ? t('Confirm and commit…') : t('Apply and commit…');
  return <div className="task-commit task-apply" aria-label={t('Apply accepted changes')}>
    <div className="task-apply-row">
      {!pending && (keepCurrent || commit) && <p className="task-commit-hint">{keepCurrent ? t('Keep the latest wording in overlapping passages and apply the other accepted changes.') : t('Apply the accepted changes to your paper, or apply and commit only them.')}</p>}
      <div className="task-commit-actions">
        {commit && <button type="button" className="task-commit-secondary" disabled={busy} onClick={commit}>{commitLabel}</button>}
        <button type="button" className="task-commit-primary" disabled={busy} onClick={() => void draft.apply(apply)}>{label}</button>
      </div>
    </div>
    {state.error && <p className="task-commit-error" role="alert">{state.error}</p>}
  </div>;
}
