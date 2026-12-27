import { useId, useRef, useState } from 'react';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { t } from '../i18n.ts';
import { parseShareLinkInput } from './token.ts';
import type { ShareResolvedTheme } from './theme.ts';

export type ShareScreenState =
  | { kind: 'loading' }
  | { kind: 'missing_token' }
  | { kind: 'invalid' }
  | { kind: 'not_ready'; title: string; authorName: string | null }
  | { kind: 'revoked' }
  | { kind: 'expired' }
  | { kind: 'error'; message: string };

export function SharedWithPapilotLink() {
  return (
    <a
      className="share-brand-link"
      href="https://papilot.ai"
      target="_blank"
      rel="noopener noreferrer"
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
          <div className="share-state-loading">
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
                placeholder="https://share.papilot.ai/s/#…"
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
            <h1 id="share-state-heading">{t('PDF not ready yet')}</h1>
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
            <h1 id="share-state-heading">{t('This share has ended')}</h1>
            <p className="share-state-copy">
              {t('The author stopped sharing this paper.')}
            </p>
          </section>
        ) : state.kind === 'expired' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="clock" size={20}/>
            </div>
            <h1 id="share-state-heading">{t('This share link has expired')}</h1>
            <p className="share-state-copy">
              {t('Ask the author for a new link if you still need to review this paper.')}
            </p>
          </section>
        ) : state.kind === 'invalid' ? (
          <section className="share-state-card" aria-labelledby="share-state-heading">
            <div className="share-state-icon">
              <Icon name="alert" size={20}/>
            </div>
            <h1 id="share-state-heading">{t('Link not found')}</h1>
            <p className="share-state-copy">
              {t('Check that the whole link was copied, or ask the author for a new one.')}
            </p>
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
            <h1 id="share-state-heading">{t('Could not load this paper')}</h1>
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
