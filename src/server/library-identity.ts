import { arxivOf, bibAuthors, compact, doiOf, type CheckInput } from '../../engine/src/core/verify.ts';
import type { ReferenceCheck } from '../shared.ts';

/** A bibliography entry with what an online check found of it. */
export interface LibraryInput extends CheckInput { key: string; check?: ReferenceCheck }

// Keep paper-local references and attachments in the source record only.
// Fallback matching and BibTeX export must see the same fields.
const localFields = new Set(['crossref', 'xref', 'xdata', 'file', 'files', 'groups', 'timestamp', 'owner', 'ids', 'entryset',
  'pdf', 'citationkey', 'attachment', 'attachments', 'path', 'filepath', 'pdfpath']);
export function bibliographyFields(fields: Record<string, string>) {
  return Object.fromEntries(Object.entries(fields).filter(([name, value]) =>
    /^[a-z][a-z0-9_-]*$/i.test(name) && !localFields.has(name.toLowerCase()) && !/^(papilot|bdsk-|local-)/i.test(name)
    && !/^\s*(?:file:|[a-z]:[\\/]|\\\\|\/|~[\\/]|\.\.?[\\/])/i.test(value)));
}

export const ARXIV_URL = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i;
const yearOf = (value: string | number | null | undefined) => Number(/\b(\d{4})\b/.exec(String(value ?? ''))?.[1]) || null;
/** A title as an identity. Long titles name one work, given its year; a
 * short one, such as "Deep Sets", also needs its first author or year. */
export const titleId = (title: string, year: number | null, family: string | null) =>
  title.length >= 12 ? `title:${title}|${year ?? ''}` : title && (family || year) ? `title:${title}|${year ?? ''}|${family ?? ''}` : null;

/** What says which work an entry is: its own DOI and arXiv identifier, or a
 * verified record's, and its title with its year. */
export function identify(input: LibraryInput) {
  const record = input.check?.status === 'verified' ? input.check.record : undefined;
  const doi = (doiOf(input.fields) ?? record?.doi ?? null)?.toLowerCase() ?? null;
  const arxiv = (arxivOf(input.fields) ?? ARXIV_URL.exec(record?.url ?? '')?.[1] ?? null)?.toLowerCase() ?? null;
  const title = compact(input.fields.title ?? ''), year = yearOf(input.fields.year ?? input.fields.date);
  const family = bibAuthors(input.fields.author ?? input.fields.editor ?? '').families[0] || null;
  const ids = [doi && `doi:${doi}`, arxiv && `arxiv:${arxiv}`, titleId(title, year, family)].filter(Boolean) as string[];
  return { ids, doi, arxiv, title, year };
}
