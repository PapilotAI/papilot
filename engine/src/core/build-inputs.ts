import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { type Project } from "./config.ts";
import { type Repo } from "./git.ts";
import { sourceInputKey, sourceInputs, structuralSource } from "./tex-source.ts";

const figures = [".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg", ".webp", ".tif", ".tiff", ".bmp", ".gif", ".mps"];
const assetSuffixes = new Set([...figures, ".bib", ".csv", ".tsv", ".dat"]);
const graphics = /\\(?:includegraphics|includepdf)\*?(?:\s*\[[^\]]*\])*\s*\{([^{}]+)\}/g;
const graphicPaths = /\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g;
const bibPaths = /\\bibliography\s*\{([^{}]+)\}/g;
const packages = /\\(usepackage|RequirePackage|documentclass)(?:\s*\[[^\]]*\])?\s*\{([^{}]+)\}/g;

function localName(directory: string, value: string) {
  const name = value.trim();
  if (!name || /[\\:#\r\n\0]/.test(name) || path.posix.isAbsolute(name)) return null;
  const file = path.posix.join(directory, name);
  return file === ".." || file.startsWith("../") || file.split("/").some(part => part.toLowerCase() === ".git") ? null : file;
}

function remember<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>, size = 32) {
  const existing = cache.get(key);
  cache.delete(key);
  const pending = existing ?? create();
  cache.set(key, pending);
  if (cache.size > size) cache.delete(cache.keys().next().value!);
  if (!existing) void pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

// Skip balanced prose arguments in the generic filename scan. Explicit
// graphics inside captions are handled separately on the original source.
function withoutProse(source: string) {
  const commands = /\\(caption|footnote|texttt|path|url|href|bibliography)\*?(?:\s*\[[^\]]*\])?\s*(?=\{)/g;
  let result = "", start = 0;
  for (let match; (match = commands.exec(source));) {
    result += source.slice(start, match.index) + " ";
    let end = commands.lastIndex;
    for (let remaining = match[1] === "href" ? 2 : 1; remaining; remaining--) {
      while (/\s/.test(source[end] ?? "")) end++;
      if (source[end] !== "{") break;
      let depth = 1;
      while (++end < source.length && depth) {
        if (source[end] === "\\") end++;
        else if (source[end] === "{") depth++;
        else if (source[end] === "}") depth--;
      }
    }
    start = commands.lastIndex = end;
  }
  return result + source.slice(start);
}

const references = new Map<string, ReturnType<typeof candidates>>();
const augmented = new Map<string, Promise<string>>();
const blobs = new Map<string, Promise<string | null>>();

// Only visit sources reachable from this root, including imported files and
// project-local styles. Literal filenames can also be arguments to a custom
// command such as \panelimage, so discovery cannot key solely on graphicx.
async function candidates(repo: Repo, rev: string, project: Project) {
  const { main, doc_dir: doc, source_dir: scope } = project;
  const entries = await repo.entriesAsync(rev, scope, true);
  const ignoreCase = await repo.textAsync(["config", "--bool", "core.ignorecase"], { check: false }) === "true";
  const pathKey = (file: string) => ignoreCase ? file.toLowerCase() : file;
  const names = new Set(entries.map(entry => pathKey(entry.file)));
  const directories = new Set<string>();
  for (const name of names) for (let dir = path.posix.dirname(name); dir !== "." && !directories.has(dir); dir = path.posix.dirname(dir)) directories.add(dir);
  const canAdd = (file: string) => {
    file = pathKey(file);
    if (names.has(file) || directories.has(file)) return false;
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) if (names.has(dir)) return false;
    return true;
  };
  const sources = new Set(entries.filter(entry => /^100/.test(entry.mode) && /\.(tex|ltx|sty|cls)$/i.test(entry.file)).map(entry => entry.file));
  const read = (file: string) => sources.has(file) ? "" : null;
  const seen = new Set<string>(), seenAssets = new Map<string, string>(), extraDirs = new Set<string>();
  const pendingAssets: { name: string; dirs: readonly string[]; inferFigure?: boolean }[] = [];
  let queue: { file: string; importDirs: readonly string[] }[] = [{ file: main, importDirs: [] }];
  while (queue.length) {
    const batch = queue.filter(({ file, importDirs }) => {
      const key = sourceInputKey(file, importDirs);
      if (!sources.has(file) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    queue = [];
    if (!batch.length) break;
    const blobs = await repo.blobsAsync(rev, batch.map(input => input.file));
    for (const { file, importDirs } of batch) {
      const data = blobs[file];
      if (!data) continue;
      const source = structuralSource(data.toString()), dirs = [...importDirs, doc];
      queue.push(...sourceInputs(source, main, read, importDirs));
      for (const match of source.matchAll(packages)) for (const name of match[2].split(",")) {
        const suffix = match[1] === "documentclass" ? ".cls" : ".sty";
        const input = localName(doc, name.trim().endsWith(suffix) ? name : name.trim() + suffix);
        if (input) queue.push({ file: input, importDirs });
      }
      for (const match of source.matchAll(graphicPaths)) for (const item of match[1].matchAll(/\{([^{}]*)\}/g)) {
        for (const base of dirs) {
          const folder = localName(base, item[1]);
          if (folder) extraDirs.add(folder);
        }
      }
      const assets = withoutProse(source);
      for (const match of assets.matchAll(/\{([^{}\\\r\n]+)\}/g)) {
        const name = match[1].trim();
        if (assetSuffixes.has(path.posix.extname(name).toLowerCase())) pendingAssets.push({ name, dirs });
      }
      for (const match of source.matchAll(graphics)) {
        const name = match[1].trim();
        pendingAssets.push({ name, dirs, inferFigure: !figures.includes(path.posix.extname(name).toLowerCase()) });
      }
      for (const match of source.matchAll(bibPaths)) for (const value of match[1].split(",")) {
        const name = value.trim();
        if (name) pendingAssets.push({ name: /\.bib$/i.test(name) ? name : name + ".bib", dirs });
      }
    }
  }
  for (const { name, dirs, inferFigure } of pendingAssets) {
    const paths = [];
    for (const dir of new Set([...dirs, ...extraDirs])) {
      const base = localName(dir, name);
      if (!base || (scope && !base.startsWith(scope + "/"))) continue;
      if (inferFigure) paths.push(...figures.map(suffix => base + suffix));
      else paths.push(base);
    }
    if (inferFigure && paths.some(file => names.has(pathKey(file)))) continue;
    for (const file of paths) if (canAdd(file)) seenAssets.set(pathKey(file), file);
  }
  return { paths: [...seenAssets.values()].sort(), pathKey };
}

const stampOf = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
const vanished = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");

async function localInputs(repo: Repo, paths: string[]) {
  const root = await fs.promises.realpath(repo.root);
  const inspect = async (file: string) => {
    const target = path.resolve(root, file);
    try {
      const info = await fs.promises.lstat(target, { bigint: true });
      // Do not follow even an in-tree link or Windows junction for extra files.
      if (!info.isFile() || path.relative(target, await fs.promises.realpath(target)) !== "") return null;
      return { file, target, stamp: stampOf(info) };
    } catch (error) {
      if (vanished(error)) return null;
      throw error;
    }
  };
  const inputs = [];
  for (let at = 0; at < paths.length; at += 8) {
    const batch = await Promise.all(paths.slice(at, at + 8).map(inspect));
    for (const input of batch) if (input) inputs.push(input);
  }
  if (!inputs.length) return [];
  // A file tracked in the author checkout but absent from this revision must
  // stay absent. Only borrow inputs that Git deliberately ignored.
  const ignored = await repo.ignoredFiles(inputs.map(input => input.file));
  return inputs.filter(input => ignored.has(input.file));
}

async function assetObjects(repo: Repo, paths: string[]) {
  const inputs = await localInputs(repo, paths), entries: [string, string][] = [];
  for (let at = 0; at < inputs.length; at += 8) {
    await Promise.all(inputs.slice(at, at + 8).map(async ({ file, target, stamp }) => {
      const key = JSON.stringify([repo.root, target, stamp]);
      const oid = await remember(blobs, key, async () => {
        const safeOpen = process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
        const handle = await fs.promises.open(target, fs.constants.O_RDONLY | safeOpen).catch(error => {
          if (vanished(error)) return null;
          throw error;
        });
        if (!handle) return null;
        try {
          const info = await handle.stat({ bigint: true });
          if (!info.isFile() || stampOf(info) !== stamp) return null;
          const oid = await repo.hashBuildInput(handle.fd);
          return stampOf(await handle.stat({ bigint: true })) === stamp ? oid : null;
        } finally { await handle.close(); }
      }, 1024);
      if (oid) entries.push([file, oid]);
      else blobs.delete(key);
    }));
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

const stableRevision = (repo: Repo, revision: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ? Promise.resolve(revision) : repo.treeIdAsync(revision);
const pathsOf = (project: Project, repo: Repo, rev: string) => remember(references,
  JSON.stringify([repo.root, rev, project.main, project.source_dir]), () => candidates(repo, rev, project));

async function compose(repo: Repo, parent: string | null, objects: Record<string, string>, reload?: () => Promise<Record<string, string>>) {
  if (!Object.keys(objects).length) return parent ?? undefined;
  const key = JSON.stringify([repo.root, parent, objects]);
  try {
    const existing = augmented.get(key);
    if (existing) {
      const tree = await existing;
      if (await repo.textAsync(["cat-file", "-t", tree], { check: false }) === "tree") return tree;
      if (augmented.get(key) === existing) augmented.delete(key);
      if (reload) {
        blobs.clear();
        return compose(repo, parent, await reload());
      }
    }
    return await remember(augmented, key, () => repo.buildInputTree(parent, objects));
  }
  catch (failure) {
    if (!reload) throw failure;
    // With a new source revision there may be no cached tree to check, even
    // though Git pruned a previously cached asset object. Refresh once.
    augmented.delete(key);
    blobs.clear();
    return compose(repo, parent, await reload());
  }
}

/** Freeze the same local figure bytes for both sides and for later previews. */
export async function freezeBuildInputs(project: Project, repo: Repo, revisions: string[]) {
  if (project.format !== "latex") return undefined;
  const lists = await Promise.all([...new Set(revisions)].map(async rev => pathsOf(project, repo, await stableRevision(repo, rev))));
  const unique = new Map<string, string>();
  for (const { paths, pathKey } of lists) for (const file of paths) {
    if (!unique.has(pathKey(file))) unique.set(pathKey(file), file);
  }
  const paths = [...unique.values()];
  if (!paths.length) return undefined;
  const assets = await assetObjects(repo, paths);
  return compose(repo, null, assets, () => assetObjects(repo, paths));
}

/** Add only literal dependencies to a compiler-only revision, without moving
 *  the author's index or branches. New builds rehash only changed assets. */
export async function buildInputTree(project: Project, repo: Repo, revision: string, frozen?: string) {
  if (project.format !== "latex") return revision;
  const rev = await stableRevision(repo, revision), { paths, pathKey } = await pathsOf(project, repo, rev);
  if (!paths.length) return rev;
  let assets: Record<string, string>;
  if (frozen) {
    const frozenEntries = await repo.entriesAsync(frozen, project.source_dir);
    const byName = new Map(frozenEntries.map(entry => [pathKey(entry.file), entry.oid]));
    assets = Object.fromEntries(paths.flatMap(file => {
      const oid = byName.get(pathKey(file));
      return oid ? [[file, oid]] : [];
    }));
  } else assets = await assetObjects(repo, paths);
  return await compose(repo, rev, assets, frozen ? undefined : () => assetObjects(repo, paths)) ?? rev;
}
