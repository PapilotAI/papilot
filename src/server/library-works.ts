import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { arxivOf, bibAuthors, compact, doiOf, plain, sameFamily } from '../../engine/src/core/verify.ts';
import { authorNames, workKind } from '../library-text.ts';
import type {
  LibraryCitation, LibraryMerge, LibraryPaper, LibraryPdf, LibraryTagAdd, LibraryTagAdded, LibraryTagEdit, LibraryTags, LibraryTrashing,
  LibraryWork, LibraryWorkEdit, LibraryWorkMetadata, LibraryWorkSource, LibraryWorksPage, LibraryWorksQuery,
} from '../shared.ts';
import { ARXIV_URL, bibliographyFields, identify, type LibraryInput } from './library-identity.ts';
import { Collections, ids as validateIds } from './library-collections.ts';
import { duplicates } from './library-duplicates.ts';

// Recreating an untouched import after a source deletion restores its identity.
export const zoteroId = (library: string, key: string, part?: number) =>
  createHash('sha256').update(JSON.stringify([library, key, part])).digest('hex').slice(0, 32);

// The original fields retain their TeX spelling. A missing value in a check
// leaves them alone, while an explicit edit (even clearing a field) always wins.
type Metadata = Omit<LibraryWorkMetadata, 'fields'>;
interface Data {
  type: string; fields: Record<string, string>; source: LibraryWorkSource; tags: string[];
  verified: Partial<Metadata>; checked: number; edits: Omit<LibraryWorkEdit, 'tags'>;
  editedAt: Record<string, number>;
  /** A manual merge makes the chosen metadata the author's, even on a Zotero work. */
  merged?: boolean;
  zotero?: { primary?: string; own: string[]; removed: string[]; filled?: string[]; touched?: boolean };
}
interface Row { id: string; data: string; createdAt: number; updatedAt: number; lastRead: number | null; trashedAt: number | null }
export interface LibraryPapers {
  papers: Map<string, LibraryPaper>;
  cited: Map<string, LibraryCitation[]>;
  unavailable: LibraryPaper[];
  unchanged?: () => boolean;
}

const error = (statusCode: number, message: string, code?: string) => Object.assign(new Error(message), { statusCode, code });
const lower = (text: string) => text.normalize('NFKC').toLowerCase();
const unique = (values: string[]) => [...new Set(values)];
const venueFields = ['journal', 'journaltitle', 'booktitle', 'publisher', 'institution', 'school'];
// Where a paper appeared: a preprint server, a journal or the proceedings.
const outlets = ['journal', 'journaltitle', 'booktitle'];
const outlet = ({ fields }: Data) => outlets.map(name => fields[name]).find(Boolean);
const early = (data: Data) => workKind(data.type, plain(outlet(data) ?? ''), arxivOf(data.fields)) === 'unpublished';
const coreFields = new Set(['title', 'author', 'year', 'doi', 'arxiv', 'url']);
const preprint = /^10\.48550\/arxiv\./i;
const publication = (identity: string) => identity.startsWith('doi:') && !preprint.test(identity.slice(4));
const strongId = (identity: string) => /^(doi|arxiv):/.test(identity);
const families = (fields: Record<string, string>) => bibAuthors(fields.author ?? fields.editor ?? '').families.filter(Boolean);
// Short-title PDF keys also contain a first author. Check the full family
// lists instead so reordering an author list doesn't split the work.
const titleKey = (identity: string) => identity.split('|', 2).join('|');

function fallback(type: string, fields: Record<string, string>) {
  const exported = Object.entries(bibliographyFields(fields)).sort(([a], [b]) => a.localeCompare(b));
  return 'bib:' + createHash('sha256').update(JSON.stringify([type, exported])).digest('hex');
}

// An explicit correction, including clearing an identifier, also applies
// when an old entry still matches by title or another identifier.
function contradictsEdit(identity: string, edits: Data['edits']) {
  if (edits.arxiv !== undefined && identity.startsWith('doi:10.48550/arxiv.')) {
    const arxiv = arxivOf({ doi: identity.slice(4) });
    if (arxiv && arxiv.toLowerCase() !== edits.arxiv?.toLowerCase()) return true;
  }
  // A published DOI adds to the preprint's own DOI. It doesn't correct it.
  if (identity.startsWith('doi:10.48550/arxiv.') && edits.doi && !preprint.test(edits.doi)) return false;
  if (identity.startsWith('doi:') && edits.doi !== undefined) return identity.slice(4) !== edits.doi?.toLowerCase();
  if (identity.startsWith('arxiv:') && edits.arxiv !== undefined) return identity.slice(6) !== edits.arxiv?.toLowerCase();
  return false;
}

function indexFields(work: LibraryWorkMetadata, tags: string[]) {
  const { title, authors, venue, year, doi, arxiv, type, fields } = work;
  const byline = lower([title, ...authors, year].join('\n'));
  return [lower(title), year, lower([byline, venue, doi, arxiv, type, ...tags, ...Object.values(fields)].join('\n')),
    byline, families(fields)[0] || null, venue ? lower(venue) : null, lower(type) || null, compact(title)];
}

