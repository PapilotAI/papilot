import { arxivOf, byArxiv, decode, doiOf, searchArxiv, searchCrossref, type Candidate } from '../../engine/src/core/verify.ts';
import type { Library } from './library.ts';
import { previewMetadata } from './library-works.ts';
import type { LibraryWorkMetadata } from '../shared.ts';

export interface Hit {
  work: LibraryWorkMetadata;
  preprint?: boolean;
}

const types: Record<string, string> = {
  'proceedings-article': 'inproceedings', 'conference-paper': 'inproceedings', 'book-chapter': 'incollection',
  'book-section': 'incollection', dissertation: 'phdthesis', thesis: 'phdthesis', report: 'techreport',
  book: 'book', 'edited-book': 'book', monograph: 'book', proceedings: 'proceedings', 'posted-content': 'misc', preprint: 'misc',
};
const first = (value: string | string[]) => Array.isArray(value) ? value[0] : value;
const text = (value?: string) => value && decode(value.replace(/<\/?(?:jats:)?(?:p|title|sec|br)\b[^>]*>/gi, ' ')
  .replace(/<\/?[\w:-]+\b[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** An abstract with half a pair of braces could not go into a bibliography. */
export function balanced(text: string) {
  let depth = 0;
  for (const char of text) {
    if (char === '{') depth++;
    if (char === '}' && --depth < 0) break;
  }
  return depth ? text.replace(/[{}]/g, '') : text;
}

function metadata(type: string, values: Record<string, string | number | null | undefined>) {
  const fields: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value != null && value !== '') fields[name] = String(value);
  }
  if (fields.abstract) fields.abstract = balanced(fields.abstract);
  return previewMetadata({ key: '', id: '', type, fields });
}

function venue(type: string, name?: string | null) {
  if (type === 'inproceedings' || type === 'incollection') return { booktitle: name };
  if (type === 'phdthesis') return { school: name };
  if (type === 'techreport') return { institution: name };
  return type === 'article' ? { journal: name } : {};
}

function crossref({ record, crossref: item, preprint, kind }: Candidate): Hit[] {
  if (!item || kind === 'book-review' || kind === 'peer-review' || kind === 'component') return [];
  const type = types[kind ?? ''] || 'article';
  const title = text(first(item.title))!, subtitle = text(first(item.subtitle));
  const names = (people?: { family?: string; given?: string; literal?: string; name?: string }[]) =>
    people?.map(a => a.literal || a.name || [a.family, a.given].filter(Boolean)
      .join(/\p{Script=Han}/u.test(a.family ?? '') ? '' : ', ')).join(' and ');
  return [{ preprint, work: metadata(type, {
    title: subtitle && !title.endsWith(subtitle) ? title + ': ' + subtitle : title,
    author: names(item.author), editor: names(item.editor), year: record.year, doi: record.doi, url: record.url,
    ...venue(type, first(item['container-title']) || (type === 'phdthesis' || type === 'techreport' ? item.publisher : undefined)),
    publisher: item.publisher, volume: item.volume, number: item.issue, pages: item.page || item['article-number'],
    isbn: first(item.ISBN), issn: first(item.ISSN), abstract: text(item.abstract)?.replace(/^Abstract\s+/i, ''),
  }) }];
}

interface OpenWork {
  id: string; title?: string; display_name?: string; type?: string; publication_year?: number; doi?: string;
  authorships?: { author?: { display_name?: string }; raw_author_name?: string }[];
  primary_location?: { source?: { type?: string; display_name?: string; host_organization_name?: string }; landing_page_url?: string };
  biblio?: { volume?: string; issue?: string; first_page?: string; last_page?: string };
  abstract_inverted_index?: Record<string, number[]>;
}

function openalex(item: OpenWork): Hit[] {
  const title = text(item.title || item.display_name), source = item.primary_location?.source;
  if (!title || item.type === 'peer-review') return [];
  const type = types[item.type ?? ''] || (source?.type === 'conference' ? 'inproceedings' : 'article');
  const doi = doiOf({ doi: item.doi || '' }), url = doi ? 'https://doi.org/' + doi : item.primary_location?.landing_page_url || item.id;
  const arxiv = arxivOf({ url }), { volume, issue, first_page, last_page } = item.biblio ?? {};
  const words = Object.entries(item.abstract_inverted_index ?? {}).flatMap(([word, indices]) =>
    indices.map(index => ({ word, index }))).sort((a, b) => a.index - b.index);
  return [{ preprint: !!arxiv || item.type === 'preprint' || source?.type === 'repository', work: metadata(type, {
    title, author: item.authorships?.map(a => a.author?.display_name || a.raw_author_name).filter(Boolean).join(' and '),
    year: item.publication_year, doi, url, eprint: arxiv, archiveprefix: arxiv ? 'arXiv' : undefined,
    ...venue(type, source?.display_name), publisher: source?.host_organization_name, volume, number: issue,
    pages: last_page && first_page && last_page !== first_page ? first_page + '--' + last_page : first_page,
    abstract: words.map(w => w.word).join(' '),
  }) }];
}

function arxiv({ record, abstract }: Candidate): Hit {
  return { preprint: true, work: metadata('misc', {
    title: record.title, author: record.authors.join(' and '), year: record.year, abstract,
    archiveprefix: 'arXiv', eprint: arxivOf({ url: record.url }), url: record.url, doi: record.doi,
  }) };
}

export type Search = Promise<Hit[] | 'unavailable'>;
export async function arxivRecord(library: Library, id: string, signal: AbortSignal): Search {
  const found = await byArxiv(library.bibliography, id, signal);
  if (found === 'unavailable') return found;
  if (!found || arxivOf({ url: found.record.url })?.toLowerCase() !== id.toLowerCase()) return [];
  return [arxiv(found)];
}

export function searchTitles(library: Library, title: string, signal: AbortSignal, authors: string[] = []): Search[] {
  const http = library.bibliography;
  return [
    searchCrossref(http, title, authors, signal).then(items => items === 'unavailable' ? items : items.flatMap(crossref)),
    searchArxiv(http, title, signal).then(items => items === 'unavailable' ? items : items.map(arxiv)),
    library.searchOpenAlex<OpenWork>(title, signal).then(data => data === 'unavailable' ? data : (data?.results ?? []).flatMap(openalex)),
  ];
}
