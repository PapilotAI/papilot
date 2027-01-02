import fs from 'node:fs';
import dns from 'node:dns';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { compact, Http, keyOf, plain, titleScore } from '../../engine/src/core/verify.ts';
import { identify, titleId, ARXIV_URL, type LibraryInput } from './library-identity.ts';
import { Works } from './library-works.ts';
import { ReadingNotes } from './library-notes.ts';
import { LibrarySearch } from './library-search.ts';
import { extractor, validText } from './library-text.ts';
import type { ReviewSnapshot } from './ai-review.ts';
import { findZotero, readZotero, type ZoteroNoteAnnotation as ZoteroAnnotation, type ZoteroNote, localSnapshot, type LocalZotero, type RemoteFile, type ZoteroItem } from './zotero.ts';
import { attachmentStamp, ZoteroImport, type Attachment } from './zotero-import.ts';
import { zoteroStamp } from './zotero-sqlite.ts';
import { readZoteroLocalApi, type LocalGet } from './zotero-local.ts';
import { AccountStore, API, API_HOST, checkKey, syncAccount, webCounts, webItems, type Account, type Get, type SyncProblem, type WebCache } from './zotero-web.ts';
import { checkOpenAlexKey, fetchOpenAlexBudget, OPENALEX_API, OPENALEX_API_HOST, OPENALEX_CONTENT, OPENALEX_CONTENT_HOST, OpenAlexStore, openalexWorkId, type OpenAlexAccount, type OpenAlexGet, type OpenAlexProblem } from './openalex.ts';
import type { LibraryEntry, LibraryPdf, LibrarySource, OpenAlexBudget, OpenAlexStatus, ReferenceCheck, ZoteroStatus } from '../shared.ts';
export { identify, type LibraryInput } from './library-identity.ts';

// The author's literature library: a PDF for each work the paper cites, kept
// once for every paper. A work is known by its DOI, its arXiv identifier or
// its title and year, so a PDF found for one paper serves every paper citing
// the same work. PDFs come from the author's Zotero library (read where
// Zotero keeps them, or downloaded from the author's Zotero account), from
// arXiv and open-access copies OpenAlex knows of, from the author, or from
// an agent that found an open copy elsewhere. Each PDF's text is read once, line by line, for agents to
// search.

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** One Zotero source for the writing libraries: a PDF file or the item's annotations and notes. */
export interface ZoteroKnowledgeSource {
  id: string; externalId: string; title: string; format: 'pdf' | 'notes'; fingerprint: string;
  file?: string; annotations?: ZoteroAnnotation[]; notes?: ZoteroNote[];
}
/** The addresses a host name resolves to. */
export type Lookup = (host: string) => Promise<{ address: string }[]>;
export interface Snapshots { run(pdf: string, key?: string, frontPages?: number, signal?: AbortSignal): Promise<ReviewSnapshot> }
/** Zotero's files on this computer are read where Zotero keeps them; the
 * library's own live in its files folder under their hash. One downloaded
 * from the Zotero account notes its web API address. foundBy names the DOI or
 * arXiv identifiers a copy found online was looked up by. */
interface Stored { file?: string; remote?: string; md5?: string; source: LibrarySource; url?: string; foundBy?: string[]; pages: number | null; text: LibraryPdf['text']; failedExtractor?: string; added: number }
/** A look that found no PDF: none is open, or a source could not be reached. */
interface Miss { at: number; landing: string | null; failed?: boolean; removed?: boolean }
interface Candidate { url: string; source: LibrarySource; trusted: boolean; by?: string; page?: boolean; openalexContent?: boolean; displayUrl?: string }
interface Location { pdf_url?: string | null; landing_page_url?: string | null; source?: { type?: string } | null }
interface Work { id?: string | null; title?: string | null; publication_year?: number | null; doi?: string | null; open_access?: { is_oa?: boolean; oa_url?: string | null } | null; best_oa_location?: Location | null; locations?: Location[]; has_content?: { pdf?: boolean | null } | null }
interface RequestAuth { origins: string[]; headers: Record<string, string>; bucket: string }
/** What a request gave: a value, nothing (an answer that this address has
 * none), or 'unavailable' when the source could not be reached. */
type Outcome<T> = T | null | 'unavailable';
type Known = ReturnType<Works['known']>;
const declinedKey = (file: string, id: string, md5 = '') => `${file}|${md5}|${id}`;
const lookupId = ({ doi, arxiv }: Known) => doi ? 'doi:' + doi : arxiv ? 'arxiv:' + arxiv : null;

// A replacement can preserve both size and mtime. Keep the full file
// identity and change time, including on systems with 64-bit inode numbers.
function fileStamp(stat: fs.BigIntStats) {
  return [Number(stat.size), Number(stat.mtimeNs) / 1e6, `${stat.dev}:${stat.ino}:${stat.ctimeNs}`] as const;
}

const AGENT = 'Papilot (https://papilot.ai)';
// Milliseconds between two requests to a host; arXiv asks for one request
// every three seconds.
const PACE: Record<string, number> = { 'export.arxiv.org': 3000, [OPENALEX_API_HOST]: 200, [OPENALEX_CONTENT_HOST]: 200, [API_HOST]: 200 };
// A request that receives nothing for this long has stalled.
const STALL = 30000;
// A work with no open copy is looked for again after a week; one whose
// sources could not be reached, as the review engine's checks are, after two
// minutes, on the next fresh look rather than while the panel keeps polling,
// so that a long list of failures cannot keep it polling forever.
const RETRY = 7 * 24 * 3600 * 1000, RETRY_FAILED = 120000;
// Fetch's own limit on redirects, kept when following them one by one.
const REDIRECTS = 20;
const DOI_TEXT = /\b(10\.\d{4,9}\/[^\s"<>]+[^\s"<>.,;)\]])/gi;
const ARXIV_TEXT = /arXiv:\s*(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/gi;

/** Whether the first pages of a PDF are those of this work: they show its
 * DOI, or its whole title. */
export function looksLike(snapshot: ReviewSnapshot, title: string, doi: string | null) {
  const text = snapshot.lines.filter(line => line.page < 3).map(line => line.text).join(' ');
  if (doi && text.toLowerCase().includes(doi)) return true;
  const wanted = compact(title);
  return wanted.length >= 6 && compact(text).includes(wanted);
}

/** The entry a PDF is of, judged from its first pages: a DOI or arXiv
 * identifier printed on them, or else a single entry whose title they show. */
export function matchPdf(snapshot: ReviewSnapshot, inputs: LibraryInput[]) {
  const text = snapshot.lines.filter(line => line.page < 2).map(line => line.text).join(' ');
  const known = inputs.map(input => ({ input, ...identify(input) }));
  for (const [, doi] of text.matchAll(DOI_TEXT)) {
    const found = known.find(item => item.doi === doi.toLowerCase());
    if (found) return found.input;
  }
  for (const [, id] of text.matchAll(ARXIV_TEXT)) {
    const found = known.find(item => item.arxiv === id.toLowerCase());
    if (found) return found.input;
  }
  const titled = known.filter(item => looksLike({ ...snapshot, lines: snapshot.lines.filter(line => line.page < 2) }, item.input.fields.title ?? '', null));
  return titled.length === 1 ? titled[0].input : null;
}

/** Whether an IP address is on the public internet: not this computer, its
 * local network or a reserved range. */
export function publicAddress(address: string) {
  const host = address.toLowerCase();
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  // IPv6 loopback, local and site addresses, and IPv4 inside IPv6 (::a.b.c.d, ::ffff:, NAT64).
  if (net.isIPv6(host)) return !(host.startsWith('::') || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('64:ff9b:'));
  return false;
}

/** Whether an address may be fetched: http(s) on a public host, never this
 * computer or its local network, whatever a landing page or redirect names.
 * A host name is also checked against what it resolves to when fetched. */
export function publicUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (net.isIP(host)) return publicAddress(host);
  return host.includes('.') && !/\.(?:localhost|local|internal|home|lan)$/.test(host);
}
const resolve: Lookup = host => dns.promises.lookup(host, { all: true, verbatim: true });

const isPdf = (head: Uint8Array) => Buffer.from(head.subarray(0, 5)).toString('latin1') === '%PDF-';
const sha256 = async (file: string) => {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
};
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type ZoteroIndex = { stamp: string; byKey: Map<string, ZoteroItem[]>; byDoi: Map<string, ZoteroItem[]>; byArxiv: Map<string, ZoteroItem[]>; byTitle: Map<string, ZoteroItem[]> };
function localProblem(cause: unknown) {
  return cause instanceof Error && /journal|changed during|locked|EBUSY/.test(cause.message) ? 'busy' : 'unreadable';
}
type Job = { id: string; run: () => Promise<void>; fail: () => void; settle: () => void };
type Lane = 'local' | 'online' | 'account';

export class Library {
  private db: DatabaseSync;
  private readonly binding: StatementSync;
  private readonly attachments: StatementSync;
  readonly works: Works;
  readonly notes: ReadingNotes;
  readonly search: LibrarySearch;
  readonly imports: ZoteroImport;
  private localProblem: 'busy' | 'unreadable' | null = null;
  private checking?: Promise<void>;
  private localRevision = 0;
  // Work on this computer, such as reading Zotero's files, does not wait
  // behind downloads, nor the Zotero account behind lookups elsewhere.
  private lanes: Record<Lane, { queue: Job[]; active: string | null }> = { local: { queue: [], active: null }, online: { queue: [], active: null }, account: { queue: [], active: null } };
  private queued = new Set<string>();
  private jobDone = new Map<string, Promise<void>>();
  private last = new Map<string, number>();
  private zotero?: ZoteroIndex;
  private local?: LocalZotero;
  private knowledgeLocal?: { stamp: string; dataDir: string; items: ZoteroItem[] };
  private desktop?: { profile: string; catalog?: Pick<LocalZotero, 'stamp' | 'dataDir' | 'items' | 'counts'>; at: number };
  private desktopRead?: Promise<void>;
  private texts = new Map<string, Promise<ReviewSnapshot | null>>();
  // Zotero files not to link to a work until the time given: never again,
  // after the author took them away or they could not be read, or a while
  // after Zotero's storage could not be reached.
  private declined = new Map<string, number>();
  private accounts: AccountStore;
  private accountValue?: Account | null;
  private cacheValue?: WebCache | null;
  private webValue?: { stamp: string; items: ZoteroItem[]; md5s: Set<string> };
  private syncProblem: SyncProblem | null = null;
  private retrySyncAt = 0;
  // Each connection syncs on its own; a sync for an earlier one keeps nothing.
  private generation = 0;
  // OpenAlex API key and cached daily budget, kept on the server only.
  private openalexAccounts: OpenAlexStore;
  private openalexAccountValue?: OpenAlexAccount | null;
  private openalexBudget: OpenAlexBudget | null = null;
  private openalexProblem: OpenAlexProblem | null = null;
  private openalexGeneration = 0;
  // Active POST-initiated continuations (waiting on ReferenceChecker, Zotero
  // first sync, or Zotero match fallback), keyed by project scope + entry fingerprint.
  private continuations = new Set<string>();
  private continuationTasks = new Set<Promise<void>>();
  private syncTask: Promise<void> | null = null;
  // Hosts (or host+credential buckets for 429s) that asked Papilot to back off.
  private backoff = new Map<string, number>();
  private stopped = false;

  readonly bibliography: Http;
  constructor(readonly dir: string, private options: { snapshots: Snapshots; fetch?: Fetch; lookup?: Lookup; findZotero?: typeof findZotero; localApi?: LocalGet; now?: () => number; sleep?: (ms: number) => Promise<unknown> }) {
    this.bibliography = new Http(this.fetcher, undefined, options.now, options.sleep);
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'text'), { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'library.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS pdfs(hash TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links(identity TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS link_sources(identity TEXT PRIMARY KEY REFERENCES links(identity) ON DELETE CASCADE ON UPDATE CASCADE,
        hash TEXT NOT NULL, source TEXT NOT NULL, file TEXT);
      CREATE VIEW IF NOT EXISTS link_details AS SELECT l.identity,l.hash,p.data,
        coalesce(s.source,json_extract(p.data,'$.source')) AS source,
        coalesce(s.file,json_extract(p.data,'$.file'),json_extract(p.data,'$.remote')) AS file
        FROM links l JOIN pdfs p USING(hash) LEFT JOIN link_sources s USING(identity,hash);
      CREATE TABLE IF NOT EXISTS zotero_downloads(url TEXT PRIMARY KEY, md5 TEXT, hash TEXT REFERENCES pdfs(hash) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS zotero_by_hash ON zotero_downloads(hash);
      CREATE TABLE IF NOT EXISTS previous_pdfs(hash TEXT NOT NULL, identity TEXT NOT NULL, workId TEXT, PRIMARY KEY(hash, identity));
      CREATE TABLE IF NOT EXISTS rejected(identity TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(identity, hash));
      CREATE TABLE IF NOT EXISTS misses(identity TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, hash TEXT NOT NULL, stamp TEXT);
      CREATE INDEX IF NOT EXISTS files_by_hash ON files(hash);
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    if (!this.db.prepare('PRAGMA table_info(files)').all().some(column => column.name === 'stamp')) {
      this.db.exec('ALTER TABLE files ADD COLUMN stamp TEXT');
    }
    // Keep the two-column links table compatible with older versions.
    // Freeze their evidence before an upload can change the shared source.
    this.db.exec(`INSERT OR REPLACE INTO link_sources SELECT identity,hash,source,file FROM link_details l
      WHERE NOT EXISTS (SELECT 1 FROM link_sources s WHERE s.identity=l.identity AND s.hash=l.hash)`);
    this.works = new Works(this.db, () => this.now, workId => {
      const found = this.selectedPdf(workId);
      return found && this.pdfInfo(found);
    });
    this.notes = new ReadingNotes(this.db, this, () => this.now);
    this.search = new LibrarySearch(this, this.db);
    this.accounts = new AccountStore(dir);
    this.imports = new ZoteroImport(this.db, this);
    this.db.exec(`INSERT OR IGNORE INTO zotero_downloads SELECT json_extract(data,'$.remote'),json_extract(data,'$.md5'),hash
      FROM pdfs WHERE json_extract(data,'$.remote') IS NOT NULL`);
    this.binding = this.db.prepare('SELECT * FROM link_details WHERE identity=?');
    this.attachments = this.db.prepare(`SELECT library,key,file,url,md5,name,hash,available,data FROM zotero_attachments
      LEFT JOIN pdfs USING(hash) WHERE workId=? ORDER BY supplement,library,key`);
    this.openalexAccounts = new OpenAlexStore(dir);
  }
  get now() { return (this.options.now ?? Date.now)(); }
  get fetcher() { return this.options.fetch ?? fetch; }
  previewText(file: string, frontPages?: number, signal?: AbortSignal) { return this.options.snapshots.run(file, undefined, frontPages, signal); }