function searchTerm(q: string) {
  const doi = doiOf({ doi: q.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\/([^?#]+).*/i, '$1') });
  if (doi) return lower(arxivOf({ doi }) ?? doi);
  return lower(ARXIV_URL.exec(q)?.[1] ?? arxivOf({ eprint: q }) ?? q);
}

function metadata(data: Data): LibraryWorkMetadata {
  const { fields: extra, ...edits } = data.edits, overrides = { ...data.verified, ...edits };
  const fields = { ...data.fields };
  const put = (name: string, value: string | number | null | undefined) => {
    if (value === undefined) return;
    if (value === null || value === '') delete fields[name];
    else fields[name] = String(value);
  };
  for (const [name, value] of Object.entries(extra ?? {})) put(name, value);
  const type = edits.type ?? data.type;
  const venue = venueFields.find(name => fields[name]) ?? (/^(inproceedings|incollection|conference)$/i.test(type) ? 'booktitle' : 'journal');
  put('title', overrides.title);
  // A name that stays the same keeps its BibTeX spelling, which marks the family name or an institution.
  const spelling = new Map(authorNames(fields.author ?? '').map(name => [bibAuthors(name).names[0], name]));
  put('author', overrides.authors?.map(name => spelling.get(name) ?? name).join(' and '));
  put('year', overrides.year);
  if (overrides.year !== undefined && fields.date && !fields.date.startsWith(String(overrides.year))) delete fields.date;
  put(venue, overrides.venue);
  put('doi', overrides.doi);
  put('url', overrides.url);
  if (overrides.arxiv !== undefined) {
    // A preprint DOI spells out the arXiv id, so it cannot survive a
    // correction to that id as a second way of claiming the old preprint.
    const doi = doiOf(fields);
    if (doi && contradictsEdit('doi:' + doi.toLowerCase(), edits)) {
      delete fields.doi;
      overrides.doi = null;
    }
    if (arxivOf({ eprint: fields.eprint, archiveprefix: fields.archiveprefix, eprinttype: fields.eprinttype })) {
      delete fields.eprint;
      delete fields.archiveprefix;
      delete fields.eprinttype;
    }
    delete fields.arxiv;
    put('eprint', overrides.arxiv);
    if (overrides.arxiv) fields.archiveprefix = 'arXiv';
  }
  // Extraction also understands URLs, notes, journals and preprint DOIs.
  // Do not let a discarded identifier re-enter through one of those fields.
  if (edits.doi !== undefined || edits.arxiv !== undefined) {
    for (const [name, value] of Object.entries(fields)) {
      const single = { [name]: value }, doi = doiOf(single), arxiv = arxivOf(single);
      if ((doi && contradictsEdit('doi:' + doi.toLowerCase(), edits)) ||
          (arxiv && contradictsEdit('arxiv:' + arxiv.toLowerCase(), edits))) delete fields[name];
    }
  }
  const exported = bibliographyFields(fields);
  return {
    type, fields: exported, title: plain(fields.title ?? ''), authors: bibAuthors(fields.author ?? fields.editor ?? '').names,
    year: Number(/\b(\d{4})\b/.exec(fields.year ?? fields.date ?? '')?.[1]) || null,
    venue: plain(fields[venue] ?? '') || null, doi: doiOf(exported), arxiv: arxivOf(exported),
    ...overrides, url: exported.url || null,
  };
}

export const previewMetadata = (input: LibraryInput) => metadata(fromInput(input, { kind: 'bibtex' }));

/** A record as an edit, which leaves out what the record does not say. The venue comes with the other fields. */
export function detailsOf({ type, fields, venue, url, ...rest }: LibraryWorkMetadata): LibraryWorkEdit {
  const known = Object.fromEntries(Object.entries(rest).filter(([, value]) => Array.isArray(value) ? value.length : value));
  const extra = Object.entries(fields).filter(([name]) => /^[a-z][a-z0-9_-]*$/.test(name) && !coreFields.has(name) && !/^(eprint|archiveprefix|eprinttype)$/.test(name));
  return { type, ...known, ...(url && /^https?:/i.test(url) && URL.canParse(url) && { url }), fields: Object.fromEntries(extra) };
}

function fromInput(input: LibraryInput, source: LibraryWorkSource): Data {
  const check = input.check, record = check?.status === 'verified' ? check.record : undefined;
  const verified: Partial<Metadata> = {};
  if (record) {
    for (const key of ['title', 'authors', 'year', 'venue', 'doi', 'url'] as const) {
      const value = record[key];
      if (value && (!Array.isArray(value) || value.length)) Object.assign(verified, { [key]: value });
    }
    const arxiv = arxivOf({ url: record.url });
    if (arxiv) verified.arxiv = arxiv;
  }
  const fields = { ...input.fields };
  // Retain identifiers inferred from a URL or note even when an additional
  // source supplies a different value for that field.
  const doi = doiOf(fields), arxiv = arxivOf(fields);
  if (doi && !fields.doi) fields.doi = doi;
  if (arxiv && !fields.eprint && !fields.arxiv) { fields.eprint = arxiv; fields.archiveprefix = 'arXiv'; }
  return { type: input.type, fields, source, tags: [], verified, checked: record ? check!.checked : 0, edits: {}, editedAt: {} };
}

// A new DOI can arrive with another publication's arXiv id. Keep the
// publication without importing that id, even from a URL or a note.
function publicationOnly(input: LibraryInput, doi: string): LibraryInput {
  const fields: Record<string, string> = { ...input.fields, doi };
  for (const [name, value] of Object.entries(input.fields)) {
    if (name !== 'doi' && arxivOf({ [name]: value })) delete fields[name];
  }
  if (!fields.eprint) {
    delete fields.archiveprefix;
    delete fields.eprinttype;
  }
  return { ...input, fields, check: undefined };
}

// Equal-priority bibliography entries fill gaps. Replaying the same papers
// in a different order must not repeatedly change the displayed work.
function combine(target: Data, other: Data) {
  const chosen = target.merged ? metadata(target) : undefined;
  // A dropped preprint can fill gaps but never displaces a publication,
  // even when its details came from Zotero.
  const addingDraft = other.source.kind === 'pdf' && early(other) && outlet(target) && !early(target);
  // A bibliography may supply a value long after Zotero filled that gap.
  // Keep explicit edits above both, including a field the author cleared.
  const supplied = (data: Data, key: string) => (data.source.kind === 'zotero' && !data.merged) || data.zotero?.filled?.includes(key);
  const filled = new Set(target.zotero?.filled);
  if (target.source.kind === 'zotero' && !target.merged) {
    for (const name of Object.keys(target.fields)) if (!['doi', 'arxiv', 'eprint', 'archiveprefix'].includes(name)) filled.add(name);
    if (!addingDraft && other.source.kind !== 'zotero') {
      target.source = other.source;
      target.type = other.type;
    }
  }
  for (const name of filled) {
    const alternatives = venueFields.includes(name) ? venueFields : [name];
    if (!addingDraft && alternatives.some(key => other.fields[key] && !supplied(other, key))) {
      delete target.fields[name];
      filled.delete(name);
    }
  }
  // When both versions are known, keep the published DOI alongside the arXiv id.
  if (!chosen && preprint.test(doiOf(target.fields) ?? '')) {
    const doi = doiOf(other.fields);
    if (doi && !preprint.test(doi)) target.fields.doi = doi;
  }
  // Likewise the published version says what the paper is, where it appeared
  // and when, whichever of the two came first.
  if (!chosen && other.source.kind !== 'zotero' && outlet(other) && early(target) && !early(other)) {
    target.type = other.type;
    for (const name of [...outlets, ...(other.fields.year || other.fields.date ? ['year', 'date'] : [])]) {
      delete target.fields[name];
      filled.delete(name);
    }
  }
  const appeared = outlet(target);
  for (const [name, value] of Object.entries(other.fields)) {
    if (appeared && outlets.includes(name)) continue;
    if (addingDraft && (name === 'year' || name === 'date') && (target.fields.year || target.fields.date)) continue;
    if (!Object.hasOwn(target.fields, name) || !target.fields[name]) {
      if (supplied(other, name)) {
        if (venueFields.includes(name) && venueFields.some(k => target.fields[k] && !filled.has(k))) continue;
        filled.add(name);
      }
      target.fields = { ...target.fields, [name]: value };
    }
  }
  for (const [name, value] of Object.entries(other.verified)) {
    const existing = chosen?.[name as keyof Metadata];
    if (Array.isArray(existing) ? existing.length : existing) continue;
    if (other.checked > target.checked || !Object.hasOwn(target.verified, name)) Object.assign(target.verified, { [name]: value });
  }
  target.checked = Math.max(target.checked, other.checked);
  combineTags(target, other, [...filled]);
}

function combineTags(target: Data, other: Data, filled: string[], manual = false) {
  const tags = unique([...target.tags, ...other.tags]);
  if (target.zotero || other.zotero) {
    const own = manual ? tags : unique([...(target.zotero?.own ?? target.tags), ...(other.zotero?.own ?? other.tags)]);
    const removed = unique([...(target.zotero?.removed ?? []), ...(other.zotero?.removed ?? [])]).filter(tag => !own.includes(tag));
    target.zotero = { own, removed, touched: true, filled };
  }
  target.tags = tags.filter(tag => !target.zotero?.removed.includes(tag));
}

// Only author edits decide which correction wins. A work's revision also
// advances for unrelated changes such as attaching a PDF or adding a note.
function applyEdits(data: Data, { fields, ...edits }: Data['edits'], when: number | Data['editedAt']) {
  const apply = (target: Record<string, unknown>, patch: object, prefix = '') => {
    for (const [name, value] of Object.entries(patch)) {
      const key = prefix + name, previous = data.editedAt[key] ?? -1;
      const at = typeof when === 'number' ? Math.max(when, previous + 1) : when[key];
      if (at <= previous) continue;
      target[name] = value;
      data.editedAt[key] = at;
    }
  };
  apply(data.edits, edits);
  if (fields) apply(data.edits.fields ??= {}, fields, 'fields.');
}

function workEdit(body: unknown): LibraryWorkEdit {
  const invalid = () => { throw error(400, 'Invalid work metadata or tags.'); };
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) return invalid();
  const edit: LibraryWorkEdit = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'authors' || key === 'tags') {
      if (!Array.isArray(value) || !value.every(s => typeof s === 'string' && s.trim())) return invalid();
      const strings = value.map(s => s.trim());
      edit[key] = key === 'tags' ? unique(strings) : strings;
    } else if (key === 'fields') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
      edit.fields = {};
      for (const [name, field] of Object.entries(value)) {
        if (!/^[a-z][a-z0-9_-]*$/.test(name) || coreFields.has(name) || (field !== null && typeof field !== 'string')) return invalid();
        edit.fields[name] = field;
      }
    } else if (key === 'year') {
      if (value !== null && (!Number.isInteger(value) || value < 1 || value > 9999)) return invalid();
      edit.year = value;
    } else if (key === 'type' || key === 'title') {
      if (typeof value !== 'string' || !value.trim() || (key === 'type' && !/^[a-z][\w-]*$/i.test(value))) return invalid();
      edit[key] = value.trim();
    } else if (key === 'doi' || key === 'arxiv' || key === 'url' || key === 'venue') {
      if (value !== null && typeof value !== 'string') return invalid();
      const text = value?.trim() || null;
      if (text && key === 'doi') edit.doi = doiOf({ doi: text }) ?? invalid();
      else if (text && key === 'arxiv') edit.arxiv = arxivOf({ eprint: text }) ?? invalid();
      else {
        if (text && key === 'url' && (!URL.canParse(text) || !/^https?:\/\//i.test(text))) return invalid();
        edit[key] = text;
      }
    } else return invalid();
  }
  return edit;
}

export class Works {
  readonly collections: Collections;
  identityRevision = 0;
  private lastEdit = 0;
  private statements = new Map<string, StatementSync>();
  private sql(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }

  constructor(private db: DatabaseSync, private now: () => number, private linkedPdf: (workId: string) => LibraryPdf | null) {
    db.function('library_now', now);
    db.function('library_kind', { deterministic: true }, (type, venue, arxiv) => workKind(String(type), venue as string | null, arxiv as string | null));
    // No foreign keys to links or pdfs. Those rows can disappear during an ordinary read.
    this.collections = this.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS works(
          id TEXT PRIMARY KEY, data TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
          title TEXT NOT NULL, year INTEGER, search TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS work_identities(identity TEXT PRIMARY KEY, workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS identities_by_work ON work_identities(workId);
        CREATE TABLE IF NOT EXISTS work_titles(title TEXT NOT NULL, workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, PRIMARY KEY(title, workId));
        CREATE INDEX IF NOT EXISTS titles_by_work ON work_titles(workId);
        CREATE TABLE IF NOT EXISTS work_aliases(id TEXT PRIMARY KEY, workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS aliases_by_work ON work_aliases(workId);
        CREATE TABLE IF NOT EXISTS collected(workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, projectId TEXT NOT NULL, PRIMARY KEY(workId, projectId));
        CREATE INDEX IF NOT EXISTS collected_by_paper ON collected(projectId, workId);
        CREATE TABLE IF NOT EXISTS zotero_items(
          library TEXT, key TEXT, name TEXT, tags TEXT NOT NULL,
          workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, PRIMARY KEY(library,key));
        CREATE INDEX IF NOT EXISTS zotero_by_work ON zotero_items(workId);
        CREATE TABLE IF NOT EXISTS zotero_ignored(library TEXT, key TEXT, PRIMARY KEY(library,key));
        CREATE TABLE IF NOT EXISTS tag_colors(name TEXT PRIMARY KEY, color TEXT NOT NULL, position INTEGER NOT NULL UNIQUE);
        CREATE INDEX IF NOT EXISTS links_by_hash ON links(hash);
        CREATE TEMP TRIGGER work_pdf_added AFTER INSERT ON links BEGIN
          UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=(SELECT workId FROM work_identities WHERE identity=NEW.identity);
        END;
        CREATE TEMP TRIGGER work_pdf_changed AFTER UPDATE OF hash ON links WHEN NEW.hash<>OLD.hash BEGIN
          UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=(SELECT workId FROM work_identities WHERE identity=NEW.identity);
        END;
        CREATE TEMP TRIGGER work_pdf_removed AFTER DELETE ON links BEGIN
          UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=(SELECT workId FROM work_identities WHERE identity=OLD.identity);
          DELETE FROM work_identities WHERE identity=OLD.identity AND OLD.identity LIKE 'work:%';
        END;
      `);
      const columns = db.prepare('PRAGMA table_info(zotero_items)').all();
      if (!columns.some(c => c.name === 'active')) db.exec('ALTER TABLE zotero_items ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
      if (!columns.some(c => c.name === 'eligible')) db.exec(`
        ALTER TABLE zotero_items ADD COLUMN doi TEXT;
        ALTER TABLE zotero_items ADD COLUMN arxiv TEXT;
        ALTER TABLE zotero_items ADD COLUMN eligible INTEGER NOT NULL DEFAULT 1;
        CREATE INDEX zotero_by_doi ON zotero_items(doi) WHERE doi IS NOT NULL;
        CREATE INDEX zotero_by_arxiv ON zotero_items(arxiv) WHERE arxiv IS NOT NULL;
        DROP VIEW IF EXISTS work_pdfs;
        DROP VIEW IF EXISTS zotero_attachments;`);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('works') WHERE name='trashedAt'").get()) {
        db.exec(`ALTER TABLE works ADD COLUMN trashedAt INTEGER;
          ALTER TABLE works ADD COLUMN lastRead INTEGER;
          ALTER TABLE works ADD COLUMN filed INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE works ADD COLUMN preferredPdf TEXT;
          ALTER TABLE works ADD COLUMN byline TEXT;
          ALTER TABLE works ADD COLUMN creator TEXT;
          ALTER TABLE works ADD COLUMN venue TEXT;
          ALTER TABLE works ADD COLUMN kind TEXT;
          ALTER TABLE works ADD COLUMN compactTitle TEXT;`);
        // Backfill the searchable display values without advancing revisions.
        const update = db.prepare('UPDATE works SET title=?,year=?,search=?,byline=?,creator=?,venue=?,kind=?,compactTitle=? WHERE id=?');
        for (const row of db.prepare('SELECT id,data FROM works').iterate()) {
          const data: Data = JSON.parse(String(row.data));
          update.run(...indexFields(metadata(data), data.tags), row.id);
        }
      }
      db.exec('CREATE INDEX IF NOT EXISTS works_by_title ON works(compactTitle,trashedAt)');
      return new Collections(db, this);
    });
  }

  /** A staged save groups ingestion, tags, collection and the PDF link. */
  transaction<T>(run: () => T): T {
    if (this.db.isTransaction) return run();
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = run(); this.db.exec('COMMIT'); return result; }
    catch (cause) { this.db.exec('ROLLBACK'); throw cause; }
  }

  /** Aliases are always one hop, including after a second merge. */
  resolve(id: string) {
    return this.sql('SELECT id FROM works WHERE id=? UNION ALL SELECT workId FROM work_aliases WHERE id=?').get(id, id)?.id as string | undefined;
  }
  live(id: string) {
    const canonical = this.resolve(id);
    return canonical && this.sql('SELECT 1 FROM works WHERE id=? AND trashedAt IS NULL').get(canonical) ? canonical : undefined;
  }
  aliases() {
    return new Map(this.sql('SELECT id, workId FROM work_aliases').all().map(row => [String(row.id), String(row.workId)]));
  }
  private active(id: string) {
    return this.sql('SELECT id,data,createdAt,updatedAt,lastRead,trashedAt FROM works WHERE id=?').get(id) as unknown as Row | undefined;
  }
  private row(id: string) {
    const row = this.active(this.resolve(id) ?? '');
    if (!row) throw error(404, 'This work is no longer in the library.');
    return row;
  }
  private editable(id: string, updatedAt?: number) {
    const row = this.row(id);
    if (id !== row.id || (updatedAt !== undefined && row.updatedAt !== updatedAt)) {
      throw error(409, 'This work changed in another window. Reopen it to see the latest version.', 'WORK_CHANGED');
    }
    return row;
  }
  private identities(id: string) {
    return this.sql('SELECT identity FROM work_identities WHERE workId=?').all(id).map(row => String(row.identity));
  }
  private fallbackOnly(id: string) {
    return this.identities(id).every(identity => identity.startsWith('bib:'));
  }
  owner(identity: string) {
    return this.sql('SELECT workId FROM work_identities WHERE identity=?').get(identity)?.workId as string | undefined;
  }
  private register(id: string, identity: string) {
    if (identity.startsWith('title:')) {
      const title = titleKey(identity);
      const added = this.sql('INSERT OR IGNORE INTO work_titles VALUES(?,?)').run(title, id);
      if (!added.changes) return;
      if (this.sql('SELECT 1 FROM work_titles WHERE title=? AND workId<>?').get(title, id)) {
        // Earlier title-only assignments may now be ambiguous.
        this.identityRevision++;
      }
      // Links, misses and rejections still belong to just one work. Give
      // later owners their own PDF key instead of reusing the first one's.
      const owner = this.owner(identity);
      if (owner && owner !== id) identity = 'title:work:' + id;
    }
    const added = this.sql('INSERT OR IGNORE INTO work_identities VALUES(?,?)').run(identity, id);
    if (added.changes && strongId(identity)) this.recheckIdentifier(identity);
  }
  private releaseCorrected(id: string, edits: Data['edits']) {
    if (edits.doi === undefined && edits.arxiv === undefined) return;
    const links = this.sql(`SELECT identity,hash,source,json_extract(data,'$.foundBy') AS foundBy FROM work_identities
      LEFT JOIN link_details USING(identity) WHERE workId=?`).all(id) as
      { identity: string; hash: string | null; source: string | null; foundBy: string | null }[];
    for (const { identity, hash, source } of links) {
      if (!contradictsEdit(identity, edits)) continue;
      // An upload belongs to this work even when the author clears its
      // last identifier. Copies found by identifier stay at that identifier.
      if (source === 'author') {
        const key = 'work:' + id + ':' + hash;
        this.register(id, key);
        this.sql('UPDATE OR REPLACE links SET identity=? WHERE identity=?').run(key, identity);
      } else for (const link of links) {
        // Otherwise replacing the released DOI's PDF can expose an old
        // download again through a title or bibliography link. A PDF found by
        // the DOI before this work had it has only such a link.
        if (!link.hash || link.source === 'author' || !/^(title|bib):/.test(link.identity)) continue;
        if (link.hash !== hash && !(link.foundBy && JSON.parse(link.foundBy).includes(identity))) continue;
        if (links.some(other => other.hash === link.hash && strongId(other.identity) && !contradictsEdit(other.identity, edits))) continue;
        // Reassign the last copy to the released identifier, taking its
        // provenance along. Otherwise retain the remaining independent links.
        this.sql(`UPDATE OR IGNORE links SET identity=?1 WHERE identity=?2
          AND NOT EXISTS (SELECT 1 FROM links WHERE hash=?3 AND identity<>?2)
          AND NOT EXISTS (SELECT 1 FROM rejected WHERE identity=?1 AND hash=?3)`).run(identity, link.identity, link.hash);
        this.sql('DELETE FROM links WHERE identity=?').run(link.identity);
      }
      this.sql('DELETE FROM work_identities WHERE identity=?').run(identity);
      this.recheckIdentifier(identity);
    }
  }
  private save(id: string, data: Data, createdAt: number, after = -1) {
    const work = metadata(data);
    // REPLACE deletes the previous row and would cascade to the author's relations.
    this.sql(`INSERT INTO works(id,data,createdAt,updatedAt,title,year,search,byline,creator,venue,kind,compactTitle) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET data=excluded.data,updatedAt=MAX(works.updatedAt+1,excluded.updatedAt),
      title=excluded.title,year=excluded.year,search=excluded.search,byline=excluded.byline,
      creator=excluded.creator,venue=excluded.venue,kind=excluded.kind,compactTitle=excluded.compactTitle`)
      .run(id, JSON.stringify(data), createdAt, Math.max(after + 1, this.now()), ...indexFields(work, data.tags));
  }
  // A merge or deletion can leave an ambiguous title with just one owner.
  private invalidateSharedTitles(id: string, survivor?: string) {
    const other = survivor ? 'b.workId=?' : 'b.workId<>?';
    if (this.sql('SELECT 1 FROM work_titles a JOIN work_titles b USING(title) WHERE a.workId=? AND ' + other).get(id, survivor ?? id)) {
      this.identityRevision++;
    }
  }
  private retire(id: string, survivor: string) {
    this.invalidateSharedTitles(id, survivor);
    this.sql('UPDATE zotero_items SET workId=? WHERE workId=?').run(survivor, id);
    this.sql('UPDATE work_notes SET workId=? WHERE workId=?').run(survivor, id);
    this.sql('INSERT OR IGNORE INTO work_titles SELECT title,? FROM work_titles WHERE workId=?').run(survivor, id);
    this.sql('UPDATE work_identities SET workId=? WHERE workId=?').run(survivor, id);
    this.sql('UPDATE work_aliases SET workId=? WHERE workId=?').run(survivor, id);
    this.sql('INSERT INTO work_aliases VALUES(?,?)').run(id, survivor);
    this.sql('INSERT OR IGNORE INTO collected SELECT ?,projectId FROM collected WHERE workId=?').run(survivor, id);
    this.sql('INSERT OR IGNORE INTO work_collections SELECT ?,collectionId FROM work_collections WHERE workId=?').run(survivor, id);
    this.sql(`UPDATE works SET filed=MAX(filed,other.wasFiled),
      lastRead=CASE WHEN lastRead IS NULL OR lastRead<other.wasRead THEN other.wasRead ELSE lastRead END
      FROM (SELECT filed AS wasFiled,lastRead AS wasRead FROM works WHERE id=?) other WHERE id=?`).run(id, survivor);
    this.sql('DELETE FROM works WHERE id=?').run(id);
  }

  merge(body: LibraryMerge) {
    const { keep, updatedAt } = body ?? {};
    const others = validateIds(body?.workIds).filter(id => id !== keep);
    if (!others.length || typeof keep !== 'string' || !keep) throw error(400, 'Choose at least two works to merge.');
    return this.transaction(() => {
      const preferred = this.linkedPdf(keep)?.hash;
      const rows = [keep, ...others].map(id => {
        const row = this.active(id);
        if (!row || row.trashedAt !== null || (updatedAt !== undefined && updatedAt?.[id] !== row.updatedAt)) {
          throw error(409, 'One of these works changed or was removed. Refresh the library before merging.', 'WORK_CHANGED');
        }
        return row;
      });
      const data: Data = JSON.parse(rows[0].data);
      data.merged = true;
      for (const row of rows.slice(1)) {
        const other: Data = JSON.parse(row.data);
        // The author chose the displayed record. Only fill gaps, including
        // fields edited on the retired record, keeping the original TeX.
        const chosen = metadata(data), extra = metadata(other);
        for (const [name, value] of Object.entries(extra.fields)) {
          if (chosen.fields[name] || (venueFields.includes(name) && chosen.venue)
            || (name === 'author' && chosen.authors.length) || (['year', 'date'].includes(name) && chosen.year)
            || (name === 'doi' && chosen.doi) || (['eprint', 'archiveprefix', 'arxiv'].includes(name) && chosen.arxiv)) continue;
          data.fields[name] = value;
          if (data.edits.fields && !data.edits.fields[name]) delete data.edits.fields[name];
        }
        combineTags(data, other, [], true);
        for (const key of ['title', 'year', 'venue', 'url', 'doi', 'arxiv', 'authors'] as const) {
          const empty = key === 'authors' ? !chosen.authors.length : !chosen[key];
          if (empty && extra[key] && data.edits[key] !== undefined) applyEdits(data, { [key]: extra[key] }, this.now());
        }
        this.retire(row.id, keep);
      }
      // A retired record may have rejected this same file. The author's
      // explicit choice of the survivor takes precedence for its PDF alone.
      if (preferred) this.sql(`DELETE FROM rejected WHERE hash=? AND identity IN
        (SELECT identity FROM work_identities WHERE workId=?)`).run(preferred, keep);
      this.sql('UPDATE works SET preferredPdf=? WHERE id=?').run(preferred ?? null, keep);
      this.save(keep, data, rows[0].createdAt, Math.max(...rows.map(row => row.updatedAt)));
      // Filling a year or author can give the exported entry a title key
      // (or an exact bibliography key) neither original record had.
      const { type, fields } = metadata(data);
      for (const identity of this.workIdentities({ id: keep, key: '', type, fields }).ids) {
        if (!strongId(identity)) this.register(keep, identity);
      }
      this.recheckZotero('workId', keep);
      this.identityRevision++;
      return keep;
    });
  }

  private workIdentities(input: LibraryInput) {
    const { ids, doi } = identify(input);
    // Very short or untitled entries can have no PDF identity. Match only
    // identical bibliography data, never the paper's key or its file path.
    if (!ids.length || (input.check?.status === 'verified' && !identify({ ...input, check: undefined }).ids.length)) {
      ids.push(fallback(input.type, input.fields));
    }
    return { ids, doi };
  }

  /** Preview the same identity decision as ingestion, without merging or writing. */
  match(input: LibraryInput, source?: 'pdf') { return this.take(input, undefined, source === 'pdf'); }

  private byTitle(title: string, incoming: Data, exact: string[], matched: Set<string>) {
    const candidates = this.sql('SELECT workId FROM work_titles WHERE title=?').all(titleKey(title))
      .map(row => String(row.workId)).filter(id => !matched.has(id));
    if (!candidates.length) return [];
    const authors = families(metadata(incoming).fields);
    const known = [...matched].map(id => {
      const work: Data = JSON.parse(this.active(id)!.data);
      return { authors: families(metadata(work).fields), ids: this.identities(id).filter(strongId) };
    });
    const shared = (a: string[], b: string[]) => a.some(f => b.some(g => sameFamily(f, g)));
    const compatible: string[] = [], withAuthors: string[] = [];
    for (const id of candidates) {
      const work: Data = JSON.parse(this.active(id)!.data), other = families(metadata(work).fields);
      if (exact.some(identity => contradictsEdit(identity, work.edits))) continue;
      const ids = this.identities(id).filter(strongId);
      // The incoming entry may have no authors itself. A title must also
      // agree with the work we already identified by DOI or arXiv.
      if ([...known, { authors, ids: exact }].some(side => {
        const overlap = shared(side.authors, other);
        if (side.authors.length && other.length && !overlap) return true;
        if (!side.ids.length || !ids.length) return false;
        // Different publications or different preprints cannot be joined
        // by title. A preprint and a publication need a shared author.
        return !overlap || [publication, (s: string) => s.startsWith('arxiv:')].some(kind =>
          side.ids.some(kind) && ids.some(kind) && !side.ids.some(s => kind(s) && ids.includes(s)));
      })) continue;
      compatible.push(id);
      if (shared(authors, other)) withAuthors.push(id);
    }
    return withAuthors.length ? withAuthors : compatible;
  }
  // Across years a title alone is not evidence. Require a unique full
  // byline, compatible IDs, an arXiv draft and a journal or proceedings.
  private pdfVersion(input: LibraryInput, incoming: Data, exact: string[]) {
    if (!early(incoming) && !outlet(incoming)) return;
    const id = this.sameByline(input, exact);
    if (!id) return;
    const other: Data = JSON.parse(this.row(id).data);
    if (other.edits.year !== undefined || bibAuthors(metadata(other).fields.author ?? '').others) return;
    const [draft, published] = early(incoming) ? [incoming, other] : [other, incoming];
    if (!early(draft) || early(published) || !outlet(published)) return;
    const a = metadata(draft), b = metadata(published);
    if (!a.arxiv || b.arxiv || !a.year || !b.year) return;
    // arXiv's BibTeX may give the year of a later revision. Its modern
    // YYMM identifier still links it to a publication in the original year.
    const announced = 2000 + Number(/^(\d{2})(?:0[1-9]|1[0-2])\.\d{4,5}$/.exec(a.arxiv)?.[1]);
    if (a.year < b.year || (announced >= 2007 && announced === b.year)) return id;
  }
  private take(input: LibraryInput, source?: LibraryWorkSource, pdf = source?.kind === 'pdf') {
    const { ids, doi } = this.workIdentities(input);
    const exact = ids.filter(strongId);
    let published = exact.find(publication);
    const matches = new Set<string>();
    for (const identity of ids) {
      if (identity.startsWith('title:')) continue;
      const owner = this.owner(identity);
      if (!owner || matches.has(owner)) continue;
      if (exact.length) {
        const strong = this.identities(owner).filter(strongId);
        if (!exact.includes(identity) && strong.length && !strong.some(id => exact.includes(id))) continue;
        const { edits }: Data = JSON.parse(this.active(owner)!.data);
        const existing = strong.find(publication);
        const conflict = published && existing && !strong.includes(published);
        if (conflict || exact.some(id => contradictsEdit(id, edits))) {
          if (!exact.includes(identity)) continue;
          // Never use a bad bridge to retire *any* of its matches, even a
          // third work found by title. Prefer the owner of the entry's DOI.
          // A manual merge can retain an identifier different from the
          // displayed edit. An exact citation still belongs to that work.
          const preferred = doi && this.owner('doi:' + doi);
          if (!doi || preferred) {
            const id = preferred || owner;
            if (source) this.restore(id);
            return id;
          }
          input = publicationOnly(input, doi);
          matches.clear();
          ids.splice(0, ids.length, 'doi:' + doi);
          break;
        }
        published ??= existing;
      }
      matches.add(owner);
    }
    const incoming = fromInput(input, source ?? { kind: 'bibliography' });
    const title = ids.find(key => key.startsWith('title:'));
    let ambiguous: string | undefined;
    if (title) {
      const candidates = this.byTitle(title, incoming, exact, matches);
      if (pdf && !matches.size && !candidates.length) {
        const version = this.pdfVersion(input, incoming, exact);
        if (version) candidates.push(version);
      }
      if (candidates.length && !matches.size && !exact.length) {
        const key = fallback(input.type, input.fields);
        const previous = this.owner(key);
        if (candidates.length > 1) {
          // Index this exact entry separately until the title is unambiguous.
          ids.splice(0, ids.length, key);
          if (previous) matches.add(previous);
        } else if (previous && this.fallbackOnly(previous)) {
          ambiguous = previous;
        }
      }
      if (candidates.length === 1) matches.add(candidates[0]);
    }
    const rows = [...matches].map(id => this.row(id)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    if (!source) return rows[0]?.id;
    if (ambiguous) rows.push(this.row(ambiguous));
    const first = rows[0], id = first?.id ?? randomUUID();
    if (first && first.trashedAt !== null) this.restore(id);
    const data: Data = first ? JSON.parse(first.data) : incoming;
    if (first) {
      for (const row of rows.slice(1)) {
        const other: Data = JSON.parse(row.data);
        combine(data, other);
        applyEdits(data, other.edits, other.editedAt);
        this.retire(row.id, id);
      }
      combine(data, incoming);
    }
    if (!first || rows.length > 1 || first.data !== JSON.stringify(data)) {
      this.save(id, data, first?.createdAt ?? this.now(), Math.max(-1, ...rows.map(row => row.updatedAt)));
    }
    for (const identity of ids) this.register(id, identity);
    if (rows.length > 1) this.recheckZotero('workId', id);
    if (data.zotero && this.zoteroKeys(id).length) this.clearLookup(id);
    return id;
  }

  private reconsider(inputs: LibraryInput[], ids: string[], source: LibraryWorkSource, offset: number) {
    inputs.forEach((input, i) => {
      if (!identify(input).ids.some(strongId)) ids[offset + i] = this.take(input, source)!;
    });
  }

  /** A second work with the same title can make an earlier match
   * ambiguous. Reuse the parsed entries across papers and batches. */
  async reconsiderTitles(inputs: LibraryInput[], ids: string[], projectId?: string) {
    for (let i = 0; i < inputs.length; i += 100) {
      await setImmediate();
      this.transaction(() => this.reconsider(inputs.slice(i, i + 100), ids, { kind: 'bibliography', projectId }, i));
    }
  }

  /** One atomic batch. The caller can yield between batches of a large bibliography. */
  ingest(inputs: LibraryInput[], source: LibraryWorkSource = { kind: 'bibliography' }) {
    if (!inputs.length) return [];
    return this.transaction(() => {
      const before = this.identityRevision;
      const ids = inputs.map(input => this.take(input, source)!);
      if (before !== this.identityRevision) this.reconsider(inputs, ids, source, 0);
      return ids.map(id => this.resolve(id)!);
    });
  }

  private tagChoice(data: Data, added: string[], removed: string[]) {
    if (!data.zotero && !removed.length) return;
    const z = data.zotero ??= { own: data.tags, removed: [] };
    z.own = unique([...z.own, ...added]).filter(tag => !removed.includes(tag));
    z.removed = unique([...z.removed.filter(tag => !added.includes(tag)), ...removed]);
    if (added.length || removed.length) z.touched = true;
  }
  private importedTags(id: string, data: Data) {
    const z = data.zotero!;
    const tags = this.sql('SELECT tags FROM zotero_items WHERE workId=? AND active ORDER BY library,key').all(id).flatMap(row => JSON.parse(String(row.tags)) as string[]);
    const next = new Set([...z.own, ...tags.filter(tag => !z.removed.includes(tag))]);
    data.tags = unique([...data.tags.filter(tag => next.has(tag)), ...next]);
  }

  // A DOI wins a bridge between two owners. A title is evidence only with
  // the same byline and no conflicting or explicitly corrected identifier.
  private zoteroMatch(input: LibraryInput) {
    const exact = identify(input).ids.filter(strongId);
    for (const identity of exact) {
      const owner = this.owner(identity);
      if (owner) return owner;
    }
    return this.sameByline(input, exact);
  }
  private sameByline(input: LibraryInput, exact: string[]) {
    const { title } = identify(input);
    const authors = bibAuthors(input.fields.author ?? input.fields.editor ?? '');
    if (!authors.names.length || authors.others || !title) return;
    const matches = this.sql('SELECT DISTINCT workId FROM work_titles WHERE title>=? AND title<?').all('title:' + title + '|', 'title:' + title + '}')
      .map(row => String(row.workId)).filter(id => {
        const data: Data = JSON.parse(this.active(id)!.data);
        const work = metadata(data);
        if (compact(work.title) !== title || work.authors.length !== authors.names.length ||
          !authors.names.every((name, i) => compact(name) === compact(work.authors[i]))) return false;
        const known = this.identities(id).filter(strongId);
        return !exact.some(key => contradictsEdit(key, data.edits) || known.some(old => old.split(':')[0] === key.split(':')[0] && old !== key));
      });
    return matches.length === 1 ? matches[0] : undefined;
  }

  zoteroKeys(id: string) {
    return this.sql('SELECT library,key FROM zotero_items WHERE workId=? AND active').all(id).map(row => row.library + '/' + row.key);
  }
  zoteroOwner(library: string, key: string) {
    return this.sql(`SELECT workId FROM zotero_items JOIN works ON workId=id
      WHERE library=? AND key=? AND active AND trashedAt IS NULL`).get(library, key)?.workId as string | undefined;
  }
  acceptsZotero(id: string, record: { doi: string | null; arxiv: string | null }) {
    const data: Data = JSON.parse(this.row(id).data);
    const exact = [record.doi && 'doi:' + record.doi, record.arxiv && 'arxiv:' + record.arxiv];
    return exact.every(key => !key || (!contradictsEdit(key, data.edits) && (this.owner(key) ?? id) === id));
  }
  // Store the decision once per item so the search worker sees the same
  // snapshot as the reader. An ownership change can affect other works
  // matched by title that never took the item's DOI or arXiv identifier.
  private recheckIdentifier(identity: string) {
    const separator = identity.indexOf(':');
    this.recheckZotero(identity.startsWith('doi:') ? 'doi' : 'arxiv', identity.slice(separator + 1));
  }
  private recheckZotero(column: 'workId' | 'doi' | 'arxiv', value: string) {
    const items = this.sql(`SELECT library,key,workId,doi,arxiv,eligible FROM zotero_items WHERE ${column}=? AND active`).all(value) as
      { library: string; key: string; workId: string; doi: string | null; arxiv: string | null; eligible: number }[];
    for (const item of items) {
      const eligible = Number(this.acceptsZotero(item.workId, item));
      if (eligible !== item.eligible) this.sql('UPDATE zotero_items SET eligible=? WHERE library=? AND key=?').run(eligible, item.library, item.key);
    }
  }
  // An automatic lookup, including one made before import existed, gives
  // way to the chosen attachments in the transaction that adopts the item.
  private clearLookup(id: string) {
    this.sql(`DELETE FROM links WHERE identity IN (SELECT identity FROM work_identities JOIN link_details USING(identity)
      WHERE workId=? AND source='zotero')`).run(id);
  }
  // Several items, even in different libraries, can supply one work. Update
  // the union only while the author has left its filing to Zotero.
  private importedFiling(id: string) {
    if (!this.sql('SELECT 1 FROM works WHERE id=? AND NOT filed AND trashedAt IS NULL').get(id)) return;
    const folders = this.sql(`SELECT DISTINCT value FROM zotero_items JOIN json_each(filing) JOIN collections ON collections.id=value
      WHERE workId=? AND active`).all(id).map(r => String(r.value));
    this.sql('DELETE FROM work_collections WHERE workId=? AND collectionId NOT IN (SELECT value FROM json_each(?))').run(id, JSON.stringify(folders));
    for (const folder of folders) this.sql('INSERT OR IGNORE INTO work_collections VALUES(?,?)').run(id, folder);
  }
  importItem(library: string, name: string | null, input: LibraryInput, tags: string[], current: boolean, collections: string[] = []) {
    const { key } = input;
    if (this.sql('SELECT 1 FROM zotero_ignored WHERE library=? AND key=?').get(library, key)) return;
    const link = this.sql('SELECT * FROM zotero_items WHERE library=? AND key=?').get(library, key);
    const linked = link?.workId as string | undefined;
    if (!current && link) return link.active && linked ? this.live(linked) : undefined;
    const found = linked ?? this.zoteroMatch(input);
    const id = found ?? zoteroId(library, key), row = found ? this.active(found) : undefined;
    if (row && row.trashedAt !== null) return;
    const incoming = fromInput(input, { kind: 'zotero' });
    const data: Data = row ? JSON.parse(row.data) : incoming;
    const item = library + '/' + key;
    data.zotero ??= { own: data.tags, removed: [], ...(!row ? { primary: item } : {}) };
    if (!row) {
      data.tags = tags;
      this.save(id, data, this.now());
      for (const identity of this.workIdentities(input).ids) this.register(id, identity);
      if (!this.identities(id).length) this.register(id, 'bib:zotero:' + id);
    } else {
      // Never infer a new identifier, even from the URL, journal or note.
      if (current && link && !link.active && !data.zotero.primary && data.source.kind === 'zotero' && !data.merged) data.zotero.primary = item;
      const follow = current && data.zotero.primary === item;
      const work = metadata(data), fields = data.fields;
      if (follow) { data.type = incoming.type; data.fields = {}; }
      for (const [k, v] of Object.entries(incoming.fields)) {
        if (data.fields[k]) continue;
        if (['doi', 'eprint', 'archiveprefix', 'arxiv'].includes(k)) {
          if (fields[k]) data.fields[k] = fields[k];
          continue;
        }
        const doi = doiOf({ [k]: v }), arxiv = arxivOf({ [k]: v });
        if ((doi && doi !== work.doi) || (arxiv && arxiv !== work.arxiv)) continue;
        if (!follow && ((k === 'author' && work.authors.length) || (k === 'year' && work.year) || (venueFields.includes(k) && work.venue))) continue;
        data.fields[k] = v;
        if (data.source.kind !== 'zotero') (data.zotero.filled ??= []).push(k);
      }
      for (const k of ['doi', 'eprint', 'archiveprefix', 'arxiv']) if (fields[k]) data.fields[k] = fields[k];
    }
    const names = JSON.stringify(tags), filing = JSON.stringify(unique(collections).sort());
    const doi = input.fields.doi ?? null, arxiv = input.fields.eprint ?? null;
    if (!link?.active || link.name !== name || link.tags !== names || link.doi !== doi || link.arxiv !== arxiv || link.filing !== filing) {
      const eligible = Number(this.acceptsZotero(id, { doi, arxiv }));
      this.sql(`INSERT INTO zotero_items(library,key,name,tags,workId,doi,arxiv,eligible,filing) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(library,key) DO UPDATE SET name=excluded.name,tags=excluded.tags,active=1,
          doi=excluded.doi,arxiv=excluded.arxiv,eligible=excluded.eligible,filing=excluded.filing`)
        .run(library, key, name, names, id, doi, arxiv, eligible, filing);
      if (!link?.active || link.filing !== filing) this.importedFiling(id);
    }
    if (row) this.importedTags(id, data);
    if (row && (!linked || row.data !== JSON.stringify(data))) {
      this.save(id, data, row.createdAt);
      if (data.zotero.primary === item) {
        const title = identify({ ...input, fields: metadata(data).fields }).ids.find(k => k.startsWith('title:'));
        if (title) this.register(id, title);
      }
    }
    this.clearLookup(id);
    return id;
  }

  untouched(id: string, papers: LibraryPapers) {
    const data: Data = JSON.parse(this.row(id).data);
    return data.source.kind === 'zotero' && !data.zotero?.touched && !Object.keys(data.edits).length && !papers.cited.has(id)
      && !this.sql('SELECT 1 FROM works WHERE id=? AND (filed OR trashedAt IS NOT NULL)').get(id)
      && !this.sql('SELECT 1 FROM collected WHERE workId=?').get(id)
      && !this.sql(`SELECT 1 FROM work_notes WHERE workId=? AND (expiresAt IS NOT NULL OR json_extract(data,'$.zotero.state') IS NOT 'synced')`).get(id)
      && !this.sql("SELECT 1 FROM work_identities JOIN link_details USING(identity) WHERE workId=? AND source='author'").get(id);
  }

  unlinkItem(library: string, key: string, papers: LibraryPapers) {
    const id = this.zoteroOwner(library, key);
    if (!id) return;
    // The bibliography may change during a batch. Keep this item active
    // so the next reading can verify it again before deletion.
    if (papers.unchanged && !papers.unchanged()) return false;
    const row = this.active(id)!, data: Data = JSON.parse(row.data);
    this.sql('UPDATE zotero_items SET active=0 WHERE library=? AND key=?').run(library, key);
    this.importedFiling(id);
    const links = this.zoteroKeys(id);
    const primary = data.zotero?.primary === library + '/' + key;
    if (primary) data.zotero!.primary = links[0];
    if (!links.length && !papers.unavailable.length && this.untouched(id, papers)
      && !this.sql('SELECT 1 FROM work_notes WHERE workId=?').get(id)) {
      this.sql('DELETE FROM zotero_items WHERE workId=?').run(id);
      this.delete(id, papers);
      return;
    }
    this.importedTags(id, data);
    this.save(id, data, row.createdAt);
    return primary ? links[0] : undefined;
  }

  edit(id: string, patch: LibraryWorkEdit, updatedAt?: number) {
    const { tags, ...edits } = workEdit(patch);
    const workId = this.transaction(() => {
      const row = this.editable(id, updatedAt), data: Data = JSON.parse(row.data);
      if (tags) {
        this.tagChoice(data, tags.filter(tag => !data.tags.includes(tag)), data.tags.filter(tag => !tags.includes(tag)));
        data.tags = tags;
      }
      if (Object.keys(edits).length) {
        this.lastEdit = Math.max(this.now(), this.lastEdit + 1);
        applyEdits(data, edits, this.lastEdit);
      }
      if (edits.doi !== undefined || edits.arxiv !== undefined) this.releaseCorrected(row.id, data.edits);
      const { fields, type } = metadata(data);
      const { ids } = this.workIdentities({ type, fields, key: '', id });
      // Editing tags or other details on an ambiguous reference does not
      // turn it into another candidate for every work bearing its title.
      if (!ids.some(strongId) && this.fallbackOnly(id)
        && !edits.title && edits.authors === undefined && edits.year === undefined) {
        ids.splice(0, ids.length, fallback(type, fields));
      }
      for (const identity of ids) {
        if (contradictsEdit(identity, data.edits)) continue;
        const owner = this.owner(identity);
        if (owner && owner !== row.id && !identity.startsWith('title:')) throw error(409, 'Another work already has this identifier.', 'WORK_IDENTIFIER_CONFLICT');
        this.register(row.id, identity);
      }
      // A stale paper may still name the old identifier with this same
      // title. Keep the cleared work's exact exported entry unambiguous.
      if ((edits.doi === null || edits.arxiv === null) && !ids.some(strongId)) this.register(row.id, fallback(type, fields));
      if (data.zotero && this.zoteroKeys(id).length) this.clearLookup(id);
      if (JSON.stringify(data) !== row.data) this.save(row.id, data, row.createdAt);
      if (edits.doi !== undefined || edits.arxiv !== undefined) this.recheckZotero('workId', row.id);
      return row.id;
    });
    if (edits.doi !== undefined || edits.arxiv !== undefined || edits.authors !== undefined) this.identityRevision++;
    return workId;
  }

  /** The works a paper cites, has collected, or both. */
  private ofPaper(projectId: string, current: LibraryPapers, relation?: LibraryWorksQuery['relation']) {
    const cited = new Set<string>();
    for (const [id, papers] of current.cited) if (papers.some(p => p.id === projectId)) cited.add(id);
    const selected = relation === 'collected' ? [] : [...cited];
    if (relation !== 'cited' && current.papers.has(projectId)) {
      for (const row of this.sql('SELECT workId FROM collected WHERE projectId=?').all(projectId)) {
        if (!cited.has(String(row.workId))) selected.push(String(row.workId));
      }
    }
    return selected;
  }

  private async filters(query: LibraryWorksQuery, current: LibraryPapers) {
    const { q = '', tag, projectId, relation, place, collectionId, nested } = query;
    const where = [place === 'trash' ? 'trashedAt IS NOT NULL' : 'trashedAt IS NULL'], params: (string | number)[] = [];
    if (place === 'recent') where.push('lastRead IS NOT NULL');
    if (place === 'unfiled') where.push('NOT EXISTS (SELECT 1 FROM work_collections WHERE workId=works.id)');
    if (collectionId) {
      // Visit the matching rows in storage order. Walking large subtrees
      // by UUID causes random reads of the full metadata for every work.
      where.push(`works.rowid IN (SELECT works.rowid FROM work_collections JOIN works ON works.id=workId
        WHERE collectionId IN (SELECT value FROM json_each(?)))`);
      params.push(JSON.stringify(nested ? this.collections.subtree(collectionId) : [collectionId]));
    }
    if (q && query.in === 'title') {
      where.push('instr(byline,?)>0');
      params.push(lower(q));
    } else if (q) {
      const needle = lower(q), byKey: string[] = [];
      for (const [id, papers] of current.cited) {
        if (papers.some(p => (!projectId || p.id === projectId) && p.keys.some(key => lower(key).includes(needle)))) byKey.push(id);
      }
      where.push('(instr(search, ?) > 0 OR works.id IN (SELECT value FROM json_each(?)))');
      params.push(searchTerm(q), JSON.stringify(byKey));
    }
    if (tag?.length) {
      const tags = unique([tag].flat());
      where.push(`(SELECT count(*) FROM json_each(works.data,'$.tags') WHERE value IN (SELECT value FROM json_each(?)))=?`);
      params.push(JSON.stringify(tags), tags.length);
    }
    if (projectId) {
      where.push('works.id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(this.ofPaper(projectId, current, relation)));
    }
    const groups = place === 'duplicates' ? duplicates(this.db, data => metadata(JSON.parse(data))) : undefined;
    if (groups) {
      where.push('works.id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...groups.keys()]));
    }
    if (query.hasPdf !== undefined) {
      // A link can outlive its file. Validate only matching links, yielding
      // between filesystem batches before counting either works or tags.
      const links = this.sql(`SELECT id FROM works WHERE works.id IN (SELECT workId FROM work_pdfs) AND ${where.join(' AND ')}`).all(...params);
      const present: string[] = [];
      for (let i = 0; i < links.length; i++) {
        if (i && i % 100 === 0) await setImmediate();
        const id = String(links[i].id);
        if (this.linkedPdf(id)) present.push(id);
      }
      where.push(`works.id ${query.hasPdf ? '' : 'NOT '}IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(present));
    }
    return { where: where.join(' AND '), params, groups };
  }

  private async selection(query: LibraryWorksQuery, current: LibraryPapers) {
    const { cursor, sort = query.place === 'recent' ? 'lastRead' : 'createdAt', order = sort === 'title' ? 'asc' : 'desc' } = query;
    const { where, params, groups } = await this.filters(query, current);
    const column = { createdAt: 'createdAt', updatedAt: 'updatedAt', title: "NULLIF(title,'')", year: 'year',
      creator: 'creator', venue: 'venue', lastRead: 'lastRead',
      type: "library_kind(kind,venue,(SELECT identity FROM work_identities WHERE workId=works.id AND identity LIKE 'arxiv:%'))" }[sort];
    const ordering = cursor ? '' : `ORDER BY ${column} ${order === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, id`;
    const matches = this.sql(`SELECT id FROM works WHERE ${where} ${ordering}`).all(...params);
    const ids = matches.map(row => String(row.id));
    if (!groups) return { ids, groups };
    const grouped = new Map<string, string[]>();
    for (const id of ids) {
      const group = groups.get(id)!;
      if (!grouped.has(group)) grouped.set(group, []);
      grouped.get(group)!.push(id);
    }
    return { ids: [...grouped.values()].flat(), groups };
  }

  async tags(current: LibraryPapers, query: LibraryWorksQuery = {}): Promise<LibraryTags> {
    const { where, params } = await this.filters(query, current);
    const rows = this.sql(`SELECT json_each.value AS name, COUNT(*) AS n, color, position FROM works, json_each(works.data,'$.tags')
      LEFT JOIN tag_colors ON tag_colors.name=json_each.value WHERE ${where} GROUP BY json_each.value`).all(...params);
    const tags = rows.map(row => ({ name: String(row.name), works: Number(row.n),
      ...(row.color ? { color: String(row.color), position: Number(row.position) } : {}) }));
    tags.sort((a, b) => lower(a.name).localeCompare(lower(b.name)) || a.name.localeCompare(b.name));
    return { tags };
  }

  async exportWorks(body: { workIds?: string[]; collectionId?: string; nested?: boolean }, current: LibraryPapers) {
    if (!body || (body.workIds === undefined) === (body.collectionId === undefined)
      || (body.collectionId !== undefined && (typeof body.collectionId !== 'string' || !body.collectionId))
      || (body.nested !== undefined && typeof body.nested !== 'boolean')) throw error(400, 'Choose works or a collection to export.');
    const ids = body.workIds === undefined ? (await this.selection({ collectionId: body.collectionId, nested: body.nested }, current)).ids
      : validateIds(body.workIds);
    return ids.map(id => {
      const row = this.editable(id);
      if (row.trashedAt !== null) throw error(409, 'Restore the work before exporting it.');
      return metadata(JSON.parse(row.data));
    });
  }

  addTags(body: LibraryTagAdd): LibraryTagAdded {
    if (!Array.isArray(body?.workIds) || !body.workIds.length || !body.workIds.every(id => typeof id === 'string')) {
      throw error(400, 'Choose works to tag.');
    }
    const tags = workEdit({ tags: body.tags === undefined ? [] : body.tags }).tags!;
    const remove = new Set(workEdit({ tags: body.remove === undefined ? [] : body.remove }).tags!);
    if (!tags.length && !remove.size) throw error(400, 'Choose tags to add or remove.');
    return this.transaction(() => {
      const result: LibraryTagAdded = { updated: [], failed: [] };
      for (const id of unique(body.workIds)) {
        // Each success is a single write. Report outcomes by requested id,
        // including when an open page still has a retired id.
        try {
          const row = this.row(id), data: Data = JSON.parse(row.data);
          const next = unique([...data.tags, ...tags]).filter(tag => !remove.has(tag));
          this.tagChoice(data, tags, [...remove]);
          if (next.length !== data.tags.length || next.some((tag, i) => tag !== data.tags[i]) || JSON.stringify(data) !== row.data) {
            data.tags = next;
            this.save(row.id, data, row.createdAt);
          }
          result.updated.push(id);
        } catch (cause) {
          result.failed.push({ id, error: cause instanceof Error ? cause.message : 'Could not add tags.' });
        }
      }
      return result;
    });
  }

  changeTag(body: LibraryTagEdit, remove = false) {
    const { name, rename, color, position } = body ?? {};
    if (typeof name !== 'string' || !name.trim() || (rename !== undefined && (typeof rename !== 'string' || !rename.trim()))
      || (color != null && (typeof color !== 'string' || !/^#[a-f\d]{6}$/i.test(color)))
      || (position !== undefined && (!Number.isInteger(position) || position < 1 || position > 9))
      || (!remove && rename === undefined && color === undefined && position === undefined)) throw error(400, 'Invalid tag change.');
    return this.transaction(() => {
      const old = name.trim(), next = rename?.trim() ?? old;
      const rows = this.sql(`SELECT id,data,createdAt FROM works
        WHERE EXISTS (SELECT 1 FROM json_each(works.data,'$.tags') WHERE value=?)`).all(old);
      if (!rows.length) throw error(404, 'This tag no longer exists.');
      if (remove || old !== next) for (const row of rows) {
        const data: Data = JSON.parse(String(row.data));
        this.tagChoice(data, remove ? [] : [next], [old]);
        data.tags = unique(data.tags.flatMap(tag => tag !== old ? [tag] : remove ? [] : [next]));
        this.save(String(row.id), data, Number(row.createdAt));
      }
      const find = this.sql('SELECT color,position FROM tag_colors WHERE name=?');
      const previous = find.get(next) ?? find.get(old);
      this.sql('DELETE FROM tag_colors WHERE name=?').run(old);
      if (!remove) {
        this.sql('DELETE FROM tag_colors WHERE name=?').run(next);
        if (color !== null && (color || previous || position)) {
          // A tag's last work may have been deleted since it was colored.
          this.sql(`DELETE FROM tag_colors WHERE NOT EXISTS
            (SELECT 1 FROM works,json_each(works.data,'$.tags') WHERE value=tag_colors.name)`).run();
          const used = new Set(this.sql('SELECT position FROM tag_colors').all().map(r => Number(r.position)));
          const slot = position ?? Number(previous?.position ?? [1, 2, 3, 4, 5, 6, 7, 8, 9].find(i => !used.has(i)));
          if (!color && !previous) throw error(400, 'Choose a color for this tag.');
          if (!slot || used.has(slot)) throw error(409, 'Choose an unused position from 1 to 9.');
          this.sql('INSERT INTO tag_colors VALUES(?,?,?)').run(next, color ?? previous!.color, slot);
        }
      }
      return { updated: rows.map(row => String(row.id)), failed: [] };
    });
  }

  collect(id: string, projectId: string, on: boolean, current: LibraryPapers) {
    const workId = this.row(id).id;
    if (!current.papers.has(projectId)) throw error(404, 'This paper is not in the workspace.');
    if (on && current.cited.get(workId)?.some(paper => paper.id === projectId)) throw error(409, 'This paper already cites the work.', 'WORK_CITED');
    this.transaction(() => {
      const result = this.sql(on ? 'INSERT OR IGNORE INTO collected VALUES(?,?)' : 'DELETE FROM collected WHERE workId=? AND projectId=?').run(workId, projectId);
      if (result.changes) this.sql('UPDATE works SET updatedAt=MAX(updatedAt+1,?) WHERE id=?').run(this.now(), workId);
    });
  }
  read(id: string) {
    if (this.live(id) !== id) throw error(404, 'This work is no longer in the library.');
    this.sql('UPDATE works SET lastRead=? WHERE id=?').run(this.now(), id);
  }
  restore(id: string) {
    this.sql('UPDATE works SET trashedAt=NULL,updatedAt=MAX(updatedAt+1,?) WHERE id=? AND trashedAt IS NOT NULL').run(this.now(), id);
  }
  private checkReferences(id: string, current: LibraryPapers, force: boolean) {
    const citing = current.cited.get(id);
    if (citing?.length) throw error(409, `Remove the reference from ${citing.map(p => p.name).join(', ')} before deleting this work.`, 'WORK_CITED');
    if (!force && current.unavailable.length) throw error(409, `Cannot check references in ${current.unavailable.map(p => p.name).join(', ')}. They may still cite this work.`, 'WORK_REFERENCES_UNAVAILABLE');
  }
  trash(body: LibraryTrashing, current: LibraryPapers, force = false, permanent = false): LibraryTagAdded {
    const workIds = validateIds(body?.workIds);
    if (!workIds.length || (body.restore !== undefined && typeof body.restore !== 'boolean')) throw error(400, 'Choose works to move.');
    return this.transaction(() => {
      if (!body.restore && current.unchanged && !current.unchanged()) {
        throw error(409, 'The bibliography changed while checking references. Try again.', 'WORK_REFERENCES_CHANGED');
      }
      const result: LibraryTagAdded = { updated: [], failed: [] };
      for (const id of workIds) {
        try {
          const row = this.editable(id);
          if (permanent && row.trashedAt === null) throw error(409, 'Only works in the trash can be deleted permanently.');
          if (!body.restore) this.checkReferences(id, current, force);
        } catch (cause) {
          if (!(cause as { statusCode?: number }).statusCode) throw cause;
          result.failed.push({ id, error: (cause as Error).message });
          continue;
        }
        if (permanent) this.erase(id);
        else if (body.restore) this.restore(id);
        else this.sql('UPDATE works SET trashedAt=?1,updatedAt=MAX(updatedAt+1,?1) WHERE id=?2 AND trashedAt IS NULL').run(this.now(), id);
        result.updated.push(id);
      }
      return result;
    });
  }
  emptyTrash(body: { workIds?: string[] } | undefined, current: LibraryPapers, force: boolean) {
    if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => k !== 'workIds'))) {
      throw error(400, 'Choose works in the trash.');
    }
    return this.transaction(() => {
      const workIds = body?.workIds === undefined
        ? this.sql('SELECT id FROM works WHERE trashedAt IS NOT NULL').all().map(row => String(row.id)) : validateIds(body.workIds);
      return workIds.length ? this.trash({ workIds }, current, force, true) : { updated: [], failed: [] };
    });
  }
  /** An unreadable bibliography may still cite the work. force deletes it anyway, once the author knows. */
  delete(id: string, current: LibraryPapers, force = false, updatedAt?: number) {
    return this.transaction(() => {
      if (current.unchanged && !current.unchanged()) {
        throw error(409, 'The bibliography changed while checking references. Try again.', 'WORK_REFERENCES_CHANGED');
      }
      const workId = this.editable(id, updatedAt).id;
      this.checkReferences(workId, current, force);
      this.erase(workId);
      return { id: workId };
    });
  }
  private erase(workId: string) {
    // Keep the bytes and reusable identifiers. Work-local links and the
    // title alone cannot identify the PDF for a future namesake.
    this.sql(`DELETE FROM links WHERE identity IN (SELECT identity FROM work_identities
      WHERE workId=? AND (identity LIKE 'title:%' OR identity LIKE 'work:%'))`).run(workId);
    this.sql('INSERT OR IGNORE INTO zotero_ignored SELECT library,key FROM zotero_items WHERE workId=?').run(workId);
    this.invalidateSharedTitles(workId);
    const released = this.identities(workId).filter(strongId);
    this.sql('DELETE FROM works WHERE id=?').run(workId);
    for (const identity of released) this.recheckIdentifier(identity);
  }
  pdf(id: string) {
    return this.linkedPdf(this.row(id).id);
  }
  /** The title the author gave the work in place of the one it came with. */
  retitled(id: string) {
    const { edits }: Data = JSON.parse(this.row(id).data);
    return edits.title;
  }
  /** Supply a missing source field, respecting even an explicitly cleared abstract. */
  fillAbstract(id: string, abstract: string) {
    const row = this.row(id), data: Data = JSON.parse(row.data);
    if (data.fields.abstract || Object.hasOwn(data.edits.fields ?? {}, 'abstract')) return;
    data.fields.abstract = abstract;
    this.save(row.id, data, row.createdAt);
  }
  preferredPdf(id: string) {
    return this.sql('SELECT preferredPdf FROM works WHERE id=?').get(id)?.preferredPdf as string | null;
  }
  matchPdf(hash: string) {
    const rows = this.sql(`SELECT DISTINCT workId FROM work_pdfs JOIN works ON works.id=workId
      WHERE hash=? ORDER BY trashedAt IS NOT NULL, works.rowid`).all(hash);
    return rows.map(row => String(row.workId)).find(id => this.linkedPdf(id)?.hash === hash);
  }
  pdfIdentities(id: string) {
    // A short title supplied by the author may have only a bib: identity.
    const rank = (key: string) => key.startsWith('work:') ? -1 : strongId(key) ? 0 : key.startsWith('bib:') ? 1 : 2;
    return this.identities(id).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }
  known(input: LibraryInput, workId?: string) {
    const known = identify(input);
    const id = workId ?? this.match(input);
    const title = known.ids.find(key => key.startsWith('title:'));
    const ambiguous = Boolean(title && this.sql('SELECT 1 FROM work_titles WHERE title=? AND workId<>?').get(titleKey(title), id ?? ''));
    // An unmatched entry must not borrow a namesake's title link, even
    // before a newly edited bibliography has been ingested.
    known.ids = id ? this.pdfIdentities(id) : known.ids.filter(key => !key.startsWith('title:') || !this.owner(key));
    return { ...known, ambiguous, workId: id, input };
  }
  unclaimed(identity: string) {
    return !this.owner(identity);
  }
  get(id: string, current: LibraryPapers): LibraryWork {
    // Resolving an external file can update its link and hence the revision.
    const pdf = this.pdf(id);
    return this.describe(this.row(id), current, pdf);
  }
  private describe(row: Row, current: LibraryPapers, pdf: LibraryPdf | null): LibraryWork {
    const data: Data = JSON.parse(row.data);
    const citedBy = current.cited.get(row.id) ?? [];
    const collectedFor = this.sql('SELECT projectId FROM collected WHERE workId=?').all(row.id).flatMap(({ projectId }) => {
      const paper = current.papers.get(String(projectId));
      return paper && !citedBy.some(p => p.id === projectId) ? [paper] : [];
    });
    const zotero = this.sql('SELECT library,name,key FROM zotero_items WHERE workId=? AND active ORDER BY library,key').all(row.id).map(link => ({
      library: link.name as string | null,
      url: 'zotero://select/' + (String(link.library).startsWith('groups/') ? link.library : 'library') + '/items/' + encodeURIComponent(String(link.key)),
    }));
    return { ...metadata(data), ...(zotero.length ? { zotero } : {}), id: row.id, source: data.source, createdAt: row.createdAt, updatedAt: row.updatedAt,
      tags: data.tags, pdf, citedBy, collectedFor,
      collections: this.sql('SELECT collectionId FROM work_collections WHERE workId=? ORDER BY collectionId').all(row.id).map(r => String(r.collectionId)),
      notes: Number(this.sql('SELECT count(*) AS n FROM work_notes WHERE workId=? AND expiresAt IS NULL').get(row.id)!.n),
      lastRead: row.lastRead, trashedAt: row.trashedAt };
  }

  // Keep only ordered ids. A live offset can skip or repeat rows when the
  // author edits a title or a newly found work moves to the top of the list.
  private pages = new Map<string, { filter: string; ids: string[] }>();
  async list(query: LibraryWorksQuery, current: LibraryPapers): Promise<LibraryWorksPage> {
    const { limit = 50, cursor, hasPdf, ...filters } = query;
    const filter = JSON.stringify([filters.q, filters.tag, filters.projectId, filters.relation, hasPdf, filters.sort, filters.order,
      filters.in, filters.place, filters.collectionId, filters.nested]);
    const selection = await this.selection(query, current);
    const matches = cursor ? new Set(selection.ids) : undefined, { groups } = selection;
    const linked = new Set(this.sql('SELECT DISTINCT workId FROM work_pdfs').all().map(row => String(row.workId)));
    let token: string, ids: string[], start = 0;
    if (cursor) {
      const match = /^([\da-f-]{36}):(\d+)$/.exec(cursor);
      if (!match) throw error(400, 'Invalid library cursor.');
      token = match[1];
      const page = this.pages.get(token);
      if (!page) throw error(409, 'Refresh the library to continue.', 'LIBRARY_CURSOR_EXPIRED');
      ids = page.ids;
      start = Number(match[2]);
      if (page.filter !== filter || start >= ids.length) throw error(400, 'Invalid library cursor.');
    } else {
      token = randomUUID();
      ids = selection.ids;
    }
    const works: LibraryWork[] = [];
    let nextCursor: string | null = null;
    for (let i = start; i < ids.length; i++) {
      if (i > start && (i - start) % 100 === 0) await setImmediate();
      const id = ids[i];
      if ((matches && !matches.has(id)) || (hasPdf && !linked.has(id))) continue;
      const pdf = linked.has(id) ? this.linkedPdf(id) : null;
      if (hasPdf !== undefined && Boolean(pdf) !== hasPdf) continue;
      // A delete or merge may have happened while this scan yielded. A
      // retired id must not cause its survivor to appear twice in this page.
      const row = this.active(id);
      if (!row || (row.trashedAt !== null) !== (query.place === 'trash')) continue;
      if (works.length === limit) {
        this.pages.delete(token);
        this.pages.set(token, { filter, ids });
        // Bound abandoned snapshots to roughly 10 MB of ids, always retaining the newest.
        let size = 0;
        for (const [key, page] of [...this.pages].reverse()) {
          size += page.ids.length;
          if (key !== token && size > 100_000) this.pages.delete(key);
        }
        nextCursor = `${token}:${i}`;
        break;
      }
      const work = this.describe(row, current, pdf);
      if (groups) work.duplicates = groups.get(id);
      works.push(work);
    }
    return { works, total: ids.length, nextCursor, unavailable: current.unavailable };
  }
}
