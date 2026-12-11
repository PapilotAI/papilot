import path from "node:path";
import { formatOf } from "./config.ts";

/** Source files whose lines are typeset: TeX, Typst and Markdown. */
export const isMarkup = (file: string) => /\.(?:tex|typ|md|markdown)$/i.test(file);

/** Typst source with comments (`//`, nested `/* ... *\/`) and raw blocks/spans
 *  blanked to spaces, preserving exact character offsets and line breaks. */
export function typstSource(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++)
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const start = i;
      let ticks = 0;
      while (i < text.length && text[i] === "`") {
        ticks++;
        i++;
      }
      if (ticks === 2) {
        blank(start, i);
        continue;
      }
      const fence = "`".repeat(ticks);
      const close = text.indexOf(fence, i);
      if (close >= 0) {
        i = close + ticks;
        if (ticks >= 3) while (i < text.length && text[i] === "`") i++;
      } else {
        i = text.length;
      }
      blank(start, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      // URL schemes like https:// in markup or strings are not comments.
      if (i > 0 && text[i - 1] === ":") {
        i += 2;
        continue;
      }
      const start = i;
      const nl = text.indexOf("\n", i + 2);
      i = nl >= 0 ? nl : text.length;
      blank(start, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      blank(start, i);
      continue;
    }
    i++;
  }
  return out.join("");
}

/** Matching closing delimiter for `(` (code mode, skips `"..."` and nested `[...]`) or `[` (content mode). */
export function typstBalanced(
  source: string,
  open: number,
  openCh: "(" | "[",
  closeCh: ")" | "]",
): number {
  if (source[open] !== openCh) return -1;
  let depth = 1;
  const code = openCh === "(";
  for (let i = open + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (code && ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (code && ch === "[") {
      const end = typstBalanced(source, i, "[", "]");
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

/** Ranges `[start, end)` of Typst `$ ... $` math spans in comment/raw-blanked source. */
export function typstMathSpans(source: string): [number, number][] {
  const spans: [number, number][] = [];
  const skipString = (at: number) => {
    let j = at + 1;
    while (j < source.length && source[j] !== '"') {
      if (source[j] === "\\") j++;
      j++;
    }
    return j < source.length ? j + 1 : j;
  };
  const scanRange = (from: number, to: number) => {
    let i = from;
    while (i < to) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      // Skip code-mode string literals inside `#func(...)` (e.g. `regex("foo$")`),
      // while still scanning `[...]` content blocks inside those calls for math.
      if (ch === "#") {
        const call = /^#(?:(?:set|show|let)\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*\(/.exec(source.slice(i, to));
        if (call) {
          const open = i + call[0].length - 1;
          const close = typstBalanced(source, open, "(", ")");
          if (close >= 0 && close < to) {
            let j = open + 1;
            while (j < close) {
              if (source[j] === "\\") { j += 2; continue; }
              if (source[j] === '"') { j = skipString(j); continue; }
              if (source[j] === "[") {
                const end = typstBalanced(source, j, "[", "]");
                if (end > j && end <= close) { scanRange(j + 1, end); j = end + 1; continue; }
              }
              j++;
            }
            i = close + 1;
            continue;
          }
        }
        // Skip string literal on `#let name = "..."` lines so `#let s = "$"` never opens math.
        const assign = /^#let\s+[A-Za-z_][A-Za-z0-9_-]*\s*=\s*"/.exec(source.slice(i, to));
        if (assign) {
          i = skipString(i + assign[0].length - 1);
          continue;
        }
      }
      if (ch !== "$") {
        i++;
        continue;
      }
      const start = i++;
      while (i < to) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "$") {
          i++;
          spans.push([start, i]);
          break;
        }
        i++;
      }
    }
  };
  scanRange(0, source.length);
  return spans;
}

const inRanges = (ranges: readonly [number, number][], at: number) => {
  let low = 0,
    high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (ranges[mid][1] <= at) low = mid + 1;
    else if (ranges[mid][0] > at) high = mid - 1;
    else return true;
  }
  return false;
};

