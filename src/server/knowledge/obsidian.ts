import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { findExecutable } from '../../../bin/agent-paths.mjs';
import { MAX_NOTE, scanVault, vaultNote, vaultPaths, type VaultFile } from './sources.ts';

const execute = promisify(execFile);
export type ObsidianCommand = (args: string[], timeout: number) => Promise<string>;

// Running the CLI while Obsidian is closed would launch the desktop app.
// Only use the terminal redirector on Windows, never Obsidian.exe or cmd.
async function runningCli(): Promise<ObsidianCommand | null> {
  const windows = process.platform === 'win32';
  const binary = findExecutable(windows ? 'Obsidian.com' : 'obsidian');
  if (!binary || !path.isAbsolute(binary)) return null;
  const options = { windowsHide: true, timeout: 1200 };
  if (windows) {
    const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
    const { stdout } = await execute(tasklist, ['/FI', 'IMAGENAME eq Obsidian.exe', '/FO', 'CSV', '/NH'], options);
    if (!/^"Obsidian\.exe",/im.test(stdout)) return null;
  } else {
    await execute('/usr/bin/pgrep', ['-ix', 'obsidian'], options);
  }
  return async (args, timeout) => (await execute(binary, args, {
    windowsHide: true, timeout, maxBuffer: MAX_NOTE + 2, encoding: 'utf8',
  })).stdout;
}

// CLI output may add a line ending. Preserve the exact Markdown bytes used
// for fingerprints, including an author's own final newline.
function noteContents(output: string, size: number) {
  if (!output || /^(?:Error|Failed):/i.test(output)) return undefined;
  const extra = Buffer.byteLength(output) - size;
  if (extra === 0) return output;
  if (extra === 1 && output.endsWith('\n')) return output.slice(0, -1);
  if (extra === 2 && output.endsWith('\r\n')) return output.slice(0, -2);
  return undefined; // Truncated, re-encoded, or changed during this read.
}

async function openVault(root: string, run?: ObsidianCommand) {
  try {
    const cli = run ?? await runningCli();
    if (!cli) return;
    const base = fs.realpathSync(root);
    const vault = 'vault=' + path.basename(base);
    const reported = (await cli([vault, 'vault', 'info=path'], 1500)).trim();
    if (!path.isAbsolute(reported) || path.relative(base, fs.realpathSync(reported))) return;
    const listing = await cli([vault, 'files', 'ext=md'], 2000);
    return { cli, base, vault, indexed: new Set(listing.split(/\r?\n/)) };
  } catch { return; }
}

// A note or an ancestor could have been replaced while waiting on the CLI.
// Abort an inconsistent scan instead of reporting a deletion.
function checkNote(file: ReturnType<typeof vaultPaths>[number]) {
  const stat = fs.lstatSync(file.full);
  if (!stat.isFile() || stat.ino !== file.ino || stat.size !== file.size || stat.mtimeMs !== file.mtimeMs
    || path.relative(file.full, fs.realpathSync(file.full))) throw new Error('The Obsidian vault folder is unavailable.');
}

/** Only a configured, local vault uses the CLI. A browser's directory
 * upload has no trusted server-side path and stays a plain file import. */
export async function readVault(root: string, run?: ObsidianCommand): Promise<VaultFile[]> {
  const session = await openVault(root, run);
  if (!session) return scanVault(root);
  const { cli, base, vault, indexed } = session;
  // Obsidian can omit hidden folders and newly saved files. Use the folder
  // for those gaps and for any notes still pending when the budget expires.
  const result: VaultFile[] = [];
  const deadline = Date.now() + 4000;
  for (const file of vaultPaths(base)) {
    let raw: string | undefined;
    const remaining = deadline - Date.now();
    if (remaining > 0 && indexed.has(file.path) && !/[\r\n\\]/.test(file.path)) {
      checkNote(file);
      try {
        const output = await cli([vault, 'read', 'path=' + file.path], Math.min(remaining, 1500));
        raw = noteContents(output, file.size);
      } catch { /* Fall back to this note's file. */ }
    }
    checkNote(file);
    result.push(...vaultNote(file, raw));
  }
  return result;
}
