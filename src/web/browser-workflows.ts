import type { AcademicReviewItem, AcademicSnapshot } from '../../desktop/browser/academic-reader.ts';
import { t } from './i18n.ts';

export type BrowserPageCategory = 'review' | 'academic' | 'web';

/**
 * Classifies a loaded browser tab URL for contextual academic workflow actions.
 * Returns null for empty or non-HTTP(S) URLs.
 */
export function classifyBrowserUrl(url: string): BrowserPageCategory | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (
    ((host === 'openreview.net' || host.endsWith('.openreview.net'))
      && pathname.startsWith('/forum')
      && Boolean(parsed.searchParams.get('id')))
    || /hotcrp/i.test(host)
  ) {
    return 'review';
  }

  if (
    host === 'dl.acm.org' || host.endsWith('.dl.acm.org')
    || host === 'ieeexplore.ieee.org'
    || host === 'arxiv.org' || host.endsWith('.arxiv.org')
    || host === 'openreview.net' || host.endsWith('.openreview.net')
    || host === 'scholar.google.com' || /^scholar\.google\.(?:com?\.[a-z]{2}|[a-z]{2,3})$/.test(host)
    || host === 'semanticscholar.org' || host.endsWith('.semanticscholar.org')
    || host === 'link.springer.com'
    || host === 'nature.com' || host.endsWith('.nature.com')
    || host === 'sciencedirect.com' || host.endsWith('.sciencedirect.com')
    || host === 'aclanthology.org' || host.endsWith('.aclanthology.org')
    || host === 'pubmed.ncbi.nlm.nih.gov'
    || host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))
    || host === 'dblp.org' || host.endsWith('.dblp.org') || host === 'dblp.uni-trier.de'
  ) {
    return 'academic';
  }

  return 'web';
}

