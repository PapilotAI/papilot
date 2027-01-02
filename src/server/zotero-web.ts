import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { itemFacts, zoteroRecord, type Creator, type ZoteroItem, type ZoteroLibrary } from './zotero.ts';

// The author's Zotero account, for a computer Zotero is not installed on:
// the items of the libraries an API key can read and the PDFs Zotero stores
// online, through Zotero's web API. The key stays in Papilot's data folder,
// readable only by this user, and is sent only to api.zotero.org. Each sync
// asks only for what changed since the last one; PDFs are downloaded when an
// entry needs one.

export const API = 'https://api.zotero.org';
export const API_HOST = 'api.zotero.org';
export interface Account { key: string; userID: number; username: string; savedAt: number }
/** A library as last synced: the user's own (no name) or a group. */
export interface WebLibrary extends ZoteroLibrary {
  version: number;
  /** Older caches skipped the tree when no item was filed. */
  collectionsRead?: boolean;
  /** Attachment types also matter when an annotation arrives in a later sync. */
  nonPdf?: Record<string, true>;
}
export interface WebCache { userID: number; libraries: WebLibrary[]; synced: number; hiddenGroups?: boolean }
/** A JSON answer from the web API with its headers, null when Zotero refuses
 * or has nothing at this address, or 'unavailable' when it cannot be reached. */
export type Get = (url: string, key: string) => Promise<{ body: unknown; headers: Headers } | null | 'unavailable'>;
export type SyncProblem = 'revoked' | 'unreachable';

interface KeyInfo { userID?: number; username?: string; displayName?: string; access?: { user?: { library?: boolean }; groups?: Record<string, { library?: boolean }> } }
interface ApiItem { meta?: { createdByUser?: { name?: string; username?: string } }; data?: Record<string, unknown> & { key?: string; itemType?: string; deleted?: unknown } }
const PAGE = 100;

const writeJson = (file: string, value: unknown) => {
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, file);
};
const readJson = <T>(file: string): T | null => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; } };
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;

/** The account and its last sync, kept beside the library. */
export class AccountStore {
  constructor(private dir: string) {}
  private get accountFile() { return path.join(this.dir, 'zotero-account.json'); }
  private get cacheFile() { return path.join(this.dir, 'zotero-account-items.json'); }
  account() { return readJson<Account>(this.accountFile); }
  private get timeFile() { return path.join(this.dir, 'zotero-account-synced.json'); }
  cache() {
    const cache = readJson<WebCache>(this.cacheFile);
    if (cache) cache.synced = Math.max(cache.synced, readJson<number>(this.timeFile) ?? 0);
    return cache;
  }
  private clearCache() {
    fs.rmSync(this.cacheFile, { force: true });
    fs.rmSync(this.timeFile, { force: true });
  }
  save(account: Account) { this.clearCache(); writeJson(this.accountFile, account); }
  saveCache(cache: WebCache, previous?: WebCache | null) {
    if (previous && cache.libraries === previous.libraries && cache.hiddenGroups === previous.hiddenGroups) {
      if (cache.synced !== previous.synced) writeJson(this.timeFile, cache.synced);
    } else writeJson(this.cacheFile, cache);
  }
  remove() { fs.rmSync(this.accountFile, { force: true }); this.clearCache(); }
}

/** The account an API key belongs to, or why it cannot be used. */
export async function checkKey(key: string, get: Get): Promise<Account> {
  const info = await get(`${API}/keys/current`, key);
  if (info === 'unavailable') throw Object.assign(new Error('Could not reach zotero.org. Try again.'), { statusCode: 502 });
  const body = info?.body as KeyInfo | undefined;
  if (!body?.userID) throw Object.assign(new Error('Zotero does not accept this key. Check it and try again.'), { statusCode: 400 });
  const groups = Object.values(body.access?.groups ?? {}).some(group => group.library);
  if (!body.access?.user?.library && !groups) throw Object.assign(new Error('This key cannot read any library. Create one with library access.'), { statusCode: 400 });
  return { key, userID: body.userID, username: body.username || body.displayName || String(body.userID), savedAt: Date.now() };
}

