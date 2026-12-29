import type { Ref } from 'react';
import { Icon } from '../icons.tsx';
import { t } from '../i18n.ts';
import { formatWhen, type VersionOption } from './comment-model.ts';

/**
 * Which version of the paper is on screen, and the others that can be opened. A native select: the browser draws its
 * list, which is the system's picker on a phone. Its options say when each version was shared and which is the
 * latest; the toolbar has room for the version's number only, so that is what shows, with the select over it.
 */
export function VersionMenu({ options, shown, opening, selectRef, onOpen }: {
  options: VersionOption[];
  shown: number;
  /** The version being downloaded to be shown next. */
  opening: number | null;
  selectRef: Ref<HTMLSelectElement>;
  onOpen: (version: number) => void;
}) {
  if (options.length < 2) return null;
  const value = opening ?? shown;
  const days = options.map(option => formatWhen(option.createdAt));
  return (
    <div className="share-version" aria-busy={opening !== null ? 'true' : undefined}>
      {/* A phone's toolbar has room for the short form only. */}
      <span className="share-version-name" aria-hidden="true">{t('Version {n}', { n: value })}</span>
      <span className="share-version-short" aria-hidden="true">{t('v{n}', { n: value })}</span>
      {opening !== null ? <span className="spinner" aria-hidden="true"/> : <Icon name="chevronDown" size={12}/>}
      <select ref={selectRef} aria-label={t('Version')} title={t('Version')} value={value} onChange={event => onOpen(Number(event.target.value))}>
        {options.map((option, index) => {
          const name = option.latest ? t('Version {n} (latest)', { n: option.version }) : t('Version {n}', { n: option.version });
          // Two versions shared on one day tell apart by the time.
          const when = days.filter(day => day === days[index]).length > 1 ? formatWhen(option.createdAt, true) : days[index];
          return <option key={option.version} value={option.version} disabled={!option.openable}>{when ? `${name} · ${when}` : name}</option>;
        })}
      </select>
    </div>
  );
}