  // --- Records -------------------------------------------------------------

  private stored(hash: string): Stored | null {
    const row = this.db.prepare('SELECT data FROM pdfs WHERE hash = ?').get(hash) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : null;
  }
  private save(hash: string, value: Stored) {
    this.db.prepare('INSERT INTO pdfs(hash, data) VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET data=excluded.data').run(hash, JSON.stringify(value));
  }
  private own(hash: string) { return path.join(this.dir, 'files', hash + '.pdf'); }
  private fileOf(hash: string, pdf: Stored) { return pdf.file ?? this.own(hash); }
  private rejected(ids: string[], hash: string) {
    return ids.some(id => this.db.prepare('SELECT 1 FROM rejected WHERE identity = ? AND hash = ?').get(id, hash));
  }
  private link(ids: string[], hash: string, replace: boolean, source: LibrarySource, file?: string) {
    for (const id of ids) {
      // Only an identifier correction creates a private link to an upload.
      if (id.startsWith('work:')) {
        if (replace) this.db.prepare('DELETE FROM links WHERE identity=? AND hash<>?').run(id, hash);
        continue;
      }
      const result = this.db.prepare(`INSERT INTO links(identity, hash) VALUES (?, ?) ON CONFLICT(identity) DO ${replace ? 'UPDATE SET hash = excluded.hash' : 'NOTHING'}`).run(id, hash);
      if (result.changes) this.db.prepare('INSERT OR REPLACE INTO link_sources VALUES(?,?,?,?)').run(id, hash, source, file ?? null);
      this.db.prepare('DELETE FROM misses WHERE identity = ?').run(id);
    }
  }
  private pdfInfo({ hash, pdf }: { hash: string; pdf: Stored }): LibraryPdf {
    return { hash, source: pdf.source, pages: pdf.pages, text: pdf.text, ...(pdf.url ? { url: pdf.url } : {}) };
  }
  private cachedHash(file: string, stamp: ReturnType<typeof fileStamp>) {
    return this.db.prepare('SELECT hash FROM files WHERE path=? AND size=? AND mtime=? AND stamp=?').get(file, ...stamp)?.hash as string | undefined;
  }
  private cacheHash(file: string, stamp: ReturnType<typeof fileStamp>, hash: string) {
    this.db.prepare('INSERT OR REPLACE INTO files(path,size,mtime,stamp,hash) VALUES(?,?,?,?,?)').run(file, ...stamp, hash);
  }

  // An external PDF can be annotated or replaced at its original path.
  // Keep the file stamp, hash and every link in step, including when this
  // is called inside a work or reading-note transaction.
  private external(hash: string, pdf: Stored, file: string) {
    const stamp = fileStamp(fs.statSync(file, { bigint: true }));
    let next = this.cachedHash(file, stamp);
    if (next === hash) return { hash, pdf, file };
    if (!next) {
      const digest = createHash('sha256'), block = Buffer.allocUnsafe(128 * 1024), fd = fs.openSync(file, 'r');
      try {
        let n = fs.readSync(fd, block);
        // The editor may have truncated the file pending its replacement.
        if (n < 5 || !isPdf(block)) return null;
        while (n) {
          digest.update(block.subarray(0, n));
          n = fs.readSync(fd, block);
        }
      } finally { fs.closeSync(fd); }
      const after = fileStamp(fs.statSync(file, { bigint: true }));
      if (stamp.some((value, i) => value !== after[i])) return null;
      next = digest.digest('hex');
    }
    this.db.exec('SAVEPOINT refresh_external');
    try {
      this.cacheHash(file, stamp, next);
      if (next !== hash) {
        const existing = this.stored(next);
        if (!existing || !fs.existsSync(this.fileOf(next, existing))) {
          this.save(next, { source: 'zotero', file, pages: null, text: 'pending', added: this.now });
        }
        const matching = `hash=? AND identity IN (SELECT identity FROM link_details WHERE source='zotero' AND file=?)`;
        this.db.prepare(`DELETE FROM links WHERE ${matching} AND EXISTS(
          SELECT 1 FROM rejected r WHERE r.identity=links.identity AND r.hash=?)`).run(hash, file, next);
        this.db.prepare(`UPDATE links SET hash=? WHERE ${matching}`).run(next, hash, file);
        this.db.prepare("UPDATE link_sources SET hash=? WHERE hash=? AND source='zotero' AND file=?").run(next, hash, file);
        this.db.prepare('UPDATE zotero_files SET hash=?,inspection=NULL WHERE hash=? AND file=?').run(next, hash, file);
      }
      this.db.exec('RELEASE refresh_external');
    } catch (cause) {
      this.db.exec('ROLLBACK TO refresh_external; RELEASE refresh_external');
      throw cause;
    }
    const latest = this.stored(next)!;
    return { hash: next, pdf: latest, file };
  }

  // A content hash can have several independently changing Zotero paths.
  // Never promote one on existence alone, or follow it to other bytes.
  private localCopy(hash: string, pdf: Stored, skip?: string) {
    for (const row of this.db.prepare('SELECT path FROM files WHERE hash=?').all(hash)) {
      const path = String(row.path);
      if (path === skip || !fs.existsSync(path)) continue;
      const current = this.available(hash, pdf, path);
      if (current?.hash === hash) return current;
    }
    return null;
  }
  private available(hash: string, pdf: Stored, file = pdf.file) {
    if (!file) return { hash, pdf, file: this.own(hash) };
    try { return this.external(hash, pdf, file); }
    catch (cause) {
      // A file may be locked for writing. Never serve unverified bytes
      // or discard its links because of a temporary read error.
      if ((cause as NodeJS.ErrnoException).syscall) return null;
      throw cause;
    }
  }
  // Independent links come first. Only the chosen reading can supply
  // attachments. Their keys matter even for files with identical bytes.
  private linked(known: { ids: string[]; workId?: string }, zotero = true):
      { hash: string; pdf: Stored; file: string; attachment?: string } | null {
    const exact = known.ids.filter(id => !id.startsWith('title:'));
    const links = known.ids.flatMap(id => this.binding.all(id));
    const preferred = known.workId && this.works.preferredPdf(known.workId);
    if (preferred && zotero && known.workId && !links.some(link => link.hash === preferred)) {
      const selected = this.attachment(known.workId, known.ids, preferred);
      if (selected) return selected;
    }
    links.sort((a, b) => Number(b.hash === preferred) - Number(a.hash === preferred)
      || Number(b.source === 'author') - Number(a.source === 'author'));
    for (const row of links) {
      const id = String(row.identity), hash = String(row.hash);
      if (id.startsWith('title:') && exact.length) {
        const others = this.db.prepare("SELECT identity FROM links WHERE hash=? AND identity NOT LIKE 'title:%'").all(hash);
        if (others.length && !others.some(other => exact.includes(String(other.identity)))) continue;
      }
      if (this.rejected(known.ids, hash)) continue;
      const pdf: Stored = JSON.parse(String(row.data));
      pdf.source = row.source as LibrarySource;
      if (pdf.source !== 'zotero') {
        if (fs.existsSync(this.own(hash))) return { hash, pdf, file: this.own(hash) };
      } else if (zotero) {
        const file = row.file as string | null;
        if (file && !file.startsWith(API + '/')) {
          const found = this.localPdf(hash, pdf, file, known.ids, true);
          if (found) return found;
          if (fs.existsSync(file)) continue;
        } else if (this.inAccount(pdf) && fs.existsSync(this.own(hash))) {
          return { hash, pdf: { ...pdf, file: undefined, remote: file ?? pdf.remote }, file: this.own(hash) };
        } else {
          this.db.prepare(`DELETE FROM links WHERE identity IN (
            SELECT identity FROM link_details WHERE hash=? AND source='zotero' AND file IS ?)`).run(hash, file);
        }
      }
      this.db.prepare('DELETE FROM links WHERE identity=? AND hash=?').run(id, hash);
      this.dropIfUnlinked(hash);
    }
    return zotero && known.workId ? this.attachment(known.workId, known.ids) : null;
  }
  private attachment(workId: string, ids: string[], preferred?: string) {
    for (const row of this.attachments.all(workId)) {
      if (!row.available || !row.data || (preferred && row.hash !== preferred)) continue;
      const hash = String(row.hash), pdf: Stored = JSON.parse(String(row.data));
      const found = row.file ? this.localPdf(hash, pdf, String(row.file), ids) :
        row.url && fs.existsSync(this.own(hash)) && { hash, pdf, file: this.own(hash) };
      if (found) return { ...found, attachment: row.library + '/' + row.key,
        pdf: { ...found.pdf, source: 'zotero' as const, file: row.file ? String(row.file) : undefined,
          remote: row.url ? String(row.url) : undefined, md5: row.md5 ? String(row.md5) : undefined, url: undefined } };
    }
    return null;
  }
  private localPdf(hash: string, pdf: Stored, file: string, ids: string[], independent = false) {
    // A second path can supply bytes for an independent link. A missing
    // attachment must instead give way to the next attachment in order.
    const found = this.available(hash, pdf, file) ?? (independent && this.localCopy(hash, pdf, file));
    if (!found || (found.hash !== hash && this.rejected(ids, found.hash))) return null;
    return { ...found, pdf: { ...found.pdf, source: 'zotero' as const, file, url: undefined } };
  }
  selectedPdf(workId: string) {
    return this.linked({ workId, ids: this.works.pdfIdentities(workId) });
  }
  private forget(hash: string) {
    const pdf = this.stored(hash);
    this.db.prepare('DELETE FROM links WHERE hash = ?').run(hash);
    this.db.prepare('DELETE FROM pdfs WHERE hash = ?').run(hash);
    if (!pdf?.file) fs.rmSync(this.own(hash), { force: true });
    fs.rmSync(this.textFile(hash), { force: true });
    this.texts.delete(hash);
  }
  /** Remove a PDF no work links to any more, unless Zotero keeps it on this
   * computer. Asked at the moment of removal, so that a link made meanwhile
   * keeps it. */
  private dropIfUnlinked(hash: string) {
    const pdf = this.stored(hash);
    if (pdf?.file || this.db.prepare('SELECT 1 FROM links WHERE hash=? UNION ALL SELECT 1 FROM zotero_files WHERE hash=?').get(hash, hash)) return;
    if (this.db.prepare('SELECT 1 FROM previous_pdfs WHERE hash = ?').get(hash)) return;
    this.forget(hash);
  }
  // A paper can receive a PDF before its entries have been indexed as
  // works. Keep its bibliography identity as well as any known work id.
  private rememberPdf(hash: string, identity: string, workId?: string) {
    if (!this.db.prepare(`SELECT 1 FROM link_details WHERE hash=? AND source='author'
      AND (identity=? OR identity IN (SELECT identity FROM work_identities WHERE workId=?))`).get(hash, identity, workId ?? null)
      && !this.db.prepare("SELECT 1 FROM work_notes WHERE json_extract(data, '$.pdfHash') = ? LIMIT 1").get(hash)) return;
    this.db.prepare('INSERT OR IGNORE INTO previous_pdfs(hash,identity,workId) VALUES (?,?,?)').run(hash, identity, workId ?? null);
  }
  private miss(ids: string[]) {
    for (const id of ids) {
      const row = this.db.prepare('SELECT data FROM misses WHERE identity = ?').get(id) as { data: string } | undefined;
      if (row) return JSON.parse(row.data) as Miss;
    }
    return null;
  }
  private missed(ids: string[], miss: Miss) {
    for (const id of ids) this.db.prepare('INSERT OR REPLACE INTO misses(identity, data) VALUES (?, ?)').run(id, JSON.stringify(miss));
  }
  private textFile(hash: string) { return path.join(this.dir, 'text', hash + '.json'); }

