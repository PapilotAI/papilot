import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_NAMES, type Annotation } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './pdf-suggestion.css';
import './pdf-tools.css';
import { groupName, GroupPicker } from './note-groups.tsx';
import type { NoteGroup } from '../note-groups.ts';
import { markText } from './note-content.tsx';
import { sendsMessage } from './composer.ts';
import { noteFromTask, noteToTask } from './note-flight.ts';
import { viewOf } from './owner-window.ts';
import { useTypelessNote } from './typeless.tsx';

export interface PdfNoteActions {
  has: (id: string) => boolean;
  toggle: (note: Annotation) => void;
  remove: (note: Annotation) => Promise<void>;
  restore: (note: Annotation) => Promise<void>;
  edit: (note: Annotation, comment: string) => Promise<void>;
  regroup?: (note: Annotation, group: NoteGroup | null) => Promise<void>;
  onEditing: (editing: boolean) => void;
  onBusy: (busy: boolean) => void;
  disabled: boolean;
  copy?: (note: Annotation) => Promise<void>;
}

export const noteCardWidth = (suggestion: boolean) => suggestion ? 330 : 280;

// PDF pages and reflowed HTML measure their anchors in different documents.
// Once both are in viewport coordinates they follow the same placement rules.
export function noteCardPosition(anchor: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  bounds: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>, width: number, height: number) {
  const { left, right, top, bottom } = bounds;
  // A table can scroll a mark past the left edge. Open above or below
  // its row so the card stays on screen and the margin tag remains usable.
  const beside = anchor.right >= left && right - anchor.right >= width + 12;
  const x = beside ? anchor.right + 12 : Math.max(left, Math.min(anchor.left, right - width));
  const below = bottom - anchor.bottom, above = anchor.top - top;
  const y = beside ? anchor.top : below >= height + 10 || below >= above ? anchor.bottom + 10 : anchor.top - height - 10;
  return { x, y: Math.max(top, Math.min(y, bottom - height)) };
}

function usePdfNotePosition(card: RefObject<HTMLElement | null>, rect: Annotation['rect'], preferredWidth: number, enabled = true, anchorLayer?: HTMLElement, actionPoint?: { x: number; y: number }) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const element = card.current!, layer = anchorLayer ?? element.closest<HTMLElement>('.note-layer')!, viewport = layer.closest<HTMLElement>('.pdf-container,.document-scroll')!;
    if (!viewport) return;
    let frame = 0;
    const place = () => {
      const pageElement = layer.closest('.page,.document-page-wrap');
      if (!layer.isConnected || !pageElement) { element.style.visibility = 'hidden'; return; }
      const page = layer.getBoundingClientRect(), visiblePage = pageElement.getBoundingClientRect(), view = viewport.getBoundingClientRect();
      const left = (anchorLayer ? view.left : Math.max(page.left, view.left)) + 8, right = (anchorLayer ? view.right : Math.min(page.right, view.right)) - 8;
      const top = (anchorLayer ? view.top : Math.max(page.top, view.top)) + 8, bottom = (anchorLayer ? view.bottom : Math.min(page.bottom, view.bottom)) - 8;
      const anchor = { left: page.left + rect[0] * page.width, right: page.left + rect[2] * page.width, top: page.top + rect[1] * page.height, bottom: page.top + rect[3] * page.height };
      const visible = right > left && bottom > top && anchor.bottom >= Math.max(top, visiblePage.top) && anchor.top <= Math.min(bottom, visiblePage.bottom) && anchor.right >= Math.max(left, visiblePage.left) && anchor.left <= Math.min(right, visiblePage.right);
      element.style.visibility = visible ? 'visible' : 'hidden';
      if (!visible) return;
      const width = Math.min(preferredWidth, right - left);
      element.style.width = `${width}px`;
      element.style.maxHeight = `${bottom - top}px`;
      let height = element.getBoundingClientRect().height;
      let { x, y } = noteCardPosition(anchor, { left, right, top, bottom }, width, height);
      if (actionPoint) {
        // Keep the action at the pointer's page position while the editor
        // grows or flips at a viewport edge. The button is outside the card.
        const point = { x: page.left + actionPoint.x * page.width, y: page.top + actionPoint.y * page.height };
        const gap = 24;
        if (right - point.x >= width + gap) { x = point.x + gap; y = point.y - 20; }
        else if (point.x - left >= width + gap) { x = point.x - width - gap; y = point.y - 20; }
        else {
          x = Math.max(left, Math.min(point.x - width / 2, right - width));
          const below = bottom - point.y - gap, above = point.y - top - gap;
          const under = below >= height || below >= above;
          // Constrain the editor to one side of the fixed action. Clamping a
          // tall card across the point would put the button over its text.
          element.style.maxHeight = `${Math.max(0, under ? below : above)}px`;
          height = element.getBoundingClientRect().height;
          y = under ? point.y + gap : point.y - height - gap;
        }
        y = Math.max(top, Math.min(y, bottom - height));
        element.style.setProperty('--note-action-x', `${point.x - x}px`);
        element.style.setProperty('--note-action-y', `${point.y - y}px`);
        const action = element.querySelector<HTMLElement>('.pdf-note-pointer-action');
        if (action) action.style.visibility = point.x >= view.left && point.x <= view.right && point.y >= view.top && point.y <= view.bottom ? '' : 'hidden';
      }
      const origin = anchorLayer ? viewport.parentElement!.getBoundingClientRect() : page;
      element.style.left = `${x - origin.left}px`;
      element.style.top = `${y - origin.top}px`;
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    const observer = new ResizeObserver(schedule);
    observer.observe(layer); observer.observe(viewport); observer.observe(element);
    viewport.addEventListener('scroll', schedule); window.addEventListener('resize', schedule);
    place();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); viewport.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); };
  }, [card, enabled, preferredWidth, anchorLayer, rect[0], rect[1], rect[2], rect[3], actionPoint?.x, actionPoint?.y]);
}

