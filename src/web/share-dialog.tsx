import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { ConnectState, PaperShare, PaperShares, ShareDeferredNote } from '../shared.ts';
import { SHARE_LIMITS } from '../share-contract.ts';
import type { ApiMethod } from './api.ts';
import { useConnectAuth } from './connect/provider.tsx';
import { errorText, locale, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import './share-dialog.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal, wait?: number, priority?: RequestPriority, method?: ApiMethod) => Promise<T>;
type Confirm = { shareId: string; action: 'rotate' | 'revoke' };

const EXPIRY_DAYS = [7, 30, 90] as const;
const message = (error: unknown) => errorText(error instanceof Error ? error.message : String(error));
const dateText = (value: string | number) => new Date(value).toLocaleDateString(locale(), { month: 'short', day: 'numeric', year: 'numeric' });
const timeText = (value: number) => new Date(value).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * Share for review: a link reviewers open in their browser to comment on the
 * PDF. Their comments come back as notes on this paper.
 */
export function ShareDialog({ projectId, document, buildKey, buildReady, defaultTitle, connect, api, onClose, onNotesChanged }: {
  projectId: string;
  document: string;
  /** The PDF shown in the workspace. */
  buildKey: string;
  buildReady: boolean;
  defaultTitle: string;
  connect?: ConnectState;
  api: Api;
  onClose: () => void;
  /** Called after a sync or a decision that may have changed notes. */
  onNotesChanged: () => void;
}) {
  const id = useId(), dialog = useRef<HTMLDialogElement>(null);
  const auth = useConnectAuth();
  const [data, setData] = useState<PaperShares | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // A decision's error shows beside the reviewer changes, not on the link.
  const [decisionError, setDecisionError] = useState('');
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [title, setTitle] = useState(defaultTitle);
  const [days, setDays] = useState<number>(SHARE_LIMITS.expiresInDays.default);
  // The desktop signs in with a code shown here (auth.renderSignIn); a browser opens Connect's own page.
  const [signingIn, setSigningIn] = useState(false);
  const base = `/projects/${encodeURIComponent(projectId)}/shares`;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const load = useCallback(async () => {
    try {
      setData(await api<PaperShares>(base));
      setLoadError('');
    } catch (error) {
      setLoadError(message(error));
    }
  }, [api, base]);

  // Opening the dialog pulls once, so the reviewers and counts are current.
  useEffect(() => {
    let live = true;
    void (async () => {
      await load();
      try {
        const result = await api<{ changes: number }>(`${base}/sync`, {});
        if (!live) return;
        if (result.changes) onNotesChanged();
        await load();
      } catch { /* The share shows its own sync error. */ }
    })();
    return () => { live = false; };
  }, []);

  async function run(label: string, work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(label);
    setError('');
    setDecisionError('');
    try {
      await work();
      setConfirm(null);
    } catch (error) {
      (label === 'deferred' ? setDecisionError : setError)(message(error));
    } finally {
      await load();
      setBusy('');
    }
  }

  // A decision names the change and the note as shown; the server refuses it if either moved on.
  function decide(change: ShareDeferredNote, action: 'apply' | 'keep') {
    void run('deferred', async () => {
      await api(`${base}/deferred/${change.annotationId}`, { action, revision: change.revision, operation: change.operation, noteRevision: change.noteRevision });
      if (action === 'apply') onNotesChanged();
    });
  }

  async function credentials() {
    if (data?.development) return {};
    let clerkToken: string | undefined;
    try { clerkToken = await auth.getRelayToken(connect?.clerkJwtTemplate || 'papilot-relay', auth.user?.id); } catch { /* The desktop's own session may still sign the request. */ }
    return { ...(clerkToken ? { clerkToken } : {}), ...(auth.user?.id ? { expectedUserId: auth.user.id } : {}), includeOAuth: true };
  }

  function create(event: FormEvent) {
    event.preventDefault();
    void run('create', async () => {
      await api(base, { document, buildKey, title: title.trim() || defaultTitle, expiresInDays: days, ...(auth.user?.name ? { authorName: auth.user.name } : {}), ...await credentials() });
    });
  }

  // Links share one document of the paper: this dialog manages the shown document's.
  const shares = (data?.shares ?? []).filter(share => share.document === document);
  const active = shares.filter(share => share.status === 'active');
  const ended = shares.filter(share => share.status !== 'active');
  const elsewhere = (data?.shares ?? []).filter(share => share.document !== document && share.status === 'active');
  const account = Boolean(data && !data.development);
  const closing = busy !== '' && busy !== 'sync';

  return <dialog ref={dialog} className="modal-backdrop share-dialog-backdrop" aria-labelledby={id + '-title'} aria-describedby={active.length ? undefined : id + '-about'}
    closedby={closing ? 'none' : 'any'}
    onCancel={event => { event.preventDefault(); if (!closing) onClose(); }}>
    <section className="modal share-dialog" aria-busy={!data && !loadError}>
      <h2 id={id + '-title'}>{t('Share for review')}</h2>
      <button type="button" className="modal-close icon-button" aria-label={t('Close')} disabled={closing} onClick={onClose}><Icon name="close"/></button>
      {!active.length && <p id={id + '-about'} className="modal-description">{t('Reviewers open the link in a browser and comment on the PDF, without installing anything. Their comments arrive here as notes.')}</p>}

      {!data && !loadError && <progress className="share-loading" aria-label={t('Loading shares…')}/>}
      {loadError && <div className="share-problem" role="alert">
        <p className="inline-error">{loadError}</p>
        <button type="button" className="button secondary" onClick={() => void load()}>{t('Retry')}</button>
      </div>}

      {data && !data.available && <p className="share-note">{t('Sharing for review needs Papilot Connect, which is not set up on this computer.')}</p>}

      {data && data.available && !active.length && (account && !auth.loaded
        ? <progress className="share-loading" aria-label={t('Checking account status…')}/>
        : account && !auth.signedIn && signingIn && auth.renderSignIn
        ? <div className="share-sign-in">
          {auth.renderSignIn()}
          <div className="button-row"><button type="button" className="button secondary" onClick={() => setSigningIn(false)}>{t('Cancel')}</button></div>
        </div>
        : account && !auth.signedIn
        ? <div className="share-sign-in">
          <p>{t('Sign in to Papilot Connect to create a review link.')}</p>
          {auth.loadError && <p className="inline-error" role="alert">{errorText(auth.loadError)}</p>}
          <div className="button-row"><button type="button" className="button primary" autoFocus disabled={Boolean(auth.loadError)}
            onClick={() => { if (auth.renderSignIn) setSigningIn(true); else auth.openSignIn(); }}>{t('Sign in')}</button></div>
        </div>
        : <form className="share-create" onSubmit={create}>
          <label>{t('Title reviewers see')}
            <input value={title} maxLength={SHARE_LIMITS.titleChars} required autoFocus onChange={event => setTitle(event.target.value)}/>
          </label>
          <label>{t('Link works for')}
            <select value={days} onChange={event => setDays(Number(event.target.value))}>
              {EXPIRY_DAYS.map(value => <option key={value} value={value}>{tn(value, '{n} day', '{n} days')}</option>)}
            </select>
          </label>
          <p className="share-note">{t('Anyone with the link can read this PDF and comment until it expires or you stop sharing.')}</p>
          {!buildReady && <p className="share-note">{t('Wait for the PDF to finish compiling, then share it.')}</p>}
          {error && <p className="inline-error" role="alert">{error}</p>}
          <div className="button-row">
            <button type="submit" className="button primary" disabled={Boolean(busy) || !buildReady}>{busy === 'create' ? t('Creating link…') : t('Create link')}</button>
          </div>
        </form>)}

      {active.map(share => <ActiveShare key={share.shareId} share={share} buildKey={buildKey} buildReady={buildReady} busy={busy} error={error}
        confirm={confirm?.shareId === share.shareId ? confirm.action : null}
        onConfirm={action => { setError(''); setConfirm(action ? { shareId: share.shareId, action } : null); }}
        onPublish={() => void run('publish', () => api(`${base}/${share.shareId}/publish`, { document, buildKey }))}
        onSync={() => void run('sync', async () => { const result = await api<{ changes: number }>(`${base}/sync`, {}); if (result.changes) onNotesChanged(); })}
        onAccepting={accepting => void run('accepting', () => api(`${base}/${share.shareId}`, { acceptingComments: accepting }, undefined, undefined, undefined, 'PATCH'))}
        onRotate={() => void run('rotate', () => api(`${base}/${share.shareId}/rotate-link`, {}))}
        onRevoke={() => void run('revoke', async () => { await api(`${base}/${share.shareId}/revoke`, {}); onNotesChanged(); })}/>)}

      {!!data?.deferred.length && <section className="share-section" aria-labelledby={id + '-changes'}>
        <h3 id={id + '-changes'}>{t('Reviewer changes to notes you edited')}</h3>
        <ul className="share-deferred">
          {data.deferred.map(change => <li key={change.annotationId}>
            {change.operation === 'delete'
              ? <p>{t('The reviewer deleted a comment you changed.')}</p>
              : <><p>{t('The reviewer edited a comment you changed. Their new text:')}</p><blockquote>{change.body}</blockquote></>}
            {change.sent && <p id={`${id}-sent-${change.annotationId}`}>{t('This note was sent to a task, so it stays as it is.')}</p>}
            <div className="button-row">
              <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => decide(change, 'keep')}>{t('Keep my note')}</button>
              {/* Unavailable for a sent note, yet focusable so its reason is read with it. */}
              <button type="button" className="button secondary" disabled={Boolean(busy)} aria-disabled={change.sent || undefined} aria-describedby={change.sent ? `${id}-sent-${change.annotationId}` : undefined}
                onClick={() => { if (!change.sent) decide(change, 'apply'); }}>{change.operation === 'delete' ? t('Delete my note') : t('Use their text')}</button>
            </div>
          </li>)}
        </ul>
        {decisionError && <p className="inline-error" role="alert">{decisionError}</p>}
      </section>}

      {!!elsewhere.length && <section className="share-section" aria-labelledby={id + '-elsewhere'}>
        <h3 id={id + '-elsewhere'}>{t('Links for other documents')}</h3>
        <ul className="share-ended">
          {elsewhere.map(share => <li key={share.shareId}>
            <span className="share-ended-title">{share.title}</span>
            <span className="share-meta share-facts"><span>{share.document}</span><span>{t('Link works until {date}', { date: dateText(share.expiresAt) })}</span></span>
          </li>)}
        </ul>
      </section>}

      {!!ended.length && <section className="share-section" aria-labelledby={id + '-ended'}>
        <h3 id={id + '-ended'}>{t('Earlier links')}</h3>
        <ul className="share-ended">
          {ended.map(share => <li key={share.shareId}>
            <span className="share-ended-title">{share.title}</span>
            <span className="share-meta share-facts"><span>{share.status === 'expired' ? t('Expired {date}', { date: dateText(share.expiresAt) }) : t('Stopped')}</span><span>{tn(share.commentCount, '{n} comment', '{n} comments')}</span></span>
            {share.lastError && share.pullable && <span className="inline-error">{errorText(share.lastError)}</span>}
          </li>)}
        </ul>
      </section>}
    </section>
  </dialog>;
}

