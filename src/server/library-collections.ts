import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LibraryCollection, LibraryCollections, LibraryFiling, LibraryTagAdded } from '../shared.ts';
import type { LibraryPapers, Works } from './library-works.ts';
import type { ZoteroLibrary } from './zotero.ts';

const invalid = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const nameOf = (name: string) => {
  if (typeof name !== 'string' || !name.trim()) throw invalid('Enter a collection name.');
  return name.trim();
};
export function ids(values: string[]) {
  if (!Array.isArray(values) || !values.every(id => typeof id === 'string' && id.trim())) throw invalid('Choose valid ids.');
  return [...new Set(values)];
}

type Folder = Pick<LibraryCollection, 'name'> & Partial<Pick<LibraryCollection, 'parentId'>>;
export class Collections {
  constructor(private db: DatabaseSync, private works: Works) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS collections(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, parentId TEXT REFERENCES collections(id) ON DELETE SET NULL,
        library TEXT, key TEXT, following INTEGER NOT NULL DEFAULT 0, UNIQUE(library,key));
      CREATE INDEX IF NOT EXISTS by_parent ON collections(parentId);
      CREATE TABLE IF NOT EXISTS ignored_collections(library TEXT, key TEXT, PRIMARY KEY(library,key));
      CREATE TABLE IF NOT EXISTS work_collections(
        workId TEXT REFERENCES works(id) ON DELETE CASCADE, collectionId TEXT REFERENCES collections(id) ON DELETE CASCADE,
        PRIMARY KEY(workId,collectionId));
      CREATE INDEX IF NOT EXISTS by_collection ON work_collections(collectionId,workId);
      CREATE TEMP TRIGGER filed AFTER INSERT ON work_collections BEGIN
        UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=NEW.workId;
      END;
      CREATE TEMP TRIGGER unfiled AFTER DELETE ON work_collections BEGIN
        UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=OLD.workId;
      END;`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_items') WHERE name='filing'").get()) {
      db.exec('ALTER TABLE zotero_items ADD COLUMN filing TEXT');
    }
  }

  list(): LibraryCollections {
    const collections = this.db.prepare('SELECT id,name,parentId,following FROM collections').all().map(row => ({
      id: String(row.id), name: String(row.name), parentId: row.parentId as string | null, ...(row.following ? { zotero: true } : {}),
    }));
    collections.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { collections };
  }
  private get(id: string) {
    if (typeof id !== 'string') throw invalid('Choose a collection.');
    const row = this.db.prepare('SELECT id,name,parentId FROM collections WHERE id=?').get(id);
    if (!row) throw invalid('This collection no longer exists.', 404);
    return { id, name: String(row.name), parentId: row.parentId as string | null };
  }
  create(body: Folder & { workIds?: string[] }) {
    return this.works.transaction(() => {
      const id = randomUUID(), name = nameOf(body?.name), parentId = body.parentId ?? null;
      if (parentId !== null) this.get(parentId);
      this.db.prepare('INSERT INTO collections(id,name,parentId) VALUES(?,?,?)').run(id, name, parentId);
      const result = body.workIds === undefined || !ids(body.workIds).length ? undefined : this.file({ workIds: body.workIds, add: [id] });
      return { id, name, parentId, ...result };
    });
  }
  subtree(id: string) {
    return this.db.prepare(`WITH RECURSIVE tree(id) AS (SELECT id FROM collections WHERE id=?
      UNION SELECT c.id FROM collections c JOIN tree ON c.parentId=tree.id) SELECT id FROM tree`).all(id).map(r => String(r.id));
  }
  edit(id: string, body: Partial<Folder> & { was?: string }) {
    return this.works.transaction(() => {
      const folder = this.get(id);
      if (body?.name === undefined && body?.parentId === undefined) throw invalid('Rename or move the collection.');
      if (body.was !== undefined && body.was !== folder.name) {
        throw Object.assign(invalid('This collection was renamed in another window.', 409), { code: 'COLLECTION_CHANGED' });
      }
      const name = body.name === undefined ? folder.name : nameOf(body.name);
      const parentId = body.parentId === undefined ? folder.parentId : body.parentId;
      if (parentId !== null) {
        this.get(parentId);
        if (this.subtree(id).includes(parentId)) throw invalid('A collection cannot contain itself.');
      }
      this.db.prepare('UPDATE collections SET name=?, parentId=?, following=0 WHERE id=?').run(name, parentId, id);
      return { id, name, parentId };
    });
  }
  remove(id: string, papers?: LibraryPapers, force = false) {
    return this.works.transaction(() => {
      this.get(id);
      const tree = JSON.stringify(this.subtree(id));
      const members = papers && this.db.prepare(`SELECT DISTINCT workId FROM work_collections JOIN works ON id=workId
        WHERE trashedAt IS NULL AND collectionId IN (SELECT value FROM json_each(?))`).all(tree).map(r => String(r.workId));
      const result = members?.length ? this.works.trash({ workIds: members }, papers!, force) : { updated: [], failed: [] };
      this.db.prepare(`INSERT OR IGNORE INTO ignored_collections SELECT library,key FROM collections
        WHERE library IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).run(tree);
      this.db.prepare('DELETE FROM collections WHERE id IN (SELECT value FROM json_each(?))').run(tree);
      return result;
    });
  }
  file(body: LibraryFiling): LibraryTagAdded {
    const workIds = ids(body?.workIds), add = ids(body.add ?? []), remove = ids(body.remove ?? []);
    if (!workIds.length || !(add.length || remove.length)) throw invalid('Choose works and collections.');
    return this.works.transaction(() => {
      for (const id of [...add, ...remove]) this.get(id);
      const insert = this.db.prepare('INSERT OR IGNORE INTO work_collections VALUES(?,?)');
      const drop = this.db.prepare('DELETE FROM work_collections WHERE workId=? AND collectionId=?');
      const own = this.db.prepare('UPDATE works SET filed=1 WHERE id=? AND trashedAt IS NULL');
      const result: LibraryTagAdded = { updated: [], failed: [] };
      for (const id of workIds) {
        if (!own.run(id).changes) {
          result.failed.push({ id, error: 'This work is no longer in the library.' });
          continue;
        }
        for (const folder of add) insert.run(id, folder);
        for (const folder of remove) drop.run(id, folder);
        result.updated.push(id);
      }
      return result;
    });
  }

  // First account sync can reveal that two sources describe the same
  // folders. Reuse their keys without losing local subfolders or filing.
  adopt(from: string, to: string) {
    const db = this.db;
    db.prepare('UPDATE OR IGNORE collections SET library=? WHERE library=?').run(to, from);
    const pairs = db.prepare(`SELECT a.id AS local,b.id AS remote,a.following FROM collections a
      JOIN collections b USING(key) WHERE a.library=? AND b.library=?`).all(from, to);
    for (const { local, remote, following } of pairs) {
      if (!following) {
        db.prepare('UPDATE collections SET library=NULL,key=NULL,following=0 WHERE id=?').run(local);
        continue;
      }
      db.prepare('INSERT OR IGNORE INTO work_collections SELECT workId,? FROM work_collections WHERE collectionId=?').run(remote, local);
      if (!this.subtree(String(local)).includes(String(remote))) {
        db.prepare('UPDATE collections SET parentId=? WHERE parentId=?').run(remote, local);
      }
      db.prepare('DELETE FROM collections WHERE id=?').run(local);
    }
    db.prepare(`DELETE FROM collections WHERE following AND library=?
      AND key IN (SELECT key FROM ignored_collections WHERE library=?)`).run(to, to);
  }

  // The Zotero key (scoped to its library) survives moves and name changes.
  // A local edit detaches the folder, but keeps its key for incoming items.
  sync(source: ZoteroLibrary) {
    const { prefix: library, collections, newer } = source;
    const group = library.startsWith('groups/');
    const items = new Map(Object.entries(collections));
    if (group) items.set('', { name: source.name || library });
    const old = new Map(this.db.prepare('SELECT * FROM collections WHERE library=?').all(library).map(r => [String(r.key), r]));
    const ignored = new Set(this.db.prepare('SELECT key FROM ignored_collections WHERE library=?').all(library).map(r => String(r.key)));
    const put = this.db.prepare(`INSERT INTO collections(id,name,parentId,library,key,following) VALUES(?,?,?,?,?,1)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,parentId=excluded.parentId`);
    const linked = new Map<string, string>(), visiting = new Set<string>();
    const visit = (key: string): string | undefined => {
      if (linked.has(key)) return linked.get(key);
      const item = items.get(key), previous = old.get(key);
      if (!item || ignored.has(key) || visiting.has(key)) return;
      const id = previous ? String(previous.id) : randomUUID();
      if (!previous || (!newer && previous.following)) {
        visiting.add(key);
        const parent = item.parent || (group && key ? '' : undefined);
        const parentId = parent === undefined ? null : visit(parent);
        visiting.delete(key);
        // A deleted ancestor or malformed source must not create a new root.
        if (parentId === undefined) return;
        const cycle = previous && previous.parentId !== parentId && parentId && this.subtree(id).includes(parentId);
        if (!cycle && (previous?.name !== item.name || previous.parentId !== parentId)) put.run(id, item.name, parentId, library, key);
      }
      linked.set(key, id);
      return id;
    };
    for (const key of items.keys()) visit(key);
    if (!newer) {
      // A missing collection row can be the very reason a membership
      // could not be read. Cascading its deletion would unfile that item.
      const unreadable = JSON.stringify(Object.keys(source.unreadable ?? {}));
      const drop = this.db.prepare(`DELETE FROM collections WHERE id=? AND following
        AND NOT EXISTS (SELECT 1 FROM work_collections JOIN works ON workId=works.id
          WHERE collectionId=collections.id AND (filed OR trashedAt IS NOT NULL OR works.id IN
            (SELECT workId FROM zotero_items WHERE library=? AND active AND key IN (SELECT value FROM json_each(?)))))`);
      for (const [key, row] of old) if (!items.has(key)) drop.run(row.id, library, unreadable);
    }
    return (keys: string[]) => (group && !keys.length ? [''] : keys).flatMap(key => linked.get(key) ?? []);
  }
}
