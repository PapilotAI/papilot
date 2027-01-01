import { useEffect, useLayoutEffect, useState } from 'react';
import { readStorage, removeStorage, THEME_STORAGE_KEY, writeStorage } from './storage.ts';

export type ShareThemeOverride = 'light' | 'dark' | null;
export type ShareResolvedTheme = 'light' | 'dark';

function readStoredOverride(): ShareThemeOverride {
  const value = readStorage(THEME_STORAGE_KEY);
  return value === 'light' || value === 'dark' ? value : null;
}

function systemIsDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyDocumentTheme(override: ShareThemeOverride, resolved: ShareResolvedTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = resolved;
  const schemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (schemeMeta) schemeMeta.content = override ?? 'light dark';
  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])')
    ?? document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) themeMeta.content = resolved === 'dark' ? '#000000' : '#fcfcfc';
}

// Follows Modern Web Guidance `dark-mode` + `dark-mode-toggle` two-state toggle:
// defaults to system preference, toggles opposite of rendered scheme, removes
// the stored override when returning to match the current system preference,
// and never retroactively clears a stored override when the OS switches.
export function useShareTheme() {
  const [override, setOverride] = useState<ShareThemeOverride>(() => readStoredOverride());
  const [darkSystem, setDarkSystem] = useState<boolean>(() => systemIsDark());
  const resolved: ShareResolvedTheme = override ?? (darkSystem ? 'dark' : 'light');

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onMedia = () => setDarkSystem(media.matches);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) {
        setOverride(readStoredOverride());
      }
    };
    onMedia();
    media.addEventListener('change', onMedia);
    window.addEventListener('storage', onStorage);
    return () => {
      media.removeEventListener('change', onMedia);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useLayoutEffect(() => {
    applyDocumentTheme(override, resolved);
  }, [override, resolved]);

  function toggle() {
    const target: ShareResolvedTheme = resolved === 'dark' ? 'light' : 'dark';
    const system: ShareResolvedTheme = systemIsDark() ? 'dark' : 'light';
    if (target === system) {
      removeStorage(THEME_STORAGE_KEY);
      setOverride(null);
    } else {
      writeStorage(THEME_STORAGE_KEY, target);
      setOverride(target);
    }
  }

  return { override, resolved, toggle };
}
