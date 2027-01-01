import type { DatabaseSync } from 'node:sqlite';
import { bibAuthors, compact, sameFamily } from '../../engine/src/core/verify.ts';
import type { LibraryWorkMetadata } from '../shared.ts';

interface Candidate {
  id: string; compactTitle: string; year: number | null; creator: string | null;
  given?: string; edition?: string; volume?: string; part?: string;
  doi?: string; arxiv?: string;
}
const conflict = (a: Candidate, b: Candidate) =>
  (a.doi && b.doi && a.doi !== b.doi) || (a.arxiv && b.arxiv && a.arxiv !== b.arxiv);

function compatible(a: Candidate, b: Candidate) {
  if (conflict(a, b)) return false;
  if ((a.doi && a.doi === b.doi) || (a.arxiv && a.arxiv === b.arxiv)) return true;
  if (!a.compactTitle || a.compactTitle !== b.compactTitle || (a.year && b.year && Math.abs(a.year - b.year) > 1)) return false;
  if (/^(introduction|preface|foreword|editorial|conclusions?|abstract|contents|index|references|acknowledgments?|appendix|chapter\d+)$/.test(a.compactTitle)) return false;
  for (const key of ['edition', 'volume', 'part'] as const) {
    if (a[key] && b[key] && a[key] !== b[key]) return false;
  }
  if (a.creator && b.creator) {
    if (!sameFamily(a.creator, b.creator)) return false;
    if (!a.given || !b.given) return true;
    return a.given === b.given || (Math.min(a.given.length, b.given.length) === 1 && a.given[0] === b.given[0]);
  }
  return a.compactTitle.length >= 20 && !!a.year && a.year === b.year;
}

// Build groups from compact values, never materializing every work and PDF.
// Imported records matched by byline can mention an identifier owned by a
// different work. That is a hint to review them, never a reason to join them.
export function duplicates(db: DatabaseSync, describe: (data: string) => LibraryWorkMetadata) {
  // Most titles and identifiers occur just once. Only compare records
  // from repeated titles or claims, even in a large library.
  const candidates = db.prepare(`WITH imported(workId,identity) AS (
      SELECT workId,'doi:' || lower(doi) FROM zotero_items WHERE active AND doi IS NOT NULL
      UNION ALL SELECT workId,'arxiv:' || lower(arxiv) FROM zotero_items WHERE active AND arxiv IS NOT NULL
    ), claims AS (
      SELECT * FROM imported
      UNION ALL SELECT workId,identity FROM work_identities WHERE identity IN (SELECT identity FROM imported)
    ), possible AS (
      SELECT id FROM works WHERE trashedAt IS NULL AND compactTitle IN
        (SELECT compactTitle FROM works WHERE trashedAt IS NULL AND compactTitle<>'' GROUP BY compactTitle HAVING count(*)>1)
      UNION SELECT workId FROM claims WHERE identity IN
        (SELECT identity FROM claims GROUP BY identity HAVING count(DISTINCT workId)>1)
    )
    SELECT id,compactTitle,year,creator,data FROM works WHERE trashedAt IS NULL AND id IN possible ORDER BY id`);
  const identifiers = db.prepare(`SELECT identity FROM work_identities WHERE workId=?1
    UNION ALL SELECT 'doi:' || lower(doi) FROM zotero_items WHERE workId=?1 AND active AND doi IS NOT NULL
    UNION ALL SELECT 'arxiv:' || lower(arxiv) FROM zotero_items WHERE workId=?1 AND active AND arxiv IS NOT NULL`);
  const byKey = new Map<string, Candidate[][]>(), result = new Map<string, string>();
  for (const row of candidates.iterate()) {
    const { data, ...columns } = row;
    const work = columns as unknown as Candidate;
    const { fields, type } = describe(String(data));
    const name = bibAuthors(fields.author ?? fields.editor ?? '').names[0];
    if (name && compact(name) !== work.creator) work.given = compact(name.split(/\s+/)[0]);
    work.edition = fields.edition;
    work.part = fields.part;
    if (/book/i.test(type)) work.volume = fields.volume;
    for (const { identity } of identifiers.all(row.id)) {
      const key = String(identity);
      if (key.startsWith('arxiv:')) work.arxiv ??= key;
      else if (key.startsWith('doi:') && !key.startsWith('doi:10.48550/arxiv.')) work.doi ??= key;
    }
    const keys = [work.doi, work.arxiv, work.compactTitle].filter((key): key is string => !!key);
    // A title-only record must never bridge conflicting publications.
    let group: Candidate[] | undefined;
    for (const key of keys) {
      group = byKey.get(key)?.find(g => g.every(other => compatible(other, work)));
      if (group) break;
    }
    group ??= [];
    group.push(work);
    for (const key of keys) {
      const groups = byKey.get(key) ?? [];
      if (!groups.includes(group)) groups.push(group);
      byKey.set(key, groups);
    }
    if (group.length > 1) {
      result.set(group[0].id, group[0].id);
      result.set(work.id, group[0].id);
    }
  }
  return result;
}
