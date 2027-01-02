import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { annotationColor, type ZoteroItem } from './zotero.ts';
import { apiItemFacts } from './zotero-web.ts';

// This client only reads from the desktop process. Never forward the Web API
// key or follow a URL supplied by an item, a redirect, or a pagination link.
export const LOCAL_API = 'http://127.0.0.1:23119/api/';
export type LocalGet = (url: string, init: RequestInit) => Promise<Response>;
type Row = Record<string, unknown>;
type Rows = Map<string, Row>;
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const validKey = (key: string) => /^[a-zA-Z0-9]{8}$/.test(key);
// Keep internal diagnostics separate from the localized, actionable message.
const localReadFailure = (cause: string) => new Error('Refresh Zotero.', { cause });

async function list(get: (resource: string) => Promise<Response>, resource: string): Promise<Rows> {
  const rows: Rows = new Map();
  const limit = 100;
  let version: string | null | undefined, total: number | undefined;
  for (;;) {
    const response = await get(resource + '?format=json&limit=' + limit + '&start=' + rows.size);
    const revision = response.headers.get('Last-Modified-Version');
    const count = response.headers.get('Total-Results');
    if (version !== undefined && revision !== version) throw localReadFailure('Zotero changed during the read.');
    version = revision;
    if (count !== null) {
      if (!/^\d+$/.test(count) || (total !== undefined && total !== Number(count))) throw localReadFailure('Inconsistent Zotero result count.');
      total = Number(count);
    }
    const page = await response.json();
    if (!Array.isArray(page)) throw localReadFailure('Invalid Zotero response.');
    for (const item of page) {
      const data = item?.data, key = text(data?.key ?? item?.key);
      if (!validKey(key) || !data || typeof data !== 'object' || rows.has(key)) throw localReadFailure('Invalid Zotero item.');
      rows.set(key, data);
    }
    if (total === undefined ? page.length < limit : rows.size === total) return rows;
    if (!page.length || (total !== undefined && rows.size > total)) throw localReadFailure('Incomplete Zotero response.');
  }
}

function annotationPage(row: Row) {
  const label = text(row.annotationPageLabel);
  if (label) return label;
  try {
    const position = typeof row.annotationPosition === 'string' ? JSON.parse(row.annotationPosition) : row.annotationPosition;
    if (Number.isInteger(position?.pageIndex)) return String(position.pageIndex + 1);
  } catch { /* An annotation without a page can still have text. */ }
  return null;
}

function searchTerms(row: Row, collections: Rows) {
  const terms: string[] = [];
  if (Array.isArray(row.creators)) for (const author of row.creators) {
    terms.push(text(author?.name) || [text(author?.firstName), text(author?.lastName)].filter(Boolean).join(' '));
  }
  if (Array.isArray(row.tags)) for (const tag of row.tags) terms.push(text(tag?.tag));
  if (Array.isArray(row.collections)) for (const key of row.collections) terms.push(text(collections.get(key)?.name));
  return terms.filter(Boolean);
}

function storedPdf(directory: string, key: string, filename: string) {
  if (!filename || /[\\/:]/.test(filename) || !/\.pdf$/i.test(filename)) return;
  const file = path.join(directory, 'storage', key, filename);
  try {
    const within = path.relative(fs.realpathSync(directory), fs.realpathSync(file));
    if (!path.isAbsolute(within) && !within.startsWith('..') && fs.statSync(file).isFile()) return file;
  } catch { /* The attachment may not be downloaded on this computer. */ }
}

/** The local API can work without a discoverable profile. Infer the storage
 * root only from a local, managed PDF. Linked paths come from SQLite. */
function storageRoot(value: string, key: string) {
  const url = new URL(value.trim());
  if (url.protocol !== 'file:' || url.host) return;
  const file = fileURLToPath(url), parent = path.dirname(file);
  if (!/\.pdf$/i.test(file) || path.basename(parent) !== key || path.basename(path.dirname(parent)) !== 'storage') return;
  return path.dirname(path.dirname(parent));
}