export function NoteAttachButton({ number, ai = false, selected, disabled, destination, onClick }: {
  number: number; ai?: boolean; selected: boolean; disabled?: boolean; destination?: 'manuscript'; onClick: () => void;
}) {
  if (!destination) return <NoteSendButton quiet number={number} ai={ai} selected={selected} disabled={Boolean(disabled)} busy={false} onClick={onClick}/>;
  const label = selected ? t('Kept on manuscript') : t('Keep on manuscript');
  return <button type="button" className="icon-button pdf-note-attach" aria-label={label} title={label} disabled={disabled || selected} onClick={onClick}><Icon name={selected ? 'bookmarkFilled' : 'bookmark'} size={16}/></button>;
}

// The popover's main action sends the note to the task, like the chat
// composer's own send button; a note already there offers × to take it back out.
// Lists use the quiet form: the arrow without its blue disc until hovered.
export function NoteSendButton({ number, ai, selected, disabled, busy, quiet = false, onClick }: {
  number: number; ai: boolean; selected: boolean; disabled: boolean; busy: boolean; quiet?: boolean; onClick: () => void;
}) {
  return <button type="button" className={'note-send' + (quiet ? ' quiet' : '')} aria-label={ai ? t('Include suggestion {n} in this task', { n: number }) : t('Include note {n} in this task', { n: number })} aria-pressed={selected} title={selected ? ai ? t('Remove suggestion {n} from task', { n: number }) : t('Remove note {n} from task', { n: number }) : t('Quote in chat')} disabled={disabled} onClick={onClick}>
    {busy ? <span className="spinner light"/> : selected ? <Icon name="close" size={12}/> : <Icon name="arrowRight" size={15}/>}
  </button>;
}

