import type { CSSProperties } from 'react';
import { authorHue, authorInitials, contrastOn, type NoteAuthorFacet } from '../note-authors.ts';
import type { Author } from '../shared.ts';
import { ChipSelect } from './chip-select.tsx';
import { t, tn } from './i18n.ts';
import './note-author.css';

// Initials on a color that follows the author's id; never a remote image.
export const authorColor = (author: Author) => author.color ?? `oklch(50% 0.11 ${authorHue(author)})`;

export function NoteAuthorAvatar({ author, size = 'sm' }: { author: Author; size?: 'xs' | 'sm' }) {
  const style = { background: authorColor(author), color: author.color ? contrastOn(author.color) : '#ffffff' } as CSSProperties;
  return <span className={'note-author-avatar ' + size} aria-hidden="true" style={style}>{authorInitials(author.name)}</span>;
}

export function NoteAuthorChip({ author }: { author: Author }) {
  // A reviewer who signed in is named with the verified address of their account.
  return <span className="note-author-chip" data-author-kind={author.kind} title={author.email ? `${author.name} <${author.email}>` : author.name}>
    <NoteAuthorAvatar author={author}/>
    <span className="note-author-name">{author.name}</span>
  </span>;
}

// Narrows the notes list to one person's notes. Shown only when a paper's
// notes have more than one author.
export function NoteAuthorFilter({ facets, value, onChange }: { facets: NoteAuthorFacet[]; value: string | null; onChange: (key: string | null) => void }) {
  const all = facets.reduce((sum, facet) => sum + facet.count, 0);
  const options = [
    { value: '', label: t('All authors'), detail: tn(all, '{n} note', '{n} notes') },
    ...facets.map(facet => ({
      value: facet.key,
      label: facet.author ? facet.author.name : t('You'),
      detail: tn(facet.count, '{n} note', '{n} notes'),
      ...(facet.author ? { swatch: authorColor(facet.author) } : {}),
    })),
  ];
  return <ChipSelect className="note-author-filter" label={t('Show notes by')} value={value ?? ''} options={options} onChange={next => onChange(next || null)}/>;
}
