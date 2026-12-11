import path from "node:path";
import { formatOf } from "./config.ts";

/** Source files whose lines are typeset: TeX, Typst and Markdown. */
export const isMarkup = (file: string) => /\.(?:tex|typ|md|markdown)$/i.test(file);

/** The files a Typst file `#include`s (relative to its folder, or `/...` from the project root). */
export const typstIncludes = (text: string) =>
  [...text.matchAll(/^[^\n]*?#include(?:\s*\(\s*|\s+)"([^"]+)"/gm)].filter((match) => !match[0].includes("//")).map((match) => match[1]);

/** Resolves a Typst include/import path against `fromFile` (POSIX-relative) or project root when leading `/`. */
export const resolveTypstPath = (fromFile: string, target: string) =>
  target.startsWith("/") ? path.posix.normalize(target.replace(/^\/+/, "")) : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), target));

/** The files the body of a Typst or Markdown document reads, from its root
 *  document; null for TeX, whose inputs tex-source.ts follows. */
export function markupBodyFiles(read: (file: string) => string | null | undefined, main: string) {
  const format = formatOf(main);
  if (format === "latex") return null;
  const files = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    const text = read(file);
    if (text == null) return;
    files.add(file);
    if (format === "typst")
      for (const included of typstIncludes(text)) walk(resolveTypstPath(file, included));
  };
  walk(main);
  return [...files].sort();
}
