import { useEffect, useId, useRef, useState } from 'react';
import { SHARE_LIMITS } from '../../share-contract.ts';
import { Icon } from '../icons.tsx';
import { t } from '../i18n.ts';
import { normalizeDisplayName } from './comment-model.ts';

function isOutsideRect(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}

/**
 * Native modal <dialog> that asks for the reviewer's display name, when they first comment or to change it.
 * It opens with showModal() and closes on Esc, the back gesture, or a click outside (closedby="any", with a
 * pointer fallback where that is missing). While its request is in flight it stays open, and the field is
 * read-only rather than disabled, so focus stays in it for the answer.
 */
/** The account part of the dialog: who is signed in, or the offer to sign in, where the service has one. */
export interface AccountControls {
  /** The address (or, without one, the name) of the account signed in; null when signed out. */
  signedIn: string | null;
  canSignIn: boolean;
  /** The page is on its way to the provider. */
  leaving: boolean;
  /** Why signing in could not start. */
  error: string;
  onSignIn: () => void;
  onSignOut: () => void;
}

/**
 * Who the reviewer is: the name their comments carry, asked before the first one ('join') or changed later
 * ('rename'), and their account. 'account' is the account part alone, for a reviewer who has not commented here.
 */
export function NameDialog({
  open,
  mode,
  initialName,
  hint,
  busy,
  error,
  account,
  onSubmit,
  onClose,
}: {
  open: boolean;
  mode: 'join' | 'rename' | 'account';
  initialName: string;
  /** One line under the label about what the name is kept for; empty for none. */
  hint: string;
  busy: boolean;
  error: string;
  account?: AccountControls;
  onSubmit: (displayName: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const accountActionRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const accountId = useId();
  const accountShown = !!account && (account.signedIn !== null || account.canSignIn);
  const title = mode === 'join' ? t('Your display name')
    : mode === 'account' ? t('Your account')
      : accountShown ? t('Your name and account') : t('Change your display name');
  const [name, setName] = useState(initialName);
  const [validationError, setValidationError] = useState('');

  // The name the dialog opens with is set as it opens, in the same render: the field never shows empty first, and
  // the text is there to be selected. A name that changes elsewhere meanwhile does not replace what is being typed.
  const [opened, setOpened] = useState(open);
  if (opened !== open) {
    setOpened(open);
    if (open) {
      setName(initialName);
      setValidationError('');
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => {
        // Without the name field, the dialog's one action takes the focus.
        if (!inputRef.current) accountActionRef.current?.focus();
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for Safari where <dialog closedby="any"> is unsupported.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = isOutsideRect(event, dialog);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsideRect(event, dialog) && !busy) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, [busy]);

  const activeError = validationError || error;
  const describedBy = [hint && hintId, activeError && errorId].filter(Boolean).join(' ') || undefined;

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const cleaned = normalizeDisplayName(name);
    if (!cleaned) {
      setValidationError(t('Please enter your name.'));
      inputRef.current?.focus();
      return;
    }
    setValidationError('');
    void onSubmit(cleaned);
  }

  const errorNode = activeError && (
    <p id={errorId} className="share-field-error" role="alert">
      <Icon name="alert" size={14}/>
      <span>{activeError}</span>
    </p>
  );

  return (
    <dialog
      ref={dialogRef}
      className="share-dialog"
      closedby="any"
      aria-labelledby={titleId}
      onCancel={event => {
        if (busy) {
          event.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="share-dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={t('Close')}
          disabled={busy}
          onClick={() => dialogRef.current?.close()}
        >
          <Icon name="close" size={16}/>
        </button>
      </div>
      <div className="share-dialog-body">
        {mode !== 'account' && (
          <form className="share-field" onSubmit={handleSubmit} noValidate>
            {/* Asked before the first comment, the dialog's title is the field's label: a second one would repeat it. */}
            {mode !== 'join' && <label htmlFor={inputId}>{t('Name')}</label>}
            {hint && <p id={hintId} className="share-field-hint">{hint}</p>}
            {/* The field and its one action. The way out is the dialog's close button, Esc or a click outside. */}
            <div className={mode === 'join' ? 'share-field-stack' : 'share-field-row'}>
              <input
                ref={inputRef}
                id={inputId}
                aria-labelledby={mode === 'join' ? titleId : undefined}
                name="displayName"
                type="text"
                className="share-input"
                autoComplete="name"
                enterKeyHint="done"
                maxLength={SHARE_LIMITS.displayNameChars}
                required
                autoFocus
                readOnly={busy}
                value={name}
                aria-invalid={activeError ? 'true' : 'false'}
                aria-describedby={describedBy}
                onChange={event => {
                  setName(event.target.value);
                  if (validationError && normalizeDisplayName(event.target.value)) setValidationError('');
                }}
                onBlur={() => {
                  if (name && !normalizeDisplayName(name)) setValidationError(t('Please enter your name.'));
                }}
              />
              {/* Under the field it is about: between it and the button where they are stacked, under their row otherwise. */}
              {mode === 'join' && errorNode}
              {/* aria-disabled keeps the button focusable while the request is in flight; handleSubmit ignores it then. */}
              <button type="submit" className="button primary" aria-disabled={busy ? 'true' : undefined}>
                {busy ? t('Saving…') : mode === 'join' ? t('Continue') : t('Save name')}
              </button>
            </div>
            {mode !== 'join' && errorNode}
          </form>
        )}
        {account && accountShown && (
          // Alone in the dialog the group is what the title names; asked with the name, its label is the text it opens with.
          <div className="share-field share-account" role="group" aria-labelledby={mode === 'account' ? titleId : mode === 'rename' ? accountId : undefined} aria-label={mode === 'join' ? t('Account') : undefined}>
            {mode === 'rename' && <p id={accountId} className="share-field-label">{t('Account')}</p>}
            {account.signedIn !== null ? (
              <>
                <div className="share-field-row">
                  <p className="share-account-who">{t('Signed in as {email}', { email: account.signedIn })}</p>
                  <button ref={accountActionRef} type="button" className="button secondary" disabled={busy} onClick={account.onSignOut}>
                    {t('Sign out')}
                  </button>
                </div>
                <p className="share-field-hint">{t('Your comments stay with the paper. Sign in again to edit them.')}</p>
              </>
            ) : (
              // What an account is for, then the way to one: the text has the dialog's width, not what a button leaves of it.
              <div className="share-field-stack">
                <p className="share-field-hint">{t('Sign in or create a Papilot account to edit your comments on any device. The author sees your email address with them.')}</p>
                {/* aria-disabled keeps the button focusable while the page leaves; a second press does nothing then. */}
                <button
                  ref={accountActionRef}
                  type="button"
                  // Alone in the dialog it is the dialog's action; under the name it is the other choice.
                  className={mode === 'account' ? 'button primary' : 'button secondary'}
                  disabled={busy}
                  aria-disabled={account.leaving ? 'true' : undefined}
                  onClick={() => { if (!account.leaving) account.onSignIn(); }}
                >
                  {account.leaving ? t('Opening sign-in…') : t('Sign in')}
                </button>
              </div>
            )}
            {account.error && (
              <p className="share-field-error" role="alert">
                <Icon name="alert" size={14}/>
                <span>{account.error}</span>
              </p>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}

/**
 * The comments panel on narrow screens: a native modal <dialog> over the paper, a sheet at the foot of a phone's
 * screen, that closes on a tap outside (closedby="any", with a pointer fallback where that is missing).
 */
export function CommentsDrawer({
  open,
  label,
  onClose,
  children,
}: {
  open: boolean;
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = event.target === dialog && isOutsideRect(event, dialog);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && event.target === dialog && isOutsideRect(event, dialog)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="share-comments-drawer pdf-reading-notes"
      closedby="any"
      aria-label={label}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      {open && children}
    </dialog>
  );
}
