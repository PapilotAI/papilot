import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { ConnectState, PaperShare, PaperShares } from '../shared.ts';
import { SHARE_LIMITS, shareAuthorId } from '../share-contract.ts';
import type { ApiMethod } from './api.ts';
import { useConnectAuth } from './connect/provider.tsx';
import { errorText, locale, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import { NoteAuthorAvatar } from './note-author.tsx';
import './share-dialog.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal, wait?: number, priority?: RequestPriority, method?: ApiMethod) => Promise<T>;

const EXPIRY_DAYS = [7, 30, 90] as const;
const message = (error: unknown) => errorText(error instanceof Error ? error.message : String(error));
const dateText = (value: string | number) => new Date(value).toLocaleDateString(locale(), { month: 'short', day: 'numeric', year: 'numeric' });
const timeText = (value: number) => new Date(value).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * Share for review: a link reviewers open in their browser to comment on the
 * PDF. Their comments come back as notes on this paper. A link has versions:
 * the PDF it was created with, then each PDF the author updates it to.
 */
export function ShareDialog({ projectId, document, buildKey, build, defaultTitle, connect, api, onClose, onNotesChanged }: {
  projectId: string;
  document: string;
  /** The PDF shown in the workspace. */
  buildKey: string;
  /** Whether the paper's build is that PDF: only a finished build is shared. */
  build: 'building' | 'ready' | 'failed';
  defaultTitle: string;
  connect?: ConnectState;
  api: Api;
  onClose: () => void;
  /** Called after a sync that may have changed notes. */
  onNotesChanged: () => void;
}) {
  const id = useId(), dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), another = useRef<HTMLButtonElement>(null);
  const buildReady = build === 'ready';
  const auth = useConnectAuth();
  const [data, setData] = useState<PaperShares | null>(null);
  const [loadError, setLoadError] = useState('');
  // What is running, and where the last failure shows: a share's id, or 'create'.
  const [busy, setBusy] = useState<{ action: string; at: string } | null>(null);
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [stopping, setStopping] = useState('');
  // The form for another link, once links exist.
  const [adding, setAdding] = useState(false);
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

  // An action disables the control that started it, which drops focus, and may
  // remove it (a stopped link, a closed form). Afterwards focus goes back to
  // that control, or to the one named here, when it is there and enabled, and
  // otherwise to the heading, instead of leaving the dialog.
  const refocus = useRef<(() => Element | null) | null>(null);
  useLayoutEffect(() => {
    const wanted = refocus.current, element = dialog.current!;
    refocus.current = null;
    if (!wanted || element.contains(element.ownerDocument.activeElement)) return;
    const target = wanted();
    (target instanceof HTMLElement && element.contains(target) && !target.matches(':disabled') ? target : heading.current)?.focus();
  });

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
  // Each link says whether the PDF shown is the one it shares, so a PDF that changes behind the dialog is asked about again.
  const shown = useRef(buildKey + build);
  useEffect(() => {
    if (shown.current === buildKey + build) return;
    shown.current = buildKey + build;
    void load();
  }, [buildKey, build, load]);

  async function run(action: string, at: string, work: () => Promise<unknown>) {
    if (busy) return;
    const from = dialog.current!.ownerDocument.activeElement;
    setBusy({ action, at });
    setError(null);
    try {
      await work();
      setStopping('');
    } catch (error) {
      setError({ at, text: message(error) });
    } finally {
      await load();
      refocus.current = () => from;
      setBusy(null);
    }
  }

  async function credentials() {
    if (data?.development) return {};
    let clerkToken: string | undefined;
    try { clerkToken = await auth.getRelayToken(connect?.clerkJwtTemplate || 'papilot-relay', auth.user?.id); } catch { /* The desktop's own session may still sign the request. */ }
    return { ...(clerkToken ? { clerkToken } : {}), ...(auth.user?.id ? { expectedUserId: auth.user.id } : {}), includeOAuth: true };
  }

  function create(event: FormEvent) {
    event.preventDefault();
    void run('create', 'create', async () => {
      await api(base, { document, buildKey, title: title.trim() || defaultTitle, expiresInDays: days, ...(auth.user?.name ? { authorName: auth.user.name } : {}), ...await credentials() });
      setAdding(false);
    });
  }
  const sync = (at: string) => void run('sync', at, async () => {
    const result = await api<{ changes: number }>(`${base}/sync`, {});
    if (result.changes) onNotesChanged();
  });

  // Links share one document of the paper: this dialog manages the shown document's.
  const shares = (data?.shares ?? []).filter(share => share.document === document);
  const active = shares.filter(share => share.status === 'active');
  const ended = shares.filter(share => share.status !== 'active');
  const elsewhere = (data?.shares ?? []).filter(share => share.document !== document && share.status === 'active');
  const account = Boolean(data && !data.development);
  const closing = Boolean(busy) && busy?.action !== 'sync';
  const form = Boolean(data?.available) && (!active.length || adding);
  // No link shares the PDF shown. Each says so and offers to take it; a link of its own is the other way.
  const separate = Boolean(data?.available) && buildReady && !adding && active.length > 0 && !active.some(share => share.current);
  const failure = (at: string) => error?.at === at ? error.text : '';

  return <dialog ref={dialog} className="modal-backdrop share-dialog-backdrop" aria-labelledby={id + '-title'} aria-describedby={active.length ? undefined : id + '-about'}
    closedby={closing ? 'none' : 'closerequest'}
    onCancel={event => {
      event.preventDefault();
      if (closing) return;
      // Esc leaves the confirmation first, then the dialog.
      if (stopping) { setError(null); setStopping(''); } else onClose();
    }}>
    <section className="modal share-dialog" aria-busy={!data && !loadError}>
      <h2 id={id + '-title'} ref={heading} tabIndex={-1}>{t('Share for review')}</h2>
      <button type="button" className="modal-close icon-button" aria-label={t('Close')} disabled={closing} onClick={onClose}><Icon name="close"/></button>
      {!active.length && <p id={id + '-about'} className="modal-description">{t('Reviewers open the link in a browser and comment on the PDF, without installing anything. Their comments arrive here as notes.')}</p>}

      {!data && !loadError && <progress className="share-loading" aria-label={t('Loading shares…')}/>}
      {loadError && <div className="share-problem" role="alert">
        <p className="inline-error">{loadError}</p>
        <button type="button" className="button secondary" onClick={() => void load()}>{t('Retry')}</button>
      </div>}

      {data && !data.available && <p className="share-note">{t('Sharing for review needs Papilot Connect, which is not set up on this computer.')}</p>}

      {active.map((share, index) => <ActiveShare key={share.shareId} share={share} first={index === 0} busy={busy?.at === share.shareId ? busy.action : ''} locked={Boolean(busy)} error={failure(share.shareId)}
        build={build} stopping={stopping === share.shareId}
        onStopping={on => { setError(null); setStopping(on ? share.shareId : ''); }}
        onUpload={() => void run('upload', share.shareId, () => api(`${base}/${share.shareId}/upload`, {}))}
        onUpdate={() => void run('update', share.shareId, () => api(`${base}/${share.shareId}/versions`, { document, buildKey }))}
        onSync={() => sync(share.shareId)}
        onRevoke={() => void run('revoke', share.shareId, async () => { await api(`${base}/${share.shareId}/revoke`, {}); onNotesChanged(); })}/>)}

      {separate && <div className="share-separate">
        <button ref={another} type="button" className="button ghost compact" disabled={Boolean(busy)} onClick={() => { setError(null); setAdding(true); }}>{t('New link for this PDF')}</button>
      </div>}

      {form && (account && !auth.loaded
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
        : <form className={active.length ? 'share-create share-section' : 'share-create'} onSubmit={create}>
          <label>{t('Title reviewers see')}
            <input value={title} maxLength={SHARE_LIMITS.titleChars} required autoFocus onChange={event => setTitle(event.target.value)}/>
          </label>
          {/* Three periods, all in view: one press chooses, where a menu took two. */}
          <fieldset className="share-expiry">
            <legend>{t('Link works for')}</legend>
            <div className="segmented">
              {EXPIRY_DAYS.map(value => <label key={value} className={days === value ? 'checked' : undefined}>
                <input type="radio" name={id + '-days'} value={value} checked={days === value} onChange={() => setDays(value)}/>
                <span>{tn(value, '{n} day', '{n} days')}</span>
              </label>)}
            </div>
          </fieldset>
          <p className="share-note">{t('Anyone with the link can read this PDF and comment until it expires or you stop sharing. The PDF and the comments are stored on Papilot’s servers without end-to-end encryption.')}</p>
          {auth.user?.name && <p className="share-note">{t('Reviewers see it as shared by {name}.', { name: auth.user.name })}</p>}
          {!buildReady && <p className="share-note">{build === 'failed' ? t('The paper did not compile. Fix the errors, then share it.') : t('Wait for the PDF to finish compiling, then share it.')}</p>}
          {failure('create') && <p className="inline-error" role="alert">{failure('create')}</p>}
          <div className="button-row">
            {adding && <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => { setError(null); setAdding(false); refocus.current = () => another.current; }}>{t('Cancel')}</button>}
            <button type="submit" className="button primary" disabled={Boolean(busy) || !buildReady}>{busy?.action === 'create' ? t('Creating link…') : t('Create link')}</button>
          </div>
        </form>)}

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

