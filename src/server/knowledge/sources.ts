import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// A local Obsidian vault as the writing libraries see it: Markdown files in a
// chosen folder, ignoring Obsidian's own folders, with wiki links turned into
// readable text. Nothing in the vault is ever written.

export interface VaultFile { path: string; raw: string }
const IGNORED = new Set(['.obsidian', '.git', '.trash', 'node_modules']);
export const MAX_NOTE = 20 * 1024 * 1024;

/** Enumerate paths without reading note contents. Both readers stay inside
 * the selected folder and skip symlinks. An unreadable root isn't empty. */
export function vaultPaths(root: string) {
  const base = path.resolve(root);
  let rootStat: fs.Stats;
  try { rootStat = fs.statSync(base); }
  catch { throw new Error('The Obsidian vault folder is unavailable.'); }
  if (!rootStat.isDirectory()) throw new Error('The Obsidian vault folder is unavailable.');
  const files: { path: string; full: string; size: number; ino: number; mtimeMs: number }[] = [];
  const walk = (directory: string, relative: string, isRoot: boolean) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch {
      if (isRoot) throw new Error('Could not read the Obsidian vault folder.');
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name), rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED.has(entry.name)) walk(full, rel, false);
        continue;
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      try {
        const { size, ino, mtimeMs } = fs.lstatSync(full);
        if (size <= MAX_NOTE) files.push({ path: rel, full, size, ino, mtimeMs });
      } catch { /* A note that vanished or cannot be read is skipped. */ }
    }
  };
  walk(base, '', true);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export function vaultNote(file: { path: string; full: string }, content?: string): VaultFile[] {
  try {
    const raw = content ?? fs.readFileSync(file.full, 'utf8');
    return obsidianMarkdown(raw).trim() ? [{ path: file.path, raw }] : [];
  } catch { return []; } // The note may have vanished during the scan.
}

export function scanVault(root: string): VaultFile[] {
  return vaultPaths(root).flatMap(file => vaultNote(file));
}

export const obsidianFingerprint = (raw: string) => createHash('sha256').update(raw).digest('hex');

/** Readable Markdown for a vault note: frontmatter and block ids are removed,
 * wiki links and embeds become their visible label, and code fences stay as
 * they are. */
export function obsidianMarkdown(text: string): string {
  let body = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const front = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(body);
  if (front) body = body.slice(front[0].length);
  const lines: string[] = [];
  let fence: string | null = null;
  for (const original of body.split('\n')) {
    const trimmed = original.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (marker) {
      if (!fence) fence = marker[0].repeat(marker.length);
      else if (trimmed.startsWith(fence)) fence = null;
      lines.push(original);
      continue;
    }
    if (fence) { lines.push(original); continue; }
    let line = original
      .replace(/%%[\s\S]*?%%/g, '')
      .replace(/!?\[\[([^\[\]|#]+)(?:#([^\[\]|]+))?(?:\|([^\]]+))?\]\]/g, (_, target: string, heading: string | undefined, alias: string | undefined) => {
        const label = alias?.trim() || target.trim();
        return heading?.trim() && !alias ? `${label} · ${heading.trim()}` : label;
      })
      .replace(/\s+\^[A-Za-z0-9-]+[ \t]*$/g, '');
    lines.push(line);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface TrackedSource { entryId: string; kind: string; title: string; externalId: string; fingerprint: string | null; missing: number }
export interface SourceChange { connector: 'obsidian' | 'zotero'; vault?: string; externalId: string; title: string; status: 'added' | 'updated' | 'removed'; entries: { id: string; kind: string }[] }

function grouped(tracked: TrackedSource[]) {
  const map = new Map<string, TrackedSource[]>();
  for (const row of tracked) map.set(row.externalId, [...map.get(row.externalId) ?? [], row]);
  return map;
}

/** Differences between a vault and the Obsidian sources already imported for
 * this paper: changed or vanished tracked notes, and vault notes not tracked yet. */
export function vaultChanges(files: VaultFile[], tracked: TrackedSource[]): SourceChange[] {
  const changes: SourceChange[] = [], known = grouped(tracked), present = new Map(files.map(file => [file.path, file]));
  for (const [externalId, rows] of known) {
    const file = present.get(externalId);
    const entries = rows.map(row => ({ id: row.entryId, kind: row.kind }));
    if (!file) { changes.push({ connector: 'obsidian', externalId, title: rows[0].title, status: 'removed', entries }); continue; }
    const fingerprint = obsidianFingerprint(file.raw);
    if (rows.some(row => row.fingerprint !== fingerprint || row.missing)) changes.push({ connector: 'obsidian', externalId, title: externalId, status: 'updated', entries });
  }
  for (const file of files) if (!known.has(file.path)) changes.push({ connector: 'obsidian', externalId: file.path, title: file.path, status: 'added', entries: [] });
  return changes;
}

/** Differences between the current Zotero sources and those already imported
 * for this paper. New Zotero items are chosen in the import picker, not here. */
export function zoteroChanges(states: { externalId: string; title: string; fingerprint: string }[], tracked: TrackedSource[]): SourceChange[] {
  const changes: SourceChange[] = [], known = grouped(tracked), current = new Map(states.map(state => [state.externalId, state]));
  for (const [externalId, rows] of known) {
    const state = current.get(externalId), entries = rows.map(row => ({ id: row.entryId, kind: row.kind }));
    if (!state) { changes.push({ connector: 'zotero', externalId, title: rows[0].title, status: 'removed', entries }); continue; }
    if (rows.some(row => row.fingerprint !== state.fingerprint || row.missing)) changes.push({ connector: 'zotero', externalId, title: state.title, status: 'updated', entries });
  }
  return changes;
}
