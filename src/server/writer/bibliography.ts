import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bibliographySuffix, bibliographyText } from '../bibliography-text.ts';
import { bibliographyEntries, documentFiles, type BibEntry } from '../../../engine/src/core/bib.ts';
import { lines, parseBibliography } from '../../../engine/src/core/bib-parse.ts';
import { detectMain, loadProject } from '../../../engine/src/core/config.ts';
import { textWithEolOf } from '../../../engine/src/core/eol.ts';
import { realPath } from '../real-path.ts';
import { reader } from './paper-map.ts';
import { resolveInside, toolError } from './policy.ts';

// Two different files can compete for the same key. Lock the whole paper,
// including the last read of the declarations, in both Writer and Library.
const bibWriteLocks = new Map<string, Promise<unknown>>();
export async function withBibFileLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  const key = realPath(root);
  const prev = bibWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  bibWriteLocks.set(key, tail);
  await prev.catch(() => {});
  try { return await run(); }
  finally {
    release();
    if (bibWriteLocks.get(key) === tail) bibWriteLocks.delete(key);
  }
}

export function declaredBibliographies(root: string, writer = false) {
  let main: string, sourceDir: string | undefined;
  try {
    const project = loadProject(root);
    main = project.main;
    sourceDir = project.source_dir;
  } catch (error) {
    // Writer can create the first .bib in an unconfigured worktree.
    if (!writer) throw error;
    try { main = detectMain(root); } catch { return []; }
  }
  const { bibs } = documentFiles(reader(realPath(root)), main, sourceDir);
  return /\.typ$/i.test(main) ? bibs : bibs.filter(file => /\.bib$/i.test(file));
}

export function readBibliographies(root: string, declared: string[], extra?: string) {
  const files = new Map<string, { abs: string; bytes: Buffer | null; text: string }>();
  for (const file of new Set(extra ? [...declared, extra] : declared)) {
    // An unsafe declaration isn't part of this paper's readable bibliography.
    // Never let it authorize a write or block a different, in-paper file.
    let abs: string;
    try { abs = resolveInside(root, './' + file).abs; }
    catch (cause) {
      if (file === extra) throw cause;
      continue;
    }
    if (path.extname(abs).toLowerCase() !== path.extname(file).toLowerCase()) throw toolError('Choose a bibliography file inside this paper.');
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw toolError('Choose a regular bibliography file.');
    const bytes = stat ? fs.readFileSync(abs) : null;
    files.set(file, { abs, bytes, text: bytes ? bibliographyText(bytes) : '' });
  }
  const parsed = bibliographyEntries(file => files.get(file)?.text ?? null, [...files.keys()]);
  const keys = new Map<string, string>();
  for (const [file, entries] of parsed) for (const { key } of entries) keys.set(key, file);
  return { root, files, parsed, keys };
}
export type Bibliographies = ReturnType<typeof readBibliographies>;

export function checkUnused({ keys }: Bibliographies, key: string) {
  const found = keys.get(key);
  if (found) throw toolError(found + ' already has an entry with the key ' + key + '.');
}