// Fields a type names differently stand for the title and the number, as
// Zotero's base fields do.
export function apiItemFacts(data: Record<string, unknown>) {
  return itemFacts({
    title: text(data.title) ?? text(data.caseName) ?? text(data.nameOfAct) ?? text(data.subject),
    DOI: text(data.DOI), date: text(data.date), url: text(data.url), extra: text(data.extra),
    citationKey: text(data.citationKey), archiveID: text(data.archiveID), number: text(data.number) ?? text(data.reportNumber),
  });
}

function removeItem(library: WebLibrary, key: string) {
  delete library.unreadable?.[key];
  delete library.nonPdf?.[key];
  delete library.items[key];
  delete library.files[key];
  delete library.annotations[key];
}

function apply(library: WebLibrary, item: ApiItem) {
  const data = item.data, key = text(data?.key);
  if (!data || !key) throw new Error('Incomplete Zotero item');
  const parent = text(data.parentItem);
  removeItem(library, key);
  if (data.deleted || data.itemType === 'note') return;
  const tags = data.tags ?? [], creators = data.creators ?? [];
  if (!text(data.itemType) || !Array.isArray(tags) || tags.some(t => !text(t?.tag))
    || !Array.isArray(creators) || creators.some(c => !text(c?.lastName) && !text(c?.name) && !text(c?.firstName))
    || (data.itemType === 'attachment' && (!parent || !text(data.contentType)))
    || (data.itemType === 'annotation' && !parent)) {
    (library.unreadable ??= {})[key] = true;
    return;
  }
  if (data.itemType === 'attachment') {
    if (data.contentType !== 'application/pdf') (library.nonPdf ??= {})[key] = true;
    else if (parent) {
      const stored = data.linkMode === 'imported_file' || data.linkMode === 'imported_url';
      library.files[key] = { parent, name: text(data.filename) ?? text(data.title) ?? key, md5: stored ? text(data.md5) : undefined };
    }
  } else if (data.itemType === 'annotation') {
    const user = item.meta?.createdByUser;
    if (parent && !data.isExternal) library.annotations[key] = {
      parent, type: text(data.annotationType) ?? '', position: text(data.annotationPosition) ?? '',
      text: text(data.annotationText), comment: text(data.annotationComment), color: text(data.annotationColor),
      author: text(data.annotationAuthorName) ?? user?.name ?? user?.username,
    };
  } else {
    const fields = Object.fromEntries(Object.entries(data).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
    fields.title ||= fields.caseName || fields.nameOfAct || fields.subject || '';
    fields.number ||= fields.reportNumber;
    library.items[key] = zoteroRecord(data.itemType!, fields, creators as Creator[], tags.filter(t => !t.type).map(t => t.tag),
      data.collections as string[] ?? []);
  }
}

// Never expose partial pages as a new snapshot. In particular the old PDF-only
// cache has no annotations or collections, so its cursor must not be reused.
async function syncLibrary(target: { prefix: string; name: string | null }, old: WebLibrary | undefined, key: string, get: Get): Promise<WebLibrary> {
  const previous = old?.annotations && old.collections ? old : undefined;
  const since = previous?.version ?? 0;
  // Copy the maps only after the response shows that something changed.
  let library = previous ?? { ...target, version: since, items: {}, files: {}, annotations: {}, collections: {} };
  const missingTree = !previous?.collectionsRead && !Object.keys(library.collections).length;
  const edit = () => {
    if (previous && library === previous) library = { ...target, version: since, items: { ...previous.items }, files: { ...previous.files },
      annotations: { ...previous.annotations }, collections: { ...previous.collections }, nonPdf: { ...previous.nonPdf },
      unreadable: { ...previous.unreadable } };
  };
  let version: number | undefined;
  const read = async (endpoint: string) => {
    const page = await get(`${API}/${target.prefix}/${endpoint}`, key);
    if (!page || page === 'unavailable') throw new Error(page ? 'unreachable' : 'revoked');
    const header = page.headers.get('last-modified-version');
    const at = Number(header);
    if (!header || !Number.isSafeInteger(at) || at < since || (version !== undefined && at !== version)) throw new Error('Inconsistent Zotero version');
    version = at;
    return page;
  };
  const pages = async (collection: boolean) => {
    const seen = new Set<string>();
    const route = collection ? 'collections' : 'items';
    const cursor = collection && missingTree ? 0 : since;
    let total: number | undefined;
    for (;;) {
      const page = await read(`${route}?since=${cursor}&includeTrashed=1&limit=${PAGE}&start=${seen.size}`);
      const count = Number(page.headers.get('total-results'));
      if (!page.headers.has('total-results') || !Number.isSafeInteger(count) || (total !== undefined && total !== count)
        || !Array.isArray(page.body) || (!page.body.length && seen.size !== count)) throw new Error('Incomplete Zotero page');
      total = count;
      for (const item of page.body as ApiItem[]) {
        const data = item.data, id = text(data?.key);
        if (!data || !id || seen.has(id)) throw new Error('Invalid Zotero page');
        seen.add(id);
        edit();
        if (!collection) apply(library, item);
        else if (data.deleted) delete library.collections[id];
        else if (text(data.name)) library.collections[id] = { name: data.name as string, parent: text(data.parentCollection) };
        else throw new Error('Incomplete Zotero collection');
      }
      if (seen.size === total) return seen;
      if (seen.size > total) throw new Error('Inconsistent Zotero count');
    }
  };
  const changed = await pages(false);
  if (previous && previous === library && version === since && !missingTree) {
    return previous.name === target.name ? previous : { ...previous, ...target };
  }
  edit();
  await pages(true);
  library.collectionsRead = true;
  if (since) {
    // Zotero may expire its deletion history. A fresh, complete snapshot
    // then replaces the old cursor. Failed reads leave the old cache intact.
    let deleted;
    try { deleted = await read('deleted?since=' + since); }
    catch (cause) {
      if (cause instanceof Error && cause.message === 'revoked') return syncLibrary(target, undefined, key, get);
      throw cause;
    }
    const removed = deleted.body as { items?: string[]; collections?: string[] };
    if (!Array.isArray(removed?.items) || (removed.collections !== undefined && !Array.isArray(removed.collections))) throw new Error('Invalid Zotero deletions');
    for (const id of removed.items) { removeItem(library, id); changed.add(id); }
    for (const id of removed.collections ?? []) delete library.collections[id];
  }
  // Parents and annotations can be on different pages. EPUB and HTML
  // selectors aren't PDF coordinates. A broken move affects only its key.
  const broken = library.unreadable ??= {};
  for (const [id, file] of Object.entries(library.files)) {
    if (library.items[file.parent] || changed.has(file.parent)) delete broken[id];
    if (broken[file.parent] || (changed.has(id) && !library.items[file.parent] && !changed.has(file.parent))) broken[id] = true;
  }
  for (const [id, mark] of Object.entries(library.annotations)) {
    if (library.nonPdf?.[mark.parent]) delete library.annotations[id];
    else if (broken[mark.parent] || (changed.has(id) && !library.files[mark.parent] && !changed.has(mark.parent))) broken[id] = true;
    else if (library.files[mark.parent] || changed.has(mark.parent)) delete broken[id];
  }
  library.version = version!;
  return library;
}

/** Sync every library the key can read: the user's own and their groups. */
export async function syncAccount(account: Account, previous: WebCache | null, get: Get, now = Date.now()): Promise<{ cache: WebCache | null; problem: SyncProblem | null }> {
  const old = previous?.userID === account.userID ? previous : null;
  const keep = (problem: SyncProblem) => ({ cache: old, problem });
  const info = await get(`${API}/keys/current`, account.key);
  if (info === 'unavailable') return keep('unreachable');
  const access = (info?.body as KeyInfo | undefined)?.access;
  if (!info || !access) return keep('revoked');
  const targets: { prefix: string; name: string | null }[] = access.user?.library ? [{ prefix: `users/${account.userID}`, name: null }] : [];
  let excluded = false;
  if (Object.values(access.groups ?? {}).some(group => group.library)) {
    for (let start = 0; ;) {
      const page = await get(`${API}/users/${account.userID}/groups?limit=${PAGE}&start=${start}`, account.key);
      if (page === 'unavailable') return keep('unreachable');
      if (!page) return keep('revoked');
      if (!Array.isArray(page.body) || !page.headers.has('total-results')) return keep('unreachable');
      const groups = page.body as { id?: number; data?: { name?: string } }[];
      for (const group of groups) {
        if (group.id && (access.groups?.all?.library || access.groups?.[String(group.id)]?.library)) targets.push({ prefix: `groups/${group.id}`, name: group.data?.name || String(group.id) });
        else excluded = true;
      }
      start += groups.length;
      const total = Number(page.headers.get('total-results'));
      if (start === total) break;
      if (!groups.length || !Number.isSafeInteger(total) || start > total) return keep('unreachable');
    }
  }
  const libraries: WebLibrary[] = [];
  let problem: SyncProblem | null = null;
  for (const target of targets) {
    const previous = old?.libraries.find(item => item.prefix === target.prefix);
    try { libraries.push(await syncLibrary(target, previous, account.key, get)); }
    catch (cause) {
      if (previous) libraries.push(previous);
      problem = cause instanceof Error && cause.message === 'revoked' ? 'revoked' : 'unreachable';
    }
  }
  const hiddenGroups = excluded || Object.values(access.groups ?? {}).some(group => !group.library)
    || old?.libraries.some(l => l.name !== null && !targets.some(t => t.prefix === l.prefix));
  if (!targets.length) return keep('revoked');
  const same = old && libraries.length === old.libraries.length && libraries.every((l, i) => l === old.libraries[i]);
  return { cache: { userID: account.userID, libraries: same ? old.libraries : libraries, synced: now, ...(hiddenGroups ? { hiddenGroups } : {}) }, problem };
}

/** The synced items that have a stored PDF, as Zotero items. */
export function webItems(cache: WebCache | null): ZoteroItem[] {
  const items: ZoteroItem[] = [];
  for (const library of cache?.libraries ?? []) {
    const files = new Map<string, { key: string; name: string; md5: string }[]>();
    for (const [key, file] of Object.entries(library.files)) if (file.md5) files.set(file.parent, [...files.get(file.parent) ?? [], { key, name: file.name, md5: file.md5 }]);
    for (const [key, item] of Object.entries(library.items)) {
      const stored = files.get(key);
      if (stored) {
        const remote = stored.map(file => ({ url: `${API}/${library.prefix}/items/${file.key}/file`, name: file.name, md5: file.md5 }));
        items.push({ key, library: library.prefix, ...item, pdfs: [], remote,
          attachments: stored.map((file, index) => ({ key: file.key, libraryID: 0, itemKey: `${library.prefix}/${key}`, remote: remote[index], name: file.name })) });
      }
    }
  }
  return items;
}

/** Each library's name and how many of its items have a PDF and a key. */
const counts = new WeakMap<WebLibrary, { name: string | null; items: number; withPdf: number; citationKeys: number }>();
export function webCounts(cache: WebCache | null) {
  return (cache?.libraries ?? []).map(library => {
    const known = counts.get(library);
    if (known) return known;
    const parents = new Set(Object.values(library.files).filter(file => file.md5).map(file => file.parent));
    const items = Object.entries(library.items);
    const count = { name: library.name, items: items.length, withPdf: items.filter(([key]) => parents.has(key)).length, citationKeys: items.filter(([, item]) => item.citationKeys.length).length };
    counts.set(library, count);
    return count;
  });
}