export function NoteEditButton({ number, disabled, grouped, onEdit }: { number: number; disabled: boolean; grouped?: boolean; onEdit: React.MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" className={`icon-button pdf-note-edit-control${grouped ? ' group-note-edit' : ''}`} aria-label={t('Edit note {n}', { n: number })} title={t('Edit note')} disabled={disabled} onClick={onEdit}><Icon name="pencil" size={14}/></button>;
}

export function TaskRemoveButton({ number, ai, disabled, onClick }: { number: number; ai: boolean; disabled: boolean; onClick: () => void }) {
  const label = ai ? t('Remove suggestion {n} from task', { n: number }) : t('Remove note {n} from task', { n: number });
  return <button type="button" className="icon-button task-note-remove" aria-label={label} title={label} disabled={disabled} onClick={onClick}><Icon name="close" size={14}/></button>;
}

type CardNote = Pick<Annotation, 'comment' | 'group' | 'aiReview' | 'kind' | 'stamp'>;

// The text and action row belong to the card. Each reader owns the draft
// and decides when it is safe to leave the passage.
export function NoteCardText({ note, number, busy, onEdit, textRef, children }: {
  note: CardNote; number: number; busy: boolean; onEdit?: () => void; textRef?: Ref<HTMLParagraphElement>; children?: ReactNode;
}) {
  const deleting = note.kind === 'delete';
  const shown = deleting ? markText(note) : note.comment || (note.group ? t('Highlighted in {group}', { group: groupName(note.group) }) : '');
  return <>
    {note.stamp && <span className="pdf-note-stamp"><Icon name="spark" size={12}/>{note.stamp}</span>}
    {children || (!onEdit ? <p>{note.comment}</p> : <p ref={textRef} className="pdf-note-text note-edit-trigger" role="button" tabIndex={busy ? -1 : 0} aria-disabled={busy}
      aria-label={t('Edit note {n}: {comment}', { n: number, comment: shown })} title={deleting ? t('Give a replacement') : t('Edit note')} data-kind={note.kind}
      onClick={event => {
        const selection = viewOf(event.currentTarget).getSelection();
        if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
        if (!busy) onEdit();
      }}
      onKeyDown={event => { if (!busy && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onEdit(); } }}>{shown}</p>)}
  </>;
}

function NoteDeleteButton({ ai, number, busy, onDismiss }: { ai: boolean; number: number; busy: boolean; onDismiss: () => void }) {
  return <button type="button" className="icon-button pdf-note-delete" aria-label={ai ? t('Ignore suggestion {n}', { n: number }) : t('Delete note {n}', { n: number })} title={ai ? t('Ignore') : t('Delete note')} disabled={busy} onClick={onDismiss}><Icon name="trash" size={14}/></button>;
}

export function NoteCardTools({ note, number, busy, editing, onGroupChange, onEdit, onDismiss, destination,
  index = 0, total = 1, onPrevious, onNext, lead, children }: {
  note: CardNote; number: number; busy: boolean; editing: boolean; onGroupChange?: (group: NoteGroup | null) => void;
  onEdit?: () => void; onDismiss: () => void; destination?: 'manuscript';
  index?: number; total?: number; onPrevious?: () => void; onNext?: () => void; lead?: ReactNode; children: ReactNode;
}) {
  const ai = Boolean(note.aiReview);
  return <div className="pdf-note-tools">
    {lead}
    {note.aiReview && !destination && <span className="pdf-note-origin" title={t('AI suggestion')}>{AGENT_NAMES[note.aiReview.agent]}</span>}
    <span className="pdf-note-tools-space"/>
    {onGroupChange && <GroupPicker forNote value={note.group ?? null} onChange={onGroupChange} disabled={busy || editing}/>}
    {ai && total > 1 && <div className="pdf-suggestion-navigation"><button type="button" className="icon-button" aria-label={t('Previous suggestion')} title={t('Previous suggestion (←)')} aria-keyshortcuts="ArrowLeft" disabled={busy || index <= 0} onClick={onPrevious}><Icon name="chevronLeft" size={14}/></button><span aria-label={t('{current} of {total}', { current: index + 1, total })}>{index + 1}/{total}</span><button type="button" className="icon-button" aria-label={t('Next suggestion')} title={t('Next suggestion (→)')} aria-keyshortcuts="ArrowRight" disabled={busy || index >= total - 1} onClick={onNext}><Icon name="chevronRight" size={14}/></button></div>}
    {onEdit && !editing && <NoteEditButton number={number} disabled={busy} onEdit={onEdit}/>}
    <NoteDeleteButton ai={ai} number={number} busy={busy} onDismiss={onDismiss}/>
    {children}
  </div>;
}

// The PDF popover and reading list share the editor and actions. Floating cards
// also follow their text anchor and close when the reader clicks elsewhere.
export interface PdfNoteHandle { save: () => Promise<boolean> }
export function PdfNoteCard({ controller, note, number, index, total, selected, busy, error, draft, onDraftChange, onToggle, onDismiss, onClose, onPrevious, onNext, onSave, onGroupChange, onEditing, destination, inline = false, inTask = false, header, children, anchorLayer, actionPoint }: {
  controller?: Ref<PdfNoteHandle>;
  onGroupChange?: (group: NoteGroup | null) => void;
  /** Cropped pages clip their marks; the card floats above them in the scroll host. */
  anchorLayer?: HTMLElement;
  /** Pointer release, normalized to the original page. Keyboard/touch use the regular card. */
  actionPoint?: { x: number; y: number };
  destination?: 'manuscript'; inline?: boolean; inTask?: boolean; header?: ReactNode; children?: ReactNode;
  note: CardNote & Pick<Annotation, 'rect'> & { id?: string }; number: number; index: number; total: number; selected: boolean; busy: boolean; error: string;
  draft: string | null; onDraftChange: (draft: string | null) => void;
  onToggle?: () => void; onDismiss: () => void; onClose?: (restoreFocus?: boolean) => void; onPrevious?: () => void; onNext?: () => void;
  onSave: (comment: string, action: 'keep' | 'close' | 'quote') => Promise<boolean>; onEditing?: (editing: boolean) => void;
}) {
  const card = useRef<HTMLElement>(null), saving = useRef<Promise<boolean> | null>(null);
  const text = useRef<HTMLParagraphElement>(null), input = useRef<HTMLTextAreaElement>(null);
  const editing = draft !== null, ai = Boolean(note.aiReview);
  const editable = !ai || Boolean(onGroupChange);
  // A delete mark's text is an optional replacement; clearing it goes back to deleting.
  const deleting = note.kind === 'delete';
  const commentOptional = deleting || Boolean(note.group);
  // A new note is one line with its send button beside it. Escape or a click
  // elsewhere closes it (keeping any text), so it shows a discard button only
  // once there is text to discard.
  const compose = !inline && !note.id, send = !inline && !destination;
  const typeless = useTypelessNote(input, compose && editing && !busy);
  const pointerAction = compose && typeless.enabled ? actionPoint : undefined;
  const pointerConfirm = Boolean(draft?.trim());
  useEffect(() => { onEditing?.(editing); return () => onEditing?.(false); }, [editing, onEditing]);
  // Focus goes back to the text in the commit that shows it again. A frame
  // later is not enough: after a save the draft clears from a promise, and
  // React may render that only after the next frame.
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current || editing) return;
    refocus.current = false;
    text.current?.focus({ preventScroll: true });
  });
  function finish() { onDraftChange(null); refocus.current = true; }
  function edit() { if (!busy) onDraftChange(note.comment); }
  function close(restoreFocus = true) {
    if (inline) { onDraftChange(null); if (restoreFocus) refocus.current = true; }
    else onClose?.(restoreFocus);
  }
  async function save(action: 'keep' | 'close' | 'quote' = 'keep', restoreFocus = true): Promise<boolean> {
    if (typeless.pending.current) return false;
    if (saving.current) return saving.current;
    if (busy) return false;
    const pending = (async () => {
      const comment = draft?.trim();
      // A group highlight and a deletion mark can stand on their own.
      if (editing && !comment && !commentOptional) { if (action === 'close') close(restoreFocus); return true; }
      // Adding a note to the task closes its popover, so the card itself seems
      // to fly there; taking one out keeps it open for the copy to land on.
      const adding = action === 'quote' && !destination && !selected;
      const flight = action === 'quote' && !destination && !inTask && card.current ? adding ? noteToTask(card.current) : note.id ? noteFromTask(note.id, card.current) : null : null;
      if (editing && (comment || '') !== note.comment) {
        if (!await onSave(comment || '', action)) return false;
      } else if (action === 'quote') onToggle?.();
      flight?.();
      if (action === 'close' || (adding && !inline)) { onDraftChange(null); close(restoreFocus); }
      else if (editing) finish();
      return true;
    })();
    saving.current = pending;
    try { return await pending; }
    finally { saving.current = null; }
  }
  useImperativeHandle(controller, () => ({ save: () => save('close', false) }));
  useEffect(() => {
    if (inline && !editing) return;
    const element = card.current!, doc = element.ownerDocument, view = viewOf(element) as typeof window;
    const outside = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const path = event.composedPath();
      if (!path.includes(element)) { void save('close', false); return; }
      // In a list the editor is only the text, so the rest of the card counts
      // as elsewhere too; its own buttons save as part of what they do.
      if (inline && editing && !path.includes(input.current!) && !path.some(node => node instanceof view.Element && node.matches('.pdf-note-tools button'))) void save('close', false);
    };
    const escape = (event: KeyboardEvent) => {
      if (inline && !element.contains(doc.activeElement)) return;
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const dialog = event.target instanceof view.Element ? event.target.closest('dialog,[role="dialog"],[role="menu"],[role="listbox"]') : null;
      if (dialog && dialog !== element) return;
      event.preventDefault(); event.stopPropagation();
      void save('close', element.contains(doc.activeElement));
    };
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('keydown', escape, true);
    return () => { doc.removeEventListener('pointerdown', outside, true); doc.removeEventListener('keydown', escape, true); };
  }, [inline, editing, draft, busy, note.comment, onClose, onSave, onToggle, onDraftChange]);
  useLayoutEffect(() => {
    const element = input.current;
    if (element) { element.focus({ preventScroll: true }); element.setSelectionRange(element.value.length, element.value.length); }
  }, [editing]);
  useLayoutEffect(() => {
    const element = input.current;
    if (element) { element.style.height = '0'; element.style.height = `${element.scrollHeight}px`; }
  }, [draft]);
  usePdfNotePosition(card, note.rect, noteCardWidth(ai), !inline, anchorLayer, pointerAction);
  // Enter in the popover sends, like the arrow; a note already in the chat
  // just saves, and the library keeps Enter for saving edits in place.
  const enterAction = !inline && !destination && !selected ? 'quote' : 'keep';
  useLayoutEffect(() => { if (!inline && (!input.current || input.current.disabled)) card.current?.focus({ preventScroll: true }); }, [inline, note.id]);

  const deleteButton = <NoteDeleteButton ai={ai} number={number} busy={busy} onDismiss={onDismiss}/>;
  const sendButton = send && <NoteSendButton number={number} ai={ai} selected={selected} busy={busy} disabled={busy || typeless.sending || (editing && !draft.trim() && !commentOptional)} onClick={() => void save('quote')}/>;
  const content = <section ref={card} className={'pdf-note-card ' + (ai ? 'pdf-suggestion' : 'pdf-personal-note') + (inline ? ' pdf-note-inline' : '') + (compose ? ' pdf-note-compose' : '') + (pointerAction ? ' pdf-note-pointer' : '')} role={inline ? 'group' : 'dialog'} aria-modal={inline ? undefined : false} aria-label={ai ? t('AI suggestion {n}', { n: number }) : t('PDF note {n}', { n: number })} tabIndex={inline ? undefined : -1}>
    {header}
    <div className="pdf-note-content"><div className="pdf-suggestion-body">
      <NoteCardText note={note} number={number} busy={busy} onEdit={editable ? edit : undefined} textRef={text}>
        {editing && <textarea ref={input} id={typeless.inputId} className="pdf-note-input" aria-label={deleting ? t('Replacement for mark {n}', { n: number }) : t('Edit note {n}', { n: number })} placeholder={deleting ? t('Replace with… (leave empty to delete)') : t('Write a note…')} value={draft} rows={1} readOnly={busy} onChange={event => onDraftChange(event.target.value)} onKeyDown={event => { if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void save(enterAction); } }}/>}
      </NoteCardText>
    </div>{compose ? <div className="pdf-note-compose-tools">{(!pointerAction || pointerConfirm) && typeless.button}{draft?.trim() && deleteButton}{!pointerAction && sendButton}</div> : !inline && (ai || !send) && <button type="button" className="icon-button pdf-note-close" aria-label={ai ? t('Close suggestion') : t('Close note')} title={ai ? t('Close suggestion') : t('Close note')} disabled={busy} onClick={() => void save('close')}>{busy ? <span className="spinner"/> : <Icon name="close" size={14}/>}</button>}</div>
    {pointerAction && <div className="pdf-note-pointer-action" onClickCapture={event => { if (event.detail > 1) event.stopPropagation(); }}>{pointerConfirm ? sendButton : typeless.button}</div>}
    {typeless.hint}
    {children}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {!compose && <NoteCardTools note={note} number={number} busy={busy} editing={editing} onGroupChange={onGroupChange}
      onEdit={editable ? edit : undefined} onDismiss={onDismiss} destination={destination}
      index={index} total={total} onPrevious={onPrevious} onNext={onNext}>
      {/* In the task every note is included, so its card only offers × to take it out. */}
      {inTask ? <TaskRemoveButton number={number} ai={ai} disabled={busy || (editing && !draft.trim() && !commentOptional)} onClick={() => void save('quote')}/>
        : send ? sendButton : <NoteAttachButton number={number} ai={ai} selected={selected} disabled={busy || (editing && !draft.trim() && !commentOptional)} destination={destination} onClick={() => {
        // Keep keyboard navigation available while this button becomes disabled.
        if (destination && !inline) card.current?.focus({ preventScroll: true });
        void save('quote');
      }}/>}
    </NoteCardTools>}
  </section>;
  const host = anchorLayer?.closest('.pdf-container,.document-scroll')?.parentElement;
  return host ? createPortal(content, host) : content;
}
