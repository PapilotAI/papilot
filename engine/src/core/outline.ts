import { createHash } from "node:crypto";
import { formatOf } from "./config.ts";
import {
  resolveTypstTarget,
  splitTypstArgs,
  typstBalanced,
  typstMathSpans,
  typstSource,
} from "./markup.ts";
import { resolveSourceInput } from "./tex-source.ts";
import type { Heading, Ranges, SectionRef, Span } from "../types.ts";
const LEVELS: Record<string, number> = {
  part: 0,
  chapter: 1,
  addchap: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
};
const COMMAND =
  /^\s*\\(part|chapter|addchap|section|subsection|subsubsection|input|include|subfile|import|appendix|mainmatter|frontmatter|backmatter)\b(\*)?/;
export const stripComments = (text: string) =>
  text.replace(/(?<!\\)%[^\n]*/g, "");
export function sourceLines(text: string) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
export function argument(
  text: string,
  position: number,
): [string | null, number] {
  while (/\s/.test(text[position] ?? "") && position < text.length) position++;
  if (text[position] === "[") {
    const end = text.indexOf("]", position);
    return end < 0 ? [null, position] : argument(text, end + 1);
  }
  if (text[position] !== "{") return [null, position];
  let depth = 1;
  const begin = ++position;
  for (; position < text.length; position++) {
    if (text[position] === "\\") {
      position++;
      continue;
    }
    if (text[position] === "{") depth++;
    else if (text[position] === "}" && --depth === 0)
      return [text.slice(begin, position), position + 1];
  }
  return [null, position];
}
export function plainTitle(value: string) {
  return value
    .replace(/\\(?:linebreak|newline)\b(?:\[[^\]]*\])?/g, " ")
    .replace(/\\texorpdfstring\{([^{}]*)\}\{([^{}]*)\}/g, "$2")
    .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?\{([^{}]*)\}/g, "$1")
    .replace(/[{}]/g, "")
    .replaceAll("~", " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function compactRanges(points: Record<string, Set<number>>): Ranges {
  return Object.fromEntries(
    Object.entries(points).map(([file, lines]) => {
      const spans: Span[] = [];
      for (const line of [...lines].sort((a, b) => a - b)) {
        const last = spans.at(-1);
        if (last && line <= last[1] + 1) last[1] = line;
        else spans.push([line, line]);
      }
      return [file, spans];
    }),
  );
}

