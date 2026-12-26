import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

// Keep the link entry at `name` for rename/delete checks. On Windows accounts
// without permission to create file symlinks, traverse an NTFS junction to
// the target's folder instead. Return the path that actually opens the file.
export function linkFile(root: string, name: string, target: string): string {
  const link = path.join(root, name);
  const file = path.resolve(path.dirname(link), target);
  let relative = name;
  try {
    fs.symlinkSync(target, link, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    fs.symlinkSync(path.dirname(file), link, 'junction');
    relative = path.posix.join(name, path.basename(file));
  }
  // A missing or unreadable link would make rejection tests pass spuriously.
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.realpathSync.native(path.join(root, relative)), fs.realpathSync.native(file));
  return relative;
}
