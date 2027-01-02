/** A PDF can break a word between letters with a hyphen or a soft hyphen. */
export const pdfWordBreak = /(?<=\p{L})[-\u2010\u00ad][^\S\n]*\n[^\S\n]*(?=\p{L})/u;

// The library counts Unicode code points, not UTF-16 units.
export const libraryQueryTooLong = (query: string) => Array.from(query).length > 1000;

// Titles and names as they read: TeX's accents as letters, without its
// commands and braces.
const ACCENTS: Record<string, string> = { "'": '\u0301', '`': '\u0300', '^': '\u0302', '"': '\u0308', '~': '\u0303', '=': '\u0304', '.': '\u0307', u: '\u0306', v: '\u030c', H: '\u030b', c: '\u0327', k: '\u0328', r: '\u030a' };
const LETTERS: Record<string, string> = { ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', l: 'ł', L: 'Ł', i: 'ı' };
export const readable = (text: string) => text
  .replace(/\\([`'^"~=.])\s*(?:\{\s*(\\?[A-Za-z])\s*\}|(\\?[A-Za-z]))/g, (_, accent: string, braced?: string, bare?: string) => (braced ?? bare)!.replace('\\', '') + ACCENTS[accent])
  .replace(/\\([uvHckr])(?:\s*\{\s*(\\?[A-Za-z])\s*\}|\s+(\\?[A-Za-z]))/g, (_, accent: string, braced?: string, bare?: string) => (braced ?? bare)!.replace('\\', '') + ACCENTS[accent])
  .replace(/\\(ss|ae|AE|oe|OE|aa|AA|o|O|l|L|i)(?![A-Za-z])\s*/g, (_, letter: string) => LETTERS[letter])
  .replace(/\\((?:La|Bib)?TeX)(?![A-Za-z])/g, '$1').replace(/\\[a-zA-Z]+\s*/g, '').replace(/[{}$]/g, '').replace(/\s+/g, ' ').trim().normalize('NFC');

// Split where the separator is outside braces, as BibTeX does.
function split(text: string, separator: string) {
  const parts = [''];
  let depth = 0;
  text.split(new RegExp('(' + separator + '|[{}])', 'i')).forEach((piece, i) => {
    if (piece === '{') depth++;
    if (piece === '}') depth--;
    if (i % 2 && !depth && piece !== '}') parts.push('');
    else parts[parts.length - 1] += piece;
  });
  return parts.map(part => part.trim()).filter(Boolean);
}
const KINDS: Record<string, string> = { conference: 'inproceedings', inbook: 'incollection', mastersthesis: 'phdthesis', thesis: 'phdthesis',
  report: 'techreport', preprint: 'unpublished', www: 'online', webpage: 'online' };
/** What kind of publication a work is, under one BibTeX name for all its
 * spellings. arXiv exports its papers as @misc, and others cite them as
 * articles in a journal called arXiv: both are preprints. */
export function workKind(type: string, venue?: string | null, arxiv?: string | null) {
  const kind = KINDS[type.toLowerCase()] ?? type.toLowerCase();
  const early = kind === 'misc' ? arxiv : kind === 'article' && /^(arxiv|corr|biorxiv|medrxiv|chemrxiv|ssrn)\b/i.test(venue ?? '');
  return early ? 'unpublished' : kind;
}
export const authorNames = (authors: string) => split(authors, '\\s+and\\s+');
/** The family names in a BibTeX author list. An institution in braces stays
 * whole, and "van der" goes with the name after it. */
export function familyNames(authors: string) {
  return authorNames(authors).map(name => {
    const [last, ...first] = split(name, ',');
    if (first.length) return readable(last);
    const words = split(name, '\\s+'), von = words.findIndex((word, i) => i > 0 && i < words.length - 1 && /^[a-z]/.test(word));
    return readable(words.slice(von > 0 ? von : -1).join(' '));
  });
}
