import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { readDatabase, zoteroStamp } from './zotero-sqlite.ts';

// The author's Zotero library, read and never written: each item's citation
// keys, DOI, arXiv identifier, title and year, and the PDFs attached to it.
// Better BibTeX keeps its keys in a database of its own. Zotero 7 also has
// a citation key field, and older libraries pin keys in Extra.

export interface ZoteroItem {
  searchTerms?: string[];
  libraryID?: number;
  groupID?: number;
  key: string;
  library?: string;
  citationKeys: string[];
  doi: string | null;
  arxiv: string | null;
  title: string;
  year: number | null;
  /** Absolute paths of the attached PDFs that exist on disk. */
  pdfs: string[];
  /** PDFs in Zotero's online storage, for an item synced from the account. */
  remote?: RemoteFile[];
  /** Stable identities of the attached PDFs, local or online. */
  attachments?: ZoteroAttachment[];
  /** Still in the library, but unavailable on disk (e.g. an offline volume). */
  unavailablePdfs?: string[];
  /** The user's highlights and comments, read from a local Zotero library. */
  annotations?: ZoteroNoteAnnotation[];
  /** The item's notes as stored by Zotero. */
  notes?: ZoteroNote[];
}
export interface ZoteroAttachment { key: string; libraryID: number; itemKey: string; file?: string; remote?: RemoteFile; name?: string }
export interface ZoteroNoteAnnotation { key: string; type: string; text: string; comment: string; page: string | null; color: string | null }
export interface ZoteroNote { key: string; title: string; html: string }


/** A PDF Zotero stores online: its web API address, its file name and the
 * MD5 of its content, which changes when the file is replaced. */
export interface RemoteFile { url: string; name: string; md5: string }

export interface ZoteroRecord extends ReturnType<typeof itemFacts> {
  type: string;
  fields: Record<string, string>;
  tags: string[];
  collections: string[];
}
export interface ZoteroAnnotation {
  parent: string; type: string; position: string; color?: string; text?: string; comment?: string; author?: string;
}
export interface ZoteroFile { parent: string; name: string; file?: string; md5?: string }
export interface ZoteroLibrary {
  prefix: string; name: string | null;
  /** Read from a Zotero newer than this Papilot knows. */
  newer?: boolean;
  /** Rows that exist but cannot be imported. Keep their last good values. */
  unreadable?: Record<string, true>;
  localPrefix?: string;
  version?: number;
  items: Record<string, ZoteroRecord>;
  files: Record<string, ZoteroFile>;
  annotations: Record<string, ZoteroAnnotation>;
  collections: Record<string, { name: string; parent?: string }>;
}

export function emptyLibrary(prefix: string, name: string | null): ZoteroLibrary {
  return { prefix, name, items: {}, files: {}, annotations: {}, collections: {} };
}

// Use BibTeX field names so editing, identity checks and citing an imported
// work all see the same metadata. Keep literal institutions as one creator.
export interface Creator { creatorType?: string; firstName?: string; lastName?: string; name?: string }
export function zoteroRecord(kind: string, data: Record<string, string>, creators: Creator[], tags: string[], collections: string[]): ZoteroRecord {
  const facts = itemFacts(data);
  const types: Record<string, string> = { journalArticle: 'article', magazineArticle: 'article', newspaperArticle: 'article',
    conferencePaper: 'inproceedings', book: 'book', bookSection: 'incollection', thesis: 'phdthesis', report: 'techreport',
    manuscript: 'unpublished', preprint: 'misc', webpage: 'online' };
  const type = types[kind] ?? 'misc';
  const fields: Record<string, string> = {};
  const put = (field: string, value?: string | number | null) => { if (value) fields[field] = String(value); };
  const names = (list: Creator[]) => list.map(c => c.name ? '{' + c.name + '}' : [c.lastName, c.firstName].filter(Boolean).join(', ')).filter(Boolean).join(' and ');
  const authors = creators.filter(c => c.creatorType === 'author');
  put('author', names(authors.length ? authors : creators.filter(c => !['editor', 'translator', 'contributor'].includes(c.creatorType ?? ''))));
  put('editor', names(creators.filter(c => c.creatorType === 'editor')));
  put('translator', names(creators.filter(c => c.creatorType === 'translator')));
  put('title', facts.title);
  put('year', facts.year);
  put('doi', facts.doi);
  if (facts.arxiv) { fields.eprint = facts.arxiv; fields.archiveprefix = 'arXiv'; }
  const venue = data.publicationTitle || data.bookTitle || data.proceedingsTitle || data.websiteTitle || data.conferenceName || data.meetingName || data.repository;
  put(type === 'inproceedings' || type === 'incollection' ? 'booktitle' : 'journal', venue);
  for (const field of ['volume', 'pages', 'edition', 'series', 'publisher', 'institution', 'language', 'rights', 'url']) put(field, data[field]);
  put('number', data.issue || data.number || data.reportNumber);
  put('school', data.university);
  put('address', data.place);
  put('abstract', data.abstractNote);
  put('isbn', data.ISBN);
  put('issn', data.ISSN);
  return { ...facts, type, fields, tags, collections };
}

