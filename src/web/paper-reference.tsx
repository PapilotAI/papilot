import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Definition, Image, Link, Root, Parent, PhrasingContent } from 'mdast';
import { decodeString } from 'micromark-util-decode-string';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { MENTION_FILE, type GitFile, type RepositoryFiles, type SourceCompletionContext, type Task, type TimelineItem } from '../shared.ts';
import type { ConversationApi } from './conversation.tsx';
import { Icon } from './icons.tsx';
import { t, useLanguage } from './i18n.ts';
import { copyText } from './owner-window.ts';

// Source APIs and review events use zero-based, half-open line ranges.
export interface PaperTarget { file: string; lines: [number, number] }
export const PaperNavigation = createContext<{
  roots: string[];
  jump: (target: PaperTarget, source: boolean) => void;
} | null>(null);

// A column completes a location, but navigation selects the containing line.
const lineLocation = /(?::|#L)(\d+)(?:[-–]L?(\d+)|(?::|C(?<=#L\d+C))(\d+))?/i;
const suffix = new RegExp(lineLocation.source + '$', 'i');
const slash = (value: string) => value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1');

function decodedHref(href: string) {
  try { return decodeURIComponent(href); } catch { return null; }
}

export function paperReference(raw: string, roots: string[], literal = false): PaperTarget | null {
  const value = literal ? raw : decodedHref(raw);
  if (value === null) return null;
  let file = slash(value);
  // A dot authority denotes a workspace-relative URL. Windows chat also
  // uses two dots here. Never remove parent segments from the path itself.
  const relative = /^file:\/\/(\.{1,2})\//i.exec(file);
  if (relative && (relative[1] === '.' || roots.some(root => windowsRoot.test(root)))) file = file.slice(relative[0].length);
  else if (/^file:/i.test(file)) {
    if (!/^file:\/\/(?:localhost)?\//i.test(file)) return null;
    file = slash(file.replace(/^file:\/\/(?:localhost)?/i, ''));
  }
  const range = suffix.exec(file);
  const first = Number(range?.[1] ?? 1), last = Number(range?.[2] ?? first);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) return null;
  if (range) file = file.slice(0, range.index);
  if (/^\/\/|[\x00-\x1f?#]|(?:^|\/)\.\.(?:\/|$)/.test(file)) return null;
  if (/^(?:[a-z]:)?\//i.test(file)) {
    const windows = /^[a-z]:/i.test(file);
    const normalize = (path: string) => windows ? path.toLowerCase() : path;
    const root = roots.filter(Boolean).map(path => slash(path).replace(/\/+$/, '') + '/')
      .sort((a, b) => b.length - a.length).find(path => normalize(file).startsWith(normalize(path)));
    if (!root) return null;
    file = file.slice(root.length);
  }
  file = file.replace(/^(?:\.\/)+/, '');
  if (!file || /:|^\/|\/$|(?:^|\/)\.git(?:\/|$)/i.test(file)) return null;
  return { file, lines: [first - 1, last] };
}

// Preserve Markdown structure. Never add links inside existing links, fenced code, HTML or math.
// Start at a prose boundary, never at an unsupported character inside a
// path. Only file URLs and drive prefixes can restart directly after CJK.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const proseBreak = /[\s，。！？；：、,;]/u;
const referenceStart = new RegExp(String.raw`(?<=(?:^|${proseBreak.source})[\p{Ps}\p{Pi}"']?|[（【「『“‘])`, 'u');
const segmentChar = /[\p{L}\p{M}\p{N}%_.+=~&$^-]/u;
const fileExtension = /\.(?:tex|ltx|typ|md|markdown|mdx|rmd|qmd|bib|sty|cls|py|csv|txt|ya?ml|json)/i;
const fileLocation = new RegExp(fileExtension.source + lineLocation.source, 'i');
const codeLocation = new RegExp(fileLocation.source + '$', 'i');
const codeSpan = /`+([^`\n]+)`+/g;
const relativeLocation = (segment: string) => String.raw`(?:${segment}+[\\/])*${segment}+` + fileLocation.source;
const referenceEnd = String.raw`(?=${cjk.source}|(?![\p{L}\p{N}_:/-]))`;
const driveSegment = /[\p{L}\p{M}\p{N}%_.+=~&$^\[\]*-]+/u;
const driveLocation = String.raw`[a-z]:[\\/](?:${driveSegment.source}[\\/])*${driveSegment.source}${fileLocation.source}${referenceEnd}`;
const rawDrive = new RegExp(String.raw`(?<![a-z0-9_])[a-z]:[\\/][^\s"<>:]*?` +
  fileExtension.source + '(?:' + lineLocation.source + ')?' + referenceEnd, 'giu');
const afterLocation = String.raw`(?=${cjk.source})(?<=${fileLocation.source})`;
// In the source, a character reference can end immediately before a
// separator. Its semicolon belongs to the segment until CommonMark decodes it.
const rawSegment = '(?:' + segmentChar.source + '|&#?[a-z0-9]+;)';
const urlStart = String.raw`(?<![a-z0-9+.-])file:\/\/`;
const relativeUrlStart = urlStart + String.raw`\.{1,2}\/`;
const rawWindows = new RegExp(rawDrive.source + '|(?:' + referenceStart.source + '|' + afterLocation + '|' + relativeUrlStart + ')' +
  relativeLocation(rawSegment) + referenceEnd, 'giu');

// Decode the entire location together. A second escaped colon or dash
// belongs to the column or range and must never become a path separator.
const rawDelimiter = /(?:\\?[:#-]|–|&#?[a-z0-9]+;)/;
const rawLocation = new RegExp('(?<=' + fileExtension.source + ')' + rawDelimiter.source +
  'L?\\d+(?:(?:C|' + rawDelimiter.source + ')L?\\d+)?', 'gi');
function decodeMarkers(source: string) {
  return source.replace(rawLocation, raw => {
    const location = decodeString(raw);
    return suffix.exec(location)?.index === 0 ? location : raw;
  });
}

// Decode entities between escapes. Keep a single Windows separator for
// both \_ and \\_, without turning an escaped ampersand into an entity.
function windowsPath(raw: string) {
  return raw.split(/(\\[!-/:-@[-`{-~])/).map((part, i) =>
    i % 2 ? part.replace('\\\\', '\\') : decodeString(part)).join('');
}

// CommonMark consumes separators such as \_ in both text and destinations.
// Decode the gaps between source matches in place. Searching the decoded
// text by filename could pick an identical suffix inside an earlier URL.
function restorePaths(value: string, source: string, windows: boolean) {
  if (!source.includes('\\')) return value;
  const lines = decodeMarkers(source).split('\n');
  return value.split('\n').map((line, i) => {
    const raw = lines[i];
    if (!raw?.includes('\\')) return line;
    // Continuation lines can still include blockquote or list indentation.
    const skip = decodeString(raw).length - line.length;
    const content = raw.slice(skip);
    if (skip < 0 || decodeString(content) !== line) return line;
    let from = 0, restored = '';
    for (const match of content.matchAll(windows ? rawWindows : rawDrive)) {
      restored += decodeString(content.slice(from, match.index)) + windowsPath(match[0]);
      from = match.index + match[0].length;
    }
    return restored + decodeString(content.slice(from));
  }).join('\n');
}

// Images have no child positions. Skip escapes and matched code spans
// while counting brackets so an inner link cannot supply the destination.
function afterLabel(spelling: string) {
  let depth = 0;
  for (const match of spelling.matchAll(/\\.|(`+)(?!`)(?:[\s\S]*?(?<!`)\1(?!`))?|[\[\]]/g)) {
    if (match[0] === '[') depth++;
    if (match[0] === ']' && --depth === 0) return spelling.slice(match.index + 1);
  }
  return '';
}
// CommonMark has already parsed the destination. Recover only its source
// spelling, excluding the label and title, even for <paths with spaces>.
function restoreDestination(node: Link | Image | Definition, source: string, windows: boolean) {
  if (!node.position || (!fileScheme.test(node.url) && /^[a-z][a-z\d+.-]*:\/\//i.test(node.url))) return node.url;
  if (!windows && !/^[a-z]:/i.test(node.url)) return node.url;
  const spelling = source.slice(node.position.start.offset, node.position.end.offset);
  const destination = node.type === 'definition'
    ? spelling.replace(/^\[(?:\\.|[^\]\\])*\]:/, '')
    : afterLabel(spelling).slice(1, -1);
  const tail = destination.replace(/^[ \t]*(?:\r?\n[ \t>]*)?/, '');
  const raw = /^<([^>]+)>/.exec(tail)?.[1] ?? /^\S+/.exec(tail)?.[0];
  return raw?.includes('\\') && decodeString(raw) === node.url ? windowsPath(decodeMarkers(raw)) : node.url;
}
// Resolve forward references and nested definitions using CommonMark's
// first-definition rule. Unused definitions need no filesystem lookup.
function indexDefinitions(parent: Parent, definitions = new Map<string, Definition>()) {
  for (const node of parent.children) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if ('children' in node) indexDefinitions(node, definitions);
  }
  return definitions;
}
// A file URL can follow e.g. "path=" even where a bare path cannot start.
// Stop at the first complete location. Until then commas and semicolons
// belong to the path, even if it continues in another Markdown node.
// Apostrophes belong to the path. The location itself ends a quoted URL
// before its closing quote. Sentence punctuation may introduce a new URL.
// The end of a Markdown node is not the end of the URL. Remember a
// possible sentence break until we see what follows the formatting.
const nextUrl = cjk.source + '*file://';
const urlChar = new RegExp(String.raw`(?:[^\s"<>。！？；]|[。！？；](?!${nextUrl}))`, 'iu');
const startsUrl = new RegExp('^' + nextUrl, 'iu');
const sentenceTail = new RegExp('[。！？；]' + cjk.source + '*$', 'u');
const onlyCjk = new RegExp('^' + cjk.source + '*$', 'u');
const urlPath = String.raw`(?:localhost|\.{1,2})?\/${urlChar.source}*?${fileLocation.source}${referenceEnd}`;
const fileUrl = urlStart + String.raw`(?:${urlPath}|(?<unresolved>${urlChar.source}*))`;
const pathBreak = new RegExp(fileUrl + '|' + proseBreak.source + '|' + fileLocation.source + referenceEnd, 'giu');
const inline = new RegExp(
  fileUrl + '|' + String.raw`(?:${referenceStart.source}|(?=[a-z]:[\\/])(?<=${cjk.source}))` +
  String.raw`(?:${driveLocation}|\/?${relativeLocation(segmentChar.source)}${referenceEnd})`, 'iu',
);
const absolutePrefix = /^(?:file:\/\/|[a-z]:[\\/]|[\\/])/i;
const leadingCjk = new RegExp('^' + cjk.source + '+', 'u');
const cuePrefix = /^[请請]?[参參详詳]?[见見](?=[\p{L}\p{N}]|\.{0,2}[\\/])/u;
const prosePrefix = /^(?:[已请請]?(?:修改|更新|查看|[阅閱][读讀])了?|ここ|수정)/u;
// The scanner has already validated the characters. Exclude a bare
// extension (引言.tex) and never drop a leading directory separator.
const hasFilename = (path: string) => !/^[\\/]/.test(path) && path.lastIndexOf('.') > 0;
const designator = /^(?:[A-Z]\d*|\d+)\./;

// Index paths once per chat. Walking backwards finds the longest matching
// suffix without retrying the whole filename at each CJK character.
const windowsRoot = /^(?:[a-z]:|\\\\)/i;
interface PathNode { next?: Map<string, PathNode>; files?: string[] }
function indexPaths(files: readonly string[], windows: boolean) {
  const root: PathNode = {};
  for (const file of files) {
    const path = slash(file);
    let node = root;
    for (let i = path.length - 1; i >= 0; i--) {
      const next = node.next ??= new Map();
      const key = windows ? path[i].toLowerCase() : path[i];
      if (!next.has(key)) next.set(key, {});
      node = next.get(key)!;
    }
    (node.files ??= []).push(path);
  }
  // Prefer the longest suffix, then an exact spelling among case variants.
  // Without a prose prefix only the entire path can match.
  function find(path: string, prefixLength = 0) {
    let node: PathNode | undefined = root, start: number | undefined, matches: string[] | undefined;
    for (let i = path.length - 1; i >= 0; i--) {
      node = node.next?.get(windows ? path[i].toLowerCase() : path[i]);
      if (!node) break;
      if (node.files && i <= prefixLength) { start = i; matches = node.files; }
    }
    if (matches && start !== undefined) {
      const original = path.slice(start);
      return { start, file: matches.includes(original) ? original : matches[0] };
    }
  }
  return { find, windows };
}

// A truncated listing is authoritative for CJK suffixes only once every
// candidate in the current messages has been checked.
type FileCoverage = boolean | 'confirmed' | undefined;
function bareReference(value: string, files: ReturnType<typeof indexPaths>, roots: string[], coverage: FileCoverage, afterRange: boolean) {
  const prefix = leadingCjk.exec(value)?.[0];
  if (!prefix) return value;
  // Only prose in the first segment can be skipped. Never turn a relative
  // directory into an absolute path by matching just its basename.
  const path = slash(value.replace(suffix, ''));
  const covered = coverage === true && MENTION_FILE.test(path);
  const match = files.find(path, prefix.length), start = match?.start;
  const matched = () => files.windows && match
    ? match.file + value.slice(path.length)
    : value.slice(start);
  const rest = value.slice(prefix.length);
  const cue = cuePrefix.exec(value)?.[0];
  const prose = prosePrefix.exec(prefix)?.[0];
  // The backward walk prefers 附录A.tex over A.tex. Only trust a shorter
  // suffix once the listing or exact checks cover the longer candidates.
  if (start === 0) return matched();
  if (rest.startsWith('/') && (cue || prose) === prefix) return rest;
  if (start !== undefined && (covered || coverage === 'confirmed')) {
    return matched();
  }
  if (cue) return start === cue.length ? matched() : value.slice(cue.length);
  if (/^\.{1,2}[\\/]/.test(rest)) return rest;

  // Explicit prose can also introduce a known CJK name or a POSIX path.
  // Keep the slash for the workspace scope check, even for external files.
  if (prose && start === prose.length && start < prefix.length) return matched();
  const boundary = covered || prose === prefix || (afterRange && /^[和与與及或]$/.test(prefix));
  if (rest.startsWith('/')) {
    // Once a listing arrives, require an exact match for a directory.
    // Omitted paths in a partial listing are checked separately on disk.
    return coverage !== undefined || boundary || paperReference(rest, roots, true) ? rest : value;
  }
  // A standalone designator (附录A.tex) needs a confirmed match.
  if (!afterRange && designator.test(rest)) return value;
  return boundary && hasFilename(rest) ? rest : value;
}

// File URLs already carry URL escapes. Encode only literal filenames so
// a percent sign survives the Markdown href round trip.
const fileScheme = /^file:\/\//i;
const referenceUrl = (value: string) => fileScheme.test(value) ? value : encodeURI(value);

// Formatting never ends a path. Skip a continued token up to its first
// separator or completed location. Only the final token can reach a sibling.
type Continuation = false | 'path' | 'url' | 'urlSentence' | 'linkedSentence';
const continuingUrl = (state: Continuation) => state !== false && state !== 'path';
function pathBoundaries(value: string, inPath: Continuation) {
  // A separately linked sentence mark can introduce a complete reference.
  // A comma or more path text after it still belongs to the unfinished URL.
  if (inPath === 'linkedSentence') inPath = inline.exec(value)?.index === 0 ? false : 'urlSentence';
  if (inPath === 'urlSentence' && startsUrl.test(value)) inPath = false;
  let start = inPath ? undefined : 0, tail = 0, inUrl = continuingUrl(inPath);
  for (const match of value.matchAll(pathBreak)) {
    if (match.groups?.unresolved !== undefined) {
      inUrl = true;
      continue;
    }
    if (inUrl && /^[,;，：、]$/.test(match[0])) continue;
    if (inUrl && /^[。！？；]$/.test(match[0]) && !startsUrl.test(value.slice(match.index + 1))) continue;
    inUrl = false;
    tail = match.index + match[0].length;
    start ??= tail;
  }
  const path = start === undefined || /[\\/]|(?<![a-z0-9_.])[a-z]:/i.test(value.slice(tail));
  const sentence = inUrl && (sentenceTail.test(value) || (inPath === 'urlSentence' && onlyCjk.test(value)));
  const continues: Continuation = sentence ? 'urlSentence' : inUrl ? 'url' : path ? 'path' : false;
  return { start, continues };
}

interface ReferenceCandidates { files: Set<string>; prose(value: string): void }
export function remarkPaperReferences(files: readonly string[] = [], roots: string[] = [], coverage?: FileCoverage, candidates?: ReferenceCandidates) {
  const paths = indexPaths(files, roots.some(root => windowsRoot.test(root)));
  // Resolve scope before looking up spelling. In particular, a matching
  // basename must never turn an external URL into a local reference.
  function indexedUrl(url: string, requireKnown = false) {
    if (!paths.windows && !requireKnown) return url;
    const raw = decodedHref(url);
    const target = raw !== null && paperReference(raw, roots, true);
    if (!target) return requireKnown && !absolutePrefix.test(raw ?? url) ? '' : url;
    if (candidates && utf8.encode(target.file.split('/', 1)[0]).length <= maxComponentBytes) candidates.files.add(target.file);
    const match = paths.find(target.file);
    if (!match) return requireKnown ? '' : url;
    return match.file === target.file ? url : encodeURI(match.file + (suffix.exec(raw)?.[0] ?? ''));
  }
  function walk(parent: Parent, source: string, definition: (id: string) => Definition | undefined, inPath: Continuation = false, inLink = false): Continuation {
    for (let i = 0; i < parent.children.length; i++) {
      const node = parent.children[i];
      if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
        inPath = walk(node, source, definition, inPath, inLink);
        continue;
      }
      if (node.type === 'link' || node.type === 'linkReference') {
        // Only a resolved reference ends a path. Process ordinary labels
        // like formatted text, without creating nested links.
        let reference = false;
        const destination = node.type === 'link' ? node : definition(node.identifier);
        if (destination && MENTION_FILE.test((decodedHref(destination.url) ?? '').replace(suffix, ''))) {
          destination.url = indexedUrl(restoreDestination(destination, source, paths.windows));
          reference = !!paperReference(destination.url, roots);
        }
        inPath = reference ? false : walk(node, source, definition, inPath, true);
        const [label] = node.children;
        if (inPath === 'urlSentence' && node.children.length === 1 && label.type === 'text' && /^[。！？；]$/.test(label.value)) {
          inPath = 'linkedSentence';
        }
        continue;
      }
      if (node.type === 'image' || node.type === 'imageReference') {
        // A source location written with image syntax can use its alt text
        // as a link. Never load the image or add controls inside a link.
        const destination = node.type === 'image' ? node : definition(node.identifier);
        if (!inLink && destination && codeLocation.test(destination.url)) {
          const url = indexedUrl(restoreDestination(destination, source, paths.windows));
          if (paperReference(url, roots)) {
            parent.children[i] = { type: 'link', url, children: [{ type: 'text', value: node.alt || url }] };
            inPath = false;
            continue;
          }
        }
        inPath = pathBoundaries(node.alt ?? '', inPath).continues;
        continue;
      }
      if (node.type !== 'text' && node.type !== 'inlineCode') {
        // Math can also split a path. Each block starts with independent state.
        inPath = node.type === 'inlineMath' && pathBoundaries(node.value, inPath).continues;
        if ('children' in node) walk(node, source, definition, false, inLink);
        continue;
      }
      if (node.type === 'text' && node.position && fileExtension.test(node.value)) {
        const raw = source.slice(node.position.start.offset, node.position.end.offset);
        node.value = restorePaths(node.value, raw, paths.windows);
      }
      // Spaces inside a code span belong to the path, including when
      // the last word alone has no slash to carry through to the next node.
      if (node.type === 'inlineCode' && !codeLocation.test(node.value) &&
          (absolutePrefix.test(node.value) || (continuingUrl(inPath) && /\s/.test(node.value)))) {
        const url = continuingUrl(inPath) || fileScheme.test(node.value);
        inPath = !url ? 'path' : sentenceTail.test(node.value) ? 'urlSentence' : 'url';
        continue;
      }
      const { start, continues } = pathBoundaries(node.value, inPath);
      inPath = continues;
      if (inLink || start === undefined || start === node.value.length || !fileLocation.test(node.value)) continue;
      if (node.type === 'inlineCode' && node.value.includes(' ')) {
        const value = node.value;
        if (start !== 0 || !codeLocation.test(value)) continue;
        // A relative span like "see main.tex:7" is prose unless the entire
        // name exists. Absolute paths still go through the normal scope check.
        const url = indexedUrl(referenceUrl(value), true);
        if (!url) continue;
        parent.children.splice(i, 1, { type: 'link', url, children: [node] });
        continue;
      }
      const parts: PhrasingContent[] = [];
      let from = start;
      // A completed range is itself a boundary, as in main.tex:3和refs.bib:4.
      for (;;) {
        const match = inline.exec(node.value.slice(from));
        if (!match) break;
        const end = from + match.index + match[0].length;
        if (match.groups?.unresolved !== undefined) {
          if (node.type === 'inlineCode') break;
          parts.push({ type: 'text', value: node.value.slice(from, end) });
          from = end;
          continue;
        }
        if (node.type === 'text') candidates?.prose(match[0]);
        const value = node.type === 'text' ? bareReference(match[0], paths, roots, coverage, from > start && match.index === 0) : match[0];
        if (node.type === 'inlineCode' && node.value !== value) break;
        if (end - value.length > from) parts.push({ type: 'text', value: node.value.slice(from, end - value.length) });
        parts.push({ type: 'link', url: indexedUrl(referenceUrl(value)), children: [{ type: node.type, value }] });
        from = end;
      }
      if (!parts.length) continue;
      if (start) parts.unshift({ type: 'text', value: node.value.slice(0, start) });
      if (from < node.value.length) parts.push({ type: 'text', value: node.value.slice(from) });
      parent.children.splice(i, 1, ...parts);
      i += parts.length - 1;
    }
    return inPath;
  }
  return (root: Root, file?: { toString(): string }) => {
    let definitions: Map<string, Definition> | undefined;
    walk(root, file?.toString() ?? '', id => (definitions ??= indexDefinitions(root)).get(id));
  };
}

// Navigation callbacks change on every render. Keep parsing independent of
// them and share the same index across all messages until the paths change.
export const PaperReferencePlugin = createContext(() => remarkPaperReferences());
// Single tildes are literal filename characters. Use the same syntax for
// truncated-listing lookups and the rendered chat.
export const chatGfm: [typeof remarkGfm, { singleTilde: false }] = [remarkGfm, { singleTilde: false }];
const chatParser = unified().use(remarkParse).use(...chatGfm);

// Bare references require a line. Explicit links and definitions can
// open at the first line, so Windows also needs their filename spelling.
const markdownDestination = /(?:\]\(|\]:)(?!\s*<?(?:https?:\/\/|mailto:|#))|<file:\/\//i;
function hasReferences(text: string, windows: boolean) {
  return fileLocation.test(text) || (/[\\&]/.test(text) && fileLocation.test(decodeString(text))) ||
    (windows && markdownDestination.test(text) && /\.|%2e/i.test(text));
}
export function needsPaperFiles(text: string, windows = false) {
  if (!hasReferences(text, windows)) return false;
  if (windows || cjk.test(text)) return true;
  for (const [, code] of text.matchAll(codeSpan)) if (code.includes(' ') && codeLocation.test(code)) return true;
  return false;
}

const utf8 = new TextEncoder();
const maxComponentBytes = 255;
const referenceBatchSize = 64;

export function referenceCandidates(items: Pick<TimelineItem, 'text'>[], listed: string[], roots: string[]) {
  // Only a partial Windows listing needs ordinary paths too. Use the same
  // Markdown and workspace scope checks as rendering, including definitions.
  const windows = roots.some(root => windowsRoot.test(root));
  const key = (path: string) => windows ? path.toLowerCase() : path;
  const known = new Set(listed.map(key)), candidates = new Set<string>();
  // Enumerate suffixes before stripping prose, on exactly the decoded
  // text (including any restored separators) that the renderer matched.
  function collectProse(value: string) {
    const prefix = leadingCjk.exec(value)?.[0];
    if (!prefix) return;
    const file = slash(value.replace(suffix, ''));
    if (known.has(key(file))) return;
    const first = file.split('/', 1)[0];
    const prose = cuePrefix.exec(value)?.[0] ?? prosePrefix.exec(prefix)?.[0];
    // Skip prose that cannot fit even as ASCII. Count the mixed-script
    // tail or extension too. Leading CJK code points take 3 or 4 bytes.
    let offset = Math.max(0, first.length - maxComponentBytes);
    if (offset > prefix.length) return;
    let bytes = utf8.encode(first.slice(offset)).length;
    for (const char of prefix.slice(offset)) {
      if (bytes <= maxComponentBytes) candidates.add(file.slice(offset));
      if (prose === first) break; // Keep the slash in 请查看/outside.tex.
      bytes -= char.length === 2 ? 4 : 3;
      offset += char.length;
    }
    const rest = file.slice(prefix.length);
    if (bytes <= maxComponentBytes && hasFilename(rest)) candidates.add(rest);
  }
  const collect = remarkPaperReferences([], roots, false, { files: candidates, prose: collectProse });
  for (const { text } of items) {
    if (!hasReferences(text, windows)) continue;
    // A single line without Markdown delimiters is already plain text.
    // Avoid tokenizing long prose again on every chat update.
    const tree: Root = /[\r\n`*_~[\]<>\\&]/.test(text) || /^(?: {4}|\t)/.test(text)
      ? chatParser.parse(text)
      : { type: 'root', children: [{ type: 'text', value: text }] };
    collect(tree, text);
  }
  return [...candidates].filter(path => !known.has(key(path)));
}

export function PaperFiles({ api, task, items, revision, document, changes, children }: {
  api: ConversationApi; task: Task; items: TimelineItem[]; revision?: number; document?: string; changes?: GitFile[]; children: ReactNode;
}) {
  const projectRoot = useContext(PaperNavigation)?.roots[0] ?? '';
  // Listing the repository is unnecessary for ordinary chats. Resolve
  // ambiguous references even if neither Files nor @ has been opened.
  const root = task.worktree || projectRoot;
  const windows = windowsRoot.test(root);
  const needsFiles = useMemo(() => items.some(item => needsPaperFiles(item.text, windows)), [items, windows]);
  const [workspace, setWorkspace] = useState<{ root: string; files: string[]; complete: boolean }>();
  useEffect(() => {
    if (!needsFiles) return;
    const controller = new AbortController();
    const project = '/projects/' + encodeURIComponent(task.projectId);
    const load = async () => {
      if (task.worktree) {
        const route = project + '/manuscript/completions?mentions=1&taskId=' + encodeURIComponent(task.id);
        const { files, filesTruncated } = await api<SourceCompletionContext>(route, undefined, controller.signal, undefined, 'low');
        return { files, complete: filesTruncated === false };
      }
      const listing = await api<RepositoryFiles>(project + '/files', undefined, controller.signal, undefined, 'low');
      return { files: listing.files.map(file => file.path), complete: true };
    };
    void load().then(({ files, complete }) => {
      // Windows also needs ordinary filenames to recover their spelling.
      if (files && !controller.signal.aborted) setWorkspace({ root, complete, files: files.filter(file =>
        windows ? MENTION_FILE.test(file) : leadingCjk.test(file) || designator.test(file) || file.includes(' ')) });
    }).catch(() => { /* Keep parsing from chat changes if the listing is unavailable. */ });
    return () => controller.abort();
  }, [api, needsFiles, root, windows, task.id, task.projectId, task.worktree, task.review?.round, revision]);
  const listing = workspace?.root === root ? workspace : undefined;
  const candidates = useMemo(() => task.worktree && listing && !listing.complete
    ? referenceCandidates(items, listing.files, [projectRoot, task.worktree]).join('\0') : '', [projectRoot, task.worktree, listing, items]);
  const [checked, setChecked] = useState<{ listing: typeof listing; candidates: string; files: string[] }>();
  useEffect(() => {
    if (!candidates) return;
    const controller = new AbortController();
    const files = candidates.split('\0');
    const confirm = async () => {
      const route = '/tasks/' + encodeURIComponent(task.id) + '/reference-files';
      const found: string[] = [];
      for (let i = 0; i < files.length; i += referenceBatchSize) {
        const batch = files.slice(i, i + referenceBatchSize);
        found.push(...await api<string[]>(route, { files: batch }, controller.signal, undefined, 'low'));
        if (controller.signal.aborted) return;
      }
      // Publish together so an earlier batch cannot win with a shorter path.
      setChecked({ listing, candidates, files: found });
    };
    void confirm().catch(() => { /* Keep the partial listing if the worktree is unavailable. */ });
    return () => controller.abort();
  }, [api, task.id, candidates, listing]);
  const exact = checked && checked.listing === listing && checked.candidates === candidates ? checked : undefined;
  const coverage = exact ? 'confirmed' : listing?.complete;
  const paths = useMemo(() => {
    const files = new Set([task.document, document, ...(task.review?.files ?? [])]);
    for (const file of listing?.files ?? []) files.add(file);
    for (const file of exact?.files ?? []) files.add(file);
    for (const file of changes ?? []) files.add(file.path);
    for (const entry of items) for (const change of entry.changes ?? []) files.add(change.path);
    return [...files].filter(Boolean).join('\0');
  }, [listing, exact, task.document, document, task.review?.files, changes, items]);
  const plugin = useMemo(() => {
    const transform = remarkPaperReferences(paths ? paths.split('\0') : [], [projectRoot, task.worktree], coverage);
    return () => transform;
  }, [paths, projectRoot, task.worktree, coverage]);
  return <PaperReferencePlugin.Provider value={plugin}>{children}</PaperReferencePlugin.Provider>;
}

export function FileReference({ path, summary, children }: { path: string; summary?: boolean; children: ReactNode }) {
  useLanguage();
  const navigation = useContext(PaperNavigation);
  const raw = summary ? path : decodedHref(path);
  const target = raw === null ? null : paperReference(raw, navigation?.roots ?? [], true);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState('');
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  const location = raw && suffix.exec(raw);
  const label = target ? target.file + (location ? ':' + (target.lines[0] + 1) +
    (location[3] ? ':' + location[3] : target.lines[1] > target.lines[0] + 1 ? '-' + target.lines[1] : '') : '') : raw ?? path;
  async function copy(button: HTMLElement) {
    const ok = await copyText(label, button);
    clearTimeout(reset.current);
    setStatus(ok ? t('Copied') : t('Copy failed'));
    reset.current = setTimeout(() => setStatus(''), 1800);
  }
  // A path supplied in a message can always be copied. Only a scoped path
  // may trigger a lookup. Keep untrusted absolute URLs out of the DOM.
  if (!target || !navigation) return <span className="reference-actions">
    <button type="button" className="reference-copy-only" title={t('Copy')} onClick={event => void copy(event.currentTarget)}>{children}</button>
    <span role="status">{status}</span>
  </span>;
  const jump = (source: boolean) => navigation.jump(target, source);
  return <span className={'reference-actions' + (summary ? ' summary-actions' : '')} data-expanded={expanded || undefined}
    onBlur={event => { if (expanded && !event.currentTarget.contains(event.relatedTarget)) setExpanded(false); }}
    onKeyDown={event => {
      if (expanded && event.key === 'Escape') {
        event.stopPropagation();
        event.currentTarget.querySelector<HTMLButtonElement>('.reference-more')?.focus();
        setExpanded(false);
      }
    }}>
    <button type="button" className={summary ? 'change-jump' : 'file-reference'} title={t('Show in document') + ' · ' + label}
      onClick={event => jump(event.altKey)}>{children}</button>
    <button type="button" className="reference-more" aria-label={t('Actions') + ' · ' + label}
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}><Icon name="more" size={16}/></button>
    <span className="reference-buttons">
      <button type="button" className="reference-source" title={t('Open source')} aria-label={t('Open source') + ' · ' + label} onClick={() => jump(true)}><Icon name="penLine" size={13}/></button>
      <button type="button" className="reference-copy" title={t('Copy path: {path}', { path: label })} aria-label={status === t('Copied') ? t('Copied path') : t('Copy path: {path}', { path: label })} onClick={event => void copy(event.currentTarget)}><Icon name={status === t('Copied') ? 'check' : 'copy'} size={13}/></button>
    </span>
    <span role="status">{status}</span>
  </span>;
}
