import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './color-picker.css';

// Word-style color picker: theme colours with lighter/darker variants,
// standard colours, recently used colours, automatic/no colour, and a custom
// colour input. Shared by text colour, shading, cell background and borders.

const THEME_BASES = ['#FFFFFF', '#000000', '#E7E6E6', '#44546A', '#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47'];
const STANDARD = ['#C00000', '#FF0000', '#FFC000', '#FFFF00', '#92D050', '#00B050', '#00B0F0', '#0070C0', '#002060', '#7030A0'];
const RECENT_KEY = 'papilot:recent-colors';
const MAX_RECENT = 8;

function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
}
function rgbToHex(rgb: [number, number, number]) {
  return '#' + rgb.map(value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function mix(hex: string, target: [number, number, number], amount: number) {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  return rgbToHex([rgb[0] + (target[0] - rgb[0]) * amount, rgb[1] + (target[1] - rgb[1]) * amount, rgb[2] + (target[2] - rgb[2]) * amount]);
}
const themeColor = (base: string, level: number) => level === 4 ? mix(base, [0, 0, 0], 0.25) : mix(base, [255, 255, 255], [0.8, 0.6, 0.4, 0][level] ?? 0);
const THEME_ROWS = Array.from({ length: 5 }, (_, row) => THEME_BASES.map(base => themeColor(base, row)));

function readRecent(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((value): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)).slice(0, MAX_RECENT) : [];
  } catch { return []; }
}
function rememberColor(color: string) {
  const hex = color.startsWith('#') ? color.toUpperCase() : `#${color.toUpperCase()}`;
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
  const next = [hex, ...readRecent().filter(value => value.toUpperCase() !== hex)].slice(0, MAX_RECENT);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore storage failures */ }
}
function normalizeHex(value: string) {
  const clean = value.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return '#' + clean.toUpperCase();
}

export function WordColorPalette({ value, autoLabel, allowAuto = true, onPick }: {
  value?: string | null;
  autoLabel?: string;
  allowAuto?: boolean;
  onPick: (color: string | null) => void;
}) {
  const [recent, setRecent] = useState<string[]>(() => readRecent());
  const [hex, setHex] = useState(() => normalizeHex(value || '') || '');
  const pick = (color: string | null) => {
    if (color) { rememberColor(color); setRecent(readRecent()); }
    onPick(color);
  };
  const current = normalizeHex(value || '') || '#000000';
  const swatch = (color: string, row: number, col: number, label?: string) => <button key={`${row}-${col}-${color}`} type="button" className={'wc-swatch' + (normalizeHex(value || '') === color ? ' active' : '')}
    style={{ backgroundColor: color }} title={label || color} aria-label={label || color} onMouseDown={event => event.preventDefault()} onClick={() => pick(color)}/>;
  return <div className="word-color-palette" role="group" aria-label={t('Color picker')}>
    <div className="wc-heading">{t('Theme colors')}</div>
    <div className="wc-theme-grid" role="group" aria-label={t('Theme colors')}>
      {THEME_ROWS.map((row, rowIndex) => row.map((color, colIndex) => swatch(color, rowIndex, colIndex)))}
    </div>
    <div className="wc-heading">{t('Standard colors')}</div>
    <div className="wc-row" role="group" aria-label={t('Standard colors')}>
      {STANDARD.map((color, index) => swatch(color, 100, index))}
    </div>
    {recent.length > 0 && <>
      <div className="wc-heading">{t('Recent colors')}</div>
      <div className="wc-row" role="group" aria-label={t('Recent colors')}>
        {recent.map((color, index) => swatch(color, 200, index))}
      </div>
    </>}
    <div className="wc-custom-row">
      {allowAuto && <button type="button" className="wc-auto" onMouseDown={event => event.preventDefault()} onClick={() => pick(null)}>
        <span className="wc-none" aria-hidden="true"/><span>{autoLabel || t('Automatic')}</span>
      </button>}
      <label className="wc-more" title={t('More colors…')}>
        <span>{t('More colors…')}</span>
        <input type="color" aria-label={t('More colors…')} value={current} onMouseDown={event => event.stopPropagation()}
          onChange={event => pick(event.target.value.toUpperCase())}/>
      </label>
    </div>
    <form className="wc-hex-row" onSubmit={event => {
      event.preventDefault();
      const color = normalizeHex(hex);
      if (color) pick(color);
    }}>
      <label htmlFor={undefined}>{t('Hex color')}</label>
      <input className="wc-hex" aria-label={t('Hex color')} placeholder="#RRGGBB" value={hex} maxLength={7}
        onChange={event => setHex(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}/>
      <button type="submit" className="ve-tool text" onMouseDown={event => event.preventDefault()}>{t('Apply')}</button>
    </form>
  </div>;
}

export function ColorMenu({ label, title, value, autoLabel, allowAuto = true, onChange, className }: {
  label?: string;
  title?: string;
  value?: string | null;
  autoLabel?: string;
  allowAuto?: boolean;
  onChange: (color: string | null) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Escape') return;
      if (event.type === 'pointerdown' && wrap.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', close, true);
    return () => { document.removeEventListener('pointerdown', close, true); document.removeEventListener('keydown', close, true); };
  }, [open]);
  const color = normalizeHex(value || '');
  return <span ref={wrap} className={'word-color-menu ' + (className || '')}>
    <button type="button" className={'wc-trigger' + (open ? ' active' : '')} aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
      title={title || label || t('Color')} onMouseDown={event => event.preventDefault()}
      onClick={() => setOpen(current => !current)}>
      <span className="wc-trigger-icon"><Icon name="palette" size={14}/></span>
      <span className="wc-trigger-swatch" style={{ backgroundColor: color || 'transparent' }} aria-hidden="true">{!color && <i className="wc-none"/>}</span>
      {label && <span className="wc-trigger-label">{label}</span>}
      <Icon name="chevronDown" size={11}/>
    </button>
    {open && <div id={id} className="wc-popover" role="dialog" aria-label={title || label || t('Color')}>
      <WordColorPalette value={value} autoLabel={autoLabel} allowAuto={allowAuto} onPick={next => { onChange(next); setOpen(false); }}/>
    </div>}
  </span>;
}