/** Values of a Firefox-style prefs.js, the file Zotero keeps its settings in. */
export function readPrefs(text: string) {
  const prefs: Record<string, string | boolean> = {};
  for (const match of text.matchAll(/user_pref\("([^"]+)",\s*("(?:[^"\\]|\\.)*"|true|false)\);/g)) {
    prefs[match[1]] = match[2] === 'true' ? true : match[2] === 'false' ? false : JSON.parse(match[2]);
  }
  return prefs;
}

function profileDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  const roots = platform === 'darwin' ? [path.join(home, 'Library', 'Application Support', 'Zotero', 'Profiles')]
    : platform === 'win32' ? [path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Zotero', 'Zotero', 'Profiles')]
      : [path.join(home, '.zotero', 'zotero')];
  return roots.flatMap(root => {
    try { return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name)); }
    catch { return []; }
  });
}

/** Where Zotero keeps its database and files, and the folder linked files
 * are relative to, or null when there is no Zotero library here. */
export function findZotero(home = os.homedir(), platform = process.platform, env = process.env) {
  let dataDir = path.join(home, 'Zotero'), base: string | null = null;
  for (const dir of profileDirs(home, platform, env)) {
    let prefs: Record<string, string | boolean>;
    try { prefs = readPrefs(fs.readFileSync(path.join(dir, 'prefs.js'), 'utf8')); } catch { continue; }
    if (prefs['extensions.zotero.useDataDir'] === true && typeof prefs['extensions.zotero.dataDir'] === 'string') dataDir = prefs['extensions.zotero.dataDir'];
    if (typeof prefs['extensions.zotero.baseAttachmentPath'] === 'string') base = prefs['extensions.zotero.baseAttachmentPath'];
    break;
  }
  return fs.existsSync(path.join(dataDir, 'zotero.sqlite')) ? { dataDir, base } : null;
}

export const cleanDoi = (value: string) => value.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').toLowerCase();
const DOI = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
const ARXIV = /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*|10\.48550\/arxiv\.)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i;
/** The arXiv identifier in any of an item's fields, without its version. */
export const arxivIn = (...values: (string | undefined | null)[]) => {
  for (const value of values) { const match = ARXIV.exec(value || ''); if (match) return match[1].toLowerCase(); }
  return null;
};

/** An item's title, year, DOI, arXiv identifier and citation keys, from
 * its fields as Zotero names them, in the database or the web API. */