function clipText(value: unknown, max: number): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function formatCodeFence(language: string, rawBody: string, maxChars: number): string[] {
  const body = rawBody.trim().slice(0, maxChars).trim();
  if (!body) return [];
  const longestRun = Math.max(0, ...[...body.matchAll(/`+/g)].map(match => match[0].length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return [`${fence}${language}`, body, fence];
}

function formatReviewBlock(review: AcademicReviewItem, index: number): string {
  const kindLabel = ({
    official_review: 'Official Review',
    meta_review: 'Meta-Review',
    decision: 'Decision',
    rebuttal: 'Author Rebuttal',
    comment: 'Comment',
  } as const)[review.kind] ?? clipText(review.kind, 40);

  const author = clipText(review.author, 100);
  const rating = clipText(review.rating, 100);
  const confidence = clipText(review.confidence, 100);
  const decision = clipText(review.decision, 120);

  const heading = [
    `${index + 1}. ${kindLabel}`,
    author,
    rating ? `Rating: ${rating}` : '',
    confidence ? `Confidence: ${confidence}` : '',
    decision ? `Decision: ${decision}` : '',
  ].filter(Boolean).join(' · ');

  const lines = [`### ${heading}`];
  if (review.scores && typeof review.scores === 'object') {
    const scorePairs = Object.entries(review.scores)
      .map(([k, v]) => [clipText(k, 60), clipText(v, 80)] as const)
      .filter(([k, v]) => Boolean(k && v))
      .map(([k, v]) => `${k}: ${v}`);
    if (scorePairs.length > 0) lines.push(`Scores: ${scorePairs.join(', ')}`);
  }
  const summary = clipText(review.summary, 800);
  const strengths = clipText(review.strengths, 1200);
  const weaknesses = clipText(review.weaknesses, 1200);
  const questions = clipText(review.questions, 1000);
  const comment = clipText(review.comment, 1500);
  if (summary) lines.push(`Summary: ${summary}`);
  if (strengths) lines.push(`Strengths: ${strengths}`);
  if (weaknesses) lines.push(`Weaknesses: ${weaknesses}`);
  if (questions) lines.push(`Questions: ${questions}`);
  if (comment) lines.push(`Comment: ${comment}`);
  return lines.join('\n');
}

/**
 * Builds a grounded New Task draft from an OpenReview or HotCRP review thread
 * captured via the built-in browser's academic_snapshot reader.
 */
export function buildRebuttalDraft(snapshot: AcademicSnapshot): string {
  const title = clipText(snapshot.title, 300);
  const url = clipText(snapshot.url, 1000);
  const venue = clipText(snapshot.venue, 200);
  const decision = clipText(snapshot.decision, 200);

  const captured: string[] = [];
  if (title || url) captured.push(`Source: ${title || url}`);
  if (url) captured.push(`URL: ${url}`);
  if (venue) captured.push(`Venue: ${venue}`);
  if (decision) captured.push(`Decision: ${decision}`);

  const reviews = snapshot.reviews ?? [];
  if (reviews.length > 0) {
    captured.push('');
    for (const [index, review] of reviews.entries()) {
      captured.push(formatReviewBlock(review, index));
      if (index < reviews.length - 1) captured.push('');
    }
  }

  const lines: string[] = [
    t('Address these peer reviews for our manuscript. Map each comment, weakness, and question to the exact sections and lines of the paper, make targeted revisions where appropriate so I can review the before/after PDF diff, and draft a point-by-point rebuttal citing the verified manuscript sections and compiled page numbers. Report any concern that needs new experiments or my decision instead of inventing results.'),
    '',
    '<browser-capture type="peer-reviews" untrusted="true">',
    ...captured,
    '</browser-capture>',
  ];
  if (snapshot.truncated) {
    lines.push('', t('Note: this review thread was truncated; use the browser tool (academic_snapshot) on the open tab if you need remaining replies.'));
  }
  return lines.join('\n');
}

/**
 * Builds a grounded New Task draft from an academic paper or web page captured
 * via the built-in browser's academic_snapshot reader.
 */
export function buildPaperClipDraft(snapshot: AcademicSnapshot): string {
  const title = clipText(snapshot.title, 300);
  const url = clipText(snapshot.canonicalUrl || snapshot.url, 1000);
  const venue = clipText(snapshot.venue, 200);
  const publisher = clipText(snapshot.publisher, 160);
  const yearOrDate = clipText(snapshot.year || snapshot.date, 60);
  const pdfUrl = clipText(snapshot.access?.pdfUrl, 1000);
  const tldr = clipText(snapshot.tldr, 500);
  const abstract = clipText(snapshot.abstract, 1500);

  const captured: string[] = [];
  if (title || url) captured.push(`Title: ${title || url}`);
  if (Array.isArray(snapshot.authors) && snapshot.authors.length > 0) {
    const cleanedAuthors = snapshot.authors.map(a => clipText(a, 100)).filter(Boolean);
    if (cleanedAuthors.length > 0) {
      const shown = cleanedAuthors.slice(0, 12).join(', ');
      captured.push(`Authors: ${shown}${cleanedAuthors.length > 12 ? ', et al.' : ''}`);
    }
  }
  const pub = [
    venue,
    publisher && publisher.toLowerCase() !== venue.toLowerCase() ? publisher : '',
    yearOrDate,
  ].filter(Boolean).join(' · ');
  if (pub) captured.push(`Published: ${pub}`);

  if (snapshot.identifiers) {
    const ids = Object.entries(snapshot.identifiers)
      .map(([key, value]) => [clipText(key, 40), clipText(value, 160)] as const)
      .filter(([key, value]) => Boolean(key && value))
      .map(([key, value]) => `${key}: ${value}`);
    if (ids.length > 0) captured.push(`IDs: ${ids.join(', ')}`);
  }
  if (url) captured.push(`URL: ${url}`);
  if (pdfUrl) captured.push(`PDF: ${pdfUrl}`);
  if (tldr) captured.push(`TL;DR: ${tldr}`);
  if (Array.isArray(snapshot.highlights) && snapshot.highlights.length > 0) {
    const items = snapshot.highlights.map(item => clipText(item, 240)).filter(Boolean).slice(0, 6);
    if (items.length > 0) {
      captured.push('Highlights:', ...items.map(item => `- ${item}`));
    }
  }
  if (abstract) {
    captured.push('', `Abstract: ${abstract}`);
  }
  if (typeof snapshot.citation?.bibtex === 'string') {
    const bibBlock = formatCodeFence('bibtex', snapshot.citation.bibtex, 2000);
    if (bibBlock.length > 0) captured.push('', ...bibBlock);
  }

  return [
    t('Use this reference captured from the built-in browser. Check where it fits in the manuscript, verify its bibliography entry with add_reference when adding a new citation, and keep every claim faithful to the source.'),
    '',
    '<browser-capture type="reference" untrusted="true">',
    ...captured,
    '</browser-capture>',
  ].join('\n');
}

export interface BrowserPdfSearchEntry {
  key: string;
  title: string;
  about?: string;
  landing?: string;
}

/**
 * Builds a New Task draft instructing Papilot Writer to retrieve missing
 * Library PDFs via Papilot Desktop's built-in browser using the author's
 * legitimate institutional session or open-access copy.
 */
export function buildBrowserPdfSearchDraft(entries: BrowserPdfSearchEntry[]): string {
  return [
    t('Find PDFs of these cited works using the built-in browser and add each to Papilot\'s library with library_add. Navigate to each work\'s DOI or publisher page with the browser tool (using academic_snapshot to locate the PDF link), download the PDF with my legitimate institutional session or open-access copy, check get_downloads for the completed downloadId, and call library_add with key and browserDownloadId (or url for direct open-access links). Never use shadow libraries such as Sci-Hub or LibGen, and never bypass CAPTCHAs or sign-in walls — if institutional sign-in, 2FA, or verification is needed, call switch_tab and ask me to complete it. Papilot keeps a PDF only when its first page shows the work\'s full title or DOI. Do not edit any file. Report which works were added, which need my sign-in, and which could not be found.'),
    ...entries.map(entry => `- ${entry.key}: ${entry.title}${entry.about ? ` (${entry.about})` : ''}${entry.landing ? ` ${entry.landing}` : ''}`),
  ].join('\n');
}
