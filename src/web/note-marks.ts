import type { CSSProperties } from 'react';
import { noteReviewer } from '../note-authors.ts';
import type { Annotation, InFlightMark } from '../shared.ts';
import { t } from './i18n.ts';
import { groupName } from './note-groups.tsx';

export type Rect = Annotation['rect'];

// Number tags sit in the page margin level with the first marked line, on the
// side nearer the mark. Narrow pages stack colliding numbers down the margin;
// wider pages have room for named quick notes and horizontal groups.
// A reviewer's initials add 17px before the number.
const tagWidth = (name?: string, avatar = false) => (name ? 30 + [...name].reduce((width, letter) => width + (letter.charCodeAt(0) > 0x2e80 ? 12 : 7), 0) : 20) + (avatar ? 17 : 0);

export function tagSpots(tags: { rect: Rect; name?: string; avatar?: boolean }[], narrowHeight?: number): CSSProperties[] {
  if (narrowHeight) {
    const spots = tags.map(({ rect }) => ({ side: (rect[0] + rect[2]) / 2 > 0.5 ? 'right' : 'left', top: (rect[1] + rect[3]) / 2 * narrowHeight }));
    for (const side of ['left', 'right']) {
      const column = spots.filter(spot => spot.side === side).sort((a, b) => a.top - b.top);
      // Keep 20px markers apart, including notes on nearby wrapped lines.
      for (let i = 0; i < column.length; i++) column[i].top = Math.max(column[i].top, i ? column[i - 1].top + 24 : 10);
      for (let i = column.length - 1; i >= 0; i--) column[i].top = Math.min(column[i].top, i < column.length - 1 ? column[i + 1].top - 24 : narrowHeight - 10);
    }
    return spots.map(spot => ({ [spot.side]: 8, top: `${spot.top / narrowHeight * 100}%` }) as CSSProperties);
  }
  const placed: { side: 'left' | 'right'; top: number; width: number }[] = [];
  return tags.map(({ rect, name, avatar }) => {
    const side: 'left' | 'right' = (rect[0] + rect[2]) / 2 > 0.5 ? 'right' : 'left', top = (rect[1] + rect[3]) / 2;
    const offset = placed.filter(spot => spot.side === side && Math.abs(spot.top - top) < 0.015).reduce((sum, spot) => sum + spot.width + 4, 0);
    placed.push({ side, top, width: tagWidth(name, avatar) });
    return { [side]: 8 + offset, top: `${top * 100}%` } as CSSProperties;
  });
}

function markLabel(note: Annotation, label: number) {
  if (note.aiReview) return t('Suggestion {n}: {comment}', { n: label, comment: note.comment });
  if (note.stamp) return t('Quick note {n}: {name}', { n: label, name: note.stamp });
  if (note.kind === 'delete') return note.comment ? t('Replacement {n}: {text}', { n: label, text: note.comment }) : t('Deletion {n}', { n: label });
  return t('Note {n}: {comment}', { n: label, comment: note.group ? groupName(note.group) : note.comment });
}

// The hover text: a color group's name stands for its notes, a reviewer's name leads theirs.
export function tagTitle(note: Annotation) {
  const author = noteReviewer(note), text = note.group ? t('Annotation groups') : note.comment;
  return author ? [author.name, text].filter(Boolean).join(' · ') : text;
}

export function tagLabel(note: Annotation, label: number) {
  const author = noteReviewer(note);
  return author ? `${markLabel(note, label)} · ${t('from {name}', { name: author.name })}` : markLabel(note, label);
}

export function flightStatus(mark: InFlightMark) {
  if (mark.status === 'reviewing' || mark.ready) return t('Ready for review');
  if (mark.status === 'waiting_input') return t('Needs your reply');
  if (mark.status === 'interrupted') return t('Paused');
  if (mark.status === 'failed' || mark.status === 'uncertain') return t('Needs attention');
  return t('Running');
}
