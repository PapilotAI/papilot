/** Local figure files LaTeX may include even when Git ignores them. */
export const LATEX_FIGURE_EXT = /\.(?:pdf|png|jpe?g|svg|eps|webp)$/i;

const SKIP_DIR = new Set([
  ".git",
  "node_modules",
  ".papilot",
  "__pycache__",
  ".venv",
  "venv",
  "_minted",
  "build",
  "dist",
  "out",
  "output",
  ".next",
  ".cache",
  "target",
]);

export function isIgnoredLatexFigurePath(rel: string): boolean {
  if (!rel || rel.endsWith("/")) return false;
  if (!LATEX_FIGURE_EXT.test(rel)) return false;
  const parts = rel.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i].toLowerCase();
    if (SKIP_DIR.has(part) || part.replace(/[. ]+$/, "") === ".git")
      return false;
  }
  return true;
}

export function filterIgnoredLatexFigures(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (!path || seen.has(path) || !isIgnoredLatexFigurePath(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out.sort();
}
