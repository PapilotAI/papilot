import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitDiff } from '../shared.ts';
import { GitDiffView } from './git-diff-view.tsx';
import { Icon } from './icons.tsx';
import { keepDialogFocus } from './focus.ts';
import { t, tn } from './i18n.ts';

/** Other uncommitted edits in the same passages, which the commit would take as well. */
export type CommitOverlap = { files: string[]; diff: string };
// One entry per file of a `git diff` across several files.
function diffFiles(patch: string) {
  const files: { path: string; diff: string }[] = [];
  for (const part of patch.split(/^(?=diff --git )/m)) {
    const path = /^diff --git a\/(.+?) b\//.exec(part)?.[1];
    if (path) files.push({ path, diff: part });
  }
  return files;
}
// Commits everything uncommitted in the paper, from Uncommitted, or one task's
// accepted edits, from the task. Choosing which files a commit takes is left
// to the Git panel. A commit that would also take other uncommitted edits in
// the same passages asks first, showing exactly what it will contain.
export function CommitDialog({ branch, files, description, initialMessage, remote, agent, generate, commit, applyOnly, onClose }: {
  branch: string | null; files: string[]; description?: string; initialMessage?: string; remote: boolean; agent?: string;
  generate?: (fresh: boolean) => Promise<string>;
  /** Resolves with the overlap when the commit needs to be confirmed. */
  commit: (message: string, push: boolean, confirmed: boolean) => Promise<void | CommitOverlap>;
  /** Offered beside an overlap: saves the edits without committing, to review and commit later. */
  applyOnly?: () => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState(initialMessage || ''), [busy, setBusy] = useState<'' | 'writing' | 'commit' | 'push'>(''), [error, setError] = useState('');
  const [overlap, setOverlap] = useState<CommitOverlap | null>(null), [shownFile, setShownFile] = useState('');
  const contents = useMemo(() => overlap ? diffFiles(overlap.diff) : [], [overlap]);
  const shown = contents.find(file => file.path === shownFile) || contents.find(file => overlap?.files.includes(file.path)) || contents[0];
  const loadShown = useMemo(() => async (): Promise<GitDiff> => ({ path: shown?.path || '', diff: shown?.diff || '', truncated: false }), [shown]);
  const typed = useRef(Boolean(initialMessage));
  const [writingAgent, setWritingAgent] = useState(agent);
  const displayedAgent = busy === 'writing' ? writingAgent : agent;
  // The first message may already be written; the generate button asks for a new one.
  async function write(fresh: boolean) {
    if (!generate) return;
    setBusy('writing'); setWritingAgent(agent); setError('');
    try { const text = await generate(fresh); if (!typed.current) setMessage(text); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(current => current === 'writing' ? '' : current); }
  }
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const element = dialog.current!;
    element.showModal(); element.querySelector('textarea')?.focus();
    if (!initialMessage) void write(false);
    return () => { element.close(); if (opener?.isConnected && opener.getClientRects().length) opener.focus(); };
  }, []);
  async function submit(push: boolean) {
    if (busy || !message.trim()) return;
    setBusy(push ? 'push' : 'commit'); setError('');
    try {
      const found = await commit(message.trim(), push, Boolean(overlap));
      if (found) { setOverlap(found); setShownFile(''); setBusy(''); }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(''); }
  }
  const close = () => { if (busy !== 'commit' && busy !== 'push') onClose(); };
  return <dialog ref={dialog} className="modal-backdrop" aria-labelledby="commit-title" onKeyDown={keepDialogFocus} onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section className={'modal commit-dialog' + (overlap ? ' has-overlap' : '')}>
      <button className="modal-close icon-button" aria-label={t('Close')} onClick={close}><Icon name="close"/></button>
      <h2 id="commit-title">{branch ? t('Commit to {branch}', { branch }) : t('Commit')}</h2>
      <p className="modal-description">{description ?? tn(files.length, 'Everything uncommitted, in {n} file:', 'Everything uncommitted, in {n} files:')}</p>
      <ul className="commit-files">{files.map(file => <li key={file}><code>{file}</code></li>)}</ul>
      <form onSubmit={event => { event.preventDefault(); void submit(false); }}>
        <div className="git-message-box">
          <textarea aria-label={t('Commit message')} rows={3} value={message} readOnly={busy === 'commit' || busy === 'push'} placeholder={busy === 'writing' && displayedAgent ? t('{agent} is writing a commit message…', { agent: displayedAgent }) : t('Commit message')}
            onChange={event => { typed.current = true; setMessage(event.target.value); }} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(false); } }}/>
          {generate && <button type="button" className="icon-button git-generate" aria-label={t('Generate commit message')} title={displayedAgent ? t('Write a commit message for the chosen files with {agent}', { agent: displayedAgent }) : undefined} disabled={Boolean(busy)} onClick={() => { typed.current = false; void write(true); }}>{busy === 'writing' ? <span className="spinner"/> : <Icon name="spark" size={15}/>}</button>}
        </div>
        {overlap && <div className="commit-overlap" role="alert">
          <h3><Icon name="alert" size={16}/>{t('This commit also takes other edits')}</h3>
          <p>{t('Other uncommitted edits, such as another task’s, change the same passages in {files}. A commit of only this task would split them, so it takes those passages as they are now.', { files: overlap.files.join(', ') })}</p>
          <p>{t('Check what the commit contains below, or apply without committing and review everything in Uncommitted.')}</p>
          {contents.length > 1 && <div className="commit-overlap-files" role="tablist" aria-label={t('Files in this commit')}>{contents.map(file => <button key={file.path} type="button" role="tab" aria-selected={file === shown} onClick={() => setShownFile(file.path)}>{file.path}{overlap.files.includes(file.path) && <span className="commit-overlap-mark" title={t('Includes other edits')}/>}</button>)}</div>}
          {shown && <div className="commit-overlap-diff"><GitDiffView key={shown.path} path={shown.path} scopeLabel={t('In this commit')} revision={shown.path} load={loadShown}/></div>}
        </div>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <div className="button-row">
          <button type="button" className="button secondary" disabled={busy === 'commit' || busy === 'push'} onClick={close}>{t('Cancel')}</button>
          {overlap && applyOnly && <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => { setBusy('commit'); setError(''); applyOnly().catch(e => { setError(e instanceof Error ? e.message : String(e)); setBusy(''); }); }}>{t('Apply without committing')}</button>}
          {remote && !overlap && <button type="button" className="button secondary" disabled={Boolean(busy) || !message.trim()} onClick={() => void submit(true)}>{busy === 'push' ? t('Committing and pushing…') : t('Commit and push')}</button>}
          <button className="button primary" disabled={Boolean(busy) || !message.trim()}>{busy === 'commit' ? t('Committing…') : overlap ? t('Commit together') : t('Commit')}</button>
        </div>
      </form>
    </section>
  </dialog>;
}
