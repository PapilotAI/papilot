import path from "node:path";
import type { Repo } from "./git.ts";
import { same } from "./files.ts";
import { checkoutAttributeTree, inspectPath, SyncFiles, type FileChange } from "./sync-files.ts";
import { SyncIndex } from "./sync-index.ts";

export const isAttributeFile = (file: string) => path.posix.basename(file) === ".gitattributes";

async function stagedFiles(repo: Repo) {
  const indexFile = path.resolve(repo.root, await repo.textAsync(["rev-parse", "--git-path", "index"]));
  return new SyncIndex(repo, indexFile).snapshot();
}

// Delivery previews describe bytes on disk. Hash them as Git add would after
// Apply, including any attribute edits in the same delivery.
export async function previewTree(repo: Repo, parent: string, writes: Record<string, Buffer | null>) {
  const { tree } = await stagedFiles(repo);
  const attributes = new Map(Object.entries(writes).filter(([file]) => isAttributeFile(file)));
  const source = await checkoutAttributeTree(repo, tree, Object.keys(writes), attributes);
  return repo.treeWithAsync(parent, writes, source);
}

// Overlay working attributes on the staged tree. Git consults the index
// both for missing attribute files and for automatic CRLF conversion.
export async function checkoutRules(repo: Repo, files: string[]) {
  const attributes = files.filter(isAttributeFile);
  const { tree: index, paths: tracked } = await stagedFiles(repo);
  const candidates = new Set<string>();
  if (attributes.length) {
    // A staged deletion can still have a working copy hidden by ignore rules.
    const deleted = await repo.runAsync(["diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", "HEAD", index, "--"]);
    const others = await repo.untrackedFilesAsync();
    for (const file of [...tracked, ...others, ...deleted.toString().split("\0")]) if (file) candidates.add(file);
    for (const file of files) candidates.delete(file);
  }
  const paths = [...files, ...candidates];
  const current = await checkoutAttributeTree(repo, index, paths, new Map());

  // An attribute edit can require rewriting otherwise unchanged files,
  // including local edits and untracked files. Never materialize absent paths.
  async function destination(contents: Record<string, Buffer | null>, commit = false) {
    const extra = new Map<string, { before: Buffer; after: Buffer; oid: string }>();
    if (!attributes.length) return { source: current, extra };
    const changes = new Map(attributes.map(file => [file, contents[file]]));
    const source = await checkoutAttributeTree(repo, index, paths, changes, commit);
    for (const file of await repo.changedCheckoutPathsAsync([...candidates], source, current)) {
      const { before } = inspectPath(repo.root, file);
      if (before.kind !== "file") continue;
      const blob = await repo.cleanFileAsync(file, before.data, current);
      const oid = await repo.hashObjectAsync(blob);
      const after = await repo.checkoutBlobAsync(file, oid, source);
      if (!after.equals(before.data)) extra.set(file, { before: before.data, after, oid });
    }
    return { source, extra };
  }
  return { current, destination };
}

interface CheckoutWrite {
  file: string;
  before: Buffer | null;
  beforeMode?: number;
  after: Buffer | null;
}

// Recheck every destination after asynchronous Git work. SyncFiles checks
// again immediately before each rename or unlink and restores the original
// permissions on rollback, even for deletions under a restrictive umask.
export function prepareCheckout(root: string, writes: CheckoutWrite[], changed: (file: string) => Error) {
  const changes: FileChange[] = [];
  for (const write of writes) {
    const { file, beforeMode, after } = write;
    const { before, alias, blocked } = inspectPath(root, file);
    if (alias || blocked || (before.kind !== "missing" && before.kind !== "file")) throw changed(file);
    const bytes = before.kind === "file" ? before.data : null;
    if (same(bytes, after)) continue;
    if (!same(bytes, write.before)) throw changed(file);
    if (before.kind === "file" && beforeMode !== undefined && before.mode !== beforeMode) throw changed(file);
    const mode = before.kind === "file" ? before.mode : 0o666;
    changes.push({ file, before, desired: after === null ? { kind: "missing" } : { kind: "file", data: after, mode } });
  }
  return new SyncFiles(root, changes);
}

export function rollbackCheckout(files: SyncFiles | undefined, error: unknown): never {
  const failures: string[] = [];
  files?.rollback(failures);
  if (failures.length) throw new Error(`${error} Could not restore: ${failures.join(", ")}`);
  throw error;
}
