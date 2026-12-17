import http from 'node:http';
import { toolError } from './policy.ts';

// Kept in sync with desktop/browser/protocol.ts (verified by unit tests).
// Defined here so src/server/ stays self-contained in npm/packaged/WSL builds
// without importing runtime files from desktop/.
export const BROWSER_OPERATIONS = [
  'get_state',
  'create_tab',
  'activate_tab',
  'switch_tab',
  'close_tab',
  'release_tab',
  'navigate',
  'go_back',
  'go_forward',
  'reload',
  'wait_for_load',
  'get_downloads',
  'text_snapshot',
  'elements_snapshot',
  'visual_snapshot',
  'visual_crop',
  'wait_for',
  'element_click',
  'element_fill',
  'element_type',
  'element_select',
  'element_set_checked',
  'element_press_key',
  'element_scroll_into_view',
  'visual_click',
  'visual_scroll',
  'visual_type',
  'visual_press_key',
  'dialog_get',
  'dialog_respond',
] as const;

export type BrowserOperationName = (typeof BROWSER_OPERATIONS)[number];

export interface BrowserPendingDialog {
  dialogId: string;
  projectId: string;
  tabId: string;
  kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'file';
  origin: string;
  message: string;
  defaultValue?: string;
  openedAt: number;
}

export interface BrowserTextBlock {
  id: string;
  kind: string;
  text: string;
  part: number;
  continued: boolean;
}

export interface BrowserElementItem {
  ref: string;
  role: string;
  name: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  inViewport: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface BrowserOperationSuccess {
  ok: true;
  operation: BrowserOperationName;
  tabId?: string;
  data: Record<string, unknown>;
  image?: { mimeType: 'image/png'; data: string; width: number; height: number };
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export interface BrowserOperationFailure {
  ok: false;
  operation?: string;
  code: string;
  message: string;
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export type BrowserOperationResult = BrowserOperationSuccess | BrowserOperationFailure;

export interface DesktopBrowserConfig {
  url: string;
  token: string;
}

export function desktopBrowserConfig(env: NodeJS.ProcessEnv = process.env): DesktopBrowserConfig | null {
  const rawUrl = (env.PAPILOT_BROWSER_BRIDGE_URL || '').trim();
  const token = (env.PAPILOT_BROWSER_BRIDGE_TOKEN || '').trim();
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !Number(parsed.port)) return null;
    return { url: parsed.origin, token };
  } catch {
    return null;
  }
}

export function isDesktopBrowserAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return desktopBrowserConfig(env) !== null;
}

/**
 * Direct loopback HTTP POST to the Electron main-process bridge.
 * Uses node:http directly so corporate/system HTTP proxies (NODE_USE_ENV_PROXY)
 * can never hijack local 127.0.0.1 traffic.
 */
