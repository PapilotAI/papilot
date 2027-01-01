import { bibAuthors, compact, decode, titleScore } from '../../engine/src/core/verify.ts';
import type { ReviewSnapshot } from './ai-review.ts';

type Line = ReviewSnapshot['lines'][number];
const height = ({ rect }: Line) => rect[3] - rect[1];
const center = ({ rect }: Line) => (rect[0] + rect[2]) / 2;
const cover = /(?:\bJSTOR\b|HAL Id:|HAL open science|ResearchGate|institutional repository|repository cover|cover (?:page|sheet)|this paper is included in the proceedings|this (?:is (?:the |an? )?)?author[’']?s (?:accepted )?manuscript|downloaded from .{0,80}repository)/i;
export const isCover = (lines: Line[]) => !lines.length || cover.test(lines.map(l => l.text).join(' '));
const body = /^(?:(?:[1I]\.?\s+)?(?:abstract|introduction|keywords|summary|references)\b|contents$|摘\s*要|关键词|引言)/i;
const structuredStart = /^(?:background|importance|objectives?|purpose)\s*[.:](?:\s|$)/i;
const banner = /^(?:journal\b|(?:international |the )?journal of\b|proceedings of\b|published (?:as|by|online)|accepted (?:at|conference)|(?:the )?\S+ series on\b|open access\b|arxiv\b|doi\b|issn\b|volume\b|vol\.|page\b|running (?:title|head)|copyright\b|submitted\b|received\b|preprint\b|(?:research |original |review )?article$|editorial$|essay$|chapter$|technical report$|untitled\b|microsoft (?:word|powerpoint)|title$|author[s(]|\d{4}\b)/i;
const noise = /(?:@|https?:|www\.|\.pdf\b|\.docx?\b|[\\\/]\w+[\\\/]|�|©|\b(?:university|department of|school of|institute of|all rights reserved|journal homepage|contents lists available)\b|大学|研究所|学院|学报$)/i;
const footnotes = /[\s*∗†‡§✩⋆⁎⁑¹²³⁰⁴-⁹]+$/u;
const clean = (text: string) => text.replace(footnotes, '').normalize('NFKC').replace(/\u00ad/g, '')
  .replace(/\s+/g, ' ').replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '').trim();
const join = (a: string, b: string) => /[-‐]$/.test(a) && (/^\p{Ll}/u.test(b) || a === a.toUpperCase()) ? a.slice(0, -1) + b : a + ' ' + b;
const usable = (text: string) => !banner.test(text) && !body.test(text) && !noise.test(text)
  && !/grants? permission|rights reserved|editors$|(?:\d,){2}|^\d+\(|[.?!]\s+\p{Lu}\p{Ll}{2,}\s/iu.test(text)
  && !/^[,.;:()\d\s-]+$/.test(text) && !/\b(?:19|20)\d\d[,;]\s*(?:vol|pp|pages)\b/i.test(text);
const plausible = (text: string) => usable(text) && compact(text).length >= 4
  && (/\p{Script=Han}/u.test(text) || /\p{L}.*\s+.*\p{L}/u.test(text) || /^[A-Z]{4,}$/.test(text));

export const derivative = (text: string) => /^(?:book review\b|review of\b|review\s*[:—-]|errat(?:a|um)\b|corrigendum\b|(?:author |publisher )?correction\b|comment on\b|supplement(?:ary|al)?\b|supporting information\b|appendix\b)|[:—-]\s*(?:appendix|supplement(?:ary|al)?(?: material)?)$/i.test(text.trim());

interface Heading { title: string; byline: string; score: number }

function headings(lines: Line[], hints: string[], summary?: Line): Heading[] {
  // PDF reading order can put the footer first and the title after the columns.
  const rows = lines.filter(l => (height(l) < .13 || l.rect[2] - l.rect[0] > .25) && l.rect[1] < .8)
    .sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
  // Even an incomplete abstract must be excluded from both title searches
  // and author evidence. A leading "Purpose: ..." can itself be the title.
  const heading = rows.find(l => height(l) >= .012 && plausible(clean(l.text)));
  const start = rows.find(l => l === summary || body.test(l.text) || (l !== heading && structuredStart.test(l.text)));
  const front = rows.filter(l => !start || l.rect[1] < start.rect[1]);
  const result: Heading[] = [];
  const continuation = new Set<Line>();
  for (let i = 0; i < front.length; i++) {
    const first = front[i], top = first.rect[1], size = height(first);
    if (continuation.has(first) || top > .5 || (top < .045 && size < .021)) continue;
    let title = clean(first.text.replace(/\s+(?:doi\s*:|https?:\/\/doi\.org\/|arxiv:).*/i, ''));
    if (/^chapter$/i.test(front[i - 1]?.text)) title = title.replace(/^\d+\s+/, '');
    const hint = hints.find(h => compact(h).startsWith(compact(title)));
    if (!usable(title) || !title || size < .012 || (!hint && /^\p{Ll}{3,}\s/u.test(title))) continue;
    if (/journal homepage/i.test(front[i + 1]?.text)) continue;
    if (front.some(l => l !== first && height(l) > size * .75 && Math.abs(l.rect[1] - top) < size * .45 && !noise.test(l.text))) continue;
    let last = first;
    const column = front.slice(i + 1).filter(l => l.rect[2] > first.rect[0] && l.rect[0] < first.rect[2]);
    for (const next of column) {
      const gap = next.rect[1] - last.rect[3], ratio = height(next) / height(last);
      // A subtitle may be set much smaller. A document title can confirm
      // the line break, but never supplies words absent from the page.
      const continued = join(title, clean(next.text));
      const confirmed = hint && gap < size && compact(hint).startsWith(compact(continued));
      const aligned = Math.abs(last.rect[0] - next.rect[0]) <= .055 || Math.abs(center(last) - center(next)) <= .065;
      if (!confirmed && (!aligned || gap < -height(last) * .4 || gap > height(last) * .55 ||
        ratio < (/:$/.test(title) ? .68 : .86) || ratio > 1.3 || !usable(next.text))) break;
      title = continued;
      last = next;
      continuation.add(next);
    }
    const end = front.indexOf(last, i);
    title = clean(title);
    if (!plausible(title)) continue;
    const confirmed = hint && compact(hint) === compact(title);
    // Restrict author evidence to the byline. The introduction and references
    // often mention the authors of a different paper with a similar title.
    const names = size > .1 ? front.slice(0, i) : front.slice(end + 1);
    const byline = names.filter(l => l.rect[1] < last.rect[3] + .25 && !/@|https?:|www\./i.test(l.text))
      .map(l => l.text).join('\n');
    const score = size * 1000 + Math.min(8, compact(title).length / 5) + (confirmed ? 12 : 0)
      + (last !== first ? 3 : 0) - (top < .07 ? 6 : 0) - top * 15 - (/[.。]$/.test(title) ? 5 : 0); // a sentence
    if (!confirmed && result.some(h => h.score >= score && h.byline.includes(first.text))) continue;
    result.push({ title, byline, score });
  }
  return result.sort((a, b) => b.score - a.score);
}

const abstractStart = /^(?:abstract|a b s t r a c t|摘\s*要)(?:$|\s*[.:：—–-]+\s*|\s+)/i;
const findings = /[.!?]\s+(?:(?:principal|main|key)\s+)?(?:results|findings)[.:]\s+/i;
const conclusion = /[.!?]\s+(?:conclusions?(?: and (?:relevance|significance))?|significance|interpretation)[.:]\s+/i;
const abstractEnd = /^(?:[1I]\.?\s*introduction\b|introduction(?:$|\s*[:.：])|(?:1\.?\s*)?引言|key\s?words?\b|index terms\b|ccs concepts\b|categories and subject\b|general terms\b|acm (?:classification|reference)\b|jel (?:classification|codes?)\b|citation:|关键词)/i;

/** The abstract as the page prints it, if its start and end are clear. */
function abstractOf(lines: Line[]) {
  const text = lines.map(l => l.text).join(' ').normalize('NFKC');
  // Whether a hyphen at the end of a line belongs to the word shows
  // where the page has that word in the middle of a line.
  const add = (before: string, next: string) => {
    if (/\p{Script=Han}[，、；：。]?$/u.test(before) && /^\p{Script=Han}/u.test(next)) return before + next;
    const [, start] = /([\p{L}\d]+)[-‐]$/u.exec(before) ?? [], end = /^[\p{L}\d]+/u.exec(next)?.[0];
    if (!start || !end) return before + ' ' + next;
    const whole = !text.includes(start + '-' + end) && (text.includes(start + end) || /^\p{Ll}/u.test(end));
    return (whole ? before.slice(0, -1) : before) + next;
  };
  const labelled = lines.some(l => abstractStart.test(l.text));
  const bodyAt = lines.findIndex(l => body.test(l.text));
  for (const [at, first] of lines.entries()) {
    const structured = !labelled && (bodyAt < 0 || at < bodyAt) && structuredStart.test(first.text);
    if (!structured && !abstractStart.test(first.text)) continue;
    let found = first.text.normalize('NFKC').replace(abstractStart, ''), last = first, left = found ? first.rect[0] : NaN;
    let clear = true, ended = false;
    for (const next of lines.slice(at + 1)) {
      const size = height(next), gap = next.rect[1] - last.rect[3];
      if (next.page !== first.page) break;
      if (abstractEnd.test(next.text)) { ended = true; break; }
      if (found ? gap > size * 1.3 : gap > size * 4) break;
      const row = Math.abs(next.rect[1] - last.rect[1]) < size * .5 && next.rect[0] > last.rect[0];
      if (!row && (gap < -size * .6 || Math.abs(next.rect[0] - left) > .06)) { clear = false; break; }
      if (!found) left = next.rect[0];
      found = found ? add(found, next.text.normalize('NFKC')) : next.text.normalize('NFKC');
      last = next;
    }
    found = found.replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
    if (!clear || found.length < (/\p{Script=Han}/u.test(found) ? 60 : 200) || found.length > 4000 || !/[.!?。)”]$/.test(found) || found.includes('�')) continue;
    // A background paragraph alone could be the body of the paper. Without
    // an Abstract heading require ordered section labels and a visible end.
    if (structured) {
      const results = found.search(findings);
      if (!ended || results < 0 || found.search(conclusion) <= results) continue;
    }
    return { start: first, text: found };
  }
}

export function frontMatter(snapshot: ReviewSnapshot, info: string) {
  const hints = [...info.matchAll(/^Title: (.+)$/gmi)].map(m => clean(m[1]));
  for (const [, xml] of info.matchAll(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/gi)) {
    const value = /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(xml)?.[1] ?? xml;
    try { hints.push(clean(decode(value.replace(/<[^>]*>/g, '')))); } catch { /* malformed entity */ }
  }
  const pages: Line[][] = [];
  for (let page = 0; page < 3; page++) {
    const lines = snapshot.lines.filter(line => line.page === page);
    pages.push(lines);
    if (!isCover(lines)) break;
  }
  const lines = pages.flat(), text = lines.map(l => l.text).join('\n');
  const stamp = lines.find(l => /^arxiv:\s*/i.test(l.text) && (height(l) > .12 || /\bv?\d+\s+\[|v\d+\b/i.test(l.text)));
  const summary = abstractOf(pages.at(-1)!);
  const ranked = pages.reverse().flatMap(page => headings(page, hints.filter(plausible), summary?.start));
  const best = ranked[0];
  const excluded = /^(?:.*\b(?:tax |sample )?invoice\b|lecture\s+\d+)\s*$/im.test(text) ||
    lines.some(l => /^lecture\s+\d+\s*[-:]/i.test(l.text)) || lines.some(l => l.rect[1] < .35 && derivative(l.text));
  // A title-like line below the byline is much more likely to be an
  // affiliation, a section heading or prose than a second title.
  const candidates = ranked.filter(h => h.score >= best.score - 4);
  // Bilingual papers sometimes put a second title and byline between the
  // Chinese keywords and the English abstract.
  if (best && /\p{Script=Han}/u.test(best.title)) {
    const keywords = lines.find(l => /^关键词/.test(l.text));
    if (keywords) {
      const other = headings(lines.filter(l => l.page === keywords.page && l.rect[1] > keywords.rect[1]), hints)[0];
      if (other && /^[A-Z]/.test(other.title) && other.byline) candidates.push(other);
    }
  }
  const titles = [...new Set(candidates.filter(h => h.byline).map(h => h.title))];
  const printed = /^(?:invoice|lecture\s+\d+)/im.test(text) ? undefined : best?.title;
  const author = /^(\p{Lu}[\p{L}.-]+(?: \p{Lu}\.)? \p{Lu}[\p{L}-]+)(?=[\d*∗†‡,]|$)/u.exec(best?.byline.split('\n')[0] ?? '')?.[1];
  return { text, stamp: stamp?.text, printed, titles, excluded, author, abstract: excluded ? undefined : summary?.text,
    confirms(title: string, authors?: string[], minimum = .9) {
      if (excluded || derivative(title)) return false;
      const main = title.replace(/\s*\((?:with )?(?:discussion|comments|rejoinder)\b[^)]*\)$/i, '');
      return candidates.some(h => titleScore(h.title, main) >= minimum && (!authors || hasAuthor(h.byline, authors)));
    } };
}

function hasAuthor(text: string, authors: string[]) {
  const words = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}]+/u);
  const names = bibAuthors(authors.join(' and '));
  return names.families.some((name, i) => {
    if (!name) return false;
    if (words.includes(name)) return true;
    // A PDF may run names together or append lowercase affiliation markers.
    const full = compact(names.names[i]);
    return /\p{Script=Han}/u.test(full) ? compact(text).includes(full) :
      text.split(/[,;∗*†‡\n]/).some(part => compact(part) === full ||
        (authors.length > 1 && /[a-z]$/.test(part.trim()) && compact(part).slice(0, -1) === full));
  });
}