// An incomplete @comment, @string or @preamble can hide a valid new entry.
// Parse in declaration order so earlier files' macros still apply.
function checkAppend(bib: Bibliographies, file: string, key: string, complete: Buffer) {
  const before = bib.parsed.get(file)!;
  const after = bibliographyEntries(name => name === file ? bibliographyText(complete) : bib.files.get(name)!.text, [...bib.files.keys()]).get(file)!;
  const added = after.pop();
  if (!added || added.key !== key || added.error || !isDeepStrictEqual(before, after)) {
    const { text } = bib.files.get(file)!;
    const last = [...text.matchAll(/@\s*(?:comment|preamble|string)\s*[{(]/gi)].at(-1);
    const line = last && lines(text)(last.index);
    const at = line && line >= (before.at(-1)?.lines[1] ?? 0) ? ' on line ' + line : '';
    throw toolError(file + ' may have an unclosed block' + at + '. Check the bibliography before adding this entry.');
  }
  return added;
}

export function appendReference(bib: Bibliographies, file: string, key: string, written: string, validate?: (entry: BibEntry) => void) {
  const { root, files } = bib;
  const { abs, bytes, text } = files.get(file)!;
  const changed = () => Object.assign(toolError(file + ' changed during the update. Check the file before retrying.'), { statusCode: 409 });
  if (resolveInside(root, './' + file).abs !== abs) throw changed();
  checkUnused(bib, key);
  const entries = parseBibliography(written, file);
  if (entries.length !== 1 || entries[0].error || entries[0].key !== key) throw toolError('Expected one valid bibliography entry.');
  const separator = !text || text === '\uFEFF' || /\r?\n\r?\n$/.test(text) ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  const suffix = textWithEolOf(separator + written.trimEnd() + (!text || text.endsWith('\n') ? '\n' : ''), text);
  const addition = bibliographySuffix(suffix, bytes);
  const complete = bytes ? Buffer.concat([bytes, addition]) : addition;
  const added = checkAppend(bib, file, key, complete);
  validate?.(added);
  const samePath = () => resolveInside(root, './' + file).abs === abs;
  if (!bytes) {
    // Writer can create a bibliography. Publish complete bytes only if
    // another editor hasn't created the destination in the meantime.
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const temporary = path.join(path.dirname(abs), '.' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, addition, { flag: 'wx' });
      if (!samePath()) throw changed();
      try {
        try { fs.linkSync(temporary, abs); }
        // Some drives have no hard links. An exclusive copy refuses an existing file too.
        catch { fs.copyFileSync(temporary, abs, fs.constants.COPYFILE_EXCL); }
      } catch (cause) { throw (cause as NodeJS.ErrnoException).code === 'EEXIST' ? changed() : cause; }
      if (!samePath() || !complete.equals(fs.readFileSync(abs))) throw changed();
    } finally { fs.rmSync(temporary, { force: true }); }
    return;
  }

  // No O_CREAT or rename. An editor replacing the path while this descriptor
  // is open gets to keep its save. O_APPEND also preserves concurrent appends.
  const original = fs.statSync(abs, { bigint: true });
  const sameFile = (stat: fs.BigIntStats | undefined) => stat && stat.ino === original.ino && stat.dev === original.dev;
  const checkHandle = (fd: number) => {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(stat)) throw changed();
    if (stat.nlink > 1n) {
      throw Object.assign(toolError(file + ' is shared with another folder through a hard link. Replace it with a separate copy before adding a reference.'), { statusCode: 400 });
    }
  };
  const read = () => {
    if (!samePath() || !sameFile(fs.statSync(abs, { bigint: true, throwIfNoEntry: false }))) throw changed();
    return fs.readFileSync(abs);
  };
  if (!bytes.equals(read())) throw changed();
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_APPEND | noFollow);
  try {
    let count = 0;
    const written = () => complete.subarray(0, bytes.length + count);
    try {
      while (count < addition.length) {
        checkHandle(fd);
        // The rest only makes sense right after the part already written.
        if (count && !written().equals(read())) throw changed();
        const length = fs.writeSync(fd, addition.subarray(count));
        if (!length) throw toolError('Incomplete write to ' + file + '.');
        count += length;
      }
    } catch (cause) {
      if (!count) throw cause;
      if (!samePath()) throw changed();
      // Windows append handles cannot truncate. Only undo bytes we counted.
      const repair = fs.openSync(abs, fs.constants.O_RDWR | noFollow);
      try {
        checkHandle(repair);
        if (!written().equals(fs.readFileSync(repair))) throw changed();
        // Another editor can still write between this check and the truncate.
        fs.ftruncateSync(repair, bytes.length);
      } finally { fs.closeSync(repair); }
      throw cause;
    }
    // Byte equality with the complete, parsed proposal proves both that
    // the entry is readable and that the old file has survived intact.
    if (!complete.equals(read())) throw changed();
  } finally { fs.closeSync(fd); }
}
