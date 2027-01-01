import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();
const { localSnapshot } = await import('./zotero.ts');
const { zoteroStamp } = await import('./zotero-sqlite.ts');
const { inspectAttachment, fileVersion } = await import('./zotero-import.ts');

parentPort.on('message', async ({ id, location, stamp, file, pages, md5, waiting }) => {
  try {
    let value;
    if (location) {
      const current = zoteroStamp(location);
      const changed = new Set();
      if (current === stamp) {
        for (const [path, previous] of waiting) if (fileVersion(path) !== previous) changed.add(path);
      }
      value = { changed, snapshot: current !== stamp || changed.size ? localSnapshot(location, current) : null };
    } else value = await inspectAttachment(file, pages, md5);
    parentPort.postMessage({ id, value });
  } catch (cause) {
    parentPort.postMessage({ id, error: cause.message });
  }
});