  /** The file of a PDF in the library. */
  file(hash: string) {
    const pdf = /^[a-f0-9]{64}$/.test(hash) ? this.stored(hash) : null;
    if (!pdf) return null;
    const current = fs.existsSync(this.fileOf(hash, pdf)) && this.available(hash, pdf);
    if (current && current.hash === hash) return current.file;
    if (pdf.source !== 'zotero') return null;
    if (pdf.remote && this.inAccount(pdf) && fs.existsSync(this.own(hash))) return this.own(hash);
    return this.localCopy(hash, pdf, pdf.file)?.file ?? null;
  }

  // --- Work in the background ----------------------------------------------

  /** Queue a job once and return a promise that settles when it finishes.
   * Deduplicated callers share the in-flight job's completion promise. */
  private enqueue(lane: Lane, id: string, run: () => Promise<void>, fail: () => void): Promise<void> {
    const existing = this.jobDone.get(id);
    if (existing) return existing;
    if (this.stopped) return Promise.resolve();
    let settle!: () => void;
    const done = new Promise<void>(resolve => { settle = resolve; });
    this.queued.add(id);
    this.jobDone.set(id, done);
    this.lanes[lane].queue.push({ id, run, fail, settle });
    if (!this.lanes[lane].active) void this.pump(lane);
    return done;
  }
  private async pump(lane: Lane) {
    const { queue } = this.lanes[lane];
    while (!this.stopped && queue.length) {
      const job = queue.shift()!;
      this.lanes[lane].active = job.id;
      try { await job.run(); } catch { if (!this.stopped) job.fail(); }
      finally {
        this.queued.delete(job.id);
        this.jobDone.delete(job.id);
        this.lanes[lane].active = null;
        job.settle();
      }
    }
  }
  /** Settle once every queued job and continuation has run, for tests and shutdown. */
  async idle() {
    while (this.checking || Object.values(this.lanes).some(lane => lane.active || lane.queue.length) || this.continuationTasks.size) {
      if (this.checking) await this.checking;
      else if (this.continuationTasks.size) await Promise.all([...this.continuationTasks]);
      else await delay(10);
    }
    await this.imports.idle();
  }
  stop() {
    this.stopped = true;
    for (const lane of Object.values(this.lanes)) {
      for (const job of lane.queue) {
        this.queued.delete(job.id);
        this.jobDone.delete(job.id);
        job.settle();
      }
      lane.queue = [];
    }
    this.continuations.clear();
    this.imports.stop();
    this.notes.stop();
    void this.search.stop();
    this.db.close();
  }

  private backoffKey(host: string, origin: string, auth?: RequestAuth) {
    return `${host}|${auth && auth.origins.includes(origin) ? auth.bucket : 'anon'}`;
  }
  /** Whether the host (for 5xx) or credential bucket (for 429) asked Papilot to back off. */
  private backingOff(url: string, auth?: RequestAuth) {
    try {
      const { hostname: host, origin } = new URL(url);
      return (this.backoff.get(host) ?? 0) > this.now || (this.backoff.get(this.backoffKey(host, origin, auth)) ?? 0) > this.now;
    } catch { return false; }
  }
  private async pace(host: string) {
    const wait = (this.last.get(host) ?? 0) + (PACE[host] ?? 1000) - this.now;
    this.last.set(host, this.now + Math.max(wait, 0));
    if (wait > 0) await (this.options.sleep ?? delay)(wait);
  }

