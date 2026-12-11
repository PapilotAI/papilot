// Helpers for showing a Markdown document as a page whose parts know where
// they are in the source. Plain functions, shared by the workspace's page and
// the review's, which each render with react-markdown.

interface Point { line: number; offset?: number }
interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start: Point; end: Point };
  children?: HastNode[];
}
export type SourceRange = { start: number; end: number };

/** 1-based end line of YAML front matter, or 0 when the document has none. */
export function frontMatterEndLine(text: string): number {
  const match = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return 0;
  const trimmed = match[0].replace(/\r?\n$/, "");
  return trimmed.split(/\r?\n/).length;
}

/** YAML front matter configures other tools; it is not part of the text. Its
 *  lines are blanked rather than removed so that line numbers stay true. */
export function withoutFrontMatter(text: string) {
  const match = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? match[0].replace(/[^\n]/g, "") + text.slice(match[0].length) : text;
}

// Code is never mathematics: fenced blocks, then inline code spans.
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/;
export const hasMath = (text: string) => text.split(CODE).some((part, index) => index % 2 === 0 && /\$|\\\(|\\\[/.test(part));

// remark-math reads dollar delimiters. LaTeX's \[…\] on lines of its own
// becomes a $$ block at the same indentation, so lists and quotes keep their
// structure; within a line it becomes $$…$$, and \(…\) becomes $…$. A doubled
// backslash, as in the line break \\[4pt], is not a delimiter.
// A document keeps its line numbers, which its page maps to the source: its
// one-line displays become $$…$$ in place instead of blocks of their own.
export function normalizeMath(text: string, keepLines = false) {
  return text.split(CODE).map((part, index) => index % 2 ? part : literalDollars((keepLines ? part : part
    .replace(/(^|\n)([ \t]*)\\\[((?:(?!\\\]|\n[ \t]*\n)[\s\S])+?)\\\][ \t]*(?=\n|$)/g, (_, start: string, indent: string, body: string) => `${start}${indent}$$\n${displayLines(body, indent)}\n${indent}$$`))
    .replace(/(?<!\\)\\\[((?:(?!\\\])[^\n])+?)\\\]/g, (_, body: string) => `$$${body.trim()}$$`)
    .replace(/(?<!\\)\\\(((?:(?!\\\))[^\n])+?)\\\)/g, (_, body: string) => `$${body.trim()}$`))).join("");
}

