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
export function NameDialog({
  open,
  mode,
  initialName,
  hint,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  open: boolean;
  mode: 'join' | 'rename';
  initialName: string;
  /** One line under the label about what the name is kept for; empty for none. */
  hint: string;
  busy: boolean;
  error: string;
  onSubmit: (displayName: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [name, setName] = useState(initialName);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (open) {
      setName(initialName);
      setValidationError('');
    }
  }, [open, initialName]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => {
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
        <h2 id={titleId}>{mode === 'join' ? t('Your display name') : t('Change your display name')}</h2>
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
      <form className="share-dialog-form" onSubmit={handleSubmit} noValidate>
        <div className="share-field">
          <label htmlFor={inputId}>{t('Name')}</label>
          {hint && <p id={hintId} className="share-field-hint">{hint}</p>}
          <input
            ref={inputRef}
            id={inputId}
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
          {activeError && (
            <p id={errorId} className="share-field-error" role="alert">
              <Icon name="alert" size={14}/>
              <span>{activeError}</span>
            </p>
          )}
        </div>
        <div className="share-dialog-actions">
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => dialogRef.current?.close()}
          >
            {t('Cancel')}
          </button>
          {/* aria-disabled keeps the button focusable while the request is in flight; handleSubmit ignores it then. */}
          <button type="submit" className="button primary" aria-disabled={busy ? 'true' : undefined}>
            {busy ? t('Saving…') : mode === 'join' ? t('Continue') : t('Save name')}
          </button>
        </div>
      </form>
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
