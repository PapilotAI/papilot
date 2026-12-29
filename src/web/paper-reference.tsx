import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Root, Parent, PhrasingContent } from 'mdast';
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

const suffix = /(?::|#L)(\d+)(?:[-–]L?(\d+))?$/i;
const slash = (value: string) => value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1');

function decodedHref(href: string) {
  try { return decodeURIComponent(href); } catch { return null; }
}

export function paperReference(raw: string, roots: string[], literal = false): PaperTarget | null {
  const value = literal ? raw : decodedHref(raw);
  if (value === null) return null;
  let file = slash(value);
  if (/^file:\/\/\.\//i.test(file)) file = file.slice('file://./'.length);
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

// Preserve Markdown structure. Do not inspect links, fenced code, HTML or math.
// Start at a prose boundary, never at an unsupported character inside a
// path. Only file URLs and drive prefixes can restart directly after CJK.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const proseBreak = /[\s，。！？；：、,;]/u;
const referenceStart = new RegExp(String.raw`(?<=(?:^|${proseBreak.source})[\p{Ps}\p{Pi}"']?|[（【「『“‘])`, 'u');
const segment = /[\p{L}\p{M}\p{N}%_.+=~&$^-]+/u;
const fileLocation = /\.(?:tex|ltx|typ|md|markdown|mdx|rmd|qmd|bib|sty|cls|py|csv|txt|ya?ml|json)(?::|#L)\d+(?:[-–]L?\d+)?/i;
const codeLocation = new RegExp(fileLocation.source + '$', 'i');
const codeSpan = /`+([^`\n]+)`+/g;
const relativeLocation = String.raw`(?:${segment.source}[\\/])*${segment.source}` + fileLocation.source;
const cjkLocation = new RegExp(String.raw`(?<![\p{L}\p{M}\\/])(?=${cjk.source})` + relativeLocation, 'giu');
const referenceEnd = String.raw`(?=${cjk.source}|(?![\p{L}\p{N}_:/-]))`;
// Commas and semicolons are legal inside a file URL. Consume the whole
// path before looking for prose separators, even for unsupported hosts or
// an unfinished URL whose remaining text is in the next Markdown node.
const urlPath = /[\p{L}\p{M}\p{N}%_.!$&'()*+,;=:@~^/\\-]*/u;
const fileUrl = String.raw`file:\/\/(?:(?:localhost|\.)?\/${urlPath.source}${fileLocation.source}${referenceEnd}|(?<unresolved>${urlPath.source}))`;
const pathBreak = new RegExp(fileUrl + '|' + proseBreak.source + '|' + fileLocation.source + referenceEnd, 'giu');
const inline = new RegExp(
  String.raw`(?:${referenceStart.source}|(?=file:\/\/|[a-z]:[\\/])(?<=${cjk.source}))` +
  String.raw`(?:${fileUrl}|(?:[a-z]:[\\/]|\/)?${relativeLocation}${referenceEnd})`, 'iu',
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
interface PathNode { next?: Map<string, PathNode>; file?: boolean }
function indexPaths(files: readonly string[]) {
  const root: PathNode = {};
  for (const file of files) {
    const path = slash(file);
    let node = root;
    for (let i = path.length - 1; i >= 0; i--) {
      const next = node.next ??= new Map();
      if (!next.has(path[i])) next.set(path[i], {});
      node = next.get(path[i])!;
    }
    node.file = true;
  }
  return root;
}

// A truncated listing is authoritative for CJK suffixes only once every
// candidate in the current messages has been checked.
type FileCoverage = boolean | 'confirmed' | undefined;
function bareReference(value: string, files: PathNode, roots: string[], coverage: FileCoverage, afterRange: boolean) {
  const prefix = leadingCjk.exec(value)?.[0];
  if (!prefix) return value;
  // Only prose in the first segment can be skipped. Never turn a relative
  // directory into an absolute path by matching just its basename.
  const path = slash(value.replace(suffix, ''));
  const covered = coverage === true && MENTION_FILE.test(path);
  let node: PathNode | undefined = files, start: number | undefined;
  for (let i = path.length - 1; i >= 0; i--) {
    node = node.next?.get(path[i]);
    if (!node) break;
    if (node.file && i <= prefix.length) start = i;
  }
  const rest = value.slice(prefix.length);
  const cue = cuePrefix.exec(value)?.[0];
  const prose = prosePrefix.exec(prefix)?.[0];
  // The backward walk prefers 附录A.tex over A.tex. Only trust a shorter
  // suffix once the listing or exact checks cover the longer candidates.
  if (start === 0) return value;
  if (rest.startsWith('/') && (cue || prose) === prefix) return rest;
  if (start !== undefined && (covered || coverage === 'confirmed')) {
    return value.slice(start);
  }
  if (cue) return value.slice(cue.length);
  if (/^\.{1,2}[\\/]/.test(rest)) return rest;

  // Explicit prose can also introduce a known CJK name or a POSIX path.
  // Keep the slash for the workspace scope check, even for external files.
  if (prose && start === prose.length && start < prefix.length) return value.slice(start);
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
type Continuation = false | 'path' | 'url';
function pathBoundaries(value: string, inPath: Continuation) {
  let start = inPath ? undefined : 0, tail = 0, inUrl = inPath === 'url';
  for (const match of value.matchAll(pathBreak)) {
    if (match.groups?.unresolved !== undefined) {
      inUrl = true;
      continue;
    }
    if (inUrl && (match[0] === ',' || match[0] === ';')) continue;
    inUrl = false;
    tail = match.index + match[0].length;
    start ??= tail;
  }
  const path = start === undefined || /[\\/]|(?<![a-z0-9_.])[a-z]:/i.test(value.slice(tail));
  const continues: Continuation = inUrl ? 'url' : path ? 'path' : false;
  return { start, continues };
}

function labelBreak(node: PhrasingContent): boolean {
  if ('children' in node) return node.children.some(labelBreak);
  return node.type === 'break' || ('value' in node && proseBreak.test(node.value));
}

export function remarkPaperReferences(files: readonly string[] = [], roots: string[] = [], coverage?: FileCoverage) {
  const paths = indexPaths(files);
  const spaced = new Set(files.filter(file => file.includes(' ')).map(slash));
  function walk(parent: Parent, inPath: Continuation = false): Continuation {
    for (let i = 0; i < parent.children.length; i++) {
      const node = parent.children[i];
      if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
        inPath = walk(node, inPath);
        continue;
      }
      if (node.type === 'link' || node.type === 'linkReference') {
        // An ordinary link can be part of a path. Inspect only its visible
        // separators, without converting any of its contents into links.
        const reference = node.type === 'link' && codeLocation.test(node.url) && paperReference(node.url, roots);
        if (reference || node.children.some(labelBreak)) inPath = false;
        continue;
      }
      if (node.type !== 'text' && node.type !== 'inlineCode') {
        // Math can also split a path. Never link its contents or descend
        // into existing links. Each block starts with independent state.
        inPath = node.type === 'inlineMath' && pathBoundaries(node.value, inPath).continues;
        if ('children' in node) walk(node);
        continue;
      }
      // Spaces inside a code span belong to the path, including when
      // the last word alone has no slash to carry through to the next node.
      if (node.type === 'inlineCode' && absolutePrefix.test(node.value) && !codeLocation.test(node.value)) {
        inPath = fileScheme.test(node.value) ? 'url' : 'path';
        continue;
      }
      const { start, continues } = pathBoundaries(node.value, inPath);
      inPath = continues;
      if (start === undefined || start === node.value.length || !node.value.includes('.')) continue;
      if (node.type === 'inlineCode' && node.value.includes(' ')) {
        const value = node.value;
        if (start !== 0 || !codeLocation.test(value)) continue;
        // A relative span like "see main.tex:7" is prose unless the entire
        // name exists. Absolute paths still go through the normal scope check.
        const target = paperReference(value, roots, true);
        if (target ? !spaced.has(target.file) : !absolutePrefix.test(value)) continue;
        parent.children.splice(i, 1, { type: 'link', url: referenceUrl(value), children: [node] });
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
        const value = node.type === 'text' ? bareReference(match[0], paths, roots, coverage, from > start && match.index === 0) : match[0];
        if (node.type === 'inlineCode' && node.value !== value) break;
        if (end - value.length > from) parts.push({ type: 'text', value: node.value.slice(from, end - value.length) });
        parts.push({ type: 'link', url: referenceUrl(value), children: [{ type: node.type, value }] });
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
  return (root: Root) => { walk(root); };
}

// Navigation callbacks change on every render. Keep parsing independent of
// them and share the same index across all messages until the paths change.
export const PaperReferencePlugin = createContext(() => remarkPaperReferences());
// Raw Markdown still has formatting delimiters around paths. Check just the
// extension and line here, leaving path boundaries to the parsed text nodes.
export function needsPaperFiles(text: string) {
  if (!fileLocation.test(text)) return false;
  if (cjk.test(text)) return true;
  for (const [, code] of text.matchAll(codeSpan)) if (code.includes(' ') && codeLocation.test(code)) return true;
  return false;
}

const utf8 = new TextEncoder();
const maxComponentBytes = 255;
const referenceBatchSize = 64;

export function referenceCandidates(items: Pick<TimelineItem, 'text'>[], listed: string[], roots: string[]) {
  const known = new Set(listed), candidates = new Set<string>();
  for (const { text } of items) {
    if (!fileLocation.test(text)) continue;
    for (const [value] of text.matchAll(cjkLocation)) {
      const file = slash(value.replace(suffix, ''));
      if (known.has(file)) continue;
      const prefix = leadingCjk.exec(file)![0];
      const first = file.split('/', 1)[0];
      const prose = cuePrefix.exec(value)?.[0] ?? prosePrefix.exec(prefix)?.[0];
      // Skip prose that cannot fit even as ASCII. Count the mixed-script
      // tail or extension too. Leading CJK code points take 3 or 4 bytes.
      let offset = Math.max(0, first.length - maxComponentBytes);
      if (offset > prefix.length) continue;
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
    for (const [, code] of text.matchAll(codeSpan)) {
      if (!code.includes(' ') || !codeLocation.test(code)) continue;
      const target = paperReference(code, roots, true);
      if (target) candidates.add(target.file);
    }
  }
  return [...candidates].filter(path => !known.has(path));
}

export function PaperFiles({ api, task, items, revision, document, changes, children }: {
  api: ConversationApi; task: Task; items: TimelineItem[]; revision?: number; document?: string; changes?: GitFile[]; children: ReactNode;
}) {
  const projectRoot = useContext(PaperNavigation)?.roots[0] ?? '';
  // Listing the repository is unnecessary for ordinary chats. Resolve
  // ambiguous references even if neither Files nor @ has been opened.
  const needsFiles = useMemo(() => items.some(item => needsPaperFiles(item.text)), [items]);
  const root = task.worktree || projectRoot;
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
      // Index only paths that can change an ambiguous boundary.
      if (files && !controller.signal.aborted) setWorkspace({ root, complete, files: files.filter(file => leadingCjk.test(file) || designator.test(file) || file.includes(' ')) });
    }).catch(() => { /* Keep parsing from chat changes if the listing is unavailable. */ });
    return () => controller.abort();
  }, [api, needsFiles, root, task.id, task.projectId, task.worktree, task.review?.round, revision]);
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
  const label = target && raw ? target.file + (suffix.test(raw) ? ':' + (target.lines[0] + 1) +
    (target.lines[1] > target.lines[0] + 1 ? '-' + target.lines[1] : '') : '') : raw ?? path;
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