export function plainTypstTitle(value: string) {
  return value
    .replace(/<[A-Za-z0-9_\-:.]+>/g, "")
    .replace(/#(?:emph|strong|underline|strike|smallcaps|highlight|sub|super|text)\b(?:\([^)]*\))?\[([^\]]*)\]/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, "$1")
    .replace(/\\([*_$#@<>\\~])/g, "$1")
    .replaceAll("~", " ")
    .replace(/\s+/g, " ")
    .trim();
}

const TYPST_KIND = (depth: number) =>
  depth === 1 ? "section" : depth === 2 ? "subsection" : depth === 3 ? "subsubsection" : "heading";

function parseTypstHeadingCall(joined: string, start: number) {
  let at = start;
  while (at < joined.length && /[ \t]/.test(joined[at])) at++;
  let depth = 1;
  let numbered = true;
  let outlined = true;
  let title: string | null = null;
  if (joined[at] === "(") {
    const close = typstBalanced(joined, at, "(", ")");
    if (close < 0) return null;
    const args = joined.slice(at + 1, close);
    for (const part of splitTypstArgs(args)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const named = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*([\s\S]*)$/.exec(trimmed);
      if (named) {
        const k = named[1], v = named[2].trim();
        if (k === "level" && /^\d+$/.test(v)) depth = Math.max(1, Number(v));
        else if (k === "numbering" && /^none\b/.test(v)) numbered = false;
        else if (k === "outlined" && /^false\b/.test(v)) outlined = false;
        continue;
      }
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) title = trimmed.slice(1, -1);
      else if (trimmed.startsWith('"') && trimmed.endsWith('"')) title = trimmed.slice(1, -1);
    }
    at = close + 1;
    while (at < joined.length && /[ \t]/.test(joined[at])) at++;
  }
  if (joined[at] === "[") {
    const close = typstBalanced(joined, at, "[", "]");
    if (close < 0) return null;
    title = joined.slice(at + 1, close);
    at = close + 1;
  }
  if (title === null) return null;
  return { depth, numbered, outlined, title, end: at };
}

function buildTypstOutline(
  read: (file: string) => string | null | undefined,
  main: string,
) {
  type Draft = Omit<Heading, "number" | "ranges" | "files"> & {
    points: Record<string, Set<number>>;
    counters: number[] | null;
  };
  const nodes: Draft[] = [],
    stack: Draft[] = [],
    warnings: string[] = [],
    used = new Set<string>();
  const counters = [0, 0, 0, 0, 0, 0, 0];
  const record = (file: string, line: number, root: boolean) => {
    if (root && (!stack.length || stack.at(-1)!.file !== file)) return;
    for (const node of stack) (node.points[file] ??= new Set()).add(line);
  };
  const walk = (file: string, active: string[] = []) => {
    if (active.includes(file)) {
      warnings.push("Circular input: " + file);
      return;
    }
    const text = read(file);
    if (text == null) {
      warnings.push("Input not found: " + file);
      return;
    }
    const root = file === main,
      cleaned = typstSource(text),
      mathSpans = typstMathSpans(cleaned),
      lines = sourceLines(cleaned),
      lineStarts: number[] = [];
    for (let pos = 0, k = 0; k < lines.length; k++) {
      lineStarts.push(pos);
      pos += lines[k].length + 1;
    }
    const inMath = (offset: number) => {
      let low = 0, high = mathSpans.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (mathSpans[mid][1] <= offset) low = mid + 1;
        else if (mathSpans[mid][0] > offset) high = mid - 1;
        else return true;
      }
      return false;
    };
    const first = lines.findIndex((line) => line.trim()),
      opening = first >= 0 && !inMath(lineStarts[first]) ? /^\s*(=+)[ \t]+\S/.exec(lines[first]) : null;
    const prefix = opening ? first : 0;
    if (prefix) {
      const openingLevel = opening![1].length + 1;
      while (stack.length && stack.at(-1)!.level >= openingLevel) stack.pop();
    }
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const includeMatch = /^\s*#include(?:\s*\(\s*|\s+)"([^"]+)"/.exec(line);
      if (includeMatch) {
        if (!root) record(file, i + 1, root);
        const child = resolveTypstTarget(read, file, includeMatch[1], main);
        if (child) walk(child, [...active, file]);
        else warnings.push(`Dynamic input needs manual review: ${file}:${i + 1}`);
        i++;
        continue;
      }

      let depth = 0,
        rawTitle: string | null = null,
        isNumbered = true,
        outlined = true,
        consumed = 1,
        rest = "";

      if (!inMath(lineStarts[i])) {
        const eq = /^\s*(=+)[ \t]+(.+?)\s*$/.exec(line);
        if (eq) {
          depth = eq[1].length;
          rawTitle = eq[2];
          rest = eq[2];
        } else {
          const call = /^\s*#heading\b/.exec(line);
          if (call) {
            const joined = lines.slice(i).join("\n");
            const parsed = parseTypstHeadingCall(joined, call[0].length);
            if (parsed) {
              depth = parsed.depth;
              rawTitle = parsed.title;
              isNumbered = parsed.numbered;
              outlined = parsed.outlined;
              consumed = joined.slice(0, parsed.end).split("\n").length;
              rest = joined.slice(parsed.end).split("\n")[0];
            }
          }
        }
      }

      if (rawTitle === null || !outlined) {
        if (i >= prefix) record(file, i + 1, root);
        i++;
        continue;
      }

      const level = depth + 1;
      while (counters.length <= level) counters.push(0);
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();

      const labels = [...rest.matchAll(/<([A-Za-z0-9_\-:.]+)>/g)].map((m) => m[1]);
      for (const following of lines.slice(i + consumed, i + consumed + 4)) {
        if (!following.trim()) continue;
        const found = /^\s*<([A-Za-z0-9_\-:.]+)>\s*$/.exec(following);
        if (!found) break;
        labels.push(found[1]);
      }

      const title = plainTypstTitle(rawTitle);
      const kind = TYPST_KIND(depth);
      const label = labels.find((l) => !/^sec:\d/.test(l)) ?? labels[0];
      let id = label ? "label:" + label : `${file}#${kind}:${title}`;
      if (used.has(id))
        id += ":" + createHash("sha256").update(`${file}:${i}`).digest("hex").slice(0, 8);
      used.add(id);

      if (isNumbered) {
        counters[level]++;
        counters.fill(0, level + 1);
      }

      const node: Draft = {
        id,
        title,
        kind,
        level,
        file,
        line: i + 1,
        parent: stack.at(-1)?.id ?? null,
        labels,
        points: {},
        counters: isNumbered ? [...counters] : null,
      };
      nodes.push(node);
      stack.push(node);
      if (i === prefix)
        for (let k = 0; k < prefix; k++) record(file, k + 1, root);
      for (let k = 0; k < consumed; k++) record(file, i + k + 1, root);
      i += consumed;
    }
  };
  walk(main);
  const top = 2;
  const headings: Heading[] = nodes.map(({ counters: counts, points, ...node }) => {
    const number =
      counts && node.level >= top
        ? counts.slice(top, node.level + 1).join(".")
        : "";
    const ranges = compactRanges(points);
    return { ...node, number, ranges, files: Object.keys(ranges).sort() };
  });
  return {
    nodes: headings,
    warnings,
    signature: createHash("sha256")
      .update(JSON.stringify(headings))
      .digest("hex")
      .slice(0, 20),
  };
}

export function buildOutline(
  read: (file: string) => string | null | undefined,
  main: string,
) {
  if (formatOf(main) === "typst") return buildTypstOutline(read, main);
  type Draft = Omit<Heading, "number" | "ranges" | "files"> & {
    points: Record<string, Set<number>>;
    counters: number[] | null;
    appendix: boolean;
  };
  const nodes: Draft[] = [],
    stack: Draft[] = [],
    warnings: string[] = [],
    used = new Set<string>();
  const counters = [0, 0, 0, 0, 0];
  let appendix = false,
    numbered = true;
  const record = (file: string, line: number, root: boolean) => {
    if (root && (!stack.length || stack.at(-1)!.file !== file)) return;
    for (const node of stack) (node.points[file] ??= new Set()).add(line);
  };
  const walk = (file: string, active: string[] = [], importDirs: readonly string[] = []) => {
    if (active.includes(file)) {
      warnings.push("Circular input: " + file);
      return;
    }
    const text = read(file);
    if (text == null) {
      warnings.push("Input not found: " + file);
      return;
    }
    const root = file === main,
      lines = sourceLines(stripComments(text)),
      first = lines.findIndex((line) => line.trim()),
      opening = first >= 0 ? lines[first].match(COMMAND) : null;
    const prefix = opening && opening[1] in LEVELS ? first : 0;
    if (prefix)
      while (stack.length && stack.at(-1)!.level >= LEVELS[opening![1]])
        stack.pop();
    let inDocument = !root,
      verbatim: string | null = null,
      i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!inDocument) {
        inDocument = line.includes("\\begin{document}");
        i++;
        continue;
      }
      if (root && line.includes("\\end{document}")) break;
      const environment = line.match(
        /\\begin\{(verbatim\*?|Verbatim\*?|lstlisting|minted|comment)\}/,
      );
      if (environment) verbatim = environment[1];
      if (verbatim) {
        record(file, i + 1, root);
        if (line.includes("\\end{" + verbatim + "}")) verbatim = null;
        i++;
        continue;
      }
      const match = line.match(COMMAND);
      if (!match) {
        if (i >= prefix) record(file, i + 1, root);
        i++;
        continue;
      }
      const command = match[1];
      if (
        ["mainmatter", "frontmatter", "backmatter", "appendix"].includes(
          command,
        )
      ) {
        if (command === "appendix") {
          appendix = true;
          counters.fill(0, 1);
        } else numbered = command === "mainmatter";
        i++;
        continue;
      }
      const joined = lines.slice(i).join("\n"),
        start = match[0].length,
        star = command === "import" && !match[2] ? /^\s*\*/.exec(joined.slice(start))?.[0] : undefined,
        [first, firstEnd] = argument(joined, start + (star?.length ?? 0)),
        [value, end] = command === "import" ? argument(joined, firstEnd) : [first, firstEnd];
      if (first === null || value === null) {
        warnings.push(`Could not parse ${file}:${i + 1}`);
        i++;
        continue;
      }
      const consumed = joined.slice(0, end).split("\n").length;
      if (["input", "include", "subfile", "import"].includes(command)) {
        if (!root) record(file, i + 1, root);
        const child = resolveSourceInput(read, main, value, command === "import" ? first : undefined, importDirs);
        if (child) walk(child.file, [...active, file], child.importDirs);
        else
          warnings.push(`Dynamic input needs manual review: ${file}:${i + 1}`);
        i += consumed;
        continue;
      }
      const level = LEVELS[command];
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      const rest = joined.slice(end).split("\n")[0],
        labels = [...rest.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1]);
      for (const following of lines.slice(i + consumed, i + consumed + 8)) {
        if (!following.trim()) continue;
        const found = following.match(/^\s*\\label\{([^}]+)\}\s*$/);
        if (!found) break;
        labels.push(found[1]);
      }
      const label = labels.find((l) => !/^sec:\d/.test(l)) ?? labels[0];
      let id = label
        ? "label:" + label
        : `${file}#${command}:${plainTitle(value)}`;
      if (used.has(id))
        id +=
          ":" +
          createHash("sha256").update(`${file}:${i}`).digest("hex").slice(0, 8);
      used.add(id);
      // KOMA-Script's addchap never advances the chapter counter.
      const isNumbered =
        command !== "addchap" && !match[2] && (numbered || level === 0);
      if (isNumbered) {
        counters[level]++;
        if (level) counters.fill(0, level + 1);
      }
      const node: Draft = {
        id,
        title: plainTitle(value),
        kind: command === "addchap" ? "chapter" : command,
        level,
        file,
        line: i + 1,
        parent: stack.at(-1)?.id ?? null,
        labels,
        points: {},
        counters: isNumbered ? [...counters] : null,
        appendix,
      };
      nodes.push(node);
      stack.push(node);
      if (i === prefix)
        for (let k = 0; k < prefix; k++) record(file, k + 1, root);
      for (let k = 0; k < consumed; k++) record(file, i + k + 1, root);
      i += consumed;
    }
  };
  walk(main);
  const top = nodes.some((n) => n.kind === "chapter") ? 1 : 2;
  const headings: Heading[] = nodes.map(
    ({ counters: counts, appendix, points, ...node }) => {
      let number = "";
      if (counts && !(node.level > 0 && node.level < top)) {
        const first =
          appendix && counts[top] >= 1 && counts[top] <= 26
            ? String.fromCharCode(64 + counts[top])
            : String(counts[top]);
        number =
          node.level === 0
            ? String(counts[0])
            : [first, ...counts.slice(top + 1, node.level + 1)].join(".");
      }
      const ranges = compactRanges(points);
      return { ...node, number, ranges, files: Object.keys(ranges).sort() };
    },
  );
  return {
    nodes: headings,
    warnings,
    signature: createHash("sha256")
      .update(JSON.stringify(headings))
      .digest("hex")
      .slice(0, 20),
  };
}
export function selectedRanges(
  nodes: Heading[],
  ids: string[],
): [Ranges, SectionRef[]] {
  const selected = nodes.filter((n) => ids.includes(n.id));
  if (selected.length !== new Set(ids).size)
    throw new Error("The outline changed; select the sections again.");
  const points: Record<string, Set<number>> = {};
  for (const node of selected)
    for (const [file, spans] of Object.entries(node.ranges))
      for (const [a, b] of spans)
        for (let i = a; i <= b; i++) (points[file] ??= new Set()).add(i);
  return [
    compactRanges(points),
    selected.map(({ id, number, title }) => ({ id, number, title })),
  ];
}
export function resolveSections(nodes: Heading[], selectors: string[]) {
  return [
    ...new Set(
      selectors.map((selector) => {
        const key = selector.trim(),
          label = key.startsWith("label:") ? key : "label:" + key;
        let matches = nodes.filter(
          (n) => n.id === key || n.number === key || n.id === label,
        );
        if (!matches.length)
          matches = nodes.filter(
            (n) => n.title.toLocaleLowerCase() === key.toLocaleLowerCase(),
          );
        if (matches.length !== 1)
          throw new Error(
            `Section ${JSON.stringify(selector)} matches ${matches.length} headings. Use a section number, exact title, or label.`,
          );
        return matches[0].id;
      }),
    ),
  ];
}
export function covers(spans: Span[], start: number, end: number) {
  let reached = start - 1;
  for (const [a, b] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (a > reached + 1) break;
    reached = Math.max(reached, b);
  }
  return reached >= end;
}
export function deepestNode(
  nodes: Heading[],
  file: string,
  start: number,
  end: number,
) {
  return (
    nodes
      .filter((n) => covers(n.ranges[file] ?? [], start, end))
      .sort((a, b) => b.level - a.level)[0] ?? null
  );
}
