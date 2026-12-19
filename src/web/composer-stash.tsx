import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Skill } from '../shared.ts';
import { locale, t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import { viewOf } from './owner-window.ts';
import { storageKey } from './storage.ts';
import {
  getComposerStashStore,
  stashEntrySnippet,
  type ComposerStashEntry,
  type ComposerStashStore,
} from './composer-stash.ts';
import './composer-stash.css';

export function useComposerStash(key: string): {
  readonly store: ComposerStashStore;
  readonly entries: readonly ComposerStashEntry[];
} {
  const store = useMemo(() => getComposerStashStore(key), [key]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const scoped = storageKey(key);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === scoped || event.key === key) {
        store.syncFromStorage();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key, store]);

  return { store, entries: snapshot.entries };
}

function relativeStashTime(timestamp: number): string {
  const elapsedMs = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return t('just now');
  if (minutes < 60) return t('{n}m', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{n}h', { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t('{n}d', { n: days });
  return new Date(timestamp).toLocaleDateString(locale(), { month: 'short', day: 'numeric' });
}

export const ComposerStashBadge = memo(function ComposerStashBadge({
  count,
  menuOpen,
  menuId,
  pulseKey,
  onToggleMenu,
}: {
  count: number;
  menuOpen: boolean;
  menuId: string;
  pulseKey: number;
  onToggleMenu: () => void;
}) {
  if (count === 0) return null;
  const pulsed = pulseKey > 0;
  return (
    <div className="composer-stash-bar">
      <button
        type="button"
        className={
          'composer-stash-badge' +
          (menuOpen ? ' is-open' : '') +
          (pulsed ? (pulseKey % 2 === 0 ? ' pulse-alt' : ' pulse') : '')
        }
        data-prompt-stash-badge="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        aria-label={tn(
          count,
          'Stashed drafts: {n}. Open stash.',
          'Stashed drafts: {n}. Open stash.',
        )}
        onPointerDown={event => event.preventDefault()}
        onClick={onToggleMenu}
      >
        <Icon name="bookmark" size={13} />
        <span>{t('Stash')}</span>
        <span
          key={pulseKey}
          className={'composer-stash-count' + (pulsed ? ' is-pulsed' : '')}
        >
          {count}
        </span>
      </button>
    </div>
  );
});

