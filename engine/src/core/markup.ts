import path from "node:path";
import { formatOf } from "./config.ts";

/** Source files whose lines are typeset: TeX, Typst and Markdown. */
export const isMarkup = (file: string) => /\.(?:tex|typ|md|markdown)$/i.test(file);

/** The files a Typst file `#include`s, relative to the folder it is in. */
export const typstIncludes = (text: string) =>
  [...text.matchAll(/^[^\n]*?#include\s+"([^"]+)"/gm)].filter((match) => !match[0].includes("//")).map((match) => match[1]);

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
      for (const included of typstIncludes(text)) walk(path.posix.normalize(path.posix.join(path.posix.dirname(file), included)));
  };
  walk(main);
  return [...files].sort();
}