export function itemFacts(fields: Partial<Record<'title' | 'DOI' | 'date' | 'url' | 'extra' | 'citationKey' | 'archiveID' | 'number', string>>) {
  const { title = '', DOI: doi, date, url, extra = '', citationKey, archiveID, number } = fields;
  const doiValue = doi || /^DOI:\s*(\S+)/im.exec(extra)?.[1] || /^https?:\/\/(?:dx\.)?doi\.org\/([^?#]+)/i.exec(url ?? '')?.[1];
  const cleaned = doiValue && DOI.test(doiValue) ? cleanDoi(DOI.exec(doiValue)![1]) : null;
  const pinned = /^Citation Key:\s*(\S+)/im.exec(extra)?.[1];
  return {
    title, year: Number(/\b(?!0000)(\d{4})\b/.exec(date || '')?.[1]) || null, doi: cleaned,
    arxiv: arxivIn(archiveID, url, extra, cleaned, number && /arxiv/i.test(archiveID || '') ? `arXiv:${number}` : null),
    citationKeys: [citationKey, pinned].filter((key): key is string => Boolean(key)),
  };
}

// Move each result across the WebAssembly boundary in one call. Converting
// individual fields dominates the cost of reading a large library.
function rows<T>(db: Database, sql: string): T[] {
  return JSON.parse(db.selectValue(sql) as string);
}

function pickerRows(db: Database, sql: string) {
  return db.exec({ sql, rowMode: 'object', returnValue: 'resultRows' }) as Record<string, unknown>[];
}

function tableColumns(db: Database, table: string): Set<string> {
  try { return new Set((pickerRows(db, `PRAGMA table_info(${table})`) as { name: string }[]).map(row => row.name)); }
  catch { return new Set(); }
}
const cleanText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function annotationColor(value: unknown) {
  const colors: Record<string, string> = { '#ffd400': 'yellow', '#2ea8e5': 'blue', '#5fb236': 'green', '#ff6666': 'red', '#a28ae5': 'purple', '#e56eee': 'magenta', '#f19837': 'orange', '#aaaaaa': 'gray' };
  const color = cleanText(value).toLowerCase();
  return colors[color] ?? (color || null);
}

/** The annotations attached below an item or one of its attachments, grouped
 * under their regular item. Annotation shapes differ slightly by Zotero
 * version, so available columns are selected dynamically. */
function readAnnotations(db: Database, items: Map<number, ZoteroItem>, parents: Map<number, number>, deleted: Set<number>) {
  const columns = tableColumns(db, 'itemAnnotations');
  if (!columns.size || !columns.has('itemID') || !columns.has('parentItemID')) return;
  const pick = (name: string) => columns.has(name) ? name : 'NULL';
  let rows: Record<string, unknown>[];
  try {
    rows = pickerRows(db, `SELECT i.itemID AS itemID, i.parentItemID AS parentItemID, ${pick('type')} AS type,
      ${pick('text')} AS text, ${pick('comment')} AS comment, ${pick('color')} AS color, ${pick('pageLabel')} AS pageLabel,
      ${pick('position')} AS position, ${pick('annotationPosition')} AS annotationPosition, ${pick('sortIndex')} AS sortIndex,
      ${pick('key')} AS key
      FROM itemAnnotations i`) as Record<string, unknown>[];
  } catch { return; }
  const top = (id: number) => {
    let current = id;
    for (let depth = 0; depth < 10 && !items.has(current) && parents.has(current); depth++) current = parents.get(current)!;
    return items.get(current);
  };
  for (const row of rows) {
    const item = top(Number(row.parentItemID));
    if (!item || deleted.has(Number(row.itemID))) continue;
    const text = cleanText(row.text), comment = cleanText(row.comment);
    if (!text && !comment) continue;
    let page = cleanText(row.pageLabel) || null;
    if (!page) {
      for (const position of [row.position, row.annotationPosition]) {
        if (typeof position !== 'string') continue;
        try { const parsed = JSON.parse(position) as { pageIndex?: number }; if (typeof parsed.pageIndex === 'number') page = String(parsed.pageIndex + 1); } catch { /* ignore */ }
        if (page) break;
      }
    }
    (item.annotations ??= []).push({
      key: cleanText(row.key) || String(row.itemID), type: cleanText(row.type),
      text, comment, page, color: annotationColor(row.color),
    });
  }
}

/** The notes attached below an item or one of its attachments. */
function readNotes(db: Database, items: Map<number, ZoteroItem>, parents: Map<number, number>, deleted: Set<number>) {
  const columns = tableColumns(db, 'itemNotes');
  if (!columns.size || !columns.has('itemID') || !columns.has('parentItemID') || !columns.has('note')) return;
  const pick = (name: string) => columns.has(name) ? name : 'NULL';
  let rows: Record<string, unknown>[];
  try {
    rows = pickerRows(db, `SELECT n.itemID AS itemID, n.parentItemID AS parentItemID, n.note AS note,
      ${pick('title')} AS title, ${pick('key')} AS key FROM itemNotes n`) as Record<string, unknown>[];
  } catch { return; }
  const top = (id: number) => {
    let current = id;
    for (let depth = 0; depth < 10 && !items.has(current) && parents.has(current); depth++) current = parents.get(current)!;
    return items.get(current);
  };
  for (const row of rows) {
    const item = top(Number(row.parentItemID));
    if (!item || deleted.has(Number(row.itemID))) continue;
    const html = cleanText(row.note);
    if (!html) continue;
    (item.notes ??= []).push({ key: cleanText(row.key) || String(row.itemID), title: cleanText(row.title), html });
  }
}

/** Every regular item with its keys, identifiers and existing PDFs. */
export function readZotero(location: { dataDir: string; base: string | null }, stamp = zoteroStamp(location), catalog?: ZoteroLibrary[], picker = false): ZoteroItem[] {
  const result = readDatabase(path.join(location.dataDir, 'zotero.sqlite'), db => {
    const libraries = catalog && readLibraries(db);
    const items = new Map<number, ZoteroItem & { libraryID: number; fields: Record<string, string>; type: string }>();
    const regular = rows<{ id: number; key: string; libraryID: number; type: string }>(db, `
      SELECT json_group_array(json_object('id', i.itemID, 'key', i.key, 'libraryID', i.libraryID, 'type', t.typeName)) FROM items i
      JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
      WHERE t.typeName NOT IN ('attachment', 'note', 'annotation') AND i.itemID NOT IN (SELECT itemID FROM deletedItems)`);
    for (const row of regular) items.set(row.id, { key: row.key, library: libraries?.get(row.libraryID)?.prefix, type: row.type,
      libraryID: row.libraryID, citationKeys: [], doi: null, arxiv: null, title: '', year: null, pdfs: [], fields: {} });
    // A type's own name for a field, such as a case's name, counts as its title.
    const fields = rows<{ id: number; name: string; value: string }>(db, `
      SELECT json_group_array(json_object('id', d.itemID, 'name', COALESCE(b.fieldName, f.fieldName), 'value', v.value)) FROM itemData d
      JOIN fields f ON f.fieldID = d.fieldID
      JOIN itemDataValues v ON v.valueID = d.valueID
      JOIN items i ON i.itemID = d.itemID
      LEFT JOIN baseFieldMappings m ON m.fieldID = d.fieldID AND m.itemTypeID = i.itemTypeID
      LEFT JOIN fields b ON b.fieldID = m.baseFieldID
      ${libraries ? '' : "WHERE COALESCE(b.fieldName, f.fieldName) IN ('title', 'DOI', 'date', 'url', 'extra', 'citationKey', 'archiveID', 'number')"}`);
    for (const row of fields) { const item = items.get(row.id); if (item) item.fields[row.name] = String(row.value); }
    for (const item of items.values()) Object.assign(item, itemFacts(item.fields));
    const attachments = rows<{ parent: number; mode: number; file: string; key: string }>(db, `
      SELECT json_group_array(json_object('parent', a.parentItemID, 'mode', a.linkMode, 'file', coalesce(a.path,''), 'key', i.key)) FROM itemAttachments a
      JOIN items i ON i.itemID = a.itemID
      JOIN items p ON p.itemID=a.parentItemID AND p.libraryID=i.libraryID
      WHERE a.contentType = 'application/pdf' AND a.parentItemID IS NOT NULL
        AND a.itemID NOT IN (SELECT itemID FROM deletedItems)`);
    for (const row of attachments) {
      const item = items.get(row.parent);
      if (!item) continue;
      // Imported files live in storage/<attachment key>/; linked files are
      // absolute, or relative to the base folder set in Zotero.
      const file = attachmentPath(location, row);
      const library = libraries?.get(item.libraryID);
      if (library?.unreadable?.[item.key]) library.unreadable[row.key] = true;
      if (library && !library.unreadable?.[row.key]) library.files[row.key] = { parent: item.key, name: path.basename(file || row.file), file };
      if (file && fs.existsSync(file)) {
        item.pdfs.push(file);
        if (picker) (item.attachments ??= []).push({ key: row.key, libraryID: item.libraryID, itemKey: item.key, file, name: path.basename(file) });
      } else if (picker) (item.unavailablePdfs ??= []).push(row.key);
    }
    if (picker) {
      const parents = new Map<number, number>();
      try {
        for (const row of pickerRows(db, 'SELECT itemID, parentItemID FROM itemAttachments WHERE parentItemID IS NOT NULL') as { itemID: number; parentItemID: number }[]) parents.set(Number(row.itemID), Number(row.parentItemID));
      } catch { /* Minimal test or older schema. */ }
      const deleted = new Set<number>();
      try { for (const row of pickerRows(db, 'SELECT itemID FROM deletedItems') as { itemID: number }[]) deleted.add(Number(row.itemID)); } catch { /* ignore */ }
      // The API addresses a group by groupID. Existing imports use the
      // profile's internal libraryID, which can be a different number.
      const groupColumns = tableColumns(db, 'groups');
      if (groupColumns.has('libraryID') && groupColumns.has('groupID')) {
        const groups = new Map((pickerRows(db, 'SELECT libraryID, groupID FROM groups') as { libraryID: number; groupID: number }[]).map(row => [row.libraryID, row.groupID]));
        for (const item of items.values()) {
          const groupID = groups.get(item.libraryID);
          if (groupID) item.groupID = groupID;
        }
      }
      // Optional metadata tables vary by Zotero version. Keep usable attachments if one is absent.
      for (const sql of [
        'SELECT i.itemID id, c.firstName || char(32) || c.lastName term FROM itemCreators i JOIN creators c USING(creatorID)',
        'SELECT i.itemID id,t.name term FROM itemTags i JOIN tags t USING(tagID)',
        'SELECT i.itemID id,c.collectionName term FROM collectionItems i JOIN collections c USING(collectionID)'
      ]) try {
        for (const r of pickerRows(db, sql)) {
          const item = items.get(Number(r.id));
          if (item && r.term) (item.searchTerms ??= []).push(String(r.term));
        }
      } catch { /* Older or reduced metadata schema. */ }
      try { readAnnotations(db, items, parents, deleted); } catch { /* Older or reduced metadata schema. */ }
      try { readNotes(db, items, parents, deleted); } catch { /* Older or reduced metadata schema. */ }
    }
    const betterBibtex = path.join(location.dataDir, 'better-bibtex.sqlite');
    if (fs.statSync(betterBibtex, { throwIfNoEntry: false })) {
      const keys = new Map([...items.values()].map(item => [`${item.libraryID}/${item.key}`, item]));
      readDatabase(betterBibtex, bbt => {
        // Better BibTeX versions before 6 kept keys elsewhere.
        if (!bbt.selectValue("SELECT 1 FROM sqlite_master WHERE name = 'citationkey' COLLATE NOCASE")) return;
        const citations = rows<{ libraryID: number; itemKey: string; citationKey: string }>(bbt, `
          SELECT json_group_array(json_object('libraryID', libraryID, 'itemKey', itemKey, 'citationKey', citationKey)) FROM citationkey`);
        for (const row of citations) {
          keys.get(`${row.libraryID}/${row.itemKey}`)?.citationKeys.push(row.citationKey);
        }
      });
    }
    if (libraries) {
      readDetails(db, libraries, items);
      catalog!.push(...libraries.values());
    }
    return [...items.values()].map(({ libraryID: _library, type: _type, fields: _fields, ...item }) => ({ ...item, ...(picker ? { libraryID: _library } : {}), citationKeys: [...new Set(item.citationKeys)] }));
  });
  if (stamp !== zoteroStamp(location)) throw new Error('Zotero changed during read');
  return result;
}

function attachmentPath(location: { dataDir: string; base: string | null }, row: { mode: number; key: string; file: string }) {
  if (!row.file) return '';
  if (row.mode === 2 && !row.file.startsWith('attachments:')) return path.isAbsolute(row.file) ? row.file : '';
  if (![0, 1, 2].includes(row.mode) || !/^[\w-]+$/.test(row.key)) return '';
  const base = row.mode === 2 ? location.base : path.join(location.dataDir, 'storage', row.key);
  const relative = row.file.replace(/^(storage|attachments):/, '');
  if (!base || path.isAbsolute(relative) || relative.split(/[/\\]/).includes('..')) return '';
  return path.join(base, relative);
}

function readLibraries(db: Database) {
  const schema = Number(db.selectValue("SELECT version FROM version WHERE schema='userdata'"));
  if (!Number.isInteger(schema) || schema < 120) throw new Error('Unsupported Zotero schema');
  const settings = rows<{ key: string; value: string }>(db, "SELECT json_group_array(json_object('key',key,'value',value)) FROM settings WHERE setting='account'");
  const account = Object.fromEntries(settings.map(s => [s.key, s.value]));
  const libraries = new Map<number, ZoteroLibrary>();
  for (const row of rows<{ id: number; type: string; groupId: number; name: string; version: number }>(db, `
    SELECT json_group_array(json_object('id',l.libraryID,'type',l.type,'groupId',g.groupID,'name',g.name,'version',l.version))
    FROM libraries l LEFT JOIN groups g USING(libraryID) WHERE l.type IN ('user','group')`)) {
    if (!Number.isSafeInteger(row.version)) throw new Error('Missing Zotero library version');
    const prefix = row.type === 'group' ? row.groupId && 'groups/' + row.groupId
      : Number(account.userID) ? 'users/' + account.userID : account.localUserKey && 'local/' + account.localUserKey;
    if (!prefix) throw new Error('No Zotero library identity');
    libraries.set(row.id, { ...emptyLibrary(prefix, row.name ?? null), newer: schema > 133,
      version: row.version,
      localPrefix: row.type === 'user' && account.localUserKey ? 'local/' + account.localUserKey : undefined });
  }
  // The joins below omit trash deliberately. A dangling reference instead
  // protects that key, along with the children that depend on it.
  for (const row of rows<{ id: number; key: string }>(db, `
    WITH broken(itemID) AS (
      SELECT d.itemID FROM itemData d LEFT JOIN fields f USING(fieldID) LEFT JOIN itemDataValues v USING(valueID)
        WHERE f.fieldName IS NULL OR v.value IS NULL
      UNION SELECT itemID FROM itemTags LEFT JOIN tags USING(tagID) WHERE type=0 AND name IS NULL
      UNION SELECT itemID FROM itemCreators LEFT JOIN creators USING(creatorID) LEFT JOIN creatorTypes USING(creatorTypeID)
        WHERE creatorType IS NULL OR lastName IS NULL
      UNION SELECT itemID FROM collectionItems LEFT JOIN collections USING(collectionID) WHERE collectionName IS NULL
    )
    SELECT json_group_array(json_object('id',i.libraryID,'key',i.key))
    FROM items i LEFT JOIN itemTypes t USING(itemTypeID)
    LEFT JOIN itemAttachments f ON f.itemID=i.itemID
    LEFT JOIN itemAnnotations a ON a.itemID=i.itemID
    LEFT JOIN items p ON p.itemID=coalesce(f.parentItemID,a.parentItemID) AND p.libraryID=i.libraryID
    LEFT JOIN itemTypes pt ON pt.itemTypeID=p.itemTypeID
    WHERE i.itemID NOT IN (SELECT itemID FROM deletedItems) AND (
      NOT coalesce(length(i.key),0) OR NOT coalesce(length(t.typeName),0) OR i.itemID IN broken
      OR (t.typeName='attachment' AND (f.itemID IS NULL OR f.contentType IS NULL OR
          pt.typeName IS NULL OR pt.typeName IN ('annotation','attachment','note')))
      OR (t.typeName='annotation' AND (a.itemID IS NULL OR pt.typeName IS NOT 'attachment')))`)) {
    if (!row.key) throw new Error('Missing Zotero item key');
    const library = libraries.get(row.id);
    if (library) (library.unreadable ??= {})[row.key] = true;
  }
  return libraries;
}

function readDetails(db: Database, libraries: Map<number, ZoteroLibrary>, items: Map<number, ZoteroItem & { libraryID: number; type: string; fields: Record<string, string> }>) {
  const creators = new Map<number, Creator[]>();
  for (const row of rows<Creator & { id: number }>(db, `
    SELECT json_group_array(json_object('id',ic.itemID,'creatorType',r.creatorType,'firstName',c.firstName,
      'lastName',c.lastName,'name',CASE WHEN c.fieldMode=1 THEN c.lastName END) ORDER BY ic.itemID,ic.orderIndex)
    FROM itemCreators ic JOIN creators c USING(creatorID) JOIN creatorTypes r USING(creatorTypeID)`)) {
    if (!creators.has(row.id)) creators.set(row.id, []);
    creators.get(row.id)!.push(row);
  }
  const records = new Map<number, ZoteroRecord>();
  for (const [id, item] of items) {
    const library = libraries.get(item.libraryID);
    if (!library || library.unreadable?.[item.key]) continue;
    const record = zoteroRecord(item.type, item.fields, creators.get(id) ?? [], [], []);
    record.citationKeys = item.citationKeys;
    library.items[item.key] = record;
    records.set(id, record);
  }
  for (const row of rows<{ id: number; tag: string }>(db, `
    SELECT json_group_array(json_object('id',itemID,'tag',name)) FROM itemTags JOIN tags USING(tagID) WHERE type=0`)) {
    records.get(row.id)?.tags.push(row.tag);
  }
  for (const row of rows<{ id: number; library: number; key: string; parent?: string; name: string }>(db, `
    SELECT json_group_array(json_object('id',ci.itemID,'library',c.libraryID,'key',c.key,'parent',p.key,'name',c.collectionName))
    FROM collections c LEFT JOIN collections p ON c.parentCollectionID=p.collectionID AND c.libraryID=p.libraryID
    LEFT JOIN collectionItems ci ON ci.collectionID=c.collectionID
    WHERE NOT EXISTS (SELECT 1 FROM deletedCollections d WHERE d.collectionID=c.collectionID)`)) {
    const library = libraries.get(row.library);
    if (!library) continue;
    library.collections[row.key] = { name: row.name, parent: row.parent };
    if (items.get(row.id)?.libraryID === row.library) records.get(row.id)?.collections.push(row.key);
  }
  const types = ['', 'highlight', 'note', 'image', 'ink', 'underline', 'text'];
  for (const row of rows<ZoteroAnnotation & { id: number; key: string; kind: number }>(db, `
    SELECT json_group_array(json_object('id',i.libraryID,'key',i.key,'parent',a.key,'kind',x.type,'position',x.position,
      'color',x.color,'text',x.text,'comment',x.comment,'author',coalesce(nullif(x.authorName,''),u.name)))
    FROM itemAnnotations x JOIN items i USING(itemID) JOIN items a ON a.itemID=x.parentItemID AND a.libraryID=i.libraryID
    LEFT JOIN groupItems g ON g.itemID=i.itemID LEFT JOIN users u ON u.userID=g.createdByUserID
    WHERE x.isExternal=0 AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID=i.itemID)`)) {
    const library = libraries.get(row.id);
    if (library?.unreadable?.[row.parent]) library.unreadable[row.key] = true;
    if (library?.files[row.parent] && !library.unreadable?.[row.key]) {
      const { parent, position, color, text, comment, author } = row;
      library.annotations[row.key] = { parent, position, color, text, comment, author, type: types[row.kind] };
    }
  }
}

export type ZoteroLocation = { dataDir: string; base: string | null };
export type LocalZotero = ReturnType<typeof localSnapshot>;

// PDF lookup also works with older databases. Only a complete modern
// snapshot may drive reconciliation, including removals.
export function localSnapshot(location: ZoteroLocation, stamp: string, catalog = true) {
  const libraries: ZoteroLibrary[] = [];
  let all: ZoteroItem[], unsupported = false;
  try { all = readZotero(location, stamp, catalog ? libraries : undefined); }
  catch (cause) {
    if (!catalog) throw cause;
    unsupported = true;
    all = readZotero(location, stamp);
  }
  const items = all.filter(item => item.pdfs.length);
  return { stamp, ...location, catalog, libraries, unsupported, items,
    counts: { items: all.length, withPdf: items.length, citationKeys: all.filter(item => item.citationKeys.length).length } };
}
