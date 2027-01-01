import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { t, tn } from '../i18n.ts';
import { parseShareLinkInput } from './token.ts';
import type { ShareResolvedTheme } from './theme.ts';

/** The comments a reviewer had saved and not sent when the link stopped working, as text. */
export interface UnsentCopy { count: number; text: string }

/** What a link that stopped working leaves to copy: `unsaved`, what the reviewer had written and not saved, and `unsent`. */
interface Leftovers { unsaved?: string[]; unsent?: UnsentCopy }

export type ShareScreenState =
  | { kind: 'loading' }
  | { kind: 'missing_token' }
  | ({ kind: 'invalid' } & Leftovers)
  | { kind: 'not_ready'; title: string; authorName: string | null }
  | ({ kind: 'revoked' } & Leftovers)
  | ({ kind: 'expired' } & Leftovers)
  | { kind: 'error'; message: string };

/** Text that can no longer be saved, kept on screen so it can be copied. */
function UnsavedText({ texts }: { texts: string[] | undefined }) {
  const labelId = useId();
  if (!texts?.length) return null;
  return (
    <div className="share-state-unsaved">
      <p id={labelId}>{t('What you wrote was not saved. Copy it to keep it.')}</p>
      {texts.map((text, index) => (
        <textarea key={index} className="share-input" readOnly rows={Math.min(8, text.split('\n').length + 1)} value={text} aria-labelledby={labelId} onFocus={event => event.currentTarget.select()}/>
      ))}
    </div>
  );
}

/** Comments the author never got, and now cannot get: the link takes no send. Kept on screen so they can be copied. */
function UnsentComments({ unsent }: { unsent: UnsentCopy | undefined }) {
  const labelId = useId();
  if (!unsent) return null;
  return (
    <div className="share-state-unsent">
      <p id={labelId}>{tn(unsent.count, '{n} comment was not sent. Copy it to keep it.', '{n} comments were not sent. Copy them to keep them.', { n: unsent.count })}</p>
      <textarea className="share-input" readOnly rows={Math.min(12, unsent.text.split('\n').length + 1)} value={unsent.text} aria-labelledby={labelId} onFocus={event => event.currentTarget.select()}/>
    </div>
  );
}

export function SharedWithPapilotLink() {
  return (
    <a
      className="share-brand-link"
      href="https://papilot.ai"
      target="_blank"
      rel="noopener noreferrer"
      title={t('Shared with Papilot')}
    >
      <PapilotMark size={14}/>
      <span>{t('Shared with Papilot')}</span>
    </a>
  );
}