function ActiveShare({ share, first, busy, locked, error, build, stopping, onStopping, onUpload, onUpdate, onSync, onRevoke }: {
  share: PaperShare;
  first: boolean;
  /** What this link is doing now. */
  busy: string;
  /** Something in the dialog is running. */
  locked: boolean;
  error: string;
  /** Whether the paper's build is the PDF shown: only a finished build becomes a version. */
  build: 'building' | 'ready' | 'failed';
  stopping: boolean;
  onStopping: (on: boolean) => void;
  onUpload: () => void;
  onUpdate: () => void;
  onSync: () => void;
  onRevoke: () => void;
}) {
  const id = useId(), stop = useRef<HTMLButtonElement>(null), confirmed = useRef(false);
  // Leaving the confirmation returns focus to the button that opened it.
  useLayoutEffect(() => {
    if (confirmed.current && !stopping) stop.current?.focus();
    confirmed.current = stopping;
  }, [stopping]);
  if (stopping) {
    return <div className="share-confirm share-link" role="group" aria-labelledby={id + '-confirm'}>
      <p id={id + '-confirm'} className="share-confirm-title">{t('Stop sharing “{title}”?', { title: share.title })}</p>
      <p className="share-note">{t('The link stops working for everyone. Comments already received stay in your notes.')}</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="button-row">
        <button type="button" className="button danger" disabled={locked} onClick={onRevoke}>{busy === 'revoke' ? t('Stopping…') : t('Stop sharing')}</button>
        <button type="button" className="button secondary" autoFocus disabled={locked} onClick={() => onStopping(false)}>{t('Cancel')}</button>
      </div>
    </div>;
  }
  // What the link's PDF waits for: an upload to finish, or the PDF shown, which is not the one reviewers open.
  const waiting = share.pendingVersion !== null, differs = !waiting && !share.current;
  const uploading = share.uploading || busy === 'upload' || busy === 'update';
  // Why the upload last failed, which a retry that fails again answers with too: said once, where the retry is.
  const uploadError = share.uploadError && !uploading ? errorText(share.uploadError) : '';
  return <div className="share-active share-link" role="group" aria-labelledby={id + '-title'}>
    <div className="share-link-head">
      <h3 id={id + '-title'} className="share-link-title">{share.title}</h3>
      <p className="share-meta share-facts">
        {/* A link that was never updated has one PDF, and no number to tell it by. */}
        {share.version > 1 && <span>{t('Version {n}', { n: share.version })}</span>}
        <span>{t('Link works until {date}', { date: dateText(share.expiresAt) })}</span>
        <span>{t('Shared {date}', { date: dateText(share.createdAt) })}</span>
      </p>
    </div>
    {/* Reviewers can open the link once its first PDF is uploaded; until then it is not offered for copying. */}
    {share.linkUrl && <CopyField label={t('Link')} value={share.linkUrl} copyLabel={t('Copy link')} autoFocus={first}/>}
    {(waiting || differs) && <div className="share-upload">
      <span id={id + '-pdf'}>{uploading ? t('Uploading the PDF…')
        : differs ? t('The PDF here differs from the shared one.')
        : share.linkUrl ? t('The newer PDF has not finished uploading. Reviewers still see version {n}.', { n: share.version })
        : t('The PDF has not finished uploading.')}</span>
      {/* One button for both, so a failed update leaves focus on the retry. Its link and what it does are its description:
          each link in the dialog has one. */}
      {!share.uploading && <button type="button" className="button secondary" disabled={locked || (differs && build !== 'ready')} aria-describedby={`${id}-title ${id}-pdf${differs ? ` ${id}-update` : ''}`}
        onClick={differs ? onUpdate : onUpload}>{differs ? t('Update shared PDF') : t('Retry upload')}</button>}
      {uploadError && <p className="inline-error" role="alert">{uploadError}</p>}
      {differs && <p id={id + '-update'} className="share-note">{build === 'failed' ? t('The paper did not compile. Fix the errors, then share it.')
        : build === 'building' ? t('Wait for the PDF to finish compiling, then share it.')
        : t('The link stays the same and reviewers keep their comments. Anyone with the link can still open earlier versions until the link ends.')}</p>}
    </div>}

    {!!share.reviewers.length && <ul className="share-reviewers" aria-label={t('Reviewers')}>
      {share.reviewers.map(reviewer => <li key={reviewer.participantId}>
        {/* The initials and color their notes carry on the paper. */}
        <NoteAuthorAvatar author={{ id: shareAuthorId(share.shareId, reviewer.participantId), name: reviewer.displayName, kind: 'guest' }}/>
        <span className="share-reviewer-who">
          <span className="share-reviewer-name" title={reviewer.displayName}>{reviewer.displayName}</span>
          {/* The address is an element of its own behind a mark, which a name cannot make: a guest may type
              "Ada <ada@example.org>" as a name. The mark's label says all of it, so the text is not read twice. */}
          {reviewer.email && <span className="share-reviewer-email" title={t('Signed in as {email}', { email: reviewer.email })}>
            <span className="share-reviewer-mark" role="img" aria-label={t('Signed in as {email}', { email: reviewer.email })}><Icon name="shield" size={12}/></span>
            <span aria-hidden="true">{reviewer.email}</span>
          </span>}
        </span>
        <span className="share-meta">{tn(reviewer.commentCount, '{n} comment', '{n} comments')}</span>
      </li>)}
    </ul>}

    <div className="share-sync">
      <span className="share-meta">{share.lastSyncedAt ? t('Checked for comments {time}', { time: timeText(share.lastSyncedAt) }) : t('Not checked for comments yet')}</span>
      <span className="share-sync-actions">
        <button type="button" className="button secondary compact" disabled={locked} onClick={onSync}>{busy === 'sync' ? t('Checking…') : t('Check now')}</button>
        <button ref={stop} type="button" className="button ghost compact share-stop" disabled={locked} onClick={() => onStopping(true)}>{t('Stop sharing')}</button>
      </span>
    </div>
    {share.lastError && <p className="inline-error" role="alert">{errorText(share.lastError)}</p>}
    {error && error !== uploadError && <p className="inline-error" role="alert">{error}</p>}
  </div>;
}