function postLoopbackJson(
  config: DesktopBrowserConfig,
  endpoint: string,
  payload: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(toolError('Browser operation was aborted.'));
      return;
    }
    const target = new URL(endpoint, config.url);
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const finishResolve = (value: { status: number; body: unknown }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const req = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: Number(target.port),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${target.port}`,
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(data.byteLength),
        },
        timeout: options.timeoutMs ?? 125_000,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
        res.on('error', error => finishReject(error));
        res.on('close', () => {
          if (!res.complete) {
            finishReject(toolError('Built-in browser bridge closed before completing the response.'));
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { ok: false, code: 'INTERNAL_ERROR', message: `Invalid JSON from browser bridge (${res.statusCode}).` };
          }
          finishResolve({ status: res.statusCode ?? 500, body: parsed });
        });
      },
    );

    const onAbort = () => {
      req.destroy(toolError('Browser operation was aborted.'));
    };
    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy(toolError('Timed out waiting for the built-in browser.'));
    });
    req.on('error', error => finishReject(error));

    req.end(data);
  });
}

export async function runDesktopBrowserOperation(
  config: DesktopBrowserConfig,
  projectId: string,
  turnId: string,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BrowserOperationResult> {
  const { status, body } = await postLoopbackJson(
    config,
    '/browser/run',
    { projectId, turnId, request },
    { signal, timeoutMs: 125_000 },
  );
  if (body && typeof body === 'object' && 'ok' in body) {
    return body as BrowserOperationResult;
  }
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: `Unexpected browser bridge response (HTTP ${status}).`,
  };
}

export async function releaseDesktopBrowserTurn(
  config: DesktopBrowserConfig,
  turnId: string,
): Promise<void> {
  try {
    await postLoopbackJson(config, '/browser/turn-end', { turnId }, { timeoutMs: 3_000 });
  } catch {
    // Best-effort cleanup when a turn ends or the desktop app is closing.
  }
}

function formatPendingDialogs(dialogs: BrowserPendingDialog[] | undefined): string {
  if (!dialogs || dialogs.length === 0) return '';
  const lines = dialogs.map(d =>
    `- [${d.dialogId}] ${d.kind} on ${d.origin || 'page'} (tab ${d.tabId}): ${JSON.stringify(d.message)}${d.defaultValue !== undefined ? ` (default: ${JSON.stringify(d.defaultValue)})` : ''}`,
  );
  return `\n\nPending dialogs (respond with dialog_respond):\n${lines.join('\n')}`;
}

function formatNotices(notices: string[] | undefined): string {
  if (!notices || notices.length === 0) return '';
  return `\n\nNotices:\n${notices.map(n => `- ${n}`).join('\n')}`;
}

export function formatBrowserFailure(result: BrowserOperationFailure): string {
  return `[${result.code}] ${result.message}${formatPendingDialogs(result.pendingDialogs)}${formatNotices(result.notices)}`;
}

export function formatBrowserSuccess(result: BrowserOperationSuccess): {
  text: string;
  image?: { data: string; mimeType: 'image/png' };
} {
  const suffix = `${formatPendingDialogs(result.pendingDialogs)}${formatNotices(result.notices)}`;
  const data = result.data;

  if (result.operation === 'text_snapshot' && Array.isArray(data.blocks)) {
    const blocks = data.blocks as BrowserTextBlock[];
    const header = [
      `Text snapshot (${String(data.scope || 'document')}) — ${String(data.title || '(untitled)')}`,
      `URL: ${String(data.url || '')}`,
      `Snapshot: ${String(data.snapshotId || '')} | Showing ${blocks.length} of ${Number(data.total ?? blocks.length)} blocks${data.nextCursor ? ` | nextCursor: ${String(data.nextCursor)}` : ''}${data.truncated ? ' (truncated)' : ''}`,
    ].join('\n');
    const body = blocks.map(b => `[${b.kind}] ${b.text}`).join('\n');
    return { text: `${header}\n\n${body || '(no visible text)'}${suffix}` };
  }

  if (result.operation === 'elements_snapshot' && Array.isArray(data.elements)) {
    const elements = data.elements as BrowserElementItem[];
    const header = [
      `Elements snapshot (${String(data.scope || 'viewport')}) — ${String(data.title || '(untitled)')}`,
      `URL: ${String(data.url || '')}`,
      `snapshotId: ${String(data.snapshotId || '')} | Showing ${elements.length} of ${Number(data.total ?? elements.length)} elements${data.nextCursor ? ` | nextCursor: ${String(data.nextCursor)}` : ''}`,
    ].join('\n');
    const rows = elements.map(el => {
      const flags = [
        el.disabled ? 'disabled' : '',
        el.checked !== undefined ? (el.checked ? 'checked' : 'unchecked') : '',
        el.expanded !== undefined ? (el.expanded ? 'expanded' : 'collapsed') : '',
        el.inViewport ? '' : 'offscreen',
      ].filter(Boolean);
      const val = el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : '';
      const extra = el.text ? ` text=${JSON.stringify(el.text)}` : '';
      return `${el.ref} [${el.role}] ${JSON.stringify(el.name)}${val}${extra}${flags.length ? ` (${flags.join(', ')})` : ''}`;
    });
    return { text: `${header}\n\n${rows.join('\n') || '(no matching elements)'}${suffix}` };
  }

  if ((result.operation === 'visual_snapshot' || result.operation === 'visual_crop') && result.image) {
    const summary = JSON.stringify(data, null, 2);
    return {
      text: `${result.operation} (tab ${result.tabId ?? ''}):\n${summary}${suffix}`,
      image: { data: result.image.data, mimeType: result.image.mimeType },
    };
  }

  return {
    text: `${result.operation}${result.tabId ? ` (tab ${result.tabId})` : ''}:\n${JSON.stringify(data, null, 2)}${suffix}`,
  };
}