async function libraryItems(
  get: (resource: string) => Promise<Response>, prefix: string, libraryID: number, rows: Rows,
  disk: ZoteroItem[], directory?: string,
) {
  const fallback = new Map(disk.filter(item => item.libraryID === libraryID).map(item => [item.key, item]));
  const items = new Map<string, ZoteroItem>();
  const parents = new Map<string, string>();
  const collections = [...rows.values()].some(row => Array.isArray(row.collections) && row.collections.length)
    ? await list(get, prefix + '/collections').catch(() => new Map<string, Row>()) : new Map<string, Row>();
  for (const [key, row] of rows) {
    if (!text(row.itemType)) throw localReadFailure('No Zotero item type.');
    if (row.deleted) continue;
    if (row.itemType === 'attachment') { parents.set(key, text(row.parentItem)); continue; }
    if (row.itemType === 'annotation' || row.itemType === 'note') continue;
    const old = fallback.get(key), facts = apiItemFacts(row);
    items.set(key, {
      ...facts, key, libraryID, title: facts.title || old?.title || '',
      doi: facts.doi ?? old?.doi ?? null, arxiv: facts.arxiv ?? old?.arxiv ?? null, year: facts.year ?? old?.year ?? null,
      citationKeys: [...new Set([...facts.citationKeys, ...old?.citationKeys ?? []])],
      searchTerms: [...new Set([...searchTerms(row, collections), ...old?.searchTerms ?? []])],
      // Preserve linked files, attachment ordering and Better BibTeX identities.
      pdfs: old?.pdfs.slice() ?? [], attachments: old?.attachments?.slice() ?? [],
    });
  }
  for (const [key, row] of rows) {
    if (row.deleted) continue;
    const parent = text(row.parentItem);
    const item = items.get(parents.get(parent) ?? parent);
    if (!item) continue;
    if (row.itemType === 'attachment' && row.contentType === 'application/pdf'
      && (row.linkMode === 'imported_file' || row.linkMode === 'imported_url')) {
      if (item.attachments?.some(file => file.key === key)) continue;
      if (!directory) {
        const response = await get(prefix + '/items/' + key + '/file/view/url').catch(() => null);
        if (response) directory = storageRoot(await response.text(), key);
      }
      const file = directory && storedPdf(directory, key, text(row.filename));
      if (file) {
        item.pdfs.push(file);
        item.attachments!.push({ key, libraryID, itemKey: item.key, file, name: path.basename(file) });
      }
    } else if (row.itemType === 'note' && text(row.note)) {
      (item.notes ??= []).push({ key, title: text(row.title), html: text(row.note) });
    } else if (row.itemType === 'annotation' && (text(row.annotationText) || text(row.annotationComment))) {
      (item.annotations ??= []).push({
        key, type: text(row.annotationType), text: text(row.annotationText), comment: text(row.annotationComment),
        page: annotationPage(row), color: annotationColor(row.annotationColor),
      });
    }
  }
  // SQLite uses numeric child ids and a different sort order. Keep the
  // original fingerprints when switching readers without changing the text.
  for (const [key, item] of items) {
    const old = fallback.get(key);
    if (!old) continue;
    if (!item.notes || preferExisting(old.notes, item.notes, note => note.html)) item.notes = old.notes;
    if (!item.annotations || preferExisting(old.annotations, item.annotations, a => JSON.stringify([a.text, a.comment, a.page, a.color]))) item.annotations = old.annotations;
  }
  return { items, directory };
}

function preferExisting<T>(before: T[] | undefined, after: T[], content: (entry: T) => string) {
  if (!before || before.length < after.length) return false;
  if (before.length > after.length) return true; // A partial list must not erase a note.
  const keys = before.map(content).sort();
  return after.map(content).sort().every((key, index) => keys[index] === key);
}

export async function readZoteroLocalApi(directory: string | undefined, supplement: () => ZoteroItem[], request: LocalGet = fetch) {
  const signal = AbortSignal.timeout(6000);
  const get = async (resource: string) => {
    const response = await request(LOCAL_API + resource, {
      method: 'GET', redirect: 'error', signal, headers: { 'Zotero-API-Version': '3' },
    });
    if (!response.ok) throw localReadFailure('Zotero Local API unavailable.');
    return response;
  };
  const rows = await list(get, 'users/0/items');
  // The desktop API has no Better BibTeX keys, local group library IDs or
  // reliable linked-file bases. Reuse the existing cached profile for these.
  const disk = supplement();
  // Zotero can be running another profile. Group IDs, linked files and keys
  // from that profile must not leak into the selected library.
  const personalKeys = disk.filter(item => item.libraryID === 1);
  if (personalKeys.length && !personalKeys.some(item => rows.has(item.key))) throw localReadFailure('Different Zotero library.');
  if (directory) {
    const managed = personalKeys.flatMap(item => item.attachments ?? []).find(file =>
      file.file && rows.has(file.key) && path.basename(path.dirname(file.file)) === file.key);
    let verify = managed?.key;
    if (!personalKeys.length && rows.size) {
      // With an empty or unreadable personal library, only an attachment
      // inside that profile can establish that the running app belongs to it.
      verify = [...rows].find(([, r]) => r.itemType === 'attachment' && r.contentType === 'application/pdf'
        && (r.linkMode === 'imported_file' || r.linkMode === 'imported_url'))?.[0];
      if (!verify) throw localReadFailure('Cannot identify the running Zotero profile.');
    }
    if (verify) {
      const response = await get('users/0/items/' + verify + '/file/view/url');
      const root = storageRoot(await response.text(), verify);
      if (!root || path.relative(fs.realpathSync(directory), fs.realpathSync(root))) throw localReadFailure('Different Zotero data directory.');
    }
  }
  const personal = await libraryItems(get, 'users/0', 1, rows, disk, directory);
  const byLibrary = new Map([[1, personal.items]]);
  const groups = new Map<number, number>();
  for (const item of disk) if (item.groupID && item.libraryID) groups.set(item.libraryID, item.groupID);
  for (const [libraryID, groupID] of groups) {
    const prefix = 'groups/' + groupID;
    try {
      const group = await libraryItems(get, prefix, libraryID, await list(get, prefix + '/items'), disk, directory);
      byLibrary.set(libraryID, group.items);
    } catch { /* Keep the existing group's profile data if it isn't exposed. */ }
  }
  const items = disk.map(item => {
    const matches = byLibrary.get(item.libraryID ?? 0);
    const current = matches?.get(item.key);
    matches?.delete(item.key);
    return current ?? item;
  });
  for (const library of byLibrary.values()) items.push(...library.values());
  return { items, dataDir: personal.directory ?? LOCAL_API };
}