export const ComposerStashMenu = memo(function ComposerStashMenu({
  id,
  entries,
  skills,
  hasCurrentDraft,
  composerFormRef,
  inputRef,
  onRestore,
  onDelete,
  onClose,
}: {
  id: string;
  entries: readonly ComposerStashEntry[];
  skills?: readonly Skill[];
  hasCurrentDraft: boolean;
  composerFormRef: RefObject<HTMLFormElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onRestore: (entry: ComposerStashEntry) => void;
  onDelete: (entry: ComposerStashEntry) => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(entries[0]?.id ?? null);
  const highlightedEntry = entries.find(entry => entry.id === highlightedId) ?? entries[0] ?? null;

  const latestRef = useRef({
    entries,
    highlightedEntry,
    onRestore,
    onDelete,
    onClose,
    composerFormRef,
    inputRef,
  });
  latestRef.current = {
    entries,
    highlightedEntry,
    onRestore,
    onDelete,
    onClose,
    composerFormRef,
    inputRef,
  };

  useEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer) return;
    const view = viewOf(drawer);
    const doc = drawer.ownerDocument;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (drawer.contains(target) || target?.closest?.('[data-prompt-stash-badge="true"]')) {
        return;
      }
      latestRef.current.onClose();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const current = latestRef.current;
      const target = event.target as Element | null;
      if (!target) return;
      const insideScope =
        target === doc.body ||
        drawer.contains(target) ||
        Boolean(target.closest?.('[data-prompt-stash-badge="true"]')) ||
        Boolean(current.composerFormRef.current?.contains(target));
      if (!insideScope) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        current.onClose();
        current.inputRef.current?.focus({ preventScroll: true });
        return;
      }

      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        if (!current.entries.length) return;
        event.preventDefault();
        event.stopPropagation();
        const idx = current.entries.findIndex(item => item.id === current.highlightedEntry?.id);
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const base = idx >= 0 ? idx : offset === 1 ? -1 : 0;
        const nextIdx = (base + offset + current.entries.length) % current.entries.length;
        const nextEntry = current.entries[nextIdx];
        if (nextEntry) {
          setHighlightedId(nextEntry.id);
          const btn = drawer.querySelectorAll<HTMLButtonElement>('[data-stash-restore]')[nextIdx];
          btn?.scrollIntoView({ block: 'nearest' });
          if (drawer.contains(doc.activeElement)) btn?.focus({ preventScroll: true });
        }
        return;
      }

      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        if (drawer.contains(target) && target.closest('[data-stash-delete]')) return;
        if (!current.highlightedEntry) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) current.onRestore(current.highlightedEntry);
        return;
      }

      if (event.key === 'Backspace' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        if (!current.highlightedEntry) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) current.onDelete(current.highlightedEntry);
      }
    };

    doc.addEventListener('pointerdown', onPointerDown, true);
    view.addEventListener('keydown', onKeyDown, true);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      view.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const skillNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of skills ?? []) map.set(item.id, item.name);
    return map;
  }, [skills]);

  return (
    <div
      ref={drawerRef}
      id={id}
      tabIndex={-1}
      className="composer-stash-menu"
      data-composer-stash-drawer="true"
    >
      <button
        type="button"
        className="composer-stash-menu-header"
        aria-label={t('Close stash')}
        aria-expanded="true"
        onPointerDown={event => event.preventDefault()}
        onClick={() => {
          onClose();
          inputRef.current?.focus({ preventScroll: true });
        }}
      >
        <span className="composer-stash-menu-title">
          <Icon name="bookmark" size={13} />
          <span>{t('Stash')}</span>
        </span>
        <span className="composer-stash-menu-header-right">
          <span className="composer-stash-count">{entries.length}</span>
          <Icon name="chevronDown" size={14} />
        </span>
      </button>
      <ul className="composer-stash-list" role="list" aria-label={t('Stashed drafts')}>
        {entries.map(entry => {
          const pastedCount = entry.pasted?.length ?? 0;
          const skillLabel = entry.skillId ? (skillNameById.get(entry.skillId) ?? entry.skillId) : null;
          const rawSnippet = stashEntrySnippet(entry);
          const snippet =
            rawSnippet ||
            (pastedCount > 0
              ? tn(pastedCount, '{n} pasted block', '{n} pasted blocks')
              : skillLabel || t('(empty)'));
          const isHighlighted = highlightedEntry?.id === entry.id;
          return (
            <li
              key={entry.id}
              className={'composer-stash-row' + (isHighlighted ? ' is-highlighted' : '')}
              data-stash-entry={entry.id}
              data-highlighted={isHighlighted ? 'true' : undefined}
              onMouseMove={() => {
                if (highlightedId !== entry.id) setHighlightedId(entry.id);
              }}
              onFocus={() => setHighlightedId(entry.id)}
            >
              <button
                type="button"
                className="composer-stash-restore"
                data-stash-restore={entry.id}
                aria-label={
                  hasCurrentDraft
                    ? t('Swap with stashed draft: {snippet}', { snippet })
                    : t('Restore stashed draft: {snippet}', { snippet })
                }
                onPointerDown={event => event.preventDefault()}
                onClick={() => onRestore(entry)}
              >
                <span className="composer-stash-row-icon" aria-hidden="true">
                  <Icon name="paper" size={13} />
                </span>
                <span className="composer-stash-snippet">{snippet}</span>
              </button>
              <span className="composer-stash-meta">
                {skillLabel && <span className="composer-stash-tag">{skillLabel}</span>}
                {pastedCount > 0 && (
                  <span className="composer-stash-tag">
                    {tn(pastedCount, '{n} paste', '{n} pastes')}
                  </span>
                )}
                <time
                  className="composer-stash-time"
                  dateTime={new Date(entry.createdAt).toISOString()}
                >
                  {relativeStashTime(entry.createdAt)}
                </time>
                <span className="composer-stash-restore-pill" aria-hidden="true">
                  {hasCurrentDraft ? t('Swap') : t('Restore')}
                </span>
                <button
                  type="button"
                  className="icon-button composer-stash-delete"
                  data-stash-delete={entry.id}
                  aria-label={t('Delete stashed draft')}
                  title={t('Delete')}
                  onPointerDown={event => event.preventDefault()}
                  onClick={() => onDelete(entry)}
                >
                  <Icon name="close" size={13} />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
});