/** Splits top-level comma-separated Typst code arguments, respecting strings, `(...)` and `[...]`. */
export function splitTypstArgs(args: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === "\\") { i++; continue; }
    if (ch === '"') {
      i++;
      while (i < args.length && args[i] !== '"') {
        if (args[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "(") {
      const end = typstBalanced(args, i, "(", ")");
      if (end > i) i = end;
      continue;
    }
    if (ch === "[") {
      const end = typstBalanced(args, i, "[", "]");
      if (end > i) i = end;
      continue;
    }
    if (ch === ",") {
      parts.push(args.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(args.slice(start));
  return parts;
}

/** The files a Typst file `#include`s (relative to its folder, or `/...` from the project root). */
export const typstIncludes = (text: string) =>
  [...typstSource(text).matchAll(/(?<![A-Za-z0-9_.-])#include(?:\s*\(\s*|\s+)"([^"]+)"/g)].map(
    (match) => match[1],
  );

/** Local `#import "file.typ"` paths (excluding `@preview/...` / `@local/...` packages).
 *  Pass `codeMode = true` for imported `.typ` library files where `import` has no `#`. */
export const typstLocalImports = (text: string, codeMode = false) => {
  const pattern = codeMode
    ? /(?<![A-Za-z0-9_.-])#?import(?:\s*\(\s*|\s+)"([^"]+)"/g
    : /(?<![A-Za-z0-9_.-])#import(?:\s*\(\s*|\s+)"([^"]+)"/g;
  return [...typstSource(text).matchAll(pattern)]
    .map((match) => match[1])
    .filter((target) => !target.startsWith("@"));
};

/** Bibliography files named in `#bibliography(...)` calls, and whether `full: true` is set. */
export function typstBibliographies(source: string): { paths: string[]; full: boolean } {
  const paths: string[] = [];
  let full = false;
  const call = /(?<![A-Za-z0-9_.-])#?bibliography\s*\(/g;
  for (const match of source.matchAll(call)) {
    const before = source.slice(Math.max(0, match.index - 20), match.index);
    const open = match.index + match[0].length - 1;
    const close = typstBalanced(source, open, "(", ")");
    if (close < 0) continue;
    const args = source.slice(open + 1, close);
    if (/(?:^|[^\w-])set\s+$/.test(before)) {
      if (/(?:^|[,(\s])full\s*:\s*true\b/.test(args)) full = true;
      continue;
    }
    if (/(?:^|[^\w-])(?:show|let)\s+$/.test(before)) continue;
    if (/(?:^|[,(\s])full\s*:\s*true\b/.test(args)) full = true;
    // Find the first positional argument (without a top-level `key:` prefix).
    for (const part of splitTypstArgs(args)) {
      const trimmed = part.trim();
      if (!trimmed || /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(trimmed)) continue;
      if (trimmed.startsWith('"')) {
        const first = /^"((?:\\.|[^"\\])+)"/.exec(trimmed);
        if (first) paths.push(first[1]);
      } else if (trimmed.startsWith("(")) {
        const tupleClose = typstBalanced(trimmed, 0, "(", ")");
        if (tupleClose > 0) {
          for (const item of trimmed.slice(1, tupleClose).matchAll(/"((?:\\.|[^"\\])+)"/g))
            paths.push(item[1]);
        }
      }
      break;
    }
  }
  return { paths, full };
}

/** Label definitions `<name>` attached to Typst elements (not `cite(<key>)` / `ref(<key>)` / `#show <lbl>:` args). */
export function typstLabels(source: string): { name: string; at: number }[] {
  const math = typstMathSpans(source);
  const found: { name: string; at: number }[] = [];
  for (const match of source.matchAll(/<([A-Za-z0-9_\-:.]+)>/g)) {
    const at = match.index;
    const after = at + match[0].length;
    if (inRanges(math, at)) continue;
    if (at > 0 && (source[at - 1] === "\\" || source[at - 1] === "<")) continue;
    if (source[after] === ">") continue;
    // Skip `#show <label>:` rules (label followed by `:` after optional horizontal spaces).
    let next = after;
    while (next < source.length && (source[next] === " " || source[next] === "\t")) next++;
    if (source[next] === ":") continue;
    // O(1) backward scan over whitespace to skip code arguments like `cite(<k>)`, `ref(<k>)`, `target: <k>`, `#show <k>`.
    let prev = at - 1;
    while (prev >= 0 && (source[prev] === " " || source[prev] === "\t" || source[prev] === "\n" || source[prev] === "\r")) prev--;
    if (prev >= 0) {
      const ch = source[prev];
      if (ch === "(" || ch === ",") continue;
      if (ch === ":") {
        // Distinguish named code arg `target: <lbl>` from a heading ending with `:` (`= Methods: <sec:methods>`).
        const lineStart = source.lastIndexOf("\n", prev) + 1;
        const prefix = source.slice(lineStart, prev);
        if (!/^\s*=+[ \t]+/.test(prefix) && /(?:^|[(,]\s*)[A-Za-z_][A-Za-z0-9_-]*\s*$/.test(prefix))
          continue;
      }
      if (prev >= 3 && source.slice(prev - 3, prev + 1) === "show" && (prev === 3 || !/[A-Za-z0-9_-]/.test(source[prev - 4])))
        continue;
    }
    found.push({ name: match[1], at });
  }
  return found;
}

export const isSafeTypstPath = (resolved: string) =>
  Boolean(resolved) && resolved !== ".." && !resolved.startsWith("../") && !path.posix.isAbsolute(resolved);

/** Resolves a Typst include/import path against `fromFile` (POSIX-relative) or `rootDir` when leading `/`. */
export const resolveTypstPath = (fromFile: string, target: string, rootDir = "") =>
  target.startsWith("/")
    ? path.posix.normalize(
        rootDir && rootDir !== "."
          ? path.posix.join(rootDir, target.replace(/^\/+/, ""))
          : target.replace(/^\/+/, ""),
      )
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), target));

/** Resolves a Typst path safely within the repository, supporting `/...` against repo root or `main`'s folder. */
export function resolveTypstTarget(
  read: (file: string) => string | null | undefined,
  fromFile: string,
  target: string,
  main: string,
): string | null {
  const primary = resolveTypstPath(fromFile, target);
  if (!target.startsWith("/")) return isSafeTypstPath(primary) ? primary : null;
  if (isSafeTypstPath(primary) && read(primary) != null) return primary;
  const mainDir = path.posix.dirname(main);
  if (mainDir && mainDir !== ".") {
    const underMain = resolveTypstPath(fromFile, target, mainDir);
    if (isSafeTypstPath(underMain) && read(underMain) != null) return underMain;
  }
  return isSafeTypstPath(primary) ? primary : null;
}

/** The files the body of a Typst or Markdown document reads, from its root
 *  document; null for TeX, whose inputs tex-source.ts follows. */
export function markupBodyFiles(read: (file: string) => string | null | undefined, main: string) {
  const format = formatOf(main);
  if (format === "latex") return null;
  const files = new Set<string>();
  const walk = (file: string) => {
    if (!isSafeTypstPath(file) || files.has(file)) return;
    const text = read(file);
    if (text == null) return;
    files.add(file);
    if (format === "typst")
      for (const included of typstIncludes(text)) {
        const target = resolveTypstTarget(read, file, included, main);
        if (target) walk(target);
      }
  };
  walk(main);
  return [...files].sort();
}
