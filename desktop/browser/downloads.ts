import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DownloadItem, Session, WebContents } from 'electron';
import type { BrowserDownloadRecord, BrowserDownloadStatus } from './types.js';
import type { BrowserDownloadStore } from './store.js';

export interface ReservedDownload {
  savePath: string;
  release(): void;
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim();
  if (!base || base === '.' || base === '..') return 'download';
  return base.length > 200 ? base.slice(0, 200) : base;
}

/**
 * Atomically reserves a unique download file path without clobbering existing
 * files. If the download fails or is cancelled before any bytes are written,
 * `release()` removes the empty placeholder only if the inode still matches.
 */
export function reserveDownloadPath(directory: string, rawFilename: string): ReservedDownload {
  const filename = sanitizeFilename(rawFilename);
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length) || 'download';
  fs.mkdirSync(directory, { recursive: true });

  let destination = path.join(directory, filename);
  let fd: number;
  for (let index = 1; ; index += 1) {
    try {
      fd = fs.openSync(destination, 'wx', 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      destination = path.join(directory, `${stem} (${index})${ext}`);
    }
  }

  const reserved = fs.fstatSync(fd);
  fs.closeSync(fd);

  const release = () => {
    try {
      const current = fs.lstatSync(destination);
      if (current.ino === reserved.ino && current.dev === reserved.dev && current.size === 0) {
        fs.unlinkSync(destination);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        /* ignore cleanup race */
      }
    }
  };

  return { savePath: destination, release };
}

export interface DownloadHandlerOptions {
  downloadsDir: () => string;
  store: BrowserDownloadStore;
  attribute: (contents: WebContents | null | undefined) => { projectId: string | null; tabId: string | null };
  onUpdate?: (record: BrowserDownloadRecord) => void;
}

const installedSessions = new WeakSet<object>();

export function attachDownloadHandler(browserSession: Session, options: DownloadHandlerOptions): void {
  if (installedSessions.has(browserSession)) return;
  installedSessions.add(browserSession);

  browserSession.on('will-download', (_event, item: DownloadItem, contents: WebContents) => {
    const owner = options.attribute(contents);
    const id = `dl-${randomUUID()}`;
    let reserved: ReservedDownload | null = null;
    try {
      reserved = reserveDownloadPath(options.downloadsDir(), item.getFilename());
      item.setSavePath(reserved.savePath);
    } catch {
      reserved?.release();
      item.cancel();
      return;
    }

    const record: BrowserDownloadRecord = {
      id,
      projectId: owner.projectId,
      tabId: owner.tabId,
      url: item.getURL(),
      filename: path.basename(reserved.savePath),
      mimeType: item.getMimeType() || '',
      savePath: reserved.savePath,
      status: 'progressing',
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes(),
      startedAt: Date.now(),
    };

    const emit = () => {
      options.store.upsert(record);
      options.onUpdate?.({ ...record });
    };
    emit();

    item.on('updated', (_e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      record.status = state === 'interrupted' ? 'interrupted' : 'progressing';
      emit();
    });

    item.once('done', (_e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      record.finishedAt = Date.now();
      const finalStatus: BrowserDownloadStatus = state === 'completed'
        ? 'completed'
        : state === 'cancelled'
          ? 'cancelled'
          : 'interrupted';
      record.status = finalStatus;
      if (finalStatus !== 'completed') {
        reserved?.release();
        record.savePath = null;
      } else {
        const finalPath = item.getSavePath();
        if (finalPath) {
          record.savePath = finalPath;
          record.filename = path.basename(finalPath);
        }
      }
      emit();
    });
  });
}
