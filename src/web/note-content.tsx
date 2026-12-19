import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import { noteLocation } from './note-location.ts';
import { quotedReviewers } from '../notes.ts';
import type { MarkKind, NoteSummary } from '../shared.ts';

// A delete mark's text says what happens to the marked passage.
export const markText = (note: { kind?: MarkKind; comment: string }) => note.kind === 'delete' ? note.comment.trim() ? t('Replace with: {text}', { text: note.comment.trim() }) : t('Delete this text') : note.comment;
export function NoteQuote({ text, kind }: { text: string; kind?: MarkKind }) {
  return <div className="note-quote">
    <blockquote className="note-quote-text" data-kind={kind} aria-label={t('Quoted text')}>{text || t('Marked region')}</blockquote>
  </div>;
}

export function NoteBody({ children }: { children: ReactNode }) {
  return <div className="note-body" role="group" aria-label={t('Your note')}>
    {children}
  </div>;
}

export function SubmittedNoteContent({ note, index, children }: { note: NoteSummary; index: number; children?: ReactNode }) {
  const speaker = note.chat ? (note.chat.speaker === 'You' ? t('You') : note.chat.speaker) : '';
  const source = note.chat ? 'chat' : 'document';
  // Text a reviewer wrote names them, so quoting it again in Chat keeps it theirs:
  // a reviewer note's comment, and a chat excerpt that quoted a reviewer's comment.
  // Such an excerpt may mix their words with others', so any part of it names them.
  // Messages read back from their text have no chat place, only the "Chat ·" heading.
  const quoting = source === 'chat' || /^Chat (?:·|-) /i.test(note.where) ? quotedReviewers(note) : [];
  // The location names a reviewer too, in their note's heading or the one quoting them.
  const named = [...(note.reviewer ? [note.reviewer.name] : []), ...quoting];
  return <>
    <div className="sent-note-excerpt" data-source={source}>
      <div className="sent-note-heading" data-source={source}>
        <span className="sent-note-where">
          <span className="sent-note-number" aria-hidden="true">{index + 1}</span>
          <span className="sent-note-location" data-reviewers={named.length ? JSON.stringify(named) : undefined}>{note.chat
            ? <><span className="sent-note-source">{t('Chat')}</span><span className="sent-note-speaker">{speaker}</span></>
            : noteLocation(note.where)}</span>
        </span>
        {children}
      </div>
      {note.quote ? <blockquote data-kind={note.kind} data-source={source} data-reviewers={quoting.length ? JSON.stringify(quoting) : undefined}>{note.quote}</blockquote> : <span className="sent-note-region">{t('Marked region')}</span>}
    </div>
    {(note.comment || note.kind === 'delete' || note.stamp) && <p data-reviewers={note.reviewer ? JSON.stringify([note.reviewer.name]) : undefined}>{note.stamp && <span className="pdf-note-stamp"><Icon name="spark" size={12}/>{note.stamp}</span>}{markText(note)}</p>}
  </>;
}

// A PDF rejection can happen with both the drawer and the Chat row unmounted.
export function renderSubmittedNote(card: HTMLElement, note: NoteSummary, index: number) {
  const root = createRoot(card);
  flushSync(() => root.render(<SubmittedNoteContent note={note} index={index}/>));
  return () => root.unmount();
}
