import { memo, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import type { Unit } from "../types.ts";
import { wordDiff } from "./model.ts";
import { blockSpan, frontMatterEndLine, markMathRanges, markRanges, normalizeMath, sourceLines, withoutFrontMatter, type SourceRange } from "./markdown-source.ts";
import { t } from "./i18n.ts";

// Only web and mail links, and links within the page, are followed.
const urlTransform = (url: string) => /^(?:https?:\/\/|mailto:|#)/i.test(url) || (!/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith("//")) ? url : "";
const isLocalImage = (src?: string): src is string => {
  const trimmed = src?.trim() ?? "";
  return Boolean(trimmed) && !trimmed.startsWith("/") && !trimmed.startsWith("\\") && !trimmed.startsWith("//") && !trimmed.startsWith("#") && !/^[a-z][a-z\d+.-]*:/i.test(trimmed);
};

function ReviewImage({ src, alt, title, file }: { src?: string; alt?: string; title?: string; file: string }) {
  const url = isLocalImage(src) ? `manuscript/asset?path=${encodeURIComponent(src)}&doc=${encodeURIComponent(file)}` : null;
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [url]);
  if (!url || broken) return <span className="markdown-image">{alt}</span>;
  return <img src={url} alt={alt ?? ""} title={title} loading="lazy" decoding="async" onError={() => setBroken(true)}/>;
}

function buildComponents(file: string) {
  return {
    // Relative links point beside the author's file, which is not served here.
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => href && /^(?:https?:\/\/|mailto:)/i.test(href) ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>,
    img: ({ src, alt, title }: { src?: string; alt?: string; title?: string }) => <ReviewImage src={src} alt={alt} title={title} file={file}/>,
  };
}

/** The edited words of each side, as ranges of that side's text. */
export function editedRanges(before: string, after: string) {
  const removed: SourceRange[] = [], added: SourceRange[] = [];
  // The words only, not the spaces around them.
  const words = (text: string, at: number): SourceRange[] => {
    const start = text.length - text.trimStart().length, end = text.trimEnd().length;
    return end > start ? [{ start: at + start, end: at + end }] : [];
  };
  let a = 0, b = 0;
  for (const part of wordDiff(before, after)) {
    const length = part.text.length;
    if (part.type === "del") { removed.push(...words(part.text, a)); a += length; }
    else if (part.type === "ins") { added.push(...words(part.text, b)); b += length; }
    else { a += length; b += length; }
  }
  return { removed, added };
}

const Side = memo(function Side({ text, line, ranges, side, file }: { text: string; line: number; ranges: SourceRange[]; side: "before" | "after"; file: string }) {
  const tag = side === "before" ? "del" : "ins";
  const rehype = useMemo(() => [markMathRanges(ranges, tag), [rehypeKatex, { strict: "ignore", trust: false }] as [typeof rehypeKatex, { strict: string; trust: boolean }], sourceLines(line), markRanges(ranges, tag)], [line, ranges, tag]);
  const components = useMemo(() => buildComponents(file), [file]);
  return <div className={`side ${side} markdown-side`} aria-label={side === "before" ? t("Before") : t("After")}>
    {text ? <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={rehype} urlTransform={urlTransform} components={components}>{text}</ReactMarkdown>
      : <p className="markdown-empty">{side === "before" ? t("Not in the earlier version.") : t("Removed.")}</p>}
  </div>;
});

/** A change to a Markdown document: the whole blocks it touches, before and
 *  after, rendered, with the edited words marked. */
export function MarkdownChange({ sides, units, resolved }: {
  sides: { file: string; before: string; after: string }; units: Unit[]; resolved?: "before" | "after" | "mixed";
}) {
  const shown = useMemo(() => {
    const text = units.filter((unit) => unit.kind === "text" && unit.file === sides.file);
    if (!text.length) return null;
    const oldStart = Math.min(...text.map((u) => u.old_start)), oldEnd = Math.max(...text.map((u) => u.old_end));
    const newStart = Math.min(...text.map((u) => u.new_start)), newEnd = Math.max(...text.map((u) => u.new_end));
    const rawBefore = sides.before.replace(/\r\n?/g, "\n"), rawAfter = sides.after.replace(/\r\n?/g, "\n");
    // Hide YAML front matter just like DocumentView, unless this change edits it directly.
    const touchesFrontMatter = oldStart <= frontMatterEndLine(rawBefore) || newStart <= frontMatterEndLine(rawAfter);
    const beforeSource = touchesFrontMatter ? rawBefore : withoutFrontMatter(rawBefore);
    const afterSource = touchesFrontMatter ? rawAfter : withoutFrontMatter(rawAfter);
    const spanEnd = (span: { text: string; line: number }) => span.line + span.text.split("\n").length - 1;
    const allOps = text.flatMap((u) => u.ops ?? []);
    const onlyInserted = text.every((u) => u.status === "added" || (u.old_text === "" && (u.ops ?? []).every((op) => op[1] === op[2]))) && allOps.length > 0;
    const onlyDeleted = text.every((u) => u.status === "deleted" || (u.new_text === "" && (u.ops ?? []).every((op) => op[3] === op[4]))) && allOps.length > 0;
    let beforeSpan = blockSpan(beforeSource, oldStart, oldEnd);
    let afterSpan = blockSpan(afterSource, newStart, newEnd);
    // Pure whole-block insertions/deletions have a clamped 1-line anchor on the
    // empty side; do not pull an untouched neighbouring paragraph into the diff.
    if (onlyInserted && (!afterSpan.text || (afterSpan.line >= newStart && spanEnd(afterSpan) <= newEnd))) {
      beforeSpan = { text: "", line: oldStart, offset: 0 };
    } else if (onlyDeleted && (!beforeSpan.text || (beforeSpan.line >= oldStart && spanEnd(beforeSpan) <= oldEnd))) {
      afterSpan = { text: "", line: newStart, offset: 0 };
    }
    const beforeText = normalizeMath(beforeSpan.text, true);
    const afterText = normalizeMath(afterSpan.text, true);
    return {
      before: { ...beforeSpan, text: beforeText },
      after: { ...afterSpan, text: afterText },
      ...editedRanges(beforeText, afterText),
    };
  }, [sides, units]);
  if (!shown) return null;
  return <div className="markdown-change">
    {resolved !== "after" && <Side text={shown.before.text} line={shown.before.line} ranges={shown.removed} side="before" file={sides.file}/>}
    {resolved !== "before" && <Side text={shown.after.text} line={shown.after.line} ranges={shown.added} side="after" file={sides.file}/>}
  </div>;
}