export function ShareStateScreen({
  state,
  theme,
  onToggleTheme,
  onSubmitToken,
  onOpenPasteLink,
  onRetry,
}: {
  state: ShareScreenState;
  theme: ShareResolvedTheme;
  onToggleTheme: () => void;
  onSubmitToken: (token: string) => void;
  onOpenPasteLink: () => void;
  onRetry: () => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [linkInput, setLinkInput] = useState('');
  const [linkError, setLinkError] = useState('');
  // A screen that replaces the paper or the loading state is announced by moving focus to its heading. The form
  // for pasting a link focuses its field instead.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (state.kind !== 'missing_token') headingRef.current?.focus();
  }, [state.kind]);

  function handlePasteSubmit(event: React.FormEvent) {
    event.preventDefault();
    const token = parseShareLinkInput(linkInput);
    if (!token) {
      setLinkError(t('Paste a valid share link containing a token after #.'));
      inputRef.current?.focus();
      return;
    }
    setLinkError('');
    onSubmitToken(token);
  }

  return (
    <div className="share-state-shell">
      <header className="share-state-topbar">
        <span className="share-state-brand" aria-hidden="true">
          <PapilotMark size={18}/>
        </span>
        <button
          type="button"
          className="icon-button"
          aria-label={theme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
          title={theme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
          onClick={onToggleTheme}
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={16}/>
        </button>
      </header>
      <main className="share-state-main">
        {state.kind === 'loading' ? (
          <div className="share-state-loading" role="status">
            <span className="spinner large" aria-hidden="true"/>
            <p>{t('Opening shared paper…')}</p>
          </div>
        ) : state.kind === 'missing_token' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="link" size={20}/>
            </div>
            <h1 id="share-state-heading">{t('Open a shared paper')}</h1>
            <p id={hintId} className="share-state-copy">
              {t('Paste a Papilot share link to view and comment on the paper.')}
            </p>
            <form className="share-paste-form" onSubmit={handlePasteSubmit} noValidate>
              <label htmlFor={inputId}>{t('Share link')}</label>
              <input
                ref={inputRef}
                id={inputId}
                name="shareLink"
                type="text"
                className="share-input"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="go"
                required
                autoFocus
                placeholder="https://share.papilot.ai/#…"
                value={linkInput}
                aria-invalid={linkError ? 'true' : 'false'}
                aria-describedby={linkError ? `${hintId} ${errorId}` : hintId}
                onChange={event => {
                  setLinkInput(event.target.value);
                  if (linkError && parseShareLinkInput(event.target.value)) setLinkError('');
                }}
              />
              {linkError && (
                <p id={errorId} className="share-field-error" role="alert">
                  <Icon name="alert" size={14}/>
                  <span>{linkError}</span>
                </p>
              )}
              <button type="submit" className="button primary share-paste-submit">
                {t('Open paper')}
              </button>
            </form>
          </section>
        ) : state.kind === 'not_ready' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="clock" size={20}/>
            </div>
            <h1 id="share-state-heading" ref={headingRef} tabIndex={-1}>{t('PDF not ready yet')}</h1>
            {state.title && (
              <p className="share-state-meta">
                <strong>{state.title}</strong>
                {state.authorName && <span>{t('Shared by {author}', { author: state.authorName })}</span>}
              </p>
            )}
            <p className="share-state-copy">
              {t('The author is still uploading this paper. Try again in a moment.')}
            </p>
            <div className="share-state-actions">
              <button type="button" className="button primary" onClick={onRetry}>
                {t('Refresh')}
              </button>
            </div>
          </section>
        ) : state.kind === 'revoked' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="lock" size={20}/>
            </div>
            <h1 id="share-state-heading" ref={headingRef} tabIndex={-1}>{t('This share has ended')}</h1>
            <p className="share-state-copy">
              {t('The author stopped sharing this paper.')}
            </p>
            <UnsavedText texts={state.unsaved}/>
            <UnsentComments unsent={state.unsent}/>
          </section>
        ) : state.kind === 'expired' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="clock" size={20}/>
            </div>
            <h1 id="share-state-heading" ref={headingRef} tabIndex={-1}>{t('This share link has expired')}</h1>
            <p className="share-state-copy">
              {t('Ask the author for a new link if you still need to review this paper.')}
            </p>
            <UnsavedText texts={state.unsaved}/>
            <UnsentComments unsent={state.unsent}/>
          </section>
        ) : state.kind === 'invalid' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="alert" size={20}/>
            </div>
            <h1 id="share-state-heading" ref={headingRef} tabIndex={-1}>{t('Link not found')}</h1>
            <p className="share-state-copy">
              {t('Check that the whole link was copied, or ask the author for a new one.')}
            </p>
            <UnsavedText texts={state.unsaved}/>
            <UnsentComments unsent={state.unsent}/>
            <div className="share-state-actions">
              <button type="button" className="button secondary" onClick={onOpenPasteLink}>
                {t('Paste a different link')}
              </button>
            </div>
          </section>
        ) : (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="alert" size={20}/>
            </div>
            <h1 id="share-state-heading" ref={headingRef} tabIndex={-1}>{t('Could not load this paper')}</h1>
            <p className="share-state-copy" role="alert">{state.message}</p>
            <div className="share-state-actions">
              <button type="button" className="button primary" onClick={onRetry}>
                {t('Try again')}
              </button>
            </div>
          </section>
        )}
      </main>
      <footer className="share-state-footer">
        <SharedWithPapilotLink/>
      </footer>
    </div>
  );
}
