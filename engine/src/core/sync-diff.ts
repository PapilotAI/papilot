import { PATH_DIFF_OPTIONS, type Repo } from "./git.ts";

export interface TaskSyncPreview {
  ahead: boolean;
  base: string;
  tree: string;
  files: string[];
  added: number;
  removed: number;
  diffs?: Record<string, { added: number; removed: number; diff?: string }>;
}

const MAX_FILE_DIFF_CHARS = 12_000;
const MAX_TOTAL_DIFF_CHARS = 36_000;

// --raw -z and -p share Git's diff queue. Read names from its NUL-delimited
// records, never the human-readable (quoted and potentially ambiguous) headers.
export function syncPatches(raw: string) {
  const patches = new Map<string, string>();
  const separator = raw.indexOf("\0\0");
  if (separator < 0) return patches;
  const records = raw.slice(0, separator).split("\0");
  const chunks = raw.slice(separator + 2).split(/^diff --git /m).slice(1);
  let index = 0;
  for (let i = 0; i < records.length; i += 2) {
    const [oldMode, newMode, , , status] = records[i].slice(1).split(" ");
    // A type change prints one deletion and one addition for a single path.
    const count = status === "T" ? 2 : 1;
    const sections = chunks.slice(index, index + count);
    index += count;
    if (oldMode === "120000" || newMode === "120000") continue;
    const patch = sections.map(chunk => {
      const body = chunk.slice(chunk.indexOf("\n") + 1);
      const hunk = body.indexOf("@@ ");
      return hunk >= 0 ? body.slice(hunk) : body;
    }).join("");
    patches.set(records[i + 1], patch);
  }
  if (index !== chunks.length) throw new Error("Git returned inconsistent patch records.");
  return patches;
}

export async function syncPreview(repo: Repo, base: string, tree: string, includeDiff: boolean): Promise<TaskSyncPreview> {
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...PATH_DIFF_OPTIONS, "-z"];
  const stats = (await repo.runAsync([...args, "--numstat", base, tree, "--"])).toString();
  const result: TaskSyncPreview = { ahead: Boolean(stats), base, tree, files: [], added: 0, removed: 0 };
  const patches = includeDiff && stats
    ? syncPatches((await repo.runAsync([...args, "--raw", "-p", "--submodule=short", "-U2", base, tree, "--"])).toString())
    : null;
  let total = 0;
  for (const record of stats.split("\0")) {
    if (!record) continue;
    const [plus, minus, ...name] = record.split("\t");
    const file = name.join("\t");
    const added = Number(plus) || 0, removed = Number(minus) || 0;
    result.files.push(file);
    result.added += added;
    result.removed += removed;
    if (patches) {
      let diff = patches.get(file);
      const cap = Math.min(MAX_FILE_DIFF_CHARS, Math.max(0, MAX_TOTAL_DIFF_CHARS - total));
      if (diff && diff.length > cap) diff = cap ? diff.slice(0, cap) + "\n…" : "…";
      total += diff?.length ?? 0;
      (result.diffs ??= Object.create(null))[file] = { added, removed, ...(diff ? { diff } : {}) };
    }
  }
  result.files.sort();
  return result;
}