/** A read-only link, copied by a button and opened by a link beside it; the field stays selectable when copying fails. */
function CopyField({ label, value, copyLabel, autoFocus }: { label: string; value: string; copyLabel: string; autoFocus?: boolean }) {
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
    <label htmlFor={id} className="sr-only">{label}</label>
    <div className="share-copy-row">
      <input id={id} ref={input} readOnly value={value} onFocus={event => event.currentTarget.select()}/>
      <button type="button" className="button secondary" aria-label={state === 'copied' ? undefined : copyLabel} data-copied={state === 'copied' || undefined} autoFocus={autoFocus} onClick={() => void copy()}>
        <Icon name={state === 'copied' ? 'check' : 'copy'} size={14}/>{state === 'copied' ? t('Copied') : t('Copy')}
      </button>
      {/* A link, so the author sees what reviewers see: a new tab in a browser, the system browser from the desktop app. */}
      <a className="button secondary" href={value} target="_blank" rel="noopener noreferrer">
        <Icon name="external" size={14}/>{t('Open')}<span className="sr-only">{t('Opens in a new tab')}</span>
      </a>
    </div>
    <span className="share-copy-status" role="status">{state === 'copied' ? t('Link copied') : state === 'failed' ? t('Could not copy. The link is selected; copy it from the field.') : ''}</span>
  </div>;
}