  /** Fetch a public address, following redirects only to public addresses,
   * and read its body with read. API keys go only to their own HTTPS origins,
   * never to where a request redirects. Names are checked
   * against what they resolve to; a name resolved again between that check
   * and the connection is not. A request that stalls,
   * or a source that is down or busy, is 'unavailable'; so is one to a host
   * that asked Papilot to back off, until the time it gave. */
  private async request<T>(address: string, accept: string, read: (chunks: AsyncIterable<Uint8Array>, response: Response, url: string) => Promise<T | null>, auth?: RequestAuth, deadline?: AbortSignal): Promise<Outcome<T>> {
    const controller = new AbortController();
    const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined, url = address;
    const watch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), STALL); };
    try {
      for (let hop = 0; hop <= REDIRECTS; hop++) {
        if (!publicUrl(url)) return null;
        const { hostname: host, origin } = new URL(url);
        if (this.backingOff(url, auth)) return 'unavailable';
        // A name that resolves to this computer or its network, such as
        // localtest.me, is no public address either.
        if (!net.isIP(host.replace(/^\[|\]$/g, ''))) {
          let addresses: { address: string }[];
          try { addresses = await (this.options.lookup ?? resolve)(host); } catch { return 'unavailable'; }
          if (!addresses.length || !addresses.every(item => publicAddress(item.address))) return null;
        }
        if (signal.aborted) return 'unavailable';
        await this.pace(host);
        if (signal.aborted) return 'unavailable';
        watch();
        const headers: Record<string, string> = { 'User-Agent': AGENT, Accept: accept, ...(auth && auth.origins.includes(origin) ? auth.headers : {}) };
        let response: Response;
        try { response = await (this.options.fetch ?? fetch)(url, { headers, redirect: 'manual', signal }); }
        catch { return 'unavailable'; }
        const retry = response.headers.get('retry-after');
        const seconds = retry && !Number.isFinite(Number(retry)) ? (Date.parse(retry) - this.now) / 1000 : Number(retry);
        const backoff = Math.max(Number(response.headers.get('backoff')) || 0, seconds || 0);
        if (backoff > 0) {
          // 429 limits are scoped to the credential bucket (so anonymous rate
          // limits never block validating or using a newly added API key);
          // 5xx or non-429 backoff applies to the host.
          const key = response.status === 429 ? this.backoffKey(host, origin, auth) : host;
          this.backoff.set(key, this.now + backoff * 1000);
        }
        const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
        if (location) { await response.body?.cancel().catch(() => {}); url = new URL(location, url).href; continue; }
        if (response.status === 429 || response.status >= 500) return 'unavailable';
        if (!response.ok || !response.body) return null;
        const body = response.body as unknown as AsyncIterable<Uint8Array>;
        const chunks = async function* () { for await (const chunk of body) { watch(); yield chunk; } };
        try { return await read(chunks(), response, url); } catch { return 'unavailable'; }
      }
      return null;
    } finally {
      clearTimeout(timer);
      // A body left unread, such as a page past its head, is cancelled.
      controller.abort();
    }
  }

  private zoteroAuth(key: string): RequestAuth {
    return { origins: [API], headers: { 'Zotero-API-Key': key, 'Zotero-API-Version': '3' }, bucket: `zotero:${createHash('sha256').update(key).digest('hex').slice(0, 12)}` };
  }
  private openalexAuth(key?: string): RequestAuth | undefined {
    const token = key ?? this.openalexAccount()?.key;
    return token ? { origins: [OPENALEX_API, OPENALEX_CONTENT], headers: { Authorization: `Bearer ${token}` }, bucket: `openalex:${createHash('sha256').update(token).digest('hex').slice(0, 12)}` } : undefined;
  }

  /** A PDF downloaded into the library, or null when the address does not
   * give one, such as a publisher asking a browser to prove it is human. */
  private async download(url: string, auth?: RequestAuth, verify?: { md5: string; mismatch: () => void }): Promise<Outcome<{ hash: string; url: string }>> {
    const temporary = path.join(this.dir, 'files', `.${randomUUID()}.tmp`);
    try {
      return await this.request(url, 'application/pdf', async (chunks, _response, final) => {
        const hash = createHash('sha256'), checksum = verify && createHash('md5');
        let head = Buffer.alloc(0), pdf: boolean | null = null;
        await pipeline(Readable.from((async function* () {
          for await (const chunk of chunks) {
            checksum?.update(chunk);
            if (pdf === null) {
              head = Buffer.concat([head, chunk]);
              if (head.length < 5) continue;
              if (!(pdf = isPdf(head))) return;
              hash.update(head);
              yield head;
              continue;
            }
            hash.update(chunk);
            yield chunk;
          }
        })()), fs.createWriteStream(temporary));
        if (!pdf) return null;
        if (verify && checksum?.digest('hex') !== verify.md5.toLowerCase()) {
          verify.mismatch();
          return 'unavailable' as const;
        }
        const digest = hash.digest('hex');
        await fs.promises.rename(temporary, this.own(digest));
        return { hash: digest, url: final };
      }, auth);
    } finally { await fs.promises.rm(temporary, { force: true }); }
  }

  /** The PDF's lines, read once and kept beside it; null when it has no
   * selectable text. */
  text(hash: string, repair = false): Promise<ReviewSnapshot | null> {
    let pending = repair ? undefined : this.texts.get(hash);
    if (pending) return pending;
    const pages = (snapshot: ReviewSnapshot) => snapshot.lines.reduce((most, line) => Math.max(most, line.page + 1), 0);
    pending = (async () => {
      let snapshot: ReviewSnapshot | null = null;
      try { snapshot = JSON.parse(await fs.promises.readFile(this.textFile(hash), 'utf8')) as ReviewSnapshot; } catch { /* Not read yet. */ }
      const pdf = this.stored(hash);
      if (validText(snapshot)) {
        if (pdf?.text === 'pending') this.save(hash, { ...pdf, text: 'ready', pages: pages(snapshot) });
        return snapshot;
      }
      if (!pdf || (pdf.text === 'none' && pdf.failedExtractor === extractor)) return null;
      const file = this.file(hash);
      if (!file) return null;
      try { snapshot = await this.options.snapshots.run(file, hash); } catch { snapshot = null; }
      if (!validText(snapshot)) snapshot = null;
      if (pdf.file && !this.file(hash)) return null;
      const latest = this.stored(hash);
      if (latest) this.save(hash, { ...latest, text: snapshot ? 'ready' : 'none', failedExtractor: snapshot ? undefined : extractor, pages: snapshot ? pages(snapshot) : latest.pages });
      if (snapshot) {
        const temporary = this.textFile(hash) + `.${randomUUID()}.tmp`;
        await fs.promises.writeFile(temporary, JSON.stringify(snapshot));
        await fs.promises.rename(temporary, this.textFile(hash));
      }
      return snapshot;
    })();
    this.texts.set(hash, pending);
    pending.catch(() => this.texts.delete(hash));
    // Keep only a few papers' lines in memory.
    for (const key of [...this.texts.keys()].slice(0, -8)) this.texts.delete(key);
    return pending;
  }

  // --- Zotero --------------------------------------------------------------

  /** The application supplies a dedicated loopback client. Keep matching,
   * polling and per-entry lookups synchronous against a single snapshot. */
  async refreshLocalZotero(force = false) {
    if (!this.options.localApi || this.stopped || !this.useZotero()) return;
    if (this.desktopRead) return this.desktopRead;
    const location = this.zoteroLocation();
    // A selected alternate profile must never pick up the running profile.
    if (this.zoteroDir()) {
      const detected = (this.options.findZotero ?? findZotero)();
      if (!location || !detected || path.relative(location.dataDir, detected.dataDir)) return;
    }
    const profile = this.profileStamp(location);
    if (profile === null) return;
    if (!force && this.desktop?.profile === profile && this.now - this.desktop.at < 5000) return;
    const job = readZoteroLocalApi(location?.dataDir, () => location ? this.profileKnowledge(location) : [], this.options.localApi)
      .then(({ items, dataDir }) => {
        if (this.stopped || this.desktopRead !== job) return;
        const catalog = { stamp: randomUUID(), dataDir, items, counts: {
          items: items.length, withPdf: items.filter(item => item.pdfs.length).length,
          citationKeys: items.filter(item => item.citationKeys.length).length,
        } };
        this.desktop = { profile, catalog, at: this.now };
      }, () => {
        // Refusal, timeout or a torn page: read the profile and Web API as before.
        if (this.desktopRead === job) this.desktop = { profile, at: this.now };
      }).finally(() => { if (this.desktopRead === job) this.desktopRead = undefined; });
    this.desktopRead = job;
    return job;
  }

  // A profile can be locked or mid-write. An unavailable stamp cannot
  // establish the identity of desktop results or prove an item was deleted.
  private profileStamp(location: ReturnType<typeof findZotero>) {
    try { return location ? zoteroStamp(location) : ''; }
    catch { return null; }
  }

  private desktopCatalog(location: ReturnType<typeof findZotero>) {
    if (this.desktop && this.desktop.profile === this.profileStamp(location)) return this.desktop.catalog;
  }

  /** A missing attachment URL, incomplete desktop result, or temporarily
   * unreadable database is insufficient evidence to mark an import removed. */
  canConfirmLocalRemoval(externalId: string) {
    const location = this.zoteroLocation();
    if (!this.useZotero() || !location || !this.knowledgeLocal || this.knowledgeLocal.stamp !== this.profileStamp(location)) return false;
    const [library, key, source] = externalId.split('/');
    const item = this.knowledgeLocal.items.find(row => 'local:' + row.libraryID === library && row.key === key);
    if (source === 'notes') return !item?.notes?.length && !item?.annotations?.length;
    return !item?.unavailablePdfs?.includes(source) && !item?.attachments?.some(file => file.key === source);
  }

  /** Stable choices for writing-library imports: each item's PDF and, for a
   * local library, its annotations and notes. */
  knowledgeItems() {
    return this.zoteroKnowledgeChoices().map(({ id, title, details, format, externalId }) => ({ id, title, details, format, externalId }));
  }
  /** The Zotero sources under stable external identities, with fingerprints
   * used to detect updates without downloading or extracting anything here. */
  async knowledgeZoteroStates(externalIds: string[]) {
    const wanted = new Set(externalIds);
    const choices = this.zoteroKnowledgeChoices().filter(choice => wanted.has(choice.externalId));
    const states: { id: string; externalId: string; title: string; format: 'pdf' | 'notes'; fingerprint: string }[] = [];
    for (const choice of choices) {
      const fingerprint = await this.zoteroKnowledgeFingerprint(choice);
      if (fingerprint) states.push({ id: choice.id, externalId: choice.externalId, title: choice.title, format: choice.format, fingerprint });
    }
    return states;
  }
  /** One Zotero source ready to import or refresh: its PDF file (download
   * from the account when needed), or its annotations and notes. */
  async knowledgeZoteroSource(id: string): Promise<ZoteroKnowledgeSource> {
    if (!this.useZotero()) throw new Error('Refresh Zotero.');
    const choice = this.zoteroKnowledgeChoices().find(item => item.id === id);
    if (!choice) throw new Error('Refresh Zotero.');
    if (choice.format === 'notes') {
      const item = this.localKnowledgeItem(choice.externalId);
      if (!item) throw new Error('Refresh Zotero.');
      const fingerprint = `notes:${createHash('sha256').update(JSON.stringify([item.annotations ?? [], item.notes ?? []])).digest('hex')}`;
      return { id, externalId: choice.externalId, title: choice.title, format: 'notes', fingerprint, annotations: item.annotations ?? [], notes: item.notes ?? [] };
    }
    const local = this.localKnowledgePdf(choice.externalId);
    if (local) {
      if (!fs.existsSync(local)) throw new Error('PDF unavailable.');
      return { id, externalId: choice.externalId, title: choice.title, format: 'pdf', fingerprint: `pdf:${await sha256(local)}`, file: local };
    }
    const web = this.webKnowledgePdf(choice.externalId);
    const account = this.account();
    if (web && account) {
      const got = await this.download(web.url, this.zoteroAuth(account.key));
      if (got && got !== 'unavailable' && this.account()?.key === account.key && this.useZotero()) {
        return { id, externalId: choice.externalId, title: choice.title, format: 'pdf', fingerprint: `md5:${web.md5}`, file: this.own(got.hash) };
      }
    }
    throw new Error('PDF unavailable.');
  }
  private localKnowledgeItem(externalId: string) {
    for (const item of this.localKnowledgeZotero()) {
      const ids = this.localKnowledgeIds(item);
      if (ids.notes === externalId || ids.pdf === externalId) return item;
    }
    return null;
  }
  private localKnowledgeIds(item: ZoteroItem) {
    const libraryID = item.libraryID ?? 0;
    const pdf = item.attachments?.find(attachment => attachment.file) ?? (item.pdfs[0] ? { key: 'pdf', file: item.pdfs[0] } : null);
    return {
      pdf: pdf ? `local:${libraryID}/${item.key}/${pdf.key}` : null,
      notes: (item.annotations?.length ?? 0) + (item.notes?.length ?? 0) > 0 ? `local:${libraryID}/${item.key}/notes` : null,
    };
  }
  private localKnowledgePdf(externalId: string) {
    for (const item of this.localKnowledgeZotero()) {
      if (this.localKnowledgeIds(item).pdf !== externalId) continue;
      const attachment = item.attachments?.find(entry => entry.file);
      if (attachment?.file) return attachment.file;
      if (item.pdfs[0]) return item.pdfs[0];
    }
    return null;
  }
  private webKnowledgePdf(externalId: string) {
    for (const item of this.webZotero()?.items ?? []) {
      for (const attachment of item.attachments ?? []) {
        if (!attachment.remote) continue;
        if (`web:${item.library}/${item.key}/${attachment.key}` === externalId) return attachment.remote;
      }
      // Older cached items without attachment identities fall back to the first PDF.
      if (item.remote?.[0] && `web:${item.library}/${item.key}/file` === externalId) return item.remote[0];
    }
    return null;
  }
  private zoteroKnowledgeChoices() {
    if (!this.useZotero()) return [] as ({ id: string; title: string; details: string; format: 'pdf' | 'notes'; externalId: string })[];
    const choices: { id: string; title: string; details: string; format: 'pdf' | 'notes'; externalId: string }[] = [];
    const add = (externalId: string, format: 'pdf' | 'notes', title: string, item: ZoteroItem, notes = false) => {
      if (choices.some(choice => choice.externalId === externalId)) return;
      const base = [item.year, item.doi, ...item.citationKeys, ...(item.searchTerms ?? [])].filter(Boolean).join(' ');
      const details = notes ? [`${item.annotations?.length ?? 0} annotations`, `${item.notes?.length ?? 0} notes`, base].filter(Boolean).join(' · ') : base;
      const id = createHash('sha256').update(JSON.stringify(['zotero', externalId, format])).digest('hex');
      choices.push({ id, title, details, format, externalId });
    };
    for (const item of this.localKnowledgeZotero()) {
      const ids = this.localKnowledgeIds(item);
      if (ids.pdf) add(ids.pdf, 'pdf', item.title, item);
      if (ids.notes) add(ids.notes, 'notes', `${item.title} — annotations and notes`, item, true);
    }
    for (const item of this.webZotero()?.items ?? []) {
      const attachments = (item.attachments ?? []).filter(attachment => attachment.remote);
      if (!attachments.length && item.remote?.[0]) attachments.push({ key: 'file', libraryID: 0, itemKey: item.key, remote: item.remote[0], name: item.remote[0].name });
      for (const attachment of attachments) add(`web:${item.library}/${item.key}/${attachment.key}`, 'pdf', item.title, item);
    }
    return choices;
  }
  private async zoteroKnowledgeFingerprint(choice: { externalId: string; format: 'pdf' | 'notes' }) {
    if (choice.format === 'notes') {
      const item = this.localKnowledgeItem(choice.externalId);
      return item ? `notes:${createHash('sha256').update(JSON.stringify([item.annotations ?? [], item.notes ?? []])).digest('hex')}` : null;
    }
    const local = this.localKnowledgePdf(choice.externalId);
    if (local) return fs.existsSync(local) ? `pdf:${await sha256(local)}` : null;
    const web = this.webKnowledgePdf(choice.externalId);
    return web ? `md5:${web.md5}` : null;
  }
  /** Local Zotero items with their picker metadata, annotations and notes,
   * cached by the same stamp as the matching index. */
  private localKnowledgeZotero() {
    const location = this.zoteroLocation();
    return this.desktopCatalog(location)?.items ?? this.profileKnowledge(location);
  }
  private profileKnowledge(location: ReturnType<typeof findZotero>) {
    if (!location) return [];
    const stamp = this.profileStamp(location);
    if (stamp === null) return this.knowledgeLocal?.dataDir === location.dataDir ? this.knowledgeLocal.items : [];
    if (this.knowledgeLocal?.stamp === stamp && this.knowledgeLocal.dataDir === location.dataDir) return this.knowledgeLocal.items;
    try {
      const items = readZotero(location, stamp, undefined, true);
      this.knowledgeLocal = { stamp, dataDir: location.dataDir, items };
      return items;
    } catch { return this.knowledgeLocal?.dataDir === location.dataDir ? this.knowledgeLocal.items : []; }
  }
  /** The items with a PDF in the Zotero library on this computer, read
   * again when its databases change; while one cannot be read, the last
   * read stands. */
  private localZotero(location = this.zoteroLocation(), catalog = true) {
    if (!location) return null;
    try {
      const stamp = zoteroStamp(location);
      if (this.local?.stamp !== stamp || (catalog && !this.local.catalog)) {
        if (catalog) this.localRevision++;
        this.local = localSnapshot(location, stamp, catalog);
      }
      this.localProblem = this.local.unsupported ? 'unreadable' : null;
      return this.local;
    } catch (cause) {
      this.localProblem = localProblem(cause);
      return this.local?.dataDir === location.dataDir ? this.local : null;
    }
  }

  // Settings and opening the Library can afford to await a fresh snapshot.
  // The existing synchronous paper lookup can reuse that same snapshot.
  private checkLocal() {
    const location = this.zoteroLocation();
    if (!location) {
      this.localRevision++;
      this.checking = undefined;
      this.localProblem = null;
      this.local = undefined;
      return Promise.resolve();
    }
    if (this.checking) return this.checking;
    const revision = this.localRevision;
    const pending = this.imports.read(location, this.local?.catalog ? this.local.stamp : undefined).then(local => {
      if (revision !== this.localRevision || this.stopped) return;
      if (local) { this.local = local; this.zotero = undefined; }
      this.localProblem = this.local?.unsupported ? 'unreadable' : null;
    }, cause => { if (revision === this.localRevision) this.localProblem = localProblem(cause); })
      .finally(() => { if (this.checking === pending) this.checking = undefined; });
    this.checking = pending;
    return pending;
  }

  private refreshImports() {
    if (this.stopped) return;
    const location = this.zoteroLocation();
    // A failed local read is not a disconnected folder. In particular
    // a partial WAL must not cause an account takeover and deletions.
    if (location ? this.localProblem || !this.local?.catalog || this.local.dataDir !== location.dataDir : this.zoteroDir()) {
      return this.imports.cancel();
    }
    const local = location && this.local?.dataDir === location.dataDir ? this.local : null;
    this.imports.refresh(local, this.account() ? this.cache() : null);
  }
  followZotero() {
    if (!this.imports.enabled) return;
    void this.checkLocal().then(() => this.refreshImports());
    if (this.account() && this.now >= this.retrySyncAt && (!this.cache() || this.now - this.cache()!.synced > RETRY_FAILED)) this.syncZotero();
  }
  async zoteroSettings(sync = false, choice?: unknown) {
    await this.refreshLocalZotero(sync);
    await this.checkLocal();
    if (choice !== undefined) {
      this.refreshImports();
      this.imports.choose(choice);
    }
    return this.zoteroStatus(sync, true);
  }

  /** The account's synced items with a PDF in Zotero's storage. */
  private webZotero() {
    const cache = this.account() ? this.cache() : null;
    if (!cache) return null;
    if (!this.webValue) {
      const stamp = `${cache.userID}:${cache.synced}`;
      const items = webItems(cache);
      this.webValue = { stamp, items, md5s: new Set(items.flatMap(item => item.remote?.map(file => file.md5) ?? [])) };
    }
    return this.webValue;
  }
  /** Whether a PDF downloaded from the account is still a file Zotero
   * stores: one deleted or replaced in Zotero is not. */
  private inAccount(pdf: Stored) {
    if (!pdf.remote) return true;
    const web = this.webZotero();
    return !web || web.md5s.has(pdf.md5 ?? '');
  }
  /** Zotero's items by citation key, identifier and title. An item on this
   * computer comes before the account's copy of it, whose PDF would have to
   * be downloaded. */
  private zoteroIndex() {
    // Synchronous paper matching reads only its original PDF index. Any
    // changed catalogue and annotations are read in the background.
    const local = this.desktopCatalog(this.zoteroLocation()) ?? this.localZotero(this.zoteroLocation(), false), web = this.webZotero();
    if (this.imports.enabled) void this.checkLocal().then(() => this.refreshImports());
    if (!local && !web) return null;
    const stamp = `${local?.stamp ?? ''}|${web?.stamp ?? ''}`;
    if (this.zotero?.stamp === stamp) return this.zotero;
    const index: ZoteroIndex = { stamp, byKey: new Map(), byDoi: new Map(), byArxiv: new Map(), byTitle: new Map() };
    const add = (map: Map<string, ZoteroItem[]>, key: string, item: ZoteroItem) => {
      const list = map.get(key);
      if (list) list.push(item); else map.set(key, [item]);
    };
    for (const item of [...local?.items ?? [], ...web?.items ?? []]) {
      for (const key of item.citationKeys) add(index.byKey, key, item);
      if (item.doi) add(index.byDoi, item.doi, item);
      if (item.arxiv) add(index.byArxiv, item.arxiv, item);
      const title = compact(item.title);
      if (title.length >= 12) add(index.byTitle, title, item);
    }
    return this.zotero = index;
  }
  private isDeclined(file: string, id: string, md5?: string) { return (this.declined.get(declinedKey(file, id, md5)) ?? 0) > this.now; }
  /** The Zotero item that is this entry's work, and the PDF of it to use:
   * one not declined, a main text before a supplement, preferring local copies
   * and falling through to subsequent matches when an item's files are declined. */
  private zoteroItem(index: ZoteroIndex, input: LibraryInput, known: Known) {
    // Two libraries can give unrelated works the same key, such as
    // smith2020, and two works the same title; identifiers that differ say
    // they are different works.
    const agrees = (item: ZoteroItem) => (!known.doi || !item.doi || item.doi === known.doi) && (!known.arxiv || !item.arxiv || item.arxiv === known.arxiv);
    const main = <T>(list: T[], name: (value: T) => string) => list.find(value => !/supp|appendix|slides|poster/i.test(name(value))) ?? list[0];
    if (known.workId && this.works.zoteroKeys(known.workId).length) {
      for (const { name, url, md5 } of this.attachments.all(known.workId)) {
        if (url && md5 && !this.isDeclined(String(url), known.ids[0], String(md5))) {
          return { remote: { name: String(name), url: String(url), md5: String(md5) } };
        }
      }
      return null;
    }
    const seen = new Set<ZoteroItem>();
    const candidates = [
      ...(known.ambiguous ? [] : index.byKey.get(input.key) ?? []).filter(item => agrees(item) && titleScore(item.title, input.fields.title ?? '') >= 0.8),
      ...(known.doi ? index.byDoi.get(known.doi) ?? [] : []),
      ...(known.arxiv ? index.byArxiv.get(known.arxiv) ?? [] : []),
      ...(known.ambiguous ? [] : index.byTitle.get(known.title) ?? []).filter(candidate => agrees(candidate) && (!known.year || !candidate.year || candidate.year === known.year)),
    ];
    for (const item of candidates) {
      if (seen.has(item)) continue;
      seen.add(item);
      const owner = known.workId && this.works.resolve(known.workId);
      if (owner && !this.works.acceptsZotero(owner, item)) continue;
      const files = item.pdfs.filter(file => !this.isDeclined(file, known.ids[0]));
      if (files.length) return { item, file: main(files, file => path.basename(file)) };
      const remote = (item.remote ?? []).filter(file => !this.isDeclined(file.url, known.ids[0], file.md5));
      if (remote.length) return { item, remote: main(remote, file => file.name) };
    }
    return null;
  }
  private claimZotero(known: Known, hash: string, item: ZoteroItem, file?: string) {
    const owner = known.workId ? this.works.resolve(known.workId) : this.works.match(known.input);
    if (owner && (this.works.zoteroKeys(owner).length || !this.works.acceptsZotero(owner, item))) {
      this.dropIfUnlinked(hash);
      return false;
    }
    const by = item.arxiv && item.arxiv === known.arxiv && item.doi !== known.doi ? 'arxiv:' + item.arxiv : lookupId(known);
    const extra = [item.doi && 'doi:' + item.doi, item.arxiv && 'arxiv:' + item.arxiv, titleId(compact(item.title), item.year, null)];
    return this.claim(known, hash, 'zotero', by, extra.filter((key): key is string => !!key), file);
  }
  /** Download a PDF from the account's Zotero storage for a work. One Zotero
   * does not have, as with files synced elsewhere than Zotero's storage, is
   * not asked for again; one that could not be reached, a while later. */
  private async fromAccount(remote: RemoteFile, item: ZoteroItem | undefined, known: Known) {
    const account = this.account(), generation = this.generation;
    // Zotero turned off or disconnected meanwhile gives nothing.
    if (!account || !this.useZotero()) return;
    const decline = (until: number) => { this.declined.set(declinedKey(remote.url, known.ids[0], remote.md5), until); };
    // Storage can advance before the catalog. Verify the streamed bytes
    // before publishing them, then back off just this version on mismatch.
    const got = await this.download(remote.url, this.zoteroAuth(account.key), {
      md5: remote.md5,
      mismatch: () => { if (!this.stopped && this.generation === generation && this.useZotero()) this.syncZotero(); },
    });
    if (got === 'unavailable') return decline(this.now + RETRY_FAILED);
    if (got && (this.generation !== generation || !this.useZotero())) return this.dropIfUnlinked(got.hash);
    if (!got) return decline(Infinity);
    const { hash } = got;
    if (this.rejected(known.ids, hash)) { this.dropIfUnlinked(hash); return decline(Infinity); }
    const stored = this.stored(hash);
    if (!stored || stored.source === 'zotero') {
      this.save(hash, { source: 'zotero', pages: null, text: 'pending', added: this.now, ...stored, remote: remote.url, md5: remote.md5 });
    }
    if (item) {
      if (!this.claimZotero(known, hash, item, remote.url)) return;
    } else if (!this.db.prepare(`UPDATE zotero_files SET hash=?,inspection=NULL WHERE (library,key) IN (
      SELECT library,key FROM zotero_attachments WHERE workId=? AND url=? AND md5=?)`)
      .run(hash, known.workId!, remote.url, remote.md5).changes) return this.dropIfUnlinked(hash);
    // REPLACE would skip the trigger that tells the works losing this PDF.
    this.works.transaction(() => {
      this.db.prepare('DELETE FROM zotero_downloads WHERE url=? AND (md5,hash) IS NOT (?,?)').run(remote.url, remote.md5, hash);
      this.db.prepare('INSERT OR IGNORE INTO zotero_downloads VALUES(?,?,?)').run(remote.url, remote.md5, hash);
    });
    this.imports.linked(hash);
    await this.text(hash);
  }
  /** Register a file Zotero keeps, validating its PDF header and hashing it only when it changed. */
  private async fromZotero(file: string) {
    const stamp = fileStamp(await fs.promises.stat(file, { bigint: true }));
    const fh = await fs.promises.open(file, 'r');
    try {
      const head = Buffer.alloc(5);
      const { bytesRead } = await fh.read(head, 0, 5, 0);
      if (bytesRead < 5 || !isPdf(head)) throw new Error('This file is not a PDF.');
    } finally { await fh.close(); }
    let hash = this.cachedHash(file, stamp);
    if (!hash) {
      hash = await sha256(file);
      const after = fileStamp(await fs.promises.stat(file, { bigint: true }));
      if (stamp.some((value, i) => value !== after[i])) throw new Error('The PDF changed while reading it.');
      this.cacheHash(file, stamp, hash);
    }
    const stored = this.stored(hash);
    if (!stored || (stored.file && !fs.existsSync(stored.file))) this.save(hash, { file, source: 'zotero', pages: stored?.pages ?? null, text: stored?.text ?? 'pending', added: stored?.added ?? this.now });
    return hash;
  }

  downloadedZotero(library: string, key: string, md5?: string) {
    if (!md5) return null;
    const url = `${API}/${library}/items/${key}/file`;
    const row = this.db.prepare('SELECT hash FROM zotero_downloads WHERE url=? AND md5=?').get(url, md5);
    return row && this.file(String(row.hash));
  }

  registerAttachment(pdf: Attachment, local: boolean) {
    const stat = fs.statSync(pdf.file, { bigint: true, throwIfNoEntry: false });
    if (!this.useZotero() || !stat || attachmentStamp(stat) !== pdf.stamp) return false;
    if (!local) return true;
    const stored = this.stored(pdf.hash);
    if (!stored || (stored.file && !fs.existsSync(stored.file))) {
      this.save(pdf.hash, { source: 'zotero', file: pdf.file, pages: null, text: 'pending', added: this.now });
    }
    const stamp = fileStamp(stat);
    if (this.cachedHash(pdf.file, stamp) !== pdf.hash) this.cacheHash(pdf.file, stamp, pdf.hash);
    return true;
  }

  // --- Finding PDFs --------------------------------------------------------

  private openalex<T>(route: string, deadline?: AbortSignal) {
    return this.request<T>(`${OPENALEX_API}/${route}`, 'application/json', async chunks => {
      const parts: Buffer[] = [];
      for await (const chunk of chunks) parts.push(Buffer.from(chunk));
      return JSON.parse(Buffer.concat(parts).toString('utf8')) as T;
    }, this.openalexAuth(), deadline);
  }
  searchOpenAlex<T>(title: string, signal: AbortSignal) {
    const fields = 'id,title,doi,type,publication_year,authorships,primary_location,biblio,abstract_inverted_index';
    return this.openalex<{ results: T[] }>(`works?search=${encodeURIComponent(title)}&per_page=10&select=${fields}`, signal);
  }
  /** The work as OpenAlex knows it: by DOI, or else by a title that is
   * the same work's, published within a year of the entry's. */
  private async work(input: LibraryInput, known: Known): Promise<Outcome<Work>> {
    const fields = 'select=id,title,publication_year,doi,open_access,best_oa_location,locations,has_content';
    if (known.doi) return known.doi.startsWith('10.48550/') ? null : this.openalex<Work>(`works/doi:${encodeURIComponent(known.doi)}?${fields}`);
    if (known.arxiv || !known.title || known.ambiguous) return null;
    const found = await this.openalex<{ results?: Work[] }>(`works?search=${encodeURIComponent(plain(input.fields.title ?? ''))}&per_page=5&${fields}`);
    if (!found || found === 'unavailable') return found;
    return found.results?.find(work => titleScore(work.title ?? '', input.fields.title ?? '') >= 0.9 && (!known.year || !work.publication_year || Math.abs(work.publication_year - known.year) <= 1)) ?? null;
  }
  private async candidates(input: LibraryInput, known: Known) {
    const found: Candidate[] = [];
    if (known.arxiv) found.push({ url: `https://export.arxiv.org/pdf/${known.arxiv}`, source: 'arxiv', trusted: true, by: 'arxiv:' + known.arxiv });
    const looked = await this.work(input, known), work = looked === 'unavailable' ? null : looked;
    const doi = known.doi ?? work?.doi?.replace(/^https?:\/\/doi\.org\//i, '').toLowerCase() ?? null;
    const landing = doi ? `https://doi.org/${doi}` : known.arxiv ? `https://arxiv.org/abs/${known.arxiv}` : null;
    if (work) {
      // Repositories such as arXiv hand PDFs to programs; publishers often
      // ask for a browser instead.
      const locations = [work.best_oa_location, ...work.locations ?? []].filter((item): item is Location => Boolean(item))
        .sort((a, b) => Number(b.source?.type === 'repository') - Number(a.source?.type === 'repository'));
      for (const location of locations.filter(item => item.pdf_url)) {
        const url = location.pdf_url!, id = ARXIV_URL.exec(url)?.[1];
        if (id) { if (!found.some(item => item.source === 'arxiv')) found.push({ url: `https://export.arxiv.org/pdf/${id}`, source: 'arxiv', trusted: false }); }
        else if (!found.some(item => item.url === url)) found.push({ url, source: 'open-access', trusted: false });
      }
      // An open work's landing page often names its PDF for citation
      // managers, as Springer's and many repositories' do.
      if (work.open_access?.is_oa) {
        for (const url of [...locations.map(item => item.landing_page_url), work.open_access.oa_url]) {
          if (url && !found.some(item => item.url === url)) found.push({ url, source: 'open-access', trusted: false, page: true });
        }
      }
      // When the author configured an OpenAlex API key and OpenAlex caches
      // a PDF for this work, keep it as a fallback after free direct copies.
      const workId = this.openalexAccount()?.key && work.has_content?.pdf ? openalexWorkId(work.id) : null;
      if (workId) {
        found.push({ url: `${OPENALEX_CONTENT}/works/${workId}.pdf`, source: 'open-access', trusted: false, openalexContent: true, displayUrl: landing ?? `https://openalex.org/${workId}` });
      }
    }
    return { found, unavailable: looked === 'unavailable', landing };
  }
  /** The PDF a landing page names in its citation_pdf_url tag, read from
   * the page's head. */
  private pdfOnPage(url: string) {
    return this.request<string>(url, 'text/html', async (chunks, response, final) => {
      if (!(response.headers.get('content-type') ?? '').includes('html')) return null;
      const decoder = new TextDecoder();
      let html = '';
      for await (const chunk of chunks) {
        html += decoder.decode(chunk, { stream: true });
        if (/<\/head>/i.test(html)) break;
      }
      for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
        if (!/name=["']citation_pdf_url["']/i.test(tag)) continue;
        const content = /content=["']([^"']+)["']/i.exec(tag)?.[1];
        try { if (content) return new URL(content.replace(/&amp;/g, '&'), final).href; } catch { return null; }
      }
      return null;
    });
  }
  /** Keep a downloaded PDF when accepts takes its text: a new one under
   * this source, and the same bytes as a Zotero file as the library's own
   * copy, so that they stay when Zotero is turned off. One refused leaves no
   * file behind and every other record as it was. */
  private async adopt(hash: string, source: LibrarySource, url: string, accepts: (snapshot: ReviewSnapshot | null) => boolean) {
    const stored = this.stored(hash);
    if (!stored) this.save(hash, { source, url, pages: null, text: 'pending', added: this.now });
    const snapshot = await this.text(hash);
    if (!accepts(snapshot)) {
      if (stored?.file) fs.rmSync(this.own(hash), { force: true }); else this.dropIfUnlinked(hash);
      return { snapshot, kept: false };
    }
    const latest = this.stored(hash);
    if (latest?.source === 'zotero') this.save(hash, { source, url, pages: latest.pages, text: latest.text, added: latest.added });
    return { snapshot, kept: true };
  }
  // Follow merges, but discard a lookup made through a released identifier.
  // A newly verified identifier may still be waiting for its first ingestion.
  private lookupIds(known: Known, by = lookupId(known)) {
    if (!known.workId) return this.works.known(known.input).ids;
    const id = this.works.resolve(known.workId);
    if (!id) return [];
    const ids = this.works.pdfIdentities(id);
    if (by && !ids.includes(by) && (known.ids.includes(by) || this.works.match(known.input) !== id)) return [];
    return ids;
  }
  private claim(known: Known, hash: string, source: LibrarySource, by = lookupId(known), extra: string[] = [], file?: string) {
    const ids = this.lookupIds(known, by);
    if (ids.length && !this.rejected(ids, hash)) {
      // Zotero's own identifiers can serve other papers too.
      const additional = extra.filter(key => !known.ids.includes(key) && this.works.unclaimed(key));
      this.works.transaction(() => this.link([...ids, ...additional], hash, false, source, file));
      if (this.linked({ ids })?.hash === hash) return true;
    }
    this.dropIfUnlinked(hash);
    return false;
  }

  // The bibliography scan can give a work the identifier its PDF was found by
  // only later. Correcting it then still takes the PDF along (releaseCorrected).
  private noteLookup(hash: string, by: string | null) {
    const pdf = this.stored(hash);
    if (pdf && by && !pdf.foundBy?.includes(by)) this.save(hash, { ...pdf, foundBy: [...pdf.foundBy ?? [], by] });
  }
  /** A work's place in a queue: a lookup already running under any of its
   * identifiers, which a scan can add to or reorder meanwhile, or a new one. */
  private job(kind: 'find' | 'zotero', known: Known) {
    const names = [lookupId(known), ...known.ids].filter(Boolean).map(id => `${kind}:${id}`);
    return names.find(name => this.queued.has(name)) ?? names[0];
  }

  private async find(input: LibraryInput, known: Known) {
    const { found, landing, unavailable } = await this.candidates(input, known);
    let failed = unavailable;
    for (const candidate of found) {
      if (this.stopped) return;
      // Publishers often turn programs away with errors that never end;
      // only arXiv being unreachable, or a host asking Papilot to come back
      // later, leaves the question open.
      const url = candidate.page ? await this.pdfOnPage(candidate.url) : candidate.url;
      if (url === 'unavailable') { if (this.backingOff(candidate.url)) failed = true; continue; }
      const auth = candidate.openalexContent ? this.openalexAuth() : undefined;
      const got = url && await this.download(url, auth);
      if (got === 'unavailable') { if (candidate.source === 'arxiv' || candidate.openalexContent || (url && this.backingOff(url, auth))) failed = true; continue; }
      if (!got) continue;
      const { hash } = got;
      if (this.rejected(known.ids, hash)) { this.dropIfUnlinked(hash); continue; }
      // A copy found by DOI or title is kept only when it is visibly this work.
      const { kept } = await this.adopt(hash, candidate.source, candidate.displayUrl ?? got.url, snapshot => candidate.trusted || Boolean(snapshot && looksLike(snapshot, input.fields.title ?? '', known.doi)));
      if (!kept || !this.file(hash)) continue;
      if (this.claim(known, hash, candidate.source, candidate.by)) this.noteLookup(hash, candidate.by ?? lookupId(known));
      return;
    }
    this.missed(this.lookupIds(known), { at: this.now, landing, ...(failed ? { failed: true } : {}) });
  }

  /** Stable continuation key derived strictly from the project scope, entry ID,
   * and raw BibTeX fields (via verify.ts's keyOf) so a newly verified DOI never
   * changes the key mid-lookup while editing any identifier field creates a new one. */
  private continuationKey(scope: string, input: LibraryInput) {
    return `${scope}|${input.id}|${keyOf(input)}`;
  }
  private trackContinuation(key: string, work: () => Promise<void>) {
    if (this.stopped || this.continuations.has(key)) return;
    this.continuations.add(key);
    let task!: Promise<void>;
    task = (async () => {
      try { await work(); }
      finally {
        this.continuations.delete(key);
        this.continuationTasks.delete(task);
      }
    })();
    this.continuationTasks.add(task);
  }
  private scheduleOnline(input: LibraryInput, known: Known, retry: boolean, poll = false) {
    if (this.stopped || this.linked(known) || !known.ids.length) return false;
    const queue = this.job('find', known) ?? `find:${input.id}`;
    if (this.queued.has(queue)) return true;
    const landing = known.doi ? `https://doi.org/${known.doi}` : known.arxiv ? `https://arxiv.org/abs/${known.arxiv}` : null;
    const missed = retry ? null : this.miss(known.ids);
    if (missed && (missed.failed ? poll || this.now - missed.at < RETRY_FAILED : this.now - missed.at < RETRY)) return false;
    this.enqueue('online', queue, () => this.find(input, known), () => this.missed(this.lookupIds(known), { at: this.now, landing, failed: true }));
    return true;
  }
  private enqueueZoteroMatch(match: NonNullable<ReturnType<Library['zoteroItem']>>, known: Known): Promise<void> {
    const { item, file, remote } = match;
    if (remote) {
      return this.enqueue('account', this.job('zotero', known), () => this.fromAccount(remote, item, known), () => {
        this.declined.set(declinedKey(remote.url, known.ids[0], remote.md5), this.now + RETRY_FAILED);
      });
    }
    const decline = () => { this.declined.set(declinedKey(file, known.ids[0]), Infinity); };
    return this.enqueue('local', this.job('zotero', known), async () => {
      if (!this.useZotero()) return;
      const hash = await this.fromZotero(file!);
      if (this.stopped || !this.useZotero()) return;
      if (this.rejected(known.ids, hash)) { decline(); return; }
      if (!this.claimZotero(known, hash, item, file)) return;
      this.imports.linked(hash);
      await this.text(hash);
    }, decline);
  }
  private async continueOnlineLookup(known: Known, options: { zotero: boolean; retry: boolean; poll: boolean; waitForCheck?: () => Promise<Record<string, ReferenceCheck>>; syncWait?: Promise<void> | null }) {
    let current = known.input;
    let updated = false;
    if (!this.stopped && !this.linked(known) && !known.doi && !known.arxiv && !current.check && options.waitForCheck) {
      const checks = await options.waitForCheck().catch(() => ({} as Record<string, ReferenceCheck>));
      if (checks[current.id]) {
        current = { ...current, check: checks[current.id] };
        // The identifier can belong to a work another paper cites. Its PDF
        // goes there, and the bibliography scan decides whether to join the
        // two. Otherwise stop when the author corrected or deleted this work.
        const verified = this.works.known(current), by = lookupId(verified), owner = by && this.works.owner(by);
        if (!owner && known.workId && (!verified.workId || verified.workId !== this.works.resolve(known.workId))) return;
        // A PDF the author added to this work or took away from it still counts.
        const ids = known.ids;
        known = owner ? this.works.known(current, owner) : verified;
        known.ids = [...new Set([...known.ids, ...ids])];
        updated = true;
      }
    }
    if (this.stopped || this.linked(known)) return;
    // Newly verified identifiers (DOI/arXiv) may match a Zotero item that a
    // short or differing title could not match earlier.
    if (updated && options.zotero && this.useZotero() && known.ids.length) {
      if (options.syncWait) await options.syncWait;
      if (this.stopped || this.linked(known)) return;
      const refreshed = this.zoteroIndex();
      const syncedMatch = refreshed ? this.zoteroItem(refreshed, current, known) : null;
      if (syncedMatch) {
        await this.enqueueZoteroMatch(syncedMatch, known);
        if (this.stopped || this.linked(known)) return;
      }
    }
    this.scheduleOnline(current, known, options.retry, options.poll);
  }

  /** Each entry's PDF, or why it has none, starting online or remote Zotero
   * work only when allowed (start !== false). When start is false (GET / polls),
   * this method strictly reads local state/Zotero files and observes in-flight
   * jobs without starting any network requests. */
  status(inputs: LibraryInput[], options: { online: boolean; zotero: boolean; start?: boolean; entry?: string; retry?: boolean; poll?: boolean; scope?: string; workId?: string; workIds?: Map<string, string>; waitForCheck?: () => Promise<Record<string, ReferenceCheck>> }) {
    const entries: Record<string, Omit<LibraryEntry, 'workId'>> = {};
    const allowNetwork = options.start !== false;
    // Sync Zotero cloud only when network work is allowed (not on read-only GET).
    if (options.zotero && !options.poll && allowNetwork) this.syncZotero();
    const index = options.zotero && !(options.workId && options.poll) ? this.zoteroIndex() : null;
    const syncingZotero = options.zotero && !!this.syncTask;
    const firstSync = syncingZotero && !this.cache();
    const start = options.start ?? options.online;
    const explicitStart = options.start === true;
    const scope = options.scope ?? '';
    let pending = 0;
    for (const input of inputs) {
      const known = this.works.known(input, options.workId ?? options.workIds?.get(input.id));
      const queue = this.job('find', known) ?? `find:${input.id}`;
      const cKey = this.continuationKey(scope, input);
      const found = this.linked(known, options.zotero);
      if (found) {
        const { pdf } = found;
        if (pdf.text === 'pending') {
          pending++;
          // A PDF that cannot be read counts as one without text.
          this.enqueue('local', `text:${found.hash}`, async () => { await this.text(found.hash); }, () => { const latest = this.stored(found.hash); if (latest) this.save(found.hash, { ...latest, text: 'none' }); });
        }
        entries[input.id] = { pdf: this.pdfInfo(found), find: null, landing: null };
        continue;
      }
      const entrySelected = !options.entry || options.entry === input.id;
      const targeted = options.online && start && entrySelected;
      const explicitSelected = explicitStart && entrySelected;
      const zoteroQueueId = known.ids.length ? this.job('zotero', known) : null;
      const match = index && known.ids.length ? this.zoteroItem(index, input, known) : null;
      // When an incremental or first Zotero sync is running for an explicit Find,
      // wait for sync to finish before downloading a potentially stale cached remote attachment.
      if (match && !(match.remote && syncingZotero && explicitSelected)) {
        if (match.remote && (!allowNetwork || !entrySelected)) {
          if (zoteroQueueId && this.queued.has(zoteroQueueId)) {
            pending++;
            entries[input.id] = { pdf: null, find: 'waiting', landing: null };
            continue;
          }
          // Read-only GET or unrelated single-entry POST must not start remote Zotero downloads.
        } else {
          pending++;
          entries[input.id] = { pdf: null, find: 'waiting', landing: null };
          const job = this.enqueueZoteroMatch(match, known);
          if (explicitSelected) {
            const syncWait = syncingZotero ? this.syncTask : null;
            this.trackContinuation(cKey, async () => {
              await job;
              if (this.stopped || this.linked(known)) return;
              if (syncWait) {
                await syncWait;
                if (this.stopped || this.linked(known)) return;
                const refreshed = this.useZotero() ? this.zoteroIndex() : null;
                const syncedMatch = refreshed ? this.zoteroItem(refreshed, input, known) : null;
                if (syncedMatch) {
                  await this.enqueueZoteroMatch(syncedMatch, known);
                  if (this.stopped || this.linked(known)) return;
                }
              }
              if (options.online) {
                await this.continueOnlineLookup(known, { zotero: options.zotero, retry: Boolean(options.retry), poll: Boolean(options.poll), waitForCheck: options.waitForCheck, syncWait });
              }
            });
          }
          continue;
        }
      }
      if (syncingZotero && known.ids.length && (firstSync || explicitSelected)) {
        pending++;
        entries[input.id] = { pdf: null, find: 'waiting', landing: null };
        if (explicitSelected) {
          const syncWait = this.syncTask;
          this.trackContinuation(cKey, async () => {
            if (syncWait) await syncWait;
            if (this.stopped || this.linked(known)) return;
            const refreshed = this.useZotero() ? this.zoteroIndex() : null;
            const syncedMatch = refreshed ? this.zoteroItem(refreshed, input, known) : null;
            if (syncedMatch) {
              await this.enqueueZoteroMatch(syncedMatch, known);
              if (this.stopped || this.linked(known)) return;
            }
            if (options.online) {
              await this.continueOnlineLookup(known, { zotero: options.zotero, retry: Boolean(options.retry), poll: Boolean(options.poll), waitForCheck: options.waitForCheck });
            }
          });
        }
        continue;
      }
      const landing = known.doi ? `https://doi.org/${known.doi}` : known.arxiv ? `https://arxiv.org/abs/${known.arxiv}` : null;
      if (zoteroQueueId && this.queued.has(zoteroQueueId)) {
        pending++;
        entries[input.id] = { pdf: null, find: 'waiting', landing };
        continue;
      }
      if (this.continuations.has(cKey)) {
        pending++;
        entries[input.id] = { pdf: null, find: 'waiting', landing };
        continue;
      }
      if (!options.online) { entries[input.id] = { pdf: null, find: 'off', landing }; continue; }
      if (this.queued.has(queue)) {
        pending++;
        entries[input.id] = { pdf: null, find: this.lanes.online.active === queue ? 'searching' : 'waiting', landing };
        continue;
      }
      // Without an identifier of its own, an entry explicitly asked to look online
      // waits for the online check in a POST-owned background continuation.
      if (!known.doi && !known.arxiv && !input.check && !options.workId) {
        if (targeted) {
          if (options.waitForCheck) {
            const syncWait = syncingZotero ? this.syncTask : null;
            this.trackContinuation(cKey, () => this.continueOnlineLookup(known, { zotero: options.zotero, retry: Boolean(options.retry), poll: Boolean(options.poll), waitForCheck: options.waitForCheck, syncWait }));
          }
          pending++;
          entries[input.id] = { pdf: null, find: 'waiting', landing: null };
          continue;
        }
        // An unchecked entry with a short title has not been verified yet; leave it
        // unsearched (null) rather than 'unidentified' so bulk Find PDFs remains available.
        if (!known.ids.length && known.title) {
          entries[input.id] = { pdf: null, find: null, landing };
          continue;
        }
      }
      if (!known.ids.length) { entries[input.id] = { pdf: null, find: 'unidentified', landing }; continue; }
      const missed = targeted && options.retry ? null : this.miss(known.ids);
      if (missed && (!targeted || (missed.failed ? options.poll || this.now - missed.at < RETRY_FAILED : this.now - missed.at < RETRY))) {
        entries[input.id] = { pdf: null, find: missed.failed ? 'unreachable' : missed.removed ? 'removed' : known.doi || known.arxiv || missed.landing ? 'paywalled' : 'unidentified', landing: missed.landing ?? landing };
        continue;
      }
      if (!targeted) {
        entries[input.id] = { pdf: null, find: null, landing };
        continue;
      }
      pending++;
      this.enqueue('online', queue, () => this.find(input, known), () => this.missed(this.lookupIds(known), { at: this.now, landing, failed: true }));
      entries[input.id] = { pdf: null, find: this.lanes.online.active === queue ? 'searching' : 'waiting', landing };
    }
    return { entries, pending, ...(options.zotero && this.account() ? { zoteroCloud: true } : {}) };
  }

  // --- The author's own PDFs -----------------------------------------------

  /** Keep the author's bytes as a library file, writing them again if a
   * concurrent removal took the file away. Synchronous, so nothing runs
   * between it and the link that follows. */
  private keep(hash: string, bytes: Uint8Array) {
    const file = this.own(hash);
    if (!fs.existsSync(file)) {
      const temporary = path.join(this.dir, 'files', `.${randomUUID()}.tmp`);
      fs.writeFileSync(temporary, bytes);
      fs.renameSync(temporary, file);
    }
    this.recordAuthorPdf(hash);
  }

  /** Keep a staged file on disk as a library file, restoring it if a
   * concurrent removal took the file away. Synchronous, so nothing runs
   * between it and the link that follows. */
  private placeFile(hash: string, sourceFile: string, preserveSource: boolean) {
    const file = this.own(hash);
    if (!fs.existsSync(file)) {
      if (preserveSource) {
        try { fs.linkSync(sourceFile, file); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
          const temporary = path.join(this.dir, 'files', `.${randomUUID()}.tmp`);
          try { fs.copyFileSync(sourceFile, temporary); fs.renameSync(temporary, file); }
          finally { fs.rmSync(temporary, { force: true }); }
        }
      } else {
        fs.renameSync(sourceFile, file);
      }
      return true;
    }
    return false;
  }

  private recordAuthorPdf(hash: string) {
    const stored = this.stored(hash);
    if (stored?.source !== 'author') this.save(hash, { source: 'author', pages: stored?.pages ?? null, text: stored?.text ?? 'pending', added: this.now });
  }

  private resolveTarget(inputs: LibraryInput[], target?: string) {
    const input = target ? inputs.find(item => item.id === target) : undefined;
    if (target && !input) throw Object.assign(new Error('This entry is no longer in the bibliography. Refresh the library.'), { statusCode: 404 });
    if (input && !input.fields.title && !identify(input).ids.length) throw Object.assign(new Error('Add a title or identifier to this entry to keep a PDF for it.'), { statusCode: 400 });
    return input;
  }

  private async attachAuthorPdf(hash: string, ensure: (final: boolean) => void, inputs: LibraryInput[], input?: LibraryInput) {
    ensure(Boolean(input));
    if (!input) {
      const snapshot = await this.text(hash);
      input = (snapshot && matchPdf(snapshot, inputs.filter(item => !this.rejected(this.works.known(item).ids, hash)))) || undefined;
      if (!input) { this.dropIfUnlinked(hash); return { entry: null }; }
      ensure(true);
    }
    const replaced = this.works.transaction(() => {
      const [workId] = this.works.ingest([input]);
      return this.linkAuthorPdf(this.works.pdfIdentities(workId), hash, workId);
    });
    this.afterLink(hash, replaced);
    return { entry: input.id, hash };
  }

  attachWorkPdf(workId: string, file: string, hash: string) {
    const id = this.works.live(workId);
    if (!id) throw Object.assign(new Error('This work is no longer in the library.'), { statusCode: 404 });
    if (id !== workId) throw Object.assign(new Error('This work was merged. Reopen it before replacing its PDF.'), { statusCode: 409, code: 'WORK_CHANGED' });
    this.commitAddition({ file, hash }, () => id);
  }

  // Place immutable content first, retaining the staged copy until COMMIT.
  // No link can outlive a rolled-back work, and background jobs only see
  // committed records.
  commitAddition(pdf: { file: string; hash: string } | undefined, save: () => string) {
    const installed = pdf && this.placeFile(pdf.hash, pdf.file, true);
    let replaced = new Set<string>(), id: string;
    try {
      id = this.works.transaction(() => {
        const workId = save();
        if (pdf) {
          const ids = this.works.pdfIdentities(workId);
          if (!ids.length) throw Object.assign(new Error('Add a title or identifier before attaching a PDF.'), { statusCode: 400 });
          this.recordAuthorPdf(pdf.hash);
          replaced = this.linkAuthorPdf(ids, pdf.hash, workId);
        }
        return workId;
      });
    } catch (cause) {
      if (installed && pdf && !this.stored(pdf.hash)) fs.rmSync(this.own(pdf.hash), { force: true });
      throw cause;
    }
    if (pdf) this.afterLink(pdf.hash, replaced);
    return id;
  }

  private linkAuthorPdf(ids: string[], hash: string, workId?: string) {
    if (workId) this.db.prepare('UPDATE works SET preferredPdf=NULL WHERE id=? AND preferredPdf IS NOT NULL').run(workId);
    const replaced = new Set(ids.flatMap(id => this.binding.all(id)).map(row => String(row.hash)).filter(other => other !== hash));
    for (const other of replaced) this.rememberPdf(other, ids[0], workId);
    for (const id of ids) this.db.prepare('DELETE FROM rejected WHERE identity = ? AND hash = ?').run(id, hash);
    this.link(ids, hash, true, 'author');
    return replaced;
  }

  private afterLink(hash: string, replaced: Set<string>) {
    for (const other of replaced) this.dropIfUnlinked(other);
    this.imports.linked(hash);
    this.enqueue('local', `text:${hash}`, async () => { await this.text(hash); }, () => {});
  }

  /** Add a PDF the author gives. Given an entry, the PDF becomes that
   * entry's, replacing any other; otherwise it goes to the entry its first
   * pages name, unless the author took this file away from it, and is
   * dropped when none does. */
  async add(bytes: Uint8Array, inputs: LibraryInput[], target?: string) {
    if (!isPdf(bytes)) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
    const hash = createHash('sha256').update(bytes).digest('hex');
    const input = this.resolveTarget(inputs, target);
    return this.attachAuthorPdf(hash, () => this.keep(hash, bytes), inputs, input);
  }

  /** Stream a PDF the author gives straight to disk without buffering the full
   * file in memory. Rejects non-PDF payloads after checking the first 5 bytes. */
  async addStream(stream: NodeJS.ReadableStream, inputs: LibraryInput[], target?: string, signal?: AbortSignal) {
    const input = this.resolveTarget(inputs, target);
    const temporary = path.join(this.dir, 'files', `.${randomUUID()}.tmp`);
    try {
      const digest = await this.streamPdf(stream, temporary, Infinity, signal);
      return await this.attachAuthorPdf(digest, final => {
        this.placeFile(digest, temporary, !final);
        this.recordAuthorPdf(digest);
      }, inputs, input);
    } finally { await fs.promises.rm(temporary, { force: true }).catch(() => undefined); }
  }

  async streamPdf(stream: NodeJS.ReadableStream, temporary: string, limit: number, signal?: AbortSignal) {
    let size = 0;
    const readable = stream as Readable;
    const onAbort = () => {
      if (!readable.destroyed) readable.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      if (readable.destroyed && !readable.readableEnded) {
        throw readable.errored ?? Object.assign(new DOMException('Premature close', 'AbortError'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
      }
      const hash = createHash('sha256');
      let head = Buffer.alloc(0), pdf: boolean | null = null;
      try {
        await pipeline(Readable.from((async function* () {
          signal?.throwIfAborted();
          if (readable.destroyed && !readable.readableEnded) {
            throw readable.errored ?? Object.assign(new DOMException('Premature close', 'AbortError'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
          }
          for await (const chunk of stream) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
            size += buffer.length;
            if (size > limit) throw Object.assign(new Error('This PDF file is too large to import.'), { statusCode: 413 });
            if (pdf === null) {
              head = Buffer.concat([head, buffer]);
              if (head.length < 5) continue;
              if (!(pdf = isPdf(head))) return;
              hash.update(head);
              const first = head;
              head = Buffer.alloc(0);
              yield first;
              continue;
            }
            hash.update(buffer);
            yield buffer;
          }
        })()), fs.createWriteStream(temporary, { flags: 'wx' }), { signal });
      } catch (error) {
        // Early return on a non-PDF destroys IncomingMessage, which can emit 'aborted'
        // and abort `signal` during teardown; preserve the 400 validation error.
        if (pdf === false) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
        throw error;
      }
      if (!pdf) throw Object.assign(new Error('This file is not a PDF.'), { statusCode: 400 });
      return hash.digest('hex');
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private agentTarget(input: LibraryInput) {
    const known = this.works.known(input), by = lookupId(known);
    // A title check can return another work's DOI. The agent chose the
    // bibliography entry, so use its own identity to check and keep the PDF.
    const owner = input.check?.status === 'verified' && by && this.works.owner(by);
    if (owner) {
      const entry = this.works.known({ ...input, check: undefined });
      if (entry.workId && entry.workId !== owner) return entry;
    }
    return known;
  }

  /** Add a PDF an agent found at a public address for an entry without one.
   * The library downloads it itself and keeps it only when its first page
   * shows the work's DOI or full title, so that a later paper citing the
   * work, as one by the same authors may, is not taken for it; a refusal
   * says why, for the agent to look further. */
  async addFrom(url: string, input: LibraryInput) {
    const known = this.agentTarget(input), refuse = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
    if (!known.ids.length) throw refuse('This entry has no DOI, arXiv identifier, author or year to keep a PDF for. Tell the author.');
    if (this.linked(known)) throw refuse(`${input.key} already has a PDF in the library.`);
    const got = await this.download(url);
    if (got === 'unavailable') throw refuse('Could not reach that address. Try again later or find another copy.');
    if (!got) throw refuse('That address gave no PDF: it may need a browser or a sign-in, or not be a public web address. Find a direct link to an openly available PDF.');
    return this.verifyAndClaimAgentPdf(got.hash, got.url, input, known, refuse);
  }

  /** Add PDF bytes obtained for an entry (such as a completed PDF downloaded
   * through Papilot Desktop's built-in browser), enforcing the same first-page
   * title/DOI check and rejection tracking as addFrom. */
  async addFromBytes(bytes: Uint8Array, input: LibraryInput, sourceUrl = '') {
    const known = this.agentTarget(input), refuse = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
    if (!known.ids.length) throw refuse('This entry has no DOI, arXiv identifier, author or year to keep a PDF for. Tell the author.');
    if (this.linked(known)) throw refuse(`${input.key} already has a PDF in the library.`);
    if (!isPdf(bytes)) throw refuse('This file is not a PDF.');
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (this.rejected(known.ids, hash)) throw refuse('The author took this PDF away from this work as not being it.');
    this.writeOwnFile(hash, bytes);
    let safeUrl = '';
    if (sourceUrl && sourceUrl.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(sourceUrl)) {
      try {
        const parsed = new URL(sourceUrl.trim());
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.href.length <= 4096) {
          safeUrl = parsed.href;
        }
      } catch { /* drop malformed source URL */ }
    }
    return this.verifyAndClaimAgentPdf(hash, safeUrl, input, known, refuse, bytes);
  }

  private writeOwnFile(hash: string, bytes: Uint8Array) {
    const file = this.own(hash);
    if (fs.existsSync(file)) return;
    const temporary = path.join(this.dir, 'files', `.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, bytes);
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private async verifyAndClaimAgentPdf(
    hash: string,
    sourceUrl: string,
    input: LibraryInput,
    known: Known,
    refuse: (message: string) => Error,
    bytes?: Uint8Array,
  ) {
    if (this.rejected(known.ids, hash)) { this.dropIfUnlinked(hash); throw refuse('The author took this PDF away from this work as not being it.'); }
    const preStored = this.stored(hash);
    let result: { snapshot: ReviewSnapshot | null; kept: boolean };
    try {
      result = await this.adopt(hash, 'agent', sourceUrl, snapshot => Boolean(snapshot && looksLike({ ...snapshot, lines: snapshot.lines.filter(line => line.page === 0) }, input.fields.title ?? '', known.doi)));
    } catch (error) {
      if (preStored?.file) fs.rmSync(this.own(hash), { force: true }); else this.dropIfUnlinked(hash);
      throw error;
    }
    const { snapshot, kept } = result;
    if (!kept) throw refuse(snapshot ? 'The first page of this PDF shows neither the work\'s full title nor its DOI, so it was not kept. Find a copy of this work itself.' : 'This PDF has no selectable text, so Papilot cannot check that it is the work. Tell the author, who can add it in Library.');
    // If a concurrent unlinked cleanup removed the file while adopting, restore from bytes if available.
    if (!this.file(hash)) {
      if (bytes) {
        this.writeOwnFile(hash, bytes);
        if (!this.stored(hash)) this.save(hash, { source: 'agent', url: sourceUrl, pages: snapshot?.lines.reduce((m, l) => Math.max(m, l.page + 1), 0) ?? null, text: 'ready', added: this.now });
      } else {
        throw refuse('Could not reach that address. Try again later or find another copy.');
      }
    }
    // Another PDF linked meanwhile stays the entry's.
    if (!this.claim(known, hash, 'agent')) throw refuse(`${input.key} changed while adding the PDF. Check the entry and try again.`);
    return { hash, pages: this.stored(hash)?.pages ?? null };
  }

  /** Take an entry's PDF away, for one that is not of this work. Papilot
   * will not link the same file to it again by itself. */
  remove(input: LibraryInput) {
    const known = this.works.known(input), found = this.linked(known);
    if (!found) return;
    this.works.transaction(() => {
      this.rememberPdf(found.hash, known.ids[0], known.workId);
      if (known.workId) this.db.prepare(`UPDATE works SET data=json_set(data,'$.zotero.touched',json('true')),
        updatedAt=MAX(updatedAt+1,library_now()) WHERE id=? AND json_extract(data,'$.zotero') IS NOT NULL`).run(known.workId);
      for (const id of known.ids) {
        this.db.prepare('INSERT OR IGNORE INTO rejected(identity, hash) VALUES (?, ?)').run(id, found.hash);
        this.db.prepare('DELETE FROM links WHERE identity = ? AND hash = ?').run(id, found.hash);
      }
      this.missed(known.ids, { at: this.now, landing: known.doi ? `https://doi.org/${known.doi}` : known.arxiv ? `https://arxiv.org/abs/${known.arxiv}` : null, removed: true });
    });
    const { source, file, remote, md5 } = found.pdf;
    if (source === 'zotero' && (file || remote)) this.declined.set(declinedKey(file ?? remote!, known.ids[0], file ? undefined : md5), Infinity);
    this.dropIfUnlinked(found.hash);
  }

  // --- The Zotero account --------------------------------------------------

  private account() { return this.accountValue === undefined ? (this.accountValue = this.accounts.account()) : this.accountValue; }
  private cache() { return this.cacheValue === undefined ? (this.cacheValue = this.accounts.cache()) : this.cacheValue; }
  private readonly zoteroGet: Get = (url, key) => this.request(url, 'application/json', async (chunks, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of chunks) parts.push(Buffer.from(chunk));
    return { body: JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown, headers: response.headers };
  }, this.zoteroAuth(key));

  private syncId() { return `zotero-sync:${this.generation}`; }
  /** Sync the account's libraries, one sync at a time. */
  syncZotero() {
    const account = this.account(), generation = this.generation;
    if (!account) return;
    const id = this.syncId();
    const task = this.enqueue('account', id, async () => {
      const { cache, problem } = await syncAccount(account, this.cache(), this.zoteroGet, this.now);
      // An account disconnected or replaced meanwhile keeps nothing.
      if (this.stopped || this.generation !== generation) return;
      this.syncProblem = problem;
      this.retrySyncAt = problem ? this.now + RETRY_FAILED : 0;
      if (cache) {
        const previous = this.cache();
        this.accounts.saveCache(cache, previous);
        this.cacheValue = cache;
        if (cache.libraries !== previous?.libraries) {
          this.webValue = undefined;
          this.zotero = undefined;
        }
      }
      if (this.imports.enabled) {
        await this.checkLocal();
        this.refreshImports();
      }
    }, () => {
      if (generation === this.generation) {
        this.syncProblem = 'unreachable';
        this.retrySyncAt = this.now + RETRY_FAILED;
      }
    });
    // A Find waiting for sync must see the corresponding attachments.
    const ready = task.then(() => this.imports.idle());
    this.syncTask = ready;
    void ready.finally(() => { if (this.syncTask === ready) this.syncTask = null; });
  }
  /** Sync the connected account now and wait for that sync, for checks that
   * compare the latest cloud attachment versions. Returns why the sync could
   * not complete, so callers do not mistake unavailable data for removals. */
  async refreshZoteroAccount(): Promise<SyncProblem | null> {
    if (!this.account()) return null;
    this.syncZotero();
    const task = this.syncTask;
    if (task) await task.catch(() => undefined);
    return this.syncProblem;
  }
  /** Connect the account an API key belongs to, in place of any other. */
  async connectZotero(key: string) {
    const trimmed = key.trim();
    if (!/^[A-Za-z0-9]+$/.test(trimmed)) throw Object.assign(new Error('Zotero does not accept this key. Check it and try again.'), { statusCode: 400 });
    const account = await checkKey(trimmed, this.zoteroGet);
    this.disconnectZotero();
    this.accounts.save(account);
    this.accountValue = account;
    this.syncZotero();
  }
  /** Forget the account: its key, its items and the PDFs downloaded from it. */
  disconnectZotero() {
    this.generation++;
    this.accounts.remove();
    this.accountValue = null;
    this.cacheValue = null;
    this.webValue = undefined;
    this.zotero = undefined;
    if (this.imports.enabled) this.refreshImports();
    this.syncProblem = null;
    this.retrySyncAt = 0;
    this.db.exec("DELETE FROM links WHERE identity IN (SELECT identity FROM link_details WHERE source='zotero' AND file LIKE 'https://%')");
    for (const { hash, data } of this.db.prepare('SELECT hash, data FROM pdfs').all() as { hash: string; data: string }[]) {
      const pdf = JSON.parse(data) as Stored;
      if (pdf.source !== 'zotero' || (!pdf.remote && pdf.file)) continue;
      const local = this.localCopy(hash, pdf);
      if (!local) this.forget(hash);
      else {
        this.save(hash, { ...pdf, file: local.file, remote: undefined, md5: undefined });
      }
      fs.rmSync(this.own(hash), { force: true });
    }
    this.db.exec('DELETE FROM zotero_downloads');
    for (const key of this.declined.keys()) if (key.startsWith(API)) this.declined.delete(key);
  }

  /** The Zotero libraries PDFs are taken from: the one on this computer,
   * with how many of its items have a PDF and a citation key to match by,
   * and the account's, syncing it first when asked. */
  zoteroStatus(sync = false, prepared = false): ZoteroStatus {
    const location = this.zoteroLocation(), local = this.desktopCatalog(location) ?? (location && (prepared ? this.local : this.localZotero(location))), chosen = this.zoteroDir();
    const account = this.account(), cache = this.cache();
    if (sync || (this.now >= this.retrySyncAt && cache?.libraries.some(l => !l.annotations))) this.syncZotero();
    this.refreshImports();
    return {
      local: { chosen, ...(local ? { state: 'ready', dataDir: local.dataDir, ...local.counts } : location ? { state: 'unreadable', dataDir: location.dataDir } : { state: 'missing' }) },
      account: account ? { username: account.username, libraries: webCounts(cache), syncing: this.queued.has(this.syncId()), synced: cache?.synced ?? null, problem: this.syncProblem } : null,
      use: this.useZotero(),
      import: this.imports.status((location ? this.localProblem : null) ?? this.syncProblem, cache),
    };
  }

  /** The data directory the author chose for Zotero on this computer, if any. */
  private zoteroDir() { return (this.db.prepare("SELECT value FROM settings WHERE name = 'zoteroDir'").get() as { value: string } | undefined)?.value ?? null; }
  /** Where Zotero keeps its database and files: the folder the author chose,
   * or else the one Zotero's settings name. Linked files stay relative to
   * the folder Zotero's settings give for them. */
  private zoteroLocation() {
    const found = (this.options.findZotero ?? findZotero)(), chosen = this.zoteroDir();
    if (!chosen) return found;
    const base = found ? found.base : this.local?.dataDir === chosen ? this.local.base : null;
    return fs.existsSync(path.join(chosen, 'zotero.sqlite')) ? { dataDir: chosen, base } : null;
  }
  /** Choose Zotero's data directory, the folder with zotero.sqlite, or go
   * back to the one Zotero's settings name. */
  setZoteroDir(dir: string | null) {
    this.desktop = undefined;
    this.desktopRead = undefined;
    if (dir === null) this.db.prepare("DELETE FROM settings WHERE name = 'zoteroDir'").run();
    else {
      const folder = path.resolve(dir.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
      if (!fs.existsSync(path.join(folder, 'zotero.sqlite'))) throw Object.assign(new Error('This folder has no zotero.sqlite. Choose Zotero\'s data directory, the folder with zotero.sqlite and storage.'), { statusCode: 400 });
      this.db.prepare("INSERT OR REPLACE INTO settings(name, value) VALUES ('zoteroDir', ?)").run(folder);
    }
    this.localRevision++;
    this.checking = undefined;
    this.imports.cancel();
  }
  /** Whether works take PDFs from Zotero, for every paper and browser. */
  useZotero() { return (this.db.prepare("SELECT value FROM settings WHERE name = 'zotero'").get() as { value: string } | undefined)?.value !== 'off'; }
  /** Turned off, every work loses its Zotero PDF at once, for agents too,
   * and copies downloaded from the account go; turned on, works are matched
   * with Zotero again as their papers are looked at. */
  setUseZotero(use: boolean) {
    if (this.useZotero() === use) return;
    this.desktop = undefined;
    this.desktopRead = undefined;
    this.db.prepare("INSERT OR REPLACE INTO settings(name, value) VALUES ('zotero', ?)").run(use ? 'on' : 'off');
    if (this.imports.enabled) this.refreshImports();
    if (use) return;
    this.db.exec("DELETE FROM links WHERE identity IN (SELECT identity FROM link_details WHERE source='zotero')");
    for (const { hash, data } of this.db.prepare('SELECT hash, data FROM pdfs').all() as { hash: string; data: string }[]) {
      const pdf = JSON.parse(data) as Stored;
      if (pdf.source !== 'zotero') continue;
      if (!pdf.file) this.forget(hash);
    }
  }

  // --- OpenAlex API key ----------------------------------------------------

  private openalexAccount() { return this.openalexAccountValue === undefined ? (this.openalexAccountValue = this.openalexAccounts.account()) : this.openalexAccountValue; }
  private readonly openalexGet: OpenAlexGet = (url, key) => this.request(url, 'application/json', async (chunks, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of chunks) parts.push(Buffer.from(chunk));
    return { body: JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown, headers: response.headers };
  }, this.openalexAuth(key));

  /** Status of the configured OpenAlex API key, refreshing the daily budget when asked. */
  async openalexStatus(refresh = false): Promise<OpenAlexStatus> {
    const account = this.openalexAccount();
    if (!account) return { configured: false, savedAt: null, budget: null, problem: null };
    if (refresh) {
      const generation = this.openalexGeneration;
      const result = await fetchOpenAlexBudget(account.key, this.openalexGet);
      if (this.openalexGeneration === generation && this.openalexAccount()?.key === account.key) {
        this.openalexProblem = result.problem;
        if (result.budget) this.openalexBudget = result.budget;
      }
    }
    const latest = this.openalexAccount();
    if (!latest) return { configured: false, savedAt: null, budget: null, problem: null };
    return { configured: true, savedAt: latest.savedAt, budget: this.openalexBudget, problem: this.openalexProblem };
  }

  /** Verify and save an OpenAlex API key, clearing cached misses so the next
   * manual lookup can retry with OpenAlex's higher limits and cached PDFs. */
  async connectOpenAlex(key: string): Promise<OpenAlexStatus> {
    const trimmed = key.trim();
    if (!trimmed || /\s/.test(trimmed)) throw Object.assign(new Error('OpenAlex does not accept this key. Check it and try again.'), { statusCode: 400 });
    const generation = ++this.openalexGeneration;
    const { account, budget } = await checkOpenAlexKey(trimmed, this.openalexGet, this.now);
    if (this.stopped || this.openalexGeneration !== generation) return this.openalexStatus(false);
    this.openalexAccounts.save(account);
    this.openalexAccountValue = account;
    this.openalexBudget = budget;
    this.openalexProblem = null;
    for (const row of this.db.prepare('SELECT identity, data FROM misses').all() as { identity: string; data: string }[]) {
      const miss = JSON.parse(row.data) as Miss;
      if (!miss.removed) this.db.prepare('DELETE FROM misses WHERE identity = ?').run(row.identity);
    }
    return { configured: true, savedAt: account.savedAt, budget, problem: null };
  }

  /** Forget the saved OpenAlex API key. */
  disconnectOpenAlex(): OpenAlexStatus {
    this.openalexGeneration++;
    this.openalexAccounts.remove();
    this.openalexAccountValue = null;
    this.openalexBudget = null;
    this.openalexProblem = null;
    return { configured: false, savedAt: null, budget: null, problem: null };
  }

  /** The PDF linked to an entry, for agents to read. */
  pdfOf(input: LibraryInput) { return this.linked(this.works.known(input)); }
}
