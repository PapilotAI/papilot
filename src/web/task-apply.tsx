import { useEffect, useSyncExternalStore } from 'react';
import { t } from './i18n.ts';
import type { TaskApplyState } from './task-apply-state.ts';
import './task-commit.css';

// A finished review's accepted edits go into the paper only when the author
// applies them. Committing happens afterwards, in Uncommitted, together with
// the author's other edits.
export function TaskApply({ draft, merging, keepCurrent, disabled, pending, apply, shown }: {
  draft: TaskApplyState; merging: boolean; keepCurrent?: boolean; disabled: boolean;
  /** A delivery already on its way, from an earlier request. */
  pending?: 'workspace' | 'commit';
  apply: () => Promise<unknown>;
  /** Called once when this step appears, to prepare what applying will need. */
  shown?: () => void;
}) {
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot), busy = disabled || state.busy || Boolean(pending);
  useEffect(() => { shown?.(); }, []);
  const label = state.busy || pending ? t('Applying…') : keepCurrent ? t('Keep latest wording and apply') : merging ? t('Confirm and apply') : t('Apply');
  return <div className="task-commit task-apply" aria-label={t('Apply accepted changes')}>
    <div className="task-apply-row">
      <p className="task-commit-hint">{keepCurrent ? t('Keep the latest wording in overlapping passages and apply the other accepted changes.') : t('Apply the accepted changes to your paper. You can commit them afterwards.')}</p>
      <div className="task-commit-actions">
        <button type="button" className="task-commit-primary" disabled={busy} onClick={() => void draft.apply(apply)}>{label}</button>
      </div>
    </div>
    {state.error && <p className="task-commit-error" role="alert">{state.error}</p>}
  </div>;
}
