import fs from 'node:fs';
import path from 'node:path';

// The workspace opens part of itself, such as the source editor, in a blank
// window of its own named with this prefix (src/web/popout-window.ts), to
// put on another display. The app gives it a normal frame and opens it where
// it was last closed, on a display that is still connected.
export const POPOUT_PREFIX = 'papilot-popout-';
export type Bounds = { x: number; y: number; width: number; height: number };

export const isPopout = (url: string, frameName: string) => url === 'about:blank' && frameName.startsWith(POPOUT_PREFIX) && frameName.length <= 200;
// A group of side panels floating in a window of its own (panel-groups.tsx).
// On macOS it has no title bar: its tabs are the window's top, with the
// traffic lights at their start, centred on a toolbar's height at the
// interface size. Windows and Linux keep the system frame.
export const slimPopout = (frameName: string, platform: string) => platform === 'darwin' && frameName.startsWith(POPOUT_PREFIX + 'dock-');
export const TOOLBAR_HEIGHT = 44;
export const trafficLights = (zoom: number) => ({ x: 14, y: Math.max(0, Math.round((TOOLBAR_HEIGHT * zoom - 14) / 2)) });

// An interface size the workspace chose (INTERFACE_SIZES in src/web/appearance.ts).
export const isZoom = (value: unknown): value is number => typeof value === 'number' && value >= 1 && value <= 2;

const valid = (value: unknown): value is Bounds => Boolean(value) && typeof value === 'object'
  && ['x', 'y', 'width', 'height'].every(key => Number.isFinite((value as Record<string, unknown>)[key]))
  && (value as Bounds).width > 0 && (value as Bounds).height > 0;

// The saved place, when enough of it is on a display's work area to grab its
// title bar, no larger than that display; otherwise the window opens where
// the system puts it.
export function placeOnDisplays(saved: unknown, areas: Bounds[]): Bounds | undefined {
  if (!valid(saved)) return undefined;
  const area = areas.find(area => {
    const width = Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x);
    const top = saved.y >= area.y && saved.y < area.y + area.height - 40;
    return width >= 120 && top;
  });
  if (!area) return undefined;
  return { x: Math.round(saved.x), y: Math.round(saved.y), width: Math.round(Math.min(saved.width, area.width)), height: Math.round(Math.min(saved.height, area.height)) };
}

// Resolves BrowserWindow bounds from window.open features, zoom, and saved
// bounds. Width and height come from CSS pixels (scaled by zoom); left and top
// come from screen coordinates (unscaled) and are checked against displays so
// a drop never opens an unreachable window.
export function popoutBounds(features: string, zoom: number, saved: unknown, areas: Bounds[]): Partial<Bounds> {
  const asked = (name: string) => { const value = new RegExp(`(?:^|,)${name}=(-?\\d+)`).exec(features); return value ? Number(value[1]) : undefined; };
  const x = asked('left'), y = asked('top');
  const rawWidth = asked('width'), rawHeight = asked('height');
  const width = rawWidth !== undefined ? Math.round(rawWidth * zoom) : undefined;
  const height = rawHeight !== undefined ? Math.round(rawHeight * zoom) : undefined;
  const size = width !== undefined && height !== undefined ? { width, height } : {};
  if (x !== undefined && y !== undefined) {
    return placeOnDisplays({ x, y, width: width ?? 900, height: height ?? 1000 }, areas) ?? size;
  }
  return placeOnDisplays(saved, areas) ?? size;
}

// Each kind of pop-out, by its window name, keeps its own place.
export function popoutPlaces(data: string) {
  const file = path.join(data, 'popout-windows.json');
  const all = (): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    } catch { return {}; }
  };
  return {
    read: (name: string): unknown => all()[name],
    save(name: string, bounds: Bounds) {
      try { fs.writeFileSync(file, JSON.stringify({ ...all(), [name]: bounds })); } catch (error) { console.warn('Could not remember the window place:', error); }
    },
  };
}

export type WindowState = { bounds: Bounds; maximized?: boolean; fullScreen?: boolean };

// The main window remembers its normal place and whether it was maximized or
// full screen when it last closed.
export function windowPlace(data: string) {
  const file = path.join(data, 'window-state.json');
  return {
    read(): WindowState | undefined {
      try {
        const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!value || typeof value !== 'object') return undefined;
        const state = value as Record<string, unknown>;
        if (!valid(state.bounds)) return undefined;
        return {
          bounds: { x: state.bounds.x, y: state.bounds.y, width: state.bounds.width, height: state.bounds.height },
          maximized: state.maximized === true,
          fullScreen: state.fullScreen === true,
        };
      } catch { return undefined; }
    },
    save(state: WindowState) {
      try {
        if (valid(state.bounds)) fs.writeFileSync(file, JSON.stringify(state));
      } catch (error) { console.warn('Could not remember the window place:', error); }
    },
  };
}