function ActiveShare({ share, buildKey, buildReady, busy, error, confirm, onConfirm, onPublish, onSync, onAccepting, onRotate, onRevoke }: {
  share: PaperShare;
  buildKey: string;
  buildReady: boolean;
  busy: string;
  error: string;
  confirm: Confirm['action'] | null;
  onConfirm: (action: Confirm['action'] | null) => void;
  onPublish: () => void;
  onSync: () => void;
  onAccepting: (accepting: boolean) => void;
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const id = useId();
  const newer = buildReady && share.latest?.buildKey !== buildKey;
  if (confirm) {
    const revoke = confirm === 'revoke';
    return <div className="share-confirm" role="group" aria-labelledby={id + '-confirm'}>
      <p id={id + '-confirm'} className="share-confirm-title">{revoke ? t('Stop sharing “{title}”?', { title: share.title }) : t('Replace the link?')}</p>
      <p className="share-note">{revoke
        ? t('The link stops working for everyone. Comments already received stay in your notes.')
        : t('The current link stops working. Send reviewers the new link; their comments are kept.')}</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="button-row">
        <button type="button" className="button secondary" autoFocus disabled={Boolean(busy)} onClick={() => onConfirm(null)}>{t('Cancel')}</button>
        <button type="button" className={revoke ? 'button danger' : 'button primary'} disabled={Boolean(busy)} onClick={revoke ? onRevoke : onRotate}>
          {busy === confirm ? (revoke ? t('Stopping…') : t('Replacing…')) : revoke ? t('Stop sharing') : t('Replace link')}
        </button>
      </div>
    </div>;
  }
  // Reviewers can open the link once a version is uploaded; until then it is not offered for copying.
  const readable = Boolean(share.latest), retry = share.pendingUpload || Boolean(share.publishError);
  const offer = !share.publishing && (newer || retry || !readable);
  return <div className="share-active">
    {readable
      ? <>
        <CopyField label={t('Link')} value={share.linkUrl} copyLabel={t('Copy link')} autoFocus/>
        <details className="share-direct">
          <summary>{t('Direct link')}</summary>
          <p className="share-note">{t('For email or chat apps that drop the part after #. It opens the same review.')}</p>
          <CopyField label={t('Direct link')} hideLabel value={share.directLinkUrl} copyLabel={t('Copy direct link')}/>
        </details>
      </>
      : <p className="share-note">{t('Send the link once the PDF is uploaded.')}</p>}

    <p className="share-meta share-facts">
      <span>{share.latest ? t('Version {n} shared {date}', { n: share.latest.version, date: dateText(share.latest.publishedAt) }) : t('No version shared yet')}</span>
      <span>{t('Link works until {date}', { date: dateText(share.expiresAt) })}</span>
      {!share.acceptingComments && <span>{t('Not accepting comments')}</span>}
    </p>

    {(share.publishing || offer) && <div className="share-publish">
      <span>{share.publishing || busy === 'publish' ? t('Uploading the PDF…') : retry || !readable ? t('The PDF has not finished uploading.') : t('The PDF here is newer than the shared version.')}</span>
      {offer && <button type="button" className="button secondary" disabled={Boolean(busy) || !buildReady} onClick={onPublish}>
        {busy === 'publish' ? t('Publishing…') : retry ? t('Retry upload') : t('Publish current PDF')}
      </button>}
      {share.publishError && !share.publishing && <p className="inline-error" role="alert">{errorText(share.publishError)}</p>}
    </div>}

    {!!share.reviewers.length && <ul className="share-reviewers" aria-label={t('Reviewers')}>
      {share.reviewers.map(reviewer => <li key={reviewer.participantId}>
        <span className="share-reviewer-name">{reviewer.displayName}</span>
        <span className="share-meta">{tn(reviewer.commentCount, '{n} comment', '{n} comments')}</span>
      </li>)}
    </ul>}

    <div className="share-sync">
      <span className="share-meta">{share.lastSyncedAt ? t('Checked for comments {time}', { time: timeText(share.lastSyncedAt) }) : t('Not checked for comments yet')}</span>
      <button type="button" className="button secondary compact" disabled={Boolean(busy)} onClick={onSync}>{busy === 'sync' ? t('Checking…') : t('Check now')}</button>
    </div>
    {share.lastError && <p className="inline-error" role="alert">{errorText(share.lastError)}</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}

    <div className="button-row share-actions">
      <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => onAccepting(!share.acceptingComments)}>
        {share.acceptingComments ? t('Stop accepting comments') : t('Accept comments again')}
      </button>
      <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => onConfirm('rotate')}>{t('Replace link')}</button>
      <button type="button" className="button ghost danger-text share-stop" disabled={Boolean(busy)} onClick={() => onConfirm('revoke')}>{t('Stop sharing')}</button>
    </div>
  </div>;
}

/** A read-only link with a copy button; the field stays selectable when copying fails. */
function CopyField({ label, hideLabel, value, copyLabel, autoFocus }: { label: string; hideLabel?: boolean; value: string; copyLabel: string; autoFocus?: boolean }) {
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<'' | 'copied' | 'failed'>('');
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => setState(''), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      input.current?.select();
      setState('failed');
    }
  }
  return <div className="share-copy">
    {!hideLabel && <label htmlFor={id}>{label}</label>}
    <div className="share-copy-row">
      <input id={id} ref={input} aria-label={hideLabel ? label : undefined} readOnly value={value} onFocus={event => event.currentTarget.select()}/>
      <button type="button" className="button secondary" aria-label={copyLabel} data-copied={state === 'copied' || undefined} autoFocus={autoFocus} onClick={() => void copy()}>
        <Icon name={state === 'copied' ? 'check' : 'copy'} size={14}/>{state === 'copied' ? t('Copied') : t('Copy')}
      </button>
    </div>
    <span className="share-copy-status" role="status">{state === 'copied' ? t('Link copied') : state === 'failed' ? t('Could not copy. The link is selected; copy it from the field.') : ''}</span>
  </div>;
}