function displayLines(body: string, indent: string) {
  const lines = body.split("\n");
  if (!lines[0].trim()) lines.shift(); else lines[0] = indent + lines[0].trim();
  if (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop(); else lines[lines.length - 1] = lines[lines.length - 1].trimEnd();
  return lines.join("\n");
}

// Single dollars pair as in Pandoc: the opening one comes before a non-space,
// and the next dollar closes it if it follows a non-space and precedes no
// digit. Any other dollar, such as a price, is escaped and stays literal.
function literalDollars(text: string) {
  let out = "";
  for (let i = 0; i < text.length;) {
    if (text[i] === "\\") { out += text.slice(i, i + 2); i += 2; continue; }
    if (text[i] !== "$") { out += text[i++]; continue; }
    if (text[i + 1] === "$") {
      const end = text.indexOf("$$", i + 2);
      out += text.slice(i, end < 0 ? i + 2 : end + 2); i = end < 0 ? i + 2 : end + 2; continue;
    }
    let close = -1;
    if (/\S/.test(text[i + 1] || "")) for (let j = i + 1; j < text.length; j++) {
      if (text[j] === "\\") { j++; continue; }
      if (text.startsWith("\n\n", j)) break;
      if (text[j] === "$") { if (text[j + 1] !== "$" && /\S/.test(text[j - 1]) && !/\d/.test(text[j + 1] || "")) close = j; break; }
    }
    if (close < 0) { out += "\\$"; i++; } else { out += text.slice(i, close + 1); i = close + 1; }
  }
  return out;
}

// The blocks a reader can point at. Each names the source lines it came from
// (1-based, inclusive), which is all a click needs to open the source.
const BLOCKS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre", "table", "tr", "hr", "ul", "ol", "dl", "div"]);

/** A rehype plugin marking each block with its source lines, counted from `first`. */
export function sourceLines(first = 1) {
  const shift = first - 1;
  const mark = (node: HastNode) => {
    if (node.type === "element" && node.tagName && BLOCKS.has(node.tagName) && node.position) {
      const start = node.position.start.line + shift;
      node.properties = { ...node.properties, dataLine: `${start}-${Math.max(start, node.position.end.line + shift)}` };
    }
    node.children?.forEach(mark);
  };
  return () => (tree: HastNode) => mark(tree);
}

const INLINE_MARKS = new Set(["strong", "em", "del", "code", "a"]);

function isMathElement(node: HastNode): boolean {
  if (node.type !== "element") return false;
  const classes = node.properties?.className;
  const list = Array.isArray(classes) ? classes : typeof classes === "string" ? classes.split(/\s+/) : [];
  return list.includes("language-math") || list.includes("math-inline") || list.includes("math-display");
}

/** A rehype plugin that runs BEFORE `rehype-katex` to wrap changed math nodes
 *  in a `data-changed` container before KaTeX replaces their HAST nodes. */
export function markMathRanges(ranges: SourceRange[], tag: "ins" | "del") {
  const hitsSpan = (start: number, end: number) => ranges.some((range) => range.start < end && range.end > start);
  const visit = (node: HastNode) => {
    if (!node.children) return;
    node.children = node.children.map((child): HastNode => {
      if (child.type !== "element") return child;
      const start = child.position?.start.offset, end = child.position?.end.offset;
      const mathBlock = child.tagName === "pre" && child.children?.length === 1 && isMathElement(child.children[0]);
      if ((mathBlock || isMathElement(child)) && start !== undefined && end !== undefined && hitsSpan(start, end)) {
        return {
          type: "element",
          tagName: mathBlock ? "div" : "span",
          properties: { dataChanged: tag },
          children: [child],
        };
      }
      visit(child);
      return child;
    });
  };
  return () => (tree: HastNode) => { if (ranges.length) visit(tree); };
}

/** A rehype plugin wrapping the rendered text of source ranges in `tag`. Text
 *  printed exactly as written is cut at the range's edges; text that differs
 *  from its source, such as an escape, is marked whole when a range touches it.
 *  Inline formatting whose syntax markers changed is marked with `data-changed`. */
export function markRanges(ranges: SourceRange[], tag: "ins" | "del") {
  const hitsSpan = (start: number, end: number) => ranges.some((range) => range.start < end && range.end > start);
  const visit = (node: HastNode) => {
    if (node.type === "element" && node.tagName && INLINE_MARKS.has(node.tagName) && node.position?.start.offset !== undefined && node.position?.end.offset !== undefined) {
      const nodeStart = node.position.start.offset, nodeEnd = node.position.end.offset;
      const firstChildStart = node.children?.[0]?.position?.start.offset ?? nodeEnd;
      const lastChildEnd = node.children?.at(-1)?.position?.end.offset ?? nodeStart;
      // Only mark formatting syntax edits that touch the wrapper's markers
      // (such as adding `**` around unchanged words or changing a link target).
      if ((firstChildStart > nodeStart && hitsSpan(nodeStart, firstChildStart)) || (nodeEnd > lastChildEnd && hitsSpan(lastChildEnd, nodeEnd))) {
        node.properties = { ...node.properties, dataChanged: tag };
      }
    }
    if (!node.children) return;
    node.children = node.children.flatMap((child): HastNode[] => {
      if (child.type !== "text") { visit(child); return [child]; }
      const from = child.position?.start.offset, to = child.position?.end.offset, value = child.value ?? "";
      if (from === undefined || to === undefined) return [child];
      const hits = ranges.filter((range) => range.start < to && range.end > from);
      if (!hits.length) return [child];
      // The spaces at a mark's edges stay outside it.
      const wrap = (text: string): HastNode[] => {
        const core = text.trim();
        if (!core) return [{ type: "text", value: text }];
        const lead = text.slice(0, text.indexOf(core)), trail = text.slice(lead.length + core.length);
        return [...(lead ? [{ type: "text", value: lead }] : []), { type: "element", tagName: tag, properties: {}, children: [{ type: "text", value: core }] }, ...(trail ? [{ type: "text", value: trail }] : [])];
      };
      if (to - from !== value.length) return wrap(value);
      const cuts = new Set([0, value.length]);
      for (const range of hits) { cuts.add(Math.max(0, range.start - from)); cuts.add(Math.min(value.length, range.end - from)); }
      const points = [...cuts].sort((a, b) => a - b), parts: HastNode[] = [];
      for (let k = 0; k + 1 < points.length; k++) {
        const text = value.slice(points[k], points[k + 1]), at = from + points[k];
        if (!text) continue;
        parts.push(...(hits.some((range) => range.start <= at && range.end > at) ? wrap(text) : [{ type: "text", value: text }]));
      }
      return parts;
    });
  };
  return () => (tree: HastNode) => visit(tree);
}

/** The whole blocks around lines `start`–`end` (1-based, inclusive): the text
 *  up to the blank lines that separate a block from its neighbours, keeping
 *  fenced code blocks and multi-line `$$` math blocks intact across blank lines. */
export function blockSpan(text: string, start: number, end: number) {
  const lines = text.split("\n"), blank = (k: number) => !lines[k]?.trim();
  const fenced: [number, number][] = [];
  let open: { marker: string; start: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (!open) {
      const code = trimmed.match(/^(`{3,}|~{3,})/);
      if (code) { open = { marker: code[1], start: i }; continue; }
      if (/^\$\$[ \t]*$/.test(trimmed)) { open = { marker: "$$", start: i }; continue; }
    } else if (open.marker === "$$") {
      if (/^\$\$[ \t]*$/.test(trimmed)) { fenced.push([open.start, i]); open = null; }
    } else if (trimmed.startsWith(open.marker) && new RegExp(`^${open.marker[0]}{${open.marker.length},}[ \\t]*$`).test(trimmed)) {
      fenced.push([open.start, i]); open = null;
    }
  }
  if (open) fenced.push([open.start, lines.length - 1]);
  const expandFences = (lo: number, hi: number): [number, number] => {
    let a = lo, b = hi, changed = true;
    while (changed) {
      changed = false;
      for (const [fStart, fEnd] of fenced) {
        if (fStart <= b && fEnd >= a && (fStart < a || fEnd > b)) {
          a = Math.min(a, fStart); b = Math.max(b, fEnd); changed = true;
        }
      }
    }
    return [a, b];
  };
  let [first, last] = expandFences(
    Math.max(0, Math.min(start, lines.length) - 1),
    Math.max(0, Math.min(end, lines.length) - 1),
  );
  if (last < first) last = first;
  const insideFence = (k: number) => fenced.some(([fStart, fEnd]) => k >= fStart && k <= fEnd);
  // Trim separator blank lines at the edges of the changed range before
  // expanding outward, so an insertion/deletion that includes its separating
  // blank line never pulls in an untouched neighbouring paragraph.
  while (first < last && blank(first) && !insideFence(first)) first++;
  while (last > first && blank(last) && !insideFence(last)) last--;
  if (!(blank(first) && first === last && !insideFence(first))) {
    while (first > 0 && (!blank(first - 1) || insideFence(first - 1))) {
      first--;
      [first, last] = expandFences(first, last);
    }
    while (last + 1 < lines.length && (!blank(last + 1) || insideFence(last + 1))) {
      last++;
      [first, last] = expandFences(first, last);
    }
  }
  while (first < last && blank(first) && !insideFence(first)) first++;
  while (last > first && blank(last) && !insideFence(last)) last--;
  const offset = lines.slice(0, first).reduce((sum, line) => sum + line.length + 1, 0);
  const slice = lines.slice(first, last + 1).join("\n");
  return { text: blank(first) && first === last ? "" : slice, line: first + 1, offset };
}
